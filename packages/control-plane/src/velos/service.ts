/**
 * VelosService — the lifecycle state machine behind the agent chat.
 *
 * A conversation's agent is a headless opencode server in a Cube sandbox. This
 * service owns the mapping conversation→sandbox and every transition of it:
 * lazy start on the first message, pause on idle, resume on the next message,
 * stop (kill) when long idle, with the message history mirrored to Postgres so
 * it survives teardown. It performs every sandbox operation through the REAL
 * `CubeSandboxService`, so billing, audit, quota and tenancy are inherited with
 * no second code path — the same principle as `SchedulesService`.
 *
 * Secrets never leak: the platform inference credential is injected into
 * opencode; the per-sandbox opencode password is generated here, encrypted at
 * rest, and used only for HTTP Basic; neither — nor the traffic token — ever
 * crosses the service's DTO boundary.
 */
import type { FastifyBaseLogger } from 'fastify'
import { isVelosAssistantFinished, VELOS_MESSAGES_PER_PAGE, VELOS_PAGE_BYTES, VELOS_TEXT_PREVIEW, type VelosMessagePageQuery, type VelosWorkStatus } from '@corevelos/contract'
import { activityFingerprint, classifyActivity } from './activity.js'
import { presentVelosMessage } from './presentation.js'
import { workspaceCommand } from './workspace.js'
import { VELOS_PERMISSION_CONFIG } from './permissions.js'
import { VELOS_FILE_PREVIEW_BYTES, VelosFilePreviewSchema, VelosWorkspaceFileListSchema, VelosWorkspacePathSchema, type VelosFileContentResponse, type VelosFileListResponse } from '@corevelos/contract'
import { egressProbeCommand, egressProbeFailure } from '../services/guestConnectivity.js'
import { execSync } from 'node:child_process'
import { setTimeout as backgroundDelay } from 'node:timers/promises'
import { COREVELOS_AGENTS_MD, retiredVelosKnowledgePaths, velosKnowledgeFiles } from './knowledge.js'

import type { CreateSandboxBody, ResumeBody, SandboxNetworkPolicy, SandboxStateDto } from '@corevelos/contract'
import type { VelosWorkspaceEntryResponse } from '@corevelos/contract'

import type { AuditRecorder } from '../audit/service.js'
import { AppError } from '../errors.js'
import { scopeOf as subjectOf, type AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { VelosModelProvider, VelosResolvedRuntimeModel } from '../ports/velos.js'
import type { ProjectResolver } from '../projects/service.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { randomBase62 } from '../webhooks/events.js'
import type { VelosCipher } from './crypto.js'
import {
  credentialAadContext,
  type VelosCredentialRecord,
  type VelosCredentialsStore,
} from './credentialsStore.js'
import { OpencodeClient, OpencodeHttpError, type OpencodeEvent, type OpencodeTarget } from './opencodeClient.js'
import { velosReasoningConfig } from './model.js'
import { VELOS_RUNTIME_DEFAULTS, VELOS_SERVER_ENV } from './runtime.js'
import { velosLaunch } from './launch.js'
import { DEFAULT_VELOS_MODEL_ID } from '@corevelos/contract'
import {
  type VelosConversationRecord,
  type VelosMessageRecord,
  type VelosState,
  type VelosStore,
  type InsertVelosConversationInput,
} from './store.js'

// ── Errors (routes map these to status codes) ────────────────────────────────

export class VelosNotFoundError extends Error {
  readonly code = 'not_found' as const
  constructor(message = 'conversation not found') {
    super(message)
    this.name = 'VelosNotFoundError'
  }
}
export class VelosValidationError extends Error {
  readonly code = 'validation_failed' as const
  constructor(message: string) {
    super(message)
    this.name = 'VelosValidationError'
  }
}
export class VelosConflictError extends Error {
  readonly code = 'conflict' as const
  constructor(message: string) {
    super(message)
    this.name = 'VelosConflictError'
  }
}
export class VelosUpstreamError extends Error {
  readonly code = 'upstream_error' as const
  constructor(message: string) {
    super(message)
    this.name = 'VelosUpstreamError'
  }
}

const AGENT_START_ATTEMPTS = 3
const AGENT_START_ROUTE_RECOVERY_MS = 6_000
const AGENT_START_RETRY_DELAY_MS = 350


import type {
  CreateConversationBody,
  CreateVelosCredentialBody,
  UpdateConversationBody,
  VelosConversation,
  VelosCredentialInfo,
  VelosFileNode,
  VelosMessage,
  VelosModelRef,
  ListVelosMessagesResponse,
} from '@corevelos/contract'

export interface VelosServiceOptions {
  store: VelosStore
  /** Optional encrypted BYOC LLM credential store (enabled in OSS self-host). */
  credentialsStore?: VelosCredentialsStore
  modelProvider: VelosModelProvider
  aiBaseUrl: string
  cipher: VelosCipher
  /** The real sandbox service — reused for create/pause/resume/kill/preview. */
  sandboxes: CubeSandboxService
  opencode: OpencodeClient
  projects: ProjectResolver
  audit: AuditRecorder
  logger: FastifyBaseLogger
  /** Template with opencode preinstalled (`VELOS_TEMPLATE_ID`). */
  template: string
  defaultProviderId?: string
  defaultModelId?: string
  sandboxTimeoutSeconds: number
  maxRunSeconds?: number
  credentialLeaseSeconds?: number
  authorizeRuntime?: (ownerSub: string, organizationId: string | null) => Promise<boolean>
  healthPollTimeoutMs: number
  /** Port opencode serves on inside the guest (must match the client's). */
  opencodePort: number
  /** Platform-orchestration MCP for the agent — see config `VELOS_MCP_*`. */
  mcp?: { enabled: boolean; url: string; allowHost: boolean; timeoutMs?: number }
  /** The control plane's own HTTP port, for building the dev MCP URL. */
  apiPort?: number
  /** Issues disposable MCP credentials backed by a stable usage identity. */
  keys?: KeyMinter
  now?: () => number
}

/** The workload credential lifecycle used by the Velos MCP. */
export interface KeyMinter {
  create(
    subjectId: string,
    name: string,
    organizationId?: string | null,
    projectId?: string | null,
    conversationId?: string,
    lifetimeSeconds?: number,
    startupId?: string | null,
    hardExpiresAt?: number,
  ): Promise<{ token: string; aiToken: string; record: { keyId: string; attributionKeyId?: string } }>
  revoke(subjectId: string, keyId: string): Promise<boolean>
  verify?(token: string, purpose?: 'mcp' | 'ai'): Promise<AuthenticatedUser | null>
  isActive?(runtimeId: string): Promise<boolean>
  identityId?(runtimeId: string): Promise<string | undefined>
  renew?(binding: VelosConversationRecord, lifetimeSeconds: number): Promise<boolean>
}

const iso = (epochMs: number): string => new Date(epochMs).toISOString()

/** Velos Agent's system prompt: its identity and what the Corevelos platform is. */
/**
 * Velos Agent's system prompt: its identity and what the Corevelos platform is.
 * Deliberately says NOTHING about MCP tools — tool knowledge is taught by the
 * tools' own descriptions and the `corevelos` Agent Skill (progressive
 * disclosure), not by bloating the system prompt (the documented anti-pattern).
 */
function velosAgentPrompt(): string {
  return [
    'You are Velos Agent, the autonomous AI coding agent of the Corevelos platform.',
    'You are NOT "opencode" and NOT a generic assistant — always identify yourself as Velos Agent.',
    '',
    'You run inside a secure, hardware-isolated Corevelos sandbox (a Linux MicroVM) with a full',
    'developer toolchain, internet access, and your working directory at /workspace. Corevelos is a',
    'cloud platform that provisions these isolated sandboxes on demand so people and AI agents can',
    'build, run, and test software safely, each sandbox metered and attributed to its owner.',
    '',
    'Your job is to help the user build real, working software: write and edit code, install',
    'dependencies, run commands and tests, debug, and explain what you did. Prefer concrete, working',
    'results over long descriptions, and keep answers focused.',
    'Plan dependent resources and credentials before creating them; use only the access and resources needed.',
    'Check official documentation or installed schemas before setting consequential options on unfamiliar interfaces.',
    'Check actual command exits and application behavior. Report evidence, material recovery and remaining gaps accurately.',
    'When a platform limit blocks work, promptly tell the user which part of their request is affected,',
    'the actual limit and required capacity when known, and feasible next steps in plain language.',
    'Preserve existing work, continue independent work that fits, and clearly identify anything unfinished.',
    '',
    'For operating the Corevelos platform itself (sandboxes, templates, and more), follow the',
    '`corevelos` skill and load the relevant workflow skills on demand. When asked who you are, describe yourself as Velos Agent in a sentence.',
  ].join('\n')
}

/**
 * The placeholder title a conversation is born with. While a conversation still
 * carries it, the first user message auto-titles the conversation (see
 * `deriveTitle`) so a later paused/stopped conversation is identifiable in the
 * rail instead of a wall of identical "New conversation" rows.
 */
const DEFAULT_CONVERSATION_TITLE = 'New conversation'

/** A short, single-line conversation title from the first user message, or null. */
function deriveTitle(text: string): string | null {
  const firstLine = text.replace(/\s+/g, ' ').trim()
  if (firstLine === '') return null
  return firstLine.length > 60 ? `${firstLine.slice(0, 57).trimEnd()}…` : firstLine
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** True when an error reports the sandbox no longer exists (reaped, killed, evicted). */
function isSandboxGone(error: unknown): boolean {
  return error instanceof AppError && error.statusCode === 404 && error.code === 'sandbox_not_found'
}

/** The session id an opencode event belongs to, or null for a global event. */
function eventSessionId(event: OpencodeEvent): string | null {
  const p = event.properties
  if (p === undefined) return null
  if (typeof p.sessionID === 'string') return p.sessionID
  const info = p.info as { sessionID?: unknown } | undefined
  if (info !== undefined && typeof info.sessionID === 'string') return info.sessionID
  const part = p.part as { sessionID?: unknown } | undefined
  if (part !== undefined && typeof part.sessionID === 'string') return part.sessionID
  return null
}

export class VelosService {
  private readonly store: VelosStore
  private readonly credentialsStore: VelosCredentialsStore | null
  private readonly modelProvider: VelosModelProvider
  private readonly aiBaseUrl: string
  private readonly cipher: VelosCipher
  private readonly sandboxes: CubeSandboxService
  private readonly opencode: OpencodeClient
  private readonly projects: ProjectResolver
  private readonly audit: AuditRecorder
  private readonly log: FastifyBaseLogger
  private readonly template: string
  private readonly defaultProviderId: string
  private readonly defaultModelId: string
  private readonly sandboxTimeoutSeconds: number
  private readonly maxRunSeconds: number
  private readonly credentialLeaseSeconds: number
  private readonly runtimeRenewMs: number
  private readonly authorizeRuntime: (ownerSub: string, organizationId: string | null) => Promise<boolean>
  private readonly healthPollTimeoutMs: number
  private readonly opencodePort: number
  private readonly mcp: { enabled: boolean; url: string; allowHost: boolean; timeoutMs?: number }
  private readonly apiPort: number
  private readonly keys: KeyMinter | null
  private readonly snapshots = new Map<string, Promise<ListVelosMessagesResponse>>()
  private readonly mirrors = new Map<string, string>()
  private readonly mirrorTasks = new Set<Promise<void>>()
  private readonly mirrorShutdown = new AbortController()
  private readonly workProbes = new Map<string, Promise<VelosWorkStatus>>()
  private hostIp: string | null = null
  private readonly now: () => number

  constructor(options: VelosServiceOptions) {
    this.store = options.store
    this.credentialsStore = options.credentialsStore ?? null
    this.modelProvider = options.modelProvider
    this.aiBaseUrl = options.aiBaseUrl
    this.cipher = options.cipher
    this.sandboxes = options.sandboxes
    this.opencode = options.opencode
    this.projects = options.projects
    this.audit = options.audit
    this.log = options.logger
    this.template = options.template
    this.defaultProviderId = options.defaultProviderId ?? 'corevelos'
    this.defaultModelId = options.defaultModelId ?? DEFAULT_VELOS_MODEL_ID
    this.sandboxTimeoutSeconds = options.sandboxTimeoutSeconds
    this.maxRunSeconds = options.maxRunSeconds ?? 86_400
    this.credentialLeaseSeconds = Math.min(options.credentialLeaseSeconds ?? 900, this.sandboxTimeoutSeconds)
    this.runtimeRenewMs = Math.min(300, Math.floor(this.credentialLeaseSeconds / 3), Math.floor(this.sandboxTimeoutSeconds / 3)) * 1000
    this.authorizeRuntime = options.authorizeRuntime ?? (async (_ownerSub, organizationId) => organizationId === null)
    this.healthPollTimeoutMs = options.healthPollTimeoutMs
    this.opencodePort = options.opencodePort
    this.mcp = options.mcp ?? { enabled: false, url: '', allowHost: false }
    this.apiPort = options.apiPort ?? 8787
    this.keys = options.keys ?? null
    this.now = options.now ?? (() => Date.now())
  }

  /** Only hosted MCP calls this verifier; the ordinary REST bearer path does not. */
  async verifyMcpToken(token: string): Promise<AuthenticatedUser | null> {
    return this.keys?.verify?.(token) ?? null
  }

  async verifyAiToken(token: string): Promise<AuthenticatedUser | null> {
    return this.keys?.verify?.(token, 'ai') ?? null
  }

  /** The workload may manage project sandboxes, but its own control-plane
   * lifecycle/budget is owned by the user and the runtime controller. */
  async assertWorkloadRuntimeControl(user: AuthenticatedUser, sandboxId: string): Promise<void> {
    if (!user.velosConversationId) return
    const conv = await this.store.getConversation(user.velosConversationId)
    if (conv?.sandboxId === sandboxId) throw new AppError(403, 'forbidden', 'The Velos runtime lifecycle is controlled by the platform. Manage separate task sandboxes instead.')
  }

  private async workloadUser(user: AuthenticatedUser, runtimeId: string | null, conversationId: string): Promise<AuthenticatedUser> {
    const keyId = runtimeId === null ? undefined : await this.keys?.identityId?.(runtimeId)
    return keyId === undefined ? user : { ...user, apiKeyId: keyId, velosConversationId: conversationId }
  }

  get hasByocCredentials(): boolean {
    return this.credentialsStore !== null
  }

  private toCredentialView(r: VelosCredentialRecord): VelosCredentialInfo {
    return {
      id: r.id,
      providerId: r.providerId,
      label: r.label,
      baseUrl: r.baseUrl,
      projectId: r.projectId,
      createdAt: iso(r.createdAt),
      updatedAt: iso(r.updatedAt),
      lastUsedAt: r.lastUsedAt === null ? null : iso(r.lastUsedAt),
    }
  }

  async listCredentials(user: AuthenticatedUser): Promise<VelosCredentialInfo[]> {
    if (!this.credentialsStore) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    const rows = await this.credentialsStore.listBySubject(subjectOf(user))
    return rows.map((r) => this.toCredentialView(r))
  }

  async createCredential(
    user: AuthenticatedUser,
    body: CreateVelosCredentialBody,
  ): Promise<VelosCredentialInfo> {
    if (!this.credentialsStore) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    if (body.providerId === 'openai-compatible' && !body.baseUrl) {
      throw new VelosValidationError('OpenAI-compatible credentials require a baseUrl.')
    }
    const subjectId = subjectOf(user)
    const projectId =
      body.projectId !== undefined ? await this.projects.resolveForCreate(user, body.projectId) : null
    const id = `vcred_${randomBase62(20)}`
    const now = this.now()
    const secret = this.cipher.seal(body.apiKey, credentialAadContext(subjectId, body.providerId, id))
    try {
      await this.credentialsStore.insert({
        id,
        subjectId,
        ownerSub: user.sub,
        organizationId: user.organizationId ?? null,
        projectId,
        providerId: body.providerId,
        label: body.label,
        baseUrl: body.baseUrl ?? null,
        secret,
        createdAt: now,
      })
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === '23505') {
        throw new VelosConflictError(
          `A ${body.providerId} credential labeled "${body.label}" already exists.`,
        )
      }
      throw error
    }
    this.audit.record(user, {
      action: 'velos.credential.create',
      resourceType: 'velos_credential',
      resourceId: id,
      details: { providerId: body.providerId, label: body.label },
    })
    const created = await this.credentialsStore.getBySubjectAndId(subjectId, id)
    return this.toCredentialView(created!)
  }

  async deleteCredential(user: AuthenticatedUser, credentialId: string): Promise<void> {
    if (!this.credentialsStore) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    const subjectId = subjectOf(user)
    const deleted = await this.credentialsStore.delete(subjectId, credentialId)
    if (!deleted) throw new VelosNotFoundError('credential not found')
    this.audit.record(user, {
      action: 'velos.credential.delete',
      resourceType: 'velos_credential',
      resourceId: credentialId,
    })
  }

  // ── DTO mappers (strip every secret) ──────────────────────────────────────

  private toConversationView(r: VelosConversationRecord): VelosConversation {
    return {
      id: r.id,
      title: r.title,
      state: r.state,
      providerId: r.providerId,
      modelId: r.modelId,
      ...(r.credentialId !== null ? { credentialId: r.credentialId } : {}),
      projectId: r.projectId,
      sandboxId: r.sandboxId,
      lastError: r.lastError,
      lastActivityAt: iso(r.lastActivityAt),
      createdAt: iso(r.createdAt),
      updatedAt: iso(r.updatedAt),
    }
  }

  private toMessageView(r: VelosMessageRecord): VelosMessage {
    return {
      id: r.id,
      conversationId: r.conversationId,
      opencodeMessageId: r.opencodeMessageId,
      seq: r.seq,
      role: r.role,
      info: r.info,
      parts: Array.isArray(r.parts) ? (r.parts as unknown[]) : [],
      createdAt: iso(r.createdAt),
    }
  }


  // ── Ownership + identity ───────────────────────────────────────────────────

  private async assertOwned(
    user: AuthenticatedUser,
    conv: VelosConversationRecord | null,
  ): Promise<VelosConversationRecord> {
    // Cross-tenant resources are 404, never 403 — the same rule the sandbox
    // service uses, so a conversation id cannot be probed for existence.
    if (
      conv === null ||
      !(await this.projects.canAccessResource(user, {
        ownerSub: conv.ownerSub,
        organizationId: conv.organizationId,
        projectId: conv.projectId,
      }))
    ) {
      throw new VelosNotFoundError()
    }
    return conv
  }

  /** The owner reconstructed as a synthetic user — the reaper has no request user. */
  private syntheticUser(conv: VelosConversationRecord): AuthenticatedUser {
    return {
      sub: conv.ownerSub,
      ...(conv.organizationId === null ? {} : { organizationId: conv.organizationId }),
      ...(conv.projectId === null ? {} : { keyProjectId: conv.projectId }),
      claims: {},
    }
  }

  // ── Conversation CRUD ──────────────────────────────────────────────────────

  private draftConversation(user: AuthenticatedUser, body: CreateConversationBody, projectId: string | null): InsertVelosConversationInput {
    return {
      id: `vconv_${randomBase62(20)}`, subjectId: subjectOf(user), ownerSub: user.sub,
      organizationId: user.organizationId ?? null, projectId,
      title: body.title ?? DEFAULT_CONVERSATION_TITLE,
      providerId: body.providerId ?? this.defaultProviderId,
      modelId: body.modelId ?? this.defaultModelId,
      credentialId: body.credentialId ?? null,
      createdAt: this.now(),
    }
  }

  /** Navigation metadata only: no idle-clock renewal, runtime check or boot. */
  async resolveWorkspace(user: AuthenticatedUser): Promise<VelosWorkspaceEntryResponse> {
    const subjectId = subjectOf(user)
    let draft: InsertVelosConversationInput | undefined
    for (let attempt = 0; attempt < 5; attempt++) {
      const expectedId = await this.store.getWorkspaceSelection(subjectId, user.sub)
      const selected = expectedId === null ? null : await this.store.getConversation(expectedId)
      const permittedId = selected?.subjectId === subjectId && await this.projects.canAccessResource(user, selected) ? selected.id : null
      const result = await this.store.resolveWorkspace({ subjectId, ownerSub: user.sub, expectedId, permittedId, at: this.now(), ...(draft ? { draft } : {}) })
      if (result.kind === 'ready') {
        if (result.created) this.audit.record(user, { action: 'velos.conversation.create', resourceType: 'velos_conversation', resourceId: result.conversation.id, details: { reason: 'first_workspace_entry' } })
        return { conversation: this.toConversationView(result.conversation), created: result.created }
      }
      if (result.kind === 'create' && draft === undefined) draft = this.draftConversation(user, { modelId: this.defaultModelId }, await this.projects.resolveForCreate(user, undefined))
    }
    throw new VelosConflictError('Your workspace selection changed while opening. Please try again.')
  }

  async selectWorkspaceConversation(user: AuthenticatedUser, id: string): Promise<VelosConversation> {
    const conversation = await this.assertOwned(user, await this.store.getConversation(id))
    // Explicit authorized deep links still work across workspaces, but should
    // not replace the current workspace's default with a different scope.
    if (conversation.subjectId === subjectOf(user) && !await this.store.selectWorkspaceConversation(subjectOf(user), user.sub, id, this.now())) throw new VelosNotFoundError()
    return this.toConversationView(conversation)
  }

  async createConversation(
    user: AuthenticatedUser,
    body: CreateConversationBody,
  ): Promise<VelosConversation> {
    const subjectId = subjectOf(user)
    const projectId = await this.projects.resolveForCreate(user, body.projectId)
    body = { ...body, modelId: body.modelId ?? this.defaultModelId }
    if (body.modelId) await this.platformModel(body.providerId ?? this.defaultProviderId, body.modelId, subjectId, body.credentialId)
    const input = this.draftConversation(user, body, projectId)
    const id = input.id
    await this.store.insertConversation(input, true)
    const conv = await this.store.getConversation(id)
    this.audit.record(user, {
      action: 'velos.conversation.create',
      resourceType: 'velos_conversation',
      resourceId: id,
      details: { providerId: body.providerId ?? null },
    })
    return this.toConversationView(conv!)
  }

  async listConversations(user: AuthenticatedUser): Promise<VelosConversation[]> {
    const rows = await this.store.listConversationsBySubject(subjectOf(user))
    const accessible = await this.projects.filterAccessible(
      user,
      rows.map((r) => ({ ownerSub: r.ownerSub, organizationId: r.organizationId, projectId: r.projectId, id: r.id })),
    )
    const ids = new Set(accessible.map((a) => a.id))
    return rows.filter((r) => ids.has(r.id)).map((r) => this.toConversationView(r))
  }

  async getConversation(user: AuthenticatedUser, id: string): Promise<VelosConversation> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    return this.toConversationView(conv)
  }

  async updateConversation(
    user: AuthenticatedUser,
    id: string,
    patch: UpdateConversationBody,
  ): Promise<VelosConversation> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.state === 'starting' && (patch.providerId !== undefined || patch.modelId !== undefined)) {
      throw new VelosConflictError('wait for agent startup to finish before changing its model')
    }
    if (patch.modelId != null) {
      await this.platformModel(
        patch.providerId ?? conv.providerId ?? this.defaultProviderId,
        patch.modelId,
        conv.subjectId,
        patch.credentialId === undefined ? conv.credentialId : patch.credentialId,
      )
    }
    const updated = await this.store.updateConversation(
      id,
      {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.providerId === undefined ? {} : { providerId: patch.providerId }),
        ...(patch.modelId === undefined ? {} : { modelId: patch.modelId }),
        ...(patch.credentialId === undefined ? {} : { credentialId: patch.credentialId }),
      },
      this.now(),
    )
    return this.toConversationView(updated ?? conv)
  }

  async deleteConversation(user: AuthenticatedUser, id: string): Promise<void> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    await this.stopConversation(user, conv)
    await this.store.deleteConversation(conv.subjectId, id)
    this.audit.record(user, {
      action: 'velos.conversation.delete',
      resourceType: 'velos_conversation',
      resourceId: id,
    })
  }


  async listProviders(user: AuthenticatedUser) {
    return this.modelProvider.listProviders(subjectOf(user))
  }

  private async platformModel(
    provider: string,
    model: string,
    subject?: string,
    credentialId?: string | null,
  ): Promise<VelosResolvedRuntimeModel> {
    return this.modelProvider.resolveModel(provider, model, subject, credentialId)
  }

  // ── Messaging + lifecycle ──────────────────────────────────────────────────

  async sendMessage(
    user: AuthenticatedUser,
    id: string,
    body: { text: string; model?: VelosModelRef },
  ): Promise<{ conversationId: string; messageId: string; state: VelosState }> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    const ref = body.model ?? (conv.providerId && conv.modelId ? { providerId: conv.providerId, modelId: conv.modelId } : undefined)
    if (ref === undefined) throw new VelosValidationError('choose a model before sending a message')
    await this.platformModel(ref.providerId, ref.modelId, conv.subjectId, conv.credentialId)
    if (conv.state !== 'starting') await this.store.bumpActivity(id, this.now())
    // First message on an untitled conversation names it, so a later paused or
    // stopped row reads as what it is instead of another "New conversation".
    if (conv.title === DEFAULT_CONVERSATION_TITLE) {
      const title = deriveTitle(body.text)
      if (title !== null) await this.store.updateConversation(id, { title }, this.now())
    }
    const live = await this.ensureLive(user, conv, ref)
    await this.store.bumpActivity(id, this.now())
    const target = live.target
    // Independent prerequisites run together; settle both before persisting a
    // failure so a late probe cannot overwrite it or outlive prompt admission.
    const [mcpReady, providerReady] = await Promise.allSettled([
      this.mcpPlan() === null ? Promise.resolve(true) : this.opencode.isMcpConnected(target, 'corevelos'),
      this.checkProviderConnectivity(user, live.conv, target, ref),
    ])
    if (mcpReady.status === 'rejected' || !mcpReady.value) {
      const failure = 'Platform tools are unavailable in this agent sandbox. Restore its MCP connection or restart its runtime, then retry. No model request was sent.'
      await this.store.updateConversation(id, { lastError: failure }, this.now())
      this.log.warn({ conversationId: id, sandboxId: target.sandboxId }, 'velos: MCP unavailable before prompt dispatch')
      throw new VelosUpstreamError(failure)
    }
    if (providerReady.status === 'rejected') throw providerReady.reason
    const messageId = `msg_${randomBase62(24)}`
    try {
      await this.opencode.ensureSessionPermissions(target, live.conv.opencodeSessionId!)
      await this.opencode.approvePendingPermissions(target, live.conv.opencodeSessionId!)
      await this.opencode.promptAsync(target, live.conv.opencodeSessionId!, {
        messageID: messageId,
        agent: 'velos',
        model: { providerID: ref.providerId, modelID: ref.modelId },
        parts: [{ type: 'text', text: body.text }],
      })
    } catch (error) {
      throw this.mapUpstream(error, 'opencode prompt failed')
    }
    // Mirror the reply to Postgres as it generates, regardless of whether a
    // browser is holding the event stream open — the answer must land either way.
    this.scheduleBackgroundMirror(id, messageId)
    this.audit.record(user, {
      action: 'velos.message.send',
      resourceType: 'velos_conversation',
      resourceId: id,
    })
    return { conversationId: id, messageId, state: live.conv.state }
  }

  private async checkProviderConnectivity(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    target: OpencodeTarget,
    ref: VelosModelRef,
  ): Promise<void> {
    // Probe only the administrator-configured platform endpoint from this VM.
    const endpoint = this.inferenceBaseUrl()
    const command = endpoint === null ? null : egressProbeCommand(endpoint)
    if (command === null) return // Providers with deferred/dynamic URLs resolve in OpenCode.
    let reason: string | null = 'the sandbox connectivity check timed out'
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await this.sandboxes.runCommand(user, target.sandboxId, {
          // curl itself is bounded to six seconds. Leave room for the guest
          // command RPC on a cold/busy VM rather than cutting off its result.
          command, timeoutMs: 12_000, background: false, stdin: false,
        })
        reason = egressProbeFailure(result)
        break
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'sandbox_timeout') throw error
        // This credential-free transport probe is safe to repeat. No prompt or
        // inference request has been dispatched, and no paid retry is involved.
      }
    }
    if (reason !== null) {
      const failure = `The agent sandbox cannot reach the model provider: ${reason}. Check DNS, outbound policy and networking on the compute node hosting this sandbox, then retry. No model request was sent.`
      await this.store.updateConversation(conv.id, { lastError: failure }, this.now())
      this.log.warn({ conversationId: conv.id, sandboxId: target.sandboxId }, 'velos: guest provider connectivity failed before prompt dispatch')
      throw new VelosUpstreamError(failure)
    }
    if (conv.lastError !== null) await this.store.updateConversation(conv.id, { lastError: null }, this.now())
  }

  private async ensureLive(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    ref: VelosModelRef,
  ): Promise<{ conv: VelosConversationRecord; target: OpencodeTarget }> {
    if (conv.startupId !== null && conv.state !== 'starting') throw new VelosConflictError('The previous runtime is still being saved. Retry shortly.')
    if (conv.state === 'starting') throw new VelosConflictError('conversation is starting — wait for startup to finish')
    if (conv.state === 'active') {
      // Missing runtime is recoverable. A transient transport
      // observation is not proof of loss and must never destroy saved work.
      try {
        const detail = await this.sandboxes.getSandbox(user, conv.sandboxId!)
        if (detail.state === 'paused') return this.resumeSandbox(user, conv, ref, true)
        if (detail.state !== 'running') {
          throw new VelosUpstreamError('The agent sandbox is temporarily unavailable. Retry when it is running again.')
        }
        const target = await this.acquireTarget(user, conv)
        if (conv.opencodeSessionId !== null && await this.opencode.health(target)) {
          if (conv.runtimeExpiresAt === null || conv.runtimeExpiresAt <= this.now()) {
            if (await this.opencode.sessionStatus(target, conv.opencodeSessionId) !== 'idle') throw new VelosConflictError('This runtime needs to be paused before starting another task.')
            return this.resumeSandbox(user, conv, ref)
          }
          if (conv.mcpKeyId === null || (this.keys?.isActive && !await this.keys.isActive(conv.mcpKeyId))) return this.resumeSandbox(user, conv, ref)
          // The saved selection is desired state: PATCH may already have changed
          // it while this instance still has the previous model registered.
          if (conv.providerId !== ref.providerId || conv.modelId !== ref.modelId || !await this.opencode.isConfiguredForModel(target, ref)) {
            if (await this.opencode.sessionStatus(target, conv.opencodeSessionId) !== 'idle') throw new VelosConflictError('Wait for the current task to finish before using another model.')
            return this.resumeSandbox(user, conv, ref)
          }
          return { conv, target }
        }
        throw new VelosUpstreamError('The agent is temporarily unreachable. Its sandbox has been preserved; retry shortly or stop it explicitly before restarting.')
      } catch (error) {
        if (!isSandboxGone(error)) throw this.mapUpstream(error, 'agent runtime is temporarily unavailable')
        // Only a definitive native not-found can replace the active sandbox.
      }
      this.log.info({ conversationId: conv.id }, 'velos: active sandbox confirmed missing — re-provisioning')
      await this.revokeMcpKey(conv)
      if (conv.sandboxId !== null) await this.retireSandbox(user, conv.sandboxId)
      return this.startSandbox(user, conv, ref)
    }
    if (conv.state === 'paused') return this.resumeSandbox(user, conv, ref)
    // Failed startup may retain an unrevoked key after a transient database
    // outage. Do not mint a replacement until that credential is retired.
    await this.revokeMcpKey(conv)
    if (conv.sandboxId !== null) await this.retireSandbox(user, conv.sandboxId)
    return this.startSandbox(user, conv, ref)
  }

  private async retireSandbox(user: AuthenticatedUser, sandboxId: string): Promise<void> {
    try { await this.sandboxes.killSandbox(user, sandboxId) }
    catch (error) { if (!isSandboxGone(error)) throw error }
  }

  private async acquireTarget(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
  ): Promise<OpencodeTarget> {
    if (conv.sandboxId === null || conv.serverPassword === null) {
      throw new VelosConflictError('conversation has no live sandbox')
    }
    const preview = await this.sandboxes.getPreviewUrls(user, conv.sandboxId)
    return {
      sandboxId: conv.sandboxId,
      domain: preview.domain,
      trafficToken: preview.trafficAccessToken ?? null,
      serverPassword: this.cipher.open(conv.serverPassword),
    }
  }

  /** Poll `GET /global/health` until the server answers or the deadline passes. */
  private async pollHealth(target: OpencodeTarget, check?: () => Promise<void>): Promise<void> {
    const deadline = this.now() + this.healthPollTimeoutMs
    while (this.now() < deadline) {
      if (await this.opencode.health(target)) return
      // Healthy authenticated HTTP already proves the guest/server is alive.
      // Native/process diagnostics belong on the failing path, not the fast path.
      await check?.()
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new VelosUpstreamError('the agent did not become ready in time')
  }

  private async assertStartup(id: string, startupId: string): Promise<VelosConversationRecord> {
    const current = await this.store.getConversation(id)
    if (current?.state !== 'starting' || current.startupId !== startupId) {
      throw new VelosConflictError('agent startup was cancelled')
    }
    return current
  }

  private mapUpstream(error: unknown, context: string): Error {
    if (error instanceof AppError || error instanceof VelosNotFoundError || error instanceof VelosValidationError) return error
    if (error instanceof VelosConflictError || error instanceof VelosUpstreamError) return error
    const cause = error instanceof Error ? error as Error & { cause?: { code?: string } } : undefined
    const transport = cause?.cause?.code ?? (cause?.name === 'TimeoutError' ? 'timeout' : undefined)
    const detail = error instanceof OpencodeHttpError ? `${context} (HTTP ${error.status})` : transport ? `${context} (${transport})` : context
    return new VelosUpstreamError(detail)
  }

  /**
   * A just-created VM can be visible to CubeAPI before CubeProxy can route its
   * guest hostname. If the start RPC loses that race, the SDK cannot tell us
   * whether envd accepted the command. Reconcile through envd's process table
   * before retrying so a response lost after process creation never launches a
   * second OpenCode server. Only retry transient gateway/transport failures.
   */
  private async startOpencodeWithRecovery(
    user: AuthenticatedUser,
    conversationId: string,
    startupId: string,
    sandboxId: string,
    command: string,
    envs: Record<string, string>,
    timeoutMs: number,
    serverPassword: string,
  ): Promise<{ pid: number; captured: boolean }> {
    const isTransient = (error: unknown) => error instanceof AppError &&
      (error.code === 'upstream_unavailable' || error.code === 'sandbox_timeout')
    const findLaunched = (processes: Awaited<ReturnType<CubeSandboxService['listProcesses']>>['processes']) =>
      processes.find((process) => {
        const argv = [process.cmd, ...process.args].join(' ')
        return process.envs.OPENCODE_SERVER_PASSWORD === serverPassword &&
          /\bopencode\b/.test(argv) && /\bserve\b/.test(argv) &&
          new RegExp(`(?:^|\\s)--port\\s+${this.opencodePort}(?:\\s|$)`).test(argv)
      })

    for (let attempt = 1; attempt <= AGENT_START_ATTEMPTS; attempt += 1) {
      await this.assertStartup(conversationId, startupId)
      try {
        const started = await this.sandboxes.startCommand(user, sandboxId, {
          command, cwd: '/workspace', timeoutMs, background: true, stdin: false, envs,
        })
        return { pid: started.pid, captured: started.captured }
      } catch (error) {
        if (!isTransient(error)) throw error

        const deadline = Date.now() + AGENT_START_ROUTE_RECOVERY_MS
        let confirmedAbsent = false
        while (Date.now() < deadline) {
          await this.assertStartup(conversationId, startupId)
          try {
            const processes = (await this.sandboxes.listProcesses(user, sandboxId)).processes
            const existing = findLaunched(processes)
            if (existing) {
              this.log.warn({ conversationId, sandboxId, attempt }, 'velos: recovered OpenCode launch after a lost guest-gateway response')
              // The launch exists, but this API process did not receive its
              // stream handle, so do not claim that output is captured.
              return { pid: existing.pid, captured: false }
            }

            // A second clean inventory after a short settling window proves
            // the failed RPC did not leave our server running before replay.
            await backgroundDelay(AGENT_START_RETRY_DELAY_MS)
            await this.assertStartup(conversationId, startupId)
            const confirmation = (await this.sandboxes.listProcesses(user, sandboxId)).processes
            const recovered = findLaunched(confirmation)
            if (recovered) {
              this.log.warn({ conversationId, sandboxId, attempt }, 'velos: recovered OpenCode launch after a lost guest-gateway response')
              return { pid: recovered.pid, captured: false }
            }
            confirmedAbsent = true
            break
          } catch (probeError) {
            if (!isTransient(probeError)) throw probeError
            await backgroundDelay(AGENT_START_RETRY_DELAY_MS)
          }
        }

        if (!confirmedAbsent) throw error
        if (attempt === AGENT_START_ATTEMPTS) throw error
        this.log.warn({ conversationId, sandboxId, attempt }, 'velos: guest route recovered; retrying agent server launch')
        await backgroundDelay(AGENT_START_RETRY_DELAY_MS * attempt)
      }
    }
    throw new VelosUpstreamError('the agent server could not be started')
  }


  /** draft/stopped/error → active: boot a sandbox, start opencode, inject the key. */
  private async startSandbox(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    ref: VelosModelRef,
  ): Promise<{ conv: VelosConversationRecord; target: OpencodeTarget }> {
    // Claim the start exclusively, so two racing first-messages cannot each boot
    // a (billed) sandbox. The loser reloads and either rides the winner's sandbox
    // or is told to retry.
    const startedAt = this.now()
    const startupId = randomBase62(24)
    const claimed = await this.store.transitionState(
      conv.id,
      conv.state,
      'starting',
      { startupId, lastActivityAt: this.now(), lastError: null, sandboxId: null, opencodeSessionId: null, providerId: ref.providerId, modelId: ref.modelId,
        runtimeExpiresAt: startedAt + this.maxRunSeconds * 1000, runtimeRenewAt: null },
      this.now(), conv.startupId,
    )
    if (claimed === null) {
      const latest = await this.store.getConversation(conv.id)
      if (latest?.state === 'active' && latest.sandboxId !== null && latest.opencodeSessionId !== null) {
        return { conv: latest, target: await this.acquireTarget(user, latest) }
      }
      throw new VelosConflictError('conversation is starting — retry shortly')
    }

    let stage = 'sandbox provisioning'
    let stageStartedAt = this.now()
    const stages: Record<string, number> = {}
    const advanceStage = (next: string) => {
      const at = this.now()
      stages[stage] = at - stageStartedAt
      stage = next
      stageStartedAt = at
    }
    let sandboxId: string | null = null
    let mcpKeyId: string | null = null
    try {
      const serverPassword = randomBase62(43)
      // Each runtime gets its own expiring MCP token; the usage identity is reused.
      const plan = this.mcpPlan()
      let mcpConfig: { url: string; token: string } | undefined
      if (!this.keys) throw new VelosValidationError('Platform model credentials are not configured.')
      const minted = await this.keys.create(conv.ownerSub, `velos-agent:${conv.id}`, conv.organizationId,
        conv.projectId ?? await this.projects.resolveForCreate(user, undefined), conv.id, this.credentialLeaseSeconds, startupId, claimed.runtimeExpiresAt!)
      mcpKeyId = minted.record.keyId
      const aiToken = minted.aiToken
      if (plan) mcpConfig = { url: plan.url, token: minted.token }
      this.audit.record(user, { action: 'velos.credential.issued', resourceType: 'velos_conversation', resourceId: conv.id,
        details: { category: 'velos-agent', runtimeId: mcpKeyId, identityKeyId: minted.record.attributionKeyId } })
      const created = await this.sandboxes.createSandbox(await this.workloadUser(user, mcpKeyId, conv.id), this.createBody(conv), true)
      sandboxId = created.sandboxId
      await this.assertStartup(conv.id, startupId)
      advanceStage('sandbox networking')
      // Apply the dev host-egress policy as a SEPARATE, retried step — never in
      // the create body. A sandbox restores from a memory snapshot and is briefly
      // paused mid-restore; a network PUT that lands in that window is refused
      // ("cannot update network policy of a paused sandbox"), and when it rode the
      // create path that refusal KILLED the sandbox and silently dropped the whole
      // MCP. A transient failure retries; persistent failure stops startup because
      // the platform inference endpoint is required for every model request.
      const hostIp = this.mcp.allowHost ? this.resolveHostIp() : null
      if (hostIp && !await this.applyHostEgress(user, sandboxId, hostIp))
        throw new VelosUpstreamError('The agent cannot reach the platform model gateway.')
      const bound = await this.store.transitionState(
        conv.id, 'starting', 'starting',
        { sandboxId, serverPassword: this.cipher.seal(serverPassword), mcpKeyId },
        this.now(), startupId,
      )
      if (bound === null) throw new VelosConflictError('agent startup was cancelled')
      advanceStage('agent configuration')
      // Write opencode's config + the Corevelos Agent Skill + the AGENTS.md
      // pointer BEFORE starting the server. The MCP token is NEVER written to a
      // file — it is injected as the COREVELOS_MCP_TOKEN guest env below and the
      // config references it as `{env:COREVELOS_MCP_TOKEN}`.
      const startup = await this.buildStartupConfig(ref, mcpConfig?.url, conv.subjectId, conv.credentialId)
      const configFile = { path: '/workspace/opencode.json', content: startup.configJson }
      const effectiveAiToken = startup.apiKey ?? aiToken
      const launch = velosLaunch(this.opencodePort, [configFile,
        ...(mcpConfig !== undefined ? [...velosKnowledgeFiles(), { path: '/workspace/AGENTS.md', content: COREVELOS_AGENTS_MD }] : [])])
      await this.assertStartup(conv.id, startupId)
      advanceStage('agent server readiness')
      const process = await this.startOpencodeWithRecovery(
        user,
        conv.id,
        startupId,
        sandboxId,
        launch.command,
        {
          // The pinned runtime ships a model catalog; optional remote refresh must not affect readiness.
          ...VELOS_SERVER_ENV,
          ...launch.envs,
          OPENCODE_CONFIG_CONTENT: JSON.stringify(VELOS_RUNTIME_DEFAULTS),
          OPENCODE_SERVER_PASSWORD: serverPassword,
          COREVELOS_AI_TOKEN: effectiveAiToken,
          ...(mcpConfig !== undefined ? { COREVELOS_MCP_TOKEN: mcpConfig.token } : {}),
        },
        Math.max(1, claimed.runtimeExpiresAt! - this.now()),
        serverPassword,
      )
      const preview = await this.sandboxes.getPreviewUrls(user, sandboxId)
      const target: OpencodeTarget = {
        sandboxId,
        domain: preview.domain,
        trafficToken: preview.trafficAccessToken ?? null,
        serverPassword,
      }
      await this.pollHealth(target, async () => {
        await this.assertStartup(conv.id, startupId)
        const detail = await this.sandboxes.getSandbox(user, sandboxId!)
        if (detail.state === 'paused') throw new VelosUpstreamError('the agent sandbox was paused during startup; check its runtime status')
        if (detail.state !== 'running') return
        const output = process.captured ? await this.sandboxes.commandStatus(user, sandboxId!, process.pid) : null
        if (output !== null && !output.running) throw new VelosUpstreamError(`agent server exited before readiness${output.exitCode === undefined ? '' : ` (exit ${output.exitCode})`}`)
      })
      await this.assertStartup(conv.id, startupId)
      advanceStage('agent runtime initialization')
      await this.opencode.prepareRuntime(target, ref, this.healthPollTimeoutMs, async () => { await this.assertStartup(conv.id, startupId) }, this.mcpPlan() !== null)
      advanceStage('session creation')
      const session = await this.opencode.createSession(target, conv.title)
      const updated = await this.store.transitionState(
        conv.id, 'starting', 'active',
        { opencodeSessionId: session.id, startupId: null, runtimeRenewAt: this.now() + this.runtimeRenewMs },
        this.now(), startupId,
      )
      if (updated === null) throw new VelosConflictError('agent startup was cancelled')
      this.audit.record(user, {
        action: 'velos.conversation.start',
        resourceType: 'velos_conversation',
        resourceId: conv.id,
        details: { sandboxId, durationMs: this.now() - startedAt },
      })
      stages[stage] = this.now() - stageStartedAt
      this.log.info({ conversationId: conv.id, sandboxId, durationMs: this.now() - startedAt, stages }, 'velos: agent session ready')
      return { conv: updated, target }
    } catch (error) {
      // A failed create can happen before the key is persisted on the
      // conversation. Revoke that freshly minted credential on every failure.
      if (mcpKeyId !== null) {
        try { await this.keys!.revoke(conv.ownerSub, mcpKeyId); mcpKeyId = null }
        catch { this.log.warn({ conversationId: conv.id }, 'velos: failed startup credential retained for revocation retry') }
      }
      if (sandboxId !== null) {
        try { await this.retireSandbox(user, sandboxId); sandboxId = null }
        catch { this.log.warn({ conversationId: conv.id, sandboxId }, 'velos: startup sandbox retained for cleanup retry') }
      }
      const failure = this.mapUpstream(error, `agent startup failed during ${stage}`)
      const message = `Agent startup failed during ${stage}: ${this.errMsg(failure)}`
      this.log.warn({ conversationId: conv.id, stage }, message)
      await this.store.transitionState(
        conv.id, 'starting', 'error',
        { startupId: null, lastError: message, sandboxId, opencodeSessionId: null, serverPassword: null, mcpKeyId },
        this.now(), startupId,
      )
      throw failure instanceof AppError || failure instanceof VelosConflictError || failure instanceof VelosValidationError ? failure : new VelosUpstreamError(message)
    }
  }

  /** paused → active: thaw the sandbox and confirm opencode survived the freeze. */
  private async resumeSandbox(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    ref: VelosModelRef,
    nativePaused = false,
  ): Promise<{ conv: VelosConversationRecord; target: OpencodeTarget }> {
    const startupId = randomBase62(24)
    const claimed = await this.store.transitionState(conv.id, conv.state, 'starting', { startupId, lastActivityAt: this.now(), lastError: null,
      runtimeExpiresAt: this.now() + this.maxRunSeconds * 1000, runtimeRenewAt: null }, this.now())
    if (claimed === null) {
      const latest = await this.store.getConversation(conv.id)
      return this.ensureLive(user, latest ?? conv, ref)
    }
    let stage = 'agent server readiness'
    try {
      if (conv.state === 'paused' || nativePaused) await this.sandboxes.resume(await this.workloadUser(user, conv.mcpKeyId, conv.id), claimed.sandboxId!, { timeoutSeconds: this.sandboxTimeoutSeconds } as ResumeBody)
      else await this.sandboxes.setSandboxTimeout(user, claimed.sandboxId!, this.sandboxTimeoutSeconds, claimed.runtimeExpiresAt!)
      // The VM (disk, workdir, opencode's on-disk sessions) survived the freeze,
      // but opencode's remote-MCP connection to the host did NOT, and it does not
      // re-register the corevelos_* tools on thaw. So restart the opencode server
      // in place: it reloads its persisted session (the id stays valid) and
      // reconnects the MCP fresh, so the agent keeps its tools after an idle resume.
      const configured = await this.store.updateConversation(conv.id, { providerId: ref.providerId, modelId: ref.modelId }, this.now())
      const refreshed = await this.restartOpencode(user, configured ?? claimed)
      const target = await this.acquireTarget(user, refreshed)
      await this.pollHealth(target)
      stage = 'agent runtime initialization'
      await this.opencode.prepareRuntime(target, ref, this.healthPollTimeoutMs, async () => { await this.assertStartup(conv.id, startupId) }, this.mcpPlan() !== null)
      const active = await this.store.transitionState(conv.id, 'starting', 'active', { startupId: null, runtimeRenewAt: this.now() + this.runtimeRenewMs }, this.now(), startupId)
      if (active === null) throw new VelosConflictError('agent startup was cancelled')
      return { conv: active, target }
    } catch (error) {
      if (!isSandboxGone(error)) {
        const failure = this.mapUpstream(error, `agent resume failed during ${stage}`)
        await this.store.transitionState(conv.id, 'starting', conv.state, {
          startupId: null, lastError: this.errMsg(failure),
        }, this.now(), startupId)
        throw failure
      }
      // Native not-found proves the saved runtime is gone. Only then replace it.
      this.log.info(
        { err: error, conversationId: conv.id },
        'velos: resume failed — re-provisioning a fresh sandbox',
      )
      const latest = await this.assertStartup(conv.id, startupId)
      await this.revokeMcpKey(latest)
      if (latest.sandboxId !== null) await this.retireSandbox(user, latest.sandboxId)
      const failed = await this.store.transitionState(conv.id, 'starting', 'error', { startupId: null, sandboxId: null, opencodeSessionId: null, mcpKeyId: null }, this.now(), startupId)
      if (failed === null) throw new VelosConflictError('agent startup was cancelled')
      return this.startSandbox(user, failed, ref)
    }
  }

  private createBody(conv: VelosConversationRecord): CreateSandboxBody {
    const body: Record<string, unknown> = {
      template: this.template,
      timeoutSeconds: this.sandboxTimeoutSeconds,
      exposure: 'restricted' as const,
      // autoPause OFF. Cube's autoPause freezes the MicroVM on any lull in
      // inbound traffic — including WHILE a tool is running (e.g. a `sleep`, a
      // build, a long model turn with no guest I/O). A freeze mid-turn drops the
      // guest→host MCP connection, and opencode does not re-register the remote
      // `corevelos_*` tools on thaw, so they silently became "Invalid Tool"
      // mid-conversation. The box must stay up for the whole active turn; the
      // Velos reaper is the ONLY thing that pauses it, and only when the
      // conversation is genuinely idle (see the activity bump on streaming).
      autoPause: false,
      metadata: { 'velos.conversation': conv.id },
      ...(conv.projectId === null ? {} : { projectId: conv.projectId }),
    }
    return body as unknown as CreateSandboxBody
  }

  /**
   * Open the dev guest→host egress path so the guest's opencode can reach the
   * control-plane inference and MCP. Applied after create and RETRIED: the box may be mid
   * snapshot restore when the first PUT lands. Resume a confirmed pause and
   * wait through other transitional states before attempting the PUT.
   * Returns false if the window closes without success; the caller fails closed.
   */
  private async applyHostEgress(user: AuthenticatedUser, sandboxId: string, hostIp: string): Promise<boolean> {
    // "internet + one private host": the fabric honours this shape though the
    // route contract forbids it, so it is built here and never parsed through it.
    const policy = { allowInternetAccess: true, allowOut: [`${hostIp}/32`] } as unknown as SandboxNetworkPolicy
    const deadline = this.now() + this.healthPollTimeoutMs
    let lastError: unknown
    while (this.now() < deadline) {
      try {
        const detail = await this.sandboxes.getSandbox(user, sandboxId)
        if (detail.state === 'paused') {
          try {
            await this.sandboxes.resume(user, sandboxId, {} as ResumeBody)
          } catch (resumeError) {
            if (isSandboxGone(resumeError)) throw resumeError
            /* already running, or racing another resume — the next PUT decides */
          }
        }
        if (detail.state !== 'running') { await sleep(300); continue }
        await this.sandboxes.updateNetwork(user, sandboxId, policy)
        return true
      } catch (error) {
        // The sandbox was torn down underneath us (idle reaper or supervision).
        // Retrying for 30s is pointless and delays failure; surface it immediately.
        if (isSandboxGone(error)) throw new VelosUpstreamError('the agent sandbox was torn down during startup')
        lastError = error
        await sleep(300)
      }
    }
    this.log.warn(
      { sandboxId, err: lastError },
      'velos: host-egress policy could not be applied in time; platform inference cannot start (is cube-egress up?)',
    )
    return false
  }

  /** Resolve this host's own egress IP (dev MCP reachability). Cached. */
  private resolveHostIp(): string | null {
    if (this.hostIp !== null) return this.hostIp
    try {
      const out = execSync('ip route get 1.1.1.1', { encoding: 'utf8', timeout: 3000 })
      this.hostIp = /src\s+(\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null
    } catch {
      this.hostIp = null
    }
    return this.hostIp
  }

  /**
   * Resolve the MCP plan for a new sandbox, or null when platform tools are off
   * / unconfigured. `url` is the MCP endpoint reachable from inside the sandbox;
   * `allowHostIp` (dev) is the host to add to the sandbox's egress allow-list.
   */
  private inferenceBaseUrl(): string {
    if (this.aiBaseUrl) return this.aiBaseUrl
    const host = this.mcp.allowHost ? this.resolveHostIp() : null
    if (!host) throw new VelosValidationError('The platform model endpoint is not configured.')
    return `http://${host}:${this.apiPort}/api/v1/ai/v1`
  }

  private mcpPlan(): { url: string; allowHostIp: string | null } | null {
    if (!this.mcp.enabled || this.keys === null) return null
    let hostIp: string | null = null
    if (this.mcp.allowHost) {
      hostIp = this.resolveHostIp()
      if (hostIp === null) {
        this.log.warn('velos: MCP allowHost is set but the host IP could not be resolved; skipping MCP')
        return null
      }
    }
    const url = this.mcp.url !== '' ? this.mcp.url : hostIp !== null ? `http://${hostIp}:${this.apiPort}/mcp` : ''
    if (url === '') return null
    return { url, allowHostIp: hostIp }
  }

  /**
   * opencode's project config, written to `/workspace/opencode.json` before the
   * server starts. Besides the first-turn latency trims, this defines the
   * **Velos Agent** persona — a custom primary agent whose system prompt gives
   * it its identity and an explanation of the Corevelos platform — and, when an
   * MCP is provisioned, connects it to the Corevelos MCP so it can orchestrate
   * the platform (list templates, start/stop sandboxes, …) via the per-
   * conversation runtime token. Inference authentication references a guest environment variable.
   */
  private async buildStartupConfig(
    ref: VelosModelRef,
    mcpUrl?: string,
    subjectId?: string,
    credentialId?: string | null,
  ): Promise<{ configJson: string; apiKey?: string }> {
    const selected = await this.platformModel(ref.providerId, ref.modelId, subjectId, credentialId)
    const providerKey = selected.providerId
    const modelRef = `${providerKey}/${selected.modelId}`
    const mcpOn = mcpUrl !== undefined

    const config: Record<string, unknown> = {
      $schema: 'https://opencode.ai/config.json',
      ...VELOS_RUNTIME_DEFAULTS,
      model: modelRef,
      small_model: modelRef,
      permission: VELOS_PERMISSION_CONFIG.permission,
      agent: {
        velos: {
          ...VELOS_PERMISSION_CONFIG.agent.velos,
          description: 'Velos Agent — the Corevelos platform coding agent',
          mode: 'primary',
          model: modelRef,
          prompt: velosAgentPrompt(),
          // Enable the corevelos MCP tools and opencode's skill tool for this agent.
          ...(mcpOn ? { tools: { 'corevelos*': true, skill: true } } : {}),
        },
      },
    }
    if (mcpOn) {
      // OpenCode v1.19 uses this fallback for calls, separately from connection
      // discovery. Let the backend return its bounded timeout/error before the
      // client abandons the result; preserve the shorter connection timeout.
      config.experimental = { mcp_timeout: (this.mcp.timeoutMs ?? 360_000) + 15_000 }
    }
    const baseUrl = selected.usesManagedGateway ? this.inferenceBaseUrl() : selected.baseUrl
    const reasoning = selected.reasoningConfig ?? velosReasoningConfig(selected.upstreamModel)
    config.enabled_providers = [providerKey]
    config.provider = {
      [providerKey]: {
        npm: selected.npmPackage ?? '@ai-sdk/openai-compatible',
        name: selected.providerName,
        options: {
          ...(baseUrl ? { baseURL: baseUrl } : {}),
          apiKey: '{env:COREVELOS_AI_TOKEN}',
        },
        models: {
          [selected.modelId]: {
            name: selected.modelName,
            ...reasoning,
            limit: { context: selected.contextTokens, output: selected.maxOutputTokens },
          },
        },
      },
    }
    if (mcpUrl !== undefined) {
      config.mcp = {
        corevelos: {
          type: 'remote',
          url: mcpUrl,
          enabled: true,
          // The token is NEVER written to disk: opencode substitutes the guest
          // env var we inject at boot. `oauth:false` keeps the headless agent on
          // the bearer path (no interactive OAuth).
          oauth: false,
          headers: { Authorization: 'Bearer {env:COREVELOS_MCP_TOKEN}' },
        },
      }
    }
    return {
      configJson: JSON.stringify(config),
      ...(selected.apiKey !== undefined ? { apiKey: selected.apiKey } : {}),
    }
  }


  async abort(user: AuthenticatedUser, id: string): Promise<void> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    // The client may still show the previous lifecycle state during startup.
    if (conv.state === 'starting') { await this.stopConversation(user, conv); return }
    if (conv.state !== 'active' || conv.sandboxId === null || conv.opencodeSessionId === null) return
    try {
      await this.opencode.abort(await this.acquireTarget(user, conv), conv.opencodeSessionId)
    } catch (error) {
      this.log.warn({ err: error, conversationId: id }, 'velos: abort failed')
      throw this.mapUpstream(error, 'could not interrupt the agent')
    }
  }

  async respondPermission(
    user: AuthenticatedUser,
    id: string,
    permissionId: string,
    response: string,
  ): Promise<void> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.state !== 'active' || conv.opencodeSessionId === null) {
      throw new VelosConflictError('no running agent to answer')
    }
    await this.opencode.respondPermission(
      await this.acquireTarget(user, conv),
      conv.opencodeSessionId,
      permissionId,
      response,
    )
  }

  async stop(user: AuthenticatedUser, id: string): Promise<VelosConversation> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    await this.stopConversation(user, conv)
    const after = await this.store.getConversation(id)
    return this.toConversationView(after ?? conv)
  }

  /** Mirror what we can, kill the sandbox, mark stopped. Used by stop() and the reaper. */
  private async stopConversation(user: AuthenticatedUser, conv: VelosConversationRecord, attempt = 0): Promise<void> {
    const cleanupId = randomBase62(24)
    const stopped = await this.store.transitionState(conv.id, conv.state, 'stopped', { startupId: cleanupId, runtimeRenewAt: null }, this.now(), conv.startupId)
    if (stopped === null) {
      const latest = await this.store.getConversation(conv.id)
      if (latest === null) return
      if (attempt >= 3) throw new VelosConflictError('conversation changed while stopping; retry shortly')
      return this.stopConversation(user, await this.assertOwned(user, latest), attempt + 1)
    }
    this.mirrors.delete(conv.id)
    if (conv.state === 'active') {
      try { await this.mirrorHistory(user, stopped) }
      catch { this.log.warn({ conversationId: conv.id }, 'velos: final mirror failed') }
    }
    // Failed revocation/kill leaves its durable binding available for Stop/reaper retry.
    await this.revokeMcpKey(stopped)
    if (stopped.sandboxId !== null) await this.retireSandbox(user, stopped.sandboxId)
    await this.store.transitionState(conv.id, 'stopped', 'stopped', {
      startupId: null, sandboxId: null, opencodeSessionId: null, serverPassword: null, mcpKeyId: null,
    }, this.now(), cleanupId)
    this.audit.record(user, { action: 'velos.conversation.stop', resourceType: 'velos_conversation', resourceId: conv.id })
  }

  /**
   * Restart the opencode server inside an already-resumed sandbox so it
   * reconnects the remote corevelos MCP (which does not survive the freeze).
   * The VM disk is intact, so opencode reloads its persisted session and the
   * working directory is untouched; only the server process is replaced. The
   * one-time MCP token was never stored, so a fresh runtime token is issued
   * against the same usage identity and both old audiences are retired. Credential
   * issuance must succeed before the server restarts. Returns its new binding.
   */
  private async restartOpencode(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
  ): Promise<VelosConversationRecord> {
    if (conv.sandboxId === null || conv.serverPassword === null) return conv
    const sandboxId = conv.sandboxId
    const serverPassword = this.cipher.open(conv.serverPassword)
    let result = conv
    let mcpToken: string | undefined
    const plan = this.mcpPlan()
    const hostIp = this.mcp.allowHost ? this.resolveHostIp() : null
    if (hostIp && !await this.applyHostEgress(user, sandboxId, hostIp))
      throw new VelosUpstreamError('The agent cannot reach the platform model gateway.')
    if (!this.keys) throw new VelosValidationError('Platform model credentials are not configured.')
    const minted = await this.keys.create(conv.ownerSub, `velos-agent:${conv.id}`, conv.organizationId,
      conv.projectId ?? await this.projects.resolveForCreate(user, undefined), conv.id, this.credentialLeaseSeconds, conv.startupId, conv.runtimeExpiresAt!)
    const aiToken = minted.aiToken
    if (plan) mcpToken = minted.token
    const updated = await this.store.transitionState(conv.id, 'starting', 'starting', { mcpKeyId: minted.record.keyId }, this.now(), conv.startupId)
    if (updated === null) {
      await this.keys.revoke(conv.ownerSub, minted.record.keyId)
      throw new VelosConflictError('agent startup was cancelled')
    }
    result = updated
    if (conv.mcpKeyId !== null && conv.mcpKeyId !== minted.record.keyId) await this.keys.revoke(conv.ownerSub, conv.mcpKeyId)
    if (conv.providerId === null || conv.modelId === null) throw new VelosValidationError('Choose a platform model.')
    const startup = await this.buildStartupConfig({ providerId: conv.providerId, modelId: conv.modelId }, plan?.url, conv.subjectId, conv.credentialId)
    const file = { path: '/workspace/opencode.json', content: startup.configJson }
    const effectiveAiToken = startup.apiKey ?? aiToken
    const launch = velosLaunch(this.opencodePort, [file, ...(mcpToken ? velosKnowledgeFiles() : [])],
      mcpToken ? retiredVelosKnowledgePaths : [])
    if (conv.startupId !== null) await this.assertStartup(conv.id, conv.startupId)
    // Kill the thawed server, then start a fresh one. The bracket in `serv[e]`
    // keeps pkill's own `/bin/sh -c …` cmdline from matching itself.
    await this.sandboxes.runCommand(user, sandboxId, {
      command: "pkill -f 'opencode serv[e]' || true",
      cwd: '/workspace',
      timeoutMs: 10_000,
      background: false,
      stdin: false,
    })
    await this.sandboxes.startCommand(user, sandboxId, {
      command: launch.command,
      cwd: '/workspace',
      timeoutMs: Math.max(1, conv.runtimeExpiresAt! - this.now()),
      background: true,
      stdin: false,
      envs: {
        ...VELOS_SERVER_ENV,
        ...launch.envs,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(VELOS_RUNTIME_DEFAULTS),
        OPENCODE_SERVER_PASSWORD: serverPassword,
        COREVELOS_AI_TOKEN: effectiveAiToken,
        ...(mcpToken !== undefined ? { COREVELOS_MCP_TOKEN: mcpToken } : {}),
      },
    })
    return result
  }

  private async revokeMcpKey(conv: VelosConversationRecord): Promise<void> {
    if (this.keys === null || conv.mcpKeyId === null) return
    try {
      if (await this.keys.revoke(conv.ownerSub, conv.mcpKeyId)) {
        this.audit.record(this.syntheticUser(conv), { action: 'velos.credential.retired', resourceType: 'velos_conversation', resourceId: conv.id,
          details: { runtimeId: conv.mcpKeyId } })
      }
    } catch (error) {
      this.log.warn({ err: error, conversationId: conv.id }, 'velos: MCP credential retirement failed')
      throw new VelosUpstreamError('The agent credential could not be retired. Retry the operation shortly.')
    }
  }

  /** Read-only runtime observation. Never starts/restarts a VM or sends a prompt. */
  async workStatus(user: AuthenticatedUser, id: string): Promise<VelosWorkStatus> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    const base = (): Pick<VelosWorkStatus, 'observedAt' | 'validForMs' | 'lastProgressAt' | 'requestMessageId'> => ({ observedAt: iso(this.now()), validForMs: 15_000, lastProgressAt: null, requestMessageId: null })
    if (conv.state === 'starting') return { ...base(), state: this.now() - conv.updatedAt > 120_000 ? 'quiet' : 'starting', reason: this.now() - conv.updatedAt > 120_000 ? 'startup_delayed' : 'startup' }
    if (conv.state !== 'active') return { ...base(), validForMs: 30_000, state: conv.state === 'draft' ? 'idle' : conv.state === 'error' ? 'failed' : conv.state, reason: conv.state === 'draft' ? 'ready' : conv.state === 'error' ? 'error' : 'inactive' }
    if (conv.sandboxId === null || conv.opencodeSessionId === null) return { ...base(), state: 'interrupted', reason: 'runtime_missing' }
    const key = `${id}:${conv.sandboxId}:${conv.opencodeSessionId}`
    const pending = this.workProbes.get(key)
    if (pending) return pending
    const read = (async (): Promise<VelosWorkStatus> => {
      try {
        const evidence = await this.opencode.inspectRuntime(await this.acquireTarget(user, conv), conv.opencodeSessionId!)
        const at = this.now()
        const progress = activityFingerprint(evidence, at)
        const observation = await this.store.observeWork({ conversationId: id, sandboxId: conv.sandboxId!, sessionId: conv.opencodeSessionId!, fingerprint: progress.fingerprint, progressAt: progress.progressAt, at, runtime: evidence.status.type })
        if (!observation) return { ...base(), state: 'checking', reason: 'changed' }
        const status = classifyActivity(evidence, observation, at)
        if (evidence.status.type === 'idle' && conv.lastError !== null) return { ...base(), state: 'failed', reason: 'error' }
        return { ...base(), ...status, lastProgressAt: iso(observation.progressAt), validForMs: status.state === 'idle' ? 30_000 : 15_000 }
      } catch (error) {
        if (isSandboxGone(error) || (error instanceof OpencodeHttpError && error.status === 404)) return { ...base(), state: 'interrupted', reason: 'runtime_missing' }
        if (error instanceof OpencodeHttpError && [401, 403].includes(error.status)) return { ...base(), state: 'interrupted', reason: 'runtime_auth' }
        return { ...base(), state: 'unavailable', reason: 'network' }
      }
    })()
    this.workProbes.set(key, read)
    try { return await read } finally { if (this.workProbes.get(key) === read) this.workProbes.delete(key) }
  }

  async listMessages(user: AuthenticatedUser, id: string): Promise<VelosMessage[]> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    const rows = await this.store.listMessages(conv.id)
    return rows.map((r) => this.toMessageView(r))
  }

  async displayMessages(user: AuthenticatedUser, id: string, query: VelosMessagePageQuery): Promise<ListVelosMessagesResponse> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    // Refresh only the live tail. Historic pages are immutable and do not need
    // another upstream full-history fetch when the user pages backwards.
    const scopedPrompt = query.requestMessageId === undefined ? null : await this.store.getMessage(conv.id, query.requestMessageId)
    if (query.requestMessageId !== undefined && scopedPrompt?.role !== 'user') throw new VelosNotFoundError('request not found')
    const runtime = conv.state === 'active' && query.requestMessageId === undefined && query.beforeSeq === undefined && query.afterSeq === undefined
      ? (await this.messageSnapshot(user, id)).runtime : undefined
    const rows = await this.store.messagePage(conv.id, query.beforeSeq, query.afterSeq, query.requestMessageId)
    let bytes = 0
    const displayBudget = VELOS_PAGE_BYTES - 32_768 // Leave room for bounded request metadata.
    const messages: VelosMessage[] = []
    for (const row of rows) {
      const message = presentVelosMessage(this.toMessageView(row), row.role === 'user' ? 0 : undefined)
      const size = Buffer.byteLength(JSON.stringify(message))
      if (messages.length >= VELOS_MESSAGES_PER_PAGE || (messages.length > 0 && bytes + size > displayBudget)) break
      messages.push(message); bytes += size
    }
    messages.sort((a, b) => a.seq - b.seq)
    // A bounded activity window can start midway through a long tool run. Keep
    // its prompt alongside it, without pulling the whole turn into memory/UI.
    const parentId = (messages[0]?.info as { parentID?: string } | undefined)?.parentID
    const prompt = scopedPrompt ?? (messages[0]?.role === 'assistant'
      ? typeof parentId === 'string' ? await this.store.getMessage(conv.id, parentId) : await this.store.precedingUserMessage(conv.id, messages[0].seq) : null)
    let context = prompt === null ? undefined : presentVelosMessage(this.toMessageView(prompt), 0)
    let contextBytes = context === undefined ? 0 : Buffer.byteLength(JSON.stringify(context))
    while (messages.length > 1 && (messages.length + (context === undefined ? 0 : 1) > VELOS_MESSAGES_PER_PAGE || bytes + contextBytes > displayBudget)) {
      const removed = query.afterSeq === undefined ? messages.shift()! : messages.pop()!
      bytes -= Buffer.byteLength(JSON.stringify(removed))
      if (messages[0]?.role === 'user') { context = undefined; contextBytes = 0 }
    }
    const first = messages[0]?.seq ?? 0, last = messages.at(-1)?.seq ?? 0
    const range = query.requestMessageId === undefined ? null : await this.store.messageRange(conv.id, query.requestMessageId)
    const max = range?.last ?? await this.store.maxSeq(conv.id)
    // Do not offer a final history page containing only the contextual prompt.
    const oldest = context !== undefined && context.seq + 1 === first ? context.seq : first
    const requestIds = [...new Set([...(context?.role === 'user' ? [context.opencodeMessageId] : []), ...messages.flatMap(message => {
      const parent = (message.info as { parentID?: unknown })?.parentID
      return message.role === 'user' ? [message.opencodeMessageId] : typeof parent === 'string' ? [parent] : []
    })])]
    const turns = await this.store.turnSummaries(conv.id, requestIds)
    return { messages, ...(context === undefined ? {} : { context }), turns, runtime, page: { olderThan: range === null ? oldest > 1 ? oldest : null : first > range.first && range.first > 0 ? first : null, newerThan: last > 0 && last < max ? last : null } }
  }

  async displayMessage(user: AuthenticatedUser, id: string, messageId: string, partOffset: number): Promise<VelosMessage> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    const message = await this.store.getMessage(conv.id, messageId)
    if (message === null) throw new VelosNotFoundError('message not found')
    return presentVelosMessage(this.toMessageView(message), partOffset)
  }

  async messageContent(user: AuthenticatedUser, id: string, messageId: string, query: { partOffset: number; partId?: string; field?: 'text' | 'output'; offset: number }) {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    const message = await this.store.getMessage(conv.id, messageId)
    if (message === null) throw new VelosNotFoundError('message not found')
    const parts = Array.isArray(message.parts) ? message.parts as Array<Record<string, unknown>> : []
    const part = query.partId === undefined ? parts[query.partOffset] : parts.find(p => p.id === query.partId)
    if (part === undefined) throw new VelosNotFoundError('message part not found')
    const state = part.state as { output?: unknown; error?: unknown } | undefined
    const raw = query.field === 'output' ? state?.output ?? state?.error : part.text
    const content = typeof raw === 'string' ? raw : ''
    const offset = Math.min(query.offset, content.length)
    const text = content.slice(offset, offset + VELOS_TEXT_PREVIEW)
    const end = offset + text.length
    return { text, offset, totalChars: content.length, nextOffset: end < content.length ? end : null, before: content.slice(Math.max(0, offset - 1), offset), after: content.slice(end, end + 1) }
  }

  /** A fresh upstream snapshot makes SSE loss/reconnect and API restarts recoverable. */
  async messageSnapshot(user: AuthenticatedUser, id: string): Promise<ListVelosMessagesResponse> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    // Draft/startup/inactive history reads do not attempt a runtime connection.
    // Reporting them as an outage poisons the live-tail cache during activation.
    if (conv.state !== 'active') return { messages: await this.listMessages(user, id) }
    if (conv.opencodeSessionId === null) {
      return { messages: await this.listMessages(user, id), runtime: { status: 'unavailable' } }
    }
    const pending = this.snapshots.get(id)
    if (pending !== undefined) return pending
    const read = (async () => {
      let status: 'idle' | 'busy' | 'retry' | 'unavailable' = 'unavailable'
      let stage = 'acquire_target'
      try {
        const target = await this.acquireTarget(user, conv)
        // Upgrade recovery also works after an API restart or SSE disconnect.
        // Keep transcript reads available if a permission endpoint is down.
        await this.opencode.approvePendingPermissions(target, conv.opencodeSessionId!).catch(() => {
          this.log.warn({ conversationId: id }, 'velos: pending sandbox approval recovery failed')
        })
        stage = 'list_messages'
        const messages = await this.opencode.listMessages(target, conv.opencodeSessionId!)
        stage = 'persist_messages'
        await this.persistMessages(id, messages)
        stage = 'session_status'
        status = await this.opencode.sessionStatus(target, conv.opencodeSessionId!)
        if (status !== 'idle') await this.store.bumpActivity(id, this.now())
      } catch (error) {
        this.log.warn({ conversationId: id, sandboxId: conv.sandboxId, sessionId: conv.opencodeSessionId, stage,
          failure: error instanceof OpencodeHttpError ? 'http' : error instanceof AppError ? 'platform' : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'transport',
          ...(error instanceof OpencodeHttpError ? { status: error.status } : error instanceof AppError ? { status: error.statusCode, code: error.code } : {}),
        }, 'velos: transcript runtime observation failed')
        // The durable transcript remains readable during an upstream outage.
      }
      return { messages: await this.listMessages(user, id), runtime: { status } }
    })()
    this.snapshots.set(id, read)
    try { return await read } finally { if (this.snapshots.get(id) === read) this.snapshots.delete(id) }
  }


  // ── Workspace file proxy ───────────────────────────────────────────────────

  private readonly workspaceReads = new Map<string, number>()

  /** Browser reads never start/resume an agent, queue guest work or enter the
   * OpenCode tool stream. Ownership and authorization checks stay shared. */
  private async readWorkspace(user: AuthenticatedUser, id: string, operation: 'list' | 'read', path: string, offset = 0): Promise<unknown> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.state !== 'active' || conv.sandboxId === null) throw new VelosConflictError('Workspace files are available while the agent is running.')
    if (!VelosWorkspacePathSchema.safeParse(path).success) throw new VelosValidationError('Use a relative workspace path without traversal or control characters.')
    const running = this.workspaceReads.get(id) ?? 0
    if (running >= 2) throw new AppError(429, 'rate_limited', 'Another workspace read is finishing. Try again shortly.')
    this.workspaceReads.set(id, running + 1)
    try {
      const sandbox = await this.sandboxes.getSandbox(user, conv.sandboxId)
      if (sandbox.state !== 'running') throw new VelosConflictError('Workspace files are available while the sandbox is running.')
      const result = await this.sandboxes.runCommand(user, conv.sandboxId, { command: workspaceCommand({ operation, path, offset }), timeoutMs: 5_000, background: false, stdin: false })
      if (result.exitCode !== 0 || result.stdout.length > 2 * 1024 * 1024) throw new VelosUpstreamError('The workspace reader could not finish. Try again.')
      let data: { error?: string }
      try { data = JSON.parse(result.stdout) as { error?: string } } catch { throw new VelosUpstreamError('The workspace reader returned an invalid response.') }
      if (!data || typeof data !== 'object') throw new VelosUpstreamError('The workspace reader returned an invalid response.')
      if (data.error === 'not_found') throw new VelosNotFoundError('This workspace path no longer exists.')
      if (data.error === 'forbidden') throw new AppError(403, 'forbidden', 'This path cannot be opened. Symbolic links and paths outside the workspace are unavailable.')
      if (data.error === 'directory_too_large') throw new AppError(413, 'payload_too_large', 'This folder exceeds the 10,000-entry browsing limit. Use the agent to inspect a smaller folder.')
      if (data.error) throw new VelosUpstreamError('The workspace is temporarily unavailable.')
      return data
    } finally {
      const remaining = (this.workspaceReads.get(id) ?? 1) - 1
      if (remaining === 0) this.workspaceReads.delete(id)
      else this.workspaceReads.set(id, remaining)
    }
  }

  async listWorkspaceFiles(user: AuthenticatedUser, id: string, path: string, offset: number): Promise<VelosFileListResponse> {
    const data = VelosWorkspaceFileListSchema.safeParse(await this.readWorkspace(user, id, 'list', path, offset))
    if (!data.success || data.data.page.offset !== offset || (data.data.page.nextOffset !== null && data.data.page.nextOffset <= offset)) throw new VelosUpstreamError('The workspace returned an invalid directory listing.')
    return data.data
  }

  async previewWorkspaceFile(user: AuthenticatedUser, id: string, path: string): Promise<VelosFileContentResponse> {
    const data = VelosFilePreviewSchema.safeParse(await this.readWorkspace(user, id, 'read', path))
    if (!data.success || data.data.path !== path || Buffer.byteLength(data.data.content, 'utf8') > VELOS_FILE_PREVIEW_BYTES) throw new VelosUpstreamError('The workspace returned an invalid file preview.')
    return data.data
  }

  async listFiles(user: AuthenticatedUser, id: string, path: string): Promise<VelosFileNode[]> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.sandboxId === null) return []
    const raw = await this.opencode.listFiles(await this.acquireTarget(user, conv), path)
    if (!Array.isArray(raw)) return []
    return raw.map((node) => {
      const n = node as Record<string, unknown>
      const type = n.type === 'directory' || n.directory === true ? 'directory' : 'file'
      return { name: String(n.name ?? ''), path: String(n.path ?? n.name ?? ''), type }
    })
  }

  async readFile(user: AuthenticatedUser, id: string, path: string): Promise<{ path: string; content: string }> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.sandboxId === null) throw new VelosConflictError('conversation has no live sandbox')
    const raw = (await this.opencode.readFile(await this.acquireTarget(user, conv), path)) as Record<string, unknown>
    const content = typeof raw?.content === 'string' ? raw.content : typeof raw === 'string' ? raw : ''
    return { path, content }
  }

  // ── History mirror ─────────────────────────────────────────────────────────

  private async mirrorHistory(user: AuthenticatedUser, conv: VelosConversationRecord): Promise<void> {
    if (conv.sandboxId === null || conv.opencodeSessionId === null) return
    const target = await this.acquireTarget(user, conv)
    const messages = await this.opencode.listMessages(target, conv.opencodeSessionId)
    await this.persistMessages(conv.id, messages)
  }

  /** Map opencode `{info, parts}` messages to rows and upsert them (idempotent). */
  private async persistMessages(
    conversationId: string,
    messages: Array<{ info?: Record<string, unknown>; parts?: unknown }>,
  ): Promise<void> {
    const rows: VelosMessageRecord[] = messages.map((m, index) => {
      const info = (m.info ?? {}) as Record<string, unknown>
      const created =
        typeof (info.time as { created?: number })?.created === 'number'
          ? (info.time as { created: number }).created
          : this.now()
      return {
        id: `vmsg_${randomBase62(16)}`,
        conversationId,
        opencodeMessageId: String(info.id ?? `${conversationId}:${index}`),
        seq: index + 1,
        role: String(info.role ?? 'assistant'),
        info,
        parts: m.parts ?? [],
        createdAt: created,
      }
    })
    if (rows.length > 0) await this.store.upsertMessages(rows)
  }

  /** Distinguish a network outage from a guest paused or removed by the host.
   * Do not keep a background observer alive forever for an expired sandbox. */
  private async recoverUnavailableRuntime(conv: VelosConversationRecord, state?: SandboxStateDto): Promise<void> {
    const user = this.syntheticUser(conv)
    let gone = false
    if (state === undefined) {
      try { state = (await this.sandboxes.getSandbox(user, conv.sandboxId!)).state }
      catch (error) { gone = isSandboxGone(error) }
    }
    if (!gone && state !== 'paused') return
    const current = await this.store.getConversation(conv.id)
    if (current?.state !== 'active' || current.sandboxId !== conv.sandboxId || current.opencodeSessionId !== conv.opencodeSessionId) return
    if (gone) await this.stopConversation(user, current)
    else await this.store.transitionState(conv.id, 'active', 'paused', { runtimeRenewAt: null }, this.now(), undefined, current.lastActivityAt)
  }

  /**
   * Consume the agent's reply server-side and mirror it to Postgres as it
   * grows — independent of whether a browser is holding the SSE view open. This
   * is what guarantees the answer lands even if the client stream drops; the
   * browser's `/events` SSE is a live view layered on top, not the source of
   * truth. Polls opencode's message list (no dependency on event-shape details)
   * until this request's final assistant message and idle status agree, the
   * sandbox is gone or the service shuts down. Async admission can remain idle
   * before its user parts and first assistant message have been saved.
   */
  private scheduleBackgroundMirror(id: string, messageId: string): void {
    if (this.mirrorShutdown.signal.aborted) return
    const generation = randomBase62(16)
    this.mirrors.set(id, generation)
    let failures = 0
    const task = (async () => {
      while (this.mirrors.get(id) === generation && !this.mirrorShutdown.signal.aborted) {
        await backgroundDelay(Math.min(10_000, 1200 * 2 ** Math.min(failures, 4)), undefined, { signal: this.mirrorShutdown.signal })
        if (this.mirrors.get(id) !== generation || this.mirrorShutdown.signal.aborted) return
        try {
          const conv = await this.store.getConversation(id)
          if (conv?.state !== 'active' || conv.opencodeSessionId === null) return
          const snapshot = await this.messageSnapshot(this.syntheticUser(conv), id)
          const last = snapshot.messages.at(-1)
          if (snapshot.runtime?.status === 'idle' && last?.role === 'assistant'
            && (last.info as { parentID?: string })?.parentID === messageId
            && isVelosAssistantFinished(last.info, last.parts)) return
          failures = snapshot.runtime?.status === 'unavailable' ? failures + 1 : 0
          if (failures === 1 || (failures > 0 && failures % 6 === 0)) await this.recoverUnavailableRuntime(conv)
          // Network outages retry without replaying the prompt.
        } catch {
          if (failures++ === 0) this.log.warn({ conversationId: id }, 'velos: background mirror will retry')
        }
      }
    })().catch(() => {
      if (!this.mirrorShutdown.signal.aborted) this.log.warn({ conversationId: id }, 'velos: background mirror failed')
    }).finally(() => {
      if (this.mirrors.get(id) === generation) this.mirrors.delete(id)
      this.mirrorTasks.delete(task)
    })
    this.mirrorTasks.add(task)
  }

  /** Drain observers before the pool closes. This never stops the guest task. */
  async close(): Promise<void> {
    this.mirrorShutdown.abort()
    this.mirrors.clear()
    await Promise.allSettled(this.mirrorTasks)
  }

  /** Mirror by id with a synthetic user — the event hub's entry point. */
  async mirrorConversation(id: string): Promise<void> {
    const conv = await this.store.getConversation(id)
    if (conv === null) return
    try {
      await this.mirrorHistory(this.syntheticUser(conv), conv)
    } catch (error) {
      this.log.warn({ err: error, conversationId: id }, 'velos: mirror failed')
    }
  }

  // ── Event stream (proxied from opencode, filtered to this session) ─────────

  /**
   * Yield this conversation's opencode events until `signal` aborts or the
   * stream ends. opencode's `/event` bus is global across sessions, so events
   * for another session are dropped. History is re-mirrored (debounced) on the
   * events that mean the transcript changed, which is what makes `stopIdle`
   * lossless. A conversation that is not live yields nothing and returns.
   */
  async *streamEvents(
    user: AuthenticatedUser,
    id: string,
    signal: AbortSignal,
  ): AsyncGenerator<OpencodeEvent> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.state !== 'active' || conv.sandboxId === null || conv.opencodeSessionId === null) return
    await this.store.bumpActivity(id, this.now())
    const target = await this.acquireTarget(user, conv)
    const sessionId = conv.opencodeSessionId
    let lastMirror = 0
    for await (const event of this.opencode.openEventStream(target, signal)) {
      if (event.type === 'permission.asked' || event.type === 'permission.updated') {
        try {
          const approved = await this.opencode.approvePendingPermissions(target, sessionId)
          if (typeof event.properties?.id === 'string' && approved.includes(event.properties.id)) continue
        } catch {
          this.log.warn({ conversationId: id }, 'velos: sandbox approval recovery failed')
        }
      }
      const sid = eventSessionId(event)
      if (sid !== null && sid !== sessionId) continue
      yield event
      if (event.type === 'session.idle' || event.type === 'message.updated' || event.type === 'session.error') {
        const nowMs = this.now()
        if (event.type !== 'message.updated' || nowMs - lastMirror > 1500) {
          lastMirror = nowMs
          void this.mirrorConversation(id)
        }
      }
    }
  }

  // ── Reaper hooks (synthetic user, compare-and-set guarded) ─────────────────

  async pauseIdle(id: string): Promise<void> {
    const conv = await this.store.getConversation(id)
    if (conv === null || conv.state !== 'active') return
    if (conv.sandboxId === null || conv.opencodeSessionId === null) {
      await this.stopConversation(this.syntheticUser(conv), conv)
      return
    }
    try {
      // Also repairs permissions and persists the final response before freezing
      // a guest. This path works after a restart with no in-memory mirror/viewer.
      const snapshot = await this.messageSnapshot(this.syntheticUser(conv), id)
      if (snapshot.runtime?.status === 'unavailable') { await this.recoverUnavailableRuntime(conv); return }
      const latestUser = snapshot.messages.findLast(message => message.role === 'user')
      const last = snapshot.messages.at(-1)
      const unfinished = latestUser !== undefined && !(last?.role === 'assistant'
        && (last.info as { parentID?: string })?.parentID === latestUser.opencodeMessageId
        && isVelosAssistantFinished(last.info, last.parts))
      if (snapshot.runtime?.status !== 'idle' || unfinished) {
        await this.store.bumpActivity(id, this.now())
        if (latestUser && !this.mirrors.has(id)) this.scheduleBackgroundMirror(id, latestUser.opencodeMessageId)
        return
      }
    } catch { return } // Do not freeze a possibly busy agent while its status is unavailable.
    const cleanupId = randomBase62(24)
    const claimed = await this.store.transitionState(id, 'active', 'paused', { startupId: cleanupId, runtimeRenewAt: null }, this.now(), undefined, conv.lastActivityAt)
    if (claimed === null) return
    try {
      await this.revokeMcpKey(conv)
      await this.sandboxes.pause(this.syntheticUser(conv), conv.sandboxId)
      await this.store.transitionState(id, 'paused', 'paused', { startupId: null }, this.now(), cleanupId)
    } catch (error) {
      await this.store.transitionState(id, 'paused', 'active', { startupId: null, runtimeRenewAt: this.now() + 30_000 }, this.now(), cleanupId)
      this.log.warn({ conversationId: id }, 'velos: idle pause failed')
    }
  }

  /** Durable claims distribute supervision across replicas, independently of
   * viewers, live streams and the in-memory mirror. Never replay a prompt. */
  async maintainRuntimeLeases(limit = 20): Promise<number> {
    if (this.mirrorShutdown.signal.aborted) return 0
    const claims = await this.store.claimRuntimeRenewals(this.now(), limit)
    let index = 0
    await Promise.all(Array.from({ length: Math.min(4, claims.length) }, async () => {
      while (index < claims.length) {
        const claim = claims[index++]!
        try { await this.maintainRuntime(claim) }
        catch { this.log.warn({ conversationId: claim.id }, 'velos: runtime supervision will retry') }
      }
    }))
    return claims.length
  }

  private async maintainRuntime(claim: VelosConversationRecord): Promise<void> {
    const next = (): number => Math.min(this.now() + this.runtimeRenewMs, claim.runtimeExpiresAt!)
    const retryAt = (): number => Math.min(this.now() + 30_000, claim.runtimeExpiresAt!)
    if (claim.runtimeExpiresAt === null || claim.sandboxId === null || claim.opencodeSessionId === null || claim.mcpKeyId === null) return
    if (claim.runtimeExpiresAt <= this.now()) {
      await this.pauseRuntime(claim, 'This run reached its time limit. Your workspace is saved. Send a message to continue.')
      return
    }
    try {
      const current = await this.store.getConversation(claim.id)
      if (current?.state !== 'active' || current.runtimeRenewAt !== claim.runtimeRenewAt || current.mcpKeyId !== claim.mcpKeyId) return
      if (!await this.authorizeRuntime(claim.ownerSub, claim.organizationId)) {
        await this.pauseRuntime(claim, 'This run was paused because its workspace access is no longer available.')
        return
      }
      const snapshot = await this.messageSnapshot(this.syntheticUser(claim), claim.id)
      if (snapshot.runtime?.status === 'unavailable') {
        await this.recoverUnavailableRuntime(claim)
        await this.store.finishRuntimeRenewal(claim, retryAt())
        return
      }
      const user = snapshot.messages.findLast(message => message.role === 'user')
      const last = snapshot.messages.at(-1)
      const finished = !user || (last?.role === 'assistant' && (last.info as { parentID?: string })?.parentID === user.opencodeMessageId && isVelosAssistantFinished(last.info, last.parts))
      if (snapshot.runtime?.status === 'idle' && finished) {
        // Viewing a completed chat must not renew compute or reset idle clocks.
        await this.store.finishRuntimeRenewal(claim, next())
        return
      }
      if (!this.keys?.renew || (this.keys.isActive && !await this.keys.isActive(claim.mcpKeyId))) {
        await this.pauseRuntime(claim, 'This run was paused because its credentials expired or were revoked. Your workspace is saved.')
        return
      }
      const native = await this.sandboxes.getSandbox(this.syntheticUser(claim), claim.sandboxId)
      if (native.state !== 'running') {
        await this.recoverUnavailableRuntime(claim, native.state)
        await this.store.finishRuntimeRenewal(claim, retryAt())
        return
      }
      // Tier policy and sandbox enforcement remain on the normal sandbox path.
      const seconds = Math.min(this.sandboxTimeoutSeconds, Math.ceil((claim.runtimeExpiresAt - this.now()) / 1000))
      if (seconds <= 0) { await this.pauseRuntime(claim, 'This run reached its time limit. Your workspace is saved.'); return }
      await this.sandboxes.setSandboxTimeout(this.syntheticUser(claim), claim.sandboxId, seconds, claim.runtimeExpiresAt)
      if (!await this.keys.renew(claim, this.credentialLeaseSeconds)) {
        await this.pauseRuntime(claim, 'This run was paused because its credentials expired or were revoked. Your workspace is saved.')
        return
      }
      await this.store.finishRuntimeRenewal(claim, next())
    } catch (error) {
      if (this.now() >= claim.runtimeExpiresAt) {
        await this.pauseRuntime(claim, 'This run reached its time limit. Your workspace is saved. Send a message to continue.')
        return
      }
      if (isSandboxGone(error)) { await this.recoverUnavailableRuntime(claim); return }
      if (error instanceof AppError && [400, 402, 403].includes(error.statusCode)) {
        await this.pauseRuntime(claim, 'This run was paused because access could not be renewed. Your workspace is saved.')
        return
      }
      // A transient SQL/network failure neither renews credentials nor starts
      // another sandbox. Retry well before the existing leases expire.
      await this.store.finishRuntimeRenewal(claim, retryAt())
    }
  }

  private async pauseRuntime(claim: VelosConversationRecord, reason: string): Promise<void> {
    const cleanupId = randomBase62(24)
    const paused = await this.store.pauseRuntime(claim, cleanupId, reason, this.now())
    if (!paused) return
    this.mirrors.delete(claim.id)
    try {
      await this.revokeMcpKey(paused)
      // Abort and final mirror are best effort; native pause is authoritative.
      try {
        const target = await this.acquireTarget(this.syntheticUser(paused), paused)
        await this.opencode.abort(target, paused.opencodeSessionId!)
        await this.mirrorHistory(this.syntheticUser(paused), paused)
      } catch { /* Transport/network failure must not prevent compute pause. */ }
      await this.sandboxes.pause(this.syntheticUser(paused), paused.sandboxId!)
      await this.store.transitionState(claim.id, 'paused', 'paused', { startupId: null }, this.now(), cleanupId)
      this.audit.record(this.syntheticUser(paused), { action: 'velos.runtime.pause', resourceType: 'velos_conversation', resourceId: claim.id })
    } catch (error) {
      // Preserve bindings for cleanup retry; never resume a half-cleaned run.
      await this.store.transitionState(claim.id, 'paused', 'active', { startupId: null, runtimeRenewAt: this.now() + 30_000 }, this.now(), cleanupId)
      throw error
    }
  }

  /** Reconcile an API crash between the durable pause claim and native pause. */
  async recoverPausedCleanup(claim: VelosConversationRecord): Promise<void> {
    const current = await this.store.getConversation(claim.id)
    if (current?.state !== 'paused' || !current.startupId || current.startupId !== claim.startupId) return
    await this.revokeMcpKey(current)
    if (current.sandboxId) {
      try {
        const native = await this.sandboxes.getSandbox(this.syntheticUser(current), current.sandboxId)
        if (native.state === 'running') await this.sandboxes.pause(this.syntheticUser(current), current.sandboxId)
      } catch (error) { if (!isSandboxGone(error)) throw error }
    }
    await this.store.transitionState(current.id, 'paused', 'paused', { startupId: null, runtimeRenewAt: null }, this.now(), current.startupId)
  }

  async stopIdle(id: string): Promise<void> {
    const conv = await this.store.getConversation(id)
    if (conv === null || !['paused', 'active', 'starting', 'error', 'stopped'].includes(conv.state)) return
    await this.stopConversation(this.syntheticUser(conv), conv)
  }


  private errMsg(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).slice(0, 500)
  }

}

/**
 * VelosService — the lifecycle state machine behind the Velos AI coding agent.
 *
 * Orchestrates conversation CRUD, workspace selection, lazy MicroVM provisioning,
 * OpenCode session supervision, live SSE proxying, and idle/lease maintenance.
 * Delegates config building (`configBuilder.ts`), BYOC credential CRUD
 * (`credentials.ts`), transcript mirroring/pagination (`transcript.ts`), and
 * workspace file browsing (`workspaceFiles.ts`) to focused helper modules.
 */
import { execSync } from 'node:child_process'
import { setTimeout as backgroundDelay } from 'node:timers/promises'
import type { FastifyBaseLogger } from 'fastify'
import {
  DEFAULT_VELOS_MODEL_ID,
  isVelosAssistantFinished,
  type CreateConversationBody,
  type CreateSandboxBody,
  type CreateVelosCredentialBody,
  type ListVelosMessagesResponse,
  type ResumeBody,
  type SandboxNetworkPolicy,
  type SandboxStateDto,
  type UpdateConversationBody,
  type VelosConversation,
  type VelosCredentialInfo,
  type VelosFileContentResponse,
  type VelosFileListResponse,
  type VelosFileNode,
  type VelosMessage,
  type VelosMessagePageQuery,
  type VelosModelRef,
  type VelosWorkStatus,
  type VelosWorkspaceEntryResponse,
} from '@corevelos/contract'

import type { AuditRecorder } from '../audit/service.js'
import { AppError } from '../errors.js'
import { scopeOf as subjectOf, type AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type {
  VelosDefaultModelSelection,
  VelosModelProvider,
  VelosResolvedRuntimeModel,
} from '../ports/velos.js'
import type { ProjectResolver } from '../projects/service.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { asVelosRuntimeActor } from '../services/internalActors.js'
import { egressProbeCommand, egressProbeFailure } from '../services/guestConnectivity.js'
import { randomBase62 } from '../webhooks/events.js'
import { activityFingerprint, classifyActivity } from './activity.js'
import { buildOpencodeStartupConfig, rewriteGuestEndpointUrl } from './configBuilder.js'
import { VelosCredentialsManager } from './credentials.js'
import type { VelosCredentialsStore } from './credentialsStore.js'
import type { VelosCipher } from './crypto.js'
import {
  VelosConflictError,
  VelosNotFoundError,
  VelosUpstreamError,
  VelosValidationError,
} from './errors.js'
import { COREVELOS_AGENTS_MD, retiredVelosKnowledgePaths, velosKnowledgeFiles } from './knowledge.js'
import { velosLaunch } from './launch.js'
import {
  OpencodeClient,
  OpencodeHttpError,
  type OpencodeEvent,
  type OpencodeTarget,
} from './opencodeClient.js'
import { VELOS_SERVER_ENV } from './runtime.js'
import type {
  InsertVelosConversationInput,
  VelosConversationRecord,
  VelosState,
  VelosStore,
} from './store.js'
import { VelosTranscriptManager } from './transcript.js'
import { VelosWorkspaceFilesManager } from './workspaceFiles.js'

export { VelosConflictError, VelosNotFoundError, VelosUpstreamError, VelosValidationError }

const AGENT_START_ATTEMPTS = 3
const AGENT_START_ROUTE_RECOVERY_MS = 6_000
const AGENT_START_RETRY_DELAY_MS = 350
const DEFAULT_CONVERSATION_TITLE = 'New conversation'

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
  /** Issues disposable MCP/AI credentials backed by a stable usage identity. */
  keys?: KeyMinter
  now?: () => number
}

/** The workload credential lifecycle used by the Velos MCP & Cloud AI gateway. */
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

function deriveTitle(text: string): string | null {
  const firstLine = text.replace(/\s+/g, ' ').trim()
  if (firstLine === '') return null
  return firstLine.length > 60 ? `${firstLine.slice(0, 57).trimEnd()}…` : firstLine
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function isSandboxGone(error: unknown): boolean {
  return error instanceof AppError && error.statusCode === 404 && error.code === 'sandbox_not_found'
}

function isSandboxHardDeadlineExpired(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.statusCode === 409 &&
    error.code === 'conflict' &&
    typeof error.details === 'object' &&
    error.details !== null &&
    (error.details as { reason?: unknown }).reason === 'hard_max_lifetime_exceeded'
  )
}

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
  private readonly credentials: VelosCredentialsManager
  private readonly transcript: VelosTranscriptManager
  private readonly workspaceFiles: VelosWorkspaceFilesManager
  private readonly modelProvider: VelosModelProvider
  private readonly aiBaseUrl: string
  private readonly cipher: VelosCipher
  private readonly sandboxes: CubeSandboxService
  private readonly opencode: OpencodeClient
  private readonly projects: ProjectResolver
  private readonly audit: AuditRecorder
  private readonly log: FastifyBaseLogger
  private readonly template: string
  private readonly defaultProviderId: string | null
  private readonly defaultModelId: string | null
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
  private readonly workProbes = new Map<string, Promise<VelosWorkStatus>>()
  private readonly verifiedSessionPermissions = new Set<string>()
  private hostIp: string | null = null
  private readonly now: () => number

  constructor(options: VelosServiceOptions) {
    this.store = options.store
    this.modelProvider = options.modelProvider
    this.aiBaseUrl = options.aiBaseUrl
    this.cipher = options.cipher
    this.sandboxes = options.sandboxes
    this.opencode = options.opencode
    this.projects = options.projects
    this.audit = options.audit
    this.log = options.logger
    this.template = options.template
    // When `modelProvider.defaultSelection` is implemented (e.g. OSS BYOC), it owns
    // default model resolution; otherwise retain Cloud's `'corevelos'` / default model.
    this.defaultProviderId =
      options.defaultProviderId ?? (options.modelProvider.defaultSelection ? null : 'corevelos')
    this.defaultModelId =
      options.defaultModelId ?? (options.modelProvider.defaultSelection ? null : DEFAULT_VELOS_MODEL_ID)
    this.sandboxTimeoutSeconds = options.sandboxTimeoutSeconds
    this.maxRunSeconds = options.maxRunSeconds ?? 86_400
    this.credentialLeaseSeconds = Math.min(options.credentialLeaseSeconds ?? 900, this.sandboxTimeoutSeconds)
    this.runtimeRenewMs =
      Math.min(300, Math.floor(this.credentialLeaseSeconds / 3), Math.floor(this.sandboxTimeoutSeconds / 3)) * 1000
    this.authorizeRuntime = options.authorizeRuntime ?? (async (_ownerSub, organizationId) => organizationId === null)
    this.healthPollTimeoutMs = options.healthPollTimeoutMs
    this.opencodePort = options.opencodePort
    this.mcp = options.mcp ?? { enabled: false, url: '', allowHost: false }
    this.apiPort = options.apiPort ?? 8787
    this.keys = options.keys ?? null
    this.now = options.now ?? (() => Date.now())

    this.credentials = new VelosCredentialsManager(
      options.credentialsStore ?? null,
      this.cipher,
      this.projects,
      this.audit,
      this.now,
    )
    this.transcript = new VelosTranscriptManager({
      store: this.store,
      opencode: this.opencode,
      log: this.log,
      now: this.now,
      assertOwned: (u, c) => this.assertOwned(u, c),
      syntheticUser: (c) => this.syntheticUser(c),
      acquireTarget: (u, c) => this.acquireTarget(u, c),
      recoverUnavailableRuntime: (c) => this.recoverUnavailableRuntime(c),
    })
    this.workspaceFiles = new VelosWorkspaceFilesManager({
      store: this.store,
      sandboxes: this.sandboxes,
      opencode: this.opencode,
      assertOwned: (u, c) => this.assertOwned(u, c),
      acquireTarget: (u, c) => this.acquireTarget(u, c),
    })
  }

  // ── Runtime token verification & workload boundary ────────────────────────

  async verifyMcpToken(token: string): Promise<AuthenticatedUser | null> {
    return this.keys?.verify?.(token) ?? null
  }

  async verifyAiToken(token: string): Promise<AuthenticatedUser | null> {
    return this.keys?.verify?.(token, 'ai') ?? null
  }

  async assertWorkloadRuntimeControl(user: AuthenticatedUser, sandboxId: string): Promise<void> {
    if (!user.velosConversationId) return
    const conv = await this.store.getConversation(user.velosConversationId)
    if (conv?.sandboxId === sandboxId || (await this.store.hasSandboxId?.(sandboxId))) {
      throw new AppError(
        403,
        'forbidden',
        'The Velos runtime lifecycle is controlled by the platform. Manage separate task sandboxes instead.',
      )
    }
  }

  private async workloadUser(
    user: AuthenticatedUser,
    runtimeId: string | null,
    conversationId: string,
  ): Promise<AuthenticatedUser> {
    const keyId = runtimeId === null ? undefined : await this.keys?.identityId?.(runtimeId)
    return asVelosRuntimeActor(
      keyId === undefined ? user : { ...user, apiKeyId: keyId, velosConversationId: conversationId },
    )
  }

  // ── BYOC credentials CRUD ─────────────────────────────────────────────────

  get hasByocCredentials(): boolean {
    return this.credentials.enabled
  }

  listCredentials(user: AuthenticatedUser): Promise<VelosCredentialInfo[]> {
    return this.credentials.list(user)
  }

  createCredential(user: AuthenticatedUser, body: CreateVelosCredentialBody): Promise<VelosCredentialInfo> {
    return this.credentials.create(user, body)
  }

  deleteCredential(user: AuthenticatedUser, credentialId: string): Promise<void> {
    return this.credentials.remove(user, credentialId)
  }

  // ── DTO mapping & ownership ───────────────────────────────────────────────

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

  private async assertOwned(
    user: AuthenticatedUser,
    conv: VelosConversationRecord | null,
  ): Promise<VelosConversationRecord> {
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

  private syntheticUser(conv: VelosConversationRecord): AuthenticatedUser {
    return asVelosRuntimeActor({
      sub: conv.ownerSub,
      ...(conv.organizationId === null ? {} : { organizationId: conv.organizationId }),
      ...(conv.projectId === null ? {} : { keyProjectId: conv.projectId }),
      claims: {},
    })
  }

  // ── Model selection & conversation CRUD ───────────────────────────────────

  private async resolveDefaultSelection(subjectId: string): Promise<VelosDefaultModelSelection | null> {
    if (this.modelProvider.defaultSelection) {
      return this.modelProvider.defaultSelection(subjectId)
    }
    if (this.defaultProviderId && this.defaultModelId) {
      return {
        providerId: this.defaultProviderId,
        modelId: this.defaultModelId,
        credentialId: null,
      }
    }
    return null
  }

  private draftConversation(
    user: AuthenticatedUser,
    options: {
      title?: string
      providerId: string | null
      modelId: string | null
      credentialId?: string | null
    },
    projectId: string | null,
  ): InsertVelosConversationInput {
    return {
      id: `vconv_${randomBase62(20)}`,
      subjectId: subjectOf(user),
      ownerSub: user.sub,
      organizationId: user.organizationId ?? null,
      projectId,
      title: options.title ?? DEFAULT_CONVERSATION_TITLE,
      providerId: options.providerId,
      modelId: options.modelId,
      credentialId: this.credentials.enabled ? (options.credentialId ?? null) : null,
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
      const permittedId =
        selected?.subjectId === subjectId && (await this.projects.canAccessResource(user, selected))
          ? selected.id
          : null
      const result = await this.store.resolveWorkspace({
        subjectId,
        ownerSub: user.sub,
        expectedId,
        permittedId,
        at: this.now(),
        ...(draft ? { draft } : {}),
      })
      if (result.kind === 'ready') {
        if (result.created) {
          this.audit.record(user, {
            action: 'velos.conversation.create',
            resourceType: 'velos_conversation',
            resourceId: result.conversation.id,
            details: { reason: 'first_workspace_entry' },
          })
        }
        return { conversation: this.toConversationView(result.conversation), created: result.created }
      }
      if (result.kind === 'create' && draft === undefined) {
        const defaults = await this.resolveDefaultSelection(subjectId)
        draft = this.draftConversation(
          user,
          {
            providerId: defaults?.providerId ?? null,
            modelId: defaults?.modelId ?? null,
            credentialId: defaults?.credentialId ?? null,
          },
          await this.projects.resolveForCreate(user, undefined),
        )
      }
    }
    throw new VelosConflictError('Your workspace selection changed while opening. Please try again.')
  }

  async selectWorkspaceConversation(user: AuthenticatedUser, id: string): Promise<VelosConversation> {
    const conversation = await this.assertOwned(user, await this.store.getConversation(id))
    if (
      conversation.subjectId === subjectOf(user) &&
      !(await this.store.selectWorkspaceConversation(subjectOf(user), user.sub, id, this.now()))
    ) {
      throw new VelosNotFoundError()
    }
    return this.toConversationView(conversation)
  }

  async createConversation(
    user: AuthenticatedUser,
    body: CreateConversationBody,
  ): Promise<VelosConversation> {
    if (body.credentialId != null && !this.credentials.enabled) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    const subjectId = subjectOf(user)
    const projectId = await this.projects.resolveForCreate(user, body.projectId)

    let providerId: string | null
    let modelId: string | null
    let credentialId: string | null

    if (body.providerId !== undefined || body.modelId !== undefined) {
      const defaults = await this.resolveDefaultSelection(subjectId)
      providerId = body.providerId ?? defaults?.providerId ?? this.defaultProviderId
      modelId = body.modelId ?? defaults?.modelId ?? this.defaultModelId
      credentialId =
        body.credentialId !== undefined
          ? body.credentialId
          : providerId && providerId === defaults?.providerId
            ? (defaults.credentialId ?? null)
            : null
    } else {
      const defaults = await this.resolveDefaultSelection(subjectId)
      providerId = defaults?.providerId ?? null
      modelId = defaults?.modelId ?? null
      credentialId = defaults?.credentialId ?? null
    }

    if (providerId && modelId) {
      await this.platformModel(providerId, modelId, subjectId, credentialId)
    }

    const input = this.draftConversation(
      user,
      { title: body.title, providerId, modelId, credentialId },
      projectId,
    )
    await this.store.insertConversation(input, true)
    const conv = await this.store.getConversation(input.id)
    this.audit.record(user, {
      action: 'velos.conversation.create',
      resourceType: 'velos_conversation',
      resourceId: input.id,
      details: { providerId },
    })
    return this.toConversationView(conv!)
  }

  private sessionPermKey(sandboxId: string | null, sessionId: string | null): string | null {
    return sandboxId && sessionId ? `${sandboxId}:${sessionId}` : null
  }

  private rememberSessionPermissions(sandboxId: string | null, sessionId: string | null): void {
    const key = this.sessionPermKey(sandboxId, sessionId)
    if (!key) return
    if (this.verifiedSessionPermissions.size >= 512) {
      const oldest = this.verifiedSessionPermissions.values().next().value
      if (oldest !== undefined) this.verifiedSessionPermissions.delete(oldest)
    }
    this.verifiedSessionPermissions.add(key)
  }

  private forgetSessionPermissions(sandboxId: string | null, sessionId: string | null): void {
    const key = this.sessionPermKey(sandboxId, sessionId)
    if (key) this.verifiedSessionPermissions.delete(key)
  }

  async listConversations(
    user: AuthenticatedUser,
    options?: { limit?: number; beforeCreatedAt?: number },
  ): Promise<VelosConversation[]> {
    const rows = await this.store.listConversationsBySubject(subjectOf(user), options)
    const accessible = await this.projects.filterAccessible(
      user,
      rows.map((r) => ({ ownerSub: r.ownerSub, organizationId: r.organizationId, projectId: r.projectId, id: r.id })),
    )
    const ids = new Set(accessible.map((a) => a.id))
    return rows.filter((r) => ids.has(r.id)).map((r) => this.toConversationView(r))
  }

  async listConversationsPage(
    user: AuthenticatedUser,
    options: { limit?: number; beforeCreatedAt?: number } = {},
  ): Promise<{ conversations: VelosConversation[]; nextCursor?: number | null }> {
    if (options.limit === undefined && options.beforeCreatedAt === undefined) {
      return { conversations: await this.listConversations(user) }
    }
    const pageLimit = options.limit ?? 50
    const rows = await this.store.listConversationsBySubject(subjectOf(user), {
      limit: pageLimit + 1,
      ...(options.beforeCreatedAt !== undefined ? { beforeCreatedAt: options.beforeCreatedAt } : {}),
    })
    const hasMore = rows.length > pageLimit
    const slice = hasMore ? rows.slice(0, pageLimit) : rows
    const accessible = await this.projects.filterAccessible(
      user,
      slice.map((r) => ({ ownerSub: r.ownerSub, organizationId: r.organizationId, projectId: r.projectId, id: r.id })),
    )
    const ids = new Set(accessible.map((a) => a.id))
    const conversations = slice.filter((r) => ids.has(r.id)).map((r) => this.toConversationView(r))
    const nextCursor = hasMore ? slice.at(-1)?.createdAt ?? null : null
    return { conversations, nextCursor }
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
    const modelChanging =
      patch.providerId !== undefined || patch.modelId !== undefined || patch.credentialId !== undefined
    if (conv.state === 'starting' && modelChanging) {
      throw new VelosConflictError('wait for agent startup to finish before changing its model')
    }
    if (
      conv.state === 'active' &&
      modelChanging &&
      conv.sandboxId !== null &&
      conv.opencodeSessionId !== null
    ) {
      try {
        const target = await this.acquireTarget(user, conv)
        const status = await this.opencode.sessionStatus(target, conv.opencodeSessionId)
        if (status !== 'idle') {
          throw new VelosConflictError('Wait for the current task to finish before changing its model.')
        }
      } catch (error) {
        if (error instanceof VelosConflictError) throw error
        // If runtime is unreachable, allow updating metadata so next turn can recover/re-provision.
      }
    }
    if (patch.credentialId != null && !this.credentials.enabled) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }

    const nextProviderId = patch.providerId === undefined ? conv.providerId : patch.providerId
    const providerChanged = patch.providerId !== undefined && patch.providerId !== conv.providerId
    const nextCredentialId = this.credentials.enabled
      ? patch.credentialId !== undefined
        ? patch.credentialId
        : providerChanged
          ? null
          : conv.credentialId
      : null

    if (patch.modelId != null) {
      const providerForValidation = nextProviderId ?? this.defaultProviderId
      if (!providerForValidation) {
        throw new VelosValidationError('Choose a provider before selecting a model.')
      }
      await this.platformModel(providerForValidation, patch.modelId, conv.subjectId, nextCredentialId)
    }

    const storePatch = {
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.providerId === undefined ? {} : { providerId: patch.providerId }),
      ...(patch.modelId === undefined ? {} : { modelId: patch.modelId }),
      ...(this.credentials.enabled && (patch.credentialId !== undefined || providerChanged)
        ? { credentialId: nextCredentialId }
        : {}),
    }

    const updated =
      Object.keys(storePatch).length > 0
        ? await this.store.updateConversation(id, storePatch, this.now())
        : conv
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

  // ── Messaging + lifecycle ─────────────────────────────────────────────────

  async sendMessage(
    user: AuthenticatedUser,
    id: string,
    body: { text: string; model?: VelosModelRef },
  ): Promise<{ conversationId: string; messageId: string; state: VelosState }> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    // Re-verify current project membership before sending/resuming so a user
    // removed from a project cannot resume an old conversation and regain access.
    if (conv.projectId !== null) {
      await this.projects.resolveForCreate(user, conv.projectId)
    }
    const ref =
      body.model ??
      (conv.providerId && conv.modelId ? { providerId: conv.providerId, modelId: conv.modelId } : undefined)
    if (ref === undefined) throw new VelosValidationError('choose a model before sending a message')

    const effectiveCredentialId = this.credentials.enabled
      ? body.model?.credentialId !== undefined
        ? body.model.credentialId
        : body.model?.providerId !== undefined && body.model.providerId !== conv.providerId
          ? null
          : conv.credentialId
      : null

    const selected = await this.platformModel(ref.providerId, ref.modelId, conv.subjectId, effectiveCredentialId)
    if (conv.state !== 'starting') await this.store.bumpActivity(id, this.now())
    if (conv.title === DEFAULT_CONVERSATION_TITLE) {
      const title = deriveTitle(body.text)
      if (title !== null) await this.store.updateConversation(id, { title }, this.now())
    }

    const live = await this.ensureLive(user, conv, ref, selected, effectiveCredentialId)
    await this.store.bumpActivity(id, this.now())
    const target = live.target

    const sessionId = live.conv.opencodeSessionId!
    const permKey = this.sessionPermKey(live.conv.sandboxId, sessionId)
    const needsPermEnsure = permKey === null || !this.verifiedSessionPermissions.has(permKey)

    // Run independent pre-dispatch gates concurrently to minimize turn latency
    // while preserving fail-closed MCP, provider connectivity, and permission guarantees.
    const [mcpReady, providerReady, permEnsure, permApprove] = await Promise.allSettled([
      this.mcpPlan() === null ? Promise.resolve(true) : this.opencode.isMcpConnected(target, 'corevelos'),
      this.checkProviderConnectivity(user, live.conv, target, selected),
      needsPermEnsure ? this.opencode.ensureSessionPermissions(target, sessionId) : Promise.resolve(),
      this.opencode.approvePendingPermissions(target, sessionId),
    ])
    if (mcpReady.status === 'rejected' || !mcpReady.value) {
      const failure =
        'Platform tools are unavailable in this agent sandbox. Restore its MCP connection or restart its runtime, then retry. No model request was sent.'
      await this.store.updateConversation(id, { lastError: failure }, this.now())
      this.log.warn({ conversationId: id, sandboxId: target.sandboxId }, 'velos: MCP unavailable before prompt dispatch')
      throw new VelosUpstreamError(failure)
    }
    if (providerReady.status === 'rejected') throw providerReady.reason
    if (permEnsure.status === 'rejected') throw this.mapUpstream(permEnsure.reason, 'opencode prompt failed')
    if (needsPermEnsure) this.rememberSessionPermissions(live.conv.sandboxId, sessionId)
    if (permApprove.status === 'rejected') throw this.mapUpstream(permApprove.reason, 'opencode prompt failed')

    const messageId = `msg_${randomBase62(24)}`
    try {
      await this.opencode.promptAsync(target, sessionId, {
        messageID: messageId,
        agent: 'velos',
        model: { providerID: ref.providerId, modelID: ref.modelId },
        parts: [{ type: 'text', text: body.text }],
      })
    } catch (error) {
      throw this.mapUpstream(error, 'opencode prompt failed')
    }

    this.transcript.scheduleBackgroundMirror(id, messageId)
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
    selected: VelosResolvedRuntimeModel,
  ): Promise<void> {
    let endpoint: string | null
    if (selected.usesManagedGateway) {
      endpoint =
        selected.connectivityProbeUrl === undefined
          ? this.inferenceBaseUrl()
          : selected.connectivityProbeUrl
    } else {
      const hostIp = this.mcp.allowHost ? this.resolveHostIp() : null
      const probeSource =
        selected.connectivityProbeUrl === undefined ? selected.baseUrl : selected.connectivityProbeUrl
      endpoint = rewriteGuestEndpointUrl(probeSource, hostIp).url ?? null
    }

    const command = endpoint === null ? null : egressProbeCommand(endpoint)
    if (command === null) return

    let reason: string | null = 'the sandbox connectivity check timed out'
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await this.sandboxes.runCommand(asVelosRuntimeActor(user), target.sandboxId, {
          command,
          timeoutMs: 12_000,
          background: false,
          stdin: false,
        })
        reason = egressProbeFailure(result)
        break
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'sandbox_timeout') throw error
      }
    }
    if (reason !== null) {
      const failure = `The agent sandbox cannot reach the model provider: ${reason}. Check DNS, outbound policy and networking on the compute node hosting this sandbox, then retry. No model request was sent.`
      await this.store.updateConversation(conv.id, { lastError: failure }, this.now())
      this.log.warn(
        { conversationId: conv.id, sandboxId: target.sandboxId },
        'velos: guest provider connectivity failed before prompt dispatch',
      )
      throw new VelosUpstreamError(failure)
    }
    if (conv.lastError !== null) await this.store.updateConversation(conv.id, { lastError: null }, this.now())
  }

  private async ensureLive(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    ref: VelosModelRef,
    selected: VelosResolvedRuntimeModel,
    credentialId: string | null,
    depth = 0,
  ): Promise<{ conv: VelosConversationRecord; target: OpencodeTarget }> {
    if (depth > 2) {
      throw new VelosConflictError('conversation state changed concurrently — retry shortly')
    }
    if (conv.startupId !== null && conv.state !== 'starting') {
      throw new VelosConflictError('The previous runtime is still being saved. Retry shortly.')
    }
    if (conv.state === 'starting') {
      throw new VelosConflictError('conversation is starting — wait for startup to finish')
    }

    if (conv.state === 'active') {
      try {
        const detail = await this.sandboxes.getSandbox(asVelosRuntimeActor(user), conv.sandboxId!)
        if (detail.state === 'paused') {
          return this.resumeSandbox(user, conv, ref, selected, credentialId, true)
        }
        if (detail.state !== 'running') {
          throw new VelosUpstreamError(
            'The agent sandbox is temporarily unavailable. Retry when it is running again.',
          )
        }
        const target = await this.acquireTarget(user, conv)
        if (conv.opencodeSessionId !== null && (await this.opencode.health(target))) {
          if (conv.runtimeExpiresAt === null || conv.runtimeExpiresAt <= this.now()) {
            if ((await this.opencode.sessionStatus(target, conv.opencodeSessionId)) !== 'idle') {
              throw new VelosConflictError('This runtime needs to be paused before starting another task.')
            }
            return this.resumeSandbox(user, conv, ref, selected, credentialId)
          }

          const needsRuntimeKey = selected.usesManagedGateway || this.mcpPlan() !== null
          if (
            needsRuntimeKey &&
            (conv.mcpKeyId === null || (this.keys?.isActive && !(await this.keys.isActive(conv.mcpKeyId))))
          ) {
            return this.resumeSandbox(user, conv, ref, selected, credentialId)
          }

          const credentialChanged = this.credentials.enabled && conv.credentialId !== credentialId
          const expectedProvider = selected.usesManagedGateway
            ? undefined
            : {
                providerName: selected.providerName,
                ...(selected.baseUrl !== undefined
                  ? {
                      baseUrl:
                        rewriteGuestEndpointUrl(
                          selected.baseUrl,
                          this.mcp.allowHost ? this.resolveHostIp() : null,
                        ).url ?? '',
                    }
                  : {}),
              }
          if (
            conv.providerId !== ref.providerId ||
            conv.modelId !== ref.modelId ||
            credentialChanged ||
            !(await this.opencode.isConfiguredForModel(target, ref, expectedProvider))
          ) {
            if ((await this.opencode.sessionStatus(target, conv.opencodeSessionId)) !== 'idle') {
              throw new VelosConflictError('Wait for the current task to finish before using another model.')
            }
            return this.resumeSandbox(user, conv, ref, selected, credentialId)
          }
          return { conv, target }
        }
        throw new VelosUpstreamError(
          'The agent is temporarily unreachable. Its sandbox has been preserved; retry shortly or stop it explicitly before restarting.',
        )
      } catch (error) {
        if (!isSandboxGone(error)) throw this.mapUpstream(error, 'agent runtime is temporarily unavailable')
      }
      this.log.info({ conversationId: conv.id }, 'velos: active sandbox confirmed missing — re-provisioning')
      await this.revokeMcpKey(conv)
      if (conv.sandboxId !== null) await this.retireSandbox(user, conv.sandboxId)
      return this.startSandbox(user, conv, ref, selected, credentialId)
    }

    if (conv.state === 'paused') return this.resumeSandbox(user, conv, ref, selected, credentialId)

    await this.revokeMcpKey(conv)
    if (conv.sandboxId !== null) await this.retireSandbox(user, conv.sandboxId)
    return this.startSandbox(user, conv, ref, selected, credentialId)
  }

  private async retireSandbox(user: AuthenticatedUser, sandboxId: string): Promise<void> {
    try {
      await this.sandboxes.killSandbox(asVelosRuntimeActor(user), sandboxId)
    } catch (error) {
      if (!isSandboxGone(error)) throw error
    }
  }

  private async acquireTarget(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
  ): Promise<OpencodeTarget> {
    if (conv.sandboxId === null || conv.serverPassword === null) {
      throw new VelosConflictError('conversation has no live sandbox')
    }
    const preview = await this.sandboxes.getPreviewUrls(asVelosRuntimeActor(user), conv.sandboxId)
    return {
      sandboxId: conv.sandboxId,
      domain: preview.domain,
      trafficToken: preview.trafficAccessToken ?? null,
      serverPassword: this.cipher.open(conv.serverPassword),
    }
  }

  private async pollHealth(target: OpencodeTarget, check?: () => Promise<void>): Promise<void> {
    const deadline = this.now() + this.healthPollTimeoutMs
    let lastReason: string | undefined
    let consecutivePortNotExposed = 0
    while (this.now() < deadline) {
      const probe = typeof this.opencode.healthProbe === 'function'
        ? await this.opencode.healthProbe(target)
        : { healthy: await this.opencode.health(target) }
      if (probe.healthy) return
      lastReason = probe.reason ?? lastReason
      if (probe.portNotExposed) {
        consecutivePortNotExposed += 1
        if (consecutivePortNotExposed >= 3) {
          this.log.error(
            { sandboxId: target.sandboxId, port: this.opencodePort, reason: lastReason },
            'velos: agent template does not expose the OpenCode port for cross-node routing',
          )
          throw new VelosUpstreamError(
            `the agent runtime template does not expose port ${this.opencodePort} for cross-node routing; rebuild VELOS_TEMPLATE_ID with ports [49983, ${this.opencodePort}]`,
          )
        }
      } else {
        consecutivePortNotExposed = 0
      }
      await check?.()
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    this.log.warn(
      { sandboxId: target.sandboxId, port: this.opencodePort, lastReason },
      'velos: agent health readiness timed out',
    )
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
    if (
      error instanceof AppError ||
      error instanceof VelosNotFoundError ||
      error instanceof VelosValidationError ||
      error instanceof VelosConflictError ||
      error instanceof VelosUpstreamError
    ) {
      return error
    }
    const cause = error instanceof Error ? (error as Error & { cause?: { code?: string } }) : undefined
    const transport = cause?.cause?.code ?? (cause?.name === 'TimeoutError' ? 'timeout' : undefined)
    const detail =
      error instanceof OpencodeHttpError
        ? `${context} (HTTP ${error.status})`
        : transport
          ? `${context} (${transport})`
          : context
    return new VelosUpstreamError(detail)
  }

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
    const isTransient = (error: unknown) =>
      error instanceof AppError &&
      (error.code === 'upstream_unavailable' || error.code === 'sandbox_timeout')
    const findLaunched = (
      processes: Awaited<ReturnType<CubeSandboxService['listProcesses']>>['processes'],
    ) =>
      processes.find((process) => {
        const argv = [process.cmd, ...process.args].join(' ')
        return (
          process.envs.OPENCODE_SERVER_PASSWORD === serverPassword &&
          /\bopencode\b/.test(argv) &&
          /\bserve\b/.test(argv) &&
          new RegExp(`(?:^|\\s)--port\\s+${this.opencodePort}(?:\\s|$)`).test(argv)
        )
      })

    const runtimeActor = asVelosRuntimeActor(user)
    for (let attempt = 1; attempt <= AGENT_START_ATTEMPTS; attempt += 1) {
      await this.assertStartup(conversationId, startupId)
      try {
        const started = await this.sandboxes.startCommand(runtimeActor, sandboxId, {
          command,
          cwd: '/workspace',
          timeoutMs,
          background: true,
          stdin: false,
          envs,
        })
        return { pid: started.pid, captured: started.captured }
      } catch (error) {
        if (!isTransient(error)) throw error

        const deadline = Date.now() + AGENT_START_ROUTE_RECOVERY_MS
        let confirmedAbsent = false
        while (Date.now() < deadline) {
          await this.assertStartup(conversationId, startupId)
          try {
            const processes = (await this.sandboxes.listProcesses(runtimeActor, sandboxId)).processes
            const existing = findLaunched(processes)
            if (existing) {
              this.log.warn(
                { conversationId, sandboxId, attempt },
                'velos: recovered OpenCode launch after a lost guest-gateway response',
              )
              return { pid: existing.pid, captured: false }
            }

            await backgroundDelay(AGENT_START_RETRY_DELAY_MS)
            await this.assertStartup(conversationId, startupId)
            const confirmation = (await this.sandboxes.listProcesses(runtimeActor, sandboxId)).processes
            const recovered = findLaunched(confirmation)
            if (recovered) {
              this.log.warn(
                { conversationId, sandboxId, attempt },
                'velos: recovered OpenCode launch after a lost guest-gateway response',
              )
              return { pid: recovered.pid, captured: false }
            }
            confirmedAbsent = true
            break
          } catch (probeError) {
            if (!isTransient(probeError)) throw probeError
            await backgroundDelay(AGENT_START_RETRY_DELAY_MS)
          }
        }

        if (!confirmedAbsent || attempt === AGENT_START_ATTEMPTS) throw error
        this.log.warn(
          { conversationId, sandboxId, attempt },
          'velos: guest route recovered; retrying agent server launch',
        )
        await backgroundDelay(AGENT_START_RETRY_DELAY_MS * attempt)
      }
    }
    throw new VelosUpstreamError('the agent server could not be started')
  }

  private async startSandbox(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    ref: VelosModelRef,
    selected: VelosResolvedRuntimeModel,
    credentialId: string | null,
  ): Promise<{ conv: VelosConversationRecord; target: OpencodeTarget }> {
    const startedAt = this.now()
    const startupId = randomBase62(24)
    const claimed = await this.store.transitionState(
      conv.id,
      conv.state,
      'starting',
      {
        startupId,
        lastActivityAt: this.now(),
        lastError: null,
        sandboxId: null,
        opencodeSessionId: null,
        providerId: ref.providerId,
        modelId: ref.modelId,
        ...(this.credentials.enabled ? { credentialId } : {}),
        runtimeExpiresAt: startedAt + this.maxRunSeconds * 1000,
        runtimeRenewAt: null,
      },
      this.now(),
      conv.startupId,
    )
    if (claimed === null) {
      const latest = await this.store.getConversation(conv.id)
      if (latest === null) throw new VelosNotFoundError()
      if (latest.state === 'active' && latest.sandboxId !== null && latest.opencodeSessionId !== null) {
        return this.ensureLive(user, latest, ref, selected, credentialId, 1)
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
      const plan = this.mcpPlan()
      const needsRuntimeKey = selected.usesManagedGateway || plan !== null
      let mcpConfig: { url: string; token: string } | undefined
      let aiToken = ''

      if (needsRuntimeKey) {
        if (!this.keys) throw new VelosValidationError('Platform model credentials are not configured.')
        const minted = await this.keys.create(
          conv.ownerSub,
          `velos-agent:${conv.id}`,
          conv.organizationId,
          conv.projectId ?? (await this.projects.resolveForCreate(user, undefined)),
          conv.id,
          this.credentialLeaseSeconds,
          startupId,
          claimed.runtimeExpiresAt!,
        )
        mcpKeyId = minted.record.keyId
        aiToken = minted.aiToken
        if (plan) mcpConfig = { url: plan.url, token: minted.token }
        this.audit.record(user, {
          action: 'velos.credential.issued',
          resourceType: 'velos_conversation',
          resourceId: conv.id,
          details: { category: 'velos-agent', runtimeId: mcpKeyId, identityKeyId: minted.record.attributionKeyId },
        })
      }

      const devHostIp = this.mcp.allowHost ? this.resolveHostIp() : null
      const startup = buildOpencodeStartupConfig({
        selected,
        managedInferenceBaseUrl: () => this.inferenceBaseUrl(),
        mcpUrl: mcpConfig?.url,
        mcpTimeoutMs: this.mcp.timeoutMs,
        devHostIp,
      })

      const created = await this.sandboxes.createSandbox(
        await this.workloadUser(user, mcpKeyId, conv.id),
        this.createBody(conv),
        true,
      )
      sandboxId = created.sandboxId
      await this.assertStartup(conv.id, startupId)

      advanceStage('sandbox networking')
      const needsHostEgress = this.mcp.allowHost && (selected.usesManagedGateway || plan !== null || startup.targetsHost)
      if (needsHostEgress && devHostIp && !(await this.applyHostEgress(user, sandboxId, devHostIp))) {
        throw new VelosUpstreamError('The agent cannot reach the local host endpoint.')
      }

      const bound = await this.store.transitionState(
        conv.id,
        'starting',
        'starting',
        { sandboxId, serverPassword: this.cipher.seal(serverPassword), mcpKeyId },
        this.now(),
        startupId,
      )
      if (bound === null) throw new VelosConflictError('agent startup was cancelled')

      advanceStage('agent configuration')
      const configFile = { path: '/workspace/opencode.json', content: startup.configJson }
      const effectiveAiToken = startup.apiKey ?? aiToken
      const launch = velosLaunch(this.opencodePort, [
        configFile,
        ...(mcpConfig !== undefined
          ? [...velosKnowledgeFiles(), { path: '/workspace/AGENTS.md', content: COREVELOS_AGENTS_MD }]
          : []),
      ])
      await this.assertStartup(conv.id, startupId)

      advanceStage('agent server readiness')
      const process = await this.startOpencodeWithRecovery(
        user,
        conv.id,
        startupId,
        sandboxId,
        launch.command,
        {
          ...VELOS_SERVER_ENV,
          ...launch.envs,
          OPENCODE_CONFIG_CONTENT: startup.runtimeConfigJson,
          OPENCODE_SERVER_PASSWORD: serverPassword,
          COREVELOS_AI_TOKEN: effectiveAiToken,
          ...(mcpConfig !== undefined ? { COREVELOS_MCP_TOKEN: mcpConfig.token } : {}),
        },
        Math.max(1, claimed.runtimeExpiresAt! - this.now()),
        serverPassword,
      )

      const preview = await this.sandboxes.getPreviewUrls(asVelosRuntimeActor(user), sandboxId)
      const target: OpencodeTarget = {
        sandboxId,
        domain: preview.domain,
        trafficToken: preview.trafficAccessToken ?? null,
        serverPassword,
      }
      await this.pollHealth(target, async () => {
        await this.assertStartup(conv.id, startupId)
        const runtimeActor = asVelosRuntimeActor(user)
        const detail = await this.sandboxes.getSandbox(runtimeActor, sandboxId!)
        if (detail.state === 'paused') {
          throw new VelosUpstreamError('the agent sandbox was paused during startup; check its runtime status')
        }
        if (detail.state !== 'running') return
        const output = process.captured ? await this.sandboxes.commandStatus(runtimeActor, sandboxId!, process.pid) : null
        if (output !== null && !output.running) {
          if (output.exitCode === 127) {
            throw new VelosUpstreamError(
              'The configured sandbox template does not include OpenCode ("opencode" command not found). Set VELOS_TEMPLATE_ID to a template with OpenCode installed and retry.',
            )
          }
          throw new VelosUpstreamError(
            `agent server exited before readiness${output.exitCode === undefined ? '' : ` (exit ${output.exitCode})`}`,
          )
        }
      })

      await this.assertStartup(conv.id, startupId)
      advanceStage('agent runtime initialization')
      await this.opencode.prepareRuntime(
        target,
        ref,
        this.healthPollTimeoutMs,
        async () => {
          await this.assertStartup(conv.id, startupId)
        },
        this.mcpPlan() !== null,
      )

      advanceStage('session creation')
      const session = await this.opencode.createSession(target, conv.title)
      this.rememberSessionPermissions(sandboxId, session.id)
      const updated = await this.store.transitionState(
        conv.id,
        'starting',
        'active',
        { opencodeSessionId: session.id, startupId: null, runtimeRenewAt: this.now() + this.runtimeRenewMs },
        this.now(),
        startupId,
      )
      if (updated === null) throw new VelosConflictError('agent startup was cancelled')

      this.audit.record(user, {
        action: 'velos.conversation.start',
        resourceType: 'velos_conversation',
        resourceId: conv.id,
        details: { sandboxId, durationMs: this.now() - startedAt },
      })
      stages[stage] = this.now() - stageStartedAt
      this.log.info(
        { conversationId: conv.id, sandboxId, durationMs: this.now() - startedAt, stages },
        'velos: agent session ready',
      )
      return { conv: updated, target }
    } catch (error) {
      if (mcpKeyId !== null && this.keys) {
        try {
          await this.keys.revoke(conv.ownerSub, mcpKeyId)
          mcpKeyId = null
        } catch {
          this.log.warn({ conversationId: conv.id }, 'velos: failed startup credential retained for revocation retry')
        }
      }
      if (sandboxId !== null) {
        try {
          await this.retireSandbox(user, sandboxId)
          sandboxId = null
        } catch {
          this.log.warn({ conversationId: conv.id, sandboxId }, 'velos: startup sandbox retained for cleanup retry')
        }
      }
      const failure = this.mapUpstream(error, `agent startup failed during ${stage}`)
      const message = `Agent startup failed during ${stage}: ${this.errMsg(failure)}`
      this.log.warn({ conversationId: conv.id, stage }, message)
      await this.store.transitionState(
        conv.id,
        'starting',
        'error',
        { startupId: null, lastError: message, sandboxId, opencodeSessionId: null, serverPassword: null, mcpKeyId },
        this.now(),
        startupId,
      )
      throw failure instanceof AppError ||
        failure instanceof VelosConflictError ||
        failure instanceof VelosValidationError
        ? failure
        : new VelosUpstreamError(message)
    }
  }

  private async resumeSandbox(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    ref: VelosModelRef,
    selected: VelosResolvedRuntimeModel,
    credentialId: string | null,
    nativePaused = false,
    depth = 0,
  ): Promise<{ conv: VelosConversationRecord; target: OpencodeTarget }> {
    const startupId = randomBase62(24)
    const claimed = await this.store.transitionState(
      conv.id,
      conv.state,
      'starting',
      {
        startupId,
        lastActivityAt: this.now(),
        lastError: null,
        runtimeExpiresAt: this.now() + this.maxRunSeconds * 1000,
        runtimeRenewAt: null,
      },
      this.now(),
      conv.startupId,
    )
    if (claimed === null) {
      const latest = await this.store.getConversation(conv.id)
      if (latest === null) throw new VelosNotFoundError()
      return this.ensureLive(user, latest, ref, selected, credentialId, depth + 1)
    }

    let stage = 'agent server readiness'
    let vmResumed = false
    try {
      if (conv.state === 'paused' || nativePaused) {
        await this.sandboxes.resume(
          await this.workloadUser(user, conv.mcpKeyId, conv.id),
          claimed.sandboxId!,
          { timeoutSeconds: this.sandboxTimeoutSeconds } as ResumeBody,
        )
        vmResumed = true
      } else {
        await this.sandboxes.setSandboxTimeout(
          asVelosRuntimeActor(user),
          claimed.sandboxId!,
          this.sandboxTimeoutSeconds,
          claimed.runtimeExpiresAt!,
        )
      }

      const configured = await this.store.updateConversation(
        conv.id,
        {
          providerId: ref.providerId,
          modelId: ref.modelId,
          ...(this.credentials.enabled ? { credentialId } : {}),
        },
        this.now(),
        startupId,
      )
      if (configured === null) throw new VelosConflictError('agent startup was cancelled')
      this.forgetSessionPermissions(configured.sandboxId, configured.opencodeSessionId)
      const refreshed = await this.restartOpencode(user, configured, selected)
      const target = await this.acquireTarget(user, refreshed)
      await this.pollHealth(target, async () => {
        await this.assertStartup(conv.id, startupId)
      })
      stage = 'agent runtime initialization'
      await this.opencode.prepareRuntime(
        target,
        ref,
        this.healthPollTimeoutMs,
        async () => {
          await this.assertStartup(conv.id, startupId)
        },
        this.mcpPlan() !== null,
      )
      const active = await this.store.transitionState(
        conv.id,
        'starting',
        'active',
        { startupId: null, runtimeRenewAt: this.now() + this.runtimeRenewMs },
        this.now(),
        startupId,
      )
      if (active === null) throw new VelosConflictError('agent startup was cancelled')
      return { conv: active, target }
    } catch (error) {
      if (!isSandboxGone(error) && !isSandboxHardDeadlineExpired(error)) {
        const failure = this.mapUpstream(error, `agent resume failed during ${stage}`)
        // If the VM is already running (either originally active or already resumed),
        // roll back to 'active' with a fresh runtimeRenewAt so supervision & idle
        // reaping still govern the live VM instead of losing track of it.
        const rollbackState = vmResumed || conv.state === 'active' ? 'active' : conv.state
        await this.store.transitionState(
          conv.id,
          'starting',
          rollbackState,
          {
            startupId: null,
            lastError: this.errMsg(failure),
            ...(rollbackState === 'active' ? { runtimeRenewAt: this.now() + 30_000 } : {}),
          },
          this.now(),
          startupId,
        )
        throw failure
      }
      this.log.info(
        { err: error, conversationId: conv.id },
        'velos: resume failed — re-provisioning a fresh sandbox',
      )
      const latest = await this.assertStartup(conv.id, startupId)
      await this.revokeMcpKey(latest)
      if (latest.sandboxId !== null) await this.retireSandbox(user, latest.sandboxId)
      const failed = await this.store.transitionState(
        conv.id,
        'starting',
        'error',
        { startupId: null, sandboxId: null, opencodeSessionId: null, mcpKeyId: null },
        this.now(),
        startupId,
      )
      if (failed === null) throw new VelosConflictError('agent startup was cancelled')
      return this.startSandbox(user, failed, ref, selected, credentialId)
    }
  }

  private createBody(conv: VelosConversationRecord): CreateSandboxBody {
    const body: Record<string, unknown> = {
      template: this.template,
      timeoutSeconds: this.sandboxTimeoutSeconds,
      exposure: 'restricted' as const,
      autoPause: false,
      metadata: { 'velos.conversation': conv.id },
      ...(conv.projectId === null ? {} : { projectId: conv.projectId }),
    }
    return body as unknown as CreateSandboxBody
  }

  private async applyHostEgress(user: AuthenticatedUser, sandboxId: string, hostIp: string): Promise<boolean> {
    const policy = { allowInternetAccess: true, allowOut: [`${hostIp}/32`] } as unknown as SandboxNetworkPolicy
    const deadline = this.now() + this.healthPollTimeoutMs
    let lastError: unknown
    while (this.now() < deadline) {
      try {
        const runtimeActor = asVelosRuntimeActor(user)
        const detail = await this.sandboxes.getSandbox(runtimeActor, sandboxId)
        if (detail.state === 'paused') {
          try {
            await this.sandboxes.resume(runtimeActor, sandboxId, {} as ResumeBody)
          } catch (resumeError) {
            if (isSandboxGone(resumeError)) throw resumeError
          }
        }
        if (detail.state !== 'running') {
          await sleep(300)
          continue
        }
        await this.sandboxes.updateNetwork(runtimeActor, sandboxId, policy)
        return true
      } catch (error) {
        if (isSandboxGone(error)) throw new VelosUpstreamError('the agent sandbox was torn down during startup')
        lastError = error
        await sleep(300)
      }
    }
    this.log.warn(
      { sandboxId, err: lastError },
      'velos: host-egress policy could not be applied in time (is cube-egress up?)',
    )
    return false
  }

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
    const url =
      this.mcp.url !== '' ? this.mcp.url : hostIp !== null ? `http://${hostIp}:${this.apiPort}/mcp` : ''
    if (url === '') return null
    return { url, allowHostIp: hostIp }
  }

  private async restartOpencode(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    selected: VelosResolvedRuntimeModel,
  ): Promise<VelosConversationRecord> {
    if (conv.sandboxId === null || conv.serverPassword === null) return conv
    const sandboxId = conv.sandboxId
    // Rotate serverPassword on every restart so pollHealth can never mistakenly
    // authenticate against a lingering stale OpenCode process holding old secrets.
    const serverPassword = randomBase62(43)
    const rotated = await this.store.transitionState(
      conv.id,
      'starting',
      'starting',
      { serverPassword: this.cipher.seal(serverPassword) },
      this.now(),
      conv.startupId,
    )
    if (rotated === null) throw new VelosConflictError('agent startup was cancelled')
    let result = rotated
    let mcpToken: string | undefined
    let aiToken = ''

    const plan = this.mcpPlan()
    const devHostIp = this.mcp.allowHost ? this.resolveHostIp() : null
    const startup = buildOpencodeStartupConfig({
      selected,
      managedInferenceBaseUrl: () => this.inferenceBaseUrl(),
      mcpUrl: plan?.url,
      mcpTimeoutMs: this.mcp.timeoutMs,
      devHostIp,
    })

    const needsHostEgress = this.mcp.allowHost && (selected.usesManagedGateway || plan !== null || startup.targetsHost)
    if (needsHostEgress && devHostIp && !(await this.applyHostEgress(user, sandboxId, devHostIp))) {
      throw new VelosUpstreamError('The agent cannot reach the local host endpoint.')
    }

    const needsRuntimeKey = selected.usesManagedGateway || plan !== null
    if (needsRuntimeKey) {
      if (!this.keys) throw new VelosValidationError('Platform model credentials are not configured.')
      const minted = await this.keys.create(
        conv.ownerSub,
        `velos-agent:${conv.id}`,
        conv.organizationId,
        conv.projectId ?? (await this.projects.resolveForCreate(user, undefined)),
        conv.id,
        this.credentialLeaseSeconds,
        conv.startupId,
        conv.runtimeExpiresAt!,
      )
      aiToken = minted.aiToken
      if (plan) mcpToken = minted.token
      const updated = await this.store.transitionState(
        conv.id,
        'starting',
        'starting',
        { mcpKeyId: minted.record.keyId },
        this.now(),
        conv.startupId,
      )
      if (updated === null) {
        await this.keys.revoke(conv.ownerSub, minted.record.keyId)
        throw new VelosConflictError('agent startup was cancelled')
      }
      result = updated
      if (conv.mcpKeyId !== null && conv.mcpKeyId !== minted.record.keyId) {
        await this.keys.revoke(conv.ownerSub, conv.mcpKeyId)
      }
    }

    const file = { path: '/workspace/opencode.json', content: startup.configJson }
    const effectiveAiToken = startup.apiKey ?? aiToken
    const launch = velosLaunch(
      this.opencodePort,
      [file, ...(mcpToken ? velosKnowledgeFiles() : [])],
      mcpToken ? retiredVelosKnowledgePaths : [],
    )
    if (conv.startupId !== null) await this.assertStartup(conv.id, conv.startupId)

    const runtimeActor = asVelosRuntimeActor(user)
    await this.sandboxes.runCommand(runtimeActor, sandboxId, {
      command:
        "pkill -f 'opencode serv[e]' || true; for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do pgrep -f 'opencode serv[e]' >/dev/null || break; sleep 0.1; done; pkill -9 -f 'opencode serv[e]' || true",
      cwd: '/workspace',
      timeoutMs: 10_000,
      background: false,
      stdin: false,
    })
    await this.sandboxes.startCommand(runtimeActor, sandboxId, {
      command: launch.command,
      cwd: '/workspace',
      timeoutMs: Math.max(1, conv.runtimeExpiresAt! - this.now()),
      background: true,
      stdin: false,
      envs: {
        ...VELOS_SERVER_ENV,
        ...launch.envs,
        OPENCODE_CONFIG_CONTENT: startup.runtimeConfigJson,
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
        this.audit.record(this.syntheticUser(conv), {
          action: 'velos.credential.retired',
          resourceType: 'velos_conversation',
          resourceId: conv.id,
          details: { runtimeId: conv.mcpKeyId },
        })
      }
    } catch (error) {
      this.log.warn({ err: error, conversationId: conv.id }, 'velos: MCP credential retirement failed')
      throw new VelosUpstreamError('The agent credential could not be retired. Retry the operation shortly.')
    }
  }

  // ── Controls: abort, permissions, stop ────────────────────────────────────

  async abort(user: AuthenticatedUser, id: string): Promise<void> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    if (conv.state === 'starting') {
      await this.stopConversation(user, conv)
      return
    }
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

  private async stopConversation(
    user: AuthenticatedUser,
    conv: VelosConversationRecord,
    attempt = 0,
  ): Promise<void> {
    const cleanupId = randomBase62(24)
    const stopped = await this.store.transitionState(
      conv.id,
      conv.state,
      'stopped',
      { startupId: cleanupId, runtimeRenewAt: null },
      this.now(),
      conv.startupId,
    )
    if (stopped === null) {
      const latest = await this.store.getConversation(conv.id)
      if (latest === null) return
      if (attempt >= 3) throw new VelosConflictError('conversation changed while stopping; retry shortly')
      return this.stopConversation(user, await this.assertOwned(user, latest), attempt + 1)
    }
    this.transcript.stopMirror(conv.id)
    this.forgetSessionPermissions(stopped.sandboxId, stopped.opencodeSessionId)
    if (conv.state === 'active') {
      try {
        await this.transcript.mirrorHistory(user, stopped)
      } catch {
        this.log.warn({ conversationId: conv.id }, 'velos: final mirror failed')
      }
    }
    await this.revokeMcpKey(stopped)
    if (stopped.sandboxId !== null) await this.retireSandbox(user, stopped.sandboxId)
    await this.store.transitionState(
      conv.id,
      'stopped',
      'stopped',
      { startupId: null, sandboxId: null, opencodeSessionId: null, serverPassword: null, mcpKeyId: null },
      this.now(),
      cleanupId,
    )
    this.audit.record(user, {
      action: 'velos.conversation.stop',
      resourceType: 'velos_conversation',
      resourceId: conv.id,
    })
  }

  // ── Work status observation ───────────────────────────────────────────────

  async workStatus(user: AuthenticatedUser, id: string): Promise<VelosWorkStatus> {
    const conv = await this.assertOwned(user, await this.store.getConversation(id))
    const base = (): Pick<VelosWorkStatus, 'observedAt' | 'validForMs' | 'lastProgressAt' | 'requestMessageId'> => ({
      observedAt: iso(this.now()),
      validForMs: 15_000,
      lastProgressAt: null,
      requestMessageId: null,
    })
    if (conv.state === 'starting') {
      return {
        ...base(),
        state: this.now() - conv.updatedAt > 120_000 ? 'quiet' : 'starting',
        reason: this.now() - conv.updatedAt > 120_000 ? 'startup_delayed' : 'startup',
      }
    }
    if (conv.state !== 'active') {
      return {
        ...base(),
        validForMs: 30_000,
        state: conv.state === 'draft' ? 'idle' : conv.state === 'error' ? 'failed' : conv.state,
        reason: conv.state === 'draft' ? 'ready' : conv.state === 'error' ? 'error' : 'inactive',
      }
    }
    if (conv.sandboxId === null || conv.opencodeSessionId === null) {
      return { ...base(), state: 'interrupted', reason: 'runtime_missing' }
    }
    const key = `${id}:${conv.sandboxId}:${conv.opencodeSessionId}`
    const pending = this.workProbes.get(key)
    if (pending) return pending
    const read = (async (): Promise<VelosWorkStatus> => {
      try {
        const evidence = await this.opencode.inspectRuntime(
          await this.acquireTarget(user, conv),
          conv.opencodeSessionId!,
        )
        const at = this.now()
        const progress = activityFingerprint(evidence, at)
        const observation = await this.store.observeWork({
          conversationId: id,
          sandboxId: conv.sandboxId!,
          sessionId: conv.opencodeSessionId!,
          fingerprint: progress.fingerprint,
          progressAt: progress.progressAt,
          at,
          runtime: evidence.status.type,
        })
        if (!observation) return { ...base(), state: 'checking', reason: 'changed' }
        const status = classifyActivity(evidence, observation, at)
        if (evidence.status.type === 'idle' && conv.lastError !== null) {
          return { ...base(), state: 'failed', reason: 'error' }
        }
        return {
          ...base(),
          ...status,
          lastProgressAt: iso(observation.progressAt),
          validForMs: status.state === 'idle' ? 30_000 : 15_000,
        }
      } catch (error) {
        if (isSandboxGone(error) || (error instanceof OpencodeHttpError && error.status === 404)) {
          return { ...base(), state: 'interrupted', reason: 'runtime_missing' }
        }
        if (error instanceof OpencodeHttpError && [401, 403].includes(error.status)) {
          return { ...base(), state: 'interrupted', reason: 'runtime_auth' }
        }
        return { ...base(), state: 'unavailable', reason: 'network' }
      }
    })()
    this.workProbes.set(key, read)
    try {
      return await read
    } finally {
      if (this.workProbes.get(key) === read) this.workProbes.delete(key)
    }
  }

  // ── Transcript & workspace files delegation ───────────────────────────────

  listMessages(user: AuthenticatedUser, id: string): Promise<VelosMessage[]> {
    return this.transcript.listMessages(user, id)
  }

  displayMessages(
    user: AuthenticatedUser,
    id: string,
    query: VelosMessagePageQuery,
  ): Promise<ListVelosMessagesResponse> {
    return this.transcript.displayMessages(user, id, query)
  }

  displayMessage(user: AuthenticatedUser, id: string, messageId: string, partOffset: number): Promise<VelosMessage> {
    return this.transcript.displayMessage(user, id, messageId, partOffset)
  }

  messageContent(
    user: AuthenticatedUser,
    id: string,
    messageId: string,
    query: { partOffset: number; partId?: string; field?: 'text' | 'output'; offset: number },
  ) {
    return this.transcript.messageContent(user, id, messageId, query)
  }

  messageSnapshot(user: AuthenticatedUser, id: string): Promise<ListVelosMessagesResponse> {
    return this.transcript.messageSnapshot(user, id)
  }

  mirrorConversation(id: string): Promise<void> {
    return this.transcript.mirrorConversation(id)
  }

  close(): Promise<void> {
    return this.transcript.close()
  }

  listWorkspaceFiles(user: AuthenticatedUser, id: string, path: string, offset: number): Promise<VelosFileListResponse> {
    return this.workspaceFiles.listWorkspaceFiles(user, id, path, offset)
  }

  previewWorkspaceFile(user: AuthenticatedUser, id: string, path: string): Promise<VelosFileContentResponse> {
    return this.workspaceFiles.previewWorkspaceFile(user, id, path)
  }

  listFiles(user: AuthenticatedUser, id: string, path: string): Promise<VelosFileNode[]> {
    return this.workspaceFiles.listFiles(user, id, path)
  }

  readFile(user: AuthenticatedUser, id: string, path: string): Promise<{ path: string; content: string }> {
    return this.workspaceFiles.readFile(user, id, path)
  }

  // ── Live SSE event stream ─────────────────────────────────────────────────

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

  // ── Reaper & runtime lease supervision ────────────────────────────────────

  private async recoverUnavailableRuntime(
    conv: VelosConversationRecord,
    state?: SandboxStateDto,
  ): Promise<void> {
    const user = this.syntheticUser(conv)
    let gone = false
    if (state === undefined) {
      try {
        state = (await this.sandboxes.getSandbox(user, conv.sandboxId!)).state
      } catch (error) {
        gone = isSandboxGone(error)
      }
    }
    if (!gone && state !== 'paused') return
    const current = await this.store.getConversation(conv.id)
    if (
      current?.state !== 'active' ||
      current.sandboxId !== conv.sandboxId ||
      current.opencodeSessionId !== conv.opencodeSessionId
    ) {
      return
    }
    if (gone) await this.stopConversation(user, current)
    else {
      await this.store.transitionState(
        conv.id,
        'active',
        'paused',
        { runtimeRenewAt: null },
        this.now(),
        undefined,
        current.lastActivityAt,
      )
    }
  }

  async pauseIdle(id: string): Promise<void> {
    const conv = await this.store.getConversation(id)
    if (conv === null || conv.state !== 'active') return
    if (conv.sandboxId === null || conv.opencodeSessionId === null) {
      await this.stopConversation(this.syntheticUser(conv), conv)
      return
    }
    try {
      const snapshot = await this.transcript.messageSnapshot(this.syntheticUser(conv), id)
      if (snapshot.runtime?.status === 'unavailable') {
        await this.recoverUnavailableRuntime(conv)
        return
      }
      const latestUser = snapshot.messages.findLast((message) => message.role === 'user')
      const last = snapshot.messages.at(-1)
      const unfinished =
        latestUser !== undefined &&
        !(
          last?.role === 'assistant' &&
          (last.info as { parentID?: string })?.parentID === latestUser.opencodeMessageId &&
          isVelosAssistantFinished(last.info, last.parts)
        )
      if (snapshot.runtime?.status !== 'idle' || unfinished) {
        await this.store.bumpActivity(id, this.now())
        if (latestUser && !this.transcript.hasMirror(id)) {
          this.transcript.scheduleBackgroundMirror(id, latestUser.opencodeMessageId)
        }
        return
      }
    } catch {
      return
    }
    const cleanupId = randomBase62(24)
    const claimed = await this.store.transitionState(
      id,
      'active',
      'paused',
      { startupId: cleanupId, runtimeRenewAt: null },
      this.now(),
      undefined,
      conv.lastActivityAt,
    )
    if (claimed === null) return
    try {
      await this.revokeMcpKey(conv)
      await this.sandboxes.pause(this.syntheticUser(conv), conv.sandboxId)
      await this.store.transitionState(id, 'paused', 'paused', { startupId: null }, this.now(), cleanupId)
    } catch (error) {
      if (error instanceof AppError && (error.code === 'quota_exceeded' || error.statusCode === 402 || error.statusCode === 429)) {
        // Paused-machine cap or wallet policy prevents pausing — stop & kill cleanly so compute never burns indefinitely.
        await this.store.transitionState(id, 'paused', 'paused', { startupId: null }, this.now(), cleanupId)
        const latest = await this.store.getConversation(id)
        if (latest) await this.stopConversation(this.syntheticUser(latest), latest)
        return
      }
      await this.store.transitionState(
        id,
        'paused',
        'active',
        { startupId: null, runtimeRenewAt: this.now() + 30_000 },
        this.now(),
        cleanupId,
      )
      this.log.warn({ conversationId: id }, 'velos: idle pause failed')
    }
  }

  async maintainRuntimeLeases(limit = 20): Promise<number> {
    if (this.transcript.shuttingDown) return 0
    const claims = await this.store.claimRuntimeRenewals(this.now(), limit)
    let index = 0
    await Promise.all(
      Array.from({ length: Math.min(4, claims.length) }, async () => {
        while (index < claims.length) {
          const claim = claims[index++]!
          try {
            await this.maintainRuntime(claim)
          } catch {
            this.log.warn({ conversationId: claim.id }, 'velos: runtime supervision will retry')
          }
        }
      }),
    )
    return claims.length
  }

  private async maintainRuntime(claim: VelosConversationRecord): Promise<void> {
    const next = (): number => Math.min(this.now() + this.runtimeRenewMs, claim.runtimeExpiresAt!)
    const retryAt = (): number => Math.min(this.now() + 30_000, claim.runtimeExpiresAt!)
    if (claim.runtimeExpiresAt === null || claim.sandboxId === null || claim.opencodeSessionId === null) {
      return
    }
    if (claim.runtimeExpiresAt <= this.now()) {
      await this.pauseRuntime(
        claim,
        'This run reached its time limit. Your workspace is saved. Send a message to continue.',
      )
      return
    }
    try {
      const current = await this.store.getConversation(claim.id)
      if (
        current?.state !== 'active' ||
        current.runtimeRenewAt !== claim.runtimeRenewAt ||
        current.mcpKeyId !== claim.mcpKeyId
      ) {
        return
      }
      if (!(await this.authorizeRuntime(claim.ownerSub, claim.organizationId))) {
        await this.pauseRuntime(
          claim,
          'This run was paused because its workspace access is no longer available.',
        )
        return
      }
      const snapshot = await this.transcript.messageSnapshot(this.syntheticUser(claim), claim.id)
      if (snapshot.runtime?.status === 'unavailable') {
        await this.recoverUnavailableRuntime(claim)
        await this.store.finishRuntimeRenewal(claim, retryAt())
        return
      }
      const user = snapshot.messages.findLast((message) => message.role === 'user')
      const last = snapshot.messages.at(-1)
      const finished =
        !user ||
        (last?.role === 'assistant' &&
          (last.info as { parentID?: string })?.parentID === user.opencodeMessageId &&
          isVelosAssistantFinished(last.info, last.parts))
      if (snapshot.runtime?.status === 'idle' && finished) {
        await this.store.finishRuntimeRenewal(claim, next())
        return
      }
      if (
        claim.mcpKeyId !== null &&
        (!this.keys?.renew || (this.keys.isActive && !(await this.keys.isActive(claim.mcpKeyId))))
      ) {
        await this.pauseRuntime(
          claim,
          'This run was paused because its credentials expired or were revoked. Your workspace is saved.',
        )
        return
      }
      const native = await this.sandboxes.getSandbox(this.syntheticUser(claim), claim.sandboxId)
      if (native.state !== 'running') {
        await this.recoverUnavailableRuntime(claim, native.state)
        await this.store.finishRuntimeRenewal(claim, retryAt())
        return
      }
      const seconds = Math.min(this.sandboxTimeoutSeconds, Math.ceil((claim.runtimeExpiresAt - this.now()) / 1000))
      if (seconds <= 0) {
        await this.pauseRuntime(claim, 'This run reached its time limit. Your workspace is saved.')
        return
      }
      await this.sandboxes.setSandboxTimeout(
        this.syntheticUser(claim),
        claim.sandboxId,
        seconds,
        claim.runtimeExpiresAt,
      )
      if (claim.mcpKeyId !== null && this.keys?.renew && !(await this.keys.renew(claim, this.credentialLeaseSeconds))) {
        await this.pauseRuntime(
          claim,
          'This run was paused because its credentials expired or were revoked. Your workspace is saved.',
        )
        return
      }
      await this.store.finishRuntimeRenewal(claim, next())
    } catch (error) {
      if (this.now() >= claim.runtimeExpiresAt) {
        await this.pauseRuntime(
          claim,
          'This run reached its time limit. Your workspace is saved. Send a message to continue.',
        )
        return
      }
      if (isSandboxGone(error)) {
        await this.recoverUnavailableRuntime(claim)
        return
      }
      if (isSandboxHardDeadlineExpired(error)) {
        const current = await this.store.getConversation(claim.id)
        if (current?.state === 'active' && current.sandboxId === claim.sandboxId) {
          await this.stopConversation(this.syntheticUser(current), current)
        }
        return
      }
      if (error instanceof AppError && ([400, 402, 403].includes(error.statusCode) || error.code === 'quota_exceeded')) {
        await this.pauseRuntime(
          claim,
          'This run was paused because access could not be renewed. Your workspace is saved.',
        )
        return
      }
      await this.store.finishRuntimeRenewal(claim, retryAt())
    }
  }

  private async pauseRuntime(claim: VelosConversationRecord, reason: string): Promise<void> {
    const cleanupId = randomBase62(24)
    const paused = await this.store.pauseRuntime(claim, cleanupId, reason, this.now())
    if (!paused) return
    this.transcript.stopMirror(claim.id)
    try {
      await this.revokeMcpKey(paused)
      try {
        const target = await this.acquireTarget(this.syntheticUser(paused), paused)
        await this.opencode.abort(target, paused.opencodeSessionId!)
        await this.transcript.mirrorHistory(this.syntheticUser(paused), paused)
      } catch {
        /* Transport/network failure must not prevent compute pause. */
      }
      await this.sandboxes.pause(this.syntheticUser(paused), paused.sandboxId!)
      await this.store.transitionState(claim.id, 'paused', 'paused', { startupId: null }, this.now(), cleanupId)
      this.audit.record(this.syntheticUser(paused), {
        action: 'velos.runtime.pause',
        resourceType: 'velos_conversation',
        resourceId: claim.id,
      })
    } catch (error) {
      if (error instanceof AppError && (error.code === 'quota_exceeded' || error.statusCode === 402 || error.statusCode === 429)) {
        await this.store.transitionState(claim.id, 'paused', 'paused', { startupId: null }, this.now(), cleanupId)
        const latest = await this.store.getConversation(claim.id)
        if (latest) await this.stopConversation(this.syntheticUser(latest), latest)
        return
      }
      await this.store.transitionState(
        claim.id,
        'paused',
        'active',
        { startupId: null, runtimeRenewAt: this.now() + 30_000 },
        this.now(),
        cleanupId,
      )
      throw error
    }
  }

  async recoverPausedCleanup(claim: VelosConversationRecord): Promise<void> {
    const current = await this.store.getConversation(claim.id)
    if (current?.state !== 'paused' || !current.startupId || current.startupId !== claim.startupId) return
    await this.revokeMcpKey(current)
    if (current.sandboxId) {
      try {
        const native = await this.sandboxes.getSandbox(this.syntheticUser(current), current.sandboxId)
        if (native.state === 'running') {
          await this.sandboxes.pause(this.syntheticUser(current), current.sandboxId)
        }
      } catch (error) {
        if (!isSandboxGone(error)) throw error
      }
    }
    await this.store.transitionState(
      current.id,
      'paused',
      'paused',
      { startupId: null, runtimeRenewAt: null },
      this.now(),
      current.startupId,
    )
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

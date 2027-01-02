/**
 * AgentService — control-plane front door for the in-sandbox Agent Runtime.
 *
 * It owns one policy: a sandbox's agent runtime is installed and started on
 * demand, the first time any agent operation touches that sandbox. The runtime
 * file is written through the normal files API and started as a background
 * command; its Bearer key is derived from the deployment pepper and the sandbox
 * id, so nothing secret needs to be stored in Postgres and a forked child can
 * never authenticate to the parent's copied runtime process (the child derives
 * a different key and reprovisions its own).
 */
import { createHmac, randomUUID } from 'node:crypto'

import type {
  AgentCapabilities,
  AgentConversation,
  AgentConversationList,
  AgentEventsQuery,
  AgentEventsResponse,
  AgentHarness,
  AgentInterruptBody,
  AgentInterruptResponse,
  AgentLoginFile,
  AgentPrompt,
  AgentPromptBody,
  AgentSteerBody,
  AgentSteerResponse,
} from '@corevelos/contract'

import { AppError, badRequest, conflict, notFound, payloadTooLarge, upstreamUnavailable } from '../errors.js'
import type { AuthActor } from '../ports/auth.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import type { AgentCredentialInjection, AgentCredentialResolver } from './credentialPort.js'
import { AGENT_RUNTIME_SOURCE } from './guestRuntimeSource.js'
import {
  AgentGuestClient,
  AgentGuestError,
  type AgentGuestTarget,
} from './guestClient.js'

export const DEFAULT_AGENT_PORT = 8671
export const AGENT_RUNTIME_PATH = '/opt/corevelos/agent/runtime.py'
const AGENT_STATE_DIR = '/root/.corevelos/agent'
const DEFAULT_READINESS_TIMEOUT_MS = 25_000
const MAX_START_TIMEOUT_MS = 2_147_483_647

export interface AgentServiceOptions {
  sandboxes: CubeSandboxService
  /** Deployment pepper used to derive a per-sandbox runtime key (never stored). */
  apiKeyPepper: string
  port?: number
  runtimeSource?: string
  readinessTimeoutMs?: number
  guest?: AgentGuestClient
  /** Account-level credential profiles (API keys and subscription logins). */
  credentialResolver?: AgentCredentialResolver
}

export interface AgentRuntimeHandle {
  target: AgentGuestTarget
  capabilities: AgentCapabilities
}

export class AgentService {
  private readonly sandboxes: CubeSandboxService
  private readonly apiKeyPepper: string
  private readonly port: number
  private readonly runtimeSource: string
  private readonly readinessTimeoutMs: number
  private readonly guest: AgentGuestClient
  private readonly credentialResolver?: AgentCredentialResolver

  constructor(options: AgentServiceOptions) {
    this.sandboxes = options.sandboxes
    this.apiKeyPepper = options.apiKeyPepper
    this.port = options.port ?? DEFAULT_AGENT_PORT
    this.runtimeSource = options.runtimeSource ?? AGENT_RUNTIME_SOURCE
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS
    this.guest = options.guest ?? new AgentGuestClient()
    this.credentialResolver = options.credentialResolver
  }

  /** Deterministic per-sandbox runtime key; rotating the pepper reprovisions runtimes. */
  private runtimeKey(sandboxId: string): string {
    return createHmac('sha256', this.apiKeyPepper)
      .update(`corevelos-agent-runtime:v1:${sandboxId}`)
      .digest('hex')
  }

  private async buildTarget(user: AuthActor, sandboxId: string): Promise<AgentGuestTarget> {
    const preview = await this.sandboxes.getPreviewUrls(user, sandboxId)
    return {
      sandboxId,
      domain: preview.domain,
      trafficToken: preview.trafficAccessToken ?? null,
      port: this.port,
      apiKey: this.runtimeKey(sandboxId),
    }
  }

  /**
   * Ensure the runtime is alive in the sandbox, installing and launching it on
   * first use (or after a cold restore/fork). Idempotent and safe to call on
   * every request: a healthy runtime answers one cheap capabilities probe.
   */
  async ensureRuntime(user: AuthActor, sandboxId: string, signal?: AbortSignal): Promise<AgentRuntimeHandle> {
    const detail = await this.sandboxes.getSandbox(user, sandboxId)
    if (detail.state === 'pausing') {
      throw conflict('The sandbox is being paused; wait for it to settle and retry.')
    }
    if (detail.state === 'paused') {
      await this.sandboxes.resume(user, sandboxId, {})
    }
    const target = await this.buildTarget(user, sandboxId)
    try {
      const capabilities = await this.guest.capabilities(target, 3_000, signal)
      if (capabilities.application === 'corevelos-agent') return { target, capabilities }
    } catch (error) {
      if (!(error instanceof AgentGuestError)) throw error
      // 401/404/502/…: either no runtime yet or a copied parent runtime that
      // does not accept this sandbox's derived key. Provision a fresh one.
    }
    await this.installAndLaunch(user, sandboxId, target, detail.endAt, signal)
    const deadline = Date.now() + this.readinessTimeoutMs
    let lastReason = 'no response'
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      try {
        const capabilities = await this.guest.capabilities(target, 2_000, signal)
        if (capabilities.application === 'corevelos-agent') return { target, capabilities }
        lastReason = 'unexpected capabilities payload'
      } catch (error) {
        lastReason = error instanceof AgentGuestError ? `${error.status}: ${error.message}` : 'network error'
      }
      await sleep(250)
    }
    throw upstreamUnavailable(
      `The sandbox agent runtime did not become ready in time (${lastReason}). The template must provide python3; runtime log is in the background process output.`,
    )
  }

  private async installAndLaunch(
    user: AuthActor,
    sandboxId: string,
    target: AgentGuestTarget,
    endAt: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const instanceId = `inst_${randomUUID()}`
    await this.sandboxes.writeFile(user, sandboxId, {
      path: AGENT_RUNTIME_PATH,
      content: this.runtimeSource,
    })
    let timeoutMs = 86_400_000
    if (endAt !== undefined) {
      const remaining = Date.parse(endAt) - Date.now()
      if (Number.isFinite(remaining) && remaining > 0) {
        timeoutMs = Math.min(MAX_START_TIMEOUT_MS, Math.max(60_000, remaining + 120_000))
      }
    }
    const started = await this.sandboxes.startCommand(user, sandboxId, {
      command: `python3 -I ${AGENT_RUNTIME_PATH} --port ${this.port} --bind 0.0.0.0 --state-dir ${AGENT_STATE_DIR}`,
      cwd: '/',
      timeoutMs,
      background: true,
      stdin: false,
      envs: {
        COREVELOS_AGENT_KEY: target.apiKey,
        COREVELOS_AGENT_INSTANCE: instanceId,
      },
    })
    signal?.throwIfAborted()
    // Give a missing-python3 template an immediate, actionable error rather
    // than a 25-second readiness timeout.
    await sleep(300)
    try {
      const status = await this.sandboxes.commandStatus(user, sandboxId, started.pid)
      if (status !== null && !status.running) {
        if (status.exitCode === 127) {
          throw upstreamUnavailable(
            'The sandbox template does not provide python3, so the agent runtime cannot start. Use an agent-capable template or install python3 in the template.',
          )
        }
        throw upstreamUnavailable(
          `The sandbox agent runtime exited before becoming ready (exit ${status.exitCode ?? 'unknown'}).`,
        )
      }
    } catch (error) {
      if (error instanceof AppError) throw error
      // commandStatus is advisory; readiness polling below remains authoritative.
    }
  }

  private mapGuestError(error: unknown): never {
    if (error instanceof AppError) throw error
    if (error instanceof AgentGuestError) {
      if (error.status === 400) throw badRequest(error.message)
      if (error.status === 404) throw notFound(error.message)
      if (error.status === 409) throw conflict(error.message)
      if (error.status === 413) throw payloadTooLarge(error.message)
      if (error.status === 401) {
        throw upstreamUnavailable('The sandbox agent runtime rejected its control-plane key; retry the request to reprovision it.')
      }
      throw upstreamUnavailable(`The sandbox agent runtime is unavailable: ${error.message}`)
    }
    throw error
  }

  async capabilities(user: AuthActor, sandboxId: string, signal?: AbortSignal): Promise<AgentCapabilities> {
    const { capabilities } = await this.ensureRuntime(user, sandboxId, signal)
    return capabilities
  }

  async listConversations(user: AuthActor, sandboxId: string, signal?: AbortSignal): Promise<AgentConversationList> {
    const { target } = await this.ensureRuntime(user, sandboxId, signal)
    try {
      return await this.guest.listConversations(target, signal)
    } catch (error) {
      this.mapGuestError(error)
    }
  }

  async getConversation(
    user: AuthActor,
    sandboxId: string,
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<AgentConversation> {
    const { target } = await this.ensureRuntime(user, sandboxId, signal)
    try {
      return await this.guest.getConversation(target, conversationId, signal)
    } catch (error) {
      this.mapGuestError(error)
    }
  }

  private async resolveInjection(
    user: AuthActor,
    profile: string | undefined,
    harness: AgentHarness,
    explicitEnv?: Record<string, string>,
  ): Promise<AgentCredentialInjection> {
    if (this.credentialResolver === undefined || profile === 'none') return { env: {}, loginFiles: [] }
    return this.credentialResolver.resolveHarnessCredentials(user, profile, harness, explicitEnv)
  }

  async prompt(user: AuthActor, sandboxId: string, body: AgentPromptBody, signal?: AbortSignal): Promise<AgentPrompt> {
    const { target, capabilities } = await this.ensureRuntime(user, sandboxId, signal)
    const { credentialProfile, ...rest } = body
    let harness = rest.harness
    if (harness === undefined && rest.conversationId !== undefined) {
      try {
        harness = (await this.guest.getConversation(target, rest.conversationId, signal)).harness
      } catch (error) {
        if (!(error instanceof AgentGuestError && error.status === 404)) throw error
      }
    }
    if (harness === undefined) harness = capabilities.harnesses.find((entry) => entry.available)?.id
    const injection =
      harness === undefined
        ? { env: {}, loginFiles: [] as AgentLoginFile[] }
        : await this.resolveInjection(user, credentialProfile, harness, rest.env)
    const explicitEnv = rest.env ?? {}
    const mergedEnv: Record<string, string> = { ...injection.env, ...explicitEnv }
    try {
      return await this.guest.submitPrompt(
        target,
        {
          ...rest,
          ...(harness === undefined ? {} : { harness }),
          ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
          ...(injection.loginFiles.length > 0 ? { loginFiles: injection.loginFiles } : {}),
        },
        signal,
      )
    } catch (error) {
      this.mapGuestError(error)
    }
  }

  async getPrompt(user: AuthActor, sandboxId: string, promptId: string, signal?: AbortSignal): Promise<AgentPrompt> {
    const { target } = await this.ensureRuntime(user, sandboxId, signal)
    try {
      return await this.guest.getPrompt(target, promptId, signal)
    } catch (error) {
      this.mapGuestError(error)
    }
  }

  async events(
    user: AuthActor,
    sandboxId: string,
    query: AgentEventsQuery,
    signal?: AbortSignal,
  ): Promise<AgentEventsResponse> {
    const { target } = await this.ensureRuntime(user, sandboxId, signal)
    try {
      return await this.guest.events(target, query, signal)
    } catch (error) {
      this.mapGuestError(error)
    }
  }

  async steer(user: AuthActor, sandboxId: string, body: AgentSteerBody, signal?: AbortSignal): Promise<AgentSteerResponse> {
    const { target } = await this.ensureRuntime(user, sandboxId, signal)
    const { credentialProfile, ...rest } = body
    let injection: AgentCredentialInjection = { env: {}, loginFiles: [] }
    try {
      const conversation = await this.guest.getConversation(target, body.conversationId, signal)
      injection = await this.resolveInjection(user, credentialProfile, conversation.harness)
    } catch (error) {
      if (error instanceof AgentGuestError) this.mapGuestError(error)
      throw error
    }
    try {
      return await this.guest.steer(
        target,
        {
          ...rest,
          ...(Object.keys(injection.env).length > 0 ? { env: injection.env } : {}),
          ...(injection.loginFiles.length > 0 ? { loginFiles: injection.loginFiles } : {}),
        },
        signal,
      )
    } catch (error) {
      this.mapGuestError(error)
    }
  }

  async interrupt(
    user: AuthActor,
    sandboxId: string,
    body: AgentInterruptBody,
    signal?: AbortSignal,
  ): Promise<AgentInterruptResponse> {
    const { target } = await this.ensureRuntime(user, sandboxId, signal)
    try {
      return await this.guest.interrupt(target, body, signal)
    } catch (error) {
      this.mapGuestError(error)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Harness ids a caller can request (re-exported for services that route by harness). */
export type { AgentHarness }

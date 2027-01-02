/**
 * HTTP client for the in-sandbox Agent Runtime.
 *
 * Reaches the guest port through the same restricted preview host the Velos
 * OpenCode client uses (`https://{port}-{sandboxId}.{domain}`) with the
 * sandbox's traffic token plus the runtime's own per-sandbox Bearer key.
 */
import type { z } from 'zod'

import {
  AgentCapabilitiesSchema,
  AgentConversationListSchema,
  AgentConversationSchema,
  AgentEventsResponseSchema,
  AgentInterruptResponseSchema,
  AgentPromptSchema,
  AgentSteerResponseSchema,
  type AgentCapabilities,
  type AgentConversation,
  type AgentConversationList,
  type AgentEventsQuery,
  type AgentEventsResponse,
  type AgentInterruptBody,
  type AgentInterruptResponse,
  type AgentLoginFile,
  type AgentPrompt,
  type AgentPromptBody,
  type AgentSteerBody,
  type AgentSteerResponse,
} from '@corevelos/contract'

import { TRAFFIC_TOKEN_HEADERS } from '../sandboxEnvdAuth.js'

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export interface AgentGuestTarget {
  sandboxId: string
  domain: string
  trafficToken: string | null
  port: number
  apiKey: string
  /** Test seam only: replaces the host-based preview URL. */
  baseUrlOverride?: string
}

export class AgentGuestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AgentGuestError'
  }
}

export class AgentGuestClient {
  constructor(private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch) {}

  private baseUrl(target: AgentGuestTarget): string {
    if (target.baseUrlOverride !== undefined) return target.baseUrlOverride.replace(/\/$/, '')
    return `https://${target.port}-${target.sandboxId}.${target.domain}`
  }

  private async request<T>(
    schema: z.ZodType<T>,
    target: AgentGuestTarget,
    method: string,
    path: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers = new Headers()
    if (target.trafficToken !== null) {
      for (const name of TRAFFIC_TOKEN_HEADERS) headers.set(name, target.trafficToken)
    }
    headers.set('authorization', `Bearer ${target.apiKey}`)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
    let res: Response
    try {
      res = await this.fetchImpl(`${this.baseUrl(target)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: combined,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'network error'
      throw new AgentGuestError(502, 'upstream_unavailable', `agent runtime request failed: ${message}`)
    }
    const text = await this.readBounded(res)
    let parsed: unknown = undefined
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = undefined
      }
    }
    if (!res.ok) {
      const errorBody =
        parsed !== null && typeof parsed === 'object' && 'error' in parsed
          ? (parsed as { error?: { code?: unknown; message?: unknown } }).error
          : undefined
      const code = typeof errorBody?.code === 'string' ? errorBody.code : 'agent_runtime_error'
      const message =
        typeof errorBody?.message === 'string'
          ? errorBody.message
          : `agent runtime answered HTTP ${res.status}`
      throw new AgentGuestError(res.status, code, message)
    }
    const result = schema.safeParse(parsed)
    if (!result.success) {
      throw new AgentGuestError(502, 'invalid_runtime_response', 'agent runtime returned an unexpected response')
    }
    return result.data
  }

  private async readBounded(res: Response): Promise<string> {
    const reader = res.body?.getReader()
    if (!reader) return ''
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        total += chunk.value.byteLength
        if (total > MAX_RESPONSE_BYTES) {
          throw new AgentGuestError(502, 'response_too_large', 'agent runtime response exceeded 8 MiB')
        }
        chunks.push(chunk.value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  async capabilities(target: AgentGuestTarget, timeoutMs = 4_000, signal?: AbortSignal): Promise<AgentCapabilities> {
    return this.request(AgentCapabilitiesSchema, target, 'GET', '/v1/capabilities', undefined, timeoutMs, signal)
  }

  async listConversations(target: AgentGuestTarget, signal?: AbortSignal): Promise<AgentConversationList> {
    return this.request(AgentConversationListSchema, target, 'GET', '/v1/conversations', undefined, 15_000, signal)
  }

  async getConversation(target: AgentGuestTarget, conversationId: string, signal?: AbortSignal): Promise<AgentConversation> {
    return this.request(
      AgentConversationSchema,
      target,
      'GET',
      `/v1/conversations/${encodeURIComponent(conversationId)}`,
      undefined,
      15_000,
      signal,
    )
  }

  async submitPrompt(
    target: AgentGuestTarget,
    body: AgentPromptBody & { loginFiles?: AgentLoginFile[] },
    signal?: AbortSignal,
  ): Promise<AgentPrompt> {
    return this.request(AgentPromptSchema, target, 'POST', '/v1/prompts', body, 20_000, signal)
  }

  async getPrompt(target: AgentGuestTarget, promptId: string, signal?: AbortSignal): Promise<AgentPrompt> {
    return this.request(
      AgentPromptSchema,
      target,
      'GET',
      `/v1/prompts/${encodeURIComponent(promptId)}`,
      undefined,
      15_000,
      signal,
    )
  }

  async events(target: AgentGuestTarget, query: AgentEventsQuery, signal?: AbortSignal): Promise<AgentEventsResponse> {
    const params = new URLSearchParams()
    if (query.conversationId) params.set('conversationId', query.conversationId)
    if (query.promptId) params.set('promptId', query.promptId)
    params.set('after', String(query.after))
    params.set('limit', String(query.limit))
    params.set('waitMs', String(query.waitMs))
    return this.request(
      AgentEventsResponseSchema,
      target,
      'GET',
      `/v1/events?${params.toString()}`,
      undefined,
      query.waitMs + 15_000,
      signal,
    )
  }

  async steer(
    target: AgentGuestTarget,
    body: Omit<AgentSteerBody, 'credentialProfile'> & { env?: Record<string, string>; loginFiles?: AgentLoginFile[] },
    signal?: AbortSignal,
  ): Promise<AgentSteerResponse> {
    return this.request(AgentSteerResponseSchema, target, 'POST', '/v1/steer', body, 20_000, signal)
  }

  async interrupt(
    target: AgentGuestTarget,
    body: AgentInterruptBody,
    signal?: AbortSignal,
  ): Promise<AgentInterruptResponse> {
    return this.request(AgentInterruptResponseSchema, target, 'POST', '/v1/interrupt', body, 15_000, signal)
  }
}

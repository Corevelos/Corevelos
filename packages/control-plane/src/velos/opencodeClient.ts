/**
 * The control plane's client for a headless `opencode` server running inside a
 * sandbox — the one module that knows opencode's wire protocol and how to reach
 * a restricted guest port.
 *
 * Reaching the guest: a Velos sandbox is created `restricted`, so CubeProxy
 * rejects any request to it — every port, opencode's 4096 included — that does
 * not carry the sandbox's traffic token. The hostname `{port}-{sandboxId}.
 * {domain}` resolves to CubeProxy because `sandboxGateway.ts` pins `dns.lookup`
 * process-wide (wildcard TLS). Crucially, the app's *global* `fetch` is NOT the
 * one `sandboxEnvdAuth.ts` patches (that patches only the e2b SDK's undici), so
 * this client sets the traffic-token header itself.
 *
 * Two credentials on every call: the traffic token (CubeProxy's gate) and HTTP
 * Basic `opencode:<serverPassword>` (opencode's own `OPENCODE_SERVER_PASSWORD`
 * gate) — defence in depth, so even a party inside the proxy trust boundary
 * still needs the per-sandbox password.
 *
 * Wire details (health path, auth body, event shape) are all isolated here so
 * protocol updates only touch one file.
 */
import type { FastifyBaseLogger } from 'fastify'

import { TRAFFIC_TOKEN_HEADERS } from '../sandboxEnvdAuth.js'
import { VELOS_SESSION_PERMISSION } from './permissions.js'

/** Everything needed to address one sandbox's opencode. */
export interface OpencodeTarget {
  sandboxId: string
  domain: string
  trafficToken: string | null
  serverPassword: string
}

/** opencode's message shape: metadata plus an ordered list of content parts. */
export interface OpencodeMessage {
  info: Record<string, unknown>
  parts: Array<Record<string, unknown>>
}

export interface OpencodeRuntimeStatus { type: 'idle' | 'busy' | 'retry'; attempt?: number; next?: number }
export interface OpencodePermission { id: string; sessionID: string; permission?: string }
export interface OpencodeQuestion { id: string; sessionID: string; questions?: Array<{ question?: string }> }

/** One event off the `/event` SSE bus. `type` discriminates; `properties` carries the payload. */
export interface OpencodeEvent {
  type: string
  properties?: Record<string, unknown>
}

export interface PromptBody {
  messageID?: string
  agent?: string
  model?: { providerID: string; modelID: string }
  parts: Array<{ type: 'text'; text: string }>
}

export interface OpencodeClientOptions {
  port?: number
  requestTimeoutMs?: number
  logger?: FastifyBaseLogger
  /** Test seam: when set, every call goes here instead of the preview-URL host. */
  baseUrlOverride?: string
}

export class OpencodeClient {
  private readonly port: number
  private readonly requestTimeoutMs: number
  private readonly baseUrlOverride?: string
  private readonly log?: FastifyBaseLogger

  constructor(options: OpencodeClientOptions) {
    this.port = options.port ?? 4096
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000
    this.baseUrlOverride = options.baseUrlOverride
    this.log = options.logger
  }

  private baseUrl(target: OpencodeTarget): string {
    if (this.baseUrlOverride !== undefined) return this.baseUrlOverride.replace(/\/$/, '')
    return `https://${this.port}-${target.sandboxId}.${target.domain}`
  }

  private headers(target: OpencodeTarget, json: boolean): Headers {
    const headers = new Headers()
    if (json) headers.set('content-type', 'application/json')
    if (target.trafficToken !== null) {
      for (const name of TRAFFIC_TOKEN_HEADERS) headers.set(name, target.trafficToken)
    }
    headers.set('authorization', `Basic ${Buffer.from(`opencode:${target.serverPassword}`).toString('base64')}`)
    return headers
  }

  private async request<T>(
    target: OpencodeTarget,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = this.requestTimeoutMs,
    maxResponseBytes?: number,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl(target)}${path}`, {
      method,
      headers: this.headers(target, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      // The endpoint is guest-controlled; a redirect could turn this into an
      // SSRF (302 response readback or 307 POST replay) from the control plane.
      redirect: 'error',
    })
    const effectiveMaxBytes = maxResponseBytes ?? 16 * 1024 * 1024
    const readBounded = async (limit: number): Promise<Buffer> => {
      const reader = res.body?.getReader()
      if (!reader) return Buffer.alloc(0)
      const chunks: Uint8Array[] = []
      let length = 0
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          length += chunk.value.byteLength
          if (length > limit) {
            await reader.cancel().catch(() => {})
            throw new Error('opencode response exceeded its limit')
          }
          chunks.push(chunk.value)
        }
      } finally {
        reader.releaseLock()
      }
      return Buffer.concat(chunks)
    }
    if (!res.ok) {
      let text = ''
      const errLimit = maxResponseBytes === undefined ? 64 * 1024 : Math.min(maxResponseBytes, 4 * 1024)
      try {
        text = (await readBounded(errLimit)).toString('utf8')
      } catch {
        text = ''
      }
      throw new OpencodeHttpError(res.status, `opencode ${method} ${path} → ${res.status}`, text)
    }
    if (res.status === 204) return undefined as T
    const buf = await readBounded(effectiveMaxBytes)
    if (maxResponseBytes !== undefined) {
      if (buf.length === 0) throw new Error('opencode returned no status body')
      return JSON.parse(buf.toString('utf8')) as T
    }
    const contentType = res.headers.get('content-type') ?? ''
    const text = buf.toString('utf8')
    return (contentType.includes('application/json') ? JSON.parse(text) : text) as T
  }

  /** Detailed health check distinguishing transient boot retries from permanent
   * CubeProxy missing host-port mappings (`port is not open`) on multi-node clusters. */
  async healthProbe(target: OpencodeTarget): Promise<{
    healthy: boolean
    reason?: string
    portNotExposed?: boolean
  }> {
    try {
      const result = await this.request<{ healthy?: boolean }>(
        target,
        'GET',
        '/global/health',
        undefined,
        Math.min(this.requestTimeoutMs, 5_000),
        4096,
      )
      return result?.healthy === true
        ? { healthy: true }
        : { healthy: false, reason: 'unhealthy_payload' }
    } catch (error) {
      if (error instanceof OpencodeHttpError) {
        const portNotExposed =
          error.status === 502 &&
          error.body.includes('port is not open')
        return {
          healthy: false,
          reason: `HTTP ${error.status}${portNotExposed ? ' (port_not_open)' : ''}`,
          ...(portNotExposed ? { portNotExposed: true } : {}),
        }
      }
      const code = (error as { cause?: { code?: string }; name?: string } | null)?.cause?.code
        ?? (error instanceof Error ? error.name : 'error')
      return { healthy: false, reason: code }
    }
  }

  /** Require the documented health payload, not merely a reachable HTTP port. */
  async health(target: OpencodeTarget): Promise<boolean> {
    return (await this.healthProbe(target)).healthy
  }

  /** Health/session creation leave the provider catalog and tool schemas lazy in
   * the pinned runtime. Initialize them before publishing a ready conversation,
   * so their synchronous cold work cannot block the first live observations.
   * These GETs neither execute tools nor submit inference. */
  async prepareRuntime(
    target: OpencodeTarget,
    ref: { providerId: string; modelId: string },
    timeoutMs = this.requestTimeoutMs,
    check?: () => Promise<void>,
    initializeMcp = false,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1, Math.min(timeoutMs, this.requestTimeoutMs, 60_000))
    const remaining = () => {
      const ms = deadline - Date.now()
      if (ms <= 0) { const error = new Error('opencode runtime initialization timed out'); error.name = 'TimeoutError'; throw error }
      return ms
    }
    const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
    await check?.()
    // Warm independent discovery paths concurrently so cold MCP + skill reads
    // overlap with OpenCode's heavier provider catalog initialization.
    const [providers, skills, mcp] = await Promise.all([
      this.request<unknown>(target, 'GET', '/provider', undefined, remaining(), 4 * 1024 * 1024),
      this.request<unknown>(target, 'GET', '/skill', undefined, remaining(), 1024 * 1024),
      initializeMcp
        ? this.request<unknown>(target, 'GET', '/mcp', undefined, remaining(), 64 * 1024)
        : Promise.resolve<unknown>(undefined),
    ])
    if (!record(providers) || !Array.isArray(providers.all) || !providers.all.some(provider =>
      record(provider) && provider.id === ref.providerId && record(provider.models) && record(provider.models[ref.modelId]))) {
      throw new Error('opencode runtime did not initialize the selected model')
    }
    if (!Array.isArray(skills)) throw new Error('opencode runtime did not initialize skill discovery')
    if (initializeMcp && !record(mcp)) {
      // Connection failure remains actionable through the existing admission
      // check, which preserves the runtime for repair without sending inference.
      throw new Error('opencode runtime did not initialize platform connections')
    }
    await check?.()
    const query = new URLSearchParams({ provider: ref.providerId, model: ref.modelId })
    const tools = await this.request<unknown>(target, 'GET', `/experimental/tool?${query}`, undefined, remaining(), 4 * 1024 * 1024)
    if (!Array.isArray(tools) || tools.length === 0 || tools.some(tool => !record(tool)
      || typeof tool.id !== 'string' || tool.id.length === 0 || typeof tool.description !== 'string'
      || (!record(tool.parameters) && typeof tool.parameters !== 'boolean'))) {
      throw new Error('opencode runtime did not initialize valid tool schemas')
    }
    await check?.()
  }

  /** Read the running instance's config, not the conversation's desired model.
   * A model/credential PATCH changes metadata before the guest has reloaded its provider. */
  async isConfiguredForModel(
    target: OpencodeTarget,
    ref: { providerId: string; modelId: string },
    expected?: { providerName?: string; baseUrl?: string },
  ): Promise<boolean> {
    const config = await this.request<{
      model?: string
      agent?: { velos?: { model?: string } }
      provider?: Record<string, { name?: string; options?: { baseURL?: string }; models?: Record<string, unknown> }>
    }>(target, 'GET', '/config', undefined, Math.min(this.requestTimeoutMs, 4_000), 1024 * 1024)
    const model = `${ref.providerId}/${ref.modelId}`
    const provider = config.provider?.[ref.providerId]
    if (config.model !== model || config.agent?.velos?.model !== model || !provider?.models?.[ref.modelId]) {
      return false
    }
    if (expected?.providerName !== undefined && provider.name !== expected.providerName) return false
    if (expected?.baseUrl !== undefined && (provider.options?.baseURL ?? '') !== expected.baseUrl) return false
    return true
  }

  /** An expected MCP connection must be ready before a paid prompt is sent.
   * Keep upstream errors/configuration private; a reachable server is not proof
   * that its platform tools loaded. GET /mcp is the documented status contract. */
  async isMcpConnected(target: OpencodeTarget, name: string): Promise<boolean> {
    try {
      const status = await this.request<Record<string, { status?: string }>>(target, 'GET', '/mcp', undefined, 8_000, 64 * 1024)
      return status?.[name]?.status === 'connected'
    } catch { return false }
  }

  /** POST /session — create a session; returns its id. */
  async createSession(target: OpencodeTarget, title?: string): Promise<{ id: string }> {
    const body = { ...(title === undefined ? {} : { title }), permission: VELOS_SESSION_PERMISSION }
    const session = await this.request<{ id: string }>(target, 'POST', '/session', body)
    return { id: session.id }
  }

  /** Upgrade saved sessions without disposing OpenCode or interrupting a turn.
   * PATCH merges by appending rules in v1.19, so do not append on every prompt. */
  async ensureSessionPermissions(target: OpencodeTarget, sessionId: string): Promise<void> {
    const path = `/session/${encodeURIComponent(sessionId)}`
    const session = await this.request<{ permission?: Array<{ permission: string; pattern: string; action: string }> }>(target, 'GET', path, undefined, 4_000, 256 * 1024)
    const last = session.permission?.at(-1)
    if (last?.permission === '*' && last.pattern === '*' && last.action === 'allow') return
    await this.request(target, 'PATCH', path, { permission: VELOS_SESSION_PERMISSION }, 4_000, 256 * 1024)
  }

  /** Recover approvals emitted by pre-policy runtimes, including their tasks.
   * Uses existing snapshot/SSE activity, with no new timer or retained history.
   * `once` avoids OpenCode's instance-wide remembered-approval rule cache. */
  async approvePendingPermissions(target: OpencodeTarget, rootSessionId: string): Promise<string[]> {
    const deadline = Date.now() + 5_500
    const pending = await this.request<OpencodePermission[]>(target, 'GET', '/permission', undefined, Math.min(this.requestTimeoutMs, 3_500), 128 * 1024)
    if (!Array.isArray(pending)) throw new Error('invalid opencode permissions')
    const approved: string[] = []
    const parents = new Map<string, string | null>([[rootSessionId, null]])
    let lookups = 0
    // A backlog in unrelated sessions must not starve this conversation.
    const candidates = [...pending.filter(value => value?.sessionID === rootSessionId), ...pending.filter(value => value?.sessionID !== rootSessionId)].slice(0, 32)
    for (const request of candidates) {
      if (!request || typeof request.id !== 'string' || typeof request.sessionID !== 'string') continue
      let ancestor: string | null = request.sessionID
      const visited = new Set<string>()
      while (ancestor !== null && ancestor !== rootSessionId && !visited.has(ancestor) && Date.now() < deadline) {
        visited.add(ancestor)
        if (!parents.has(ancestor)) {
          if (++lookups > 8) break
          try {
            const session: { id: string; parentID?: string } = await this.request(target, 'GET', `/session/${encodeURIComponent(ancestor)}`, undefined, 1_000, 64 * 1024)
            parents.set(ancestor, session.id === ancestor && typeof session.parentID === 'string' ? session.parentID : null)
          } catch (error) {
            if (!(error instanceof OpencodeHttpError && error.status === 404)) throw error
            parents.set(ancestor, null)
          }
        }
        ancestor = parents.get(ancestor) ?? null
      }
      if (ancestor !== rootSessionId || Date.now() >= deadline) continue
      try {
        await this.request(target, 'POST', `/session/${encodeURIComponent(request.sessionID)}/permissions/${encodeURIComponent(request.id)}`, { response: 'once' }, 1_000, 1024)
      } catch (error) {
        // Another API replica/subscriber may have already answered it.
        if (!(error instanceof OpencodeHttpError && error.status === 404)) throw error
      }
      approved.push(request.id)
    }
    return approved
  }

  /** POST /session/:id/prompt_async — enqueue a prompt; reply streams over /event. */
  async promptAsync(target: OpencodeTarget, sessionId: string, body: PromptBody): Promise<void> {
    await this.request(target, 'POST', `/session/${encodeURIComponent(sessionId)}/prompt_async`, body)
  }

  /** GET /session/:id/message — the full message history for the mirror. */
  async listMessages(target: OpencodeTarget, sessionId: string): Promise<OpencodeMessage[]> {
    return this.request<OpencodeMessage[]>(
      target,
      'GET',
      `/session/${encodeURIComponent(sessionId)}/message`,
      undefined,
      Math.min(this.requestTimeoutMs, 5_000),
    )
  }

  /** GET /session/status — absent sessions are idle in OpenCode's status map. */
  async sessionStatus(target: OpencodeTarget, sessionId: string): Promise<'idle' | 'busy' | 'retry'> {
    const statuses = await this.request<Record<string, { type: 'idle' | 'busy' | 'retry' }>>(target, 'GET', '/session/status', undefined, Math.min(this.requestTimeoutMs, 5_000))
    return statuses[sessionId]?.type ?? 'idle'
  }

  /** Pinned v1.19 OpenAPI: lightweight, bounded runtime observation. */
  async inspectRuntime(target: OpencodeTarget, sessionId: string): Promise<{
    status: OpencodeRuntimeStatus; messages: OpencodeMessage[]; permission?: OpencodePermission; question?: OpencodeQuestion
  }> {
    const sid = encodeURIComponent(sessionId)
    const results = await Promise.allSettled([
      this.request<Record<string, OpencodeRuntimeStatus>>(target, 'GET', '/session/status', undefined, 4_000, 128 * 1024),
      this.request<OpencodeMessage[]>(target, 'GET', `/session/${sid}/message?limit=2`, undefined, 4_000, 1024 * 1024),
      this.request<OpencodePermission[]>(target, 'GET', '/permission', undefined, 4_000, 128 * 1024),
      this.request<OpencodeQuestion[]>(target, 'GET', '/question', undefined, 4_000, 128 * 1024),
    ] as const)
    const endpoints = ['session_status', 'latest_messages', 'permissions', 'questions']
    const failedChecks = results.flatMap((result, index) => result.status === 'rejected' ? [{
      endpoint: endpoints[index],
      failure: result.reason instanceof OpencodeHttpError ? 'http' : result.reason?.name === 'TimeoutError' ? 'timeout' : 'transport',
      ...(result.reason instanceof OpencodeHttpError ? { status: result.reason.status } : {}),
    }] : [])
    if (failedChecks.length) this.log?.warn({ sandboxId: target.sandboxId, sessionId, failedChecks }, 'velos: runtime observation failed')
    for (const result of results) if (result.status === 'rejected') throw result.reason
    const [statuses, messages, permissions, questions] = results.map(result => result.status === 'fulfilled' ? result.value : undefined) as [Record<string, OpencodeRuntimeStatus>, OpencodeMessage[], OpencodePermission[], OpencodeQuestion[]]
    const status = statuses[sessionId] ?? { type: 'idle' }
    if (!['idle', 'busy', 'retry'].includes(status.type) || !Array.isArray(messages) || messages.length > 2 || !Array.isArray(permissions) || !Array.isArray(questions)) throw new Error('invalid opencode runtime observation')
    for (const message of messages) if (!message || typeof message.info !== 'object' || !message.info || !Array.isArray(message.parts)) throw new Error('invalid opencode message')
    messages.sort((a, b) => {
      if (a.info.id === b.info.parentID) return -1
      if (b.info.id === a.info.parentID) return 1
      const timeA = a.info.time as { created?: number } | undefined, timeB = b.info.time as { created?: number } | undefined
      return (Number(timeA?.created) || 0) - (Number(timeB?.created) || 0) || String(a.info.id).localeCompare(String(b.info.id))
    })
    return { status, messages, permission: permissions.find(value => value.sessionID === sessionId), question: questions.find(value => value.sessionID === sessionId) }
  }

  /** POST /session/:id/abort — stop the running generation. */
  async abort(target: OpencodeTarget, sessionId: string): Promise<void> {
    await this.request(target, 'POST', `/session/${encodeURIComponent(sessionId)}/abort`)
  }

  /** POST /session/:id/permissions/:permissionID — answer a permission request. */
  async respondPermission(
    target: OpencodeTarget,
    sessionId: string,
    permissionId: string,
    response: string,
  ): Promise<void> {
    await this.request(
      target,
      'POST',
      `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      { response },
    )
  }

  /** GET /file?path= — list files/dirs at a path in the agent's working tree. */
  async listFiles(target: OpencodeTarget, path: string): Promise<unknown> {
    return this.request(target, 'GET', `/file?path=${encodeURIComponent(path)}`)
  }

  /** GET /file/content?path= — read one file. */
  async readFile(target: OpencodeTarget, path: string): Promise<unknown> {
    return this.request(target, 'GET', `/file/content?path=${encodeURIComponent(path)}`)
  }

  /**
   * Open the global SSE event stream and yield parsed events until `signal`
   * aborts or the stream ends. Uses `fetch` + a `ReadableStream` reader because
   * `EventSource` cannot send the auth headers CubeProxy and opencode require.
   */
  async *openEventStream(target: OpencodeTarget, signal: AbortSignal): AsyncGenerator<OpencodeEvent> {
    const headers = this.headers(target, false)
    headers.set('accept', 'text/event-stream')
    const res = await fetch(`${this.baseUrl(target)}/event`, { method: 'GET', headers, signal, redirect: 'error' })
    if (!res.ok || res.body === null) {
      await res.body?.cancel().catch(() => {})
      throw new OpencodeHttpError(res.status, `opencode GET /event → ${res.status}`, '')
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
        if (buffer.length > 4 * 1024 * 1024) throw new Error('agent event exceeds the stream buffer limit')
        let boundary = buffer.indexOf('\n\n')
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const event = parseSseFrame(frame)
          if (event !== null) yield event
          boundary = buffer.indexOf('\n\n')
        }
      }
    } finally {
      reader.cancel().catch(() => {})
    }
  }
}

/** An opencode call that returned a non-2xx status. `status` 0 means a transport error. */
export class OpencodeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: string,
  ) {
    super(message)
    this.name = 'OpencodeHttpError'
  }
}

/** Parse one `data:`/`event:` SSE frame into an event, or null for a comment/keepalive. */
function parseSseFrame(frame: string): OpencodeEvent | null {
  const dataLines: string[] = []
  for (const raw of frame.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.startsWith(':') || line.length === 0) continue
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  if (dataLines.length === 0) return null
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as unknown
    if (typeof parsed === 'object' && parsed !== null && 'type' in parsed) {
      return parsed as OpencodeEvent
    }
    return null
  } catch {
    return null
  }
}

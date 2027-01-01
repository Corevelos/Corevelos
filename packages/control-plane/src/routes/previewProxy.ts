import { stripLeadingSlashes } from '../text-normalize.js'
/**
 * Private-by-default per-port Preview URL Proxy (HTTP + WebSocket/HMR)
 * mounted at `/api/v1/preview/:sandboxId/:port` and `/api/v1/preview/:sandboxId/:port/*`.
 *
 * Security & UX guarantees:
 * 1. **Private by default (`exposure === 'restricted'`):** requires a valid
 *    short-lived per-port HMAC signed preview token (`cvp_...`) via query
 *    `?cv_token=...`, header (`X-Corevelos-Preview-Token` / `Authorization: Bearer`),
 *    or per-port `HttpOnly` cookie set on first token-bearing request.
 * 2. **Auth BEFORE Wake:** invalid/expired/wrong-port/wrong-sandbox tokens are
 *    rejected with 401/403 BEFORE waking a paused sandbox or stamping activity.
 * 3. **Internal control ports refused:** ports `49983` (envd), `49999` (Jupyter),
 *    and the configured SSH WebSocket bridge port (`SSH_ACCESS_WS_PORT`, default
 *    `8081`) are rejected with 403. The SSH bridge is never reachable through a
 *    browser preview token; restricted SSH WSS requires the sandbox traffic token.
 * 4. **Transparent Wake-on-HTTP & Wake-on-WebSocket:** if the sandbox is paused
 *    with `autoResume: true`, wakes it single-flight, measures wake latency
 *    (`X-Corevelos-Wake-Ms`), injects the server-side `e2b-traffic-access-token`
 *    to upstream (never exposing it to the browser), and proxies HTTP or
 *    WebSocket/HMR frames bidirectionally while touching sandbox activity.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import WebSocket from 'ws'
import { z } from 'zod'
import { SandboxIdParamsSchema } from '@corevelos/contract'

import { AppError, badRequest, forbidden, unauthorized, upstreamUnavailable } from '../errors.js'
import { verifyPreviewToken } from '../services/sandboxScopedTokens.js'

const INTERNAL_CONTROL_PORTS = new Set([49983, 49999])
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024
const WS_HANDSHAKE_TIMEOUT_MS = 15_000
const HTTP_HEADER_TIMEOUT_MS = 30_000

const PreviewParamsSchema = SandboxIdParamsSchema.extend({
  port: z
    .union([z.number().int(), z.string().regex(/^\d+$/, 'port must be a whole number')])
    .transform((v) => Number(v))
    .pipe(z.number().int().min(1).max(65535)),
})

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'authorization',
  'x-corevelos-preview-token',
  'e2b-traffic-access-token',
  'cube-traffic-access-token',
])

const STRIPPED_UPSTREAM_RESPONSE_HEADERS = new Set([
  'content-encoding',
  // Prevent untrusted guest apps from clobbering the scoped cv_preview_* auth cookie
  // or setting same-origin cookies (such as CSRF cookies) on the control-plane origin.
  'set-cookie',
  'clear-site-data',
  'access-control-allow-credentials',
])

/**
 * RFC 6455 / `ws` forbids transmitting close codes 1004, 1005, 1006, 1015, and 1016–2999.
 * Passing them to `socket.close()` throws synchronously and crashes the process.
 */
function sanitizeWsCloseCode(code: number): number {
  if ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999)) {
    return code
  }
  return code === 1005 ? 1000 : 1011
}

/** RFC 6455 close reason payload ceiling is 123 UTF-8 bytes (125 minus 2-byte status code). */
function truncateWsCloseReason(reason: string): string {
  const buf = Buffer.from(reason, 'utf8')
  if (buf.length <= 123) return reason
  let end = 123
  // Step back past any UTF-8 continuation bytes so we never split a multi-byte character.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

function safeWsClose(socket: WebSocket, code: number, reason = ''): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) return
  try {
    socket.close(sanitizeWsCloseCode(code), truncateWsCloseReason(reason))
  } catch {
    try {
      socket.terminate()
    } catch {
      // Ignore already-closed sockets
    }
  }
}

export interface PreviewUpstreamTarget {
  /** Base HTTP URL of the guest port (e.g. `https://3000-sbx_123.sandbox.corevelos.com` or `http://127.0.0.1:45123`). */
  httpBaseUrl: string
  /** Optional server-side traffic token injected toward CubeProxy, never sent to the browser. */
  trafficToken?: string
}

export type PreviewUpstreamResolver = (input: {
  sandboxId: string
  port: number
  domain: string
  trafficToken: string | null
}) => PreviewUpstreamTarget

export function defaultPreviewUpstreamResolver(input: {
  sandboxId: string
  port: number
  domain: string
  trafficToken: string | null
}): PreviewUpstreamTarget {
  const scheme = input.domain.startsWith('127.0.0.1') || input.domain.startsWith('localhost') ? 'http' : 'https'
  return {
    httpBaseUrl: `${scheme}://${input.port}-${input.sandboxId}.${input.domain}`,
    ...(input.trafficToken ? { trafficToken: input.trafficToken } : {}),
  }
}

function previewCookieName(sandboxId: string, port: number): string {
  const safeId = sandboxId.replace(/[^A-Za-z0-9_-]/g, '_')
  return `cv_preview_${safeId}_${port}`
}

function parseCookieHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim()
      try {
        return decodeURIComponent(raw)
      } catch {
        return raw
      }
    }
  }
  return undefined
}

function extractPreviewToken(request: FastifyRequest, sandboxId: string, port: number): { token?: string; fromQuery: boolean } {
  const query = request.query as Record<string, unknown> | undefined
  if (typeof query?.cv_token === 'string' && query.cv_token.length > 0) {
    return { token: query.cv_token, fromQuery: true }
  }
  const headerToken = request.headers['x-corevelos-preview-token']
  if (typeof headerToken === 'string' && headerToken.length > 0) {
    return { token: headerToken.trim(), fromQuery: false }
  }
  const auth = request.headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim()
    if (bearer.length > 0) return { token: bearer, fromQuery: false }
  }
  const cookieName = previewCookieName(sandboxId, port)
  const cookieToken =
    request.cookies?.[cookieName] ??
    parseCookieHeader(typeof request.headers.cookie === 'string' ? request.headers.cookie : undefined, cookieName)
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return { token: cookieToken, fromQuery: false }
  }
  return { fromQuery: false }
}

function stripPreviewQueryParams(rawUrl: string): string {
  const qIndex = rawUrl.indexOf('?')
  const pathPart = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex)
  const searchPart = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1)
  // Strip `/api/v1/preview/<sandboxId>/<port>` regardless of URL-encoding or leading-zero port spellings.
  const match = /^\/api\/v1\/preview\/[^/]+\/[^/]+(\/.*)?$/.exec(pathPart)
  const suffix = match ? (match[1] ?? '/') : '/'
  // Collapse leading slashes so protocol-relative paths (`//evil.com`) can never redirect origin resolution.
  const guestPath = `/${stripLeadingSlashes(suffix)}`
  if (!searchPart) return guestPath
  const params = new URLSearchParams(searchPart)
  params.delete('cv_token')
  const remaining = params.toString()
  return remaining ? `${guestPath}?${remaining}` : guestPath
}

/**
 * Reject guest paths that CubeProxy's path-routing phase could interpret as a
 * sandbox control route (`/sandbox/<sandboxId>/<port>/...`) after nginx's
 * percent-decoding, slash merging, and dot-segment normalization. Otherwise a
 * preview token for an allowed app port could address envd (49983), Jupyter
 * (49999), or another sandbox's port through the forwarded path suffix.
 */
export function assertPreviewGuestPathAllowed(guestPathAndQuery: string): void {
  const queryIndex = guestPathAndQuery.indexOf('?')
  const rawPath = queryIndex === -1 ? guestPathAndQuery : guestPathAndQuery.slice(0, queryIndex)
  let decoded = rawPath
  for (let pass = 0; pass < 4; pass++) {
    let next: string
    try {
      next = decodeURIComponent(decoded)
    } catch {
      // A literal `%` (from `%25`) is legal after one decode; only a malformed
      // first pass cannot be normalized safely.
      if (pass === 0) throw badRequest('Invalid preview path: malformed percent-encoding.')
      break
    }
    if (next === decoded) break
    decoded = next
  }
  const segments: string[] = []
  for (const part of decoded.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      segments.pop()
      continue
    }
    segments.push(part)
  }
  if (segments[0] === 'sandbox') {
    throw forbidden('Preview URLs cannot address sandbox control paths.')
  }
}

function buildSafeUpstreamUrl(guestPathAndQuery: string, httpBaseUrl: string): URL {
  const base = new URL(httpBaseUrl)
  const target = new URL(guestPathAndQuery, base)
  if (target.origin !== base.origin) {
    throw badRequest('Invalid preview path: target origin mismatch.')
  }
  return target
}

interface OriginTarget {
  origin: string
  host: string
  isHttps: boolean
}

function parseOriginTarget(rawUrl?: string): OriginTarget | null {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return {
      origin: parsed.origin,
      host: parsed.host.toLowerCase(),
      isHttps: parsed.protocol === 'https:',
    }
  } catch {
    return null
  }
}

function normalizeRequestHost(request: FastifyRequest): string {
  const raw = (request.host || (typeof request.headers.host === 'string' ? request.headers.host : '')).trim().toLowerCase()
  if (!raw) return ''
  const scheme = request.protocol === 'http' ? 'http' : 'https'
  try {
    return new URL(`${scheme}://${raw}`).host.toLowerCase()
  } catch {
    return raw
  }
}

/**
 * Enforces strict origin isolation when a dedicated `PREVIEW_PUBLIC_URL` host is configured:
 * any request reaching the preview origin outside `/api/v1/preview/*` is rejected with 404
 * so untrusted guest pages can never reach control-plane, auth, or admin APIs on the preview host.
 */
export function registerPreviewHostGuard(
  app: FastifyInstance,
  opts: { previewPublicUrl?: string; publicApiUrl?: string },
): void {
  const previewTarget = parseOriginTarget(opts.previewPublicUrl)
  const apiTarget = parseOriginTarget(opts.publicApiUrl)
  if (!previewTarget || (apiTarget && previewTarget.host === apiTarget.host)) return

  app.addHook('onRequest', async (request, reply) => {
    const incomingHost = normalizeRequestHost(request)
    if (incomingHost !== previewTarget.host) return
    const pathname = request.url.split('?', 1)[0] ?? ''
    if (pathname === '/api/v1/preview' || pathname.startsWith('/api/v1/preview/')) return
    return reply
      .code(404)
      .send(new AppError(404, 'not_found', 'Route not found on preview origin.').toEnvelope())
  })
}

export interface PreviewProxyPluginOptions {
  upstreamResolver?: PreviewUpstreamResolver
  /** SSH WebSocket bridge port to refuse as a preview target when SSH access is enabled. */
  sshWsPort?: number
  /** Signing secret for `cvp_...` tokens. */
  apiKeyPepper?: string
  /** Optional public API URL used to detect HTTPS behind reverse proxies. */
  publicApiUrl?: string
  /** Optional dedicated preview origin URL (`PREVIEW_PUBLIC_URL`). */
  previewPublicUrl?: string
  /** Explicit HTTPS cookie flag (overrides protocol inference when true). */
  authCookieSecure?: boolean
  /**
   * Optional predicate identifying trusted in-process internal dispatch requests
   * (such as MCP `light-my-request` calls identified by unspoofable `WeakMap`
   * object identity) that should bypass external dedicated preview-host redirects
   * while still enforcing preview-token verification and port/sandbox checks.
   */
  isInternalRequest?: (request: FastifyRequest) => boolean
}

const previewProxyRoutes: FastifyPluginAsyncZod<PreviewProxyPluginOptions> = async (fastify, opts) => {
  const resolveUpstream = opts.upstreamResolver ?? defaultPreviewUpstreamResolver
  const apiKeyPepper = opts.apiKeyPepper ?? 'dev-insecure-pepper-change-in-production'
  const publicApiUrl = opts.publicApiUrl ?? ''
  const previewPublicUrl = opts.previewPublicUrl ?? ''
  const authCookieSecure = opts.authCookieSecure ?? false
  const sshWsPort = opts.sshWsPort
  const previewTarget = parseOriginTarget(previewPublicUrl)
  const apiTarget = parseOriginTarget(publicApiUrl)
  const enforceDedicatedPreviewHost = Boolean(
    previewTarget && (!apiTarget || previewTarget.host !== apiTarget.host),
  )

  if (enforceDedicatedPreviewHost && previewTarget) {
    fastify.addHook('onRequest', async (request, reply) => {
      if (opts.isInternalRequest?.(request)) return
      const incomingHost = normalizeRequestHost(request)
      if (!incomingHost || incomingHost === previewTarget.host) return
      const isWebSocket =
        typeof request.headers.upgrade === 'string' &&
        request.headers.upgrade.toLowerCase() === 'websocket'
      if (!isWebSocket && (request.method === 'GET' || request.method === 'HEAD')) {
        return reply
          .header('cache-control', 'no-store')
          .header('vary', 'host')
          .redirect(`${previewTarget.origin}${request.url}`, 307)
      }
      throw new AppError(421, 'bad_request', 'Preview traffic must use the dedicated preview origin.')
    })
  }

  // Encapsulated strictly to `/api/v1/preview/*`: remove Fastify's built-in JSON/text
  // parsers so every content type (including raw JSON webhooks, empty JSON POSTs,
  // HTML forms, multipart uploads, binary) passes through untouched as a raw Buffer.
  fastify.removeContentTypeParser(['application/json', 'text/plain'])
  fastify.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 32 * 1024 * 1024 }, (_request, body, done) => {
    done(null, body)
  })

  async function authorizeAndPrepare(request: FastifyRequest, reply?: FastifyReply) {
    const parsedParams = PreviewParamsSchema.safeParse(request.params)
    if (!parsedParams.success) {
      throw new AppError(400, 'validation_failed', parsedParams.error.issues[0]?.message ?? 'Invalid preview parameters.')
    }
    const { sandboxId, port } = parsedParams.data
    if (INTERNAL_CONTROL_PORTS.has(port) || (sshWsPort !== undefined && port === sshWsPort)) {
      throw forbidden(
        sshWsPort === undefined
          ? 'Internal sandbox agent ports (49983, 49999) are not accessible through preview URLs.'
          : `Internal sandbox agent/SSH ports (49983, 49999, ${sshWsPort}) are not accessible through preview URLs.`,
      )
    }
    const guestPathAndQuery = stripPreviewQueryParams(request.url)

    // Step 1: Read exposure metadata WITHOUT waking the VM.
    const meta = await fastify.sandboxes.getPreviewProxyAccess(sandboxId)
    if (meta.exposure === 'restricted') {
      const { token, fromQuery } = extractPreviewToken(request, sandboxId, port)
      if (!token) {
        throw unauthorized('This preview URL is private. Provide a valid signed preview token (?cv_token=...).')
      }
      const verified = verifyPreviewToken(apiKeyPepper, token, { sandboxId, port })
      if (!verified) {
        throw forbidden('Preview token is invalid, expired, or scoped to a different sandbox or port.')
      }
      // Exchange query token into a scoped HttpOnly cookie so relative assets and HMR WebSockets work seamlessly.
      // Determine HTTPS from explicit cookie flag, PUBLIC_API_URL, or trusted proxy protocol — never NODE_ENV alone —
      // so self-hosted HTTP deployments (`http://localhost:8787` / LAN IPs) work on Safari while HTTPS SaaS iframes
      // still receive `SameSite=None; Secure`.
      if (fromQuery && reply) {
        const ttlSec = Math.max(1, verified.exp - Math.floor(Date.now() / 1000))
        const effectivePublicUrl = previewPublicUrl || publicApiUrl
        const isHttps =
          authCookieSecure ||
          (effectivePublicUrl ? effectivePublicUrl.startsWith('https://') : request.protocol === 'https')
        reply.setCookie(previewCookieName(sandboxId, port), token, {
          httpOnly: true,
          sameSite: isHttps ? 'none' : 'lax',
          secure: isHttps,
          path: `/api/v1/preview/${encodeURIComponent(sandboxId)}/${port}`,
          maxAge: ttlSec,
        })
      }
    }

    // Resolve any local path check after authentication but before waking or
    // contacting CubeProxy. A preview credential for one app port must never
    // reach CubeProxy's /sandbox/<id>/<port> path-routing interpreter.
    assertPreviewGuestPathAllowed(guestPathAndQuery)

    // Step 2: Authorized! Transparently wake paused sandbox (if autoResume=true) & touch activity.
    const prepared = await fastify.sandboxes.prepareForPreviewTraffic(sandboxId)
    const upstream = resolveUpstream({
      sandboxId,
      port,
      domain: prepared.domain,
      trafficToken: prepared.trafficToken,
    })
    return { sandboxId, port, upstream, woken: prepared.woken, wakeLatencyMs: prepared.wakeLatencyMs, guestPathAndQuery }
  }

  async function proxyHttp(request: FastifyRequest, reply: FastifyReply) {
    const { sandboxId, port, upstream, woken, wakeLatencyMs, guestPathAndQuery } = await authorizeAndPrepare(request, reply)
    const targetUrl = buildSafeUpstreamUrl(guestPathAndQuery, upstream.httpBaseUrl)

    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower)) continue
      if (lower === 'cookie') continue // Never leak control-plane/preview cookies to untrusted guest apps
      headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
    if (upstream.trafficToken) {
      headers.set('e2b-traffic-access-token', upstream.trafficToken)
      headers.set('cube-traffic-access-token', upstream.trafficToken)
    }

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    let body: string | Uint8Array | undefined
    if (hasBody && request.body !== undefined && request.body !== null) {
      if (Buffer.isBuffer(request.body) || typeof request.body === 'string') {
        body = request.body
      } else {
        body = JSON.stringify(request.body)
        if (!headers.has('content-type')) headers.set('content-type', 'application/json')
      }
    }

    const abortController = new AbortController()
    const onClientClose = () => {
      if (!reply.raw.writableEnded) abortController.abort()
    }
    reply.raw.once('close', onClientClose)
    // Apply the 30s timeout only while waiting for upstream response headers so
    // long-lived SSE / streaming guest endpoints are not aborted after 30s.
    const headerTimer = setTimeout(() => abortController.abort(), HTTP_HEADER_TIMEOUT_MS)
    headerTimer.unref()

    let upstreamRes: Response
    try {
      upstreamRes = await fetch(targetUrl, {
        method: request.method,
        headers,
        body,
        redirect: 'manual',
        signal: abortController.signal,
      })
    } catch {
      clearTimeout(headerTimer)
      reply.raw.off('close', onClientClose)
      throw upstreamUnavailable(`Preview port ${port} on sandbox ${sandboxId} is not responding.`, 2)
    }
    clearTimeout(headerTimer)

    reply.code(upstreamRes.status)
    // Strip Fastify-level CORS credentials header so a guest-controlled
    // Access-Control-Allow-Origin can never combine with credentials:true.
    reply.removeHeader('access-control-allow-credentials')
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower) || STRIPPED_UPSTREAM_RESPONSE_HEADERS.has(lower)) return
      reply.header(key, value)
    })
    reply.header('x-corevelos-preview-port', String(port))
    if (woken && wakeLatencyMs !== undefined) {
      reply.header('x-corevelos-wake-ms', String(wakeLatencyMs))
    }
    if (request.method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304 || upstreamRes.body === null) {
      reply.raw.off('close', onClientClose)
      await upstreamRes.body?.cancel().catch(() => {})
      return reply.send()
    }
    const stream = Readable.fromWeb(upstreamRes.body as unknown as NodeWebReadableStream)
    stream.once('end', () => reply.raw.off('close', onClientClose))
    stream.once('error', () => reply.raw.off('close', onClientClose))
    return reply.send(stream)
  }

  function proxyWs(socket: WebSocket, request: FastifyRequest) {
    // Attach client socket listeners SYNCHRONOUSLY before any `await` so early
    // frames arriving during auth or transparent VM wake are buffered rather than
    // dropped on the floor, and an early client disconnect aborts upstream connect.
    const MAX_PENDING_FRAMES = 64
    const MAX_PENDING_BYTES = 1024 * 1024
    const pendingFrames: Array<{ data: WebSocket.RawData; isBinary: boolean }> = []
    let pendingBytes = 0
    let clientClosed = false
    let upstreamWs: WebSocket | null = null
    let activeSandboxId: string | null = null
    let lastTouch = Date.now()

    const touch = () => {
      if (activeSandboxId === null) return
      const now = Date.now()
      if (now - lastTouch >= 5_000) {
        lastTouch = now
        fastify.sandboxes.touchActivity(activeSandboxId)
      }
    }

    const frameByteLength = (data: WebSocket.RawData): number => {
      if (Buffer.isBuffer(data)) return data.length
      if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.length, 0)
      return data.byteLength
    }

    const closeUpstream = () => {
      if (!upstreamWs) return
      if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.close()
      else if (upstreamWs.readyState === WebSocket.CONNECTING) upstreamWs.terminate()
    }

    socket.on('message', (data, isBinary) => {
      touch()
      if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary })
        return
      }
      const size = frameByteLength(data)
      if (pendingFrames.length < MAX_PENDING_FRAMES && pendingBytes + size <= MAX_PENDING_BYTES) {
        pendingFrames.push({ data, isBinary })
        pendingBytes += size
      }
    })

    socket.on('close', () => {
      clientClosed = true
      pendingFrames.length = 0
      closeUpstream()
    })

    socket.on('error', () => {
      clientClosed = true
      pendingFrames.length = 0
      upstreamWs?.terminate()
    })

    void (async () => {
      try {
        if (enforceDedicatedPreviewHost && previewTarget) {
          const incomingHost = normalizeRequestHost(request)
          if (incomingHost && incomingHost !== previewTarget.host) {
            safeWsClose(socket, 4421, 'Preview traffic must use the dedicated preview origin.')
            return
          }
        }
        const { sandboxId, port, upstream, guestPathAndQuery } = await authorizeAndPrepare(request)
        if (clientClosed || socket.readyState !== WebSocket.OPEN) return
        activeSandboxId = sandboxId

        const httpUrl = buildSafeUpstreamUrl(guestPathAndQuery, upstream.httpBaseUrl)
        httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:'

        const wsHeaders: Record<string, string> = {}
        if (upstream.trafficToken) {
          wsHeaders['e2b-traffic-access-token'] = upstream.trafficToken
          wsHeaders['cube-traffic-access-token'] = upstream.trafficToken
        }
        const protocolsHeader = request.headers['sec-websocket-protocol']
        const protocols = typeof protocolsHeader === 'string'
          ? protocolsHeader.split(',').map((p) => p.trim()).filter(Boolean)
          : undefined

        const nextUpstream = new WebSocket(httpUrl.toString(), protocols, {
          headers: wsHeaders,
          handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS,
        })
        upstreamWs = nextUpstream

        nextUpstream.on('open', () => {
          if (clientClosed || socket.readyState !== WebSocket.OPEN) {
            closeUpstream()
            return
          }
          for (const frame of pendingFrames) {
            if (nextUpstream.readyState === WebSocket.OPEN) {
              nextUpstream.send(frame.data, { binary: frame.isBinary })
            }
          }
          pendingFrames.length = 0
          pendingBytes = 0
        })
        nextUpstream.on('message', (data, isBinary) => {
          touch()
          if (socket.readyState !== WebSocket.OPEN) return
          if (socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
            safeWsClose(socket, 1008, 'output backlog exceeded')
            closeUpstream()
            return
          }
          socket.send(data, { binary: isBinary })
        })
        nextUpstream.on('close', (code, reason) => {
          if (socket.readyState === WebSocket.OPEN) {
            safeWsClose(socket, code, reason.toString('utf8'))
          }
        })
        nextUpstream.on('error', () => {
          if (socket.readyState === WebSocket.OPEN) safeWsClose(socket, 1011, 'upstream_ws_error')
        })
      } catch (error) {
        pendingFrames.length = 0
        const status = error instanceof AppError ? error.statusCode : 500
        const closeCode = status === 400 ? 4400 : status === 401 || status === 403 ? 4403 : status === 404 ? 4404 : 1011
        if (socket.readyState === WebSocket.OPEN) {
          safeWsClose(socket, closeCode, error instanceof AppError ? error.message : 'preview_error')
        }
      }
    })()
  }

  for (const path of ['/:sandboxId/:port', '/:sandboxId/:port/*']) {
    fastify.route({
      method: 'GET',
      url: path,
      exposeHeadRoute: false,
      config: { rateLimit: false },
      handler: proxyHttp,
      wsHandler: proxyWs,
    })
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
      fastify.route({
        method,
        url: path,
        config: { rateLimit: false },
        handler: proxyHttp,
      })
    }
  }
}

export default previewProxyRoutes

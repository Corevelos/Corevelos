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
 * 3. **Internal control ports refused:** ports `49983` (envd) & `49999` (Jupyter)
 *    are unconditionally rejected with 403.
 * 4. **Transparent Wake-on-HTTP & Wake-on-WebSocket:** if the sandbox is paused
 *    with `autoResume: true`, wakes it single-flight, measures wake latency
 *    (`X-Corevelos-Wake-Ms`), injects the server-side `e2b-traffic-access-token`
 *    to upstream (never exposing it to the browser), and proxies HTTP or
 *    WebSocket/HMR frames bidirectionally while touching sandbox activity.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import WebSocket from 'ws'
import { z } from 'zod'
import { SandboxIdParamsSchema } from '@corevelos/contract'

import { AppError, badRequest, forbidden, unauthorized, upstreamUnavailable } from '../errors.js'
import { verifyPreviewToken } from '../services/sandboxScopedTokens.js'

const INTERNAL_CONTROL_PORTS = new Set([49983, 49999])

const PreviewParamsSchema = SandboxIdParamsSchema.extend({
  port: z.coerce.number().int().min(1).max(65535),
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

function stripPreviewQueryParams(rawUrl: string, prefixPath: string): string {
  const qIndex = rawUrl.indexOf('?')
  const pathPart = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex)
  const searchPart = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1)
  const suffix = pathPart.startsWith(prefixPath) ? pathPart.slice(prefixPath.length) : '/'
  // Collapse leading slashes so protocol-relative paths (`//evil.com`) can never redirect origin resolution.
  const guestPath = `/${suffix.replace(/^\/+/, '')}`
  if (!searchPart) return guestPath
  const params = new URLSearchParams(searchPart)
  params.delete('cv_token')
  const remaining = params.toString()
  return remaining ? `${guestPath}?${remaining}` : guestPath
}

function buildSafeUpstreamUrl(guestPathAndQuery: string, httpBaseUrl: string): URL {
  const base = new URL(httpBaseUrl)
  const target = new URL(guestPathAndQuery, base)
  if (target.origin !== base.origin) {
    throw badRequest('Invalid preview path: target origin mismatch.')
  }
  return target
}

export interface PreviewProxyPluginOptions {
  upstreamResolver?: PreviewUpstreamResolver
  /** Signing secret for `cvp_...` tokens. */
  apiKeyPepper?: string
  /** Optional public API URL used to detect HTTPS behind reverse proxies. */
  publicApiUrl?: string
  /** Explicit HTTPS cookie flag (overrides protocol inference when true). */
  authCookieSecure?: boolean
}

const previewProxyRoutes: FastifyPluginAsyncZod<PreviewProxyPluginOptions> = async (fastify, opts) => {
  const resolveUpstream = opts.upstreamResolver ?? defaultPreviewUpstreamResolver
  const apiKeyPepper = opts.apiKeyPepper ?? 'dev-insecure-pepper-change-in-production'
  const publicApiUrl = opts.publicApiUrl ?? ''
  const authCookieSecure = opts.authCookieSecure ?? false

  // Encapsulated strictly to `/api/v1/preview/*`: accept arbitrary content types
  // (HTML forms, multipart uploads, text/plain, binary) as raw Buffers for passthrough.
  fastify.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 32 * 1024 * 1024 }, (_request, body, done) => {
    done(null, body)
  })

  async function authorizeAndPrepare(request: FastifyRequest, reply?: FastifyReply) {
    const { sandboxId, port } = PreviewParamsSchema.parse(request.params)
    if (INTERNAL_CONTROL_PORTS.has(port)) {
      throw forbidden('Internal sandbox agent ports (49983, 49999) are not accessible through preview URLs.')
    }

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
        const isHttps =
          authCookieSecure ||
          (publicApiUrl ? publicApiUrl.startsWith('https://') : request.protocol === 'https')
        reply.setCookie(previewCookieName(sandboxId, port), token, {
          httpOnly: true,
          sameSite: isHttps ? 'none' : 'lax',
          secure: isHttps,
          path: `/api/v1/preview/${encodeURIComponent(sandboxId)}/${port}`,
          maxAge: ttlSec,
        })
      }
    }

    // Step 2: Authorized! Transparently wake paused sandbox (if autoResume=true) & touch activity.
    const prepared = await fastify.sandboxes.prepareForPreviewTraffic(sandboxId)
    const upstream = resolveUpstream({
      sandboxId,
      port,
      domain: prepared.domain,
      trafficToken: prepared.trafficToken,
    })
    return { sandboxId, port, upstream, woken: prepared.woken, wakeLatencyMs: prepared.wakeLatencyMs }
  }

  async function proxyHttp(request: FastifyRequest, reply: FastifyReply) {
    const { sandboxId, port, upstream, woken, wakeLatencyMs } = await authorizeAndPrepare(request, reply)
    const prefix = `/api/v1/preview/${encodeURIComponent(sandboxId)}/${port}`
    const rawPrefix = `/api/v1/preview/${sandboxId}/${port}`
    const guestPathAndQuery = stripPreviewQueryParams(
      request.url,
      request.url.startsWith(prefix) ? prefix : rawPrefix,
    )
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

    let upstreamRes: Response
    try {
      upstreamRes = await fetch(targetUrl, {
        method: request.method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw upstreamUnavailable(`Preview port ${port} on sandbox ${sandboxId} is not responding.`, 2)
    }

    reply.code(upstreamRes.status)
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-encoding') return
      reply.header(key, value)
    })
    reply.header('x-corevelos-preview-port', String(port))
    if (woken && wakeLatencyMs !== undefined) {
      reply.header('x-corevelos-wake-ms', String(wakeLatencyMs))
    }
    if (request.method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304 || upstreamRes.body === null) {
      await upstreamRes.body?.cancel().catch(() => {})
      return reply.send()
    }
    return reply.send(Readable.fromWeb(upstreamRes.body as unknown as NodeWebReadableStream))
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
        const { sandboxId, port, upstream } = await authorizeAndPrepare(request)
        if (clientClosed || socket.readyState !== WebSocket.OPEN) return
        activeSandboxId = sandboxId

        const prefix = `/api/v1/preview/${encodeURIComponent(sandboxId)}/${port}`
        const rawPrefix = `/api/v1/preview/${sandboxId}/${port}`
        const guestPathAndQuery = stripPreviewQueryParams(
          request.url,
          request.url.startsWith(prefix) ? prefix : rawPrefix,
        )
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

        const nextUpstream = new WebSocket(httpUrl.toString(), protocols, { headers: wsHeaders })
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
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(data, { binary: isBinary })
          }
        })
        nextUpstream.on('close', (code, reason) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.close(code >= 1000 && code <= 4999 ? code : 1000, reason.toString('utf8').slice(0, 120))
          }
        })
        nextUpstream.on('error', () => {
          if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'upstream_ws_error')
        })
      } catch (error) {
        pendingFrames.length = 0
        const status = error instanceof AppError ? error.statusCode : 500
        const closeCode = status === 401 || status === 403 ? 4403 : status === 404 ? 4404 : 1011
        if (socket.readyState === WebSocket.OPEN) {
          socket.close(closeCode, error instanceof Error ? error.message.slice(0, 120) : 'preview_error')
        }
      }
    })()
  }

  for (const path of ['/:sandboxId/:port', '/:sandboxId/:port/*']) {
    fastify.route({
      method: 'GET',
      url: path,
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

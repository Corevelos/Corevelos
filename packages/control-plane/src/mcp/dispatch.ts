import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import inject from 'light-my-request'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import { AppError } from '../errors.js'

/** Per-app object identity, never a header, cookie or caller-supplied identifier. */
export function createMcpDispatch() {
  const principals = new WeakMap<
    IncomingMessage,
    { authenticate: () => Promise<AuthenticatedUser>; subject: string }
  >()
  return {
    isInternalRequest(request: FastifyRequest): boolean {
      return principals.has(request.raw)
    },
    internalUser(request: FastifyRequest) {
      return principals.get(request.raw)?.authenticate()
    },
    rateLimitKey(request: FastifyRequest) {
      const entry = principals.get(request.raw)
      return entry ? 'mcp-internal:' + entry.subject : undefined
    },
    fetch(
      app: FastifyInstance,
      authenticate: () => Promise<AuthenticatedUser>,
      user: AuthenticatedUser,
    ): typeof globalThis.fetch {
      return async (input, init) => {
        const req = new Request(input, init)
        const url = new URL(req.url)
        if (url.origin !== 'http://corevelos.internal' || !url.pathname.startsWith('/api/v1/'))
          throw new Error('MCP internal transport destination rejected.')
        req.signal.throwIfAborted()
        const sandboxRoute = /^\/api\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(url.pathname)
        const isReadOnlySandboxMeta =
          sandboxRoute !== null &&
          (req.method === 'GET' || req.method === 'HEAD') &&
          (!sandboxRoute[2] || sandboxRoute[2] === '/')
        if (user.velosConversationId && sandboxRoute && !isReadOnlySandboxMeta) {
          try { await app.velos.assertWorkloadRuntimeControl(await authenticate(), decodeURIComponent(sandboxRoute[1]!)) }
          catch (error) {
            // Preserve the normal API error category for SDK/MCP sanitization.
            if (!(error instanceof AppError)) throw error
            return Response.json({ error: { code: error.code, message: error.message } }, { status: error.statusCode })
          }
        }
        const headers = Object.fromEntries(req.headers)
        delete headers.authorization
        delete headers.cookie
        const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.from(await req.arrayBuffer())
        let raw: IncomingMessage | undefined
        const response = await inject(
          (request, reply) => {
            raw = request
            principals.set(request, {
              authenticate,
              subject: user.sub + ':' + (user.organizationId ?? 'personal'),
            })
            app.routing(request, reply)
          },
          {
            url: url.pathname + url.search,
            method: req.method as 'GET' | 'POST' | 'PATCH' | 'DELETE',
            headers,
            payload: body,
            payloadAsStream: true,
            signal: req.signal,
          },
        )
        const stream = response.stream()
        // Existing guest-output routes release watchers on IncomingMessage close.
        const close = () => {
          req.signal.removeEventListener('abort', abort)
          if (raw) {
            principals.delete(raw)
            raw.emit('close')
            raw = undefined
          }
        }
        const abort = () => {
          close()
          stream.destroy(new DOMException('MCP request cancelled.', 'AbortError'))
        }
        stream.once('close', close)
        stream.once('end', close)
        if ([204, 205, 304].includes(response.statusCode) || req.method === 'HEAD') {
          stream.resume()
          return new Response(null, {
            status: response.statusCode,
            headers: response.headers as Record<string, string>,
          })
        }
        const result = new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
          status: response.statusCode,
          headers: response.headers as Record<string, string>,
        })
        // Injection aborts before headers; body readers also need cancellation
        // after headers, when an SSE response may otherwise remain open forever.
        req.signal.addEventListener('abort', abort, { once: true })
        if (req.signal.aborted) abort()
        return result
      }
    },
  }
}

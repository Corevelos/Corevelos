/**
 * `GET /api/v1/sandboxes/{id}/logs/stream` and
 * `GET /api/v1/sandboxes/{id}/processes/{pid}/output/stream` — the SSE pair.
 *
 * Registered as its own plugin under the sandbox prefix, like the PTY gateway,
 * because a hijacked streaming reply shares almost nothing with the REST
 * handlers next door. Three things are worth knowing before reading it:
 *
 * 1. **Auth happens before the hijack.** Ownership is checked while errors can
 *    still be status codes, so a foreign or missing sandbox is a normal 404,
 *    not a stream that opens and immediately dies. The credential rides the
 *    `Authorization` header the way it does everywhere — which is why clients
 *    use `fetch`, not a native `EventSource` that cannot send one.
 * 2. **Frames are `event:` + `data:` pairs.** `event` carries the union
 *    discriminant, `data` the validated JSON payload. A `: keepalive` comment
 *    every 25 s defeats proxy idle timeouts without reaching the parser.
 * 3. **A client that cannot keep up is disconnected, not buffered.** The
 *    hijacked socket will cheerfully buffer an unbounded backlog, and a log
 *    viewer is not worth an out-of-memory. One megabyte of unwritten frames
 *    means nobody is reading; the stream ends and the client reconnects with
 *    a fresh snapshot.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import {
  DEFAULT_LOG_LIMIT,
  ErrorResponseSchema,
  LogsQuerySchema,
  ProcessIdParamsSchema,
  SandboxIdParamsSchema,
  CodeStreamEventSchema,
  WatchFilesQuerySchema,
  type ContractLimits,
} from '@corevelos/contract'
import { createControlPlaneSchemas } from '../schemas.js'
import { AppError } from '../errors.js'

import { requireUser } from '../ports/auth.js'

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  404: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

/** How much may sit unwritten in the hijacked socket before the client is dropped. */
const MAX_BACKLOG_BYTES = 1024 * 1024

/** Proxy keepalive. Most corporate middleboxes give up on an idle connection around 30–60 s. */
const KEEPALIVE_MS = 25_000

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  // Nginx and friends buffer SSE by default, which turns a stream into a
  // very slow poll. This asks whatever proxy is in front to stop.
  'x-accel-buffering': 'no',
} as const

/** One SSE frame: the event name is the payload's discriminant, so parsing is unambiguous. */
function frame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/**
 * The hijack, once and shared. Returns the writer the watcher delivers through,
 * or `null` when the socket is already unusable (client gone mid-handshake, or
 * the backlog bound hit).
 */
function trackDisconnect(request: FastifyRequest, reply: FastifyReply) {
  let gone = request.raw.destroyed || reply.raw.destroyed
  const listeners = new Set<() => void>()
  const markGone = () => {
    if (gone) return
    gone = true
    for (const fn of [...listeners]) {
      try {
        fn()
      } catch {
        // Ignore cleanup callback errors
      }
    }
    listeners.clear()
  }
  reply.raw.once('close', markGone)
  request.raw.once('close', markGone)
  request.raw.once('aborted', markGone)
  return {
    get isDisconnected() {
      return gone || request.raw.destroyed || reply.raw.destroyed
    },
    onDisconnect(fn: () => void) {
      if (this.isDisconnected) {
        fn()
        return
      }
      listeners.add(fn)
    },
    dispose() {
      reply.raw.off('close', markGone)
      request.raw.off('close', markGone)
      request.raw.off('aborted', markGone)
      listeners.clear()
    },
  }
}

function openSse(
  request: FastifyRequest,
  reply: FastifyReply,
  onClose?: () => void,
): {
  readonly closed: boolean
  write(event: string, payload: unknown): void
  comment(text: string): void
  end(): void
} {
  const raw = reply.raw
  reply.hijack()
  raw.writeHead(200, SSE_HEADERS)

  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    onClose?.()
  }
  raw.once('close', finish)
  request.raw.once('close', finish)

  return {
    get closed() {
      return closed
    },
    write(event, payload) {
      if (closed) return
      raw.write(frame(event, payload))
      if (raw.writableLength > MAX_BACKLOG_BYTES) {
        // The PTY gateway's rule, applied here: a client this far behind is
        // not reading, and holding more trades the process's memory for a
        // stream nobody is watching.
        finish()
        raw.end()
      }
    },
    comment(text) {
      if (!closed) raw.write(`: ${text}\n\n`)
    },
    end() {
      if (!closed) {
        finish()
        raw.end()
      }
    },
  }
}

export interface StreamRoutesOptions {
  /** Deployment execution ceilings served by `/api/v1/limits` (defaults to `DEFAULT_LIMITS`). */
  limits?: ContractLimits
}

const streamRoutes: FastifyPluginAsyncZod<StreamRoutesOptions> = async (fastify, opts) => {
  const { RunCodeBodySchema } = createControlPlaneSchemas(opts.limits)
  // Same wiring as the PTY gateway: the plugin owns its auth hook, because
  // nothing outside it knows these routes exist. Errors thrown here are still
  // ordinary status codes — the hijack has not happened yet.
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.post('/:sandboxId/code/stream', {
    schema: {
      tags: ['sandboxes'], security: [{ bearerAuth: [] }],
      summary: 'Execute code with live output and rich results (SSE)',
      description: 'One execution, never replayed. stdout/stderr/result/execution_error events precede complete. A failure event or EOF without complete is not success. Closing the response cancels the upstream execution request. Output is limited to 8 MiB; save larger artifacts as files. A busy stateful kernel returns 409.',
      params: SandboxIdParamsSchema, body: RunCodeBodySchema,
      response: { ...ERRORS, 408: ErrorResponseSchema, 409: ErrorResponseSchema, 413: ErrorResponseSchema },
    },
  }, async (request, reply) => {
    const abort = new AbortController()
    const close = () => abort.abort()
    reply.raw.on('close', close)
    request.raw.on('aborted', close)
    let opened = false
    let keepalive: ReturnType<typeof setInterval> | undefined
    const write = async (payload: unknown): Promise<void> => {
      abort.signal.throwIfAborted()
      const event = CodeStreamEventSchema.parse(payload)
      if (reply.raw.write(frame(event.type, event))) return
      // Await drain rather than accumulating more upstream output. A single
      // rich result may legitimately exceed the ordinary log backlog limit.
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          reply.raw.off('drain', drained)
          abort.signal.removeEventListener('abort', cancelled)
        }
        const drained = () => { cleanup(); resolve() }
        const cancelled = () => { cleanup(); reject(new AppError(408, 'request_timeout', 'Code stream disconnected')) }
        const timer = setTimeout(() => { cleanup(); abort.abort(); reject(new AppError(408, 'request_timeout', 'Code stream consumer is too slow')) }, 10_000)
        reply.raw.once('drain', drained)
        abort.signal.addEventListener('abort', cancelled, { once: true })
        if (abort.signal.aborted) cancelled()
      })
    }
    try {
      const execution = await fastify.sandboxes.runCode(requireUser(request), request.params.sandboxId, request.body, {
        signal: abort.signal,
        onReady: () => {
          reply.hijack()
          reply.raw.writeHead(200, SSE_HEADERS)
          reply.raw.flushHeaders()
          opened = true
          keepalive = setInterval(() => {
            if (!abort.signal.aborted && reply.raw.writableLength === 0) reply.raw.write(': keepalive\n\n')
          }, KEEPALIVE_MS)
          keepalive.unref()
        },
        onEvent: write,
      })
      await write({ type: 'complete', execution })
    } catch (error) {
      if (!opened) throw error
      if (!abort.signal.aborted) {
        const failure = error instanceof AppError ? { status: error.statusCode, code: error.code, message: error.message }
          : { status: 502, code: 'upstream_error', message: 'Code execution stream failed; do not replay code automatically' }
        await write({ type: 'failure', error: failure }).catch(() => {})
      }
    } finally {
      if (keepalive) clearInterval(keepalive)
      abort.abort()
      reply.raw.off('close', close)
      request.raw.off('aborted', close)
      if (opened && !reply.raw.destroyed) reply.raw.end()
    }
  })

  fastify.get(
    '/:sandboxId/logs/stream',
    {
      schema: {
        tags: ['sandboxes'],
        summary: 'Stream the sandbox’s system log (SSE)',
        description: [
          'Server-sent events carrying the MicroVM’s lifecycle record as it grows. Not guest output — same rule as `GET …/logs`.',
          '',
          'The first frame is `event: snapshot` with the same window `GET …/logs?limit=` would return; then one `event: log` frame per new line; `event: gone` is last and means the sandbox (and its log) no longer exists.',
          '',
          'There is no push upstream: the control plane re-reads CubeAPI on a short interval and diffs, so a line arrives within roughly that interval of being written. The credential is the usual `Authorization` header — use `fetch`, because a native `EventSource` cannot send one.',
          '',
          'Keepalives are SSE comments (`: keepalive`) and never reach a parser. A client more than 1 MB behind is disconnected rather than buffered.',
        ].join('\n'),
        params: SandboxIdParamsSchema,
        querystring: LogsQuerySchema,
        response: ERRORS,
      },
    },
    async (request, reply) => {
      const disconnect = trackDisconnect(request, reply)
      try {
        // While errors can still be status codes.
        await fastify.sandboxes.assertOwnership(requireUser(request), request.params.sandboxId)
      } catch (error) {
        disconnect.dispose()
        throw error
      }
      if (disconnect.isDisconnected) {
        disconnect.dispose()
        return
      }

      let feed: { close(): void } | undefined
      let keepalive: ReturnType<typeof setInterval> | undefined
      let cleanedUp = false
      const cleanup = () => {
        if (cleanedUp) return
        cleanedUp = true
        if (keepalive !== undefined) clearInterval(keepalive)
        feed?.close()
        disconnect.dispose()
      }

      const sse = openSse(request, reply, cleanup)
      const { sandboxId } = request.params
      const limit = request.query.limit ?? DEFAULT_LOG_LIMIT

      // The terminal event ends the reply; everything else leaves it open.
      feed = fastify.logStream.watchLogs(sandboxId, limit, (event) => {
        sse.write(event.type, event)
        if (event.type === 'gone') sse.end()
      })
      if (sse.closed) {
        cleanup()
        return
      }

      keepalive = setInterval(() => sse.comment('keepalive'), KEEPALIVE_MS)
      keepalive.unref()
      disconnect.onDisconnect(() => sse.end())
    },
  )

  fastify.get(
    '/:sandboxId/processes/:pid/output/stream',
    {
      schema: {
        tags: ['sandboxes'],
        summary: 'Stream a background command’s retained output (SSE)',
        description: [
          'Server-sent events carrying a background command’s output tail as it grows — the stream behind `GET …/processes/{pid}/output`.',
          '',
          'Frames: `event: snapshot` (the full tail, first), `event: append` (one chunk on one stream), `event: dropped` (chars clipped from the front when the bounded tail overflowed — render a gap, do not fail), and `event: exit` last, with `exitCode`/`error`. Concatenating every `append` after a `snapshot` reproduces the tail exactly, modulo `dropped` gaps.',
          '',
          'Only processes this control plane started have retained output; a pid it never tracked ends the stream immediately with `exit` and an explanatory `error`. Same credential and keepalive rules as the log stream.',
        ].join('\n'),
        params: ProcessIdParamsSchema,
        response: ERRORS,
      },
    },
    async (request, reply) => {
      const disconnect = trackDisconnect(request, reply)
      try {
        await fastify.sandboxes.assertOwnership(requireUser(request), request.params.sandboxId)
      } catch (error) {
        disconnect.dispose()
        throw error
      }
      if (disconnect.isDisconnected) {
        disconnect.dispose()
        return
      }

      let feed: { close(): void } | undefined
      let keepalive: ReturnType<typeof setInterval> | undefined
      let cleanedUp = false
      const cleanup = () => {
        if (cleanedUp) return
        cleanedUp = true
        if (keepalive !== undefined) clearInterval(keepalive)
        feed?.close()
        disconnect.dispose()
      }

      const sse = openSse(request, reply, cleanup)
      const { sandboxId, pid } = request.params

      feed = fastify.logStream.watchOutput(sandboxId, pid, (event) => {
        sse.write(event.type, event)
        if (event.type === 'exit') sse.end()
      })
      if (sse.closed) {
        cleanup()
        return
      }

      keepalive = setInterval(() => sse.comment('keepalive'), KEEPALIVE_MS)
      keepalive.unref()
      disconnect.onDisconnect(() => sse.end())
    },
  )

  fastify.get(
    '/:sandboxId/files/watch',
    {
      schema: {
        tags: ['sandboxes'],
        security: [{ bearerAuth: [] }],
        summary: 'Watch a sandbox directory for file changes (SSE)',
        description:
          'Server-sent events reporting `create`, `write`, and `remove` changes under `path`. Accepts `Authorization: Bearer` or `?token=cvs_...` scoped browser tokens with the `files` scope.',
        params: SandboxIdParamsSchema,
        querystring: WatchFilesQuerySchema,
        response: { ...ERRORS, 403: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const disconnect = trackDisconnect(request, reply)
      const user = requireUser(request)
      const { sandboxId } = request.params
      const { path: watchPath, recursive } = request.query
      const pollIntervalMs = Math.min(5000, Math.max(100, Math.trunc(request.query.pollIntervalMs)))
      // Match ListFilesQuerySchema's DoS depth cap (5) rather than walking depth 10 over "/".
      const depth = recursive ? 5 : 1

      // Check ownership and take the baseline snapshot BEFORE hijacking so 404/403
      // return standard JSON error responses rather than a broken stream.
      let initial: Awaited<ReturnType<typeof fastify.sandboxes.listFiles>>
      try {
        initial = await fastify.sandboxes.listFilesPassive(user, sandboxId, { path: watchPath, depth })
      } catch (error) {
        disconnect.dispose()
        throw error
      }
      if (disconnect.isDisconnected) {
        disconnect.dispose()
        return
      }
      const snapshot = new Map<string, { sig: string; type: 'file' | 'dir' | 'other' }>()
      const entryKind = (t: string | undefined): 'file' | 'dir' | 'other' =>
        t === 'file' ? 'file' : t === 'dir' ? 'dir' : 'other'
      for (const entry of initial.entries) {
        snapshot.set(entry.path, {
          sig: `${entry.type ?? ''}:${entry.size ?? ''}:${entry.modifiedTime ?? ''}`,
          type: entryKind(entry.type),
        })
      }

      let closed = false
      let polling = false
      let pollTimer: ReturnType<typeof setInterval> | undefined
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined
      const cleanup = () => {
        if (closed) return
        closed = true
        if (pollTimer !== undefined) clearInterval(pollTimer)
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
        disconnect.dispose()
      }

      const sse = openSse(request, reply, cleanup)
      sse.write('ready', { type: 'ready', path: watchPath, timestamp: new Date().toISOString() })
      if (sse.closed) {
        cleanup()
        return
      }

      const poll = async () => {
        if (closed || sse.closed || polling) return
        polling = true
        try {
          const listing = await fastify.sandboxes.listFilesPassive(user, sandboxId, { path: watchPath, depth })
          if (closed || sse.closed) return
          const timestamp = new Date().toISOString()
          const next = new Map<string, { sig: string; type: 'file' | 'dir' | 'other' }>()
          for (const entry of listing.entries) {
            const kind = entryKind(entry.type)
            const sig = `${entry.type ?? ''}:${entry.size ?? ''}:${entry.modifiedTime ?? ''}`
            next.set(entry.path, { sig, type: kind })
            const prev = snapshot.get(entry.path)
            if (prev === undefined) {
              sse.write('change', {
                type: 'change',
                event: 'create',
                path: entry.path,
                entryType: kind,
                ...(entry.size === undefined ? {} : { size: entry.size }),
                timestamp,
              })
            } else if (prev.sig !== sig) {
              sse.write('change', {
                type: 'change',
                event: 'write',
                path: entry.path,
                entryType: kind,
                ...(entry.size === undefined ? {} : { size: entry.size }),
                timestamp,
              })
            }
          }
          for (const [oldPath, prev] of snapshot) {
            if (!next.has(oldPath)) {
              sse.write('change', {
                type: 'change',
                event: 'remove',
                path: oldPath,
                entryType: prev.type,
                timestamp,
              })
            }
          }
          snapshot.clear()
          for (const [k, v] of next) snapshot.set(k, v)
        } catch (error) {
          if (error instanceof AppError && (error.statusCode === 404 || error.statusCode === 403 || error.statusCode === 409)) {
            sse.write('error', { type: 'error', message: error.message, timestamp: new Date().toISOString() })
            sse.end()
          }
        } finally {
          polling = false
        }
      }

      pollTimer = setInterval(() => {
        void poll()
      }, pollIntervalMs)
      pollTimer.unref()
      heartbeatTimer = setInterval(() => {
        if (!closed && !sse.closed) sse.write('heartbeat', { type: 'heartbeat', timestamp: new Date().toISOString() })
      }, KEEPALIVE_MS)
      heartbeatTimer.unref()

      disconnect.onDisconnect(() => sse.end())
    },
  )
}

export default streamRoutes

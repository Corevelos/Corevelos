/**
 * `GET /api/v1/sandboxes/{id}/pty` — the interactive terminal gateway.
 *
 * Registered as its own plugin under the sandbox prefix because almost nothing it
 * does looks like the REST routes next door. Three things are worth knowing before
 * reading it:
 *
 * 1. **Listeners are attached synchronously.** `@fastify/websocket` delivers frames
 *    as soon as the upgrade completes, and anything that arrives while an `await`
 *    is pending is dropped on the floor. Opening the tty is asynchronous, so the
 *    message handler is installed first and the bytes it collects are buffered
 *    until there is somewhere to put them. Without this the first keystrokes — and
 *    the initial resize a terminal emulator sends immediately — vanish.
 * 2. **Writes to the guest are serialised.** `sendInput` is an RPC; two in flight
 *    can be applied out of order, which for a terminal means `ls` arriving as
 *    `sl`. One write is in flight at a time and everything that piles up behind it
 *    is coalesced into the next one, which also collapses a paste into few RPCs.
 * 3. **Output is bounded by the client's ability to read it.** `yes` in a tty
 *    produces output faster than any socket drains, and `ws` buffers what it
 *    cannot send. An unbounded buffer here is an out-of-memory the guest can
 *    trigger at will, so a client that falls far enough behind is disconnected.
 *
 * Errors after the upgrade cannot be a status code, so they are close codes —
 * `PTY_CLOSE` — plus a JSON `error` frame while the socket is still open. Fastify's
 * error handler does not apply once a socket is hijacked, and it does not see
 * throws inside a `message` listener at all, so every listener body catches for
 * itself.
 */
import type { FastifyRequest } from 'fastify'
import type { WebSocket } from '@fastify/websocket'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import {
  ErrorResponseSchema,
  PTY_CLOSE,
  PTY_DEFAULT_COLS,
  PTY_DEFAULT_ROWS,
  PTY_SUBPROTOCOL,
  PtyClientMessageSchema,
  SandboxIdParamsSchema,
  type ContractLimits,
  type PtyServerMessage,
} from '@corevelos/contract'

import { AppError } from '../errors.js'
import { requireUser } from '../ports/auth.js'
import { createControlPlaneSchemas } from '../schemas.js'
import type { DriverPtySession } from '../services/sandboxDriver.js'

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  404: ErrorResponseSchema,
  426: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

/**
 * How far the outbound socket buffer may grow before the client is disconnected.
 *
 * Generous on purpose: a full-screen redraw or a burst of build output is normal
 * and must not drop a session. Eight megabytes of backlog is not a burst — it is a
 * client that has stopped reading, and holding more would trade the gateway's
 * memory for a terminal nobody is watching.
 */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024

/** Cap on input buffered while the tty starts, or behind an in-flight write. */
const MAX_QUEUED_INPUT_BYTES = 1024 * 1024

/** Liveness probe interval. A half-open TCP connection is otherwise invisible. */
const HEARTBEAT_MS = 30_000

/** RFC 6455 caps a close reason at 125 bytes; `ws` throws above 123. */
const MAX_CLOSE_REASON_BYTES = 123

function truncateReason(reason: string): string {
  const bytes = Buffer.from(reason, 'utf8')
  if (bytes.length <= MAX_CLOSE_REASON_BYTES) return reason
  // Slicing bytes can cut a character in half; `toString` replaces the remnant.
  return bytes.subarray(0, MAX_CLOSE_REASON_BYTES).toString('utf8')
}

/** `ws` hands over a Buffer, an ArrayBuffer, or the fragments of one message. */
function toBytes(raw: Buffer | ArrayBuffer | Buffer[]): Uint8Array {
  if (Array.isArray(raw)) return Buffer.concat(raw)
  if (Buffer.isBuffer(raw)) return raw
  return Buffer.from(raw)
}

/** Maps a REST-shaped failure onto the close code that means the same thing. */
function closeCodeFor(status: number): number {
  if (status === 401 || status === 403) return PTY_CLOSE.unauthorized
  if (status === 404) return PTY_CLOSE.sandboxGone
  if (status >= 400 && status < 500) return PTY_CLOSE.protocolError
  if (status === 502 || status === 503) return PTY_CLOSE.upstream
  return PTY_CLOSE.internal
}

export interface PtyRoutesOptions {
  /** Deployment execution ceilings served by `/api/v1/limits` (defaults to `DEFAULT_LIMITS`). */
  limits?: ContractLimits
}

const ptyRoutes: FastifyPluginAsyncZod<PtyRoutesOptions> = async (fastify, opts) => {
  const { PtyQuerySchema } = createControlPlaneSchemas(opts.limits)
  // Runs on the upgrade request, before the handshake completes: an unauthenticated
  // client is answered with a 401 and never becomes a socket at all.
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.route({
    method: 'GET',
    url: '/:sandboxId/pty',

    /**
     * Ownership, still pre-handshake. The service checks it again when the tty is
     * opened — that check is the real one — but doing it here as well turns "not
     * your sandbox" into a 404 on the upgrade instead of a close code on a socket
     * that then immediately disappears.
     */
    preHandler: async (request) => {
      await fastify.sandboxes.assertOwnership(requireUser(request), request.params.sandboxId)
    },

    schema: {
      tags: ['sandboxes'],
      summary: 'Open an interactive terminal (WebSocket)',
      description: [
        'Upgrades to a WebSocket carrying a pseudo-terminal in the sandbox.',
        '',
        `Binary frames are terminal bytes in both directions. Text frames are JSON control messages — \`input\`, \`resize\`, \`kill\`, \`detach\`, \`ping\` from the client; \`ready\`, \`exit\`, \`error\`, \`pong\` from the server. The negotiated subprotocol is \`${PTY_SUBPROTOCOL}\`.`,
        '',
        'A browser cannot set `Authorization` on a WebSocket, so the bearer may instead be offered as a second subprotocol, `corevelos.bearer.<jwt>`. The server authenticates from it and selects the other one, so the credential is never echoed back.',
        '',
        'Closing the socket kills the tty. Send `{"type":"detach"}` to leave it running and reattach later with `?pid=`.',
      ].join('\n'),
      params: SandboxIdParamsSchema,
      querystring: PtyQuerySchema,
      response: ERRORS,
    },

    /**
     * A plain GET on this URL. `@fastify/websocket` would answer a bare 404, which
     * reads as "no such route" to someone who has simply forgotten the upgrade
     * headers. 426 with the envelope everything else uses says what happened.
     */
    handler: async () => {
      throw new AppError(
        426,
        'bad_request',
        'This endpoint is a WebSocket. Connect with an upgrade request; see /docs for the frame protocol.',
      )
    },

    wsHandler: (socket: WebSocket, request: FastifyRequest) => {
      // Narrowed by hand: `wsHandler` is typed against the generic request, so the
      // schema-derived params and query are not carried through to it.
      const { sandboxId } = request.params as { sandboxId: string }
      const query = request.query as {
        cols?: number
        rows?: number
        timeoutMs: number
        pid?: number
        cwd?: string
      }
      /**
       * The size the client asked for, or nothing. The schema guarantees the two
       * arrive together, so one check answers for both.
       *
       * A new tty gets the house default when this is absent; a reattached one keeps
       * whatever size it already had, and `ready` then says nothing about geometry
       * rather than inventing it.
       */
      const requested =
        query.cols === undefined || query.rows === undefined
          ? null
          : { cols: query.cols, rows: query.rows }
      const geometry = requested ?? { cols: PTY_DEFAULT_COLS, rows: PTY_DEFAULT_ROWS }
      const user = requireUser(request)
      const log = request.log.child({ sandboxId, pty: true })

      let session: DriverPtySession | null = null
      /** Set the moment the socket is gone, so nothing tries to write to it. */
      let finished = false
      /** Set when the client asked to keep the tty alive past this socket. */
      let detaching = false

      const queued: Uint8Array[] = []
      let queuedBytes = 0
      let writeInFlight = false
      let pendingResize: { cols: number; rows: number } | null = null
      let killRequested = false
      let missedHeartbeats = 0
      let lastActivityTouchMs = 0
      const touchPtyActivity = (): void => {
        const now = Date.now()
        if (now - lastActivityTouchMs >= 5_000) {
          lastActivityTouchMs = now
          fastify.sandboxes.touchActivity(sandboxId)
        }
      }

      /**
       * `unref` so a live terminal never holds the process open on shutdown; the
       * plugin's `preClose` closes the sockets themselves.
       */
      const heartbeat = setInterval(() => {
        if (socket.readyState !== socket.OPEN) return
        if (missedHeartbeats >= 2) {
          log.info('pty client stopped answering pings')
          finish(PTY_CLOSE.clientTooSlow, 'no response to ping')
          return
        }
        missedHeartbeats += 1
        socket.ping()
      }, HEARTBEAT_MS).unref()

      const send = (message: PtyServerMessage): void => {
        if (socket.readyState !== socket.OPEN) return
        socket.send(JSON.stringify(message))
      }

      const finish = (code: number, reason: string): void => {
        if (finished) return
        finished = true
        clearInterval(heartbeat)
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
          socket.close(code, truncateReason(reason))
        }
      }

      /** A failure the client should hear about before the socket goes away. */
      const failWith = (error: unknown, context: string): void => {
        const appError = error instanceof AppError
          ? error
          : new AppError(500, 'internal_error', 'The terminal gateway failed.')
        if (appError.statusCode >= 500) log.error({ err: error, context }, 'pty session failed')
        else log.warn({ err: error, context }, 'pty session rejected')
        send({ type: 'error', code: appError.code, message: appError.message })
        finish(closeCodeFor(appError.statusCode), appError.message)
      }

      /**
       * One write at a time, everything else coalesced behind it. Recurses through
       * the settle handler rather than looping, because the queue can grow while a
       * write is in flight.
       */
      const pumpInput = (): void => {
        if (writeInFlight || finished || session === null || queued.length === 0) return
        const chunk = queued.length === 1 ? queued[0]! : Buffer.concat(queued)
        queued.length = 0
        queuedBytes = 0
        writeInFlight = true
        void session.sendInput(chunk).then(
          () => {
            writeInFlight = false
            pumpInput()
          },
          (error: unknown) => {
            writeInFlight = false
            failWith(error, 'sendInput')
          },
        )
      }

      const enqueueInput = (bytes: Uint8Array): void => {
        if (finished || bytes.length === 0) return
        touchPtyActivity()
        if (queuedBytes + bytes.length > MAX_QUEUED_INPUT_BYTES) {
          // Dropping keystrokes silently would corrupt whatever the user is typing
          // into; saying so is the only honest option.
          send({
            type: 'error',
            code: 'payload_too_large',
            message: `More than ${MAX_QUEUED_INPUT_BYTES} bytes of input are waiting to reach the tty.`,
          })
          finish(PTY_CLOSE.protocolError, 'input backlog exceeded')
          return
        }
        queued.push(bytes)
        queuedBytes += bytes.length
        pumpInput()
      }

      const applyResize = (cols: number, rows: number): void => {
        if (session === null) {
          // Only the last size matters, and a terminal emits several while a
          // window is being dragged.
          pendingResize = { cols, rows }
          return
        }
        void session.resize(cols, rows).catch((error: unknown) => {
          // A resize that fails is worth reporting but not worth ending a session
          // over — the tty keeps working at its previous size.
          log.warn({ err: error }, 'pty resize failed')
          send({ type: 'error', code: 'upstream_error', message: 'The guest refused the resize.' })
        })
      }

      // ── Attached before anything asynchronous starts ──────────────────────

      socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        try {
          if (isBinary) {
            enqueueInput(toBytes(raw))
            return
          }

          const text = toBytes(raw).toString()
          let parsed: unknown
          try {
            parsed = JSON.parse(text) as unknown
          } catch {
            send({ type: 'error', code: 'bad_request', message: 'Text frames must be JSON control messages.' })
            return
          }

          const result = PtyClientMessageSchema.safeParse(parsed)
          if (!result.success) {
            send({
              type: 'error',
              code: 'validation_failed',
              message: result.error.issues[0]?.message ?? 'Unrecognised control message.',
            })
            return
          }

          const message = result.data
          if (message.type === 'input') {
            enqueueInput(Buffer.from(message.data, 'utf8'))
          } else if (message.type === 'resize') {
            applyResize(message.cols, message.rows)
          } else if (message.type === 'ping') {
            send({ type: 'pong' })
          } else if (message.type === 'detach') {
            detaching = true
            finish(PTY_CLOSE.normal, 'detached')
          } else {
            killRequested = true
            if (session !== null) {
              void session.kill().catch((error: unknown) => failWith(error, 'kill'))
            }
          }
        } catch (error) {
          // Nothing upstream catches a throw in here.
          failWith(error, 'message')
        }
      })

      socket.on('error', (error: Error) => {
        log.warn({ err: error }, 'pty socket error')
        finished = true
        clearInterval(heartbeat)
      })

      socket.on('close', () => {
        finished = true
        clearInterval(heartbeat)
        // The tty dies with the socket unless the client explicitly detached. A
        // detached session is still reachable: it is listed by `GET …/processes`
        // and ended by `DELETE …/processes/{pid}`.
        if (session === null) return
        if (detaching) session.dispose()
        else void session.kill().catch(() => undefined)
      })

      socket.on('pong', () => {
        missedHeartbeats = 0
      })

      // ── Now the asynchronous part ────────────────────────────────────────

      const onData = (data: Uint8Array): void => {
        if (finished || socket.readyState !== socket.OPEN) return
        touchPtyActivity()
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          // Truncating a terminal stream corrupts it — a half-delivered escape
          // sequence leaves the emulator in a state the next bytes cannot fix. So
          // the session ends instead of quietly degrading.
          log.warn({ bufferedAmount: socket.bufferedAmount }, 'pty client cannot keep up')
          finish(PTY_CLOSE.clientTooSlow, 'output backlog exceeded')
          return
        }
        socket.send(data, { binary: true })
      }

      void (async () => {
        const opened = await fastify.sandboxes.openPty(user, sandboxId, {
          cols: geometry.cols,
          rows: geometry.rows,
          timeoutMs: query.timeoutMs,
          onData,
          ...(query.pid === undefined ? {} : { pid: query.pid }),
          ...(query.cwd === undefined ? {} : { cwd: query.cwd }),
        })

        // The socket can close or detach while the tty is starting. Preserve an
        // explicitly detached or reattached tty; kill only an abandoned new one.
        if (finished) {
          if (detaching || opened.reattached) opened.dispose()
          else void opened.kill().catch(() => undefined)
          return
        }

        session = opened
        // Geometry is claimed only when it is known to be true: a tty this request
        // created was created at that size, and a tty it adopted is about to be
        // resized to it just below.
        const claim = opened.reattached ? requested : geometry
        send({
          type: 'ready',
          pid: opened.pid,
          ...(claim === null ? {} : { cols: claim.cols, rows: claim.rows }),
          reattached: opened.reattached,
        })
        log.info({ pid: opened.pid, reattached: opened.reattached }, 'pty session open')

        // An adopted tty is still the size the last client left it. Whoever is
        // looking at it now is the one whose window matters.
        if (opened.reattached && requested !== null && pendingResize === null) {
          applyResize(requested.cols, requested.rows)
        }

        if (killRequested) void opened.kill().catch(() => undefined)
        if (pendingResize !== null) {
          const { cols, rows } = pendingResize
          pendingResize = null
          applyResize(cols, rows)
        }
        pumpInput()

        const outcome = await opened.exit
        send({
          type: 'exit',
          ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
        })
        log.info({ pid: opened.pid, ...outcome }, 'pty session closed')
        // A shell exiting is the ordinary end of a terminal, not a failure.
        finish(PTY_CLOSE.normal, outcome.error ?? 'tty exited')
      })().catch((error: unknown) => failWith(error, 'openPty'))
    },
  })
}

export default ptyRoutes

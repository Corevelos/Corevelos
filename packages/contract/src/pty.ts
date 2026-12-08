/**
 * The interactive terminal gateway: `GET /api/v1/sandboxes/{id}/pty` (WebSocket).
 *
 * Everything else in this contract describes a request and a response. A PTY is
 * neither — it is a byte stream in both directions with a little out-of-band
 * control traffic, so what needs pinning down here is the *framing*:
 *
 * - **Binary frames are terminal bytes, verbatim.** Guest → client is whatever
 *   the tty produced; client → guest is whatever the user typed. No envelope, no
 *   base64, no re-encoding. A terminal stream is not always valid UTF-8 mid-chunk
 *   (a multi-byte character can straddle a frame boundary, and `cat`-ing a binary
 *   file emits arbitrary bytes), so anything that decoded it to a string on the
 *   way through would corrupt it.
 * - **Text frames are JSON control messages**, validated against the two unions
 *   below. Resize, exit, and errors are rare and structured; output is constant
 *   and unstructured. Splitting them by frame type means the hot path costs
 *   nothing to parse and the control path stays self-describing.
 *
 * A client that cannot send binary frames may send `{"type":"input"}` instead.
 * That path re-encodes as UTF-8 and so cannot carry arbitrary bytes; it exists
 * for CLIs and probes, not for the console.
 */
import { z } from 'zod'

import { boundedIntegerParam } from './primitives.js'

/**
 * Selected by the server on a successful upgrade, so a client can tell this
 * gateway from a future one. Version it rather than the URL: the framing may
 * change while the resource does not.
 */
export const PTY_SUBPROTOCOL = 'corevelos.pty.v1'

/**
 * A browser cannot set `Authorization` on `new WebSocket()`, and a token in the
 * query string is a token in the access log, the `Referer` and the history file.
 * The remaining carrier a browser controls is the subprotocol list, so a bearer
 * may be offered as `corevelos.bearer.<jwt>` alongside `PTY_SUBPROTOCOL`. The
 * server authenticates from it and selects the *other* protocol, so the
 * credential is never echoed back. Kubernetes' apiserver uses the same trick.
 *
 * Base64url JWTs contain only characters RFC 6455 allows in a subprotocol token,
 * so nothing has to be escaped.
 */
export const PTY_BEARER_SUBPROTOCOL_PREFIX = 'corevelos.bearer.'

/** Terminal geometry. Wide enough for any real display, bounded so a resize cannot ask the guest for an absurd allocation. */
const ColsSchema = boundedIntegerParam({ label: 'cols', max: 2_000 })
const RowsSchema = boundedIntegerParam({ label: 'rows', max: 2_000 })

/** 80×24 is the DEC VT100 default and what every guest program assumes absent better information. */
export const PTY_DEFAULT_COLS = 80
export const PTY_DEFAULT_ROWS = 24

// ── Client → server ───────────────────────────────────────────────────────

export const PtyInputMessageSchema = z
  .object({
    type: z.literal('input'),
    data: z
      .string()
      .max(65_536)
      .describe('Keystrokes to write to the tty. Sent as UTF-8; prefer a binary frame.'),
  })
  .strict()

export const PtyResizeMessageSchema = z
  .object({ type: z.literal('resize'), cols: ColsSchema, rows: RowsSchema })
  .strict()

/**
 * Ends the session from the client side. Closing the socket does the same thing;
 * this exists so a client can kill a runaway program and keep the socket to see
 * the exit report.
 */
export const PtyKillMessageSchema = z.object({ type: z.literal('kill') }).strict()

/**
 * Leave the tty running and close the socket.
 *
 * The default on close is the opposite: the socket going away kills the tty, so a
 * closed terminal cannot leave a shell behind. That would make `?pid=` useless
 * for the case it exists for — a page reload — hence this frame. A detached tty is
 * not hidden: it appears in `GET …/processes` and `DELETE …/processes/{pid}` ends
 * it, and its own `timeoutMs` bounds it regardless.
 */
export const PtyDetachMessageSchema = z.object({ type: z.literal('detach') }).strict()

/**
 * Answered with `pong`. WebSocket has protocol-level ping frames, but a browser
 * cannot send or observe them, so a liveness check a browser can actually run
 * has to live at this layer.
 */
export const PtyPingMessageSchema = z.object({ type: z.literal('ping') }).strict()

export const PtyClientMessageSchema = z.discriminatedUnion('type', [
  PtyInputMessageSchema,
  PtyResizeMessageSchema,
  PtyKillMessageSchema,
  PtyDetachMessageSchema,
  PtyPingMessageSchema,
])

// ── Server → client ───────────────────────────────────────────────────────

/**
 * The first frame on a healthy session. `pid` is the guest process id, which is
 * also what `GET …/processes` lists and what `?pid=` reattaches to.
 */
export const PtyReadyMessageSchema = z
  .object({
    type: z.literal('ready'),
    pid: z.number().int().positive(),
    /**
     * The tty's geometry, when the server knows it: always for a new tty, and on a
     * reattach only when the client sent its own size (which is then applied to the
     * adopted tty, so these numbers stay true).
     *
     * Absent on a bare reattach. The daemon does not report an existing tty's size,
     * and echoing the request's defaults back would be a made-up answer to the one
     * question a terminal emulator has to get right. A client that sees no geometry
     * should send a `resize` — which every real emulator does on connect anyway.
     */
    cols: z.number().int().positive().optional(),
    rows: z.number().int().positive().optional(),
    /** True when this socket attached to a PTY that was already running. */
    reattached: z.boolean(),
  })
  .strict()

/**
 * The tty is gone. `exitCode` is absent when the guest did not report one — a
 * killed PTY has no orderly exit status, and inventing a 0 or a 1 would be a
 * guess presented as a fact.
 */
export const PtyExitMessageSchema = z
  .object({
    type: z.literal('exit'),
    exitCode: z.number().int().optional(),
    error: z.string().optional(),
  })
  .strict()

/**
 * Something went wrong that does not end the session — an unparseable control
 * frame, a resize the guest refused. `code` mirrors the REST error codes so a
 * client has one vocabulary for both transports.
 */
export const PtyErrorMessageSchema = z
  .object({ type: z.literal('error'), code: z.string(), message: z.string() })
  .strict()

export const PtyPongMessageSchema = z.object({ type: z.literal('pong') }).strict()

export const PtyServerMessageSchema = z.discriminatedUnion('type', [
  PtyReadyMessageSchema,
  PtyExitMessageSchema,
  PtyErrorMessageSchema,
  PtyPongMessageSchema,
])

// ── Close codes ───────────────────────────────────────────────────────────

/**
 * 4000–4999 is the range RFC 6455 reserves for the application, so these carry
 * the reason without colliding with anything the protocol defines. The trailing
 * three digits are the HTTP status the same failure would have produced over
 * REST — one thing to learn instead of two.
 *
 * A session that ends because the tty exited closes with 1000: the shell exiting
 * is the normal end of a terminal, not a failure.
 */
export const PTY_CLOSE = {
  /** The tty exited, or the client asked to stop. */
  normal: 1000,
  /** A control frame was unparseable, or an input frame arrived over the size limit. */
  protocolError: 4400,
  /** The bearer expired mid-session. */
  unauthorized: 4401,
  /** The sandbox went away underneath the session. */
  sandboxGone: 4404,
  /** The client stopped reading and the server's send buffer grew past its limit. */
  clientTooSlow: 4429,
  /** The gateway failed. */
  internal: 4500,
  /** The guest daemon failed. */
  upstream: 4502,
} as const

export type PtyCloseCode = (typeof PTY_CLOSE)[keyof typeof PTY_CLOSE]

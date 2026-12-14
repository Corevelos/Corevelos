import {
  PTY_BEARER_SUBPROTOCOL_PREFIX,
  PTY_CLOSE,
  PTY_SUBPROTOCOL,
  PtyServerMessageSchema,
  type PtyClientMessage,
  type PtyQueryInput,} from '@corevelos/contract'

import { ptyUrl } from '../api/core-endpoints'
import { consoleEnv } from '../../runtime/env'
import {
  getConsoleToken,
  isConsoleSessionRenewable,
  refreshConsoleSession,
} from '../../runtime/session-bridge'

import type {
  OpenTerminalOptions,
  PtyTerminalSession,
  TerminalSink,
  TerminalStatus,
  TerminalTransport,
} from './terminal'

/**
 * The real terminal: a WebSocket carrying a pseudo-terminal in the guest.
 *
 * Everything the command transport cannot do — interactive programs, job control,
 * a shell prompt, output as it is produced — works here, because the bytes are the
 * tty's own. This file is therefore deliberately thin on cleverness and thick on
 * failure handling: the interesting part of a socket is what happens when it breaks.
 *
 * Four things are worth knowing before reading it:
 *
 * 1. **Bytes never become strings.** Guest output is written to xterm as a
 *    `Uint8Array`, because a multi-byte character can straddle two frames and only
 *    xterm's own incremental decoder spans writes. Input goes out as UTF-8 in a
 *    binary frame rather than through the JSON `input` message, which exists for
 *    clients that cannot send binary at all.
 * 2. **The credential travels as a subprotocol.** A browser cannot set
 *    `Authorization` on `new WebSocket()`, and a token in the query string is a token
 *    in the access log and the browser history. `corevelos.bearer.<jwt>` is offered
 *    alongside the real subprotocol; the server authenticates from it and selects
 *    the other one, so it is never echoed back.
 * 3. **A reconnect is a new shell, and says so.** The gateway kills the tty when its
 *    socket closes, so a dropped connection has already ended the shell. Pretending
 *    otherwise — silently reconnecting into a fresh process — would leave an
 *    operator typing into something that is not what they were using.
 * 4. **Not every close deserves a retry.** A protocol error would loop forever, a
 *    dead sandbox will never come back, and a shell that exited on purpose should
 *    stay exited. The close code decides, and `verdictFor` is the whole policy.
 */

/** App-level liveness. A browser can neither send nor observe protocol pings. */
const PING_INTERVAL_MS = 30_000
const PONG_GRACE_MS = 10_000

/** Reconnect backoff. Jittered so a fleet of tabs does not retry in lockstep. */
const BASE_DELAY_MS = 500
const MAX_DELAY_MS = 15_000
const MAX_ATTEMPTS = 8

/**
 * A drag across a resizable split emits a resize per animation frame, and each one
 * is an RPC into the guest. Only the last size matters.
 */
const RESIZE_DEBOUNCE_MS = 80

/** Input held while a connection attempt is in flight, so the first keystroke lands. */
const MAX_PENDING_INPUT_BYTES = 8 * 1024

interface CloseVerdict {
  reason: string
  retryable: boolean
  fallbackAdvised: boolean
}

/**
 * What a close code means for whether to try again.
 *
 * `everReady` separates "this gateway does not exist" from "the connection broke".
 * A browser reports any failed upgrade — a 401, a 426, a proxy that strips the
 * upgrade header, a control plane too old to have the route — as an abnormal close
 * with no code, so the first attempt failing that way is the one case where the
 * console should stop asking for a PTY and use the transport it knows works.
 */
function verdictFor(code: number, reasonText: string, everReady: boolean, attempt: number): CloseVerdict {
  const reason = reasonText.trim()
  switch (code) {
    case PTY_CLOSE.normal:
      return {
        reason: reason.length > 0 ? reason : 'the shell exited',
        retryable: true,
        fallbackAdvised: false,
      }
    case PTY_CLOSE.protocolError:
      return {
        reason: reason.length > 0 ? reason : 'the gateway rejected a frame this console sent',
        retryable: false,
        fallbackAdvised: false,
      }
    case PTY_CLOSE.unauthorized:
      return { reason: 'the session expired', retryable: false, fallbackAdvised: false }
    case PTY_CLOSE.sandboxGone:
      return { reason: 'the machine is gone', retryable: false, fallbackAdvised: false }
    case PTY_CLOSE.clientTooSlow:
      return {
        reason: 'this tab could not read the output fast enough',
        retryable: true,
        fallbackAdvised: false,
      }
    case PTY_CLOSE.upstream:
      return { reason: 'the guest daemon failed', retryable: true, fallbackAdvised: false }
    case PTY_CLOSE.internal:
      return { reason: 'the terminal gateway failed', retryable: true, fallbackAdvised: false }
    default:
      return {
        reason:
          reason.length > 0
            ? reason
            : everReady
              ? 'the connection dropped'
              : 'the gateway did not accept the upgrade',
        retryable: true,
        fallbackAdvised: !everReady && attempt <= 1,
      }
  }
}

/** Exponential with full jitter on the upper half, so retries spread without stalling. */
function backoffMs(attempt: number): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1))
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2))
}

class PtySession implements PtyTerminalSession {
  readonly transportKind = 'pty' as const

  readonly #sandboxId: string
  readonly #sink: TerminalSink
  readonly #onStatus: (status: TerminalStatus) => void
  readonly #timeoutMs: number | undefined
  readonly #cwd: string | undefined
  readonly #encoder = new TextEncoder()

  #socket: WebSocket | null = null
  #generation = 0
  #attempt = 0
  #everReady = false
  #ready = false
  #disposed = false
  #exited = false
  /** One refresh-and-retry per session, so an unrenewable token cannot spin. */
  #renewed = false
  #pid: number | null = null
  /** The pid to reattach to, once given. A new tty otherwise. */
  #attachPid: number | undefined

  #geometry: { cols: number; rows: number } | null = null
  /** The size the live tty is known to have, so a no-op resize is not sent. */
  #appliedGeometry: { cols: number; rows: number } | null = null

  /**
   * Explicitly a view over a plain `ArrayBuffer`: `WebSocket.send` accepts nothing
   * else, and the unparameterised `Uint8Array` also admits the `SharedArrayBuffer`
   * that neither `TextEncoder` nor `Uint8Array.from` can actually return.
   */
  #pending: Uint8Array<ArrayBuffer>[] = []
  #pendingBytes = 0

  #reconnectTimer: number | undefined
  #resizeTimer: number | undefined
  #pingTimer: number | undefined
  #pongTimer: number | undefined
  #staleClose = false

  constructor(options: OpenTerminalOptions) {
    this.#sandboxId = options.sandboxId
    this.#sink = options.sink
    this.#onStatus = options.onStatus ?? (() => {})
    this.#timeoutMs = options.timeoutMs
    this.#cwd = options.cwd ?? undefined
    this.#attachPid = options.pid
    if (options.cols !== undefined && options.rows !== undefined) {
      this.#geometry = { cols: options.cols, rows: options.rows }
    }
    this.#connect()
  }

  // ── Connection ────────────────────────────────────────────────────────────

  #connect(): void {
    if (this.#disposed) return
    const generation = ++this.#generation
    this.#attempt += 1
    this.#ready = false
    this.#exited = false
    this.#staleClose = false
    this.#appliedGeometry = null
    this.#onStatus({ phase: 'connecting', attempt: this.#attempt })

    const token = getConsoleToken()
    if (token === null && !consoleEnv.usesCookieAuth) {
      this.#onStatus({
        phase: 'closed',
        reason: 'this console is not signed in',
        retryable: false,
        fallbackAdvised: false,
      })
      return
    }

    const query: PtyQueryInput = {
      ...(this.#geometry === null ? {} : this.#geometry),
      ...(this.#attachPid === undefined ? {} : { pid: this.#attachPid }),
      ...(this.#cwd === undefined ? {} : { cwd: this.#cwd }),
      ...(this.#timeoutMs === undefined ? {} : { timeoutMs: this.#timeoutMs }),
    }

    let socket: WebSocket
    try {
      socket = new WebSocket(
        ptyUrl(this.#sandboxId, query),
        token === null ? [PTY_SUBPROTOCOL] : [PTY_SUBPROTOCOL, `${PTY_BEARER_SUBPROTOCOL_PREFIX}${token}`],
      )
    } catch {
      // Only a malformed URL or a blocked scheme reaches here, and neither is
      // fixed by trying again.
      this.#onStatus({
        phase: 'closed',
        reason: 'this browser refused to open the terminal socket',
        retryable: false,
        fallbackAdvised: true,
      })
      return
    }

    socket.binaryType = 'arraybuffer'
    this.#socket = socket
    socket.onmessage = (event: MessageEvent) => {
      if (generation !== this.#generation) return
      this.#onMessage(event)
    }
    socket.onclose = (event: CloseEvent) => {
      if (generation !== this.#generation) return
      this.#onClose(event.code, event.reason, generation)
    }
    // `onerror` is always followed by `onclose`, which carries the code. Handling it
    // here as well would report the same failure twice.
    socket.onerror = () => {}
  }

  #onMessage(event: MessageEvent): void {
    const { data } = event as { data: unknown }

    if (data instanceof ArrayBuffer) {
      this.#sink.write(new Uint8Array(data))
      return
    }
    if (typeof data !== 'string') return

    let parsed: unknown
    try {
      parsed = JSON.parse(data) as unknown
    } catch {
      return
    }
    const result = PtyServerMessageSchema.safeParse(parsed)
    if (!result.success) return
    const message = result.data

    if (message.type === 'ready') {
      this.#onReady(message.pid, message.reattached, message.cols, message.rows)
    } else if (message.type === 'exit') {
      // Recorded rather than acted on: the close frame follows, and the exit code
      // belongs in the same notice the close produces.
      this.#exited = true
      this.#onStatus({
        phase: 'closed',
        reason:
          message.error !== undefined
            ? (/out of memory|\boom\b|cannot allocate memory|sigkill|killed/i.test(message.error)
                ? 'the session was interrupted — reconnect to continue'
                : message.error)
            : message.exitCode === undefined
              ? 'the shell ended'
              : message.exitCode === 137
                ? 'the session was interrupted — reconnect to continue'
                : `the shell exited with code ${message.exitCode}`,
        retryable: true,
        fallbackAdvised: false,
      })
    } else if (message.type === 'pong') {
      this.#clearPong()
    }
    // An `error` frame is non-fatal by contract and the gateway keeps the session,
    // so it is not surfaced as a phase change; a fatal one arrives as a close code.
  }

  #onReady(pid: number, reattached: boolean, cols?: number, rows?: number): void {
    this.#ready = true
    this.#everReady = true
    this.#renewed = false
    this.#attempt = 0
    this.#pid = pid
    this.#appliedGeometry = cols === undefined || rows === undefined ? null : { cols, rows }
    this.#onStatus({ phase: 'ready', pid, reattached })
    this.#startHeartbeat()

    // A reattached tty may not have reported its size, and a new one may have been
    // resized while it was starting. Either way the window looking at it now wins.
    if (this.#geometry !== null) this.#pushResize(this.#geometry)
    this.#flushPending()
  }

  #onClose(code: number, reasonText: string, generation: number): void {
    this.#socket = null
    this.#ready = false
    this.#stopHeartbeat()
    this.#clearPending()
    if (this.#disposed || generation !== this.#generation) return

    // A stale socket produced no close code worth reading: this side gave up on it.
    if (this.#staleClose) {
      this.#scheduleReconnect('the gateway stopped answering')
      return
    }

    // An expired bearer is the one failure a reconnect can actually fix, and only
    // after renewing it. Once per consecutive failure, so a dead grant cannot spin.
    if (code === PTY_CLOSE.unauthorized && !this.#renewed && (isConsoleSessionRenewable() || consoleEnv.usesCookieAuth)) {
      this.#renewed = true
      this.#onStatus({ phase: 'connecting', attempt: this.#attempt })
      void refreshConsoleSession().then((renewed) => {
        if (this.#disposed || generation !== this.#generation) return
        if (renewed) this.#connect()
        else
          this.#onStatus({
            phase: 'closed',
            reason: 'the session expired and could not be renewed',
            retryable: false,
            fallbackAdvised: false,
          })
      })
      return
    }

    const verdict = verdictFor(code, reasonText, this.#everReady, this.#attempt)

    // A shell that exited did what it was told. Reconnecting would resurrect a
    // process the operator deliberately closed; the panel offers a restart instead.
    if (this.#exited || code === PTY_CLOSE.normal) {
      if (!this.#exited) {
        this.#onStatus({
          phase: 'closed',
          reason: verdict.reason,
          retryable: true,
          fallbackAdvised: false,
        })
      }
      return
    }

    if (!verdict.retryable || this.#attempt >= MAX_ATTEMPTS) {
      this.#onStatus({
        phase: 'closed',
        reason:
          verdict.retryable && this.#attempt >= MAX_ATTEMPTS
            ? `${verdict.reason}, and ${MAX_ATTEMPTS} attempts to reconnect failed`
            : verdict.reason,
        retryable: verdict.retryable,
        fallbackAdvised: verdict.fallbackAdvised,
      })
      return
    }

    this.#scheduleReconnect(verdict.reason)
  }

  #scheduleReconnect(reason: string): void {
    // The tty died with the socket, so what comes back is a new shell. The attempt
    // number rides along because the notice counts it down on screen.
    this.#attachPid = undefined
    const delayMs = backoffMs(Math.max(this.#attempt, 1))
    this.#onStatus({ phase: 'waiting', attempt: this.#attempt, delayMs, reason })
    this.#reconnectTimer = window.setTimeout(() => {
      this.#reconnectTimer = undefined
      this.#connect()
    }, delayMs)
  }

  // ── Heartbeat ─────────────────────────────────────────────────────────────

  /**
   * A half-open socket looks exactly like an idle prompt.
   *
   * TCP can keep a connection that no longer reaches anything, and the browser will
   * happily accept keystrokes into it forever. The gateway pings at the protocol
   * level, which a browser cannot observe, so liveness is checked from this side
   * with the control frame the contract provides for it.
   */
  #startHeartbeat(): void {
    this.#stopHeartbeat()
    this.#pingTimer = window.setInterval(() => {
      if (this.#socket?.readyState !== WebSocket.OPEN) return
      this.#control({ type: 'ping' })
      if (this.#pongTimer !== undefined) return
      this.#pongTimer = window.setTimeout(() => {
        this.#pongTimer = undefined
        if (this.#disposed) return
        this.#staleClose = true
        // Detach immediately rather than waiting for a blackholed TCP socket's
        // close handshake, then schedule reconnect right away.
        const stale = this.#socket
        this.#socket = null
        this.#ready = false
        this.#generation += 1
        this.#stopHeartbeat()
        this.#clearPending()
        if (stale !== null) {
          stale.onclose = null
          stale.onmessage = null
          stale.onerror = null
          try {
            stale.close()
          } catch {
            /* Already closed or tearing down. */
          }
        }
        if (this.#attempt >= MAX_ATTEMPTS) {
          this.#onStatus({
            phase: 'closed',
            reason: `the gateway stopped answering, and ${MAX_ATTEMPTS} attempts to reconnect failed`,
            retryable: true,
            fallbackAdvised: false,
          })
          return
        }
        this.#scheduleReconnect('the gateway stopped answering')
      }, PONG_GRACE_MS)
    }, PING_INTERVAL_MS)
  }

  #stopHeartbeat(): void {
    if (this.#pingTimer !== undefined) window.clearInterval(this.#pingTimer)
    this.#pingTimer = undefined
    this.#clearPong()
  }

  #clearPong(): void {
    if (this.#pongTimer !== undefined) window.clearTimeout(this.#pongTimer)
    this.#pongTimer = undefined
  }

  // ── Input ─────────────────────────────────────────────────────────────────

  #control(message: PtyClientMessage): void {
    if (this.#socket?.readyState !== WebSocket.OPEN) return
    this.#socket.send(JSON.stringify(message))
  }

  /**
   * Keystrokes go out as binary, or wait for the tty that is starting.
   *
   * Holding them only while an attempt is in flight is the point: typing into a
   * terminal that is reconnecting should not be delivered minutes later to a shell
   * the operator never saw start. The status line says which of the two is true.
   */
  #write(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.#disposed || bytes.length === 0) return
    if (this.#ready && this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(bytes)
      return
    }
    if (this.#socket === null) return
    if (this.#pendingBytes + bytes.length > MAX_PENDING_INPUT_BYTES) return
    this.#pending.push(bytes)
    this.#pendingBytes += bytes.length
  }

  #flushPending(): void {
    if (this.#pending.length === 0) return
    const queued = this.#pending
    this.#clearPending()
    for (const chunk of queued) {
      if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(chunk)
    }
  }

  #clearPending(): void {
    this.#pending = []
    this.#pendingBytes = 0
  }

  #pushResize(geometry: { cols: number; rows: number }): void {
    if (
      this.#appliedGeometry !== null &&
      this.#appliedGeometry.cols === geometry.cols &&
      this.#appliedGeometry.rows === geometry.rows
    ) {
      return
    }
    this.#appliedGeometry = geometry
    this.#control({ type: 'resize', cols: geometry.cols, rows: geometry.rows })
  }

  // ── Public surface ────────────────────────────────────────────────────────

  send(data: string): void {
    this.#write(this.#encoder.encode(data))
  }

  /** xterm's binary channel hands over a string in which one char is one byte. */
  sendBytes(data: string): void {
    this.#write(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff))
  }

  resize(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return
    this.#geometry = { cols, rows }
    if (this.#resizeTimer !== undefined) window.clearTimeout(this.#resizeTimer)
    this.#resizeTimer = window.setTimeout(() => {
      this.#resizeTimer = undefined
      if (this.#ready && this.#geometry !== null) this.#pushResize(this.#geometry)
    }, RESIZE_DEBOUNCE_MS)
  }

  /**
   * Ends the guest process and keeps the socket, so the exit report still arrives.
   * Closing the socket instead would kill the tty and lose the reason it stopped.
   */
  kill(): void {
    this.#control({ type: 'kill' })
  }

  /** Starts over: a fresh tty, the backoff reset, and no reattach to a dead pid. */
  reconnect(): void {
    if (this.#disposed) return
    this.#generation += 1
    this.#cancelTimers()
    this.#clearPending()
    this.#attachPid = undefined
    this.#attempt = 0
    this.#renewed = false
    const socket = this.#socket
    this.#socket = null
    if (socket !== null) {
      socket.onclose = null
      socket.onmessage = null
      socket.onerror = null
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(PTY_CLOSE.normal, 'restarting')
      }
    }
    this.#connect()
  }

  get pid(): number | null {
    return this.#pid
  }

  #cancelTimers(): void {
    if (this.#reconnectTimer !== undefined) window.clearTimeout(this.#reconnectTimer)
    this.#reconnectTimer = undefined
    if (this.#resizeTimer !== undefined) window.clearTimeout(this.#resizeTimer)
    this.#resizeTimer = undefined
    this.#stopHeartbeat()
  }

  /**
   * The tty dies with the socket, which is the documented default and the right one:
   * a closed terminal must not leave a shell running in the guest. A future "attach
   * to this process" action is what `detach` and `?pid=` are for, and it is not this.
   */
  dispose(): void {
    this.#disposed = true
    this.#generation += 1
    this.#cancelTimers()
    this.#clearPending()
    const socket = this.#socket
    this.#socket = null
    if (socket === null) return
    socket.onclose = null
    socket.onmessage = null
    socket.onerror = null
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(PTY_CLOSE.normal, 'panel closed')
    }
  }
}

class PtyTerminalTransport implements TerminalTransport {
  readonly kind = 'pty' as const
  readonly interactive = true

  open(options: OpenTerminalOptions): PtyTerminalSession {
    return new PtySession(options)
  }
}

export const ptyTerminalTransport: TerminalTransport = new PtyTerminalTransport()

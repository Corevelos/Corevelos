import type { RunCommandResponse } from '@corevelos/contract'

import { api } from '../api/core-endpoints'
import { describeError, isApiError } from '../api/errors'
import { formatDuration } from '../format'

import { shellQuote } from './probe'

/**
 * Driving a terminal from the one execution route that exists.
 *
 * There is no PTY on the control plane, so this transport runs one command per
 * submitted line through `POST /commands` and writes the real result. What that
 * costs, stated plainly rather than hidden:
 *
 * - No incremental output. A command's stdout arrives when the command finishes.
 * - Interleaving is lost. stdout and stderr come back as two strings, so they are
 *   printed in that order rather than in the order the process wrote them.
 * - No interactive programs, job control, or shell prompt — each line is its own
 *   shell, so `vim`, `top` and a bare `python3` have nothing to talk to.
 * - `cd` cannot persist by itself, so it is tracked here (see `submit`).
 *
 * The gateway now exists, so `./pty.ts` is the transport the console reaches for
 * first and this one is the fallback: a deployment whose upgrade is refused — an
 * old control plane, a proxy that strips `Connection: upgrade` - still gets a
 * working, narrower terminal instead of a dead panel. That is the whole reason
 * for the interface.
 */

/**
 * Where output goes. Bound to `terminal.write` so chunks never enter React state.
 *
 * Bytes are passed through as bytes. A tty stream is not always valid UTF-8 at a
 * frame boundary — a multi-byte character can straddle two frames, and `cat` on a
 * binary file emits arbitrary bytes — and xterm carries an incremental decoder
 * across writes. Decoding to a string here would turn one split character into two
 * replacement characters that nothing downstream can repair.
 */
export interface TerminalSink {
  write(chunk: string | Uint8Array): void
}

/**
 * How the session is doing, for the one part of a terminal that belongs in React.
 *
 * Output is bytes and arrives constantly; this is neither. A phase change happens
 * on connect, on drop and on exit, so rendering it costs nothing and hiding it
 * would leave a dead socket looking exactly like an idle prompt.
 */
export type TerminalStatus =
  | { phase: 'connecting'; attempt: number }
  | { phase: 'ready'; pid: number; reattached: boolean }
  /** Dropped, and a reconnect is armed. `delayMs` is what the notice counts down. */
  | { phase: 'waiting'; attempt: number; delayMs: number; reason: string }
  | {
      phase: 'closed'
      reason: string
      /** A retry stands a chance: a blip, a slow client, a tty that exited. */
      retryable: boolean
      /**
       * Interactive service is not on offer at all - no gateway answered the
       * upgrade - so a caller with a lesser transport should use it and say so.
       */
      fallbackAdvised: boolean
    }

export interface OpenTerminalOptions {
  sandboxId: string
  sink: TerminalSink
  cwd?: string | null
  timeoutMs?: number
  /** Geometry at connect time. Meaningless to a transport with no tty. */
  cols?: number
  rows?: number
  /** Attach to a tty already running in the guest instead of starting one. */
  pid?: number
  onStatus?: (status: TerminalStatus) => void
}

interface TerminalSessionBase {
  readonly transportKind: 'command' | 'pty'
  dispose(): void
}

/**
 * One command per submitted line. The caller does the line editing, because there
 * is no shell on the other side doing it.
 */
export interface CommandTerminalSession extends TerminalSessionBase {
  readonly transportKind: 'command'
  /** Tracked working directory, or `null` while it is still the template default. */
  readonly cwd: string | null
  readonly busy: boolean
  /** What a prompt line should read, given the directory this session is in. */
  promptText(): string
  /** Runs one submitted line. Resolves when the terminal has been written to. */
  submit(line: string): Promise<void>
  /** Abandons the in-flight request. Honest about what it cannot do — see below. */
  interrupt(): void
}

/**
 * A real pseudo-terminal. Keystrokes go through untouched and the guest's shell
 * does the echoing, the editing, the history and the signals.
 */
export interface PtyTerminalSession extends TerminalSessionBase {
  readonly transportKind: 'pty'
  /** Keystrokes, verbatim. Encoded as UTF-8 on the way out. */
  send(data: string): void
  /** Bytes from xterm's binary channel, where one char is one byte. */
  sendBytes(data: string): void
  resize(cols: number, rows: number): void
  /** Ends the guest process but keeps the socket, so the exit report arrives. */
  kill(): void
  /** Reconnect now rather than waiting out the backoff, or after a clean exit. */
  reconnect(): void
}

export type TerminalSession = CommandTerminalSession | PtyTerminalSession

export interface TerminalTransport {
  readonly kind: 'command' | 'pty'
  /** False without a PTY: nothing that expects a tty will work. */
  readonly interactive: boolean
  open(options: OpenTerminalOptions): TerminalSession
}

/**
 * ANSI rather than CSS: the terminal is a character grid, and xterm maps these
 * codes onto the console palette. Notes written by the console itself are dimmed
 * and prefixed with an em dash so they read as commentary, not program output.
 */
const SGR = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m' } as const

/** 2J wipes the screen, 3J the scrollback, H homes the cursor. */
const CLEAR_SEQUENCE = '\x1b[2J\x1b[3J\x1b[H'

/**
 * xterm needs a carriage return to return to column zero; the guest sends bare
 * newlines. A lone `\r` is left alone — progress bars overwrite a line with it.
 */
function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n')
}

/** Writes a block of program output, guaranteeing the cursor ends on a fresh line. */
function writeBlock(sink: TerminalSink, text: string, colour?: string): void {
  if (text.length === 0) return
  const body = toCrlf(text)
  const terminated = body.endsWith('\r\n') || body.endsWith('\r')
  const payload = terminated ? body : `${body}\r\n`
  sink.write(colour === undefined ? payload : `${colour}${payload}${SGR.reset}`)
}

function writeNote(sink: TerminalSink, text: string): void {
  sink.write(`${SGR.dim}— ${text}${SGR.reset}\r\n`)
}

/** The last path segment, so a deep prompt stays short without lying about depth. */
function promptLabel(cwd: string | null): string {
  if (cwd === null) return '~'
  if (cwd === '/') return '/'
  const segments = cwd.split('/').filter((segment) => segment.length > 0)
  const last = segments.at(-1)
  return last === undefined ? cwd : (segments.length > 1 ? `…/${last}` : `/${last}`)
}

/** Parses `cd`, alone or with one argument; returns null when it is not a `cd` line. */
function parseCdCommand(line: string): string | null {
  if (!line.startsWith('cd')) return null
  const rest = line.slice(2)
  if (rest !== '') {
    const code = rest.charCodeAt(0)
    const whitespace = code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12
    if (!whitespace) return null
  }
  return rest.trim()
}

/**
 * Anything that makes a line more than a single command. `cd` is only handled
 * locally when the line is exactly a `cd`, because `cd /tmp && ls` cannot have
 * `&& pwd` appended to it without swallowing the `ls` output.
 */
function looksCompound(text: string): boolean {
  return /[;&|\n`]/.test(text) || text.includes('$(')
}

class CommandSession implements CommandTerminalSession {
  readonly transportKind = 'command' as const

  cwd: string | null
  busy = false

  readonly #sandboxId: string
  readonly #sink: TerminalSink
  readonly #timeoutMs: number
  #controller: AbortController | null = null
  #previousCwd: string | null = null
  #disposed = false

  constructor(options: {
    sandboxId: string
    sink: TerminalSink
    cwd: string | null
    timeoutMs: number
  }) {
    this.#sandboxId = options.sandboxId
    this.#sink = options.sink
    this.#timeoutMs = options.timeoutMs
    this.cwd = options.cwd
  }

  promptText(): string {
    return `${SGR.dim}${promptLabel(this.cwd)}${SGR.reset} $ `
  }

  async submit(line: string): Promise<void> {
    if (this.#disposed) return
    const trimmed = line.trim()
    if (trimmed.length === 0) return

    if (this.busy) {
      writeNote(this.#sink, 'A command is already running in this session.')
      return
    }

    // Handled here rather than in the guest: there is nothing on the other side
    // to clear, so spending an exec on it would be pure waste.
    if (trimmed === 'clear') {
      this.#sink.write(CLEAR_SEQUENCE)
      return
    }

    const cdArgument = parseCdCommand(trimmed)
    const argument = cdArgument ?? ''
    if (cdArgument !== null && !looksCompound(argument)) {
      await this.#changeDirectory(argument)
      return
    }

    const result = await this.#execute(trimmed)
    if (result === null) return
    this.#writeResult(result)

    if (cdArgument !== null) {
      writeNote(this.#sink, 'Each line runs in its own shell, so that directory change did not persist.')
    } else if (this.cwd === null && trimmed === 'pwd' && result.exitCode === 0) {
      // Free discovery: the template's default directory is unknown until
      // something reports it, and the operator just asked for exactly that.
      this.#adoptCwd(result.stdout)
    }
  }

  /**
   * `cd` is tracked rather than executed and forgotten.
   *
   * The guest resolves the argument — `..`, `~`, a symlink — and `pwd` reports the
   * result, which is then sent as `cwd` on every later command. Resolving it here
   * would mean reimplementing the shell, and the contract rejects a path
   * containing `..` anyway, so the answer has to come from the guest.
   */
  async #changeDirectory(argument: string): Promise<void> {
    let target = argument
    if (argument === '-') {
      if (this.#previousCwd === null) {
        writeNote(this.#sink, 'No previous directory in this session yet.')
        return
      }
      // `cd -` reads OLDPWD, which a fresh shell has never set, so the previous
      // directory is substituted from what this session tracked.
      target = shellQuote(this.#previousCwd)
    }

    const result = await this.#execute(target.length === 0 ? 'cd && pwd' : `cd ${target} && pwd`)
    if (result === null) return

    if (result.exitCode !== 0) {
      writeBlock(this.#sink, result.stderr, SGR.red)
      writeNote(this.#sink, `exit ${result.exitCode}`)
      return
    }
    this.#adoptCwd(result.stdout)
  }

  /** Only an absolute path is adopted, so a surprising answer leaves the prompt honest. */
  #adoptCwd(stdout: string): void {
    const resolved = stdout.trim().split('\n').at(-1)?.trim()
    if (resolved === undefined || !resolved.startsWith('/')) {
      writeNote(this.#sink, 'The guest did not report a usable directory; staying put.')
      return
    }
    this.#previousCwd = this.cwd
    this.cwd = resolved
  }

  async #execute(command: string): Promise<RunCommandResponse | null> {
    const controller = new AbortController()
    this.#controller = controller
    this.busy = true
    try {
      return await api.runCommand(
        this.#sandboxId,
        {
          command,
          cwd: this.cwd ?? undefined,
          // Guide §5: an explicit positive timeout, always. A hung process
          // otherwise holds an upstream gateway lane open.
          timeoutMs: this.#timeoutMs,
        },
        controller.signal,
      )
    } catch (cause) {
      this.#reportFailure(cause)
      return null
    } finally {
      this.busy = false
      this.#controller = null
    }
  }

  /**
   * stdout, then stderr, then a trailer only when something went wrong — a trailer
   * on every command would bury the output it is meant to annotate.
   */
  #writeResult(result: RunCommandResponse): void {
    writeBlock(this.#sink, result.stdout)
    writeBlock(this.#sink, result.stderr, SGR.red)
    if (result.error !== undefined && result.error.length > 0) {
      writeBlock(this.#sink, result.error, SGR.red)
    }
    if (result.exitCode !== 0) {
      writeNote(
        this.#sink,
        result.exitCode === 137
          ? `process interrupted · ${formatDuration(result.durationMs)} — retry or reduce workload size`
          : `exit ${result.exitCode} · ${formatDuration(result.durationMs)}`,
      )
    }
  }

  #reportFailure(cause: unknown): void {
    if (isApiError(cause) && cause.code === 'request_aborted') {
      writeNote(
        this.#sink,
        'Interrupted — the console stopped waiting. The guest process keeps running until it exits or its timeout expires.',
      )
      return
    }
    const { title, hint } = describeError(cause)
    writeBlock(this.#sink, hint === undefined ? title : `${title}\n${hint}`, SGR.red)
  }

  /**
   * Aborts the HTTP request, which is all it can do: there is no signal channel to
   * the guest. `#reportFailure` says so rather than implying a Ctrl-C landed.
   */
  interrupt(): void {
    this.#controller?.abort()
  }

  dispose(): void {
    this.#disposed = true
    this.#controller?.abort()
  }
}

class CommandTerminalTransport implements TerminalTransport {
  readonly kind = 'command' as const
  readonly interactive = false

  open(options: OpenTerminalOptions): CommandTerminalSession {
    return new CommandSession({
      sandboxId: options.sandboxId,
      sink: options.sink,
      cwd: options.cwd ?? null,
      // An operator-driven terminal gets the full command budget, not the short
      // one a probe uses: `pip install` is a legitimate thing to type.
      timeoutMs: options.timeoutMs ?? 120_000,
    })
  }
}

export const commandTerminalTransport: TerminalTransport = new CommandTerminalTransport()

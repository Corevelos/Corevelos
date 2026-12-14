import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import {
  CircleAlert,
  CircleSlash,
  Eraser,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RotateCw,
  SquareTerminal,
  Zap,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import '@xterm/xterm/css/xterm.css'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { Tooltip } from '../../components/ui/tooltip'
import { tokenHexMap } from '../../lib/colour'
import { ptyTerminalTransport } from '../../lib/transport/pty'
import {
  commandTerminalTransport,
  type CommandTerminalSession,
  type TerminalSession,
  type TerminalStatus,
} from '../../lib/transport/terminal'
import { cn } from '../../lib/utils'

import { workspaceToolbarClassName } from './workspace-styles'

/**
 * The terminal.
 *
 * **Console guardrail 1 lives here.** Not one byte of guest output touches React
 * state: the xterm instance and the transport session are refs, and output goes
 * straight to `terminal.write`. Only the *connection phase* is state, and it changes
 * on connect, on drop and on exit rather than per chunk. Piping output through
 * `useState` re-renders the tree once per frame of output and locks the tab.
 *
 * Two transports, one panel. With the PTY gateway reachable, keystrokes are forwarded
 * raw and the guest's shell does the echoing, the editing and the signals. Without it
 * the panel falls back to one command per submitted line and *says so* — a narrower
 * terminal that works beats an interactive one that does not, but only if the
 * operator can tell which they have. Everything below `EditorState` is the line
 * editor that fallback needs, kept in one place precisely because the PTY path does
 * not use any of it.
 */

/**
 * The 16 ANSI slots plus the chrome, mapped onto the console's own ramps so guest
 * output that colours itself still looks like it belongs on this screen.
 */
const TERMINAL_TOKENS = {
  background: '--surface-sunken',
  foreground: '--text-secondary',
  cursor: '--color-brand-400',
  cursorAccent: '--surface-sunken',
  selectionBackground: '--surface-active',
  black: '--color-ink-900',
  red: '--color-danger-400',
  green: '--color-brand-400',
  yellow: '--color-warn-400',
  blue: '--color-info-400',
  magenta: '--color-agent-400',
  cyan: '--color-accent-300',
  white: '--color-ink-300',
  brightBlack: '--color-ink-600',
  brightRed: '--color-danger-300',
  brightGreen: '--color-brand-300',
  brightYellow: '--color-warn-300',
  brightBlue: '--color-info-300',
  brightMagenta: '--color-agent-300',
  brightCyan: '--color-accent-200',
  brightWhite: '--color-ink-100',
} as const

// Keep this as a concrete font stack instead of a CSS custom property. xterm
// measures this value for its canvas/WebGL cell grid, and unresolved CSS
// variables can make the measured glyph width disagree with the rendered one.
const TERMINAL_FONT_FAMILY =
  '"JetBrains Mono", "SFMono-Regular", "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace'

const DIM = '\x1b[2m'
const RESET = '\x1b[0m'
const CLEAR = '\x1b[2J\x1b[3J\x1b[H'

/** How many submitted lines the up-arrow can reach back through. */
const HISTORY_LIMIT = 200

type TerminalMode = 'pty' | 'command'

interface EditorState {
  buffer: string
  cursor: number
  history: string[]
  /** `-1` means "editing a fresh line", not "at the end of history". */
  historyIndex: number
  submitting: boolean
}

/**
 * Splits input into units the editor can act on.
 *
 * A paste arrives as one `onData` chunk, and an arrow key arrives as a three-byte
 * escape sequence, so neither can be handled character by character. Unrecognised
 * escape sequences are consumed rather than echoed — printing `[<24;40;1M` into the
 * line because the mouse moved would be worse than ignoring it.
 */
function tokenize(data: string): string[] {
  const tokens: string[] = []
  let index = 0

  while (index < data.length) {
    const char = data[index]!
    if (char !== '\x1b') {
      tokens.push(char)
      index += 1
      continue
    }

    const next = data[index + 1]
    if (next === '[' || next === 'O') {
      // CSI/SS3: parameters, then a final byte in @–~.
      let end = index + 2
      while (end < data.length && !/[@-~]/.test(data[end]!)) end += 1
      tokens.push(data.slice(index, Math.min(end + 1, data.length)))
      index = end + 1
      continue
    }
    tokens.push(char)
    index += 1
  }

  return tokens
}

/**
 * The pill. Glyph *and* wording carry the meaning, never the colour alone — a
 * reconnecting terminal and a dead one must be distinguishable in greyscale.
 */
function statusChrome(
  mode: TerminalMode,
  status: TerminalStatus,
  secondsLeft: number | null,
): {
  label: string
  variant: 'running' | 'pausing' | 'paused' | 'error' | 'unknown' | 'info'
  Icon: typeof SquareTerminal
  spin?: boolean
} {
  if (mode === 'command') {
    return { label: 'Command mode', variant: 'info', Icon: SquareTerminal }
  }
  switch (status.phase) {
    case 'connecting':
      return {
        label: status.attempt > 1 ? `Reconnecting (${status.attempt})` : 'Connecting',
        variant: 'pausing',
        Icon: LoaderCircle,
        spin: true,
      }
    case 'ready':
      return { label: status.reattached ? 'Reattached' : 'Interactive', variant: 'running', Icon: Zap }
    case 'waiting':
      return {
        label: secondsLeft === null ? 'Reconnecting' : `Reconnecting in ${secondsLeft}s`,
        variant: 'paused',
        Icon: RotateCw,
        spin: true,
      }
    case 'closed':
      return status.retryable
        ? { label: 'Disconnected', variant: 'unknown', Icon: CircleSlash }
        : { label: 'Unavailable', variant: 'error', Icon: CircleAlert }
  }
}

/**
 * Counts a reconnect down for the operator.
 *
 * One `setState` per second while a socket is down, and none at any other time —
 * cheap enough to be worth the difference between "Reconnecting" forever and a
 * countdown that visibly ends.
 */
function useCountdown(untilMs: number | null): number | null {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (untilMs === null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [untilMs])

  if (untilMs === null) return null
  return Math.max(0, Math.ceil((untilMs - now) / 1_000))
}

export function TerminalPanel({ sandboxId, paused }: { sandboxId: string; paused: boolean }) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const sessionRef = useRef<TerminalSession | null>(null)
  const editorRef = useRef<EditorState>({
    buffer: '',
    cursor: 0,
    history: [],
    historyIndex: -1,
    submitting: false,
  })
  /** Distinguishes "the shell is starting" from "the shell you had is gone". */
  const hadReadyRef = useRef(false)

  const [mode, setMode] = useState<TerminalMode>('pty')
  const [status, setStatus] = useState<TerminalStatus>({ phase: 'connecting', attempt: 1 })
  const [waitingUntil, setWaitingUntil] = useState<number | null>(null)
  /** Kept after the swap so the header can still say what the PTY failed on. */
  const [fallbackReason, setFallbackReason] = useState<string | null>(null)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const secondsLeft = useCountdown(waitingUntil)

  useEffect(() => {
    setMode('pty')
    setFallbackReason(null)
    setWaitingUntil(null)
  }, [sandboxId])

  useEffect(() => {
    let refitFrame: number | null = null

    const syncFullscreenState = () => {
      const panel = panelRef.current
      setIsFullscreen(panel !== null && document.fullscreenElement === panel)

      // Fullscreen changes are animated/layout transitions in some browsers. Refit
      // on the next frame so xterm and the PTY receive the final viewport size.
      if (refitFrame !== null) window.cancelAnimationFrame(refitFrame)
      refitFrame = window.requestAnimationFrame(() => {
        refitFrame = null
        const fit = fitRef.current
        const host = hostRef.current
        if (fit === null || host === null || host.clientWidth === 0 || host.clientHeight === 0) {
          return
        }
        try {
          fit.fit()
        } catch {
          /* Mid-teardown. */
        }
      })
    }

    document.addEventListener('fullscreenchange', syncFullscreenState)
    document.addEventListener('fullscreenerror', syncFullscreenState)
    syncFullscreenState()

    return () => {
      if (refitFrame !== null) window.cancelAnimationFrame(refitFrame)
      document.removeEventListener('fullscreenchange', syncFullscreenState)
      document.removeEventListener('fullscreenerror', syncFullscreenState)
    }
  }, [])

  const toggleFullscreen = async () => {
    const panel = panelRef.current
    if (panel === null) return

    try {
      if (document.fullscreenElement === panel) {
        await document.exitFullscreen()
      } else {
        await panel.requestFullscreen()
      }
    } catch {
      // Fullscreen can be rejected by browser policy or an embedded host. The
      // existing panel remains usable, so no terminal state should change here.
      setIsFullscreen(document.fullscreenElement === panel)
    }
  }

  /**
   * The xterm instance, which outlives a transport swap.
   *
   * Keyed on the sandbox alone so falling back from PTY to command mode keeps the
   * scrollback that explains *why* it fell back. Recreating the terminal there would
   * erase the one note the operator needs.
   */
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return

    const terminal = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 14,
      fontWeight: 400,
      fontWeightBold: 600,
      letterSpacing: 0,
      lineHeight: 1.25,
      scrollback: 5_000,
      allowProposedApi: true,
      theme: tokenHexMap(TERMINAL_TOKENS),
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)

    // The GPU renderer is an optimisation, not a requirement: a machine without a
    // working WebGL context still gets the DOM renderer rather than a blank panel.
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => webgl.dispose())
      terminal.loadAddon(webgl)
    } catch {
      /* DOM renderer. */
    }

    fit.fit()
    terminalRef.current = terminal
    fitRef.current = fit
    hadReadyRef.current = false
    editorRef.current = {
      buffer: '',
      cursor: 0,
      history: [],
      historyIndex: -1,
      submitting: false,
    }

    // Refit on layout changes rather than on window resize: the panel lives inside a
    // draggable split, so its size changes far more often than the window's does.
    const observer = new ResizeObserver(() => {
      if (host.clientWidth === 0 || host.clientHeight === 0) return
      try {
        fit.fit()
      } catch {
        /* Mid-teardown. */
      }
    })
    observer.observe(host)

    return () => {
      observer.disconnect()
      terminalRef.current = null
      fitRef.current = null
      terminal.dispose()
    }
  }, [sandboxId])

  /**
   * The transport session, and the keystroke wiring that differs between the two.
   *
   * Re-runs when the transport changes or the sandbox pauses, and never for a status
   * update — a reconnect that tore down the socket it was reporting on could not
   * finish reconnecting.
   */
  useEffect(() => {
    const terminal = terminalRef.current
    if (terminal === null) return

    let disposed = false
    const note = (text: string) => {
      terminalRef.current?.write(`${DIM}[ ${text} ]${RESET}\r\n`)
    }

    if (paused) {
      setStatus({
        phase: 'closed',
        reason: 'the machine is paused',
        retryable: true,
        fallbackAdvised: false,
      })
      setWaitingUntil(null)
      note('Machine paused. Resume it to open a shell.')
      return
    }

    const handleStatus = (next: TerminalStatus) => {
      if (disposed) return
      setStatus(next)
      setWaitingUntil(next.phase === 'waiting' ? Date.now() + next.delayMs : null)

      switch (next.phase) {
        case 'connecting':
          if (next.attempt === 1 && !hadReadyRef.current) note('Opening a shell...')
          break
        case 'ready':
          note(next.reattached ? `Reattached to pid ${next.pid}.` : `Shell ready (pid ${next.pid}).`)
          if (hadReadyRef.current && !next.reattached) {
            note('This is a new shell - the previous one ended with the connection.')
          }
          hadReadyRef.current = true
          break
        case 'waiting':
          note(
            `${next.reason}. Reconnecting in ${Math.max(1, Math.round(next.delayMs / 1_000))}s (attempt ${next.attempt}).`,
          )
          break
        case 'closed':
          note(`Terminal closed: ${next.reason}.`)
          if (next.fallbackAdvised) {
            note('Interactive shells are unavailable here. Falling back to one command per line.')
            setFallbackReason(next.reason)
            setMode('command')
          }
          break
      }
    }

    const session = (mode === 'pty' ? ptyTerminalTransport : commandTerminalTransport).open({
      sandboxId,
      sink: {
        // Bytes stay bytes: xterm's decoder carries a partial UTF-8 sequence across
        // frames, which a String() here would corrupt.
        write: (chunk) => terminalRef.current?.write(chunk),
      },
      onStatus: handleStatus,
      cols: terminal.cols,
      rows: terminal.rows,
    })
    sessionRef.current = session

    const listeners =
      session.transportKind === 'pty'
        ? [
            terminal.onData((chunk) => session.send(chunk)),
            terminal.onBinary((chunk) => session.sendBytes(chunk)),
            terminal.onResize(({ cols, rows }) => session.resize(cols, rows)),
          ]
        : [terminal.onData(commandEditor(terminal, session, editorRef.current, () => disposed))]

    if (session.transportKind === 'command') {
      // No status is published for this transport: there is no connection to report
      // on, and the header reads the mode rather than the phase while it is active.
      note('One command per line. No shell state carries between them.')
      drawPrompt(terminal, session, editorRef.current)
    }

    return () => {
      disposed = true
      for (const listener of listeners) listener.dispose()
      sessionRef.current = null
      session.dispose()
    }
  }, [sandboxId, mode, paused])

  const chrome = statusChrome(mode, status, secondsLeft)
  const detail =
    mode === 'command'
      ? 'One command per line'
      : status.phase === 'ready'
        ? `pid ${status.pid}`
        : status.phase === 'waiting' || status.phase === 'closed'
          ? status.reason
          : null

  const explanation =
    mode === 'command'
      ? `No interactive shell here${fallbackReason === null ? '' : ` — ${fallbackReason}`}. Each line runs as its own command, so nothing carries between them: no cd, no exports, no signals.`
      : status.phase === 'ready'
        ? 'Keystrokes go straight to the shell. Closing this panel ends it.'
        : status.phase === 'closed' && !status.retryable
          ? `${status.reason} — this will not recover on its own.`
          : null

  return (
    <div ref={panelRef} className="terminal-panel flex h-full min-h-0 flex-col bg-surface-sunken">
      <header className={cn(workspaceToolbarClassName, 'flex-nowrap')}>
        <Tooltip content={explanation}>
          <Badge variant={chrome.variant} size="sm" className="gap-1.5">
            <chrome.Icon className={cn('size-3', chrome.spin === true && 'animate-spin')} aria-hidden />
            {chrome.label}
          </Badge>
        </Tooltip>
        {detail === null ? null : (
          <span className="min-w-0 truncate text-xs text-text-muted">{detail}</span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {mode === 'command' ? (
            <Tooltip content="Ask the gateway for a real shell again.">
              <Button
                variant="ghost"
                className={toolbarControlClassName}
                size="xs"
                onClick={() => {
                  setFallbackReason(null)
                  setMode('pty')
                }}
              >
                <Zap aria-hidden />
                Try interactive
              </Button>
            </Tooltip>
          ) : (
            <Tooltip
              content={
                status.phase === 'waiting'
                  ? 'Stop waiting and reconnect now.'
                  : 'End this shell and start a new one.'
              }
            >
              <Button
                variant="ghost"
                className={toolbarControlClassName}
                size="icon-sm"
                aria-label={status.phase === 'waiting' ? 'Reconnect now' : 'Restart shell'}
                disabled={paused || status.phase === 'connecting'}
                onClick={() => {
                  const session = sessionRef.current
                  if (session?.transportKind !== 'pty') return
                  hadReadyRef.current = false
                  terminalRef.current?.write(CLEAR)
                  session.reconnect()
                }}
              >
                <RotateCw aria-hidden />
              </Button>
            </Tooltip>
          )}
          <Tooltip content="Clear the scrollback.">
            <Button
              variant="ghost"
              className={toolbarControlClassName}
              size="icon-sm"
              aria-label="Clear terminal"
              onClick={() => {
                const terminal = terminalRef.current
                if (terminal === null) return
                terminal.write(CLEAR)
                const session = sessionRef.current
                if (session?.transportKind === 'command') {
                  drawPrompt(terminal, session, editorRef.current)
                }
              }}
            >
              <Eraser aria-hidden />
            </Button>
          </Tooltip>
          <Tooltip content={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen terminal'}>
            <Button
              variant="ghost"
              className={toolbarControlClassName}
              size="icon-sm"
              aria-label={isFullscreen ? 'Exit fullscreen terminal' : 'Open terminal fullscreen'}
              aria-pressed={isFullscreen}
              onClick={() => void toggleFullscreen()}
            >
              {isFullscreen ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
            </Button>
          </Tooltip>
        </div>
      </header>

      {paused ? (
        <Alert variant="warn" className="m-2 mb-0" title="This machine is paused">
          Its memory is on disk and nothing is running. Resume it to open a shell.
        </Alert>
      ) : status.phase === 'closed' && !status.retryable ? (
        <Alert variant="danger" className="m-2 mb-0" title="The terminal cannot reconnect">
          {status.reason}. Reload the machine to check whether it is still alive.
        </Alert>
      ) : null}

      <div className="min-h-0 flex-1 overflow-hidden p-2" role="group" aria-label="Terminal">
        <div ref={hostRef} className="h-full w-full" />
      </div>
    </div>
  )
}

/**
 * Redraws the prompt line in place: back to column zero, erase, then prompt, buffer,
 * and the cursor moved back over whatever sits to its right.
 */
function drawPrompt(terminal: Terminal, session: CommandTerminalSession, state: EditorState): void {
  const trailing = state.buffer.length - state.cursor
  const back = trailing > 0 ? `\x1b[${trailing}D` : ''
  terminal.write(`\r\x1b[K${session.promptText()}${state.buffer}${back}`)
}

/**
 * The line editor the fallback transport needs, and the PTY path never touches.
 *
 * Without a tty there is nothing on the far side to echo a keystroke, remember a
 * command or interpret a control character, so the console does all three: emacs-style
 * editing, a history ring, and one `Ctrl-C` that means "abandon the request" rather
 * than "signal the process", which is the truth of what the transport can do.
 *
 * Submissions are queued rather than run as they arrive: a pasted block reaches
 * `onData` as separate characters, so its newlines would otherwise fire several
 * commands at once against a transport that can only run one.
 */
function commandEditor(
  terminal: Terminal,
  session: CommandTerminalSession,
  state: EditorState,
  isDisposed: () => boolean,
): (chunk: string) => void {
  let queue: Promise<void> = Promise.resolve()
  let queueGeneration = 0
  let lastWasReturn = false

  const enqueue = (line: string) => {
    const gen = queueGeneration
    queue = queue.then(async () => {
      if (isDisposed() || gen !== queueGeneration) return
      state.submitting = true
      try {
        await session.submit(line)
      } catch {
        /* The transport writes its own failures into the sink. */
      } finally {
        state.submitting = false
      }
      if (!isDisposed() && gen === queueGeneration) drawPrompt(terminal, session, state)
    })
  }

  const submitLine = () => {
    const line = state.buffer
    terminal.write('\r\n')
    const trimmed = line.trim()
    if (trimmed.length > 0 && state.history[state.history.length - 1] !== trimmed) {
      state.history.push(trimmed)
      if (state.history.length > HISTORY_LIMIT) state.history.shift()
    }
    state.buffer = ''
    state.cursor = 0
    state.historyIndex = -1
    enqueue(line)
  }

  /** `+1` walks towards older entries; `-1` back towards the line being typed. */
  const recall = (delta: number) => {
    if (state.history.length === 0) return
    const next = state.historyIndex + delta
    if (next < 0) {
      state.historyIndex = -1
      state.buffer = ''
      state.cursor = 0
      return
    }
    if (next >= state.history.length) return
    state.historyIndex = next
    state.buffer = state.history[state.history.length - 1 - next] ?? ''
    state.cursor = state.buffer.length
  }

  const handle = (token: string) => {
    const wasReturn = lastWasReturn
    lastWasReturn = token === '\r'

    switch (token) {
      case '\r':
        submitLine()
        return
      case '\n':
        // The second half of a CRLF paste, not a second line.
        if (!wasReturn) submitLine()
        return
      case '\x7f':
        if (state.cursor > 0) {
          state.buffer = state.buffer.slice(0, state.cursor - 1) + state.buffer.slice(state.cursor)
          state.cursor -= 1
        }
        break
      case '\x1b[3~':
        state.buffer = state.buffer.slice(0, state.cursor) + state.buffer.slice(state.cursor + 1)
        break
      case '\x03':
        // Drop any pasted lines waiting behind the current command.
        queueGeneration += 1
        if (state.submitting) {
          session.interrupt()
          terminal.write('^C\r\n')
          state.buffer = ''
          state.cursor = 0
          state.historyIndex = -1
          return
        }
        terminal.write('^C\r\n')
        state.buffer = ''
        state.cursor = 0
        state.historyIndex = -1
        break
      case '\x04':
        if (state.buffer.length === 0) {
          terminal.write(`${DIM}[ Nothing to exit - the machine outlives this panel. ]${RESET}\r\n`)
        }
        break
      case '\x0c':
        terminal.write(CLEAR)
        break
      case '\x0b':
        state.buffer = state.buffer.slice(0, state.cursor)
        break
      case '\x15':
        state.buffer = state.buffer.slice(state.cursor)
        state.cursor = 0
        break
      case '\x01':
      case '\x1b[H':
        state.cursor = 0
        break
      case '\x05':
      case '\x1b[F':
        state.cursor = state.buffer.length
        break
      case '\x1b[D':
        if (state.cursor > 0) state.cursor -= 1
        break
      case '\x1b[C':
        if (state.cursor < state.buffer.length) state.cursor += 1
        break
      case '\x1b[A':
        recall(1)
        break
      case '\x1b[B':
        recall(-1)
        break
      default: {
        // An unrecognised escape sequence is swallowed: printing `[<24;40;1M`
        // into the line because the mouse moved is worse than ignoring it.
        if (token.startsWith('\x1b')) return
        const printable = token.replace(/[\x00-\x1f\x7f]/g, '')
        if (printable.length === 0) return
        state.buffer =
          state.buffer.slice(0, state.cursor) + printable + state.buffer.slice(state.cursor)
        state.cursor += printable.length
      }
    }

    // While a command is running the guest owns the screen. Keystrokes are kept and
    // appear when the prompt returns rather than being drawn over its output.
    if (!state.submitting) drawPrompt(terminal, session, state)
  }

  return (chunk: string) => {
    for (const token of tokenize(chunk)) handle(token)
  }
}

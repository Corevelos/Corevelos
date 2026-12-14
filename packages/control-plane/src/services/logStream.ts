/**
 * The pusher behind the SSE streams: per-sandbox watchers that poll upstream
 * and diff, so many subscribers share one upstream read.
 *
 * Upstream has no push — CubeAPI's log route is a read, and envd hands a
 * background command's output to whoever started it — so a "stream" is this
 * service re-reading on an interval and emitting only what changed. Two
 * consequences shape the design:
 *
 * - **One watcher per sandbox, ref-counted.** The console, an SDK caller and
 *   a `curl` against the same sandbox must not triple the upstream load;
 *   the first subscriber starts the poller and the last one out stops it.
 * - **The diff must be exact, not heuristic.** Logs are append-only, so new
 *   lines are `entries.slice(lastCount)`. The retained output tail is
 *   front-clipped when it overflows, but `droppedChars` is cumulative — the
 *   clip count since the last frame is `newDropped - oldDropped`, and the
 *   surviving overlap is the old tail from that offset, so the append is the
 *   suffix beyond it. A viewer that concatenates every `append` after a
 *   `snapshot` reproduces the tail exactly, with a `dropped` frame marking
 *   each gap.
 *
 * Watchers die on their terminal event (`gone` for a killed sandbox, `exit`
 * for a finished process) and never come back — same rule as the REST
 * surface, where both are 404s afterwards. Transient upstream failures are
 * *not* terminal: the watcher logs and keeps polling, because a stream that
 * dies on one flaky upstream read is worse than one that pauses a tick.
 */
import type { FastifyBaseLogger } from 'fastify'

import type {
  LogLevel,
  LogStreamEvent,
  ProcessOutputStreamEvent,
  SandboxLogEntry,
} from '@corevelos/contract'

import type { CubeApiClient, CubeSandboxLogEntry } from './cubeApiClient.js'
import type { SandboxDriver } from './sandboxDriver.js'

/** Severities the contract admits; anything else upstream stays unlabelled. */
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error'])

function toLogEntry(entry: CubeSandboxLogEntry): SandboxLogEntry {
  const level = entry.level as LogLevel | null | undefined
  const fields = entry.fields ?? undefined
  return {
    timestamp: entry.timestamp,
    message: entry.message,
    ...(level != null && LOG_LEVELS.has(level) ? { level } : {}),
    ...(fields !== undefined && Object.keys(fields).length > 0 ? { fields } : {}),
  }
}

/** Is `error` upstream saying the thing is gone (as opposed to merely failing)? */
function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    'statusCode' in error &&
    (error as { statusCode?: unknown }).statusCode === 404
  )
}

/**
 * The app-scoped registry of watchers. Constructed once in the services
 * plugin with the same cube client and driver the REST surface uses, so a
 * stream and a read see the same upstream.
 */
export class LogStreamHub {
  readonly #cube: CubeApiClient
  readonly #driver: SandboxDriver
  readonly #pollMs: number
  readonly #log: FastifyBaseLogger
  readonly #logWatchers = new Map<string, SandboxLogWatcher>()
  readonly #outputWatchers = new Map<string, ProcessOutputWatcher>()
  #closed = false

  constructor(options: {
    cubeApi: CubeApiClient
    driver: SandboxDriver
    pollMs: number
    logger: FastifyBaseLogger
  }) {
    this.#cube = options.cubeApi
    this.#driver = options.driver
    this.#pollMs = options.pollMs
    this.#log = options.logger
  }

  /**
   * Open (or join) the log watcher for a sandbox. The listener fires a
   * `snapshot` first — immediately when the record is already warm, after
   * the first poll otherwise — then one `log` per new line and `gone` last.
   * `close()` leaves the watcher; the last one out stops the polling.
   */
  watchLogs(sandboxId: string, limit: number, listener: (event: LogStreamEvent) => void): LogFeed {
    let watcher = this.#logWatchers.get(sandboxId)
    if (watcher === undefined || watcher.terminal) {
      watcher = new SandboxLogWatcher(this.#cube, sandboxId, this.#pollMs, this.#log, () =>
        this.#logWatchers.delete(sandboxId),
      )
      this.#logWatchers.set(sandboxId, watcher)
    }
    return watcher.subscribe(limit, listener)
  }

  /**
   * Open (or join) the output watcher for one background process. `snapshot`,
   * then `append`/`dropped`, then `exit` last.
   */
  watchOutput(
    sandboxId: string,
    pid: number,
    listener: (event: ProcessOutputStreamEvent) => void,
  ): LogFeed {
    const key = `${sandboxId}:${pid}`
    let watcher = this.#outputWatchers.get(key)
    if (watcher === undefined || watcher.terminal) {
      watcher = new ProcessOutputWatcher(this.#driver, sandboxId, pid, this.#pollMs, this.#log, () =>
        this.#outputWatchers.delete(key),
      )
      this.#outputWatchers.set(key, watcher)
    }
    return watcher.subscribe(listener)
  }

  /** Ends every watcher. Registered on app close so shutdown cannot hang on one. */
  close(): void {
    this.#closed = true
    for (const watcher of this.#logWatchers.values()) watcher.stop()
    for (const watcher of this.#outputWatchers.values()) watcher.stop()
    this.#logWatchers.clear()
    this.#outputWatchers.clear()
  }

  get closed(): boolean {
    return this.#closed
  }
}

/** What a subscriber holds: a way to leave. */
export interface LogFeed {
  /** Stops delivering events to this subscriber; the last one out stops the watcher. */
  close(): void
}

/** Shared polling machinery: ref-counted subscribers, one unref'd timer, terminal-once. */
abstract class Watcher<Event> {
  private readonly subscribers = new Set<(event: Event) => void>()
  private timer: NodeJS.Timeout | null = null
  protected polling = false
  #terminal = false

  constructor(
    protected readonly pollMs: number,
    protected readonly log: FastifyBaseLogger,
    private readonly onIdle: () => void,
  ) {}

  get terminal(): boolean {
    return this.#terminal
  }

  protected get subscriberCount(): number {
    return this.subscribers.size
  }

  /** Subscribers as they stand right now, for per-subscriber (not broadcast) delivery. */
  protected listSubscribers(): ReadonlyArray<(event: Event) => void> {
    return [...this.subscribers]
  }

  /** Fire at every subscriber. A throwing listener loses the event, not the watcher. */
  protected emit(event: Event): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event)
      } catch {
        // Nothing a listener can throw is worth failing a poll over.
      }
    }
  }

  /** Emit to every subscriber, then end: the terminal event is always the last delivery. */
  protected end(event: Event): void {
    if (this.#terminal) return
    this.#terminal = true
    this.stopTimer()
    this.emit(event)
    this.subscribers.clear()
    this.onIdle()
  }

  protected stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  /** Start polling if we are not already; the first tick runs immediately. */
  protected ensurePolling(): void {
    if (this.timer !== null || this.#terminal) return
    // `unref` so an open stream never holds the process open on shutdown;
    // `close()` on the hub still ends every watcher explicitly.
    this.timer = setInterval(() => void this.poll(), this.pollMs)
    this.timer.unref()
    void this.poll()
  }

  protected addSubscriber(listener: (event: Event) => void): void {
    this.subscribers.add(listener)
    this.ensurePolling()
  }

  protected removeSubscriber(listener: (event: Event) => void): void {
    this.subscribers.delete(listener)
    if (this.subscribers.size === 0 && !this.#terminal) {
      this.stopTimer()
      this.onIdle()
    }
  }

  /** One read-and-diff. Errors are contained per the class doc. */
  protected abstract poll(): Promise<void>

  stop(): void {
    this.stopTimer()
    this.subscribers.clear()
    this.#terminal = true
    this.onIdle()
  }
}

class SandboxLogWatcher extends Watcher<LogStreamEvent> {
  /** The record as last seen, oldest first. Logs are append-only upstream. */
  private entries: SandboxLogEntry[] | null = null
  /** Each subscriber's snapshot window, kept because a resnapshot needs it too. */
  private readonly limits = new Map<(event: LogStreamEvent) => void, number>()

  constructor(
    private readonly cube: CubeApiClient,
    private readonly sandboxId: string,
    pollMs: number,
    log: FastifyBaseLogger,
    onIdle: () => void,
  ) {
    super(pollMs, log, onIdle)
  }

  subscribe(limit: number, listener: (event: LogStreamEvent) => void): LogFeed {
    this.limits.set(listener, limit)
    this.addSubscriber(listener)
    // A warm record answers synchronously; a cold one answers when the first
    // poll lands, in `poll`. Either way the snapshot is the first event.
    if (this.entries !== null) this.snapshotAt(listener)
    return { close: () => this.unsubscribe(listener) }
  }

  private unsubscribe(listener: (event: LogStreamEvent) => void): void {
    this.limits.delete(listener)
    this.removeSubscriber(listener)
  }

  /** One subscriber's opening window, from the cache. */
  private snapshotAt(listener: (event: LogStreamEvent) => void): void {
    const entries = this.entries
    const limit = this.limits.get(listener)
    if (entries === null || limit === undefined) return
    const total = entries.length
    const window = total > limit ? entries.slice(total - limit) : entries
    try {
      listener({ type: 'snapshot', logs: window, total, truncated: window.length < total })
    } catch (error) {
      this.log.warn({ err: error, sandboxId: this.sandboxId }, 'log stream snapshot listener threw')
    }
  }

  async poll(): Promise<void> {
    if (this.polling || this.terminal || this.subscriberCount === 0) return
    this.polling = true
    try {
      const { logs } = await this.cube.getSandboxLogs(this.sandboxId)
      const mapped = logs.map(toLogEntry)
      const previous = this.entries
      this.entries = mapped
      if (previous === null) {
        // The first read: every live subscriber is cold, so each gets its own
        // window of the same record.
        for (const listener of this.limits.keys()) this.snapshotAt(listener)
        return
      }
      if (mapped.length < previous.length) {
        // The record shrank — upstream restarted, say. A fresh snapshot is the
        // honest answer; a diff would pretend nothing happened.
        this.log.warn({ sandboxId: this.sandboxId }, 'sandbox log record shrank; resnapshotting')
        for (const listener of this.limits.keys()) this.snapshotAt(listener)
        return
      }
      for (const entry of mapped.slice(previous.length)) {
        this.emit({ type: 'log', entry })
      }
    } catch (error) {
      if (isNotFound(error)) {
        this.end({ type: 'gone' })
        return
      }
      // Transient: keep the stream open and try again on the next tick.
      this.log.warn({ err: error, sandboxId: this.sandboxId }, 'log stream poll failed')
    } finally {
      this.polling = false
    }
  }
}

/** The retained tail as one poll saw it. */
interface TailState {
  stdout: string
  stderr: string
  droppedChars: number
  droppedStdoutChars?: number
  droppedStderrChars?: number
  running: boolean
}

class ProcessOutputWatcher extends Watcher<ProcessOutputStreamEvent> {
  private last: TailState | null = null

  constructor(
    private readonly driver: SandboxDriver,
    private readonly sandboxId: string,
    private readonly pid: number,
    pollMs: number,
    log: FastifyBaseLogger,
    onIdle: () => void,
  ) {
    super(pollMs, log, onIdle)
  }

  subscribe(listener: (event: ProcessOutputStreamEvent) => void): LogFeed {
    this.addSubscriber(listener)
    if (this.last !== null) this.snapshotAt(listener, this.last)
    return { close: () => this.removeSubscriber(listener) }
  }

  private snapshotAt(listener: (event: ProcessOutputStreamEvent) => void, state: TailState): void {
    try {
      listener({
        type: 'snapshot',
        output: {
          pid: this.pid,
          running: state.running,
          stdout: state.stdout,
          stderr: state.stderr,
          truncated: state.droppedChars > 0,
          droppedChars: state.droppedChars,
        },
      })
    } catch (error) {
      this.log.warn({ err: error, sandboxId: this.sandboxId, pid: this.pid }, 'output stream snapshot listener threw')
    }
  }

  async poll(): Promise<void> {
    if (this.polling || this.terminal || this.subscriberCount === 0) return
    this.polling = true
    try {
      const output = await this.driver.processOutput(this.sandboxId, this.pid)
      if (output === undefined) {
        // The driver never tracked this pid, or the sandbox is gone. The REST
        // route would 404; the stream says so and ends.
        this.end({ type: 'exit', error: 'the process is not being tracked by this control plane' })
        return
      }

      const previous = this.last
      const next: TailState = {
        stdout: output.stdout,
        stderr: output.stderr,
        droppedChars: output.droppedChars,
        ...(output.droppedStdoutChars === undefined ? {} : { droppedStdoutChars: output.droppedStdoutChars }),
        ...(output.droppedStderrChars === undefined ? {} : { droppedStderrChars: output.droppedStderrChars }),
        running: output.running,
      }
      this.last = next

      if (previous === null) {
        for (const listener of this.listSubscribers()) this.snapshotAt(listener, next)
      } else {
        this.diff(previous, next)
      }

      if (!output.running) {
        this.end({
          type: 'exit',
          ...(output.exitCode === undefined ? {} : { exitCode: output.exitCode }),
          ...(output.error === undefined ? {} : { error: output.error }),
        })
      }
    } catch (error) {
      if (isNotFound(error)) {
        this.end({ type: 'exit', error: 'the sandbox is gone' })
        return
      }
      this.log.warn(
        { err: error, sandboxId: this.sandboxId, pid: this.pid },
        'output stream poll failed',
      )
    } finally {
      this.polling = false
    }
  }

  /** The exact diff — uses per-stream clip deltas so stdout overflow never duplicates stderr. */
  private diff(
    previous: TailState,
    next: TailState,
  ): void {
    const clipped = next.droppedChars - previous.droppedChars
    if (clipped < 0) {
      this.resnapshot(next)
      return
    }

    const hasPerStream =
      previous.droppedStdoutChars !== undefined &&
      previous.droppedStderrChars !== undefined &&
      next.droppedStdoutChars !== undefined &&
      next.droppedStderrChars !== undefined

    const streamClips: Record<'stdout' | 'stderr', number> = hasPerStream
      ? {
          stdout: next.droppedStdoutChars! - previous.droppedStdoutChars!,
          stderr: next.droppedStderrChars! - previous.droppedStderrChars!,
        }
      : {
          // Legacy driver without per-stream clip counters: if only one stream changed,
          // attribute the clip to it; otherwise check both cleanly before emitting anything.
          stdout: next.stdout === previous.stdout ? 0 : clipped,
          stderr: next.stderr === previous.stderr ? 0 : clipped,
        }

    if (streamClips.stdout < 0 || streamClips.stderr < 0) {
      this.resnapshot(next)
      return
    }

    const appends: Array<{ stream: 'stdout' | 'stderr'; chunk: string }> = []
    for (const stream of ['stdout', 'stderr'] as const) {
      const before = previous[stream]
      const after = next[stream]
      const streamClip = streamClips[stream]
      const skip = Math.min(streamClip, before.length)
      const survivor = before.slice(skip)
      if (!after.startsWith(survivor)) {
        // Not explainable as clip-plus-append: resnapshot BEFORE emitting any partial events.
        this.resnapshot(next)
        return
      }
      const chunk = after.slice(survivor.length)
      if (chunk.length > 0) appends.push({ stream, chunk })
    }

    if (clipped > 0) this.emit({ type: 'dropped', chars: clipped })
    for (const { stream, chunk } of appends) {
      this.emit({ type: 'append', stream, chunk })
    }
  }

  private resnapshot(next: TailState): void {
    for (const listener of this.listSubscribers()) this.snapshotAt(listener, next)
  }
}

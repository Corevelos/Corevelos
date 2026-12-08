/**
 * Two rules that only make sense together: never bill a sandbox nobody could use,
 * and never leave one running.
 *
 * The outage that motivates both looked like this. CubeAPI accepted every create and
 * reported every sandbox healthy. Inside the VM `envd` was fine too. But the name
 * `<port>-<sandboxId>.<domain>` resolved nowhere, so no exec, file or PTY call could
 * reach the guest. Upstream was green, the control plane was green, and the product
 * was completely broken — and every one of those sandboxes would have run for its full
 * idle timeout and been billed for hardware the customer could not touch.
 *
 * Billing for that is indefensible. Silently discarding usage is also indefensible: it
 * is the one direction of error a metering system must never make easy. So the rule is
 * deliberately narrow and has to be *earned* — a sandbox's meters are voided only when
 * all four of these hold:
 *
 *   1. no guest call to it has *ever* succeeded through this process,
 *   2. it is older than the grace window, so a pre-warmed pool is not mistaken for a
 *      broken one,
 *   3. upstream still reports it `running` — a sandbox that merely expired or paused is
 *      an ordinary lifecycle end and is billed normally, and
 *   4. a live probe of its guest path fails *right now*.
 *
 * Point 4 is what makes this safe. Absence of traffic is not evidence of breakage: the
 * legitimate "create fifty, use them in ten minutes" pattern produces exactly the same
 * signature, and killing that pool would be far worse than the bug this fixes. So a
 * quiet sandbox is probed, and a quiet sandbox that answers is left alone — the probe
 * itself counts as contact, so it is never probed again.
 *
 * *Answers* is the operative word. A guest that replies "no such directory" is a
 * working guest, so what counts against a sandbox is not a failed probe but an
 * unambiguous failure to reach it at all — see `probeVerdict`, which is where the
 * safety margin of the whole mechanism lives.
 */
import { AppError } from '../errors.js'
import type { SandboxDriver } from './sandboxDriver.js'

/**
 * The driver calls that prove a customer could reach the guest.
 *
 * Enumerated rather than derived, and deliberately conservative: every method here goes
 * through CubeProxy to `envd` inside the VM. Control-plane calls (`create`, `getInfo`,
 * `kill`, `setTimeout`, `list`) are absent because CubeAPI answers those from outside
 * the VM — they were all succeeding throughout the outage. `getMetrics` is absent for
 * the same reason. A method missing from this list only costs one needless probe; a
 * control-plane method wrongly *added* to it would defeat the whole check.
 */
export const GUEST_METHODS: readonly (keyof SandboxDriver)[] = [
  'runCommand',
  'runCode',
  'writeFile',
  'readFile',
  'writeFileBytes',
  'readFileBytes',
  'listFiles',
  'statFile',
  'fileExists',
  'makeDir',
  'moveFile',
  'removeFile',
  'startCommand',
  'listProcesses',
  'processOutput',
  'killProcess',
  'sendStdin',
  'openPty',
]

/**
 * Wraps a driver so every *successful* guest call is witnessed.
 *
 * One seam instead of a line in each of sixteen service methods: the set of calls that
 * count as contact is then a single list that cannot drift from the code that acts on
 * it, and a new guest method is covered by adding its name above.
 *
 * Only resolution counts. A rejected call is exactly the case the reaper is looking
 * for, and recording contact on a `fetch failed` would make the check self-defeating.
 */
export function witnessGuestContact(
  driver: SandboxDriver,
  note: (sandboxId: string) => void,
): SandboxDriver {
  const guest = new Set<string>(GUEST_METHODS as readonly string[])
  return new Proxy(driver, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      const watched = guest.has(String(property))
      // Every method is re-bound to the target, not just the watched ones. A method
      // invoked with the proxy as its receiver would fail outright on a driver that
      // uses native `#private` fields, and a transport wrapper must not constrain how
      // the thing it wraps is written.
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args)
        const sandboxId = args[0]
        if (!watched || !(result instanceof Promise) || typeof sandboxId !== 'string') {
          return result
        }
        return result.then((resolved) => {
          note(sandboxId)
          return resolved
        })
      }
    },
  })
}

/** What one sweep did, for the log line and for an operator endpoint later. */
/** What a failed probe proves. */
export type ProbeVerdict =
  /** The far end responded, even if it responded with a refusal. */
  | 'answered'
  /** The request never got to the guest. The only verdict that licenses a kill. */
  | 'unreachable'
  /** The sandbox stopped existing between the state read and the probe. */
  | 'gone'
  /** Could not be classified, so it decides nothing. */
  | 'unknown'

/**
 * Classifies a probe failure. This is the safety margin of the reaper: exactly one
 * of the four verdicts allows a sandbox to be destroyed.
 *
 * The distinction that matters is between a request that never arrived and a request
 * that arrived and was refused. A guest answering `no such directory` is a healthy
 * guest, and no sandbox may ever be destroyed over the contents of its filesystem —
 * so every sub-500 `AppError` spares it. `upstream_unavailable` is the one code the
 * driver raises for "the hop to the guest agent failed", which is precisely the
 * outage, and it is the only code treated as evidence.
 *
 * The same code can also mean CubeAPI itself went away between the state read and
 * the probe. That is not dangerous here, because a void requires a *confirmed* kill:
 * if CubeAPI is unreachable the kill fails too, and the sweep leaves the sandbox
 * alone rather than voiding it. Anything else — a timeout, a 502, a plain `Error`
 * from the deadline — is `unknown` on purpose. Guessing wrong costs a customer their
 * sandbox; guessing "unknown" costs one more probe on the next sweep.
 */
export function probeVerdict(error: unknown): ProbeVerdict {
  if (!(error instanceof AppError)) return 'unknown'
  switch (error.code) {
    case 'upstream_unavailable':
      return 'unreachable'
    case 'sandbox_not_found':
      return 'gone'
    default:
      return error.statusCode < 500 ? 'answered' : 'unknown'
  }
}

export interface OrphanSweepResult {
  /** Sandboxes examined: tracked, never contacted, past the grace window. */
  examined: number
  /** Probed and found reachable — idle, not broken. Left alone. */
  reachable: number
  /** Proved unreachable, killed, and their meters voided. */
  reaped: number
  /** Gone or paused upstream: an ordinary lifecycle end, billed normally. */
  skipped: number
  /** The sweep could not reach upstream to decide. Nothing was killed. */
  undecided: number
}

export interface OrphanReaperOptions {
  /** Runs one sweep. Must never throw — a reaper that dies stops protecting anything. */
  sweep: () => Promise<OrphanSweepResult>
  intervalMs: number
  logger: { info(obj: object, msg: string): void; error(obj: object, msg: string): void }
}

/**
 * Drives `sweep` on an interval until stopped.
 *
 * Composed outside the service, like the canary, so building an app for a route test
 * starts no background work. The timer is `unref`ed: a sweep must never be the reason a
 * process refuses to exit, and it must never outlive the shutdown that kills the very
 * sandboxes it is inspecting.
 */
export function startOrphanReaper(options: OrphanReaperOptions): () => void {
  let timer: NodeJS.Timeout | undefined
  let stopped = false

  const run = async (): Promise<void> => {
    try {
      const result = await options.sweep()
      // Silent unless something was examined: a sweep over a healthy fleet is the
      // normal case and does not need a log line every interval.
      if (result.examined > 0) options.logger.info({ ...result }, 'orphan sweep')
    } catch (error) {
      options.logger.error({ err: error }, 'orphan sweep failed — nothing was reaped')
    } finally {
      if (!stopped) {
        timer = setTimeout(() => void run(), options.intervalMs)
        timer.unref()
      }
    }
  }

  timer = setTimeout(() => void run(), options.intervalMs)
  timer.unref()

  return () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
}

/**
 * Bounds one guest call so a hung probe cannot stall a sweep.
 *
 * The timer is cleared on the winning path, which matters: a rejection left on the
 * losing branch of a race has nobody to handle it, and an unhandled rejection in this
 * process is fatal. A safety net must not be able to take the service down.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

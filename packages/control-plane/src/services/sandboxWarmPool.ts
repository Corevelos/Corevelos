import { randomBytes } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import type { DriverSandboxInfo, SandboxDriver } from './sandboxDriver.js'

/**
 * Upstream Cube metadata markers identifying a virgin, pre-warmed pool MicroVM.
 *
 * Security & billing invariants:
 * - A warm-pool VM is created strictly from the read-only template and has NEVER
 *   been assigned to any customer or executed untrusted code.
 * - `claim()` pops an entry synchronously and atomically; a claimed VM is NEVER
 *   returned to the pool and is permanently destroyed on kill.
 * - Unclaimed warm-pool VMs carry no `corevelos.owner` / `corevelos.subject`
 *   metadata and no `sandbox_exposure` row, so billing reconcilers exempt them
 *   until a customer claims one and persists a `claimedFromWarmPool: true` row.
 */
export const WARM_POOL_METADATA_KEY = 'corevelos.warm_pool'
export const WARM_POOL_EPOCH_METADATA_KEY = 'corevelos.warm_pool.epoch'
export const WARM_POOL_SYSTEM_METADATA_KEY = 'corevelos.system'
export const WARM_POOL_SYSTEM_METADATA_VALUE = 'warm_pool'

const DEFAULT_MAX_IDLE_MS = 12 * 60_000
const DEFAULT_POOL_TIMEOUT_SECONDS = 1_800
const MAINTENANCE_INTERVAL_MS = 60_000
const MAX_CONCURRENT_FILLS = 2
const STALE_REAP_SCHEDULE_FLOOR_MS = 1_000

interface PooledSandbox {
  info: DriverSandboxInfo
  autoPause: boolean
  warmedAt: number
}

export interface SandboxWarmPoolOptions {
  driver: SandboxDriver
  templateId: string
  /** Total target number of virgin idle VMs to keep warm (0 disables the pool). */
  size: number
  /** Platform default `autoPause` disposition (receives majority of pool slots). */
  defaultAutoPause: boolean
  /**
   * Optional exact CPU ceiling (millicores) for every pre-warmed VM. Must be
   * paired with `memoryMib`; unset inherits the template baseline. When set,
   * the pool only serves creates whose resolved effective CPU/memory match
   * this ceiling exactly, so a caller never receives a differently sized VM.
   */
  cpuMilli?: number
  /** Optional exact memory ceiling (MiB) for every pre-warmed VM; must be paired with `cpuMilli`. */
  memoryMib?: number
  /** Max idle lifetime before an unclaimed pool VM is rotated (defaults to 12m). */
  maxIdleMs?: number
  /**
   * Minimum age a prior-boot warm-pool VM must reach before the startup sweep
   * destroys it (defaults to maxIdleMs + two maintenance intervals). A rolling
   * deploy briefly overlaps the still-serving previous instance, whose ready
   * entries are younger than this grace and must not be reaped out from under it.
   */
  staleReapGraceMs?: number
  /** Upstream Cube timeout applied to idle pool VMs (defaults to 30m). */
  poolTimeoutSeconds?: number
  /** Optional hook returning currently claimed sandbox IDs so startup sweep never touches them. */
  getClaimedSandboxIds?: () => Promise<Set<string>>
  logger?: FastifyBaseLogger
  now?: () => number
}

export interface SandboxWarmPoolStats {
  enabled: boolean
  templateId: string
  targetSize: number
  ready: number
  inFlight: number
  cpuMilli?: number
  memoryMib?: number
}

export class SandboxWarmPool {
  private readonly driver: SandboxDriver
  private readonly templateId: string
  private readonly targetByAutoPause: { true: number; false: number }
  private readonly maxIdleMs: number
  private readonly staleReapGraceMs: number
  private readonly poolTimeoutSeconds: number
  private readonly cpuMilli?: number
  private readonly memoryMib?: number
  private readonly getClaimedSandboxIds?: () => Promise<Set<string>>
  private readonly logger?: FastifyBaseLogger
  private readonly now: () => number
  private readonly epoch = randomBytes(6).toString('hex')

  private readonly ready: { true: PooledSandbox[]; false: PooledSandbox[] } = { true: [], false: [] }
  private readonly inFlight: { true: number; false: number } = { true: 0, false: 0 }
  private readonly inFlightPromises = new Set<Promise<void>>()

  private started = false
  private stopped = false
  private backoffMs = 0
  private retryTimer?: ReturnType<typeof setTimeout>
  private maintenanceTimer?: ReturnType<typeof setInterval>
  private staleReapTimer?: ReturnType<typeof setTimeout>

  constructor(options: SandboxWarmPoolOptions) {
    this.driver = options.driver
    this.templateId = options.templateId
    this.maxIdleMs = Math.max(30_000, options.maxIdleMs ?? DEFAULT_MAX_IDLE_MS)
    this.staleReapGraceMs = Math.max(
      0,
      options.staleReapGraceMs ?? this.maxIdleMs + 2 * MAINTENANCE_INTERVAL_MS,
    )
    this.poolTimeoutSeconds = Math.max(120, options.poolTimeoutSeconds ?? DEFAULT_POOL_TIMEOUT_SECONDS)
    if ((options.cpuMilli === undefined) !== (options.memoryMib === undefined)) {
      throw new Error('SandboxWarmPool requires cpuMilli and memoryMib to be configured together')
    }
    if (options.cpuMilli !== undefined) {
      if (!Number.isInteger(options.cpuMilli) || options.cpuMilli <= 0) {
        throw new Error('SandboxWarmPool cpuMilli must be a positive integer')
      }
      this.cpuMilli = options.cpuMilli
    }
    if (options.memoryMib !== undefined) {
      if (!Number.isInteger(options.memoryMib) || options.memoryMib <= 0) {
        throw new Error('SandboxWarmPool memoryMib must be a positive integer')
      }
      this.memoryMib = options.memoryMib
    }
    if (options.getClaimedSandboxIds !== undefined) this.getClaimedSandboxIds = options.getClaimedSandboxIds
    if (options.logger !== undefined) this.logger = options.logger
    this.now = options.now ?? (() => Date.now())

    const total = Math.max(0, Math.floor(options.size))
    if (total === 0) {
      this.targetByAutoPause = { true: 0, false: 0 }
    } else if (total <= 2) {
      this.targetByAutoPause = options.defaultAutoPause
        ? { true: total, false: 0 }
        : { true: 0, false: total }
    } else {
      const primary = Math.ceil((total * 2) / 3)
      const secondary = total - primary
      this.targetByAutoPause = options.defaultAutoPause
        ? { true: primary, false: secondary }
        : { true: secondary, false: primary }
    }
  }

  get enabled(): boolean {
    return this.targetByAutoPause.true + this.targetByAutoPause.false > 0
  }

  /** Configured exact VM ceiling, or undefined when the pool inherits the template baseline. */
  get targetResources(): { cpuMilli: number; memoryMib: number } | undefined {
    if (this.cpuMilli === undefined || this.memoryMib === undefined) return undefined
    return { cpuMilli: this.cpuMilli, memoryMib: this.memoryMib }
  }

  stats(): SandboxWarmPoolStats {
    return {
      enabled: this.enabled,
      templateId: this.templateId,
      targetSize: this.targetByAutoPause.true + this.targetByAutoPause.false,
      ready: this.ready.true.length + this.ready.false.length,
      inFlight: this.inFlight.true + this.inFlight.false,
      ...(this.cpuMilli === undefined ? {} : { cpuMilli: this.cpuMilli }),
      ...(this.memoryMib === undefined ? {} : { memoryMib: this.memoryMib }),
    }
  }

  /** Begin background replenishment and sweep stale unclaimed pool VMs from prior boots. */
  start(): void {
    if (!this.enabled || this.started || this.stopped) return
    this.started = true
    void this.reapStaleOnStartup()
      .catch((err) => this.logger?.warn({ err }, 'warm pool startup sweep failed'))
      .finally(() => {
        if (!this.stopped) this.replenish()
      })
    this.maintenanceTimer = setInterval(() => {
      this.evictExpired()
      this.replenish()
    }, MAINTENANCE_INTERVAL_MS)
    this.maintenanceTimer.unref()
  }

  /**
   * Synchronously claims a virgin pre-warmed VM matching
   * `(templateId, autoPause, resolved effective cpuMilli/memoryMib)`.
   * Returns `undefined` on miss so caller seamlessly falls back to cold boot.
   */
  claim(
    templateId: string,
    autoPause: boolean,
    resources?: { cpuMilli?: number; memoryMib?: number },
  ): DriverSandboxInfo | undefined {
    if (!this.enabled || this.stopped || templateId !== this.templateId) return undefined
    const target = this.targetResources
    if (
      target !== undefined &&
      (resources?.cpuMilli !== target.cpuMilli || resources?.memoryMib !== target.memoryMib)
    ) {
      return undefined
    }
    const key = autoPause ? 'true' : 'false'
    const bucket = this.ready[key]
    const current = this.now()
    while (bucket.length > 0) {
      const entry = bucket.shift()!
      if (current - entry.warmedAt >= this.maxIdleMs) {
        void this.killQuietly(entry.info.sandboxId, 'expired_on_claim')
        continue
      }
      this.replenish()
      return entry.info
    }
    this.replenish()
    return undefined
  }

  /** Immediately triggers background fill up to configured target counts. */
  replenish(): void {
    if (!this.enabled || this.stopped || this.retryTimer) return
    const totalInFlight = this.inFlight.true + this.inFlight.false
    let budget = MAX_CONCURRENT_FILLS - totalInFlight
    if (budget <= 0) return

    for (const autoPause of [true, false] as const) {
      const key = autoPause ? 'true' : 'false'
      const target = this.targetByAutoPause[key]
      while (budget > 0 && this.ready[key].length + this.inFlight[key] < target) {
        budget -= 1
        this.launchOne(autoPause)
      }
    }
  }

  private launchOne(autoPause: boolean): void {
    const key = autoPause ? 'true' : 'false'
    this.inFlight[key] += 1
    const task = (async () => {
      try {
        const info = await this.driver.create({
          template: this.templateId,
          ...(this.cpuMilli === undefined ? {} : { cpu: this.cpuMilli }),
          ...(this.memoryMib === undefined ? {} : { memory: this.memoryMib }),
          timeoutMs: this.poolTimeoutSeconds * 1000,
          exposure: 'restricted',
          autoPause,
          metadata: {
            [WARM_POOL_METADATA_KEY]: 'true',
            [WARM_POOL_EPOCH_METADATA_KEY]: this.epoch,
            [WARM_POOL_SYSTEM_METADATA_KEY]: WARM_POOL_SYSTEM_METADATA_VALUE,
          },
        })
        if (this.stopped) {
          await this.killQuietly(info.sandboxId, 'stopped_during_boot')
          return
        }
        if (!this.matchesConfiguredResources(info)) {
          await this.killQuietly(info.sandboxId, 'resource_mismatch')
          throw new Error(
            `warm-pool VM ${info.sandboxId} reported cpuMilli=${info.cpuMilli ?? 'unset'} ` +
              `cpuCount=${info.cpuCount ?? 'unset'} memoryMB=${info.memoryMB ?? 'unset'}, ` +
              `expected cpuMilli=${this.cpuMilli} memoryMib=${this.memoryMib}`,
          )
        }
        this.backoffMs = 0
        if (this.ready[key].length >= this.targetByAutoPause[key]) {
          await this.killQuietly(info.sandboxId, 'bucket_full')
          return
        }
        this.ready[key].push({ info, autoPause, warmedAt: this.now() })
      } catch (err) {
        if (!this.stopped) {
          this.backoffMs = this.backoffMs === 0 ? 1_000 : Math.min(60_000, this.backoffMs * 2)
          this.logger?.warn({ err, templateId: this.templateId, autoPause, backoffMs: this.backoffMs }, 'warm pool fill failed; backing off')
          if (!this.retryTimer) {
            this.retryTimer = setTimeout(() => {
              this.retryTimer = undefined
              this.replenish()
            }, this.backoffMs)
            this.retryTimer.unref()
          }
        }
      } finally {
        this.inFlight[key] = Math.max(0, this.inFlight[key] - 1)
      }
    })()

    this.inFlightPromises.add(task)
    void task.finally(() => {
      this.inFlightPromises.delete(task)
      if (!this.stopped && this.backoffMs === 0) {
        this.replenish()
      }
    })
  }

  private matchesConfiguredResources(info: DriverSandboxInfo): boolean {
    const target = this.targetResources
    if (target === undefined) return true
    const observedCpuMilli = info.cpuMilli ?? (info.cpuCount === undefined ? undefined : info.cpuCount * 1_000)
    return observedCpuMilli === target.cpuMilli && info.memoryMB === target.memoryMib
  }

  private evictExpired(): void {
    const current = this.now()
    for (const key of ['true', 'false'] as const) {
      const bucket = this.ready[key]
      const kept: PooledSandbox[] = []
      for (const entry of bucket) {
        if (current - entry.warmedAt >= this.maxIdleMs) {
          void this.killQuietly(entry.info.sandboxId, 'idle_ttl_rotation')
        } else {
          kept.push(entry)
        }
      }
      this.ready[key] = kept
    }
  }

  private async reapStaleOnStartup(): Promise<void> {
    const [inventory, claimed] = await Promise.all([
      this.driver.list(),
      this.getClaimedSandboxIds ? this.getClaimedSandboxIds() : Promise.resolve(new Set<string>()),
    ])
    const now = this.now()
    const stale: DriverSandboxInfo[] = []
    let nextReapAt: number | undefined
    for (const sb of inventory) {
      if (
        sb.metadata[WARM_POOL_METADATA_KEY] !== 'true' ||
        sb.metadata[WARM_POOL_EPOCH_METADATA_KEY] === this.epoch ||
        claimed.has(sb.sandboxId)
      ) continue
      const startedAtMs = Date.parse(sb.startedAt)
      if (!Number.isFinite(startedAtMs)) continue
      if (now - startedAtMs >= this.staleReapGraceMs) {
        stale.push(sb)
      } else {
        const dueAt = startedAtMs + this.staleReapGraceMs
        if (nextReapAt === undefined || dueAt < nextReapAt) nextReapAt = dueAt
      }
    }
    if (stale.length > 0) {
      this.logger?.info({ count: stale.length }, 'reaping stale unclaimed warm-pool sandboxes from prior boot')
      await Promise.all(stale.map((sb) => this.killQuietly(sb.sandboxId, 'stale_startup_reap')))
    }
    // Re-sweep once the youngest skipped prior-boot VM has aged past the grace
    // window, so crash-orphaned warm VMs are still reclaimed without racing a
    // live previous instance during a rolling deploy.
    if (!this.stopped && nextReapAt !== undefined) {
      this.scheduleStaleReap(
        Math.max(STALE_REAP_SCHEDULE_FLOOR_MS, nextReapAt - now + STALE_REAP_SCHEDULE_FLOOR_MS),
      )
    }
  }

  private scheduleStaleReap(delayMs: number): void {
    if (this.stopped || this.staleReapTimer !== undefined) return
    this.staleReapTimer = setTimeout(() => {
      this.staleReapTimer = undefined
      void this.reapStaleOnStartup().catch((err) => this.logger?.warn({ err }, 'warm pool deferred stale sweep failed'))
    }, delayMs)
    this.staleReapTimer.unref()
  }

  private async killQuietly(sandboxId: string, reason: string): Promise<void> {
    try {
      await this.driver.kill(sandboxId)
    } catch (err) {
      this.logger?.warn({ sandboxId, reason, err }, 'failed to kill idle warm-pool sandbox')
    } finally {
      this.driver.forget(sandboxId)
    }
  }

  /** Gracefully stops replenishment and destroys every unclaimed idle VM. */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = undefined
    }
    if (this.staleReapTimer) {
      clearTimeout(this.staleReapTimer)
      this.staleReapTimer = undefined
    }
    const toKill = [
      ...this.ready.true.splice(0),
      ...this.ready.false.splice(0),
    ]
    await Promise.all([
      ...toKill.map((entry) => this.killQuietly(entry.info.sandboxId, 'shutdown')),
      ...this.inFlightPromises,
    ])
  }
}

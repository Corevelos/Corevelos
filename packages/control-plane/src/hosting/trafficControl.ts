import { readFileSync } from 'node:fs'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'

export type ServiceTier = 'free' | 'paid'
export type OverloadLevel = 'normal' | 'elevated' | 'critical'
export type CircuitState = 'closed' | 'open' | 'half_open'

const SFQ_BUCKETS = 64
const DEFAULT_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024

export class EdgeOverloadError extends Error {
  constructor(
    message: string,
    readonly statusCode = 503,
    readonly retryAfterSeconds = 1,
  ) {
    super(message)
  }
}

/** Deterministic FNV-1a bucket hash so one client IP cannot monopolize a service queue. */
export function clientBucketOf(clientKey: string | undefined): number {
  if (!clientKey) return 0
  let hash = 0x811c9dc5
  for (let i = 0; i < clientKey.length; i++) {
    hash ^= clientKey.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % SFQ_BUCKETS
}

export function readCgroupMemoryLimitBytes(envLimitBytes?: number): number {
  if (envLimitBytes && envLimitBytes > 0) return envLimitBytes
  for (const path of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const raw = readFileSync(path, 'utf8').trim()
      if (!raw || raw === 'max') continue
      const value = Number(raw)
      // Kernel reports ~2^63-1 when cgroup memory is unlimited.
      if (Number.isFinite(value) && value > 0 && value < 1e15) return value
    } catch {
      // Ignore missing cgroup files on non-Linux hosts or unconstrained environments.
    }
  }
  return DEFAULT_MEMORY_LIMIT_BYTES
}

/** Per-publisher transport circuit breaker; application HTTP statuses never trip it. */
export class ServiceCircuitBreaker {
  private failures = 0
  private windowStart = 0
  private openUntil = 0
  private halfOpenProbeInFlight = false
  private halfOpenProbeStartedAt = 0

  constructor(
    private readonly failureThreshold = 10,
    private readonly windowMs = 10_000,
    private readonly openDurationMs = 3_000,
    private readonly now: () => number = () => performance.now(),
    private readonly probeTimeoutMs = 15_000,
  ) {}

  state(at = this.now()): CircuitState {
    if (this.openUntil === 0) return 'closed'
    if (at < this.openUntil) return 'open'
    return 'half_open'
  }

  allow(at = this.now()): boolean {
    return this.tryAcquire(at).allowed
  }

  /**
   * Acquires permission to attempt an upstream transport request. When the breaker
   * is `half_open`, returns a single-use `release()` guard so client aborts or
   * pre-upstream rejections never permanently leak `halfOpenProbeInFlight`.
   */
  tryAcquire(at = this.now()): { allowed: true; isProbe: boolean; release: () => void } | { allowed: false } {
    const current = this.state(at)
    if (current === 'closed') return { allowed: true, isProbe: false, release: () => {} }
    if (current === 'open') return { allowed: false }
    if (this.halfOpenProbeInFlight) {
      if (at - this.halfOpenProbeStartedAt < this.probeTimeoutMs) return { allowed: false }
      this.halfOpenProbeInFlight = false
    }
    this.halfOpenProbeInFlight = true
    this.halfOpenProbeStartedAt = at
    let settled = false
    return {
      allowed: true,
      isProbe: true,
      release: () => {
        if (settled) return
        settled = true
        this.halfOpenProbeInFlight = false
      },
    }
  }

  recordSuccess(): void {
    this.failures = 0
    this.windowStart = 0
    this.openUntil = 0
    this.halfOpenProbeInFlight = false
    this.halfOpenProbeStartedAt = 0
  }

  recordFailure(at = this.now()): void {
    if (this.state(at) === 'half_open') {
      this.halfOpenProbeInFlight = false
      this.halfOpenProbeStartedAt = 0
      this.openUntil = at + this.openDurationMs
      return
    }
    if (at - this.windowStart > this.windowMs) {
      this.windowStart = at
      this.failures = 1
      return
    }
    this.failures++
    if (this.failures >= this.failureThreshold) {
      this.openUntil = at + this.openDurationMs
      this.failures = 0
    }
  }
}

/** Bounded sliding-window per-(service, IP) token limiter for burst & WS flood protection. */
export class IpRateLimiter {
  private readonly windows = new Map<string, { start: number, count: number }>()

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly maxEntries = 4096,
    private readonly now: () => number = () => performance.now(),
  ) {}

  allow(key: string, at = this.now()): { ok: true } | { ok: false, retryAfterSeconds: number } {
    const existing = this.windows.get(key)
    if (!existing || at - existing.start >= this.windowMs) {
      if (this.windows.size >= this.maxEntries) {
        const oldest = this.windows.keys().next().value
        if (oldest !== undefined) this.windows.delete(oldest)
      }
      this.windows.set(key, { start: at, count: 1 })
      return { ok: true }
    }
    if (existing.count >= this.maxRequests) {
      const remainingMs = Math.max(1_000, this.windowMs - (at - existing.start))
      return { ok: false, retryAfterSeconds: Math.ceil(remainingMs / 1_000) }
    }
    existing.count++
    return { ok: true }
  }
}

/** Monitors container RSS memory & event-loop lag so the edge sheds cleanly instead of OOM-killing. */
export class EdgeOverloadManager {
  private level: OverloadLevel = 'normal'
  private histogram: IntervalHistogram | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly options: {
    memoryLimitBytes?: number
    elevatedRatio?: number
    criticalRatio?: number
    elevatedLagMs?: number
    criticalLagMs?: number
    sample?: () => { rssBytes: number, lagMs: number }
    pollIntervalMs?: number
  } = {}) {
    const memoryLimitBytes = readCgroupMemoryLimitBytes(options.memoryLimitBytes)
    const elevatedBytes = memoryLimitBytes * (options.elevatedRatio ?? 0.78)
    const criticalBytes = memoryLimitBytes * (options.criticalRatio ?? 0.90)
    const elevatedLagMs = options.elevatedLagMs ?? 60
    const criticalLagMs = options.criticalLagMs ?? 150

    if (!options.sample) {
      this.histogram = monitorEventLoopDelay({ resolution: 20 })
      this.histogram.enable()
    }
    const update = () => {
      const measured = options.sample
        ? options.sample()
        : {
            rssBytes: process.memoryUsage().rss,
            lagMs: (this.histogram?.percentile(99) ?? 0) / 1e6,
          }
      this.histogram?.reset()
      if (measured.rssBytes >= criticalBytes || measured.lagMs >= criticalLagMs) {
        this.level = 'critical'
      } else if (measured.rssBytes >= elevatedBytes || measured.lagMs >= elevatedLagMs) {
        this.level = 'elevated'
      } else {
        this.level = 'normal'
      }
    }
    update()
    this.timer = setInterval(update, options.pollIntervalMs ?? 250).unref()
  }

  state(): OverloadLevel {
    return this.level
  }

  evaluateNow(): OverloadLevel {
    if (!this.options.sample) return this.level
    const memoryLimitBytes = readCgroupMemoryLimitBytes(this.options.memoryLimitBytes)
    const measured = this.options.sample()
    if (measured.rssBytes >= memoryLimitBytes * (this.options.criticalRatio ?? 0.90) ||
        measured.lagMs >= (this.options.criticalLagMs ?? 150)) {
      this.level = 'critical'
    } else if (measured.rssBytes >= memoryLimitBytes * (this.options.elevatedRatio ?? 0.78) ||
               measured.lagMs >= (this.options.elevatedLagMs ?? 60)) {
      this.level = 'elevated'
    } else {
      this.level = 'normal'
    }
    return this.level
  }

  close(): void {
    clearInterval(this.timer)
    this.histogram?.disable()
  }
}

export interface QueuedWaiter {
  readonly serviceId: string
  readonly tier: ServiceTier
  readonly bucket: number
  readonly enqueuedAt: number
  tryDispatch: () => boolean
  reject: (error: Error) => void
}

type ServiceQueueState = {
  serviceId: string
  tier: ServiceTier
  buckets: Map<number, QueuedWaiter[]>
  bucketOrder: number[]
  bucketCursor: number
  total: number
  aboveTargetSince: number | null
}

/**
 * Weighted Stochastic Fair Queue with CoDel sojourn shedding.
 *
 * - Within each service, requests are bucketed by client IP hash (SFQ) and dequeued round-robin
 *   so one heavy client IP cannot starve other visitors of the same hosted app.
 * - Across services during global edge contention, paid workloads get a 3:1 weighted share
 *   while guaranteeing forward progress for active free services.
 * - CoDel sheds stale tail items early when queue delay persists above target, avoiding 5s stalls.
 */
export class FairWaitQueue {
  private readonly services = new Map<string, ServiceQueueState>()
  private readonly paidOrder: string[] = []
  private readonly freeOrder: string[] = []
  private paidCursor = 0
  private freeCursor = 0
  private paidTurnStreak = 0

  constructor(private readonly options: {
    codelTargetMs?: number
    codelIntervalMs?: number
    codelMinBacklog?: number
    now?: () => number
  } = {}) {}

  private get codelTargetMs() { return this.options.codelTargetMs ?? 150 }
  private get codelIntervalMs() { return this.options.codelIntervalMs ?? 1_000 }
  private get codelMinBacklog() { return this.options.codelMinBacklog ?? 8 }
  private now() { return this.options.now?.() ?? performance.now() }

  sizeOf(serviceId: string): number {
    return this.services.get(serviceId)?.total ?? 0
  }

  totalQueued(): number {
    let total = 0
    for (const service of this.services.values()) total += service.total
    return total
  }

  enqueue(waiter: QueuedWaiter): void {
    let svc = this.services.get(waiter.serviceId)
    if (!svc) {
      svc = {
        serviceId: waiter.serviceId,
        tier: waiter.tier,
        buckets: new Map(),
        bucketOrder: [],
        bucketCursor: 0,
        total: 0,
        aboveTargetSince: null,
      }
      this.services.set(waiter.serviceId, svc)
      const list = waiter.tier === 'paid' ? this.paidOrder : this.freeOrder
      list.push(waiter.serviceId)
    } else if (svc.tier !== waiter.tier) {
      this.moveTierList(svc, waiter.tier)
    }
    let queue = svc.buckets.get(waiter.bucket)
    if (!queue) {
      queue = []
      svc.buckets.set(waiter.bucket, queue)
      svc.bucketOrder.push(waiter.bucket)
    }
    queue.push(waiter)
    svc.total++
  }

  remove(waiter: QueuedWaiter): boolean {
    const svc = this.services.get(waiter.serviceId)
    if (!svc) return false
    const queue = svc.buckets.get(waiter.bucket)
    if (!queue) return false
    const idx = queue.indexOf(waiter)
    if (idx === -1) return false
    queue.splice(idx, 1)
    svc.total--
    this.cleanupBucketIfEmpty(svc, waiter.bucket)
    this.cleanupServiceIfEmpty(svc)
    return true
  }

  clearService(serviceId: string, error: Error): void {
    const svc = this.services.get(serviceId)
    if (!svc) return
    const all = [...svc.buckets.values()].flat()
    svc.buckets.clear()
    svc.bucketOrder.length = 0
    svc.total = 0
    this.cleanupServiceIfEmpty(svc)
    for (const waiter of all) waiter.reject(error)
  }

  clearAll(error: Error): void {
    for (const serviceId of [...this.services.keys()]) this.clearService(serviceId, error)
  }

  /** Shed excess stale waiters when queue sojourn exceeds CoDel target for a full interval. */
  shedStale(at = this.now()): number {
    let dropped = 0
    for (const svc of [...this.services.values()]) {
      if (svc.total <= this.codelMinBacklog) {
        svc.aboveTargetSince = null
        continue
      }
      const oldest = this.peekOldestWaiter(svc)
      if (!oldest || at - oldest.enqueuedAt < this.codelTargetMs) {
        svc.aboveTargetSince = null
        continue
      }
      if (svc.aboveTargetSince === null) {
        svc.aboveTargetSince = at
        continue
      }
      if (at - svc.aboveTargetSince < this.codelIntervalMs) continue
      // Drop newest excess items in the most loaded buckets so head-of-line requests finish cleanly.
      const toDrop = Math.max(1, Math.floor((svc.total - this.codelMinBacklog) / 2))
      for (let i = 0; i < toDrop; i++) {
        const victim = this.popTailFromLargestBucket(svc)
        if (!victim) break
        dropped++
        victim.reject(new EdgeOverloadError('Hosted service queue congested.', 503, 1))
      }
      svc.aboveTargetSince = at
    }
    return dropped
  }

  /** Wake waiting requests using fair SFQ within a service and 3:1 paid:free WFQ across services. */
  dispatch(preferredServiceId?: string, maxDispatches = 16, at = this.now()): number {
    this.shedStale(at)
    let dispatched = 0
    if (preferredServiceId) {
      dispatched += this.drainService(preferredServiceId, maxDispatches - dispatched)
    }
    while (dispatched < maxDispatches && this.services.size > 0) {
      const nextId = this.pickNextServiceId()
      if (!nextId) break
      const didDispatch = this.drainService(nextId, 1) > 0
      if (!didDispatch) {
        // Skip full/blocked services on this pass without spinning forever.
        if (!this.tryAnyOtherService(nextId)) break
        dispatched++
      } else {
        dispatched++
      }
    }
    return dispatched
  }

  private drainService(serviceId: string, limit: number): number {
    const svc = this.services.get(serviceId)
    if (!svc || svc.total === 0 || limit <= 0) return 0
    let count = 0
    let failedAttempts = 0
    while (count < limit && svc.bucketOrder.length > 0 && failedAttempts < svc.bucketOrder.length) {
      svc.bucketCursor %= svc.bucketOrder.length
      const bucketId = svc.bucketOrder[svc.bucketCursor]!
      const queue = svc.buckets.get(bucketId)
      if (!queue || queue.length === 0) {
        this.cleanupBucketIfEmpty(svc, bucketId)
        continue
      }
      const waiter = queue[0]!
      if (waiter.tryDispatch()) {
        queue.shift()
        svc.total--
        this.cleanupBucketIfEmpty(svc, bucketId)
        svc.bucketCursor = svc.bucketOrder.length ? (svc.bucketCursor + 1) % svc.bucketOrder.length : 0
        count++
        failedAttempts = 0
      } else {
        svc.bucketCursor = (svc.bucketCursor + 1) % svc.bucketOrder.length
        failedAttempts++
      }
    }
    this.cleanupServiceIfEmpty(svc)
    return count
  }

  private tryAnyOtherService(alreadyCheckedId: string): boolean {
    for (const svc of [...this.services.values()]) {
      if (svc.serviceId === alreadyCheckedId) continue
      if (this.drainService(svc.serviceId, 1) > 0) return true
    }
    return false
  }

  private pickNextServiceId(): string | undefined {
    const hasPaid = this.paidOrder.length > 0
    const hasFree = this.freeOrder.length > 0
    if (!hasPaid && !hasFree) return undefined
    const usePaid = hasPaid && (!hasFree || this.paidTurnStreak < 3)
    if (usePaid) {
      this.paidTurnStreak++
      this.paidCursor %= this.paidOrder.length
      const id = this.paidOrder[this.paidCursor]!
      this.paidCursor = (this.paidCursor + 1) % this.paidOrder.length
      return id
    }
    this.paidTurnStreak = 0
    this.freeCursor %= this.freeOrder.length
    const id = this.freeOrder[this.freeCursor]!
    this.freeCursor = (this.freeCursor + 1) % this.freeOrder.length
    return id
  }

  private moveTierList(svc: ServiceQueueState, nextTier: ServiceTier): void {
    const from = svc.tier === 'paid' ? this.paidOrder : this.freeOrder
    const to = nextTier === 'paid' ? this.paidOrder : this.freeOrder
    const idx = from.indexOf(svc.serviceId)
    if (idx !== -1) from.splice(idx, 1)
    to.push(svc.serviceId)
    svc.tier = nextTier
  }

  private peekOldestWaiter(svc: ServiceQueueState): QueuedWaiter | undefined {
    let oldest: QueuedWaiter | undefined
    for (const queue of svc.buckets.values()) {
      const head = queue[0]
      if (head && (!oldest || head.enqueuedAt < oldest.enqueuedAt)) oldest = head
    }
    return oldest
  }

  private popTailFromLargestBucket(svc: ServiceQueueState): QueuedWaiter | undefined {
    let largestId: number | undefined
    let largestLen = 0
    for (const [id, queue] of svc.buckets) {
      if (queue.length > largestLen) {
        largestLen = queue.length
        largestId = id
      }
    }
    if (largestId === undefined) return undefined
    const queue = svc.buckets.get(largestId)!
    const victim = queue.pop()!
    svc.total--
    this.cleanupBucketIfEmpty(svc, largestId)
    this.cleanupServiceIfEmpty(svc)
    return victim
  }

  private cleanupBucketIfEmpty(svc: ServiceQueueState, bucketId: number): void {
    const queue = svc.buckets.get(bucketId)
    if (queue && queue.length > 0) return
    svc.buckets.delete(bucketId)
    const idx = svc.bucketOrder.indexOf(bucketId)
    if (idx !== -1) {
      svc.bucketOrder.splice(idx, 1)
      if (svc.bucketCursor > idx) svc.bucketCursor--
    }
  }

  private cleanupServiceIfEmpty(svc: ServiceQueueState): void {
    if (svc.total > 0) return
    this.services.delete(svc.serviceId)
    const list = svc.tier === 'paid' ? this.paidOrder : this.freeOrder
    const idx = list.indexOf(svc.serviceId)
    if (idx !== -1) list.splice(idx, 1)
  }
}

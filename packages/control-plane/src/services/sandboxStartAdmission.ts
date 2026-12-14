import { setTimeout as delay } from 'node:timers/promises'
import { AppError, SandboxPlacementRefused } from '../errors.js'
import { measureProvisioning } from '../requestContext.js'
import type { NodeCapacityReport } from './nodeCapacity.js'

export type SandboxStartClass = 'free' | 'paid'

type HostSample = Pick<NodeCapacityReport, 'memoryBytes' | 'memoryUsedBytes' | 'storageFreeBytes' | 'nodesMeasured' | 'measuredAt' | 'measurementTimeKnown'>
  & Partial<Pick<NodeCapacityReport, 'storageTotalBytes' | 'rootStorageTotalBytes' | 'rootStorageFreeBytes'>>
export type SandboxStartDemand = { memoryMib?: number | undefined; storageMib?: number | undefined; resume?: boolean }
type WaitReason = 'start_queue' | 'memory_pressure' | 'disk_pressure' | 'placement' | 'host_metrics_unavailable' | 'template_too_large'

type Waiter = {
  tier: SandboxStartClass
  demand: SandboxStartDemand
  reason: WaitReason
  timer: ReturnType<typeof setTimeout>
  resolve: () => void
  reject: (error: AppError) => void
}

const MiB = 1024 ** 2
const HOST_RAM_RESERVE_MIB = 512
const HOST_DISK_RESERVE_MIB = 1024
const MAX_FREE_PROJECTED_USED = 0.75

/** CubeMaster stores guest resources in createRequest.containers[].resources. */
export function templateMemoryMib(request: { [key: string]: unknown } | null | undefined): number | undefined {
  const containers = request?.containers
  if (!Array.isArray(containers) || containers.length === 0) return undefined
  const units: Record<string, number> = { '': 1, Ki: 1024, Mi: MiB, Gi: 1024 * MiB, K: 1000, M: 1e6, G: 1e9 }
  const bytes = (quantity: unknown): number => {
    if (typeof quantity !== 'string') return NaN
    const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|K|M|G)?$/.exec(quantity)
    return match ? Number(match[1]) * units[match[2] ?? '']! : NaN
  }
  let total = 0
  for (const entry of containers) {
    const requestBytes = bytes(entry?.resources?.mem)
    const limitBytes = bytes(entry?.resources?.limit?.mem)
    const memory = Math.max(requestBytes || 0, limitBytes || 0)
    if (!Number.isSafeInteger(Math.ceil(memory)) || memory <= 0) return undefined
    total += memory
  }
  return Math.ceil(total / MiB)
}

/** CubeMaster stores guest CPU in createRequest.containers[].resources.cpu (e.g. "2000m" or "2"). */
export function templateCpuMilli(request: { [key: string]: unknown } | null | undefined): number | undefined {
  const containers = request?.containers
  if (!Array.isArray(containers) || containers.length === 0) return undefined
  const parseMilli = (quantity: unknown): number => {
    if (typeof quantity === 'number' && Number.isFinite(quantity) && quantity > 0) {
      return Math.ceil(quantity * 1000)
    }
    if (typeof quantity !== 'string') return NaN
    const match = /^(\d+(?:\.\d+)?)(m)?$/.exec(quantity.trim())
    if (!match) return NaN
    const value = Number(match[1])
    return match[2] === 'm' ? Math.ceil(value) : Math.ceil(value * 1000)
  }
  let total = 0
  for (const entry of containers) {
    const reqMilli = parseMilli(entry?.resources?.cpu)
    const limMilli = parseMilli(entry?.resources?.limit?.cpu)
    const cpu = Math.max(reqMilli || 0, limMilli || 0)
    if (!Number.isSafeInteger(cpu) || cpu <= 0) return undefined
    total += cpu
  }
  return total
}

/**
 * CubeMaster persists dynamic vCPU hotplug ceilings in
 * `createRequest.annotations['cube.master.vm.max_cpu']` as a whole-vCPU integer
 * string (e.g. `"16"` for 16 vCPUs -> `16000` millicores). Also accepts a
 * millicore-suffixed string (e.g. `"16000m"`).
 */
export function templateMaxCpuMilli(request: { [key: string]: unknown } | null | undefined): number | undefined {
  const annotations = request?.annotations
  if (!annotations || typeof annotations !== 'object') return undefined
  const raw = (annotations as Record<string, unknown>)['cube.master.vm.max_cpu']
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return raw <= 255 ? raw * 1000 : raw
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const match = /^(\d+)(m)?$/.exec(trimmed)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isSafeInteger(value) || value <= 0) return undefined
  return match[2] === 'm' ? value : value * 1000
}

/**
 * CubeMaster persists dynamic memory hotplug ceilings in
 * `createRequest.annotations['cube.master.vm.max_memory_mb']` as an integer MiB
 * string (e.g. `"32768"` -> `32768` MiB). Also accepts `Mi`/`Gi`-suffixed strings.
 */
export function templateMaxMemoryMib(request: { [key: string]: unknown } | null | undefined): number | undefined {
  const annotations = request?.annotations
  if (!annotations || typeof annotations !== 'object') return undefined
  const raw = (annotations as Record<string, unknown>)['cube.master.vm.max_memory_mb']
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const match = /^(\d+)(Mi|Gi)?$/.exec(trimmed)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isSafeInteger(value) || value <= 0) return undefined
  return match[2] === 'Gi' ? value * 1024 : value
}

/**
 * Extracts a template's baseline writable rootfs size (in MiB) from CubeMaster's
 * persisted `createRequest`:
 *   1. `annotations['cube.master.rootfs.writable_layer_size']` (e.g. `"6Gi"`, `"1G"`, `"2560Mi"`)
 *   2. `annotations['cube.master.system_disk_size']` (whole GiB integer string, e.g. `"20"`)
 *   3. `volumes[].volumeSource.emptyDir.sizeLimit` (fallback when annotations are absent)
 */
export function templateDiskMib(request: { [key: string]: unknown } | null | undefined): number | undefined {
  if (!request || typeof request !== 'object') return undefined
  const parseDiskQuantityMib = (quantity: unknown): number | undefined => {
    if (typeof quantity !== 'string') return undefined
    const trimmed = quantity.trim()
    const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(trimmed)
    if (!match) return undefined
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) return undefined
    const unit = match[2] ?? ''
    const bytesByUnit: Record<string, number> = {
      '': 1,
      Ki: 1024,
      Mi: MiB,
      Gi: 1024 * MiB,
      Ti: 1024 * 1024 * MiB,
      K: 1000,
      M: 1e6,
      G: 1e9,
      T: 1e12,
    }
    const bytes = amount * bytesByUnit[unit]!
    if (!Number.isFinite(bytes) || bytes <= 0) return undefined
    // Decimal `G`/`M` quantities in CubeMaster (e.g. "1G", "6G") map to whole
    // GiB/MiB floors on ext4 images; keep exact MiB for binary units.
    if (unit === 'G') return Math.round(amount * 1024)
    if (unit === 'M') return Math.round(amount)
    if (unit === 'T') return Math.round(amount * 1024 * 1024)
    const mib = Math.ceil(bytes / MiB)
    return Number.isSafeInteger(mib) && mib > 0 ? mib : undefined
  }

  const annotations = request.annotations
  if (annotations && typeof annotations === 'object') {
    const map = annotations as Record<string, unknown>
    const writable = parseDiskQuantityMib(map['cube.master.rootfs.writable_layer_size'])
    if (writable !== undefined) return writable
    const rawSystemDisk = map['cube.master.system_disk_size']
    if (typeof rawSystemDisk === 'number' && Number.isInteger(rawSystemDisk) && rawSystemDisk > 0) {
      return rawSystemDisk * 1024
    }
    if (typeof rawSystemDisk === 'string') {
      const trimmed = rawSystemDisk.trim()
      if (/^[1-9]\d*$/.test(trimmed)) {
        const gib = Number(trimmed)
        if (Number.isSafeInteger(gib) && gib > 0) return gib * 1024
      }
      const parsedSys = parseDiskQuantityMib(trimmed)
      if (parsedSys !== undefined) return parsedSys
    }
  }

  const volumes = request.volumes
  if (Array.isArray(volumes)) {
    for (const entry of volumes) {
      if (!entry || typeof entry !== 'object') continue
      const vol = entry as Record<string, unknown>
      const source = (vol.volumeSource ?? vol.volume_source) as Record<string, unknown> | undefined
      const emptyDir = (source?.emptyDir ?? source?.empty_dir) as Record<string, unknown> | undefined
      const sizeLimit = emptyDir?.sizeLimit ?? emptyDir?.size_limit
      const parsed = parseDiskQuantityMib(sizeLimit)
      if (parsed !== undefined) return parsed
    }
  }
  return undefined
}

function busy(tier: SandboxStartClass, reason: WaitReason, saturateStatus: 429 | 503 = 503): AppError {
  const messages: Record<WaitReason, string> = {
    start_queue: 'Other machines are starting right now. Please try again in a few seconds.',
    memory_pressure: 'Compute capacity is briefly busy. Please try again in a few seconds.',
    disk_pressure: 'Compute capacity is briefly busy. Please try again in a few seconds.',
    placement: 'Compute capacity is briefly busy. Please try again in a few seconds.',
    host_metrics_unavailable: 'Compute capacity is temporarily unavailable. Please try again shortly.',
    template_too_large: 'This machine size is not currently available on this cluster. Try a smaller size.',
  }
  const status = reason === 'start_queue' ? saturateStatus : 503
  const code =
    reason === 'host_metrics_unavailable'
      ? 'upstream_unavailable'
      : status === 429
        ? 'rate_limited'
        : 'cluster_at_capacity'
  return new AppError(status, code, messages[reason], {
    details: { reason, admissionClass: tier, retryable: reason !== 'template_too_large' },
    ...(reason === 'template_too_large' ? {} : { retryAfterSeconds: reason === 'placement' ? 5 : 3 }),
  })
}

export interface SandboxStartAdmissionOptions {
  /** Max concurrent boots in flight simultaneously (defaults to 1 for unit-test fairness; prod uses SANDBOX_START_CONCURRENCY). */
  maxConcurrentStarts?: number
  /** Total queued + active start ceiling (defaults to 48; prod uses SANDBOX_START_QUEUE_MAX). */
  maxQueue?: number
  /** Free-tier ceiling within maxQueue (defaults to 36). */
  maxFreeQueue?: number
  /** HTTP status emitted on start_queue saturation (defaults to 503 for unit compat; prod sets 429). */
  saturateStatus?: 429 | 503
  /**
   * Memory overcommit factor:
   * - `0`: unlimited memory overcommit (skip RAM pressure / template_too_large gates; CoW packing)
   * - `1`: strict 1:1 physical RAM admission (default for unit tests)
   * - `> 1`: divide declared VM memory by this factor (e.g. 16 = 16x CoW overcommit)
   */
  memoryOvercommitFactor?: number
  /** Max projected disk utilization ratio before deferring free starts (defaults to 0.75). */
  maxFreeDiskUsedRatio?: number
  /**
   * Optional short TTL (ms, capped at 4500ms within the 5s telemetry freshness ceiling)
   * for reusing a healthy `HostSample` across consecutive starts while refreshing in the
   * background. Defaults to 0 (probe on every dispatch). Cleared immediately on pressure
   * or placement refusal so admission never stays stale.
   */
  sampleCacheMs?: number
}

/** A bounded parallel-burst admission queue for the compute fleet. */
export class SandboxStartAdmission {
  private readonly waiting: Waiter[] = []
  private activeCount = 0
  private activeMemoryMib = 0
  private checking = false
  private poll?: ReturnType<typeof setTimeout> | undefined
  private paidBurst = 0
  private inFlightSample: Promise<HostSample | null> | undefined
  private cachedSample: { report: HostSample; fetchedAt: number } | undefined
  private outstanding = 0
  private outstandingFree = 0
  private readonly maxConcurrentStarts: number
  private readonly maxQueue: number
  private readonly maxFreeQueue: number
  private readonly saturateStatus: 429 | 503
  private readonly memoryOvercommitFactor: number
  private readonly maxFreeDiskUsedRatio: number
  private readonly sampleCacheMs: number

  constructor(
    private readonly sample: () => Promise<HostSample | null>,
    private readonly waitMs = 15_000,
    private readonly pollMs = 750,
    options: SandboxStartAdmissionOptions = {},
  ) {
    this.maxConcurrentStarts = Math.max(1, options.maxConcurrentStarts ?? 1)
    this.maxQueue = Math.max(1, options.maxQueue ?? 48)
    this.maxFreeQueue = Math.max(1, options.maxFreeQueue ?? Math.min(36, this.maxQueue))
    this.saturateStatus = options.saturateStatus ?? 503
    this.memoryOvercommitFactor =
      options.memoryOvercommitFactor !== undefined && Number.isFinite(options.memoryOvercommitFactor)
        ? Math.max(0, options.memoryOvercommitFactor)
        : 1
    this.maxFreeDiskUsedRatio =
      options.maxFreeDiskUsedRatio !== undefined && Number.isFinite(options.maxFreeDiskUsedRatio)
        ? Math.min(0.95, Math.max(0.5, options.maxFreeDiskUsedRatio))
        : MAX_FREE_PROJECTED_USED
    this.sampleCacheMs =
      options.sampleCacheMs !== undefined && Number.isFinite(options.sampleCacheMs) && options.sampleCacheMs > 0
        ? Math.min(4_500, Math.floor(options.sampleCacheMs))
        : 0
  }

  async start<T>(tier: SandboxStartClass, boot: () => Promise<T>, demand: SandboxStartDemand = {}): Promise<T> {
    if (this.outstanding >= this.maxQueue || (tier === 'free' && this.outstandingFree >= this.maxFreeQueue)) {
      throw busy(tier, 'start_queue', this.saturateStatus)
    }
    this.outstanding++
    if (tier === 'free') this.outstandingFree++
    try {
      return await this.dispatchStart(tier, boot, demand)
    } finally {
      this.outstanding--
      if (tier === 'free') this.outstandingFree--
    }
  }

  private async dispatchStart<T>(tier: SandboxStartClass, boot: () => Promise<T>, demand: SandboxStartDemand): Promise<T> {
    const deadline = performance.now() + this.waitMs
    const reservedMib = this.memoryOvercommitFactor === 0 || !demand.memoryMib
      ? 0
      : Math.ceil(demand.memoryMib / this.memoryOvercommitFactor)
    for (let attempt = 0; ; attempt++) {
      await measureProvisioning('start_queue', () => this.acquire(tier, deadline, demand))
      const retryDelay = this.pollMs * 2 ** (attempt + 1)
      try {
        if (performance.now() >= deadline) throw busy(tier, 'start_queue', this.saturateStatus)
        return await boot()
      } catch (error) {
        // Only a definite native placement refusal is safe to replay. A
        // timeout or transport failure may have created an unreported guest.
        if (!(error instanceof SandboxPlacementRefused)) throw error
        this.cachedSample = undefined
        if (attempt >= 3 || performance.now() + retryDelay >= deadline) throw busy(tier, 'placement', this.saturateStatus)
      } finally {
        this.activeCount = Math.max(0, this.activeCount - 1)
        this.activeMemoryMib = Math.max(0, this.activeMemoryMib - reservedMib)
        void this.dispatch()
      }
      await delay(retryDelay)
    }
  }

  private acquire(tier: SandboxStartClass, deadline: number, demand: SandboxStartDemand): Promise<void> {
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      return Promise.reject(busy(tier, 'start_queue', this.saturateStatus))
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        tier, demand, reason: 'start_queue', resolve, reject,
        timer: setTimeout(() => {
          this.remove(waiter)
          reject(busy(tier, waiter.reason, this.saturateStatus))
        }, remaining),
      }
      this.waiting.push(waiter)
      if (!this.poll) void this.dispatch()
    })
  }

  private remove(waiter: Waiter): void {
    const index = this.waiting.indexOf(waiter)
    if (index !== -1) this.waiting.splice(index, 1)
    clearTimeout(waiter.timer)
    if (this.waiting.length === 0 && this.poll) {
      clearTimeout(this.poll)
      this.poll = undefined
    }
  }

  private fetchSample(): Promise<HostSample | null> {
    if (!this.inFlightSample) {
      this.inFlightSample = Promise.resolve()
        .then(this.sample)
        .then((report) => {
          if (
            this.sampleCacheMs > 0 &&
            report &&
            (report.nodesMeasured ?? 0) >= 1 &&
            report.measurementTimeKnown !== false &&
            Math.abs(Date.now() - report.measuredAt) <= 5_000
          ) {
            this.cachedSample = { report, fetchedAt: Date.now() }
          }
          return report
        })
        .finally(() => {
          this.inFlightSample = undefined
        })
    }
    return this.inFlightSample
  }

  private async dispatch(): Promise<void> {
    if (this.activeCount >= this.maxConcurrentStarts || this.checking || this.waiting.length === 0) return
    this.checking = true
    let report: HostSample | null = null
    let usedCache = false
    // Without fresh telemetry there is no safe basis for admitting starts
    // after the vendor's aggregate allocation gate is disabled.
    const now = Date.now()
    const cached = this.sampleCacheMs > 0 ? this.cachedSample : undefined
    if (
      cached &&
      now - cached.fetchedAt <= this.sampleCacheMs &&
      Math.abs(now - cached.report.measuredAt) <= 4_500
    ) {
      report = cached.report
      usedCache = true
      this.checking = false
      // Refresh asynchronously in the background past half-TTL so warm bursts stay at 0ms.
      if (now - cached.fetchedAt >= this.sampleCacheMs / 2) {
        void this.fetchSample().catch(() => undefined)
      }
    } else {
      const timer = new AbortController()
      try {
        report = await Promise.race([
          this.fetchSample(),
          delay(1_000, null, { signal: timer.signal }),
        ])
      } catch { /* Treat missing data as telemetry unavailable. */ }
      finally {
        timer.abort()
        this.checking = false
      }
    }
    const fresh = (report?.nodesMeasured ?? 0) >= 1 && report?.measurementTimeKnown !== false &&
      Math.abs(Date.now() - report!.measuredAt) <= 5_000 ? report : null
    const rawAvailable = fresh && fresh.memoryUsedBytes !== null ? fresh.memoryBytes - fresh.memoryUsedBytes : null
    // Subtract in-flight booting VMs from available RAM on BOTH cached and fresh samples:
    // a guest mid-boot has not yet faulted its memory into host `/proc/meminfo`.
    const available = rawAvailable !== null
      ? Math.max(0, rawAvailable - this.activeMemoryMib * MiB)
      : null
    const disk = fresh?.storageFreeBytes
    const unlimitedMemory = this.memoryOvercommitFactor === 0
    const effectiveMemoryMib = (memoryMib: number | undefined): number => {
      if (unlimitedMemory || !memoryMib) return 0
      return Math.ceil(memoryMib / this.memoryOvercommitFactor)
    }
    const maxTemplateBytes = (memoryBytes: number): number =>
      unlimitedMemory ? Number.POSITIVE_INFINITY : memoryBytes * Math.max(1, this.memoryOvercommitFactor)

    for (const entry of [...this.waiting]) {
      const effMib = effectiveMemoryMib(entry.demand.memoryMib)
      const needed = unlimitedMemory ? 0 : (effMib + HOST_RAM_RESERVE_MIB) * MiB
      if (!unlimitedMemory && fresh && needed > maxTemplateBytes(fresh.memoryBytes)) {
        this.remove(entry)
        entry.reject(busy(entry.tier, 'template_too_large'))
        continue
      }
      if (available === null || disk == null || (!unlimitedMemory && entry.demand.resume && entry.demand.memoryMib === undefined)) {
        entry.reason = 'host_metrics_unavailable'
      } else if (disk < (HOST_DISK_RESERVE_MIB + (entry.demand.storageMib ?? 0)) * MiB ||
        (entry.tier === 'free' && fresh && (
          (fresh.storageTotalBytes != null &&
            disk - (entry.demand.storageMib ?? 0) * MiB < fresh.storageTotalBytes * (1 - this.maxFreeDiskUsedRatio)) ||
          (fresh.rootStorageFreeBytes != null && fresh.rootStorageTotalBytes != null &&
            fresh.rootStorageFreeBytes < fresh.rootStorageTotalBytes * (1 - this.maxFreeDiskUsedRatio))))) {
        entry.reason = 'disk_pressure'
      } else if (!unlimitedMemory && available < needed) {
        entry.reason = 'memory_pressure'
      } else {
        entry.reason = 'start_queue'
      }
    }
    // Unknown create sizes still pass CubeMaster's per-template live RAM
    // check. Resumes have no equivalent upstream check and must be sized here.
    const fits = (entry: Waiter): boolean => entry.reason === 'start_queue'
    let dispatchedAny = false
    let projectedAvailable = available
    while (this.activeCount < this.maxConcurrentStarts && this.waiting.length > 0) {
      const paid = this.waiting.find(entry => entry.tier === 'paid' && fits(entry))
      const free = this.waiting.find(entry => entry.tier === 'free' && fits(entry))
      const next = this.paidBurst >= 3 ? free ?? paid : paid ?? free
      if (!next) break
      const effMib = effectiveMemoryMib(next.demand.memoryMib)
      const needed = unlimitedMemory ? 0 : (effMib + HOST_RAM_RESERVE_MIB) * MiB
      if (!unlimitedMemory && projectedAvailable !== null && dispatchedAny && projectedAvailable < needed) break
      if (!unlimitedMemory && projectedAvailable !== null) {
        projectedAvailable = Math.max(0, projectedAvailable - effMib * MiB)
      }
      this.activeCount++
      this.activeMemoryMib += effMib
      dispatchedAny = true
      this.paidBurst = next.tier === 'paid' && free ? this.paidBurst + 1 : 0
      this.remove(next)
      next.resolve()
    }
    if (!dispatchedAny && this.waiting.length > 0) {
      this.paidBurst = 0
      if (usedCache) {
        // Never throttle or stall on cached pressure telemetry: clear cache and re-probe live immediately.
        this.cachedSample = undefined
        void this.dispatch()
        return
      }
    }
    if (this.waiting.length > 0 && this.activeCount < this.maxConcurrentStarts && !this.poll) {
      this.poll = setTimeout(() => {
        this.poll = undefined
        void this.dispatch()
      }, this.pollMs)
      this.poll.unref()
    }
  }
}

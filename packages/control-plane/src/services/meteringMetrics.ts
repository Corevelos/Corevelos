import type { SandboxMetrics } from '@corevelos/contract'
import type { CubeMeteringSandboxView } from './cubeApiClient.js'

/**
 * Resource metrics backed by Corevelos-runtime's metering API.
 *
 * The control plane reads the same `SandboxMeteringView` billing consumes
 * (`GET /v1/metering/sandboxes/{id}`) instead of scraping per-node Cubelet metrics:
 * CubeAPI already aggregates host and guest-workload cgroup snapshots across the
 * fleet, authenticates the call, and marks stale/unavailable samples explicitly.
 *
 * Two views of compute are exposed:
 * - `host`: the host-sandbox cgroup (includes the VMM), denominator is the sandbox's
 *   allocation. Always available for a running sandbox once metered.
 * - `guest-workload`: the guest workload container cgroup (excludes management
 *   processes), denominator is its finite cgroup limit when present.
 *
 * CPU is a cumulative nanosecond counter. The control plane forms a rate between two
 * distinct runtime collection samples using `collected_at` (the runtime's clock), so
 * repeated polls of the same sample carry the previous rate rather than zeroing it.
 * An epoch change or a backward counter resets the baseline and withholds the rate.
 */

export type MeteringMetricsSource = 'host' | 'guest-workload'

export const METERING_MISSING_BASE = ['disk', 'load', 'processCount', 'uptimeSeconds'] as const

const MIB = 1024 * 1024

export interface MeteringComputeSample {
  availability: string
  cumulativeAvailable: boolean
  collectedAtMs: number | undefined
  cpuUsageTotalNs: number | undefined
  cpuLimitMillicores: number | undefined
  memoryCurrentBytes: number | undefined
  memoryLimitBytes: number | undefined
  memoryLimitUnlimited: boolean
  epochKey: string | undefined
}

export interface CpuRateResult {
  cores: number | undefined
  windowMs: number
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function parseCollectedAt(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clampPercent(value: number): number {
  return round1(Math.min(100, Math.max(0, value)))
}

/** Pull the selected cgroup sample out of a runtime metering view. */
export function extractMeteringComputeSample(
  view: CubeMeteringSandboxView,
  source: MeteringMetricsSource,
): MeteringComputeSample | undefined {
  const compute = view.compute
  if (compute === undefined) return undefined
  if (source === 'host') {
    const sample = compute.host_sandbox
    if (sample === undefined) return undefined
    const memoryLimitBytes = finiteNonNegative(sample.memory_limit_bytes)
    return {
      availability: typeof sample.availability === 'string' ? sample.availability : 'unavailable',
      cumulativeAvailable: true,
      collectedAtMs: parseCollectedAt(sample.collected_at),
      cpuUsageTotalNs: finiteNonNegative(sample.cpu_usage_total_ns),
      cpuLimitMillicores: finiteNonNegative(sample.cpu_limit_millicores),
      memoryCurrentBytes: finiteNonNegative(sample.memory_current_bytes),
      memoryLimitBytes,
      memoryLimitUnlimited: sample.memory_limit_unlimited === true,
      epochKey: undefined,
    }
  }
  const sample = compute.guest_workload
  if (sample === undefined) return undefined
  const memoryLimitBytes = finiteNonNegative(sample.memory_limit_bytes)
  const generation = sample.epoch_generation
  const startedAt = sample.epoch_started_at
  return {
    availability: typeof sample.availability === 'string' ? sample.availability : 'unavailable',
    cumulativeAvailable: sample.cumulative_available !== false,
    collectedAtMs: parseCollectedAt(sample.collected_at),
    cpuUsageTotalNs: finiteNonNegative(sample.cpu_usage_total_ns),
    cpuLimitMillicores: finiteNonNegative(sample.cpu_limit_millicores),
    memoryCurrentBytes: finiteNonNegative(sample.memory_current_bytes),
    memoryLimitBytes,
    memoryLimitUnlimited: sample.memory_limit_unlimited === true,
    epochKey:
      generation === undefined && startedAt === undefined
        ? 'guest'
        : `${generation ?? ''}:${startedAt ?? ''}`,
  }
}

/** Map the runtime network attribution view onto the public metrics shape. */
export function mapMeteringNetwork(
  network: CubeMeteringSandboxView['network'],
  sandboxId: string,
): SandboxMetrics['network'] | undefined {
  if (network === undefined || network.unattributed === true) return undefined
  if (network.sandbox_id !== undefined && network.sandbox_id !== sandboxId) return undefined

  const field = (value: unknown): number | undefined => finiteNonNegative(value)
  const ingressBytes = field(network.ingress_bytes)
  const ingressPackets = field(network.ingress_packets)
  const ingressDropBytes = field(network.ingress_drop_bytes)
  const ingressDropPackets = field(network.ingress_drop_packets)
  const egressBytes = field(network.egress_bytes)
  const egressPackets = field(network.egress_packets)
  const egressDropBytes = field(network.egress_drop_bytes)
  const egressDropPackets = field(network.egress_drop_packets)
  const snatAllocationFailures = field(network.snat_alloc_failures)

  const mapped = {
    ...(ingressBytes === undefined ? {} : { ingressBytes }),
    ...(ingressPackets === undefined ? {} : { ingressPackets }),
    ...(ingressDropBytes === undefined ? {} : { ingressDropBytes }),
    ...(ingressDropPackets === undefined ? {} : { ingressDropPackets }),
    ...(egressBytes === undefined ? {} : { egressBytes }),
    ...(egressPackets === undefined ? {} : { egressPackets }),
    ...(egressDropBytes === undefined ? {} : { egressDropBytes }),
    ...(egressDropPackets === undefined ? {} : { egressDropPackets }),
    ...(snatAllocationFailures === undefined ? {} : { snatAllocationFailures }),
  }
  return Object.keys(mapped).length === 0 ? undefined : mapped
}

/**
 * Turns a cumulative CPU-nanosecond counter into cores consumed across two
 * runtime samples, keyed by sandbox and source.
 *
 * Both host and guest-workload counters are cumulative until the cgroup is reset.
 * `collected_at` is the runtime's sampling timestamp, so the rate is averaged over
 * the real interval Cubelet collected the counters, not over the control plane's
 * poll spacing. A poll hitting the same sample timestamp carries the previous rate.
 */
export class MeteringCpuRateTracker {
  private readonly last = new Map<
    string,
    { atMs: number; usageNs: number; epochKey: string | undefined; cores: number | undefined; windowMs: number }
  >()
  private readonly ttlMs: number

  constructor(options: { ttlMs?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 120_000
  }

  private key(sandboxId: string, source: MeteringMetricsSource): string {
    return `${source}:${sandboxId}`
  }

  /**
   * Cores consumed as of this sample and the window the rate covers. `cores` is
   * undefined while a rate cannot be formed yet (first sample or immediately after
   * a reset), and `windowMs` is 0 in that case.
   */
  update(
    sandboxId: string,
    source: MeteringMetricsSource,
    atMs: number,
    usageNs: number,
    epochKey?: string,
  ): CpuRateResult {
    const key = this.key(sandboxId, source)
    const prev = this.last.get(key)
    const reset = (): CpuRateResult => {
      this.last.set(key, { atMs, usageNs, epochKey, cores: undefined, windowMs: 0 })
      return { cores: undefined, windowMs: 0 }
    }
    if (prev === undefined || epochKey !== prev.epochKey) return reset()

    if (atMs === prev.atMs) {
      if (usageNs === prev.usageNs) {
        return { cores: prev.cores, windowMs: prev.windowMs }
      }
      // Two distinct counter values under one collection timestamp is unusable
      // timing; rebaseline instead of dividing by zero.
      return reset()
    }
    if (
      atMs < prev.atMs ||
      atMs - prev.atMs > this.ttlMs ||
      usageNs < prev.usageNs
    ) {
      return reset()
    }

    const windowMs = atMs - prev.atMs
    const deltaNs = usageNs - prev.usageNs
    const cores = deltaNs === 0 ? 0 : deltaNs / (windowMs * 1e6)
    this.last.set(key, { atMs, usageNs, epochKey, cores, windowMs })
    return { cores, windowMs }
  }

  /** Drop both source baselines for a sandbox that is gone or reset. */
  forget(sandboxId: string): void {
    this.last.delete(this.key(sandboxId, 'host'))
    this.last.delete(this.key(sandboxId, 'guest-workload'))
  }
}

export interface BuildSandboxMetricsInput {
  sandboxId: string
  source: MeteringMetricsSource
  view: CubeMeteringSandboxView
  cpuRates: MeteringCpuRateTracker
  startedAtMs: number
  nowMs?: number
}

/** Build the public `SandboxMetrics` shape from a runtime metering view. */
export function buildSandboxMetrics(input: BuildSandboxMetricsInput): SandboxMetrics {
  const { sandboxId, source, view, cpuRates, startedAtMs } = input
  const nowMs = input.nowMs ?? Date.now()
  const unavailable: string[] = [...METERING_MISSING_BASE]

  const allocatedCpuMilli = finiteNonNegative(view.allocated_cpu_milli)
  const allocatedCores =
    allocatedCpuMilli !== undefined && allocatedCpuMilli > 0 ? allocatedCpuMilli / 1_000 : undefined
  const allocatedMemoryMiB = finiteNonNegative(view.allocated_memory_mb)

  const cpuCount =
    allocatedCores !== undefined && allocatedCores >= 1 ? Math.trunc(allocatedCores) : undefined

  const sample = extractMeteringComputeSample(view, source)
  const available = sample !== undefined && sample.availability === 'available'

  const effectiveCpuLimit =
    source === 'guest-workload'
      ? sample?.cpuLimitMillicores !== undefined && sample.cpuLimitMillicores > 0
        ? sample.cpuLimitMillicores / 1_000
        : allocatedCores
      : allocatedCores

  let memoryTotalMiB = allocatedMemoryMiB
  if (
    source === 'guest-workload' &&
    sample !== undefined &&
    !sample.memoryLimitUnlimited &&
    sample.memoryLimitBytes !== undefined &&
    sample.memoryLimitBytes > 0
  ) {
    memoryTotalMiB = sample.memoryLimitBytes / MIB
  }

  const cpu: SandboxMetrics['cpu'] = {}
  if (cpuCount !== undefined) cpu.count = cpuCount
  const memory: SandboxMetrics['memory'] = {}
  if (memoryTotalMiB !== undefined) memory.totalMiB = round1(memoryTotalMiB)

  let sampleWindowMs = 0
  if (sample === undefined || !available) {
    // Not metered yet, paused, or the runtime reports a stale/unavailable sample —
    // absent measurements, never fabricated zeros.
    unavailable.push('cpu.usedPct', 'memory')
  } else {
    if (
      sample.cumulativeAvailable &&
      sample.collectedAtMs !== undefined &&
      sample.cpuUsageTotalNs !== undefined
    ) {
      const { cores, windowMs } = cpuRates.update(
        sandboxId,
        source,
        sample.collectedAtMs,
        sample.cpuUsageTotalNs,
        sample.epochKey,
      )
      if (cores !== undefined && effectiveCpuLimit !== undefined && effectiveCpuLimit > 0) {
        cpu.usedPct = clampPercent((cores / effectiveCpuLimit) * 100)
        sampleWindowMs = windowMs
      } else {
        unavailable.push('cpu.usedPct')
      }
    } else {
      unavailable.push('cpu.usedPct')
    }

    if (sample.memoryCurrentBytes !== undefined) {
      memory.usedMiB = round1(sample.memoryCurrentBytes / MIB)
      if (memoryTotalMiB !== undefined && memoryTotalMiB > 0) {
        memory.usedPct = clampPercent((sample.memoryCurrentBytes / (memoryTotalMiB * MIB)) * 100)
      }
    } else {
      unavailable.push('memory')
    }
  }

  const network = mapMeteringNetwork(view.network, sandboxId)
  if (network === undefined) unavailable.push('network')

  return {
    sandboxId,
    source,
    sampledAt: new Date(nowMs).toISOString(),
    sampleWindowMs,
    durationMs: Math.max(0, Math.round(nowMs - startedAtMs)),
    cpu,
    memory,
    ...(network === undefined ? {} : { network }),
    // The runtime metering API does not expose guest filesystem/load/process figures.
    disk: { path: '/' },
    unavailable,
  }
}

/** Effective CPU cores used for mining-abuse utilization (finite workload limit preferred). */
export function meteringEffectiveCpuCores(
  view: CubeMeteringSandboxView,
  source: MeteringMetricsSource,
  sample: MeteringComputeSample | undefined,
): number | undefined {
  if (
    source === 'guest-workload' &&
    sample?.cpuLimitMillicores !== undefined &&
    sample.cpuLimitMillicores > 0
  ) {
    return sample.cpuLimitMillicores / 1_000
  }
  const allocated = finiteNonNegative(view.allocated_cpu_milli)
  return allocated !== undefined && allocated > 0 ? allocated / 1_000 : undefined
}

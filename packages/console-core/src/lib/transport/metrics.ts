import type { SandboxMetrics } from '@corevelos/contract'

import { api } from '../api/core-endpoints'

/**
 * Resource use, read through the control plane's metrics route (`source=host`).
 *
 * The numbers are Cubelet's own cgroup counters for the sandbox, scraped from the node
 * **outside the guest**. That is the whole reason this is on by default: reading it runs
 * nothing inside the sandbox, so it costs no guest compute and — unlike a `/proc` sample —
 * never wakes a paused one. A paused sandbox simply stops exporting, which arrives as an
 * absent reading, drawn as a gap.
 *
 * Two honesties follow from the source:
 *
 * - CPU is a counter, so a percentage is a rate across samples. The **first** reading after
 *   sampling starts carries no CPU percentage; it fills in one interval later. The control
 *   plane forms the rate and divides by the sandbox's allocated vCPUs.
 * - Memory is the host cgroup charge for the sandbox — the honest "what this sandbox is
 *   costing in RAM", though it includes the VMM and is skewed a little by pages shared with
 *   a snapshot it was forked from. Total is the allocation.
 *
 * Disk, load and process count are not in this feed; they arrive in `unavailable` and are
 * drawn as gaps. Every field is optional, which is the contract's doing — a measurement the
 * source did not report comes back absent and is named, never substituted with a zero.
 */

export interface ResourceSample {
  network?: SandboxMetrics['network']
  atMs: number
  /** The interval the CPU ratio is averaged over, as the control plane measured it. */
  sampleWindowMs: number
  /** `null` when this sample carries no CPU reading. Charted as a gap, never as 0. */
  cpuPercent: number | null
  cpuCount: number | undefined
  memUsedMiB: number | undefined
  memTotalMiB: number | undefined
  memPercent: number | undefined
  /** Which filesystem the disk figures describe. Absent figures still name the path. */
  diskPath: string
  diskUsedMiB: number | undefined
  diskTotalMiB: number | undefined
  diskPercent: number | undefined
  loadAverage1m: number | undefined
  processCount: number | undefined
  uptimeSeconds: number | undefined
  /** Measurement names the source could not supply, verbatim from the API. */
  unavailable: readonly string[]
}

export interface MetricsTransport {
  readonly kind: 'probe' | 'native'
  /** Reads host counters without running a guest command or waking a paused sandbox. */
  sample(sandboxId: string, signal?: AbortSignal, source?: 'host' | 'guest-workload'): Promise<ResourceSample>
}

/** `sampledAt` is ISO-8601 from the server; a bad clock is not worth a broken chart. */
function sampledAtMs(metrics: SandboxMetrics): number {
  const parsed = Date.parse(metrics.sampledAt)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

class NativeMetricsTransport implements MetricsTransport {
  readonly kind = 'native' as const

  async sample(sandboxId: string, signal?: AbortSignal, source: 'host' | 'guest-workload' = 'host'): Promise<ResourceSample> {
    const metrics = await api.metrics(sandboxId, source, signal)
    return {
      ...(metrics.network === undefined ? {} : { network: metrics.network }),
      atMs: sampledAtMs(metrics),
      sampleWindowMs: metrics.sampleWindowMs,
      // `undefined` is normalised to `null` so a gap has one representation on the
      // way into the chart instead of two the renderer would have to know about.
      cpuPercent: metrics.cpu.usedPct ?? null,
      cpuCount: metrics.cpu.count,
      memUsedMiB: metrics.memory.usedMiB,
      memTotalMiB: metrics.memory.totalMiB,
      memPercent: metrics.memory.usedPct,
      diskPath: metrics.disk.path,
      diskUsedMiB: metrics.disk.usedMiB,
      diskTotalMiB: metrics.disk.totalMiB,
      diskPercent: metrics.disk.usedPct,
      loadAverage1m: metrics.load?.one,
      processCount: metrics.processCount,
      uptimeSeconds: metrics.uptimeSeconds,
      unavailable: metrics.unavailable,
    }
  }
}

export const metricsTransport: MetricsTransport = new NativeMetricsTransport()

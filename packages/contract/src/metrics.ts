import { z } from 'zod'

/**
 * One sandbox's resource sample, built from Corevelos-runtime's metering API.
 *
 * `host` and `guest-workload` are the two runtime compute cgroup views. Neither
 * runs anything inside the guest and neither wakes a paused sandbox. They measure
 * different cgroups and keep separate CPU-rate baselines. Every measurement is
 * optional: absent means unavailable, never zero.
 */

const Percent = z.number().min(0).max(100)

export const CpuMetricsSchema = z.object({
  count: z.number().int().positive().optional().describe('vCPUs the guest kernel can see.'),
  /**
   * Busy time over `sampleWindowMs`, as a percentage of the effective CPU limit.
   *
   * Computed from two cumulative cgroup CPU-counter samples, so it is an average over
   * the window and not an instant. The first reading after sampling starts (or after
   * an epoch reset) has no percentage and names `cpu.usedPct` in `unavailable`.
   */
  usedPct: Percent.optional(),
})

export const MemoryMetricsSchema = z.object({
  totalMiB: z.number().nonnegative().optional(),
  /**
   * Memory charged to the selected cgroup. For `host` this includes the VMM; for
   * `guest-workload` it is the workload container's cgroup only. Total is the finite
   * workload cgroup limit when present, otherwise the sandbox allocation.
   */
  usedMiB: z.number().nonnegative().optional(),
  /** Not currently reported by runtime metering; kept for wire compatibility. */
  availableMiB: z.number().nonnegative().optional(),
  usedPct: Percent.optional(),
})

export const DiskMetricsSchema = z.object({
  /** The filesystem measured. Always the guest's root today. */
  path: z.string(),
  totalMiB: z.number().nonnegative().optional(),
  usedMiB: z.number().nonnegative().optional(),
  availableMiB: z.number().nonnegative().optional(),
  /**
   * Used against total, so it can differ from `100 - available/total`: a root filesystem
   * reserves blocks for root that are counted as neither.
   */
  usedPct: Percent.optional(),
})

export const LoadMetricsSchema = z.object({
  one: z.number().nonnegative(),
  five: z.number().nonnegative(),
  fifteen: z.number().nonnegative(),
})

export const SandboxMetricsSchema = z.object({
  sandboxId: z.string(),
  /**
   * Which runtime metering cgroup view the numbers came from. They are not
   * interchangeable, so they keep separate CPU-rate baselines:
   *
   * - `host` — the host-sandbox cgroup counters (includes the VMM). Memory is the
   *   host cgroup charge, and CPU is a rate across runtime collection samples divided
   *   by the sandbox allocation. The first reading carries no `cpu.usedPct`.
   * - `guest-workload` — the guest workload container cgroup counters, excluding
   *   management processes. CPU uses the finite workload limit when present and resets
   *   its baseline on epoch changes.
   *
   * Neither source runs inside the guest, costs guest compute, or wakes a paused
   * sandbox. Disk, load, process count and uptime are not exposed by runtime metering
   * and arrive in `unavailable`.
   */
  source: z.enum(['host', 'guest-workload']),
  /** ISO-8601, from the control plane's clock — the guest's may not be synchronised. */
  sampledAt: z.string(),
  /**
   * The window `cpu.usedPct` is averaged over: the elapsed runtime collection time
   * between the two counter samples the rate was formed from (`0` until a rate exists).
   */
  sampleWindowMs: z.number().int().nonnegative(),
  /** Round trip to the source and back, so a caller can tell a slow sandbox from a slow link. */
  durationMs: z.number().int().nonnegative(),
  cpu: CpuMetricsSchema,
  memory: MemoryMetricsSchema,
  /** Node datapath counters, attributed by the native sandbox IP. Frame bytes,
   * not application payload or billing usage. Missing means unavailable. */
  network: z.object({
    ingressBytes: z.number().nonnegative().optional(),
    ingressPackets: z.number().nonnegative().optional(),
    ingressDropBytes: z.number().nonnegative().optional(),
    ingressDropPackets: z.number().nonnegative().optional(),
    egressBytes: z.number().nonnegative().optional(),
    egressPackets: z.number().nonnegative().optional(),
    egressDropBytes: z.number().nonnegative().optional(),
    egressDropPackets: z.number().nonnegative().optional(),
    snatAllocationFailures: z.number().nonnegative().optional(),
  }).optional(),
  disk: DiskMetricsSchema,
  load: LoadMetricsSchema.optional(),
  /** Guest uptime. Survives a pause/resume cycle only as far as the guest clock does. */
  uptimeSeconds: z.number().nonnegative().optional(),
  processCount: z.number().int().nonnegative().optional(),
  /**
   * Named measurements the source did not return, so a client can say "disk unknown"
   * instead of drawing an empty gauge. Empty on a healthy sample.
   */
  unavailable: z.array(z.string()),
})

/**
 * Which runtime metering cgroup view `GET /sandboxes/{id}/metrics` should read.
 *
 * `host` is the default: the host-sandbox cgroup counters, read through runtime
 * metering without touching the guest or waking a paused sandbox. `guest-workload`
 * selects the workload container cgroup when finer attribution is needed.
 */
export const SandboxMetricsQuerySchema = z.object({
  source: z.enum(['host', 'guest-workload']).default('host'),
})

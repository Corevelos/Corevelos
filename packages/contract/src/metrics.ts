import { z } from 'zod'

/**
 * One sandbox's resource sample. `guest` executes a /proc/df sampler;
 * `host` and `guest-workload` read Cubelet exports without waking the VM.
 * Workload collection requires a compatible guest agent and enabled collector.
 * These sources measure different things and must have separate rate/history
 * baselines. Every measurement is optional: absent means unavailable, never zero.
 */

const Percent = z.number().min(0).max(100)

export const CpuMetricsSchema = z.object({
  count: z.number().int().positive().optional().describe('vCPUs the guest kernel can see.'),
  /**
   * Busy time over `sampleWindowMs`, as a percentage of one CPU-second per CPU.
   *
   * Computed from two `/proc/stat` reads, so it is an average over the window and not an
   * instant. A short window makes it coarse: at the usual 100 Hz tick a 250 ms window has
   * only ~25 jiffies per CPU to divide, which is why this is reported to one decimal and
   * no further.
   */
  usedPct: Percent.optional(),
})

export const MemoryMetricsSchema = z.object({
  totalMiB: z.number().nonnegative().optional(),
  /**
   * `MemTotal - MemAvailable`, which is what a person means by "used": page cache and
   * reclaimable slab do not count, because the kernel will give them back under pressure.
   * `MemFree` alone would make a healthy Linux guest look permanently full.
   */
  usedMiB: z.number().nonnegative().optional(),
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
   * Where the numbers came from, because the two sources are not interchangeable:
   *
   * - `guest` — a script run inside the sandbox over envd (`/proc`, `df`). Everything
   *   here (CPU, memory, disk, load, processes) but it costs a command in the guest and
   *   **wakes a paused sandbox**.
   * - `host` — Cubelet's cgroup counters scraped from the node, outside the guest. Free,
   *   never wakes a paused sandbox, but CPU/memory only: disk, load and processes are not
   *   exported and arrive in `unavailable`. Memory is the host cgroup charge (it includes
   *   the VMM and is skewed by shared snapshot pages), and CPU is a rate across samples,
   *   so the first reading after sampling starts carries no `cpu.usedPct`.
   * - `guest-workload` — guest container cgroup counters, excluding management
   *   processes. Collected through Cubelet without waking a paused guest. CPU
   *   uses finite workload limits and resets its rate baseline on epoch changes.
   */
  source: z.enum(['host', 'guest', 'guest-workload']),
  /** ISO-8601, from the control plane's clock — the guest's may not be synchronised. */
  sampledAt: z.string(),
  /**
   * The window `cpu.usedPct` is averaged over. For `guest` it is the gap between two
   * `/proc/stat` reads; for `host` it is the elapsed time between the two Cubelet counter
   * samples the rate was formed from (`0` until a rate exists).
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
 * Which source `GET /sandboxes/{id}/metrics` should read.
 *
 * `guest` is the default so existing callers keep the full `/proc` sample they already
 * receive; `host` is the cheap, pause-safe cgroup read that costs no guest compute. The
 * console asks for `host` explicitly.
 */
export const SandboxMetricsQuerySchema = z.object({
  source: z.enum(['host', 'guest', 'guest-workload']).default('guest'),
})

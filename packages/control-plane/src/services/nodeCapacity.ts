import { stripTrailingSlashes } from '../text-normalize.js'
/**
 * Installed node capacity — the *physical* ceiling of a compute node, measured
 * on the node itself, not the oversubscribed quota CubeOps advertises.
 *
 * The admin home page's Compute and Storage cards were summing the CubeOps node
 * inventory's `cpuTotal` / `memMbTotal`. Those are CubeMaster's *allocatable*
 * figures — deliberately oversubscribed (a 4-core / 8-thread, ~9.7 GiB host is
 * published as 16 vCPU / 12360 MB so more sandboxes can be placed than the metal
 * strictly holds). Summing them tells an operator the platform has hardware it
 * does not. This module answers the other question — "what is actually installed"
 * — the way billing answers "what is actually on disk": by measuring the node.
 *
 * Two sources, selected exactly like the storage probe (`billing/storageUsage.ts`):
 *
 *  - `LocalNodeCapacityProbe` — co-located reads: `os.cpus()` (logical CPUs =
 *    vCPU/threads), `/proc/cpuinfo` (distinct physical cores), `os.totalmem()`
 *    (MemTotal, so GPU-reserved RAM is already excluded — the real ceiling, not
 *    the DIMM size), and `fs.statfs()` on the sandbox-storage filesystem
 *    (total / used / free bytes). This is the single-node default and matches
 *    where the API runs today.
 *  - `NodeAgentCapacityProbe` — the same figures over HTTP from the per-node
 *    agent (`scripts/node-storage-agent.ts`, `GET /node-capacity`), for the day
 *    the control plane is not co-located with the Cube node.
 *
 * Honesty rule, mirrored from the dashboard and the storage probe: a figure is
 * real or it is absent. The CPU *count* and RAM *total* are readable on any node
 * the process runs on, so they are always present; live utilisation (CPU busy %
 * from `/proc/stat`, RAM used from `/proc/meminfo`) and storage are measured
 * independently and are `null` when they could not be read — never a fabricated
 * zero that would read as "idle" or "disk empty". Utilisation is real usage, not
 * the allocated cap the ledger sums; the dashboard shows the two side by side.
 */
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import os from 'node:os'

/** Bytes as measured on the node. Storage fields are null when unreadable. */
export interface NodeCapacityReport {
  /** Logical CPUs — the schedulable vCPU ceiling (equals `threads`). */
  vcpu: number
  /** Distinct physical cores (from `/proc/cpuinfo`); falls back to `threads`. */
  cores: number
  /** Hardware threads = logical CPUs. */
  threads: number
  /** CPU model string, when the node reports one. */
  cpuModel?: string
  /**
   * Live CPU busy across all logical CPUs, 0–100, sampled from `/proc/stat`.
   * This is real utilisation right now — never zero on a running host. Null when
   * it could not be sampled (non-Linux, restricted `/proc`); never a fabricated 0.
   */
  cpuUsedPercent: number | null
  /** Total installable RAM (MemTotal), in bytes. */
  memoryBytes: number
  /**
   * Live RAM in use = `MemTotal − MemAvailable` (from `/proc/meminfo`), in bytes —
   * the honest "genuinely consumed" figure (reclaimable cache is *not* counted as
   * used). Null when `/proc/meminfo` could not be read; never a fabricated 0.
   */
  memoryUsedBytes: number | null
  /** Total size of the sandbox-storage filesystem, in bytes. Null if unreadable. */
  storageTotalBytes: number | null
  /** Used bytes on that filesystem. Null if unreadable. */
  storageUsedBytes: number | null
  /** Available bytes on that filesystem. Null if unreadable. */
  storageFreeBytes: number | null
  rootStorageTotalBytes?: number | null
  rootStorageFreeBytes?: number | null
  /** Which node filesystem path was measured (for the drill-down / diagnostics). */
  storagePath: string | null
  /** How the node was read: co-located (`local`) or over HTTP (`agent`). */
  source: 'local' | 'agent'
  /** Compute nodes that contributed — one today (single node), forward-looking. */
  nodesMeasured: number
  /** When the node was measured (epoch ms). */
  measuredAt: number
  /** Older agents omit the source timestamp. The receipt time is display-only. */
  measurementTimeKnown?: boolean
}

/** The port both probes satisfy — the seam the platform route and tests bind to. */
export interface NodeCapacitySource {
  /** Measure installed capacity, or `null` if even CPU/RAM could not be read. */
  capacity(): Promise<NodeCapacityReport | null>
}

/** Races a promise against a deadline, so a wedged filesystem read cannot wedge a request. */
async function withTimeout<T>(ms: number, promise: Promise<T>): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('node capacity read timed out')), ms)
      if (typeof timer.unref === 'function') timer.unref()
    }),
  ])
}

/**
 * Distinct physical cores from `/proc/cpuinfo` — the `(physical id, core id)`
 * pairs, so hyperthreads on one core count once. Null when the file is absent
 * or carries no core topology (a VM that hides it, or a non-Linux host); the
 * caller then falls the core count back to the thread count, which is the
 * honest floor rather than an invented number.
 */
async function physicalCores(): Promise<number | null> {
  try {
    const text = await fs.readFile('/proc/cpuinfo', 'utf8')
    const pairs = new Set<string>()
    let physicalId = '0'
    for (const line of text.split('\n')) {
      const idx = line.indexOf(':')
      if (idx === -1) continue
      const key = line.slice(0, idx).trim()
      const value = line.slice(idx + 1).trim()
      if (key === 'physical id') physicalId = value
      else if (key === 'core id') pairs.add(`${physicalId}:${value}`)
    }
    return pairs.size > 0 ? pairs.size : null
  } catch {
    return null
  }
}

/** Aggregate CPU jiffy counters from the `/proc/stat` `cpu` summary line. */
interface CpuJiffies {
  /** Everything the CPU spent doing work or spinning — idle and iowait excluded. */
  busy: number
  /** busy + idle + iowait — the full wall-clock the counters cover. */
  total: number
}

/**
 * The aggregate `cpu` line of `/proc/stat`:
 *   cpu  user nice system idle iowait irq softirq steal guest guest_nice
 * Busy is total minus `idle` and `iowait` — iowait is the CPU *waiting*, not
 * working, so counting it as busy would overstate load on an I/O-bound host.
 * `guest`/`guest_nice` are already included in `user`/`nice` by the kernel, so
 * they are not re-added. Null when the line is absent or unparseable.
 */
async function readCpuJiffies(): Promise<CpuJiffies | null> {
  try {
    const text = await fs.readFile('/proc/stat', 'utf8')
    const line = text.split('\n').find((l) => l.startsWith('cpu '))
    if (line === undefined) return null
    const fields = line.trim().split(/\s+/).slice(1).map(Number)
    if (fields.length < 5 || fields.some((n) => !Number.isFinite(n))) return null
    const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields
    const total = user + nice + system + idle + iowait + irq + softirq + steal
    const busy = total - idle - iowait
    if (total <= 0) return null
    return { busy, total }
  } catch {
    return null
  }
}

/**
 * Live CPU busy across all logical CPUs, 0–100, from two `/proc/stat` reads
 * `intervalMs` apart (the delta is the only way to turn monotonic jiffy counters
 * into a "right now" rate). Null when either sample fails or the window is empty
 * — an honest "not measured", never a fabricated 0 that would read as idle.
 */
async function sampleCpuBusyPercent(intervalMs: number): Promise<number | null> {
  const first = await readCpuJiffies()
  if (first === null) return null
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
  const second = await readCpuJiffies()
  if (second === null) return null
  const totalDelta = second.total - first.total
  const busyDelta = second.busy - first.busy
  if (totalDelta <= 0) return null
  const percent = (busyDelta / totalDelta) * 100
  // Clamp: counter wrap or a scheduling hiccup can nudge a delta out of [0,100].
  return Math.max(0, Math.min(100, percent))
}

/**
 * Live RAM in use = `MemTotal − MemAvailable`, in bytes, from `/proc/meminfo`.
 * `MemAvailable` (not `MemFree`) is the honest denominator — it counts
 * reclaimable page cache as available, so "used" is what is genuinely consumed,
 * not cache the kernel would hand back on demand. `os.freemem()` is deliberately
 * *not* used as a fallback: it returns `MemFree`, which would count cache as used
 * and overstate the figure — a wrong number is worse than an honest null. Values
 * in `/proc/meminfo` are in kB. Null when either field is absent.
 */
async function readMemoryUsedBytes(): Promise<number | null> {
  try {
    const text = await fs.readFile('/proc/meminfo', 'utf8')
    const kb = (key: string): number | null => {
      const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(text)
      return match ? Number(match[1]) * 1024 : null
    }
    const total = kb('MemTotal')
    const available = kb('MemAvailable')
    if (total === null || available === null) return null
    return Math.max(0, total - available)
  } catch {
    return null
  }
}

/**
 * `statfs` the sandbox-storage filesystem, climbing to the nearest existing
 * ancestor when the configured path does not exist yet (a fresh node before
 * Cubelet has laid its tree) — every path under one mount reports that mount's
 * totals, so an ancestor gives the same answer. Returns null on any failure, so
 * storage degrades to "not measured" rather than to a wrong number.
 */
async function measureFilesystem(
  path: string,
): Promise<{ total: number; used: number; free: number; at: string } | null> {
  let current = path
  for (let hops = 0; hops < 8; hops++) {
    try {
      const stat = await fs.statfs(current)
      const blockSize = Number(stat.bsize)
      const total = Number(stat.blocks) * blockSize
      const free = Number(stat.bavail) * blockSize
      // Used is total minus what the OS itself can no longer hand out (`bfree`),
      // not minus `bavail`: the root-reserved slack is used-by-the-filesystem,
      // not free-for-sandboxes, and the card should not count it as headroom.
      const used = (Number(stat.blocks) - Number(stat.bfree)) * blockSize
      if (!Number.isFinite(total) || total <= 0) return null
      return { total, used: Math.max(0, used), free: Math.max(0, free), at: current }
    } catch {
      const parent = dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
  return null
}

export interface LocalNodeCapacityProbeOptions {
  /** A path on the sandbox-storage filesystem (reuses `BILLING_STORAGE_XFS_ROOT`). */
  storagePath: string
  /** Deadline for the whole measurement. Defaults to 10s, like the storage probe. */
  timeoutMs?: number
  /**
   * The `/proc/stat` sampling window for live CPU busy %. Two reads this far
   * apart turn the kernel's monotonic jiffy counters into a "right now" rate.
   * Defaults to 250ms — long enough to be representative, short enough to sit
   * well inside the measurement deadline.
   */
  cpuSampleMs?: number
}

/** Co-located capacity read: the API process is on the node it measures. */
export class LocalNodeCapacityProbe implements NodeCapacitySource {
  private readonly storagePath: string
  private readonly timeoutMs: number
  private readonly cpuSampleMs: number

  constructor(options: LocalNodeCapacityProbeOptions) {
    this.storagePath = stripTrailingSlashes(options.storagePath) || options.storagePath
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.cpuSampleMs = options.cpuSampleMs ?? 250
  }

  async capacity(): Promise<NodeCapacityReport | null> {
    try {
      return await withTimeout(this.timeoutMs, this.read())
    } catch {
      return null
    }
  }

  private async read(): Promise<NodeCapacityReport> {
    const cpus = os.cpus()
    const threads = cpus.length
    const cpuModel = cpus[0]?.model?.trim()
    // Live utilisation and the filesystem read run concurrently — the CPU sample
    // spends its window sleeping, so overlapping it costs no extra wall-clock.
    const [cores, cpuUsedPercent, memoryUsedBytes, fsStat, rootStat] = await Promise.all([
      physicalCores(),
      sampleCpuBusyPercent(this.cpuSampleMs),
      readMemoryUsedBytes(),
      measureFilesystem(this.storagePath),
      measureFilesystem('/'),
    ])
    const memoryBytes = os.totalmem()
    return {
      vcpu: threads,
      cores: cores ?? threads,
      threads,
      ...(cpuModel !== undefined && cpuModel.length > 0 ? { cpuModel } : {}),
      cpuUsedPercent,
      memoryBytes,
      memoryUsedBytes,
      storageTotalBytes: fsStat?.total ?? null,
      storageUsedBytes: fsStat?.used ?? null,
      storageFreeBytes: fsStat?.free ?? null,
      rootStorageTotalBytes: rootStat?.total ?? null,
      rootStorageFreeBytes: rootStat?.free ?? null,
      storagePath: fsStat?.at ?? null,
      source: 'local',
      nodesMeasured: 1,
      measuredAt: Date.now(),
    }
  }
}

export interface NodeAgentCapacityProbeOptions {
  /** The agent's base URL — same origin as `BILLING_STORAGE_AGENT_URL`. */
  baseUrl: string
  /** Bearer token — the agent's `STORAGE_AGENT_TOKEN`. */
  token: string
  timeoutMs?: number
}

/** Reads capacity from the per-node agent over HTTP — the non-co-located path. */
export class NodeAgentCapacityProbe implements NodeCapacitySource {
  private readonly baseUrl: string
  private readonly token: string
  private readonly timeoutMs: number

  constructor(options: NodeAgentCapacityProbeOptions) {
    this.baseUrl = stripTrailingSlashes(options.baseUrl)
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  async capacity(): Promise<NodeCapacityReport | null> {
    try {
      const response = await fetch(`${this.baseUrl}/node-capacity`, {
        headers: { authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!response.ok) return null
      const body: unknown = await response.json()
      return parseCapacity(body)
    } catch {
      return null
    }
  }
}

/** A non-negative finite number, or null — the agent's fields decoded defensively. */
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * The agent's `/node-capacity` JSON, decoded defensively. CPU/RAM are required
 * (an agent that cannot read them is unusable, so a missing one voids the whole
 * report → null → the route degrades); storage fields are optional and pass
 * through as null when the agent could not read the filesystem.
 */
export function parseCapacity(body: unknown): NodeCapacityReport | null {
  if (typeof body !== 'object' || body === null) return null
  const record = body as Record<string, unknown>
  const threads = num(record.threads) ?? num(record.vcpu)
  const vcpu = num(record.vcpu) ?? threads
  const memoryBytes = num(record.memoryBytes)
  if (threads === null || vcpu === null || memoryBytes === null) return null
  const cores = num(record.cores) ?? threads
  const cpuModel = typeof record.cpuModel === 'string' && record.cpuModel.length > 0 ? record.cpuModel : undefined
  // Live utilisation is optional and nullable — an agent that omits it (older
  // build) leaves the fields null rather than voiding an otherwise-valid report.
  const cpuUsedRaw = num(record.cpuUsedPercent)
  const cpuUsedPercent = cpuUsedRaw === null ? null : Math.max(0, Math.min(100, cpuUsedRaw))
  return {
    vcpu,
    cores,
    threads,
    ...(cpuModel !== undefined ? { cpuModel } : {}),
    cpuUsedPercent,
    memoryBytes,
    memoryUsedBytes: num(record.memoryUsedBytes),
    storageTotalBytes: num(record.storageTotalBytes),
    storageUsedBytes: num(record.storageUsedBytes),
    storageFreeBytes: num(record.storageFreeBytes),
    rootStorageTotalBytes: num(record.rootStorageTotalBytes),
    rootStorageFreeBytes: num(record.rootStorageFreeBytes),
    storagePath: typeof record.storagePath === 'string' ? record.storagePath : null,
    source: 'agent',
    nodesMeasured: num(record.nodesMeasured) ?? 1,
    measuredAt: num(record.measuredAt) ?? Date.now(),
    measurementTimeKnown: num(record.measuredAt) !== null,
  }
}

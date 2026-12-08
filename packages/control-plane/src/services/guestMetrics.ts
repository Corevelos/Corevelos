import type { SandboxMetrics } from '@corevelos/contract'

/**
 * Reading a sandbox's resource usage out of its own `/proc`.
 *
 * CubeAPI has no metrics route, so there is nothing to proxy: the only place these
 * numbers exist is inside the guest. This module is the whole of that mechanism —
 * one shell script that samples, and one parser that reads what it printed. Both
 * live here, together, because they are a single wire format and a change to either
 * alone is a bug.
 *
 * The parser is deliberately total: it never throws and it never invents. Anything
 * the script did not print, or printed unparseably, comes back absent and named in
 * `unavailable`, so the response can say "disk unknown" rather than "disk 0".
 */

/** The `/proc/stat` sampling interval. Long enough to divide, short enough to wait for. */
const SAMPLE_WINDOW_MS = 250

const KIB_PER_MIB = 1024

/**
 * The sampling script.
 *
 * Every line it prints is `<tag> <fields…>`, and every stage is individually
 * optional — a missing `nproc`, a kernel without `MemAvailable`, an image without
 * `df` each cost one measurement instead of the whole sample. It ends in `exit 0`
 * so that a false `[ -n … ]` test, which would otherwise be the script's exit
 * status, cannot make a perfectly good sample look like a failed command.
 *
 * CPU is two `/proc/stat` reads. The percentage divides one jiffy delta by another,
 * so it needs neither the kernel's tick rate nor a trustworthy clock; the `window`
 * line is reported for honesty about what the average covers, not used to compute it.
 */
export const GUEST_METRICS_SCRIPT = [
  `snap() { awk '/^cpu /{t=0;for(i=2;i<=NF;i++)t+=$i;printf "%s %s\\n", t, $5+$6}' /proc/stat 2>/dev/null; }`,
  `up() { cut -d' ' -f1 /proc/uptime 2>/dev/null; }`,
  `A=$(snap); UA=$(up)`,
  // Sub-second sleep is a coreutils extension. Where it is missing, a whole second
  // is a slow sample but still a correct one.
  `sleep ${SAMPLE_WINDOW_MS / 1000} 2>/dev/null || sleep 1`,
  `B=$(snap); UB=$(up)`,
  `[ -n "$A" ] && [ -n "$B" ] && echo "cpu $A $B"`,
  `[ -n "$UA" ] && [ -n "$UB" ] && echo "window $UA $UB"`,
  `[ -n "$UB" ] && echo "uptime $UB"`,
  `(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null) | head -1 | sed 's/^/cpus /'`,
  `awk '/^(MemTotal|MemAvailable|MemFree):/{printf "mem %s %s\\n", substr($1,1,length($1)-1), $2}' /proc/meminfo 2>/dev/null`,
  `cut -d' ' -f1-3 /proc/loadavg 2>/dev/null | sed 's/^/load /'`,
  `df -kP / 2>/dev/null | awk 'NR==2{printf "disk / %s %s %s\\n", $2, $3, $4}'`,
  `ls -1d /proc/[0-9]* 2>/dev/null | wc -l | sed 's/^[[:space:]]*//;s/^/procs /'`,
  `exit 0`,
].join('\n')

/** The measurements a caller may find in `unavailable`, spelled once. */
export const METRIC_NAMES = {
  cpuCount: 'cpu.count',
  cpuUsedPct: 'cpu.usedPct',
  memory: 'memory',
  disk: 'disk',
  load: 'load',
  uptime: 'uptimeSeconds',
  processCount: 'processCount',
} as const

/** The root filesystem is the only one sampled; named so the wire says which. */
const DISK_PATH = '/'

/** Finite and non-negative, or nothing. Guards against `NaN`, `Infinity` and junk. */
function num(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function mib(kib: number | undefined): number | undefined {
  return kib === undefined ? undefined : round(kib / KIB_PER_MIB, 1)
}

function round(value: number, places: number): number {
  const scale = 10 ** places
  return Math.round(value * scale) / scale
}

/** Clamped because a percentage outside 0–100 fails the contract, and a bad sample
 *  should degrade to "unknown" rather than 500 on its way out. */
function pct(part: number, whole: number): number | undefined {
  if (whole <= 0) return undefined
  return round(Math.min(100, Math.max(0, (part / whole) * 100)), 1)
}

type Parsed = Omit<SandboxMetrics, 'sandboxId' | 'source' | 'sampledAt' | 'durationMs'>

/**
 * Turns the script's output into the response body's measurements.
 *
 * Unknown tags are ignored rather than rejected: a future script may print more,
 * and an older control plane reading a newer guest should lose a field, not a sample.
 */
export function parseGuestMetrics(stdout: string): Parsed {
  const fields = new Map<string, string[]>()
  const mem = new Map<string, number>()

  for (const line of stdout.split('\n')) {
    const parts = line.trim().split(/\s+/)
    const tag = parts[0]
    if (tag === undefined || tag === '') continue
    if (tag === 'mem') {
      const value = num(parts[2])
      if (parts[1] !== undefined && value !== undefined) mem.set(parts[1], value)
      continue
    }
    // Last write wins, so a repeated tag cannot produce a half-parsed pair.
    fields.set(tag, parts.slice(1))
  }

  const unavailable: string[] = []
  const missing = (name: string): undefined => {
    unavailable.push(name)
    return undefined
  }

  // ── CPU ────────────────────────────────────────────────────────────────
  const cpuRow = fields.get('cpu') ?? []
  const totalA = num(cpuRow[0])
  const idleA = num(cpuRow[1])
  const totalB = num(cpuRow[2])
  const idleB = num(cpuRow[3])
  let usedPct: number | undefined
  if (totalA !== undefined && idleA !== undefined && totalB !== undefined && idleB !== undefined) {
    const totalDelta = totalB - totalA
    const idleDelta = idleB - idleA
    // A zero delta means the two reads landed in the same tick — the sleep was
    // skipped, or the guest was resumed between them. There is no percentage to
    // report, and 0% would read as "idle" rather than "unmeasured".
    usedPct = totalDelta > 0 ? pct(Math.max(0, totalDelta - idleDelta), totalDelta) : undefined
  }
  if (usedPct === undefined) missing(METRIC_NAMES.cpuUsedPct)

  const cpuCount = num(fields.get('cpus')?.[0])
  const count = cpuCount !== undefined && cpuCount >= 1 ? Math.trunc(cpuCount) : missing(METRIC_NAMES.cpuCount)

  // ── Memory ─────────────────────────────────────────────────────────────
  const memTotalKiB = mem.get('MemTotal')
  // `MemAvailable` is the kernel's own estimate and the only honest basis for
  // "used"; `MemFree` is the fallback, and a pessimistic one — it counts the page
  // cache as used, which makes a busy guest look fuller than it is.
  const memAvailableKiB = mem.get('MemAvailable') ?? mem.get('MemFree')
  const memoryUsedKiB =
    memTotalKiB !== undefined && memAvailableKiB !== undefined
      ? Math.max(0, memTotalKiB - memAvailableKiB)
      : undefined
  if (memTotalKiB === undefined || memAvailableKiB === undefined) missing(METRIC_NAMES.memory)

  // ── Disk ───────────────────────────────────────────────────────────────
  const diskRow = fields.get('disk') ?? []
  const diskTotalKiB = num(diskRow[1])
  const diskUsedKiB = num(diskRow[2])
  const diskAvailableKiB = num(diskRow[3])
  if (diskTotalKiB === undefined || diskUsedKiB === undefined) missing(METRIC_NAMES.disk)

  // ── Load, uptime, process count ────────────────────────────────────────
  const loadRow = fields.get('load') ?? []
  const [one, five, fifteen] = [num(loadRow[0]), num(loadRow[1]), num(loadRow[2])]
  const load = one !== undefined && five !== undefined && fifteen !== undefined ? { one, five, fifteen } : undefined
  if (load === undefined) missing(METRIC_NAMES.load)

  const uptimeSeconds = num(fields.get('uptime')?.[0])
  if (uptimeSeconds === undefined) missing(METRIC_NAMES.uptime)

  const processCountRaw = num(fields.get('procs')?.[0])
  const processCount = processCountRaw === undefined ? missing(METRIC_NAMES.processCount) : Math.trunc(processCountRaw)

  // The window the CPU average covers, as the guest itself timed it. Falls back to
  // the interval the script was asked for when `/proc/uptime` was unreadable.
  const windowRow = fields.get('window') ?? []
  const windowA = num(windowRow[0])
  const windowB = num(windowRow[1])
  const measuredWindowMs =
    windowA !== undefined && windowB !== undefined && windowB >= windowA
      ? Math.round((windowB - windowA) * 1000)
      : SAMPLE_WINDOW_MS

  return {
    sampleWindowMs: measuredWindowMs,
    cpu: {
      ...(count === undefined ? {} : { count }),
      ...(usedPct === undefined ? {} : { usedPct }),
    },
    memory: {
      ...(mib(memTotalKiB) === undefined ? {} : { totalMiB: mib(memTotalKiB) }),
      ...(mib(memoryUsedKiB) === undefined ? {} : { usedMiB: mib(memoryUsedKiB) }),
      ...(mib(memAvailableKiB) === undefined ? {} : { availableMiB: mib(memAvailableKiB) }),
      ...(memTotalKiB === undefined || memoryUsedKiB === undefined
        ? {}
        : { usedPct: pct(memoryUsedKiB, memTotalKiB) }),
    },
    disk: {
      path: diskRow[0] ?? DISK_PATH,
      ...(mib(diskTotalKiB) === undefined ? {} : { totalMiB: mib(diskTotalKiB) }),
      ...(mib(diskUsedKiB) === undefined ? {} : { usedMiB: mib(diskUsedKiB) }),
      ...(mib(diskAvailableKiB) === undefined ? {} : { availableMiB: mib(diskAvailableKiB) }),
      ...(diskTotalKiB === undefined || diskUsedKiB === undefined
        ? {}
        : { usedPct: pct(diskUsedKiB, diskTotalKiB) }),
    },
    ...(load === undefined ? {} : { load }),
    ...(uptimeSeconds === undefined ? {} : { uptimeSeconds: round(uptimeSeconds, 2) }),
    ...(processCount === undefined ? {} : { processCount }),
    unavailable,
  }
}

/** The guest-side budget for one sample: the window, plus room for a slow `df`. */
export const GUEST_METRICS_TIMEOUT_MS = 15_000

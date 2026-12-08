/**
 * Cubelet's host-side resource metrics — the free, guest-free alternative to the
 * `/proc` sampler in `guestMetrics.ts`.
 *
 * Cubelet exports per-sandbox cgroup counters on `http://<node>:9998/v1/metrics/resource`
 * (Prometheus text, no auth, `host_sandbox` scope). Reading them runs **nothing inside
 * the guest**: it is a host-side HTTP GET, so it costs no guest compute and — unlike the
 * `/proc` script — cannot wake a paused sandbox. A paused sandbox simply stops exporting,
 * which is how pause/resume is observed here rather than enforced.
 *
 * Measured on this fabric (v0.7.2, `host_sandbox` scope), the label is `sandbox_id` and it
 * equals our CubeAPI sandboxID verbatim. The series that exist:
 *
 *   cubesandbox_host_sandbox_cpu_usage_seconds_total   (counter)
 *   cubesandbox_host_sandbox_cpu_user_seconds_total    (counter)
 *   cubesandbox_host_sandbox_cpu_system_seconds_total  (counter)
 *   cubesandbox_host_sandbox_memory_current_bytes      (gauge)
 *   …plus cpu throttling counters and memory_failures_total.
 *
 * What is deliberately NOT here: no `cpu_limit_cores`/`memory_limit_bytes` gauges unless
 * the cgroup limit is finite (ours is not), so the *denominators* for a percentage come
 * from the sandbox's allocation (`cpuCount`, `memoryMB`), never from this feed. And CPU is
 * a counter, so a percentage is a rate across two samples — the first reading has no rate.
 *
 * This module is the whole mechanism: a total parser that never throws and never invents,
 * a per-node-serialized scraper (Cubelet caps simultaneous scrapes), and a per-sandbox
 * rate tracker. Absent means "not exporting" (paused, gone, or first sample), never zero.
 */

/** Cubelet's resource-metrics listener. Host-local or per-node on the management net. */
export const CUBELET_METRICS_PORT = 9998
export const CUBELET_METRICS_PATH = '/v1/metrics/resource'

const networkFields = {
  ingress_bytes_total: 'ingressBytes', ingress_packets_total: 'ingressPackets',
  ingress_drop_bytes_total: 'ingressDropBytes', ingress_drop_packets_total: 'ingressDropPackets',
  egress_bytes_total: 'egressBytes', egress_packets_total: 'egressPackets',
  egress_drop_bytes_total: 'egressDropBytes', egress_drop_packets_total: 'egressDropPackets',
  snat_alloc_failures_total: 'snatAllocationFailures',
} as const
export type NetworkSample = Partial<Record<typeof networkFields[keyof typeof networkFields], number>>

/** Keep IP identities separate; fleet SNAT/session gauges never enter tenant responses. */
export function parseCubeletNetworkMetrics(body: string): Map<string, NetworkSample> {
  const samples = new Map<string, NetworkSample>()
  if (!/^cubesandbox_network_exporter_up\{source="sandbox"\}\s+1\s*$/m.test(body)) return samples
  for (const line of body.split('\n')) {
    const match = /^cubesandbox_network_sandbox_(\w+)\{([^}]*)\}\s+(\S+)\s*$/.exec(line)
    if (!match) continue
    const field = networkFields[match[1] as keyof typeof networkFields]
    const ip = /(?:^|,)\s*sandbox_ip="([0-9.]+)"/.exec(match[2]!)?.[1]
    const value = num(match[3])
    if (!field || !ip || value === undefined) continue
    const sample = samples.get(ip) ?? {}
    sample[field] = value
    samples.set(ip, sample)
  }
  return samples
}

/** The `host_sandbox` series prefix, measured on the live fabric. */
const PREFIX = 'cubesandbox_host_sandbox_'

/** One sandbox's host-cgroup sample, exactly what the feed carried. Counters are
 *  cumulative since the cgroup baseline; `memoryCurrentBytes` is a point-in-time gauge. */
export interface HostSandboxSample {
  sandboxId: string
  metricsEpochStart?: number
  cpuLimitCores?: number
  memoryLimitBytes?: number
  cpuUsageSeconds: number
  cpuUserSeconds?: number
  cpuSystemSeconds?: number
  cpuThrottledSeconds?: number
  memoryCurrentBytes?: number
}

/** Finite and non-negative, or nothing. Prometheus prints `9.6e+07`; `Number` reads it. */
function num(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * Parse a Cubelet resource-metrics body into one sample per running sandbox.
 *
 * Total by construction: comment lines, blank lines, unknown families and unparseable
 * numbers are skipped, so a future Cubelet that adds a series costs this nothing. A body
 * with no `cpu_usage_seconds_total` for a sandbox yields no entry for it — an empty body
 * (the documented idle-host response) yields an empty map, never a zeroed sandbox.
 */
export function parseCubeletResourceMetrics(body: string, scope: 'host' | 'guest-workload' = 'host'): Map<string, HostSandboxSample> {
  const prefix = scope === 'host' ? PREFIX : 'cubesandbox_guest_workload_'
  const byId = new Map<string, HostSandboxSample>()

  const get = (id: string): HostSandboxSample => {
    const existing = byId.get(id)
    if (existing !== undefined) return existing
    const fresh: HostSandboxSample = { sandboxId: id, cpuUsageSeconds: 0 }
    byId.set(id, fresh)
    return fresh
  }

  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || !line.startsWith(prefix)) continue
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}\s+(.+)$/.exec(line)
    if (match === null || match[1] === undefined) continue
    const metric = match[1].slice(prefix.length)
    const labelBlock = match[2] ?? ''
    const value = num((match[3] ?? '').trim())
    if (value === undefined) continue

    const idMatch = /sandbox_id\s*=\s*"([^"]*)"/.exec(labelBlock)
    const sandboxId = idMatch?.[1]
    if (sandboxId === undefined || sandboxId === '') continue

    const sample = get(sandboxId)
    switch (metric) {
      case 'cpu_usage_seconds_total':
        sample.cpuUsageSeconds = value
        break
      case 'cpu_user_seconds_total':
        sample.cpuUserSeconds = value
        break
      case 'cpu_system_seconds_total':
        sample.cpuSystemSeconds = value
        break
      case 'cpu_throttled_seconds_total':
        sample.cpuThrottledSeconds = value
        break
      case 'metrics_epoch_start_time_seconds': sample.metricsEpochStart = value; break
      case 'cpu_limit_cores': sample.cpuLimitCores = value > 0 ? value : undefined; break
      case 'memory_limit_bytes': sample.memoryLimitBytes = value > 0 ? value : undefined; break
      case 'memory_current_bytes':
        sample.memoryCurrentBytes = value
        break
      default:
        break
    }
  }

  // A row that carried neither a CPU counter nor a memory gauge is not a usable sample
  // (a stray label with no measurement); dropping it keeps "present in the map" meaning
  // "exporting". A genuinely idle running sandbox still has memory_current_bytes > 0.
  for (const [id, sample] of byId) {
    if (sample.cpuUsageSeconds === 0 && sample.memoryCurrentBytes === undefined) byId.delete(id)
  }
  return byId
}

/**
 * Scrapes one node's resource-metrics endpoint, serialized per node.
 *
 * Cubelet caps simultaneous scrapes (the third gets 503), so this keeps at most one
 * in-flight request per node and coalesces callers that arrive during it. It never
 * throws: a dead node, a timeout, or a non-200 all resolve to an empty map, because a
 * metrics scrape failing is a gap to draw, not an error to surface. Scraping is a plain
 * host-side GET — it touches no guest and cannot wake a paused sandbox.
 */
export interface CubeletScraperOptions {
  fetch?: typeof fetch
  timeoutMs?: number
  port?: number
}

export class CubeletScraper {
  private readonly doFetch: typeof fetch
  private readonly timeoutMs: number
  private readonly port: number
  private readonly inFlight = new Map<string, Promise<Map<string, HostSandboxSample>>>()
  private readonly networkInFlight = new Map<string, Promise<Map<string, NetworkSample>>>()

  constructor(options: CubeletScraperOptions = {}) {
    this.doFetch = options.fetch ?? fetch
    this.timeoutMs = options.timeoutMs ?? 4_000
    this.port = options.port ?? CUBELET_METRICS_PORT
  }

  /** The samples a node is exporting right now, keyed by sandboxId. Empty on any failure. */
  async scrapeNode(node: string, scope: 'host' | 'guest-workload' = 'host'): Promise<Map<string, HostSandboxSample>> {
    const cacheKey = node + ":" + scope
    const pending = this.inFlight.get(cacheKey)
    if (pending !== undefined) return pending
    const run = this.scrapeOnce(node, scope).finally(() => this.inFlight.delete(cacheKey))
    this.inFlight.set(cacheKey, run)
    return run
  }

  async scrapeNetwork(node: string): Promise<Map<string, NetworkSample>> {
    const pending = this.networkInFlight.get(node)
    if (pending) return pending
    const run = (async () => {
      try {
        const response = await this.doFetch(`http://${node}:${this.port}/v1/metrics/network`, {
          signal: AbortSignal.timeout(this.timeoutMs),
        })
        return response.ok ? parseCubeletNetworkMetrics(await response.text()) : new Map<string, NetworkSample>()
      } catch { return new Map<string, NetworkSample>() }
    })().finally(() => this.networkInFlight.delete(node))
    this.networkInFlight.set(node, run)
    return run
  }

  private async scrapeOnce(node: string, scope: 'host' | 'guest-workload'): Promise<Map<string, HostSandboxSample>> {
    try {
      const res = await this.doFetch(`http://${node}:${this.port}${CUBELET_METRICS_PATH}`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!res.ok) return new Map()
      return parseCubeletResourceMetrics(await res.text(), scope)
    } catch {
      return new Map()
    }
  }
}

/**
 * Turns a CPU-seconds counter into cores-consumed, across two samples.
 *
 * CPU in this feed is a cumulative counter refreshed on Cubelet's own ~5 s collection
 * timer, so a single reading carries no rate and two readings inside one collection
 * window are identical. The tracker therefore holds the last *distinct* reading per
 * sandbox and divides the delta by the real elapsed time between the two distinct values.
 *
 * It handles the two ways the counter lies: it goes backwards on an epoch reset
 * (create/clone/rollback rebaselines the cgroup) — treated as a reset, rate withheld
 * until a new pair forms; and it repeats within a collection window — the last computed
 * rate is carried rather than reported as a drop to zero.
 */
export class CpuRateTracker {
  private readonly last = new Map<
    string,
    { atMs: number; usageSeconds: number; epoch?: number; cores: number | undefined; windowMs: number }
  >()
  private readonly ttlMs: number

  constructor(options: { ttlMs?: number } = {}) {
    // Forget a sandbox not seen for a while so a reused id cannot inherit a stale baseline.
    this.ttlMs = options.ttlMs ?? 120_000
  }

  /**
   * Cores consumed as of this sample and the window the rate covers. `cores` is
   * `undefined` while a rate cannot yet be formed (first sample, or just after a reset),
   * and `windowMs` is `0` in that case.
   */
  update(sandboxId: string, atMs: number, usageSeconds: number, epoch?: number): { cores: number | undefined; windowMs: number } {
    const prev = this.last.get(sandboxId)
    if (prev === undefined || epoch !== prev.epoch || atMs - prev.atMs > this.ttlMs) {
      this.last.set(sandboxId, { atMs, usageSeconds, ...(epoch === undefined ? {} : { epoch }), cores: undefined, windowMs: 0 })
      return { cores: undefined, windowMs: 0 }
    }
    if (usageSeconds < prev.usageSeconds) {
      // Counter went backwards: epoch reset. Rebaseline, withhold the rate.
      this.last.set(sandboxId, { atMs, usageSeconds, ...(epoch === undefined ? {} : { epoch }), cores: undefined, windowMs: 0 })
      return { cores: undefined, windowMs: 0 }
    }
    if (usageSeconds === prev.usageSeconds) {
      // Same collection window: no new data. Carry the last rate, keep the old baseline
      // so the next distinct value divides by the full elapsed time.
      return { cores: prev.cores, windowMs: prev.windowMs }
    }
    const windowMs = atMs - prev.atMs
    const cores = windowMs > 0 ? Math.max(0, (usageSeconds - prev.usageSeconds) / (windowMs / 1_000)) : undefined
    this.last.set(sandboxId, { atMs, usageSeconds, ...(epoch === undefined ? {} : { epoch }), cores, windowMs })
    return { cores, windowMs }
  }

  /** Drop a sandbox's baseline — called when it is known gone, so nothing leaks. */
  forget(sandboxId: string): void {
    this.last.delete(sandboxId)
  }
}

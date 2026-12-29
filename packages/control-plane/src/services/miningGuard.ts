import type { SandboxNetworkPolicy } from '@corevelos/contract'

/** Common crypto-mining Stratum TCP ports blocked or flagged on trial sandboxes. */
export const STRATUM_PORTS = [3333, 4444, 5555, 7777, 8333, 8888, 9999, 14433, 14444, 45560] as const

/** Known mining-pool base domains blocked by default anti-mining egress helpers. */
export const STRATUM_POOL_SUFFIXES = [
  'minexmr.com',
  'nanopool.org',
  'f2pool.com',
  '2miners.com',
  'supportxmr.com',
  'hashvault.pro',
  'nicehash.com',
  'poolin.com',
  'antpool.com',
  'ethermine.org',
  'flypool.org',
  'unmineable.com',
  'herominers.com',
  'c3pool.org',
  'moneroocean.stream',
] as const

/**
 * Default CIDR/IP entries appended to `denyOut` when mining-pool blocking is enabled.
 *
 * Hostname/wildcard patterns belong to `STRATUM_POOL_SUFFIXES` (for host telemetry
 * inspection), never `denyOut`: CubeMaster's `EnsureNetwork` strictly parses IPs and
 * CIDRs in `denyOut` and rejects domain strings with error 130547.
 */
export const ANTI_MINING_DENY_TARGETS: readonly string[] = []

const STRATUM_SIGNATURES = [
  'stratum+tcp://',
  'stratum+ssl://',
  'mining.subscribe',
  'mining.authorize',
  'mining.notify',
  'mining.submit',
  'mining.set_difficulty',
  'randomx',
] as const

/** Fast substring scan for Stratum JSON-RPC mining handshakes in logs or payloads. */
export function containsStratumSignature(input: string | Buffer): boolean {
  const text = (typeof input === 'string' ? input : input.toString('utf8')).toLowerCase()
  for (const sig of STRATUM_SIGNATURES) {
    if (text.includes(sig)) return true
  }
  return text.includes('"method":"login"') && (text.includes('"agent"') || text.includes('"pass"'))
}

/** Matches exact mining-pool hostnames or any subdomain (ignoring optional `:port`). */
export function isMiningPoolHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')
  if (!clean) return false
  return STRATUM_POOL_SUFFIXES.some(suffix => clean === suffix || clean.endsWith(`.${suffix}`))
}

/**
 * Narrow, zero-false-positive command guard for explicit crypto-mining
 * Stratum URIs or known mining-pool endpoints. Intentionally avoids generic
 * keywords so legitimate compilers, builds, and developer workloads never trip.
 */
export function containsDirectMiningCommand(command: string): boolean {
  const lower = command.toLowerCase()
  if (lower.includes('stratum+tcp://') || lower.includes('stratum+ssl://')) return true
  for (const suffix of STRATUM_POOL_SUFFIXES) {
    if (lower.includes(suffix)) return true
  }
  return false
}

/** Returns a merged SandboxNetworkPolicy including any configured IP/CIDR mining-pool blocks. */
export function mergeAntiMiningDenyOut(base: SandboxNetworkPolicy = {}): SandboxNetworkPolicy {
  if (ANTI_MINING_DENY_TARGETS.length === 0) return { ...base }
  const existing = base.denyOut ?? []
  const merged = Array.from(new Set([...existing, ...ANTI_MINING_DENY_TARGETS]))
  return {
    ...base,
    denyOut: merged,
  }
}

export interface CpuAbuseVerdict {
  flagged: boolean
  reason?: 'sustained_cpu_zero_ingress'
  utilization?: number
  sustainedMs: number
}

interface TrackedSandbox {
  lastSampleAtMs: number
  lastCpuSeconds: number
  lastIngressBytes?: number
  highSinceMs: number | null
}

/** Minimal cumulative CPU sample consumed by the abuse tracker. */
export interface CpuAbuseSample {
  sandboxId: string
  cpuUsageSeconds: number
}

/** Minimal cumulative network sample consumed by the abuse tracker. */
export interface CpuAbuseNetworkSample {
  ingressBytes?: number
}

/**
 * Tracks consecutive host cgroup samples to detect crypto-miners running at >=90%
 * allocated CPU with negligible HTTP/ingress traffic over a sustained window.
 *
 * Short compile bursts (<5 minutes) and legitimate web servers serving real ingress
 * traffic are never flagged.
 */
export class SustainedCpuAbuseTracker {
  private readonly sandboxes = new Map<string, TrackedSandbox>()

  constructor(private readonly options: {
    cpuThreshold?: number
    sustainMs?: number
    maxIdleIngressBytesPerMin?: number
    maxSampleGapMs?: number
  } = {}) {}

  private get cpuThreshold() { return this.options.cpuThreshold ?? 0.90 }
  private get sustainMs() { return this.options.sustainMs ?? 5 * 60_000 }
  private get maxIdleIngressBytesPerMin() { return this.options.maxIdleIngressBytesPerMin ?? 64 * 1024 }

  record(input: {
    sample: CpuAbuseSample
    allocatedCores: number
    network?: CpuAbuseNetworkSample
    nowMs: number
  }): CpuAbuseVerdict {
    const { sample, allocatedCores, network, nowMs } = input
    const prev = this.sandboxes.get(sample.sandboxId)
    const ingress = network?.ingressBytes

    if (!prev || sample.cpuUsageSeconds < prev.lastCpuSeconds || nowMs <= prev.lastSampleAtMs ||
        nowMs - prev.lastSampleAtMs > (this.options.maxSampleGapMs ?? 60_000) || ingress === undefined ||
        (prev.lastIngressBytes !== undefined && ingress < prev.lastIngressBytes)) {
      if (!prev && this.sandboxes.size >= 4096) {
        const oldest = this.sandboxes.keys().next().value
        if (oldest !== undefined) this.sandboxes.delete(oldest)
      }
      this.sandboxes.set(sample.sandboxId, {
        lastSampleAtMs: nowMs,
        lastCpuSeconds: sample.cpuUsageSeconds,
        lastIngressBytes: ingress,
        highSinceMs: null,
      })
      return { flagged: false, sustainedMs: 0 }
    }

    const elapsedSeconds = (nowMs - prev.lastSampleAtMs) / 1000
    const cpuDelta = sample.cpuUsageSeconds - prev.lastCpuSeconds
    const cores = Math.max(0.25, allocatedCores)
    const utilization = cpuDelta / (elapsedSeconds * cores)

    let ingressBytesPerMin = 0
    if (ingress !== undefined && prev.lastIngressBytes !== undefined && ingress >= prev.lastIngressBytes) {
      ingressBytesPerMin = ((ingress - prev.lastIngressBytes) / elapsedSeconds) * 60
    }

    prev.lastSampleAtMs = nowMs
    prev.lastCpuSeconds = sample.cpuUsageSeconds
    if (ingress !== undefined) prev.lastIngressBytes = ingress

    const suspiciousCpu = utilization >= this.cpuThreshold
    const idleIngress = ingressBytesPerMin <= this.maxIdleIngressBytesPerMin
    if (!suspiciousCpu || !idleIngress) {
      prev.highSinceMs = null
      return { flagged: false, utilization, sustainedMs: 0 }
    }

    if (prev.highSinceMs === null) {
      prev.highSinceMs = nowMs
      return { flagged: false, utilization, sustainedMs: 0 }
    }

    const sustainedMs = nowMs - prev.highSinceMs
    if (sustainedMs >= this.sustainMs) {
      return {
        flagged: true,
        reason: 'sustained_cpu_zero_ingress',
        utilization,
        sustainedMs,
      }
    }
    return { flagged: false, utilization, sustainedMs }
  }

  forget(sandboxId: string): void {
    this.sandboxes.delete(sandboxId)
  }
}

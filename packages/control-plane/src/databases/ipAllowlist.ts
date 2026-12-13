/**
 * Zero-dependency IPv4/IPv6 CIDR matching for Managed PostgreSQL IP allowlists.
 */
import net from 'node:net'

function normalizeIp(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('::ffff:')) {
    const v4 = trimmed.slice(7)
    if (net.isIPv4(v4)) return v4
  }
  return trimmed
}

function ipv4ToBigInt(ip: string): bigint | null {
  if (!net.isIPv4(ip)) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return (
    (BigInt(parts[0]!) << 24n) |
    (BigInt(parts[1]!) << 16n) |
    (BigInt(parts[2]!) << 8n) |
    BigInt(parts[3]!)
  )
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null
  const [leftRaw, rightRaw] = ip.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  if (missing < 0) return null
  const groups = ip.includes('::') ? [...left, ...Array<string>(missing).fill('0'), ...right] : left
  if (groups.length !== 8) return null
  let acc = 0n
  for (const g of groups) {
    const val = Number.parseInt(g, 16)
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null
    acc = (acc << 16n) | BigInt(val)
  }
  return acc
}

export function ipMatchesCidr(clientIpRaw: string, cidrEntry: string): boolean {
  const clientIp = normalizeIp(clientIpRaw)
  const [networkRaw, prefixRaw] = cidrEntry.trim().split('/')
  if (!networkRaw) return false
  const network = normalizeIp(networkRaw)

  if (net.isIPv4(clientIp) && net.isIPv4(network)) {
    const prefix = prefixRaw === undefined ? 32 : Number(prefixRaw)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
    const a = ipv4ToBigInt(clientIp)
    const b = ipv4ToBigInt(network)
    if (a === null || b === null) return false
    if (prefix === 0) return true
    const shift = BigInt(32 - prefix)
    return (a >> shift) === (b >> shift)
  }

  if (net.isIPv6(clientIp) && net.isIPv6(network)) {
    const prefix = prefixRaw === undefined ? 128 : Number(prefixRaw)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false
    const a = ipv6ToBigInt(clientIp)
    const b = ipv6ToBigInt(network)
    if (a === null || b === null) return false
    if (prefix === 0) return true
    const shift = BigInt(128 - prefix)
    return (a >> shift) === (b >> shift)
  }

  return false
}

export function isClientIpAllowed(clientIp: string | undefined, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true
  if (!clientIp) return false
  return allowlist.some((entry) => ipMatchesCidr(clientIp, entry))
}

/**
 * Zero-dependency IPv4/IPv6 CIDR matching for Managed PostgreSQL IP allowlists.
 */
import net from 'node:net'

function normalizeIp(raw: string): string {
  const trimmed = raw.trim()
  // Case-insensitive IPv4-mapped IPv6 normalization (`::ffff:1.2.3.4` / `::FFFF:1.2.3.4`)
  if (trimmed.length > 7 && trimmed.slice(0, 7).toLowerCase() === '::ffff:') {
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
  const doubleColons = ip.split('::')
  if (doubleColons.length > 2) return null

  const expandSide = (side: string, allowIpv4Tail: boolean): bigint[] | null => {
    if (!side) return []
    const parts = side.split(':')
    const out: bigint[] = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (allowIpv4Tail && i === parts.length - 1 && part.includes('.')) {
        const v4 = ipv4ToBigInt(part)
        if (v4 === null) return null
        out.push((v4 >> 16n) & 0xffffn, v4 & 0xffffn)
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null
        out.push(BigInt(Number.parseInt(part, 16)))
      }
    }
    return out
  }

  let groups: bigint[]
  if (doubleColons.length === 1) {
    const expanded = expandSide(doubleColons[0]!, true)
    if (!expanded || expanded.length !== 8) return null
    groups = expanded
  } else {
    const left = expandSide(doubleColons[0]!, false)
    const right = expandSide(doubleColons[1]!, true)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing <= 0) return null
    groups = [...left, ...Array<bigint>(missing).fill(0n), ...right]
  }

  let acc = 0n
  for (const g of groups) {
    acc = (acc << 16n) | g
  }
  return acc
}

function parseStrictPrefix(prefixRaw: string | undefined, defaultPrefix: number, maxPrefix: number): number | null {
  if (prefixRaw === undefined) return defaultPrefix
  // Reject empty string (`10.0.0.1/`), whitespace, sign, or leading-zero ambiguity
  if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixRaw)) return null
  const prefix = Number(prefixRaw)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null
  return prefix
}

export function ipMatchesCidr(clientIpRaw: string, cidrEntry: string): boolean {
  const clientIp = normalizeIp(clientIpRaw)
  const parts = cidrEntry.trim().split('/')
  if (parts.length > 2) return false
  const [networkRaw, prefixRaw] = parts
  if (!networkRaw) return false
  const trimmedNetworkRaw = networkRaw.trim()
  const isMappedIpv6Network =
    trimmedNetworkRaw.length > 7 &&
    trimmedNetworkRaw.slice(0, 7).toLowerCase() === '::ffff:' &&
    net.isIPv4(trimmedNetworkRaw.slice(7))
  const network = normalizeIp(trimmedNetworkRaw)

  if (net.isIPv4(clientIp) && net.isIPv4(network)) {
    let prefix: number | null
    if (isMappedIpv6Network) {
      const v6Prefix = parseStrictPrefix(prefixRaw, 128, 128)
      if (v6Prefix === null || v6Prefix < 96) return false
      prefix = v6Prefix - 96
    } else {
      prefix = parseStrictPrefix(prefixRaw, 32, 32)
    }
    if (prefix === null) return false
    const a = ipv4ToBigInt(clientIp)
    const b = ipv4ToBigInt(network)
    if (a === null || b === null) return false
    if (prefix === 0) return true
    const shift = BigInt(32 - prefix)
    return (a >> shift) === (b >> shift)
  }

  if (net.isIPv6(clientIp) && net.isIPv6(network)) {
    const prefix = parseStrictPrefix(prefixRaw, 128, 128)
    if (prefix === null) return false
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

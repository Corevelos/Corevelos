/**
 * SSRF-safe webhook transport.
 *
 * Validation and connection share one DNS lookup: the address passed by the
 * validator is the address the socket uses. A separate `lookup()` followed by
 * `fetch()` would leave a DNS-rebinding window between the two operations.
 */
import { lookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { request as requestHttp } from 'node:http'
import { request as requestHttps } from 'node:https'
import { BlockList, isIP } from 'node:net'

// Keep IPv4 and IPv6 ranges in separate lists. Node's BlockList maps IPv4
// lookups into the IPv4-mapped IPv6 range when `::ffff:0:0/96` is present in
// the same list, which makes every public IPv4 address look blocked.
const NON_PUBLIC_V4 = new BlockList()
const NON_PUBLIC_V6 = new BlockList()

for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NON_PUBLIC_V4.addSubnet(network, prefix, 'ipv4')
}

for (const [network, prefix] of [
  // IPv4-compatible addresses and other special forms below ::/96.
  ['::', 96],
  ['::', 128],
  ['::1', 128],
  // IPv4-mapped and NAT64 addresses can otherwise smuggle a blocked IPv4
  // destination through an IPv6 spelling. Public webhook hosts have native A or
  // AAAA records, so refusing these translation ranges is the safe default.
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['100::', 64],
  // Transition/tunnelling ranges can encode an otherwise blocked IPv4 target.
  ['2001::', 23],
  ['2002::', 16],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  NON_PUBLIC_V6.addSubnet(network, prefix, 'ipv6')
}

export class UnsafeWebhookDestinationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeWebhookDestinationError'
  }
}

function bareHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

export function assertPublicAddress(address: string, family: 4 | 6, allowPrivateNetwork: boolean): void {
  if (allowPrivateNetwork) return
  const blockList = family === 4 ? NON_PUBLIC_V4 : NON_PUBLIC_V6
  if (blockList.check(address, family === 4 ? 'ipv4' : 'ipv6')) {
    throw new UnsafeWebhookDestinationError('Webhook destination resolved to a non-public network address.')
  }
}

export function assertWebhookUrlSyntax(
  url: string,
  allowInsecureHttp: boolean,
  allowPrivateNetwork = false,
): URL {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' && !(allowInsecureHttp && parsed.protocol === 'http:')) {
    throw new UnsafeWebhookDestinationError(
      allowInsecureHttp ? 'Webhook URL must use http or https.' : 'Webhook URL must use https in production.',
    )
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new UnsafeWebhookDestinationError('Webhook URLs must not contain embedded credentials.')
  }
  const host = bareHostname(parsed.hostname)
  const family = isIP(host)
  if (family === 4 || family === 6) assertPublicAddress(host, family, allowPrivateNetwork)
  return parsed
}

function safeLookup(allowPrivateNetwork: boolean) {
  return (
    hostname: string,
    options: LookupOptions,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses: LookupAddress[]) => {
      if (error) {
        callback(error, '', 4)
        return
      }
      try {
        if (addresses.length === 0) throw new UnsafeWebhookDestinationError('Webhook destination has no DNS address.')
        // Reject the hostname if *any* answer is private. Choosing only a public
        // answer would let a later connection retry/fallback land on a private one.
        for (const answer of addresses) {
          if (answer.family !== 4 && answer.family !== 6) {
            throw new UnsafeWebhookDestinationError('Webhook destination returned an invalid DNS address family.')
          }
          assertPublicAddress(answer.address, answer.family, allowPrivateNetwork)
        }
        // Node's family auto-selection requests all=true and expects an array.
        // Return only this validated DNS snapshot, including on fallback; never
        // hand connection retries back to an unchecked second lookup.
        const candidates = options.family === 4 || options.family === 6
          ? addresses.filter(answer => answer.family === options.family)
          : addresses
        if (!candidates.length) throw new UnsafeWebhookDestinationError('Webhook destination has no address in the requested family.')
        if (options.all) callback(null, candidates)
        else callback(null, candidates[0]!.address, candidates[0]!.family)
      } catch (cause) {
        callback(cause as NodeJS.ErrnoException, '', 4)
      }
    })
  }
}

/** Sends one POST without redirect-following, through the DNS result validated above. */
export async function safeWebhookFetch(
  url: string,
  init: RequestInit,
  options: { allowInsecureHttp: boolean; allowPrivateNetwork?: boolean },
): Promise<Response> {
  const allowPrivateNetwork = options.allowPrivateNetwork ?? false
  const parsed = assertWebhookUrlSyntax(url, options.allowInsecureHttp, allowPrivateNetwork)
  const sender = parsed.protocol === 'https:' ? requestHttps : requestHttp

  return new Promise<Response>((resolve, reject) => {
    const request = sender(parsed, {
      method: init.method ?? 'POST',
      headers: init.headers as Record<string, string>,
      lookup: safeLookup(allowPrivateNetwork),
    }, (response) => {
      // We only need the status. Close immediately: merely draining would let a
      // hostile endpoint stream forever after its headers, retaining one socket
      // per delivery after the attempt timer has already been cleared.
      const status = response.statusCode ?? 0
      response.destroy()
      resolve({ status } as Response)
    })

    const abort = (): void => {
      request.destroy(new DOMException('The webhook attempt timed out.', 'AbortError'))
    }
    if (init.signal?.aborted) abort()
    else init.signal?.addEventListener('abort', abort, { once: true })
    request.once('close', () => init.signal?.removeEventListener('abort', abort))
    request.once('error', reject)
    if (init.body !== undefined && init.body !== null) request.write(String(init.body))
    request.end()
  })
}

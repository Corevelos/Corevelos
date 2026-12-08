/**
 * Reaching a sandbox's guest agent without depending on the host's DNS.
 *
 * CubeAPI reports a `domain` per sandbox (`cube.app` on a standard install), and the
 * SDK addresses envd as `<port>-<sandboxId>.<domain>` over TLS. CubeProxy routes by
 * that hostname and its certificate covers the wildcard, so the *name* is not
 * cosmetic — it is how a request finds one sandbox among thousands. It cannot be
 * replaced by an address or by a header: CubeProxy answers `400 {"error":"bad
 * request"}` to `E2b-Sandbox-Id`/`E2b-Sandbox-Port` on a shared hostname, which is the
 * mode E2B's own cloud uses and Cube did not implement.
 *
 * Resolving that name is a separate concern from routing to it, and the installer
 * delegates it to a CoreDNS sidecar. When that sidecar is down — it needs a non-stub
 * upstream resolver to start, which a systemd-resolved host does not offer by default
 * — every exec, file read and PTY attach fails with `fetch failed` (`ENOTFOUND`) while
 * CubeAPI itself stays perfectly healthy. Sandboxes create, and then nothing can be
 * done with them: the worst shape of outage, because every dashboard reads green.
 *
 * A control plane cannot inherit that failure mode, so it resolves the sandbox domain
 * itself. The pin goes in at `dns.lookup`, which is deliberate and is the only layer
 * that works: the E2B SDK builds its *own* undici `Agent` and passes it as a
 * per-request `dispatcher`, so a global dispatcher — or a replaced `globalThis.fetch`
 * — is bypassed for exactly the calls that matter. Every socket in Node, whatever
 * client opens it, resolves through `dns.lookup`, so pinning there covers the SDK's
 * RPC channel, its REST channel, and any transport added later.
 *
 * Nothing else is affected: a name that is not under the sandbox domain goes to the
 * original resolver untouched, which is what keeps external HTTPS fetches — and every
 * other outbound call — on the host's own DNS.
 *
 * `CUBE_SANDBOX_GATEWAY=dns` gives resolution back to the host, which is what a
 * deployment fronting many cubelets behind real DNS wants.
 */
import type { LookupAddress, LookupOptions } from 'node:dns'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'

/** Which hostnames are pinned, and where they are sent. */
export interface SandboxGateway {
  /** Sandbox domain as CubeAPI reports it, e.g. `cube.app`. */
  domain: string
  /** CubeProxy's address: an IP literal, or a name the OS resolver still handles. */
  address: string
}

/** `CUBE_SANDBOX_GATEWAY=dns` — resolve sandbox hostnames the normal way. */
export const HOST_DNS = 'dns'

/** The shape `node:net` and `node:tls` consult, and the shape we install. */
type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void
export type Lookup = (
  hostname: string,
  options: LookupOptions | LookupCallback,
  callback?: LookupCallback,
) => void

/** True when `hostname` is the sandbox domain itself or sits beneath it. */
export function isSandboxHost(hostname: string, domain: string): boolean {
  // A trailing dot is a fully-qualified spelling of the same name, and DNS is
  // case-insensitive; neither should decide whether a sandbox is reachable.
  const host = hostname.replace(/\.$/, '').toLowerCase()
  const suffix = domain.replace(/^\*\./, '').replace(/\.$/, '').toLowerCase()
  if (suffix.length === 0) return false
  return host === suffix || host.endsWith(`.${suffix}`)
}

/**
 * Suffixes that cannot carry production sandbox traffic, whatever else is configured.
 *
 * `cube.app` is the installer's own default, published behind a mkcert root CA generated
 * on one machine: trusted by that machine and by nothing else, so it is the exact value a
 * production deploy inherits by accident. `e2b.app` is the public E2B cloud — landing
 * there means calling somebody else's API with this deployment's key and billing tenants
 * for sandboxes this control plane does not own. The rest are IETF special-use names
 * (RFC 6761, RFC 8375) that resolve only locally by construction, so no public CA will
 * ever certify them and TLS to a guest cannot succeed.
 *
 * Documentation domains (`example.com` and friends) are deliberately absent: they are
 * ordinary registered names with real DNS, which is what makes them safe test fixtures.
 */
export const DEV_SANDBOX_DOMAINS = [
  'cube.app',
  'e2b.app',
  'localhost',
  'local',
  'internal',
  'test',
  'invalid',
  'home.arpa',
] as const

/** True when `domain` is one of {@link DEV_SANDBOX_DOMAINS} or sits beneath one. */
export function isDevSandboxDomain(domain: string): boolean {
  // Suffix matching, trailing dots and case are already settled by isSandboxHost, and
  // `*.cube.app` has to answer the same as `cube.app` — so borrow it rather than repeat it.
  return DEV_SANDBOX_DOMAINS.some((reserved) => isSandboxHost(domain, reserved))
}

/** `ENOTFOUND`, in the shape `getaddrinfo` reports it, for a family we cannot serve. */
function noSuchAddress(hostname: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `getaddrinfo ENOTFOUND ${hostname}: the sandbox gateway has no address in the requested family`,
  )
  error.code = 'ENOTFOUND'
  error.syscall = 'getaddrinfo'
  return error
}

/**
 * Builds the replacement `lookup`: pinned under the sandbox domain, delegated
 * everywhere else.
 *
 * `delegate` is the resolver being replaced, which is also how a named gateway is
 * resolved — one A record then moves every sandbox with it.
 */
export function sandboxHostLookup(gateway: SandboxGateway, delegate: Lookup): Lookup {
  const family = isIP(gateway.address)

  return (hostname, options, callback) => {
    // `dns.lookup(host, cb)` is as legal as `dns.lookup(host, opts, cb)`, and core
    // calls both forms.
    const done = (typeof options === 'function' ? options : callback) as LookupCallback
    const opts = typeof options === 'function' ? {} : options

    if (!isSandboxHost(hostname, gateway.domain)) {
      delegate(hostname, options, callback)
      return
    }
    if (family === 0) {
      delegate(gateway.address, options, callback)
      return
    }
    // Answering an A record to a caller that asked for AAAA would be a lie a real
    // resolver never tells; say the name has no such address instead.
    if (opts.family !== undefined && opts.family !== 0 && opts.family !== family) {
      done(noSuchAddress(hostname), '')
      return
    }
    if (opts.all === true) done(null, [{ address: gateway.address, family }])
    else done(null, gateway.address, family)
  }
}

/** Reads the configured gateway, or `null` when the host keeps resolution. */
export function resolveSandboxGateway(input: {
  domain: string
  setting?: string
  apiUrl: string
}): SandboxGateway | null {
  if (input.setting === HOST_DNS) return null
  // Unset means "wherever CubeAPI is": a standard install runs CubeProxy on the same
  // host, so the address the operator already configured is the right one, and one
  // less value can be wrong.
  const address = input.setting ?? new URL(input.apiUrl).hostname
  return { domain: input.domain, address: address.replace(/^\[|\]$/g, '') }
}

/** Set on the installed function so a second install is a no-op rather than a stack. */
const INSTALLED = Symbol.for('corevelos.sandboxGatewayLookup')

/**
 * Installs the pin process-wide. Returns what was installed, for logging.
 *
 * The mutable CommonJS module object is the one `node:net` reads `lookup` off at
 * connect time — an ESM namespace import is frozen and would not do — so this is
 * reached through `createRequire`. It must run before the first sandbox call, which is
 * why `config.ts` calls it at import time next to the CA trust it already fixes there.
 */
export function installSandboxGatewayResolver(
  gateway: SandboxGateway | null,
): SandboxGateway | null {
  if (gateway === null) return null

  const dns = createRequire(import.meta.url)('node:dns') as {
    lookup: Lookup & { [INSTALLED]?: SandboxGateway }
  }
  const previous = dns.lookup[INSTALLED]
  if (previous !== undefined) return previous

  const patched = sandboxHostLookup(gateway, dns.lookup.bind(dns) as Lookup) as Lookup & {
    [INSTALLED]?: SandboxGateway
  }
  patched[INSTALLED] = gateway
  dns.lookup = patched
  return gateway
}

/**
 * Why a sandbox hostname could not be reached, in the four kinds an operator can act on.
 *
 * A bare `errno` cannot tell these apart, and they have nothing in common: `dns` is a
 * missing record or a dead resolver, `tls` is a certificate the process does not trust
 * (the mkcert root missing, or a name the wildcard does not cover), `connect` is
 * CubeProxy down or a firewall, `timeout` is a route that swallows packets. Guessing
 * between them is how the Phase 15 outage stayed unexplained for so long.
 */
export type SandboxProbeReason =
  | 'http'
  | 'dns'
  | 'altname'
  | 'tls'
  | 'connect'
  | 'timeout'
  | 'unknown'

/** Resolution failures: no record, or no resolver to ask. */
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME'])
/** Transport failures: something answered the route, or nothing did. */
const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'EPIPE',
  'EACCES',
])
/** Timeouts, which arrive under several spellings depending on who gave up first. */
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'])

/**
 * Classify a failed guest-leg request.
 *
 * OpenSSL's verification codes are open-ended and versioned, so they are matched by shape
 * rather than enumerated: every one of them names a certificate. Anything left is
 * reported as `unknown` with its code intact — an honest gap beats a confident mislabel.
 */
export function classifyProbeError(code: string | undefined, message: string): SandboxProbeReason {
  if (code !== undefined) {
    if (DNS_CODES.has(code)) return 'dns'
    if (TIMEOUT_CODES.has(code)) return 'timeout'
    if (CONNECT_CODES.has(code)) return 'connect'
    // Checked before the general certificate shapes: this one *is* trusted, it simply
    // does not cover the name asked for, and the fix is to reissue rather than to trust.
    if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'altname'
    if (
      code.startsWith('ERR_TLS_') ||
      code.startsWith('ERR_SSL_') ||
      code.includes('CERT') ||
      code.includes('_SIGNATURE') ||
      code.includes('SELF_SIGNED')
    ) {
      return 'tls'
    }
  }
  // `AbortSignal.timeout` rejects with a DOMException carrying no `cause`, so the only
  // thing left to read is its name.
  if (/timeout|aborted/i.test(message)) return 'timeout'
  return 'unknown'
}

/** What an operator should do about each {@link SandboxProbeReason}. */
const PROBE_REMEDY: Record<SandboxProbeReason, string> = {
  http: 'reachable',
  dns: 'no DNS answer for the sandbox domain — publish the wildcard A record, or set CUBE_SANDBOX_GATEWAY to CubeProxy\'s address',
  altname:
    'CubeProxy served a certificate that does not cover this name — issue a wildcard for the sandbox domain (ACME DNS-01), point CUBE_PROXY_SSL_CERT/KEY at it, and set CUBE_API_SANDBOX_DOMAIN to the same domain',
  tls: 'the certificate for the sandbox domain is not trusted by this process — install a publicly-issued wildcard on CubeProxy, or point NODE_EXTRA_CA_CERTS at the CA that signed it',
  connect: 'the name resolved but nothing served it — check that CubeProxy is running and that :443 is reachable from here',
  timeout: 'the route to CubeProxy accepted nothing and answered nothing — check firewall rules between this host and the gateway address',
  unknown: 'unrecognised failure — the code is reported verbatim',
}

/**
 * The hostname the boot probe asks for: shaped like a sandbox, belonging to none.
 *
 * Not the domain apex, which was the obvious choice and is the wrong one twice over.
 * CubeProxy's Lua parses the Host as `<port>-<sandboxId>` and answers
 * `400 bad request` to anything else, so the apex never exercises routing at all. And
 * the apex needs an A record of its own: only the *wildcard* is required for sandboxes
 * to work, so probing the apex can fail on a correctly configured domain — or, when the
 * apex resolves publicly and the wildcard resolves locally, quietly send a boot-time
 * request to whoever owns that name on the internet.
 *
 * A sandbox-shaped name that cannot exist answers `404` from CubeProxy instead, which
 * proves resolution, TCP, TLS and hostname routing in one request and reaches nothing
 * outside this deployment. 49983 is envd's own port, so the name is well-formed to
 * every layer that inspects it.
 */
export function sandboxProbeHostname(domain: string): string {
  return `49983-probe.${domain.replace(/^\*\./, '').replace(/\.$/, '')}`
}

/**
 * One boot-time question: can this process reach CubeProxy at all?
 *
 * A host that creates sandboxes but reaches none of them is invisible until a user's
 * first exec fails, because every control-plane dashboard reads green — so the guest leg
 * is asked directly, once, at startup. Never fatal: a control plane that refuses to start
 * cannot even report why.
 */
export async function probeSandboxGateway(
  gateway: Pick<SandboxGateway, 'domain'>,
  timeoutMs = 3_000,
): Promise<{
  reachable: boolean
  reason: SandboxProbeReason
  detail: string
  remedy: string
  hostname: string
}> {
  const hostname = sandboxProbeHostname(gateway.domain)
  try {
    const response = await fetch(`https://${hostname}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    return {
      reachable: true,
      reason: 'http',
      detail: `HTTP ${response.status}`,
      remedy: PROBE_REMEDY.http,
      hostname,
    }
  } catch (error) {
    const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined
    const code = typeof cause?.code === 'string' ? cause.code : undefined
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const reason = classifyProbeError(code, message)
    return {
      reachable: false,
      reason,
      detail: code ?? message,
      remedy: PROBE_REMEDY[reason],
      hostname,
    }
  }
}

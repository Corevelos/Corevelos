/**
 * SSRF-safe OCI Distribution v2 tag-to-digest resolver.
 *
 * Managed hosted releases stay strictly digest-pinned (`@sha256:...`) so every
 * rollback and recovery boots the exact same image bits. This module resolves a
 * human-friendly tag reference (`ghcr.io/org/app:v1.2`, `nginx:1.27`, etc.)
 * into its immutable manifest digest using a single DNS-pinned HTTPS transport
 * that blocks loopback, RFC1918, link-local, CGNAT, and non-public IPv6 ranges.
 */
import { createHash } from 'node:crypto'
import { lookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { request as requestHttps } from 'node:https'
import { BlockList, isIP } from 'node:net'
import {
  HostedHostnameSchema,
  HostedImageReferenceSchema,
  type ResolveHostedImageResponse,
} from '@corevelos/contract'
import { AppError, badRequest, notFound } from '../errors.js'

// Keep IPv4 and IPv6 blocklists separate: Node's BlockList maps IPv4 inputs to
// ::ffff:0:0/96 during check(), so an IPv6 ::ffff:0:0/96 entry in the same
// BlockList would mistakenly reject every public IPv4 address.
const NON_PUBLIC_V4 = new BlockList()
const NON_PUBLIC_V6 = new BlockList()
const NAT64_WELL_KNOWN = new BlockList()
NAT64_WELL_KNOWN.addSubnet('64:ff9b::', 96, 'ipv6')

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
  ['::', 96],
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['100::', 64],
  ['2001::', 23],
  ['2002::', 16],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  NON_PUBLIC_V6.addSubnet(network, prefix, 'ipv6')
}

const DOCKER_HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io'])
const OCI_REPOSITORY_PATTERN = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/
const OCI_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/
const OCI_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/

const MANIFEST_ACCEPT_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
] as const
const MANIFEST_ACCEPT = MANIFEST_ACCEPT_TYPES.join(', ')
const MANIFEST_MEDIA_SET = new Set<string>([
  ...MANIFEST_ACCEPT_TYPES,
  'application/vnd.docker.distribution.manifest.v1+prettyjws',
  'application/vnd.docker.distribution.manifest.v1+json',
])

const MAX_TOKEN_BODY_BYTES = 64 * 1024
const MAX_MANIFEST_BODY_BYTES = 1024 * 1024
const MAX_REDIRECTS = 2

export class UnsafeRegistryDestinationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeRegistryDestinationError'
  }
}

export interface ParsedOciImageReference {
  registry: string
  apiHost: string
  repository: string
  tag?: string
  digest?: string
  canonicalPrefix: string
}

export interface RegistryHttpRequest {
  url: string
  method: 'HEAD' | 'GET'
  headers: Record<string, string>
  signal: AbortSignal
  maxBytes: number
}

export interface RegistryHttpResponse {
  status: number
  headers: Record<string, string | undefined>
  body: Buffer
}

export type RegistryTransport = (request: RegistryHttpRequest) => Promise<RegistryHttpResponse>

export interface ResolveOciImageOptions {
  signal?: AbortSignal
  transport?: RegistryTransport
}

function stripDockerPullPrefix(raw: string): string {
  let value = raw.trim()
  if (/^docker\s+pull\s+/i.test(value)) {
    value = value.replace(/^docker\s+pull\s+/i, '').trim()
    while (value.startsWith('--platform')) {
      const eqMatch = /^--platform=[^\s]+\s+/.exec(value)
      if (eqMatch) {
        value = value.slice(eqMatch[0].length).trim()
        continue
      }
      const spaceMatch = /^--platform\s+[^\s]+\s+/.exec(value)
      if (spaceMatch) {
        value = value.slice(spaceMatch[0].length).trim()
        continue
      }
      break
    }
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim()
  }
  return value
}

function parseRegistryHost(candidate: string): string | undefined {
  const lowered = candidate.toLowerCase()
  const match = /^([^:]+)(?::([1-9][0-9]{0,4}))?$/.exec(lowered)
  if (!match) return undefined
  const host = match[1]!
  const port = match[2] ? Number(match[2]) : undefined
  if (port !== undefined && port > 65535) return undefined
  if (!HostedHostnameSchema.safeParse(host).success) return undefined
  return port !== undefined ? `${host}:${port}` : host
}

/**
 * Parses and normalizes an OCI image reference from user input.
 * Supports Docker Hub short names (`nginx:1.27`, `user/app:v1`), explicit
 * registries (`ghcr.io/org/app:v1`, `quay.io/org/app`), `docker pull ...`
 * copy-pastes, and already-pinned `@sha256:...` digests.
 */
export function parseOciImageReference(raw: string): ParsedOciImageReference {
  const cleaned = stripDockerPullPrefix(raw)
  if (!cleaned || cleaned.length > 512) {
    throw badRequest('Enter a container image reference, such as ghcr.io/org/app:v1 or nginx:1.27.')
  }
  if (/[\s\x00-\x1f\x7f?#]/.test(cleaned) || cleaned.includes('://')) {
    throw badRequest('Enter a container image reference without schemes, spaces, or query strings.')
  }

  let nameAndTag = cleaned
  let digest: string | undefined
  const atIndex = cleaned.indexOf('@')
  if (atIndex !== -1) {
    if (cleaned.indexOf('@', atIndex + 1) !== -1) {
      throw badRequest('Enter a valid container image reference.')
    }
    nameAndTag = cleaned.slice(0, atIndex)
    const rawDigest = cleaned.slice(atIndex + 1).toLowerCase()
    if (!OCI_DIGEST_PATTERN.test(rawDigest)) {
      throw badRequest('Digests must use the sha256:<64 hex characters> format.')
    }
    digest = rawDigest
  }

  const lastSlash = nameAndTag.lastIndexOf('/')
  const lastColon = nameAndTag.lastIndexOf(':')
  let name = nameAndTag
  let tag: string | undefined
  if (lastColon > lastSlash) {
    name = nameAndTag.slice(0, lastColon)
    const rawTag = nameAndTag.slice(lastColon + 1)
    if (!OCI_TAG_PATTERN.test(rawTag)) {
      throw badRequest('Enter a valid OCI image tag (letters, numbers, ., _, and -).')
    }
    tag = rawTag
  }

  if (!name || name.startsWith('/') || name.endsWith('/')) {
    throw badRequest('Enter a container image reference, such as ghcr.io/org/app:v1 or nginx:1.27.')
  }

  const segments = name.split('/')
  let registry: string
  let apiHost: string
  let repository: string

  if (segments.length === 1) {
    registry = 'docker.io'
    apiHost = 'registry-1.docker.io'
    repository = `library/${segments[0]!.toLowerCase()}`
  } else {
    const first = segments[0]!
    const looksLikeRegistry = first.includes('.') || first.includes(':') || first.toLowerCase() === 'localhost'
    if (looksLikeRegistry) {
      const host = parseRegistryHost(first)
      if (!host) {
        throw badRequest('Registry host must be a public DNS hostname (for example ghcr.io or docker.io).')
      }
      const rest = segments.slice(1).join('/').toLowerCase()
      if (DOCKER_HUB_HOSTS.has(host)) {
        registry = 'docker.io'
        apiHost = 'registry-1.docker.io'
        repository = rest.includes('/') ? rest : `library/${rest}`
      } else {
        registry = host
        apiHost = host
        repository = rest
      }
    } else {
      registry = 'docker.io'
      apiHost = 'registry-1.docker.io'
      repository = name.toLowerCase()
    }
  }

  if (!repository || repository.length > 255 || !OCI_REPOSITORY_PATTERN.test(repository)) {
    throw badRequest('Enter a valid OCI image repository name.')
  }

  const canonicalPrefix = `${registry}/${repository}`
  const resolvedTag = tag ?? (digest ? undefined : 'latest')
  if (digest) {
    const pinned = `${canonicalPrefix}@${digest}`
    if (!HostedImageReferenceSchema.safeParse(pinned).success) {
      throw badRequest('The image reference exceeds the maximum supported length.')
    }
  }

  return {
    registry,
    apiHost,
    repository,
    ...(resolvedTag ? { tag: resolvedTag } : {}),
    ...(digest ? { digest } : {}),
    canonicalPrefix,
  }
}

function bareHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function extractNat64Ipv4(address: string): string | undefined {
  if (!NAT64_WELL_KNOWN.check(address, 'ipv6')) return undefined
  const dotted = /([0-9]{1,3}(?:\.[0-9]{1,3}){3})$/.exec(address)
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!
  const [leftRaw, rightRaw] = address.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  if (missing < 0) return undefined
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8) return undefined
  const high = Number.parseInt(groups[6]!, 16)
  const low = Number.parseInt(groups[7]!, 16)
  if (!Number.isFinite(high) || !Number.isFinite(low)) return undefined
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`
}

export function assertPublicRegistryAddress(address: string, family: 4 | 6): void {
  if (family === 4) {
    if (NON_PUBLIC_V4.check(address, 'ipv4')) {
      throw new UnsafeRegistryDestinationError('Registry resolved to a non-public network address.')
    }
    return
  }
  const nat64Ipv4 = extractNat64Ipv4(address)
  if (nat64Ipv4 !== undefined) {
    if (NON_PUBLIC_V4.check(nat64Ipv4, 'ipv4')) {
      throw new UnsafeRegistryDestinationError('Registry resolved to a non-public NAT64 address.')
    }
    return
  }
  if (NON_PUBLIC_V6.check(address, 'ipv6')) {
    throw new UnsafeRegistryDestinationError('Registry resolved to a non-public network address.')
  }
}

export function assertRegistryHttpsUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new UnsafeRegistryDestinationError('Registry URL is invalid.')
  }
  if (parsed.protocol !== 'https:') {
    throw new UnsafeRegistryDestinationError('Registry requests must use https.')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new UnsafeRegistryDestinationError('Registry URLs must not contain embedded credentials.')
  }
  const host = bareHostname(parsed.hostname)
  const family = isIP(host)
  if (family === 4 || family === 6) {
    assertPublicRegistryAddress(host, family)
    throw new UnsafeRegistryDestinationError('Registry host must be a public DNS hostname.')
  }
  if (!HostedHostnameSchema.safeParse(host).success) {
    throw new UnsafeRegistryDestinationError('Registry host must be a public DNS hostname.')
  }
  return parsed
}

function safeRegistryLookup(
  hostname: string,
  options: LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
): void {
  lookup(hostname, { all: true, verbatim: true }, (error, addresses: LookupAddress[]) => {
    if (error) {
      callback(error, '', 4)
      return
    }
    try {
      if (addresses.length === 0) {
        throw new UnsafeRegistryDestinationError('Registry host has no DNS address.')
      }
      for (const answer of addresses) {
        if (answer.family !== 4 && answer.family !== 6) {
          throw new UnsafeRegistryDestinationError('Registry host returned an invalid DNS address family.')
        }
        assertPublicRegistryAddress(answer.address, answer.family)
      }
      // Prefer native public records over DNS64-synthesized NAT64 records when both are present.
      const nativePublic = addresses.filter(
        answer => !(answer.family === 6 && NAT64_WELL_KNOWN.check(answer.address, 'ipv6')),
      )
      const pool = nativePublic.length > 0 ? nativePublic : addresses
      const candidates = options.family === 4 || options.family === 6
        ? pool.filter(answer => answer.family === options.family)
        : pool
      if (!candidates.length) {
        throw new UnsafeRegistryDestinationError('Registry host has no address in the requested family.')
      }
      if (options.all) callback(null, candidates)
      else callback(null, candidates[0]!.address, candidates[0]!.family)
    } catch (cause) {
      callback(cause as NodeJS.ErrnoException, '', 4)
    }
  })
}

function sendSingleSafeHttpsRequest(req: RegistryHttpRequest): Promise<RegistryHttpResponse> {
  const parsed = assertRegistryHttpsUrl(req.url)
  return new Promise<RegistryHttpResponse>((resolve, reject) => {
    // codeql[js/request-forgery] -- assertRegistryHttpsUrl restricts to HTTPS hostnames and safeRegistryLookup pins DNS answers to public addresses.
    const request = requestHttps(parsed, {
      method: req.method,
      headers: req.headers,
      lookup: safeRegistryLookup,
    }, (response) => {
      const headers: Record<string, string | undefined> = {}
      for (const [key, value] of Object.entries(response.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value
      }
      const status = response.statusCode ?? 0
      if (req.method === 'HEAD' || req.maxBytes <= 0) {
        response.destroy()
        resolve({ status, headers, body: Buffer.alloc(0) })
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      let settled = false
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        if (err) {
          response.destroy()
          reject(err)
        } else {
          resolve({ status, headers, body: Buffer.concat(chunks) })
        }
      }
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength
        if (bytes > req.maxBytes) {
          finish(new Error('Registry response exceeded size limit.'))
          return
        }
        chunks.push(chunk)
      })
      response.once('end', () => finish())
      response.once('error', (err) => finish(err))
    })

    const abort = (): void => {
      request.destroy(new DOMException('The registry lookup timed out.', 'AbortError'))
    }
    if (req.signal.aborted) abort()
    else req.signal.addEventListener('abort', abort, { once: true })
    request.once('close', () => req.signal.removeEventListener('abort', abort))
    request.once('error', reject)
    request.end()
  })
}

const defaultSafeRegistryTransport: RegistryTransport = async (initialRequest) => {
  let currentUrl = initialRequest.url
  let currentHeaders = { ...initialRequest.headers }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await sendSingleSafeHttpsRequest({
      ...initialRequest,
      url: currentUrl,
      headers: currentHeaders,
    })
    const location = response.headers.location
    if (
      location &&
      (response.status === 301 || response.status === 302 || response.status === 303 ||
        response.status === 307 || response.status === 308)
    ) {
      if (hop === MAX_REDIRECTS) {
        throw new Error('Registry returned too many redirects.')
      }
      const previousOrigin = new URL(currentUrl).origin
      const nextParsed = assertRegistryHttpsUrl(new URL(location, currentUrl).toString())
      if (nextParsed.origin !== previousOrigin) {
        const sanitized: Record<string, string> = {}
        for (const [key, value] of Object.entries(currentHeaders)) {
          if (key.toLowerCase() !== 'authorization') sanitized[key] = value
        }
        currentHeaders = sanitized
      }
      currentUrl = nextParsed.toString()
      continue
    }
    return response
  }
  throw new Error('Registry returned too many redirects.')
}

interface ParsedChallenge {
  scheme: 'bearer' | 'basic'
  params: Record<string, string>
}

export function parseWwwAuthenticate(header: string | undefined): ParsedChallenge | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  const schemeMatch = /^(Bearer|Basic)(?:\s+(.*))?$/i.exec(trimmed)
  if (!schemeMatch) return undefined
  const scheme = schemeMatch[1]!.toLowerCase() as 'bearer' | 'basic'
  const rest = schemeMatch[2] ?? ''
  const params: Record<string, string> = {}
  const pairPattern = /([A-Za-z0-9_-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g
  let match: RegExpExecArray | null
  while ((match = pairPattern.exec(rest)) !== null) {
    const key = match[1]!.toLowerCase()
    const value = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3]!
    params[key] = value
  }
  return { scheme, params }
}

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
}

function authError(registry: string, hasCredentials: boolean): AppError {
  if (hasCredentials) {
    return new AppError(
      403,
      'forbidden',
      `Sign-in to ${registry} was rejected. Check your username and password or token.`,
      { details: { reason: 'registry_auth_failed', registry } },
    )
  }
  return new AppError(
    403,
    'forbidden',
    `${registry} requires sign-in for this image. Enter a username and password or token, or verify the image name.`,
    { details: { reason: 'registry_auth_required', registry } },
  )
}

function extractDigestHeader(headers: Record<string, string | undefined>): string | undefined {
  const raw = headers['docker-content-digest']?.trim().toLowerCase()
  return raw && OCI_DIGEST_PATTERN.test(raw) ? raw : undefined
}

function extractMediaType(headers: Record<string, string | undefined>): string {
  return (headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
}

async function fetchBearerToken(
  challenge: ParsedChallenge,
  registry: string,
  credentials: { username: string; password: string } | undefined,
  transport: RegistryTransport,
  signal: AbortSignal,
): Promise<string> {
  const realm = challenge.params.realm
  if (!realm) {
    throw new AppError(502, 'upstream_error', `${registry} returned an incomplete authentication challenge.`)
  }
  const tokenUrl = assertRegistryHttpsUrl(realm)
  if (challenge.params.service) tokenUrl.searchParams.set('service', challenge.params.service)
  if (challenge.params.scope) tokenUrl.searchParams.set('scope', challenge.params.scope)

  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'corevelos',
    ...(credentials ? { authorization: basicAuthHeader(credentials.username, credentials.password) } : {}),
  }

  const response = await transport({
    url: tokenUrl.toString(),
    method: 'GET',
    headers,
    signal,
    maxBytes: MAX_TOKEN_BODY_BYTES,
  })

  if (response.status === 401 || response.status === 403) {
    throw authError(registry, Boolean(credentials))
  }
  if (response.status === 429) {
    throw new AppError(
      429,
      'rate_limited',
      `${registry} rate-limited the lookup. Try again shortly or paste a @sha256 digest directly.`,
    )
  }
  if (response.status < 200 || response.status >= 300) {
    throw new AppError(
      502,
      'upstream_error',
      `Could not authenticate with ${registry} (HTTP ${response.status}). Try again or paste a @sha256 digest directly.`,
    )
  }

  let payload: unknown
  try {
    payload = JSON.parse(response.body.toString('utf8'))
  } catch {
    throw new AppError(502, 'upstream_error', `${registry} returned an unexpected authentication response.`)
  }
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
  const token =
    typeof record?.token === 'string' && record.token.length > 0
      ? record.token
      : typeof record?.access_token === 'string' && record.access_token.length > 0
        ? record.access_token
        : undefined
  if (!token) {
    throw new AppError(502, 'upstream_error', `${registry} did not return an access token.`)
  }
  return token
}

/**
 * Resolves a tagged or digest-pinned OCI image reference into a canonical
 * digest-pinned `HostedImageReference` (`<registry>/<repository>@sha256:...`).
 */
export async function resolveOciImageDigest(
  input: { image: string; username?: string; password?: string },
  options: ResolveOciImageOptions = {},
): Promise<ResolveHostedImageResponse> {
  const parsed = parseOciImageReference(input.image)
  if (parsed.digest) {
    return {
      image: `${parsed.canonicalPrefix}@${parsed.digest}`,
      registry: parsed.registry,
      repository: parsed.repository,
      ...(parsed.tag ? { tag: parsed.tag } : {}),
      digest: parsed.digest,
      alreadyPinned: true,
    }
  }

  const tag = parsed.tag ?? 'latest'
  const credentials = input.username && input.password
    ? { username: input.username, password: input.password }
    : undefined
  const transport = options.transport ?? defaultSafeRegistryTransport
  const signal = options.signal ?? AbortSignal.timeout(10_000)
  const manifestUrl = `https://${parsed.apiHost}/v2/${parsed.repository}/manifests/${encodeURIComponent(tag)}`

  const baseHeaders: Record<string, string> = {
    accept: MANIFEST_ACCEPT,
    'user-agent': 'corevelos',
  }

  const runTransport = async (req: RegistryHttpRequest): Promise<RegistryHttpResponse> => {
    try {
      return await transport(req)
    } catch (error) {
      if (error instanceof AppError) throw error
      if (error instanceof UnsafeRegistryDestinationError) {
        throw badRequest('Registry host must be a public HTTPS registry.')
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOTFOUND' || code === 'EAI_NONAME') {
        throw badRequest(
          `Registry host "${parsed.registry}" could not be found in DNS. Check the registry hostname or paste a @sha256 digest directly.`,
        )
      }
      throw new AppError(
        502,
        'upstream_error',
        `Could not reach ${parsed.registry} to resolve the image digest. Try again or paste a @sha256 digest directly.`,
      )
    }
  }

  let authHeader: string | undefined
  let response = await runTransport({
    url: manifestUrl,
    method: 'HEAD',
    headers: baseHeaders,
    signal,
    maxBytes: 0,
  })

  if (response.status === 401) {
    const challenge = parseWwwAuthenticate(response.headers['www-authenticate'])
    if (challenge?.scheme === 'bearer') {
      try {
        const token = await fetchBearerToken(challenge, parsed.registry, credentials, transport, signal)
        authHeader = `Bearer ${token}`
      } catch (error) {
        if (error instanceof AppError) throw error
        if (error instanceof UnsafeRegistryDestinationError) {
          throw badRequest('Registry authentication endpoint must be a public HTTPS host.')
        }
        throw new AppError(
          502,
          'upstream_error',
          `Could not reach ${parsed.registry} to authenticate the image lookup. Try again or paste a @sha256 digest directly.`,
        )
      }
    } else if (challenge?.scheme === 'basic') {
      if (!credentials) throw authError(parsed.registry, false)
      authHeader = basicAuthHeader(credentials.username, credentials.password)
    } else {
      throw authError(parsed.registry, Boolean(credentials))
    }

    response = await runTransport({
      url: manifestUrl,
      method: 'HEAD',
      headers: { ...baseHeaders, authorization: authHeader },
      signal,
      maxBytes: 0,
    })
  }

  let digest = response.status === 200 ? extractDigestHeader(response.headers) : undefined

  // Some registries omit Docker-Content-Digest on HEAD or reject HEAD with 405.
  if (!digest && (response.status === 200 || response.status === 405)) {
    const getResponse = await runTransport({
      url: manifestUrl,
      method: 'GET',
      headers: authHeader ? { ...baseHeaders, authorization: authHeader } : baseHeaders,
      signal,
      maxBytes: MAX_MANIFEST_BODY_BYTES,
    })
    response = getResponse
    if (getResponse.status === 200) {
      digest = extractDigestHeader(getResponse.headers)
      if (!digest && getResponse.body.byteLength > 0 && MANIFEST_MEDIA_SET.has(extractMediaType(getResponse.headers))) {
        digest = `sha256:${createHash('sha256').update(getResponse.body).digest('hex')}`
      }
    }
  }

  if (response.status === 401 || response.status === 403) {
    throw authError(parsed.registry, Boolean(credentials))
  }
  if (response.status === 404) {
    throw notFound(`Image or tag “${tag}” was not found in ${parsed.registry}.`)
  }
  if (response.status === 429) {
    throw new AppError(
      429,
      'rate_limited',
      `${parsed.registry} rate-limited the lookup. Try again shortly or paste a @sha256 digest directly.`,
    )
  }
  if (response.status !== 200) {
    throw new AppError(
      502,
      'upstream_error',
      `${parsed.registry} returned HTTP ${response.status} while resolving “${tag}”. Try again or paste a @sha256 digest directly.`,
    )
  }
  if (!digest || !OCI_DIGEST_PATTERN.test(digest)) {
    throw new AppError(
      502,
      'upstream_error',
      `${parsed.registry} did not return a SHA-256 digest for “${tag}”. Paste the @sha256 digest directly instead.`,
    )
  }

  const pinnedImage = `${parsed.canonicalPrefix}@${digest}`
  if (!HostedImageReferenceSchema.safeParse(pinnedImage).success) {
    throw badRequest('The resolved image reference exceeds the maximum supported length.')
  }

  return {
    image: pinnedImage,
    registry: parsed.registry,
    repository: parsed.repository,
    tag,
    digest,
    alreadyPinned: false,
  }
}

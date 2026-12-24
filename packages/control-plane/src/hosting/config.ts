import { createPrivateKey } from 'node:crypto'
import { z } from 'zod'
import { HostedHostnameSchema } from '@corevelos/contract'

const artifactRegistryNamespace = /^([a-z0-9-]+)-docker\.pkg\.dev\/([a-z0-9-]+)\/([a-z0-9-]+)$/
const reclaimCredentialsSchema = z.object({ client_email: z.email(), private_key: z.string().min(64) })

const secret = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/)
const connectPort = z.coerce.number().int().min(1).max(65535).default(443)
const trialBuildOverride = z.strictObject({
  subjectId: z.string().regex(/^user_[A-Za-z0-9]{1,128}$/),
  limit: z.number().int().min(6).max(100),
})
const environmentKeys = z.array(z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
})).min(1).max(8).refine(keys => new Set(keys.map(key => key.id)).size === keys.length)
const tcpRange = z.string().regex(/^\d{4,5}-\d{4,5}$/).transform(value => value.split('-').map(Number))
  .refine(([start, end]) => start! >= 1024 && end! <= 65535 && start! <= end! && end! - start! < 1024)
  .transform(([start, end]) => ({ start: start!, end: end! }))

export function normalizeGitHubPrivateKey(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\n', '\n')
  const pem = trimmed.includes('-----BEGIN ') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8').trim()
  createPrivateKey(pem)
  return pem
}

const hostingEnv = z.object({
  HOSTING_DOMAIN: HostedHostnameSchema,
  HOSTING_CONNECT_HOST: HostedHostnameSchema,
  HOSTING_CONNECT_PORT: connectPort,
  HOSTING_EDGE_TOKEN: secret,
  HOSTING_RELEASES_ENABLED: z.enum(['true', 'false']).default('false'),
  HOSTING_TRIAL_BUILD_OVERRIDE: z.string().transform((value, context) => {
    const parsed = trialBuildOverride.safeParse((() => { try { return JSON.parse(value) } catch { return null } })())
    if (parsed.success) return parsed.data
    context.addIssue({ code: 'custom', message: 'Use a single personal account and a build limit from 6 to 100.' })
    return z.NEVER
  }).optional(),
  HOSTING_RELEASE_DOCKER_TEMPLATE: z.string().regex(/^tpl-[a-z0-9]+$/).optional(),
  HOSTING_RELEASE_OPENCLAW_TEMPLATE: z.string().regex(/^tpl-[a-z0-9]+$/).optional(),
  HOSTING_BUILD_TEMPLATE: z.string().regex(/^tpl-[a-z0-9]+$/).optional(),
  HOSTING_BUILD_REGISTRY_NAMESPACE: z.string().max(240)
    .regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[1-9][0-9]{0,4})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/)
    .refine(namespace => {
      const [host, port] = namespace.split('/')[0]!.split(':')
      return HostedHostnameSchema.safeParse(host).success && (!port || Number(port) <= 65535)
    }).optional(),
  HOSTING_BUILD_REGISTRY_USERNAME: z.string().min(1).max(255).regex(/^[^:\x00-\x20\x7f]+$/).optional(),
  HOSTING_BUILD_REGISTRY_PASSWORD: z.string().min(1).max(16_384).optional(),
  HOSTING_IMAGE_RECLAIM_MODE: z.enum(['off', 'dry-run', 'apply']).default('off'),
  HOSTING_IMAGE_RECLAIM_CREDENTIALS: z.string().max(16_384).transform((raw, context) => {
    try {
      // Base64 avoids PEM newline escaping in Docker/Kamal environment files.
      const json = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')
      const credentials = reclaimCredentialsSchema.parse(JSON.parse(json))
      createPrivateKey(credentials.private_key)
      return credentials
    } catch {
      context.addIssue({ code: 'custom', message: 'Use a dedicated Google service-account JSON key.' })
      return z.NEVER
    }
  }).optional(),
  HOSTING_BUILD_RAILPACK_FRONTEND: z.string()
    .regex(/^ghcr\.io\/railwayapp\/railpack-frontend@sha256:[a-f0-9]{64}$/).optional(),
  HOSTING_BUILD_CACHE_ENABLED: z.enum(['true', 'false']).default('true'),
  HOSTING_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).max(16).default(1),
  HOSTING_MAX_CONCURRENT_BUILDS_PER_WORKSPACE: z.coerce.number().int().min(1).max(8).default(1),
  HOSTING_MAX_CONCURRENT_DEPLOYS: z.coerce.number().int().min(1).max(32).default(4),
  /** How long a push/PR deployment may wait for GitHub checks before failing (seconds). */
  HOSTING_CI_WAIT_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(86_400).default(7200),
  /** Grace period for GitHub checks to appear on a commit before treating it as having none (seconds). */
  HOSTING_CI_WAIT_GRACE_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  HOSTING_REGISTRY_ENCRYPTION_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).optional(),
  HOSTING_ENV_KEY_RING: z.string().transform((value, context) => {
    const keys = environmentKeys.safeParse((() => { try { return JSON.parse(value) } catch { return null } })())
    if (keys.success) return keys.data
    context.addIssue({ code: 'custom', message: 'Use a JSON array of unique key IDs and 32-byte base64 keys.' })
    return z.NEVER
  }).optional(),
  HOSTING_GITHUB_APP_ID: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(),
  HOSTING_GITHUB_APP_SLUG: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/).optional(),
  HOSTING_GITHUB_APP_CLIENT_ID: z.string().min(1).max(255).optional(),
  HOSTING_GITHUB_APP_CLIENT_SECRET: z.string().min(1).max(255).optional(),
  HOSTING_GITHUB_APP_PRIVATE_KEY: z.string().min(64).max(16_384).optional(),
  HOSTING_GITHUB_WEBHOOK_SECRET: z.string().min(16).max(255).optional(),
  HOSTING_GITHUB_REDIRECT_URI: z.url().optional(),
  HOSTING_GITHUB_API_URL: z.url().optional(),
  HOSTING_GITHUB_OAUTH_URL: z.url().optional(),
  HOSTING_SHARED_OUTBOUND_IPV4: z.ipv4().optional(),
  HOSTING_TCP_HOST: HostedHostnameSchema.optional(),
  HOSTING_TCP_RANGE: tcpRange.optional(),
  HOSTING_DNS_MODE: z.enum(['cloudflare', 'wildcard']).default('cloudflare'),
  HOSTING_CUSTOM_DOMAINS: z.enum(['true', 'false']).optional(),
  HOSTING_CF_ZONE_ID: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  HOSTING_CF_TOKEN: z.string().min(20).optional(),
  HOSTING_CF_TUNNEL_ID: z.uuid().optional(),
  HOSTING_CF_CUSTOM_DOMAINS: z.enum(['true', 'false']).default('false'),
  HOSTING_CF_CUSTOM_DOMAIN_LIMIT: z.coerce.number().int().min(1).max(50_000).default(100),
  HOSTING_CF_DCV_DELEGATION_ID: z.string().regex(/^[a-z0-9]{8,63}$/).optional(),
  HOSTING_CF_OAUTH_CLIENT_ID: z.string().min(1).max(255).optional(),
  HOSTING_CF_OAUTH_REDIRECT_URI: z.url().optional(),
})

export function readHostingEnv(source: NodeJS.ProcessEnv) {
  if (source.HOSTING_ENABLED === undefined || source.HOSTING_ENABLED === 'false') return undefined
  if (source.HOSTING_ENABLED !== 'true') throw new Error('HOSTING_ENABLED must be true or false.')
  const parsed = hostingEnv.safeParse(source)
  if (!parsed.success) throw new Error('Invalid hosting configuration: ' + parsed.error.issues.map(i => i.path.join('.')).join(', '))
  const env = parsed.data
  if (env.HOSTING_IMAGE_RECLAIM_MODE !== 'off' &&
      (env.HOSTING_RELEASES_ENABLED !== 'true' || !env.HOSTING_IMAGE_RECLAIM_CREDENTIALS ||
        !artifactRegistryNamespace.test(env.HOSTING_BUILD_REGISTRY_NAMESPACE ?? ''))) {
    throw new Error('Image reclamation needs managed releases, a Google Docker repository and dedicated cleanup credentials.')
  }
  if (Boolean(env.HOSTING_BUILD_REGISTRY_USERNAME) !== Boolean(env.HOSTING_BUILD_REGISTRY_PASSWORD)) {
    throw new Error('Set both HOSTING_BUILD_REGISTRY_USERNAME and HOSTING_BUILD_REGISTRY_PASSWORD for platform-managed build storage.')
  }
  if (env.HOSTING_BUILD_REGISTRY_USERNAME && !env.HOSTING_BUILD_REGISTRY_NAMESPACE) {
    throw new Error('Platform-managed build registry credentials require HOSTING_BUILD_REGISTRY_NAMESPACE.')
  }
  if (env.HOSTING_BUILD_TEMPLATE || env.HOSTING_BUILD_REGISTRY_NAMESPACE || env.HOSTING_BUILD_RAILPACK_FRONTEND) {
    if (env.HOSTING_RELEASES_ENABLED !== 'true' || !env.HOSTING_RELEASE_DOCKER_TEMPLATE || !env.HOSTING_BUILD_TEMPLATE ||
        !env.HOSTING_BUILD_REGISTRY_NAMESPACE || !env.HOSTING_BUILD_RAILPACK_FRONTEND ||
        (!env.HOSTING_REGISTRY_ENCRYPTION_KEY && !env.HOSTING_BUILD_REGISTRY_USERNAME)) {
      throw new Error('GitHub source builds need managed OCI releases, a builder template, an artifact registry namespace, a pinned Railpack frontend and registry credentials.')
    }
  }
  const githubValues = [
    env.HOSTING_GITHUB_APP_ID, env.HOSTING_GITHUB_APP_SLUG, env.HOSTING_GITHUB_APP_CLIENT_ID,
    env.HOSTING_GITHUB_APP_CLIENT_SECRET, env.HOSTING_GITHUB_APP_PRIVATE_KEY,
    env.HOSTING_GITHUB_WEBHOOK_SECRET, env.HOSTING_GITHUB_REDIRECT_URI,
  ]
  if (githubValues.some(Boolean)) {
    if (!githubValues.every(Boolean)) {
      throw new Error('GitHub App integration requires app ID, slug, client ID, client secret, private key, webhook secret and redirect URI.')
    }
    try {
      env.HOSTING_GITHUB_APP_PRIVATE_KEY = normalizeGitHubPrivateKey(env.HOSTING_GITHUB_APP_PRIVATE_KEY!)
    } catch {
      throw new Error('HOSTING_GITHUB_APP_PRIVATE_KEY must be a valid RSA PEM private key.')
    }
    const redirect = new URL(env.HOSTING_GITHUB_REDIRECT_URI!)
    const local = source.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(redirect.hostname) &&
      ['http:', 'https:'].includes(redirect.protocol)
    const configuredConsoleOrigins = new Set<string>()
    for (const raw of [source.CONSOLE_ORIGIN, ...(source.CORS_ORIGIN ?? '').split(',')]) {
      if (!raw || raw.trim() === '*') continue
      try { configuredConsoleOrigins.add(new URL(raw.trim()).origin) } catch { /* ignore invalid */ }
    }
    const consoleOrigin = configuredConsoleOrigins.size > 0
      ? configuredConsoleOrigins.has(redirect.origin)
      : redirect.protocol === 'https:'
    if (!['/machines', '/sandboxes', '/hosting'].includes(redirect.pathname) || redirect.search || redirect.hash ||
        redirect.username || redirect.password || !(local || consoleOrigin)) {
      throw new Error('GitHub App redirect URI must return to the Corevelos Machines workspace.')
    }
    for (const override of [env.HOSTING_GITHUB_API_URL, env.HOSTING_GITHUB_OAUTH_URL]) {
      if (!override) continue
      const parsedOverride = new URL(override)
      const isLoopback = source.NODE_ENV !== 'production' && ['127.0.0.1', 'localhost'].includes(parsedOverride.hostname)
      if (parsedOverride.protocol !== 'https:' && !isLoopback) {
        throw new Error('GitHub API and OAuth base URLs must use HTTPS.')
      }
    }
  }
  if (Boolean(env.HOSTING_TCP_HOST) !== Boolean(env.HOSTING_TCP_RANGE)) {
    throw new Error('Set both HOSTING_TCP_HOST and HOSTING_TCP_RANGE to offer public TCP.')
  }
  const hasProvider = Boolean(env.HOSTING_CF_ZONE_ID && env.HOSTING_CF_TOKEN)
  const hasProviderSetting = Boolean(env.HOSTING_CF_ZONE_ID || env.HOSTING_CF_TOKEN || env.HOSTING_CF_TUNNEL_ID)
  if (env.HOSTING_DNS_MODE === 'cloudflare' && (hasProviderSetting || source.NODE_ENV === 'production') &&
      !(hasProvider && env.HOSTING_CF_TUNNEL_ID)) {
    throw new Error('Managed hosting DNS requires a Cloudflare zone ID, DNS token and tunnel ID.')
  }
  if (env.HOSTING_CF_CUSTOM_DOMAINS === 'true' && !hasProvider) {
    throw new Error('Custom hosting domains require a Cloudflare zone ID and certificate management token.')
  }
  if (env.HOSTING_CF_DCV_DELEGATION_ID && env.HOSTING_CF_CUSTOM_DOMAINS !== 'true') {
    throw new Error('Certificate delegation requires Cloudflare custom domains.')
  }
  if (env.HOSTING_CF_OAUTH_CLIENT_ID || env.HOSTING_CF_OAUTH_REDIRECT_URI) {
    if (!env.HOSTING_CF_OAUTH_CLIENT_ID || !env.HOSTING_CF_OAUTH_REDIRECT_URI || !env.HOSTING_CF_DCV_DELEGATION_ID) {
      throw new Error('Automatic Cloudflare DNS setup needs a client ID, redirect URI and certificate delegation.')
    }
    const redirect = new URL(env.HOSTING_CF_OAUTH_REDIRECT_URI)
    const local = source.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(redirect.hostname) &&
      ['http:', 'https:'].includes(redirect.protocol)
    const configuredOrigins = new Set<string>()
    for (const raw of [source.CONSOLE_ORIGIN, ...(source.CORS_ORIGIN ?? '').split(',')]) {
      if (!raw || raw.trim() === '*') continue
      try { configuredOrigins.add(new URL(raw.trim()).origin) } catch { /* ignore invalid */ }
    }
    const allowedOrigin = configuredOrigins.size > 0
      ? configuredOrigins.has(redirect.origin)
      : redirect.protocol === 'https:'
    if (!['/machines', '/sandboxes', '/hosting'].includes(redirect.pathname) || redirect.search || redirect.hash || redirect.username || redirect.password ||
        !(local || allowedOrigin)) throw new Error('Cloudflare OAuth must return to the Corevelos Machines workspace.')
  }
  if (!env.HOSTING_CONNECT_HOST.endsWith('.' + env.HOSTING_DOMAIN)) {
    throw new Error('HOSTING_CONNECT_HOST must be under HOSTING_DOMAIN.')
  }
  if (source.NODE_ENV === 'production' && (env.HOSTING_DOMAIN === 'corevelos.com' || env.HOSTING_DOMAIN.endsWith('.corevelos.com'))) {
    throw new Error('Production hosted apps require a DNS zone separate from the Corevelos dashboard.')
  }
  return env
}

export type HostingConfig = NonNullable<ReturnType<typeof readHostingEnv>>

export const edgeConfigSchema = z.object({
  HOSTING_CONNECT_HOST: HostedHostnameSchema,
  HOSTING_CONNECT_PORT: connectPort,
  HOSTING_EDGE_TOKEN: secret,
  HOSTING_CONTROL_URL: z.url().refine(value => {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  }),
  HOSTING_HTTP_PORT: z.coerce.number().int().min(1024).max(65535).default(8788),
  HOSTING_TCP_RANGE: tcpRange.optional(),
  HOSTING_TCP_BIND: z.ipv4().default('0.0.0.0'),
  HOSTING_EDGE_MAX_HTTP_STREAMS: z.coerce.number().int().min(128).max(65536).default(4096),
  HOSTING_EDGE_MAX_PERSISTENT_STREAMS: z.coerce.number().int().min(64).max(65536).default(2048),
  HOSTING_EDGE_MAX_PUBLISHERS: z.coerce.number().int().min(32).max(16384).default(1024),
  HOSTING_EDGE_MAX_CONNECTIONS: z.coerce.number().int().min(128).max(65536).default(4096),
  HOSTING_EDGE_MEMORY_LIMIT_BYTES: z.coerce.number().int().min(64 * 1024 * 1024).optional(),
})

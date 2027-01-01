import { stripTrailingSlashes } from '../text-normalize.js'
/**
 * Standalone Managed PostgreSQL TLS/SNI Wake-on-Connect Edge Proxy Daemon.
 *
 * Designed to run on compute nodes (or dedicated edge hosts) independently of
 * the stateless API control plane — matching `hosting/edge.ts` so API rolling
 * deployments stay zero-downtime while external PostgreSQL traffic stays inside
 * the compute VPC and terminates publicly trusted wildcard TLS at the edge.
 *
 * Run via:
 *   node --preserve-symlinks-main node_modules/@corevelos/control-plane/dist/databases/edge.js
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyBaseLogger } from 'fastify'
import { z } from 'zod'

import { AppError } from '../errors.js'
import { API_PREFIX } from '../version.js'
import { ManagedPgProxy, type ManagedPgProxyBackend } from './pgProxy.js'
import type { BackendTcpEndpoint } from './service.js'

const booleanish = (defaultValue: boolean) =>
  z.preprocess((raw) => {
    if (raw === undefined || raw === '') return defaultValue
    if (typeof raw === 'boolean') return raw
    const value = String(raw).trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(value)) return true
    if (['0', 'false', 'no', 'off'].includes(value)) return false
    return raw
  }, z.boolean())

export const pgEdgeEnvSchema = z.object({
  MANAGED_PG_CONTROL_URL: z.string().url(),
  MANAGED_PG_EDGE_TOKEN: z.string().trim().min(16),
  MANAGED_PG_DOMAIN: z.string().trim().min(1),
  MANAGED_PG_PROXY_BIND: z.string().trim().default('0.0.0.0'),
  MANAGED_PG_PROXY_PORT: z.coerce.number().int().min(1).max(65_535).default(5432),
  MANAGED_PG_TLS_CERT_PATH: z.string().trim().default(''),
  MANAGED_PG_TLS_KEY_PATH: z.string().trim().default(''),
  MANAGED_PG_REQUIRE_TLS: booleanish(true),
  MANAGED_PG_EDGE_NODE_IP: z.string().trim().default(''),
  MANAGED_PG_MAX_CONNECTIONS: z.coerce.number().int().min(16).max(65_535).default(2048),
  MANAGED_PG_WAKE_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(300_000).default(65_000),
})

const ResolveResponseSchema = z.object({
  databaseId: z.string(),
  endpoint: z.object({
    host: z.string(),
    port: z.number().int(),
    sandboxHost: z.string().optional(),
    sandboxPort: z.number().int().optional(),
  }),
  wokeMs: z.number().nullable(),
})

const ControlErrorSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }).optional(),
  message: z.string().optional(),
})

export interface RemotePgBackendOptions {
  controlUrl: string
  token: string
  wakeTimeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface RemotePgBackend extends ManagedPgProxyBackend {
  checkHealth(): Promise<void>
}

export function createRemotePgBackend(options: RemotePgBackendOptions): RemotePgBackend {
  const base = stripTrailingSlashes(options.controlUrl)
  const headers = {
    authorization: `Bearer ${options.token}`,
    'content-type': 'application/json',
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const wakeTimeoutMs = options.wakeTimeoutMs ?? 65_000

  const post = async (path: string, body: unknown, timeoutMs: number): Promise<Response> => {
    const url = new URL(`${API_PREFIX}/databases/edge/${path}`, `${base}/`)
    return fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers,
      body: JSON.stringify(body),
    })
  }

  return {
    async checkHealth(): Promise<void> {
      const res = await post('health', {}, 10_000)
      if (!res.ok) {
        throw new Error(`Managed PostgreSQL control API health check failed (HTTP ${res.status}).`)
      }
    },

    async resolveProxyConnection(input): Promise<{
      databaseId: string
      endpoint: BackendTcpEndpoint
      wokeMs: number | null
    }> {
      const res = await post('resolve', input, wakeTimeoutMs)
      const text = await res.text()
      let parsed: unknown
      try {
        parsed = text ? JSON.parse(text) : null
      } catch {
        parsed = null
      }
      if (!res.ok) {
        const errShape = ControlErrorSchema.safeParse(parsed)
        const code = errShape.success ? errShape.data.error?.code : undefined
        const message =
          (errShape.success ? errShape.data.error?.message ?? errShape.data.message : undefined) ||
          `Database connection rejected (HTTP ${res.status}).`
        const appCode =
          code === 'forbidden' ||
          code === 'unauthorized' ||
          code === 'not_found' ||
          code === 'quota_exceeded' ||
          code === 'rate_limited' ||
          code === 'conflict' ||
          code === 'bad_request'
            ? code
            : res.status === 404
              ? 'not_found'
              : res.status === 403
                ? 'forbidden'
                : res.status === 429
                  ? 'rate_limited'
                  : 'upstream_unavailable'
        throw new AppError(res.status, appCode, message)
      }
      return ResolveResponseSchema.parse(parsed)
    },

    async recordProxyConnectionDelta(databaseId: string, delta: 1 | -1): Promise<void> {
      try {
        await post('connection', { databaseId, delta }, 5_000)
      } catch {
        // Best-effort telemetry; never disrupt an active PostgreSQL wire session.
      }
    },
  }
}

function createConsoleLogger(): FastifyBaseLogger {
  const log = (level: string, ...args: unknown[]) => {
    const line = JSON.stringify({ level, time: new Date().toISOString(), args })
    if (level === 'error' || level === 'fatal') console.error(line)
    else console.log(line)
  }
  const logger = {
    level: 'info',
    fatal: (...a: unknown[]) => log('fatal', ...a),
    error: (...a: unknown[]) => log('error', ...a),
    warn: (...a: unknown[]) => log('warn', ...a),
    info: (...a: unknown[]) => log('info', ...a),
    debug: () => {},
    trace: () => {},
    silent: () => {},
    child: () => logger,
  }
  return logger as unknown as FastifyBaseLogger
}

async function main(): Promise<void> {
  const parsed = pgEdgeEnvSchema.safeParse(process.env)
  if (!parsed.success) {
    throw new Error(
      'Invalid managed PostgreSQL edge settings: ' +
        parsed.error.issues.map((issue) => issue.path.join('.')).join(', '),
    )
  }
  const env = parsed.data
  const logger = createConsoleLogger()
  const backend = createRemotePgBackend({
    controlUrl: env.MANAGED_PG_CONTROL_URL,
    token: env.MANAGED_PG_EDGE_TOKEN,
    wakeTimeoutMs: env.MANAGED_PG_WAKE_TIMEOUT_MS,
  })
  await backend.checkHealth()

  const proxy = new ManagedPgProxy({
    service: backend,
    domain: env.MANAGED_PG_DOMAIN,
    host: env.MANAGED_PG_PROXY_BIND,
    port: env.MANAGED_PG_PROXY_PORT,
    ...(env.MANAGED_PG_TLS_CERT_PATH && env.MANAGED_PG_TLS_KEY_PATH
      ? { tlsCertPath: env.MANAGED_PG_TLS_CERT_PATH, tlsKeyPath: env.MANAGED_PG_TLS_KEY_PATH }
      : {}),
    requireTls: env.MANAGED_PG_REQUIRE_TLS,
    localNodeIp: env.MANAGED_PG_EDGE_NODE_IP,
    maxConnections: env.MANAGED_PG_MAX_CONNECTIONS,
    logger,
  })

  await proxy.listen()

  process.on('SIGHUP', () => {
    try {
      proxy.reloadTls()
    } catch (error) {
      logger.error({ err: error instanceof Error ? error.message : String(error) }, 'TLS reload failed')
    }
  })

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    await proxy.close()
  }
  process.once('SIGTERM', () => {
    void shutdown()
  })
  process.once('SIGINT', () => {
    void shutdown()
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Corevelos managed PostgreSQL edge proxy failed to start.')
    process.exitCode = 1
  })
}

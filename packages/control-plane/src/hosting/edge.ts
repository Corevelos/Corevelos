import { once } from 'node:events'
import type { Server } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { API_PREFIX } from '../version.js'
import { edgeConfigSchema } from './config.js'
import { createHostingGateway } from './gateway.js'
import { edgeResult, type EdgeQuery, type EdgeRoute } from './service.js'

const responseSchema = z.object({ route: edgeResult.nullable() })

const DEFAULT_ROUTE_CACHE_TTL_MS = 3_000
const DEFAULT_ROUTE_CACHE_MAX_ENTRIES = 10_000

export type EdgeLookup = ((input: EdgeQuery) => Promise<EdgeRoute | null>) & {
  invalidateService: (serviceId: string) => void
}

/**
 * Coalesce overlapping edge lookups and keep a bounded short-TTL positive route
 * cache for hostname/port lookups so traffic bursts don't hammer the control
 * plane and Postgres on every asset request. Auth/check queries and negative
 * (404) lookups are never cached, and disconnects evict cached routes immediately.
 */
export function createEdgeLookup(
  endpoint: URL,
  token: string,
  fetchImpl: typeof fetch = fetch,
  options: { cacheTtlMs?: number; maxCacheEntries?: number; now?: () => number } = {},
): EdgeLookup {
  const inFlight = new Map<string, Promise<EdgeRoute | null>>()
  const cache = new Map<string, { route: EdgeRoute; expiresAt: number }>()
  const serviceInvalidationEpoch = new Map<string, number>()
  let invalidationEpoch = 0
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_ROUTE_CACHE_TTL_MS
  const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_ROUTE_CACHE_MAX_ENTRIES
  const now = options.now ?? (() => performance.now())
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

  const isCacheable = (input: EdgeQuery) =>
    cacheTtlMs > 0 && (input.kind === 'hostname' || input.kind === 'port')

  const send = async (input: EdgeQuery): Promise<EdgeRoute | null> => {
    const canRetry = input.kind !== 'publisher'
    const body = JSON.stringify(input)
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await fetchImpl(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3500), headers, body,
        })
        if (!result.ok) {
          if (canRetry && attempt === 0 && result.status >= 500) {
            await new Promise(resolve => setTimeout(resolve, 50))
            continue
          }
          throw new Error('Hosting control API is unavailable.')
        }
        return responseSchema.parse(await result.json()).route
      } catch (error) {
        if (!canRetry || attempt > 0 || (error instanceof Error && error.message === 'Hosting control API is unavailable.')) {
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    }
  }

  const lookupFn = ((input: EdgeQuery) => {
    if (input.kind === 'publisher') return send(input)
    const key = JSON.stringify(input)
    const cacheable = isCacheable(input)
    if (cacheable) {
      const hit = cache.get(key)
      if (hit) {
        if (hit.expiresAt > now()) return Promise.resolve(hit.route)
        cache.delete(key)
      }
    }
    const existing = inFlight.get(key)
    if (existing) return existing
    const startedEpoch = invalidationEpoch
    const promise = send(input).then(route => {
      if (cacheable) {
        if (route) {
          // Do not populate cache if this service was invalidated while the lookup was in flight
          // (prevents a pre-promotion lookup from poisoning the cache with a stale revision).
          const invalidatedAt = serviceInvalidationEpoch.get(route.id) ?? 0
          if (invalidatedAt <= startedEpoch) {
            if (cache.size >= maxCacheEntries && !cache.has(key)) {
              const oldest = cache.keys().next().value
              if (oldest !== undefined) cache.delete(oldest)
            }
            cache.set(key, { route, expiresAt: now() + cacheTtlMs })
          }
        } else {
          cache.delete(key)
        }
      } else if (input.kind === 'check' && !route) {
        lookupFn.invalidateService(input.value)
      }
      return route
    }).finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key)
    })
    inFlight.set(key, promise)
    return promise
  }) as EdgeLookup

  lookupFn.invalidateService = (serviceId: string) => {
    invalidationEpoch++
    serviceInvalidationEpoch.set(serviceId, invalidationEpoch)
    if (serviceInvalidationEpoch.size > maxCacheEntries) {
      const oldest = serviceInvalidationEpoch.keys().next().value
      if (oldest !== undefined) serviceInvalidationEpoch.delete(oldest)
    }
    for (const [key, entry] of cache) {
      if (entry.route.id === serviceId) cache.delete(key)
    }
  }

  return lookupFn
}

async function main() {
  const parsed = edgeConfigSchema.safeParse(process.env)
  if (!parsed.success) throw new Error('Invalid hosting edge settings: ' + parsed.error.issues.map(issue => issue.path.join('.')).join(', '))
  const env = parsed.data
  const endpoint = new URL(`${API_PREFIX}/hosting/edge`, env.HOSTING_CONTROL_URL)
  const lookup = createEdgeLookup(endpoint, env.HOSTING_EDGE_TOKEN)
  await lookup({ kind: 'health' })
  const gateway = createHostingGateway({
    connectHost: env.HOSTING_CONNECT_HOST,
    connectPort: env.HOSTING_CONNECT_PORT,
    lookup,
    maxHttpStreams: env.HOSTING_EDGE_MAX_HTTP_STREAMS,
    maxPersistentStreams: env.HOSTING_EDGE_MAX_PERSISTENT_STREAMS,
    maxPublishers: env.HOSTING_EDGE_MAX_PUBLISHERS,
    maxConnections: env.HOSTING_EDGE_MAX_CONNECTIONS,
    memoryLimitBytes: env.HOSTING_EDGE_MEMORY_LIMIT_BYTES,
  })
  const listeners: Server[] = [gateway.server.listen(env.HOSTING_HTTP_PORT, '127.0.0.1')]
  if (env.HOSTING_TCP_RANGE) {
    for (let port = env.HOSTING_TCP_RANGE.start; port <= env.HOSTING_TCP_RANGE.end; port++) {
      listeners.push(gateway.tcp(port).listen(port, env.HOSTING_TCP_BIND))
    }
  }
  let closing = false
  const close = (drainMs = 15_000) => {
    if (closing) return
    closing = true
    for (const listener of listeners) listener.close()
    void gateway.close(drainMs)
  }
  try {
    await Promise.all(listeners.map(listener => once(listener, 'listening')))
  } catch (error) {
    close(0)
    throw error
  }
  for (const listener of listeners) listener.on('error', () => {
    console.error('Corevelos hosting listener failed.')
    process.exitCode = 1
    close(0)
  })
  process.once('SIGTERM', () => close(15_000))
  process.once('SIGINT', () => close(15_000))
  console.info('Corevelos hosting gateway listening.')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Corevelos hosting gateway failed to start.')
    process.exitCode = 1
  })
}

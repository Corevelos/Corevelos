import { createHash } from 'node:crypto'
import { Redis } from 'ioredis'
import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from '@fastify/rate-limit'
import type { RouteOptions } from 'fastify'
import { AppError } from '../errors.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const unavailable = (cause?: unknown) => new AppError(503, 'upstream_unavailable',
  'Request throttling is temporarily unavailable. Please retry shortly.', { retryAfterSeconds: 1, cause })

// A fixed UTC-minute budget, preserving the published requests/minute contract.
// Metadata and counters are separate: changing a tier never resets used quota.
const WORKSPACE = `
local epoch = redis.call('GET', KEYS[1]) or '0'
local rule = redis.call('HMGET', KEYS[2], 'epoch', 'limit')
if rule[1] ~= epoch or not tonumber(rule[2]) then return {-1, epoch, 0} end
local limit = tonumber(rule[2])
if limit < 0 then return redis.error_reply('invalid rate limit') end
if limit == 0 then return {1, 0, 0} end
local now
if ARGV[1] ~= '' then now = tonumber(ARGV[1]) else
  local time = redis.call('TIME'); now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
end
local minute = math.floor(now / 60000)
local ttl = 60000 - (now % 60000)
local state = redis.call('HMGET', KEYS[3], 'minute', 'count')
local count = 0
if tonumber(state[1]) == minute then
  count = tonumber(state[2])
  if not count or count < 0 then return redis.error_reply('invalid rate counter') end
end
if count >= limit then return {0, count, math.ceil(ttl / 1000)} end
redis.call('HSET', KEYS[3], 'minute', minute, 'count', count + 1)
redis.call('PEXPIRE', KEYS[3], ttl + 1000)
return {1, count + 1, math.ceil(ttl / 1000)}
`
const SAVE_RULE = `
if (redis.call('GET', KEYS[1]) or '0') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[2], 'epoch', ARGV[1], 'limit', ARGV[2])
redis.call('PEXPIRE', KEYS[2], ARGV[3])
return 1
`
// Same TTL/counter behavior as Fastify's Redis store, including route overrides.
const CREDENTIAL = `
local current = redis.call('INCR', KEYS[1])
local ttl = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
if current == 1 or (ARGV[3] == 'true' and current > max) then
  redis.call('PEXPIRE', KEYS[1], ttl)
elseif ARGV[4] == 'true' and current > max then
  ttl = math.min(ttl * (2 ^ (current - max - 1)), (2^53)-1)
  redis.call('PEXPIRE', KEYS[1], ttl)
else ttl = redis.call('PTTL', KEYS[1]) end
return {current, ttl}
`
const READ_CREDENTIAL = `
local current = tonumber(redis.call('GET', KEYS[1])) or 0
return {current, math.max(0, redis.call('PTTL', KEYS[1]))}
`

export function rateLimitNamespace(databaseUrl: string, schema: string): string {
  const url = new URL(databaseUrl)
  return `corevelos:rate:v1:${hash(`${url.hostname.replace('-pooler.', '.')}|${url.pathname}|${schema}`).slice(0, 20)}`
}

export class RedisRateLimits {
  private readonly client: Redis
  private readonly epoch: string
  private readonly loads = new Map<string, Promise<void>>()
  private healthy = false
  private closed = false
  private warned = false
  private initialization: Promise<void> | undefined
  private opening: Promise<void> | undefined

  constructor(private readonly options: {
    url: string; namespace: string; policyTtlMs?: number; connectTimeoutMs?: number; commandTimeoutMs?: number;
    /** Tests can advance the window; production always uses Redis server time. */
    clock?: () => number;
    logger?: { warn(context: unknown, message: string): void };
  }) {
    this.epoch = `${options.namespace}:epoch`
    this.client = new Redis(options.url, {
      lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
      connectTimeout: options.connectTimeoutMs ?? 1000, commandTimeout: options.commandTimeoutMs ?? 250,
      retryStrategy: attempt => Math.min(100 * attempt, 2000),
    })
    this.client.on('ready', () => {
      this.healthy = false
      // Reconnection fences metadata which could have changed during an outage.
      this.initialization = this.invalidateRules().then(() => { this.healthy = true; this.warned = false })
        .catch(() => { this.healthy = false })
    })
    this.client.on('close', () => { this.healthy = false })
    this.client.on('error', () => {
      if (!this.warned) this.options.logger?.warn({}, 'Rate-limit Redis unavailable; requests fail closed')
      this.warned = true
    })
  }

  async connect(): Promise<void> {
    if (this.healthy) return
    if (!this.opening) this.opening = (async () => {
      try {
        if (this.client.status === 'wait') await this.client.connect()
        await this.initialization
        this.assertReady()
      } catch (cause) { this.close(); throw unavailable(cause) }
    })().finally(() => { this.opening = undefined })
    return this.opening
  }

  private assertReady(): void {
    if (this.closed || !this.healthy || this.client.status !== 'ready') throw unavailable()
  }

  async ready(): Promise<void> {
    this.assertReady()
    // PING also succeeds on a read-only replica or an out-of-memory server.
    // Readiness must prove the bounded write used by request counters can work.
    try { await this.client.set(`${this.options.namespace}:ready`, '1', 'PX', 1000) }
    catch (cause) { throw unavailable(cause) }
  }

  close(): void { this.closed = true; this.healthy = false; this.client.disconnect(false) }

  async invalidateRules(): Promise<void> {
    try { await this.client.incr(this.epoch) } catch (cause) { throw unavailable(cause) }
  }

  async consume(subject: string, loadLimit: () => Promise<number>, observe?: (stage: 'policy' | 'counter', durationMs: number) => void): Promise<void> {
    this.assertReady()
    const key = `${this.options.namespace}:workspace:${hash(subject)}`
    for (let attempt = 0; attempt < 3; attempt++) {
      let result: unknown
      const counterStart = observe ? performance.now() : 0
      try {
        result = await this.client.eval(WORKSPACE, 3, this.epoch, `${key}:rule`, `${key}:window`, this.options.clock?.() ?? '')
      } catch (cause) { throw unavailable(cause) }
      finally { observe?.('counter', performance.now() - counterStart) }
      if (!Array.isArray(result)) throw unavailable()
      if (result[0] === 1) return
      if (result[0] === 0) {
        throw new AppError(429, 'rate_limited', 'Workspace tier request rate exceeded', {
          retryAfterSeconds: Number(result[2]), details: { source: 'corevelos', scope: 'workspace', kind: 'requests' },
        })
      }
      if (result[0] !== -1 || typeof result[1] !== 'string') throw unavailable()
      const epoch = result[1], loadingKey = `${key}:${epoch}`
      let pending = this.loads.get(loadingKey)
      if (!pending) {
        pending = (async () => {
          const limit = await loadLimit()
          if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid workspace rate limit')
          try { await this.client.eval(SAVE_RULE, 2, this.epoch, `${key}:rule`, epoch, limit, this.options.policyTtlMs ?? 30_000) }
          catch (cause) { throw unavailable(cause) }
        })().finally(() => { this.loads.delete(loadingKey) })
        this.loads.set(loadingKey, pending)
      }
      const policyStart = observe ? performance.now() : 0
      try { await pending }
      finally { observe?.('policy', performance.now() - policyStart) }
    }
    throw unavailable()
  }

  fastifyStore(): FastifyRateLimitStoreCtor {
    const owner = this
    type Options = { continueExceeding?: boolean; exponentialBackoff?: boolean }
    return class SharedStore implements FastifyRateLimitStore {
      constructor(private readonly settings: Options = {}, private readonly prefix = `${owner.options.namespace}:credential`) {}
      incr(key: string, callback: (error: Error | null, result?: { current: number; ttl: number }) => void, timeWindow: number, max: number): void {
        try { owner.assertReady() } catch (error) { callback(error as Error); return }
        owner.client.eval(CREDENTIAL, 1, `${this.prefix}:${hash(key)}`, timeWindow, max,
          String(this.settings.continueExceeding ?? false), String(this.settings.exponentialBackoff ?? false))
          .then(result => { const values = result as number[]; callback(null, { current: values[0]!, ttl: values[1]! }) })
          .catch(cause => callback(unavailable(cause)))
      }
      read(key: string, callback: (error: Error | null, result?: { current: number; ttl: number }) => void): void {
        try { owner.assertReady() } catch (error) { callback(error as Error); return }
        owner.client.eval(READ_CREDENTIAL, 1, `${this.prefix}:${hash(key)}`)
          .then(result => { const values = result as number[]; callback(null, { current: values[0]!, ttl: values[1]! }) })
          .catch(cause => callback(unavailable(cause)))
      }
      child(routeOptions: RouteOptions & { path: string; prefix: string }): FastifyRateLimitStore {
        const route = routeOptions as unknown as Options & { routeInfo: { method: string; url: string } }
        return new SharedStore({ ...this.settings, ...route }, `${this.prefix}:route:${hash(`${route.routeInfo.method}:${route.routeInfo.url}`)}`)
      }
    }
  }
}

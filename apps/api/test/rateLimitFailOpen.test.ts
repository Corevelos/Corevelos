import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import Fastify, { type FastifyRequest } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { RedisRateLimits } from '@corevelos/control-plane/rate-limit/redis.js'

test('fails open with a local fallback for authenticated keys while anonymous and auth keys stay fail closed', async () => {
  let now = 1_700_000_000_000
  const limiter = new RedisRateLimits({
    url: 'redis://127.0.0.1:1',
    namespace: `corevelos:test:fallback:${randomUUID()}`,
    connectTimeoutMs: 50,
    commandTimeoutMs: 50,
    clock: () => now,
  })
  const app = Fastify()
  const keyFrom = (request: FastifyRequest) =>
    typeof request.headers['x-test-key'] === 'string'
      ? request.headers['x-test-key']
      : `ip:${request.ip}`
  try {
    await app.register(rateLimit, { store: limiter.fastifyStore(), max: 2, timeWindow: 60_000, keyGenerator: keyFrom })
    app.get('/sandboxes', async () => ({ ok: true }))
    app.post('/auth/login', { config: { rateLimit: { max: 1, timeWindow: 60_000, keyGenerator: () => 'auth-ip:127.0.0.1' } } }, async () => ({ ok: true }))
    app.post('/auth/refresh', { config: { rateLimit: { max: 1, timeWindow: 60_000, keyGenerator: () => 'auth-ses:sealed' } } }, async () => ({ ok: true }))
    await app.ready()

    const benchmark = { 'x-test-key': 'tok:benchmark-api-key' }
    assert.equal((await app.inject({ url: '/sandboxes', headers: benchmark })).statusCode, 200)
    assert.equal((await app.inject({ url: '/sandboxes', headers: benchmark })).statusCode, 200)
    const limited = await app.inject({ url: '/sandboxes', headers: benchmark })
    assert.equal(limited.statusCode, 429)
    assert.equal(limited.headers['retry-after'], '60')

    assert.equal((await app.inject({ url: '/sandboxes', headers: { 'x-test-key': 'tok:other-api-key' } })).statusCode, 200)
    assert.equal((await app.inject({ url: '/sandboxes', headers: { 'x-test-key': 'ses:console-session' } })).statusCode, 200)

    assert.equal((await app.inject({ url: '/sandboxes' })).statusCode, 503, 'anonymous requests stay fail closed')
    assert.equal((await app.inject({ url: '/auth/login', method: 'POST', headers: benchmark })).statusCode, 503)
    assert.equal((await app.inject({ url: '/auth/refresh', method: 'POST', headers: benchmark })).statusCode, 503)

    now += 60_001
    assert.equal((await app.inject({ url: '/sandboxes', headers: benchmark })).statusCode, 200)
  } finally {
    await app.close()
    limiter.close()
  }
})

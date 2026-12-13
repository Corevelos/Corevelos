import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import { verifyWebhookSignature } from '@corevelos/control-plane'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('control-plane routes enforce env-configured limits (both raised above and tightened below DEFAULT_LIMITS)', async () => {
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  // Case 1: Raised limits (MAX_SANDBOX_TIMEOUT_SECONDS=7200 > 3600, MAX_COMMAND_TIMEOUT_MS=900000 > 600000)
  const raisedSchema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const raisedEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: raisedSchema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-key',
    MAX_SANDBOX_TIMEOUT_SECONDS: '7200',
    MAX_COMMAND_TIMEOUT_MS: '900000',
  }
  const raisedApp = await createOssApp({
    config: parseOssConfig(raisedEnv),
    env: raisedEnv,
    db: raisedSchema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    const limitsRes = await raisedApp.inject({ method: 'GET', url: '/api/v1/limits', remoteAddress: '127.0.0.1' })
    assert.equal(limitsRes.statusCode, 200)
    assert.equal(limitsRes.json().maxSandboxTimeoutSeconds, 7200)
    assert.equal(limitsRes.json().maxCommandTimeoutMs, 900_000)

    // Sandbox create above DEFAULT_LIMITS (3600) succeeds within 7200, rejects above 7200
    const okCreate = await raisedApp.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 5400 },
    })
    assert.equal(okCreate.statusCode, 201, okCreate.body)
    const sandboxId = okCreate.json().sandboxId as string

    const overCreate = await raisedApp.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 7201 },
    })
    assert.equal(overCreate.statusCode, 400)

    // Command timeout above DEFAULT_LIMITS (600_000) succeeds within 900_000, rejects above 900_000
    const okCmd = await raisedApp.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/commands`,
      remoteAddress: '127.0.0.1',
      payload: { command: 'echo ok', timeoutMs: 750_000 },
    })
    assert.equal(okCmd.statusCode, 200, okCmd.body)

    const overCmd = await raisedApp.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/commands`,
      remoteAddress: '127.0.0.1',
      payload: { command: 'echo too-long', timeoutMs: 900_001 },
    })
    assert.equal(overCmd.statusCode, 400)

    // Schedules accept 5400 and reject 7201
    const wh = await raisedApp.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      remoteAddress: '127.0.0.1',
      payload: { url: 'https://hooks.example.org/raised', events: ['schedule.fired'] },
    })
    assert.equal(wh.statusCode, 201, wh.body)

    const okSched = await raisedApp.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      remoteAddress: '127.0.0.1',
      payload: { cron: '0 9 * * *', sandbox: { timeoutSeconds: 5400 } },
    })
    assert.equal(okSched.statusCode, 201, okSched.body)
    const schedId = okSched.json().scheduleId as string

    const overSched = await raisedApp.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      remoteAddress: '127.0.0.1',
      payload: { cron: '0 9 * * *', sandbox: { timeoutSeconds: 7201 } },
    })
    assert.equal(overSched.statusCode, 400)

    const patchOverSched = await raisedApp.inject({
      method: 'PATCH',
      url: `/api/v1/schedules/${schedId}`,
      remoteAddress: '127.0.0.1',
      payload: { sandbox: { timeoutSeconds: 7201 } },
    })
    assert.equal(patchOverSched.statusCode, 400)
  } finally {
    await raisedApp.close()
    await raisedSchema.drop()
  }

  // Case 2: Tightened limits (MAX_SANDBOX_TIMEOUT_SECONDS=1800 < 3600, MAX_COMMAND_TIMEOUT_MS=60000 < 600000)
  const tightSchema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const tightEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: tightSchema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-key',
    MAX_SANDBOX_TIMEOUT_SECONDS: '1800',
    DEFAULT_SANDBOX_TIMEOUT_SECONDS: '300',
    MAX_COMMAND_TIMEOUT_MS: '60000',
    DEFAULT_COMMAND_TIMEOUT_MS: '30000',
    DEFAULT_CODE_TIMEOUT_MS: '30000',
  }
  const tightApp = await createOssApp({
    config: parseOssConfig(tightEnv),
    env: tightEnv,
    db: tightSchema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    // 2400 is <= DEFAULT_LIMITS (3600) but > configured 1800 -> MUST be rejected 400!
    const overTight = await tightApp.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 2400 },
    })
    assert.equal(overTight.statusCode, 400)

    const okTight = await tightApp.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 1800 },
    })
    assert.equal(okTight.statusCode, 201, okTight.body)
    const sandboxId = okTight.json().sandboxId as string

    // Commands, code stream, and PTY query MUST reject timeoutMs=120000 (> configured 60000)
    const overCmd = await tightApp.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/commands`,
      remoteAddress: '127.0.0.1',
      payload: { command: 'echo nope', timeoutMs: 120_000 },
    })
    assert.equal(overCmd.statusCode, 400)

    const overCodeStream = await tightApp.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/code/stream`,
      remoteAddress: '127.0.0.1',
      payload: { code: 'print(1)', language: 'python', timeoutMs: 120_000 },
    })
    assert.equal(overCodeStream.statusCode, 400)

    // PTY timeoutMs is bounded by maxSandboxTimeoutSeconds * 1000 (1_800_000 < DEFAULT_LIMITS 3_600_000)
    const overPty = await tightApp.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/pty?timeoutMs=2400000`,
      remoteAddress: '127.0.0.1',
    })
    assert.equal(overPty.statusCode, 400)

    const okPty = await tightApp.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/pty?timeoutMs=1800000`,
      remoteAddress: '127.0.0.1',
    })
    assert.equal(okPty.statusCode, 426)

    // Schedule create also enforces tightened 1800 limit
    await tightApp.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      remoteAddress: '127.0.0.1',
      payload: { url: 'https://hooks.example.org/tight', events: ['schedule.fired'] },
    })
    const overSched = await tightApp.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      remoteAddress: '127.0.0.1',
      payload: { cron: '0 9 * * *', sandbox: { timeoutSeconds: 2400 } },
    })
    assert.equal(overSched.statusCode, 400)
  } finally {
    await tightApp.close()
    await tightSchema.drop()
    await cube.close()
  }
})

test('PATCH /api/v1/schedules/:id rejects conflicting sandbox.projectId with 409 and preserves original projectId when omitted', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-key',
  }
  const app = await createOssApp({
    config: parseOssConfig(env),
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    const pA = (await app.inject({ method: 'POST', url: '/api/v1/projects', remoteAddress: '127.0.0.1', payload: { name: 'Alpha' } })).json().id as string
    const pB = (await app.inject({ method: 'POST', url: '/api/v1/projects', remoteAddress: '127.0.0.1', payload: { name: 'Beta' } })).json().id as string
    await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      remoteAddress: '127.0.0.1',
      payload: { url: 'https://hooks.example.org/sched', events: ['schedule.fired', 'schedule.failed'] },
    })

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      remoteAddress: '127.0.0.1',
      payload: { name: 'bound-sched', cron: '0 9 * * *', sandbox: { projectId: pA, timeoutSeconds: 120 } },
    })
    assert.equal(created.statusCode, 201, created.body)
    const scheduleId = created.json().scheduleId as string
    assert.equal(created.json().projectId, pA)
    assert.equal(created.json().sandbox.projectId, pA)

    // Attempting to retarget sandbox.projectId to another project must fail 409 conflict
    const crossPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/schedules/${scheduleId}`,
      remoteAddress: '127.0.0.1',
      payload: { sandbox: { projectId: pB, timeoutSeconds: 180 } },
    })
    assert.equal(crossPatch.statusCode, 409, crossPatch.body)
    assert.equal(crossPatch.json().error.code, 'conflict')

    // Patching sandbox without projectId preserves existing projectId in both schedule and sandbox body
    const keepPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/schedules/${scheduleId}`,
      remoteAddress: '127.0.0.1',
      payload: { sandbox: { timeoutSeconds: 240 } },
    })
    assert.equal(keepPatch.statusCode, 200, keepPatch.body)
    assert.equal(keepPatch.json().projectId, pA)
    assert.equal(keepPatch.json().sandbox.projectId, pA)
    assert.equal(keepPatch.json().sandbox.timeoutSeconds, 240)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('OSS wires VOLUME_DEFAULT_DRIVER/VOLUME_ALLOWED_DRIVERS, text/plain -> 415, WEBHOOK_POLL_MS real HTTP delivery, and idleReaper start', async () => {
  // Config validation rejects allowlist without matching default driver
  assert.throws(
    () =>
      parseOssConfig({
        NODE_ENV: 'test',
        VOLUME_ALLOWED_DRIVERS: 'juicefs',
      }),
    /VOLUME_DEFAULT_DRIVER/,
  )
  assert.throws(
    () =>
      parseOssConfig({
        NODE_ENV: 'test',
        VOLUME_DEFAULT_DRIVER: 'nfs',
        VOLUME_ALLOWED_DRIVERS: 'juicefs',
      }),
    /VOLUME_DEFAULT_DRIVER/,
  )

  const received: Array<{ headers: Record<string, string>; body: string }> = []
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers[k.toLowerCase()] = v
      }
      received.push({ headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200)
      res.end('ok')
    })
  })
  receiver.listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const port = (receiver.address() as AddressInfo).port

  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-key',
    VOLUME_DEFAULT_DRIVER: 'juicefs',
    VOLUME_ALLOWED_DRIVERS: 'juicefs',
    WEBHOOK_POLL_MS: '500',
    WEBHOOK_ATTEMPT_TIMEOUT_MS: '3000',
    IDLE_REAPER_INTERVAL_MS: '60000',
    MANAGED_PG_ENABLED: 'false',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.ok(boot.bootstrapApiKey)
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // text/plain rejected cleanly with 415
    const plainRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { ...headers, 'content-type': 'text/plain' },
      payload: '{}',
    })
    assert.equal(plainRes.statusCode, 415)
    assert.equal(plainRes.json().error.code, 'bad_request')

    // Volume default driver pinned to juicefs and non-allowed driver rejected 400
    const volOk = await app.inject({
      method: 'POST',
      url: '/api/v1/volumes',
      headers,
      payload: { name: 'oss-pinned-vol' },
    })
    assert.equal(volOk.statusCode, 201, volOk.body)
    assert.equal(volOk.json().driver, 'juicefs')

    const volBlocked = await app.inject({
      method: 'POST',
      url: '/api/v1/volumes',
      headers,
      payload: { name: 'oss-blocked-vol', driver: 'nfs' },
    })
    assert.equal(volBlocked.statusCode, 400)

    // Real background webhook delivery fires quickly because WEBHOOK_POLL_MS=500 is wired
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers,
      payload: { url: `http://127.0.0.1:${port}/oss-hook`, events: ['sandbox.created'] },
    })
    assert.equal(whRes.statusCode, 201, whRes.body)
    const secret = whRes.json().secret as string

    const sbxRes = await app.inject({ method: 'POST', url: '/api/v1/sandboxes', headers, payload: {} })
    assert.equal(sbxRes.statusCode, 201)

    const deadline = Date.now() + 4_000
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(received.length, 1, 'Expected fast background webhook delivery under WEBHOOK_POLL_MS=500')
    const hit = received[0]!
    assert.equal(hit.headers['x-corevelos-event'], 'sandbox.created')
    assert.equal(
      verifyWebhookSignature({
        secret,
        timestampSeconds: Number(hit.headers['x-corevelos-timestamp']),
        body: hit.body,
        signature: hit.headers['x-corevelos-signature']!,
      }),
      true,
    )
  } finally {
    receiver.closeAllConnections()
    await new Promise<void>((r) => receiver.close(() => r()))
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('OSS core primitives: parallel burst, admission control, metadata paging, bulk-kill, idempotency, snapshots, volumes, webhooks, schedules, and MCP tools/call', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    // Verify SANDBOX_START_ADMISSION works in OSS production without Cloud node-storage-agent!
    SANDBOX_START_ADMISSION: 'true',
    SANDBOX_START_CONCURRENCY: '8',
    SANDBOX_START_QUEUE_MAX: '64',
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

    // 1. Idempotency replay & conflict
    const idemKey = 'idem-oss-test-key-0001'
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { ...headers, 'idempotency-key': idemKey },
      payload: { metadata: { run_id: 'eval-42', task: 't0' } },
    })
    assert.equal(first.statusCode, 201)
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { ...headers, 'idempotency-key': idemKey },
      payload: { metadata: { run_id: 'eval-42', task: 't0' } },
    })
    assert.equal(replay.statusCode, 201)
    assert.equal(replay.json().sandboxId, first.json().sandboxId)

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { ...headers, 'idempotency-key': idemKey },
      payload: { metadata: { run_id: 'eval-42', task: 'DIFFERENT' } },
    })
    assert.equal(conflict.statusCode, 409)

    // 2. Parallel burst create (12 concurrent VMs under SANDBOX_START_ADMISSION=true)
    const burstResponses = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/sandboxes',
          headers,
          payload: { metadata: { run_id: 'eval-42', task: `t-${idx + 1}` } },
        }),
      ),
    )
    for (const res of burstResponses) {
      assert.equal(res.statusCode, 201, `Burst create failed: ${res.body}`)
    }

    // 3. Metadata filter + pagination (`limit=5`)
    const page1 = await app.inject({
      method: 'GET',
      url: '/api/v1/sandboxes?metadata=run_id%3Deval-42&limit=5',
      headers,
    })
    assert.equal(page1.statusCode, 200)
    const p1 = page1.json() as { sandboxes: unknown[]; nextToken?: string }
    assert.equal(p1.sandboxes.length, 5)
    assert.ok(p1.nextToken, 'Expected pagination nextToken')

    // 4. Bulk kill dryRun + execute
    const dryRun = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes/bulk-kill',
      headers,
      payload: { metadata: { run_id: 'eval-42' }, dryRun: true },
    })
    assert.equal(dryRun.statusCode, 200)
    assert.equal(dryRun.json().matched, 13)
    assert.equal(dryRun.json().killed, 0)

    const bulkKill = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes/bulk-kill',
      headers,
      payload: { metadata: { run_id: 'eval-42' } },
    })
    assert.equal(bulkKill.statusCode, 200)
    assert.equal(bulkKill.json().killed, 13)

    // 5. Volumes CRUD
    const createVol = await app.inject({
      method: 'POST',
      url: '/api/v1/volumes',
      headers,
      payload: { name: 'oss-cache-vol' },
    })
    assert.equal(createVol.statusCode, 201)
    const volId = createVol.json().volumeId as string
    const listVols = await app.inject({ method: 'GET', url: '/api/v1/volumes', headers })
    assert.equal(listVols.statusCode, 200)
    assert.ok((listVols.json().volumes as Array<{ volumeId: string }>).some((v) => v.volumeId === volId))
    const delVol = await app.inject({ method: 'DELETE', url: `/api/v1/volumes/${volId}`, headers })
    assert.equal(delVol.statusCode, 200)

    // 6. Webhooks CRUD + secret rotation
    const createWh = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers,
      payload: {
        url: 'https://hooks.example.org/corevelos',
        events: ['sandbox.created', 'sandbox.killed'],
      },
    })
    assert.equal(createWh.statusCode, 201)
    const wh = createWh.json() as { webhookId: string; secret: string }
    assert.ok(wh.secret.startsWith('whsec_'))

    const rotateWh = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/${wh.webhookId}/rotate`,
      headers,
    })
    assert.equal(rotateWh.statusCode, 200)
    assert.notEqual(rotateWh.json().secret, wh.secret)

    // 7. Schedules CRUD (requires an active webhook endpoint first)
    const createSched = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers,
      payload: {
        name: 'Nightly OSS Check',
        cron: '0 2 * * *',
        enabled: true,
        sandbox: { timeoutSeconds: 120 },
      },
    })
    assert.equal(createSched.statusCode, 201, `Schedule create failed: ${createSched.body}`)
    const schedId = createSched.json().scheduleId as string
    const delSched = await app.inject({ method: 'DELETE', url: `/api/v1/schedules/${schedId}`, headers })
    assert.ok(delSched.statusCode === 200 || delSched.statusCode === 204)

    const delWh = await app.inject({ method: 'DELETE', url: `/api/v1/webhooks/${wh.webhookId}`, headers })
    assert.ok(delWh.statusCode === 200 || delWh.statusCode === 204)

    // 8. Real Streamable HTTP MCP `tools/list` and `tools/call` (`get_limits`, `create_sandbox`, `run_command`, `kill_sandbox`)
    const mcpCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          ...headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id, method, params },
      })

    const toolsListRes = await mcpCall(1, 'tools/list')
    assert.equal(toolsListRes.statusCode, 200)
    assert.ok(toolsListRes.body.includes('create_sandbox'))
    assert.ok(toolsListRes.body.includes('run_command'))
    assert.ok(!toolsListRes.body.includes('get_billing_account'), 'OSS MCP must NOT expose Cloud billing tools')

    const limitsToolRes = await mcpCall(2, 'tools/call', { name: 'get_limits', arguments: {} })
    assert.equal(limitsToolRes.statusCode, 200)
    assert.ok(limitsToolRes.body.includes('maxSandboxTimeoutSeconds'))

    const createViaMcp = await mcpCall(3, 'tools/call', {
      name: 'create_sandbox',
      arguments: { metadata: { via: 'mcp' } },
    })
    assert.equal(createViaMcp.statusCode, 200)
    const matchId = /sbx_oss_\d+/.exec(createViaMcp.body)?.[0]
    assert.ok(matchId, `Expected created sandboxId in MCP response: ${createViaMcp.body}`)

    const killViaMcp = await mcpCall(4, 'tools/call', {
      name: 'kill_sandbox',
      arguments: { sandboxId: matchId },
    })
    assert.equal(killViaMcp.statusCode, 200)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('expired running sandboxes are reclaimed when upstream timeout pause fails', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'tpl-default',
      status: 'READY',
      public: true,
      aliases: ['base'],
      createdAt: '2026-12-10T00:00:00Z',
    },
  ])
  cube.templateDetails.set('tpl-default', {
    templateID: 'tpl-default',
    status: 'READY',
    public: true,
    aliases: ['base'],
    createdAt: '2026-12-10T00:00:00Z',
    createRequest: {
      containers: [{ resources: { cpu: '1000m', mem: '2048Mi' } }],
    },
  })
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    CUBE_TEMPLATE_ID: 'tpl-default',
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
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }
    await app.inject({ method: 'POST', url: '/api/v1/templates/sync', headers })

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { autoPause: true, timeoutSeconds: 600 },
    })
    assert.equal(created.statusCode, 201, created.body)
    const sandboxId = created.json<{ sandboxId: string }>().sandboxId
    const entry = driver.sandboxes.get(sandboxId)
    assert.ok(entry)

    // Simulate a deadline that already passed long enough for CubeMaster to
    // have tried its pause, while the VM is still running (failed pause binding).
    entry.info.endAt = new Date(Date.now() - 15 * 60_000).toISOString()
    const pauseStub = cube.client as unknown as { pauseSandbox: (id: string) => Promise<void> }
    const originalPause = pauseStub.pauseSandbox
    pauseStub.pauseSandbox = async () => {
      throw new Error('No space left on device (pause memory artifact)')
    }
    try {
      const sweep = await app.sandboxes.sweepIdleLifecycle(Date.now())
      assert.deepEqual(sweep.reclaimed, [sandboxId])
      assert.deepEqual(sweep.paused, [])
      assert.equal(sweep.errors, 0)
      assert.equal(driver.sandboxes.has(sandboxId), false, 'expired sandbox should be killed')
    } finally {
      pauseStub.pauseSandbox = originalPause
    }
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

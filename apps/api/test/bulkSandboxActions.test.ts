import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('Selection-based bulk actions pause, resume, and delete explicit IDs with per-ID failures', async () => {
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

    const create = async (name: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/sandboxes',
        headers,
        payload: { metadata: { name } },
      })
      assert.equal(res.statusCode, 201, res.body)
      return res.json().sandboxId as string
    }
    const listStates = async (): Promise<Map<string, string>> => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/sandboxes?limit=200', headers })
      assert.equal(res.statusCode, 200, res.body)
      const rows = res.json().sandboxes as Array<{ sandboxId: string; state: string }>
      return new Map(rows.map((row) => [row.sandboxId, row.state]))
    }
    const bulk = (payload: unknown) =>
      app.inject({ method: 'POST', url: '/api/v1/sandboxes/bulk', headers, payload: payload as object })

    const a = await create('selected-a')
    const b = await create('selected-b')
    const c = await create('kept-c')

    // Structural validation: empty, duplicate, over-limit, and unknown actions all fail closed.
    assert.equal((await bulk({ action: 'pause', sandboxIds: [] })).statusCode, 400)
    assert.equal((await bulk({ action: 'pause', sandboxIds: [a, a] })).statusCode, 400)
    assert.equal(
      (await bulk({ action: 'pause', sandboxIds: Array.from({ length: 201 }, (_, i) => `sbx_${i}`) })).statusCode,
      400,
    )
    assert.equal((await bulk({ action: 'restart', sandboxIds: [a] })).statusCode, 400)

    // Pause an explicit selection plus a missing ID: the selection succeeds, the miss is reported per row.
    const paused = await bulk({ action: 'pause', sandboxIds: [a, b, 'sbx_missing'] })
    assert.equal(paused.statusCode, 200, paused.body)
    const pausedBody = paused.json()
    assert.equal(pausedBody.action, 'pause')
    assert.equal(pausedBody.requested, 3)
    assert.equal(pausedBody.matched, 2)
    assert.equal(pausedBody.succeeded, 2)
    assert.deepEqual([...pausedBody.succeededIds].sort(), [a, b].sort())
    assert.equal(pausedBody.failed.length, 1)
    assert.equal(pausedBody.failed[0].sandboxId, 'sbx_missing')
    assert.equal(pausedBody.failed[0].code, 'sandbox_not_found')
    let states = await listStates()
    assert.equal(states.get(a), 'paused')
    assert.equal(states.get(b), 'paused')
    assert.equal(states.get(c), 'running')

    // Resume only the selected paused VM; the unselected one stays paused.
    const resumed = await bulk({ action: 'resume', sandboxIds: [a] })
    assert.equal(resumed.statusCode, 200, resumed.body)
    assert.equal(resumed.json().succeeded, 1)
    assert.deepEqual(resumed.json().succeededIds, [a])
    assert.deepEqual(resumed.json().failed, [])
    states = await listStates()
    assert.equal(states.get(a), 'running')
    assert.equal(states.get(b), 'paused')

    // Project scoping: a VM outside the declared project is reported not found and left untouched.
    const wrongProject = await bulk({ action: 'delete', sandboxIds: [c], projectId: 'proj_other' })
    assert.equal(wrongProject.statusCode, 200, wrongProject.body)
    assert.equal(wrongProject.json().succeeded, 0)
    assert.equal(wrongProject.json().failed[0].code, 'sandbox_not_found')
    states = await listStates()
    assert.ok(states.has(c), 'out-of-project VM must survive')

    // Delete a mixed selection (running + paused + missing): only the accessible targets vanish.
    const deleted = await bulk({ action: 'delete', sandboxIds: [a, b, 'sbx_missing'] })
    assert.equal(deleted.statusCode, 200, deleted.body)
    const deletedBody = deleted.json()
    assert.equal(deletedBody.requested, 3)
    assert.equal(deletedBody.matched, 2)
    assert.equal(deletedBody.succeeded, 2)
    assert.deepEqual([...deletedBody.succeededIds].sort(), [a, b].sort())
    assert.equal(deletedBody.failed.length, 1)
    states = await listStates()
    assert.ok(!states.has(a), 'deleted VM must disappear from the list')
    assert.ok(!states.has(b), 'deleted VM must disappear from the list')
    assert.ok(states.has(c), 'unselected VM must remain')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

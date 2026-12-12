import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AppError, quotaExceeded } from '@corevelos/control-plane/errors.js'
import {
  noopResourcePolicyHooks,
  type ResourcePolicyHooks,
} from '@corevelos/control-plane/ports/policy.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('control-plane policy hooks enforce active limits on resume/auto-wake, reject reserved metadata spoofing, gate snapshots, and reclaim idle VMs when paused cap is full', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
  }

  let maxActive = 1
  let maxPaused = 2
  let allowSnapshots = false

  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    enabled: true,
    enforcesEntitlements: true,
    assertCanCreateSandbox: async (_subject, opts) => {
      if (!opts?.isBuilder && !opts?.isReplacement && opts?.activeSandboxes !== undefined && opts.activeSandboxes >= maxActive) {
        throw quotaExceeded(`Active sandbox ceiling reached (${maxActive}).`, {
          entitlement: 'maxActiveMachines',
          activeSandboxes: opts.activeSandboxes,
          limit: maxActive,
        })
      }
    },
    assertCanPauseSandbox: async (_subject, paused) => {
      if (paused >= maxPaused) {
        throw quotaExceeded(`Paused sandbox ceiling reached (${maxPaused}).`, {
          entitlement: 'maxPausedMachines',
          pausedSandboxes: paused,
          limit: maxPaused,
        })
      }
    },
    assertCanCreateSnapshot: async () => {
      if (!allowSnapshots) {
        throw new AppError(402, 'payment_required', 'Persistent snapshots require an upgraded policy tier.')
      }
    },
  }

  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    serviceOverrides: { billing: policy },
    logger: false,
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.ok(boot.bootstrapApiKey)
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // 1. Reserved internal metadata spoofing must be blocked on create (while templateBuild stays allowed)
    for (const key of ['corevelosHostedRelease', 'corevelosHostedReplacement', 'velos.conversation', 'corevelos.builder']) {
      const spoofed = await app.inject({
        method: 'POST',
        url: '/api/v1/sandboxes',
        headers,
        payload: { metadata: { [key]: 'forged' } },
      })
      assert.equal(spoofed.statusCode, 400, `Expected 400 for reserved metadata key ${key}, got ${spoofed.statusCode}`)
    }

    // Legitimate disposable build marker remains allowed
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { autoPause: true, autoResume: true, metadata: { 'corevelos.templateBuild': 'true' } },
    })
    assert.equal(first.statusCode, 201)
    const sb1 = (first.json() as { sandboxId: string }).sandboxId

    // 2. Snapshot creation is gated by assertCanCreateSnapshot
    const snapDenied = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sb1}/snapshots`,
      headers,
      payload: { name: 'denied-snap' },
    })
    assert.equal(snapDenied.statusCode, 402)

    // 3. Pause sb1, create sb2 (now at 1/1 active), then try to bypass via resume, auto-wake exec, or guest metrics
    const paused = await app.inject({ method: 'POST', url: `/api/v1/sandboxes/${sb1}/pause`, headers })
    assert.equal(paused.statusCode, 200)

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { autoPause: true, idleTimeoutSeconds: 1 },
    })
    assert.equal(second.statusCode, 201)
    const sb2 = (second.json() as { sandboxId: string }).sandboxId

    // Explicit resume must fail with 429 (maxActiveMachines = 1 already consumed by sb2)
    const resumeBlocked = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sb1}/resume`,
      headers,
      payload: {},
    })
    assert.equal(resumeBlocked.statusCode, 429)

    // Transparent auto-wake via exec must ALSO fail with 429
    const wakeBlocked = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sb1}/commands`,
      headers,
      payload: { command: 'echo bypass' },
    })
    assert.equal(wakeBlocked.statusCode, 429)

    // Guest metrics poll on paused VM with autoResume=true must ALSO respect maxActiveMachines
    const metricsBlocked = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sb1}/metrics?source=guest`,
      headers,
    })
    assert.equal(metricsBlocked.statusCode, 429)

    // 4. Fork also rejects reserved metadata keys
    maxActive = 4
    allowSnapshots = true
    const forkSpoof = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sb2}/fork`,
      headers,
      payload: { metadata: { corevelosHostedRelease: 'forged-rel' } },
    })
    assert.equal(forkSpoof.statusCode, 400)

    // 5. Idle auto-pause fallback: when paused ceiling is already full (1 paused = sb1, maxPaused = 1),
    //    sweepIdleLifecycle reclaims expired idle sb2 instead of leaving it running forever.
    maxPaused = 1
    const sweep = await app.sandboxes.sweepIdleLifecycle(Date.now() + 10_000)
    assert.ok(sweep.reclaimed.includes(sb2), `Expected expired idle sandbox ${sb2} to be reclaimed, got ${JSON.stringify(sweep)}`)
    assert.equal(sweep.errors, 0)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('CubeSandboxService isolates internal Velos Agent active slots from regular sandboxes and forwards isVelos to policy hooks', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
  }
  const calls: Array<{ isVelos?: boolean; activeSandboxes?: number; activeVelosSandboxes?: number }> = []
  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    enabled: true,
    enforcesEntitlements: true,
    assertCanCreateSandbox: async (_subject, opts) => {
      calls.push({
        isVelos: opts?.isVelos,
        activeSandboxes: opts?.activeSandboxes,
        activeVelosSandboxes: opts?.activeVelosSandboxes,
      })
      if (opts?.isVelos) {
        if ((opts.activeVelosSandboxes ?? 0) >= 1) {
          throw quotaExceeded('Velos Agent active machine ceiling reached (1).', {
            entitlement: 'velosMaxActiveMachines',
            activeVelosSandboxes: opts.activeVelosSandboxes,
            limit: 1,
          })
        }
        return
      }
      if (!opts?.isBuilder && !opts?.isReplacement && (opts?.activeSandboxes ?? 0) >= 1) {
        throw quotaExceeded('Regular active sandbox ceiling reached (1).', {
          entitlement: 'maxActiveMachines',
          activeSandboxes: opts?.activeSandboxes,
          limit: 1,
        })
      }
    },
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    serviceOverrides: { billing: policy },
    logger: false,
  })
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const user = { sub: 'user_velos_slot', claims: { sub: 'user_velos_slot' } }

    // 1. Start 1 regular sandbox -> consumes regular slot (0 -> 1).
    const regular = await app.sandboxes.createSandbox(user, { timeoutSeconds: 300, exposure: 'restricted' }, false)
    assert.ok(regular.sandboxId)

    // 2. Start 1 internal Velos sandbox -> gets dedicated isVelos slot even while regular slot is full!
    const velos1 = await app.sandboxes.createSandbox(
      user,
      { timeoutSeconds: 300, exposure: 'restricted', metadata: { 'velos.conversation': 'vconv_1' } },
      true,
    )
    assert.ok(velos1.sandboxId)
    assert.equal(calls.at(-1)?.isVelos, true)
    assert.equal(calls.at(-1)?.activeVelosSandboxes, 0)

    // 3. A second internal Velos sandbox is blocked by velosMaxActiveMachines (1/1).
    await assert.rejects(
      () =>
        app.sandboxes.createSandbox(
          user,
          { timeoutSeconds: 300, exposure: 'restricted', metadata: { 'velos.conversation': 'vconv_2' } },
          true,
        ),
      (err: { statusCode?: number; details?: { entitlement?: string } }) =>
        err.statusCode === 429 && err.details?.entitlement === 'velosMaxActiveMachines',
    )

    // 4. Killing the regular sandbox frees the regular slot without affecting the Velos slot.
    await app.sandboxes.killSandbox(user, regular.sandboxId)
    const regular2 = await app.sandboxes.createSandbox(user, { timeoutSeconds: 300, exposure: 'restricted' }, false)
    assert.ok(regular2.sandboxId)
    assert.equal(calls.at(-1)?.isVelos, false)
    assert.equal(calls.at(-1)?.activeSandboxes, 0)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

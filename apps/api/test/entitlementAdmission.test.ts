import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AppError, quotaExceeded } from '@corevelos/control-plane/errors.js'
import { hostedReleaseActor } from '@corevelos/control-plane/hosting/releases.js'
import { asManagedDatabaseActor } from '@corevelos/control-plane/services/internalActors.js'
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

    // 3. Pause sb1, create sb2 (now at 1/1 active), then try to bypass via resume, auto-wake exec,
    //    or a metrics poll. Metrics is now metering-backed and pause-safe: it must not wake sb1
    //    or consume an active slot.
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

    // Metrics poll on a paused VM is served from runtime metering and must NEVER wake it.
    cube.metering.set(sb1, {
      sandbox_id: sb1,
      state: 'paused',
      allocated_cpu_milli: 1_000,
      allocated_memory_mb: 1_024,
      compute: { sandbox_id: sb1, state: 'paused' },
    })
    const metricsPaused = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sb1}/metrics`,
      headers,
    })
    assert.equal(metricsPaused.statusCode, 200, metricsPaused.body)
    const pausedMetrics = metricsPaused.json() as { source: string; unavailable: string[] }
    assert.equal(pausedMetrics.source, 'host')
    assert.ok(pausedMetrics.unavailable.includes('cpu.usedPct'))
    assert.ok(pausedMetrics.unavailable.includes('memory'))
    assert.equal((await driver.getInfo(sb1)).state, 'paused')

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

test('hardMaxLifetimeSeconds policy blocks unlimited (-1) and over-cap lifetimes across create, timeout, refresh, resume, fork, schedules, and /limits while exempting internal managed databases', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    MAX_SANDBOX_TIMEOUT_SECONDS: '86400',
    DEFAULT_SANDBOX_TIMEOUT_SECONDS: '600',
  }

  let hardMax: number | null = 3_600
  const createEntitlementCalls: Array<{ isManagedDatabase?: boolean; requestedTimeoutSeconds?: number }> = []
  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    enabled: true,
    enforcesEntitlements: true,
    assertCanCreateSandbox: async (_subject, opts) => {
      createEntitlementCalls.push({
        ...(opts?.isManagedDatabase !== undefined ? { isManagedDatabase: opts.isManagedDatabase } : {}),
        ...(opts?.requestedTimeoutSeconds !== undefined ? { requestedTimeoutSeconds: opts.requestedTimeoutSeconds } : {}),
      })
    },
    hardMaxLifetimeSecondsFor: async () => hardMax,
    defaultIdleTimeoutSecondsFor: async () => (hardMax ? 300 : undefined),
    defaultPausedTtlSecondsFor: async () => (hardMax ? 14_400 : undefined),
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

    // 1. GET /api/v1/limits reflects the caller's bounded lifetime policy (clamped from 86400 -> 3600).
    const limBounded = await app.inject({ method: 'GET', url: '/api/v1/limits', remoteAddress: '127.0.0.1' })
    assert.equal(limBounded.statusCode, 200, limBounded.body)
    assert.equal(limBounded.json().allowUnlimitedSandboxTimeout, false)
    assert.equal(limBounded.json().hardMaxSandboxLifetimeSeconds, 3_600)
    assert.equal(limBounded.json().maxSandboxTimeoutSeconds, 3_600)

    // 2. POST /api/v1/sandboxes refuses timeoutSeconds: -1 and > 3600 with 402 payment_required, booting zero VMs.
    const rejectUnlimited = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: -1 },
    })
    assert.equal(rejectUnlimited.statusCode, 402, rejectUnlimited.body)
    assert.equal(rejectUnlimited.json().error.code, 'payment_required')
    assert.equal(rejectUnlimited.json().error.details.entitlement, 'hardMaxLifetimeSeconds')

    const rejectOverCap = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 7_200 },
    })
    assert.equal(rejectOverCap.statusCode, 402, rejectOverCap.body)
    assert.equal(rejectOverCap.json().error.details.entitlement, 'hardMaxLifetimeSeconds')
    assert.equal((await driver.list()).length, 0, 'rejected creates must not boot any sandbox')

    // 3. Finite lifetime <= 3600 succeeds with a concrete endAt and timeoutSeconds.
    const okCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 600 },
    })
    assert.equal(okCreate.statusCode, 201, okCreate.body)
    const created = okCreate.json<{ sandboxId: string; timeoutSeconds: number; endAt?: string }>()
    assert.equal(created.timeoutSeconds, 600)
    assert.ok(created.endAt, 'finite sandbox must expose endAt')

    // 4. POST /timeout refuses -1 and > 3600 with 402; finite extension succeeds within hardMax.
    const rejectSetUnlimited = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/timeout`,
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: -1 },
    })
    assert.equal(rejectSetUnlimited.statusCode, 402, rejectSetUnlimited.body)

    const rejectSetOver = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/timeout`,
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: 7_200 },
    })
    assert.equal(rejectSetOver.statusCode, 402, rejectSetOver.body)

    // 5. POST /refresh clamps to remaining wall-clock budget (never exceeds hardMax).
    const refreshRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/refresh`,
      remoteAddress: '127.0.0.1',
      payload: { extendBySeconds: 10_000 },
    })
    assert.equal(refreshRes.statusCode, 200, refreshRes.body)
    assert.equal(refreshRes.json().clamped, true)
    assert.ok(refreshRes.json().appliedSeconds <= 3_600 && refreshRes.json().appliedSeconds > 0)

    // 6. POST /fork refuses -1 with 402 before taking any snapshot.
    const rejectFork = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/fork`,
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: -1 },
    })
    assert.equal(rejectFork.statusCode, 402, rejectFork.body)

    // 7. Pause & POST /resume refuses -1 with 402; omitted body resumes with finite bounded timeout.
    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/pause`,
      remoteAddress: '127.0.0.1',
    })
    assert.equal(pauseRes.statusCode, 200, pauseRes.body)

    const rejectResume = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/resume`,
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: -1 },
    })
    assert.equal(rejectResume.statusCode, 402, rejectResume.body)

    const okResume = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${created.sandboxId}/resume`,
      remoteAddress: '127.0.0.1',
      payload: {},
    })
    assert.equal(okResume.statusCode, 200, okResume.body)
    assert.ok(okResume.json().timeoutSeconds > 0 && okResume.json().timeoutSeconds <= 3_600)

    // 8. Schedules refuse sandbox.timeoutSeconds: -1 and > 3600 on POST and PATCH.
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      remoteAddress: '127.0.0.1',
      payload: { url: 'https://example.test/hook', events: ['schedule.fired'] },
    })
    assert.equal(whRes.statusCode, 201, whRes.body)

    const rejectSched = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      remoteAddress: '127.0.0.1',
      payload: { cron: '0 9 * * *', sandbox: { timeoutSeconds: -1 } },
    })
    assert.equal(rejectSched.statusCode, 402, rejectSched.body)

    const okSched = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      remoteAddress: '127.0.0.1',
      payload: { cron: '0 9 * * *', sandbox: { timeoutSeconds: 600 } },
    })
    assert.equal(okSched.statusCode, 201, okSched.body)

    const rejectPatchSched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/schedules/${okSched.json().scheduleId}`,
      remoteAddress: '127.0.0.1',
      payload: { sandbox: { timeoutSeconds: -1 } },
    })
    assert.equal(rejectPatchSched.statusCode, 402, rejectPatchSched.body)

    // 9. Internal Managed PostgreSQL sandbox (isManagedDatabase) is governed by DatabasePolicy
    //    and MUST NOT be rejected or stamped with sandbox hard_max_lifetime_seconds.
    const internalUser = { sub: 'local-admin', claims: { sub: 'local-admin' } }
    const dbVm = await app.sandboxes.createSandbox(
      internalUser,
      {
        timeoutSeconds: 86_400,
        autoPause: false,
        exposure: 'restricted',
        metadata: {
          corevelos_managed_service: 'postgres',
          corevelos_managed_database_id: 'pg_test_1',
        },
      },
      true,
    )
    assert.equal(dbVm.timeoutSeconds, 86_400)
    const dbDriverInfo = await driver.getInfo(dbVm.sandboxId)
    assert.equal(dbDriverInfo.metadata['corevelos.hard_max_lifetime_seconds'], undefined)

    // 9b. External callers cannot access or pause internal Managed PostgreSQL VMs (404),
    //     while internal Managed PostgreSQL actors resume them with isManagedDatabase: true and 86_400s.
    await assert.rejects(
      () => app.sandboxes.pause(internalUser, dbVm.sandboxId),
      (err: unknown) => err instanceof AppError && err.statusCode === 404,
    )
    const dbActor = asManagedDatabaseActor(internalUser)
    await app.sandboxes.pause(dbActor, dbVm.sandboxId)
    const callsBeforeDbResume = createEntitlementCalls.length
    const resumedDb = await app.sandboxes.resume(dbActor, dbVm.sandboxId, { timeoutSeconds: 86_400 })
    assert.equal(resumedDb.sandboxId, dbVm.sandboxId)
    assert.equal(createEntitlementCalls[callsBeforeDbResume]?.isManagedDatabase, true)

    // 9c. Hosted runtime create clamps finite startupSeconds smoothly if remainingTrialSecs ticks down 1-2s.
    hardMax = 1_798
    const hostedActor = { ...internalUser, [hostedReleaseActor]: true as const }
    const hostedVm = await app.sandboxes.createSandbox(hostedActor, {
      timeoutSeconds: 1_800,
      autoPause: false,
      exposure: 'restricted',
    })
    assert.equal(hostedVm.timeoutSeconds, 1_798)
    await app.sandboxes.killSandbox(internalUser, hostedVm.sandboxId)

    // 9d. Extending a sandbox whose hard wall-clock deadline has elapsed throws 409 conflict with reason='hard_max_lifetime_exceeded'.
    hardMax = 3_600
    const expiringVm = await app.sandboxes.createSandbox(internalUser, { timeoutSeconds: 600, exposure: 'restricted' })
    const internalRecord = (app.sandboxes as unknown as { sandboxes: Map<string, { createdAt: string }> }).sandboxes.get(expiringVm.sandboxId)!
    internalRecord.createdAt = new Date(Date.now() - 4_000_000).toISOString()
    await assert.rejects(
      () => app.sandboxes.setSandboxTimeout(internalUser, expiringVm.sandboxId, 600),
      (err: unknown) =>
        err instanceof AppError &&
        err.statusCode === 409 &&
        err.code === 'conflict' &&
        (err.details as { reason?: string } | undefined)?.reason === 'hard_max_lifetime_exceeded',
    )
    await app.sandboxes.killSandbox(internalUser, expiringVm.sandboxId)

    // 10. Upgrading policy to unlimited (hardMax = null) unlocks -1 on /limits and creates.
    hardMax = null
    const limUnlimited = await app.inject({ method: 'GET', url: '/api/v1/limits', remoteAddress: '127.0.0.1' })
    assert.equal(limUnlimited.statusCode, 200)
    assert.equal(limUnlimited.json().allowUnlimitedSandboxTimeout, true)
    assert.equal(limUnlimited.json().hardMaxSandboxLifetimeSeconds, null)
    assert.equal(limUnlimited.json().maxSandboxTimeoutSeconds, 86_400)

    const okUnlimited = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { timeoutSeconds: -1 },
    })
    assert.equal(okUnlimited.statusCode, 201, okUnlimited.body)
    assert.equal(okUnlimited.json().timeoutSeconds, -1)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

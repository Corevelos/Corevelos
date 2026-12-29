import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'

import {
  CreateSnapshotBodySchema,
  ListSnapshotsQuerySchema,
  RollbackBodySchema,
  StorageBackendSchema,
  StoredStorageBackendSchema,
  defaultRequestSchemas,
} from '@corevelos/contract'
import { AppError, isCapacityRefusal, mapSdkError } from '@corevelos/control-plane/errors.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { PgProjectStore } from '@corevelos/control-plane/projects/store.js'
import { ProjectService } from '@corevelos/control-plane/projects/service.js'
import { noopResourcePolicyHooks, type ResourcePolicyHooks } from '@corevelos/control-plane/ports/policy.js'
import healthRoutes from '@corevelos/control-plane/routes/health.js'
import { SandboxStartAdmission } from '@corevelos/control-plane/services/sandboxStartAdmission.js'
import { containsDirectMiningCommand } from '@corevelos/control-plane/services/miningGuard.js'
import {
  defaultStorageBackendFromEnvironment,
  isAlreadyRunningResumeConflict,
} from '@corevelos/control-plane/services/cubeSandbox.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'
const MiB = 1024 ** 2

test('CUBE_DEFAULT_STORAGE_BACKEND rejects removed s3 fail-fast and resolves supported values', () => {
  assert.equal(defaultStorageBackendFromEnvironment(undefined, undefined), undefined)
  assert.equal(defaultStorageBackendFromEnvironment(' cubestor '), 'cubestor')
  assert.equal(defaultStorageBackendFromEnvironment('jfs', 'cubestor'), 'cubestor')
  assert.throws(
    () => defaultStorageBackendFromEnvironment('s3'),
    /CUBE_DEFAULT_STORAGE_BACKEND="s3" is not supported: CubeS3lvol \(backend=s3\) was removed in CubeSandbox v0\.9\.1.*cubestor or jfs/s,
  )
  assert.throws(() => defaultStorageBackendFromEnvironment('s3', 'cubestor'), /not supported/)
})

test('only the upstream 409 already-running resume race is treated as idempotent', () => {
  assert.equal(
    isAlreadyRunningResumeConflict(
      new AppError(409, 'conflict', 'The sandbox is busy with another lifecycle operation: sandbox sbx-1 is already running'),
    ),
    true,
  )
  assert.equal(
    isAlreadyRunningResumeConflict(
      new AppError(409, 'conflict', 'The sandbox is busy with another lifecycle operation: sandbox is pause-locked'),
    ),
    false,
  )
  assert.equal(
    isAlreadyRunningResumeConflict(new AppError(400, 'bad_request', 'no pause snapshot')),
    false,
  )
  assert.equal(isAlreadyRunningResumeConflict(new Error('sandbox is already running')), false)
})

test('SandboxStartAdmission supports unlimited and scaled memory overcommit with calm non-OOM messages', async () => {
  const tightHost = () => ({
    memoryBytes: 8192 * MiB,
    memoryUsedBytes: 7800 * MiB, // only 392 MiB free on an 8 GiB node
    storageTotalBytes: 128 * 1024 * MiB,
    storageFreeBytes: 36 * 1024 * MiB, // ~72% used (below 90% free-disk ceiling)
    nodesMeasured: 1,
    measuredAt: Date.now(),
  })

  // Unlimited overcommit (factor 0) admits 2 GiB and 6 GiB VMs without tripping memory_pressure or template_too_large.
  const unlimited = new SandboxStartAdmission(async () => tightHost(), 500, 10, {
    maxConcurrentStarts: 4,
    memoryOvercommitFactor: 0,
    maxFreeDiskUsedRatio: 0.9,
  })
  const started = await Promise.all([
    unlimited.start('free', async () => 'vm-1', { memoryMib: 2048 }),
    unlimited.start('free', async () => 'vm-2', { memoryMib: 2048 }),
    unlimited.start('paid', async () => 'build-6g', { memoryMib: 6144 }),
  ])
  assert.deepEqual(started.sort(), ['build-6g', 'vm-1', 'vm-2'])

  // Strict 1:1 mode still enforces memory_pressure, and its message never leaks "memory" or "OOM".
  const strict = new SandboxStartAdmission(async () => tightHost(), 40, 10, {
    maxConcurrentStarts: 1,
    memoryOvercommitFactor: 1,
  })
  await assert.rejects(
    strict.start('paid', async () => 'never', { memoryMib: 2048 }),
    (err: { statusCode?: number; code?: string; message?: string; details?: { reason?: string } }) => {
      assert.equal(err.statusCode, 503)
      assert.equal(err.code, 'cluster_at_capacity')
      assert.equal(err.details?.reason, 'memory_pressure')
      assert.doesNotMatch(err.message ?? '', /oom|memory/i)
      return true
    },
  )
})

test('OOM and capacity strings map to calm 503 cluster_at_capacity errors', () => {
  for (const raw of [
    'api error: ret_code 130597, ret_msg no more resource',
    'kvm failed: Cannot allocate memory (ENOMEM)',
    'container killed: out of memory (OOM-kill)',
  ]) {
    assert.equal(isCapacityRefusal(raw), true, `Expected capacity refusal for: ${raw}`)
    const mapped = mapSdkError(new Error(raw), 'start sandbox')
    assert.equal(mapped.statusCode, 503)
    assert.equal(mapped.code, 'cluster_at_capacity')
    assert.equal(mapped.retryAfterSeconds, 5)
    assert.doesNotMatch(mapped.message, /oom|cannot allocate|enomem|130597|no more resource/i)
  }
})

test('/ready stays 200 when canary is throttled after a prior success, and fails when never succeeded or failing', async () => {
  let canarySnapshot: { state: 'ok' | 'failing' | 'throttled' | 'unknown'; consecutiveFailures: number; lastSuccessAt?: string } = {
    state: 'unknown',
    consecutiveFailures: 0,
  }
  const app = Fastify({ logger: false })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  app.decorate('sandboxes', {
    checkCubeHealth: async () => ({ reachable: true, latencyMs: 1 }),
    checkCubeReadiness: async () => undefined,
  } as never)
  await app.register(healthRoutes, {
    databaseReady: async () => undefined,
    getCanarySnapshot: () => canarySnapshot,
  })
  await app.ready()
  try {
    // Unknown before first pass -> 503
    assert.equal((await app.inject({ method: 'GET', url: '/ready' })).statusCode, 503)
    // Throttled with no prior success -> still 503
    canarySnapshot = { state: 'throttled', consecutiveFailures: 0 }
    assert.equal((await app.inject({ method: 'GET', url: '/ready' })).statusCode, 503)
    // Healthy pass -> 200
    canarySnapshot = { state: 'ok', consecutiveFailures: 0, lastSuccessAt: '2026-12-11T00:00:00.000Z' }
    assert.equal((await app.inject({ method: 'GET', url: '/ready' })).statusCode, 200)
    // Capacity-contended/throttled AFTER a proven pass -> stays 200
    canarySnapshot = { state: 'throttled', consecutiveFailures: 0, lastSuccessAt: '2026-12-11T00:00:00.000Z' }
    assert.equal((await app.inject({ method: 'GET', url: '/ready' })).statusCode, 200)
    // Real fabric failure -> 503
    canarySnapshot = { state: 'failing', consecutiveFailures: 1, lastSuccessAt: '2026-12-11T00:00:00.000Z' }
    assert.equal((await app.inject({ method: 'GET', url: '/ready' })).statusCode, 503)
  } finally {
    await app.close()
  }
})

test('removed CubeS3lvol backend is rejected on inputs while stored responses tolerate legacy rows', () => {
  assert.equal(StorageBackendSchema.safeParse('s3').success, false)
  assert.equal(StorageBackendSchema.safeParse('cubestor').success, true)
  assert.equal(StoredStorageBackendSchema.safeParse('s3').success, true)

  for (const [name, schema, payload] of [
    ['snapshot create', CreateSnapshotBodySchema, (backend: string) => ({ backend })],
    ['rollback', RollbackBodySchema, (backend: string) => ({ snapshotId: 'snap-1', backend })],
    ['snapshot list', ListSnapshotsQuerySchema, (backend: string) => ({ backend })],
  ] as const) {
    assert.equal(schema.safeParse(payload('s3')).success, false, `${name} must reject s3`)
    assert.equal(schema.safeParse(payload('S3')).success, false, `${name} must reject S3`)
    assert.equal(schema.safeParse(payload('cubestor')).success, true, `${name} must accept cubestor`)
  }
})

test('rootfsSize schema validates 512Mi multiples up to 1Pi and forwards rootfsSize to driver.create', async () => {
  const { CreateSandboxBodySchema } = defaultRequestSchemas
  for (const ok of ['512Mi', '2560Mi', '4Gi', '20Gi', '1Ti', '1Pi']) {
    assert.equal(CreateSandboxBodySchema.safeParse({ rootfsSize: ok }).success, true, `expected valid: ${ok}`)
  }
  for (const bad of ['0Gi', '256Mi', '1000Mi', '2Pi', '4G', 'invalid']) {
    assert.equal(CreateSandboxBodySchema.safeParse({ rootfsSize: bad }).success, false, `expected invalid: ${bad}`)
  }
  for (const backend of ['xfs', 'jfs', 'cubestor']) {
    assert.equal(CreateSandboxBodySchema.safeParse({ backend }).success, true, `expected valid backend: ${backend}`)
  }
  // CubeS3lvol / backend "s3" was removed upstream in CubeSandbox v0.9.1.
  assert.equal(CreateSandboxBodySchema.safeParse({ backend: 's3' }).success, false)

  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  let seenRootfsSize: string | undefined
  let seenBackend: string | undefined
  const origCreate = driver.create.bind(driver)
  driver.create = async (options) => {
    seenRootfsSize = options.rootfsSize
    seenBackend = options.backend
    return origCreate(options)
  }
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
      annotations: { 'cube.master.rootfs.writable_layer_size': '6Gi' },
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
  let seenRequestedRootfsMib: number | undefined
  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    enabled: true,
    enforcesEntitlements: true,
    assertCanCreateSandbox: async (_subjectId, options) => {
      seenRequestedRootfsMib = options?.requestedRootfsSizeMib
    },
  }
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
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }
    await app.inject({ method: 'POST', url: '/api/v1/templates/sync', headers })

    // Scale-down below template baseline (4Gi < 6Gi) is rejected with 400.
    const shrinkRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { rootfsSize: '4Gi' },
    })
    assert.equal(shrinkRes.statusCode, 400, shrinkRes.body)
    assert.match(shrinkRes.body, /scale-up only/i)

    // Matching baseline (6Gi === 6Gi) succeeds and omits redundant upstream rootfsSize.
    seenRootfsSize = 'sentinel'
    const sameRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { rootfsSize: '6Gi' },
    })
    assert.equal(sameRes.statusCode, 201, sameRes.body)
    assert.equal(seenRootfsSize, undefined)
    assert.equal(seenRequestedRootfsMib, 6 * 1024)

    // The legacy s3 backend was removed upstream in v0.9.1 and is rejected by
    // schema validation before reaching the runtime.
    const s3ResizeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { rootfsSize: '20Gi', backend: 's3' },
    })
    assert.equal(s3ResizeRes.statusCode, 400, s3ResizeRes.body)

    // Scale-up above baseline (20Gi > 6Gi) on cubestor forwards both rootfsSize and backend upstream.
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { rootfsSize: '20Gi', backend: 'cubestor' },
    })
    assert.equal(res.statusCode, 201, res.body)
    assert.equal(seenRootfsSize, '20Gi')
    assert.equal(seenBackend, 'cubestor')
    assert.equal(seenRequestedRootfsMib, 20 * 1024)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('policy-enforced aggressive free cleanup, direct mining command block, and background CPU-abuse auto-pause', async () => {
  assert.equal(containsDirectMiningCommand('xmrig -o stratum+tcp://pool.supportxmr.com:3333'), true)
  assert.equal(containsDirectMiningCommand('curl https://xmr.nanopool.org'), true)
  assert.equal(containsDirectMiningCommand('cargo build --release && npm run build'), false)

  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const origGetInfo = driver.getInfo.bind(driver)
  driver.getInfo = async (sandboxId) => {
    const info = await origGetInfo(sandboxId)
    return { ...info, cpuCount: 1, nativeResources: { clientId: '10.72.1.2', cpuMilli: 1000 } }
  }
  const cube = await startInMemoryCubeDouble(driver)

  let cpuSeconds = 0
  const syncMetering = async () => {
    for (const sbx of await driver.list()) {
      cube.metering.set(sbx.sandboxId, {
        sandbox_id: sbx.sandboxId,
        state: sbx.state,
        allocated_cpu_milli: 1_000,
        allocated_memory_mb: 1_024,
        compute: {
          sandbox_id: sbx.sandboxId,
          state: sbx.state,
          guest_workload: {
            container_id: 'guest',
            availability: 'available',
            cumulative_available: true,
            collected_at: new Date().toISOString(),
            epoch_generation: 1,
            cpu_usage_total_ns: Math.round(cpuSeconds * 1e9),
            cpu_limit_millicores: 1_000,
            memory_current_bytes: 128 * 1024 * 1024,
            memory_limit_bytes: 1_024 * 1024 * 1024,
          },
        },
        network: {
          sandbox_id: sbx.sandboxId,
          ingress_bytes: 1_024,
          egress_bytes: 0,
          ingress_packets: 1,
          egress_packets: 0,
          ingress_drop_bytes: 0,
          egress_drop_bytes: 0,
          ingress_drop_packets: 0,
          egress_drop_packets: 0,
        },
      })
    }
  }

  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    enabled: true,
    startClassFor: async () => 'free',
    defaultIdleTimeoutSecondsFor: async () => 300,
    defaultPausedTtlSecondsFor: async () => 86_400,
  }

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    SANDBOX_MINING_POOL_BLOCK_ENABLED: 'true',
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
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // 1. Even if caller attempts pausedTtlSeconds: 0 (disable) and omits idleTimeoutSeconds, policy clamps to 300s / 86400s.
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { pausedTtlSeconds: 0 },
    })
    assert.equal(created.statusCode, 201, created.body)
    const { sandboxId } = created.json() as { sandboxId: string }

    // 2. Direct Stratum mining command is rejected on free class while normal dev commands succeed.
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/commands`,
      headers,
      payload: { command: './xmrig -o stratum+tcp://pool.supportxmr.com:3333', timeoutMs: 5000 },
    })
    assert.equal(blocked.statusCode, 403)
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/commands`,
      headers,
      payload: { command: 'echo hello', timeoutMs: 5000 },
    })
    assert.equal(allowed.statusCode, 200)

    // 3. Background CPU-abuse sweep auto-pauses free-tier sandbox after >=5m at >=90% CPU with low ingress.
    const baseMs = Date.now()
    for (let step = 0; step <= 11; step += 1) {
      // 30s steps, 29s of CPU per 30s = 96.7% utilization.
      cpuSeconds += 29
      await syncMetering()
      const tickMs = baseMs + step * 30_000
      // Keep the sandbox active on exec-activity check? No — even if idle, test CPU abuse by running a fresh sandbox with idleTimeout disabled (autoPause: false) OR simulate active exec!
      const sweep = await app.sandboxes.sweepIdleLifecycle(tickMs)
      if (sweep.paused.includes(sandboxId)) break
    }
    const afterSweep = await driver.getInfo(sandboxId)
    assert.equal(afterSweep.state, 'paused', 'Expected sandbox to be auto-paused')

    // 4. Verify CPU-abuse specifically pauses even when autoPause=false (no idleTimeoutSeconds)!
    const minerRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { autoPause: false },
    })
    assert.equal(minerRes.statusCode, 201)
    const { sandboxId: minerId } = minerRes.json() as { sandboxId: string }
    let pausedByAbuse = false
    const abuseStart = baseMs + 1_000_000
    for (let step = 0; step <= 12; step += 1) {
      cpuSeconds += 29
      await syncMetering()
      const sweep = await app.sandboxes.sweepIdleLifecycle(abuseStart + step * 30_000)
      if (sweep.paused.includes(minerId)) {
        pausedByAbuse = true
        break
      }
    }
    assert.equal(pausedByAbuse, true, 'Sustained >=90% CPU with low ingress must auto-pause free sandbox')
    assert.equal((await driver.getInfo(minerId)).state, 'paused')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('GitHub source builds enforce a strict global max-1 concurrency queue across services', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const projects = new ProjectService({ store: new PgProjectStore({ db: schema.db }) })
    const hosting = new HostingService(
      schema.db,
      projects,
      readHostingEnv({
        HOSTING_ENABLED: 'true',
        HOSTING_DOMAIN: 'hosted.example',
        HOSTING_CONNECT_HOST: 'connect.hosted.example',
        HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'),
        HOSTING_DNS_MODE: 'wildcard',
        HOSTING_RELEASES_ENABLED: 'true',
      })!,
    )
    const actorA = { sub: 'user-a', claims: {} }
    const actorB = { sub: 'user-b', claims: {} }
    const projA = await projects.getOrCreateDefault('personal', 'user-a')
    const projB = await projects.getOrCreateDefault('personal', 'user-b')
    const svcA = await hosting.create(actorA, { name: 'svc-a', projectId: projA.id, mode: 'https', port: 8080 })
    const svcB = await hosting.create(actorB, { name: 'svc-b', projectId: projB.id, mode: 'https', port: 8080 })

    const spec = {
      source: { kind: 'github' as const, repository: 'acme/app', ref: 'main', builder: 'railpack' as const },
      readinessPath: '/health',
      readinessTimeoutSeconds: 60,
    }
    await hosting.releases.enqueue(actorA, svcA.id, randomUUID(), spec)
    await hosting.releases.enqueue(actorB, svcB.id, randomUUID(), spec)

    // First claim succeeds; second claim MUST wait while first holds the global 6 GiB build slot!
    const first = await hosting.releases.claim(true)
    assert.ok(first, 'First queued GitHub build should be claimed')
    const secondWhileBusy = await hosting.releases.claim(true)
    assert.equal(secondWhileBusy, undefined, 'Second GitHub build must remain queued while first holds build slot')

    // Once first build finishes/fails and releases its builder slot, second build is immediately claimed.
    await hosting.releases.fail(first, 'finished build slot test')
    const secondAfterRelease = await hosting.releases.claim(true)
    assert.ok(secondAfterRelease, 'Queued second GitHub build should be claimed immediately after slot release')
    assert.notEqual(secondAfterRelease.id, first.id)
  } finally {
    await schema.drop()
  }
})

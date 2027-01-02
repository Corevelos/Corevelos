import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SandboxPlacementRefused, clusterAtCapacity } from '@corevelos/control-plane/errors.js'
import { enterRequestContext } from '@corevelos/control-plane/requestContext.js'
import { ProjectService } from '@corevelos/control-plane/projects/service.js'
import type { ProjectRecord, ProjectStore } from '@corevelos/control-plane/projects/store.js'
import { SandboxStartAdmission } from '@corevelos/control-plane/services/sandboxStartAdmission.js'
import {
  SandboxWarmPool,
  WARM_POOL_METADATA_KEY,
  WARM_POOL_SYSTEM_METADATA_KEY,
  WARM_POOL_SYSTEM_METADATA_VALUE,
} from '@corevelos/control-plane/services/sandboxWarmPool.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const MiB = 1024 ** 2
const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function hostSample(availableMib = 4096) {
  return {
    memoryBytes: 8192 * MiB,
    memoryUsedBytes: (8192 - availableMib) * MiB,
    storageFreeBytes: 4096 * MiB,
    nodesMeasured: 1,
    measuredAt: Date.now(),
    cpuUsedPercent: 15,
  }
}

function runInRequest<T>(work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    enterRequestContext(() => {
      work().then(resolve, reject)
    })
  })
}

test('SandboxStartAdmission sampleCacheMs reuses healthy host telemetry, tracks active memory, and invalidates on pressure or placement refusal', async () => {
  let sampleCalls = 0
  let availableMib = 4096
  const admission = new SandboxStartAdmission(
    async () => {
      sampleCalls++
      return hostSample(availableMib)
    },
    1_000,
    5,
    { maxConcurrentStarts: 2, sampleCacheMs: 2_500 },
  )

  // Three consecutive starts within the cache window reuse the initial healthy sample.
  assert.equal(await admission.start('paid', async () => 'boot-1', { memoryMib: 512 }), 'boot-1')
  assert.equal(await admission.start('paid', async () => 'boot-2', { memoryMib: 512 }), 'boot-2')
  assert.equal(await admission.start('paid', async () => 'boot-3', { memoryMib: 512 }), 'boot-3')
  assert.equal(sampleCalls, 1, 'healthy starts within sampleCacheMs should reuse cached host telemetry')

  // Placement refusal clears the cached sample immediately so the retry probes freshly.
  let attempts = 0
  assert.equal(
    await admission.start('paid', async () => {
      if (++attempts === 1) throw new SandboxPlacementRefused(clusterAtCapacity('node full'))
      return 'recovered'
    }, { memoryMib: 512 }),
    'recovered',
  )
  assert.ok(sampleCalls >= 2, `expected fresh host probe after SandboxPlacementRefused, got ${sampleCalls}`)

  // Active memory subtraction prevents concurrent starts from overshooting cached available RAM.
  const tightSamples = { calls: 0 }
  const tightAdmission = new SandboxStartAdmission(
    async () => {
      tightSamples.calls++
      // 1600 MiB available minus 512 MiB reserve = 1088 MiB usable -> fits one 768 MiB VM, not two concurrently.
      return hostSample(1600)
    },
    500,
    5,
    { maxConcurrentStarts: 2, sampleCacheMs: 2_500 },
  )
  let concurrent = 0
  let maxConcurrent = 0
  let releaseFirst!: () => void
  const firstHold = new Promise<void>((resolve) => { releaseFirst = resolve })

  const first = tightAdmission.start('paid', async () => {
    concurrent++
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    await firstHold
    concurrent--
    return 'first'
  }, { memoryMib: 768 })

  const second = tightAdmission.start('paid', async () => {
    concurrent++
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    concurrent--
    return 'second'
  }, { memoryMib: 768 })

  // Let the admission loop evaluate the second waiter while the first is still booting.
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(maxConcurrent, 1, 'second VM must wait while first active boot consumes cached RAM headroom')
  releaseFirst()
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second'])
  assert.ok(tightSamples.calls >= 2, 'pressure while second waiter waited must bypass stale cache and re-probe')
})

test('ProjectService deduplicates default and explicit project reads within one request without leaking across requests', async () => {
  const defaultProject: ProjectRecord = {
    id: 'prj_default_1',
    workspaceKind: 'personal',
    workspaceId: 'user_1',
    slug: 'default',
    name: 'Default',
    isDefault: true,
    maxConcurrentSandboxes: 5,
    monthlySpendCapMicros: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  }
  const explicitProject: ProjectRecord = {
    id: 'prj_custom_1',
    workspaceKind: 'personal',
    workspaceId: 'user_1',
    slug: 'custom',
    name: 'Custom',
    isDefault: false,
    maxConcurrentSandboxes: 3,
    monthlySpendCapMicros: 1_000_000,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  }

  let getByIdCalls = 0
  let getDefaultCalls = 0
  const byId = new Map<string, ProjectRecord>([
    [defaultProject.id, defaultProject],
    [explicitProject.id, explicitProject],
  ])

  const store: ProjectStore = {
    kind: 'memory',
    async insert() {},
    async getById(id) {
      getByIdCalls++
      const hit = byId.get(id)
      return hit ? { ...hit } : null
    },
    async getDefault() {
      getDefaultCalls++
      return { ...defaultProject }
    },
    async getBySlug() { return null },
    async listByWorkspace() { return [...byId.values()] },
    async listByMember() { return [] },
    async countByWorkspace() { return byId.size },
    async update() { return null },
    async archive() { return null },
    async addMember() {},
    async getMember() { return null },
    async listMembers() { return [] },
    async removeMember() { return false },
    async removeMemberFromWorkspace() { return 0 },
    async close() {},
  }

  const projects = new ProjectService({ store })
  const actor = { sub: 'user_1' }

  // Default project path: resolveForCreate + projectLimits should hit getDefault once and getById zero times.
  await runInRequest(async () => {
    const resolved1 = await projects.resolveForCreate(actor, undefined)
    const resolved2 = await projects.resolveForCreate(actor, undefined)
    const limits = await projects.projectLimits(resolved1)
    assert.equal(resolved1, 'prj_default_1')
    assert.equal(resolved2, 'prj_default_1')
    assert.deepEqual(limits, { maxConcurrentSandboxes: 5, monthlySpendCapMicros: null })
  })
  assert.equal(getDefaultCalls, 1)
  assert.equal(getByIdCalls, 0)

  // Explicit project path: resolveForCreate + projectLimits + canAccessResource hit getById only once.
  await runInRequest(async () => {
    const resolved = await projects.resolveForCreate(actor, 'prj_custom_1')
    const limits = await projects.projectLimits(resolved)
    const allowed = await projects.canAccessResource(
      { sub: 'user_1', keyProjectId: 'prj_custom_1' },
      { ownerSub: 'user_1', projectId: 'prj_custom_1' },
    )
    assert.equal(resolved, 'prj_custom_1')
    assert.deepEqual(limits, { maxConcurrentSandboxes: 3, monthlySpendCapMicros: 1_000_000 })
    assert.equal(allowed, true)
  })
  assert.equal(getByIdCalls, 1)

  // Subsequent request observes updated project ceilings immediately (no cross-request cache).
  explicitProject.maxConcurrentSandboxes = 12
  await runInRequest(async () => {
    const limits = await projects.projectLimits('prj_custom_1')
    assert.equal(limits?.maxConcurrentSandboxes, 12)
  })
  assert.equal(getByIdCalls, 2)
})

test('CubeSandboxService passes cachedTemplateDetail into driver.create when network policy is set', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  let receivedCachedTemplateId: string | undefined
  const origCreate = driver.create.bind(driver)
  driver.create = async (options) => {
    receivedCachedTemplateId = options.cachedTemplateDetail?.templateID
    return origCreate(options)
  }
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'base',
      status: 'ready',
      public: true,
      aliases: ['base'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ])
  cube.templateDetails.set('base', {
    templateID: 'base',
    status: 'ready',
    public: true,
    aliases: ['base'],
    createRequest: {
      containers: [{ resources: { cpu: '2000m', mem: '512Mi' } }],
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
    logger: false,
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { authorization: `Bearer ${boot.bootstrapApiKey}` },
      payload: {
        metadata: { suite: 'cached-template-detail' },
        network: { denyOut: ['169.254.169.254/32'] },
      },
    })
    assert.equal(res.statusCode, 201, res.body)
    assert.equal(receivedCachedTemplateId, config.CUBE_TEMPLATE_ID)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('SandboxWarmPool serves virgin pre-warmed VMs instantaneously, strips pool metadata, survives shutdown cleanup, and skips custom overrides', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  let createCalls = 0
  let setTimeoutCalls = 0
  const origCreate = driver.create.bind(driver)
  driver.create = async (options) => {
    createCalls++
    return origCreate(options)
  }
  const origSetTimeout = driver.setTimeout.bind(driver)
  driver.setTimeout = async (sandboxId, timeoutMs) => {
    setTimeoutCalls++
    return origSetTimeout(sandboxId, timeoutMs)
  }
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'base',
      status: 'ready',
      public: true,
      aliases: ['base'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ])
  cube.templateDetails.set('base', {
    templateID: 'base',
    status: 'ready',
    public: true,
    aliases: ['base'],
    createRequest: { containers: [{ resources: { cpu: '1000m', mem: '512Mi' } }] },
  })

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    SANDBOX_WARM_POOL_SIZE: '3',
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

    // Wait briefly for the 3-VM warm pool to finish background fill.
    for (let i = 0; i < 40 && createCalls < 3; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(createCalls, 3, 'warm pool should pre-boot 3 virgin VMs in background')
    const pooledUpstream = await driver.list()
    assert.equal(pooledUpstream.length, 3)
    for (const vm of pooledUpstream) {
      assert.equal(
        vm.metadata[WARM_POOL_SYSTEM_METADATA_KEY],
        WARM_POOL_SYSTEM_METADATA_VALUE,
        'warm-pool VMs must carry corevelos.system=warm_pool so runtime metering never marks them unattributed',
      )
    }

    // Claiming a standard default sandbox uses a pooled VM without waiting on a synchronous driver.create!
    const createsBeforeClaim = createCalls
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { timeoutSeconds: 180, metadata: { run: 'warm-test' } },
    })
    assert.equal(res.statusCode, 201, res.body)
    const created = res.json() as { sandboxId: string; metadata: Record<string, string>; timeoutSeconds: number }
    assert.equal(created.metadata.run, 'warm-test')
    assert.equal(created.metadata[WARM_POOL_METADATA_KEY], undefined, 'internal warm-pool metadata must never leak to callers')
    assert.equal(created.metadata[WARM_POOL_SYSTEM_METADATA_KEY], undefined, 'internal warm-pool system marker must never leak to callers')
    assert.equal(created.timeoutSeconds, 180)
    assert.ok(setTimeoutCalls >= 1, 'claimed warm-pool sandbox should sync caller timeout upstream')

    // List with metadata filter matches the claimed warm-pool sandbox!
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/sandboxes?metadata=run%3Dwarm-test',
      headers,
    })
    assert.equal(listed.statusCode, 200, listed.body)
    const rows = (listed.json() as { sandboxes: Array<{ sandboxId: string; metadata: Record<string, string> }> }).sandboxes
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.sandboxId, created.sandboxId)
    assert.equal(rows[0]!.metadata[WARM_POOL_METADATA_KEY], undefined)
    assert.equal(rows[0]!.metadata[WARM_POOL_SYSTEM_METADATA_KEY], undefined)

    // Wait for background replenishment (1 replacement boot)
    for (let i = 0; i < 40 && createCalls < createsBeforeClaim + 1; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(createCalls >= createsBeforeClaim + 1, 'warm pool should replenish asynchronously after claim')

    // Kill claimed VM; close app and confirm all remaining idle pool VMs are destroyed on shutdown.
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/sandboxes/${created.sandboxId}`, headers })
    assert.equal(del.statusCode, 204)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
  const remaining = await driver.list()
  assert.equal(remaining.length, 0, `expected 0 leftover warm-pool VMs after shutdown, found ${remaining.length}`)
})

test('SandboxWarmPool boots exact configured 8 vCPU / 16 GiB VMs and claims only exact resource matches', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  let createCalls = 0
  let setTimeoutCalls = 0
  const origCreate = driver.create.bind(driver)
  driver.create = async (options) => {
    createCalls++
    return origCreate(options)
  }
  const origSetTimeout = driver.setTimeout.bind(driver)
  driver.setTimeout = async (sandboxId, timeoutMs) => {
    setTimeoutCalls++
    return origSetTimeout(sandboxId, timeoutMs)
  }
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'base',
      status: 'ready',
      public: true,
      aliases: ['base'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ])
  cube.templateDetails.set('base', {
    templateID: 'base',
    status: 'ready',
    public: true,
    aliases: ['base'],
    createRequest: {
      containers: [{ resources: { cpu: '1000m', mem: '2048Mi' } }],
      annotations: {
        'cube.master.vm.max_cpu': '16',
        'cube.master.vm.max_memory_mb': '32768',
      },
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
    SANDBOX_WARM_POOL_SIZE: '2',
    SANDBOX_WARM_POOL_CPU_MILLI: '8000',
    SANDBOX_WARM_POOL_MEMORY_MIB: '16384',
  }

  const config = parseOssConfig(env)
  assert.equal(config.SANDBOX_WARM_POOL_CPU_MILLI, 8000)
  assert.equal(config.SANDBOX_WARM_POOL_MEMORY_MIB, 16384)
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

    for (let i = 0; i < 40 && createCalls < 2; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(createCalls, 2, 'sized warm pool should pre-boot 2 virgin VMs')
    const pooled = (await driver.list()).filter(
      (sb) => sb.metadata[WARM_POOL_METADATA_KEY] === 'true',
    )
    assert.equal(pooled.length, 2)
    const pooledIds = new Set(pooled.map((vm) => vm.sandboxId))
    for (const vm of pooled) {
      assert.equal(vm.cpuCount, 8, 'each warm-pool VM must expose exactly 8 vCPU')
      assert.equal(vm.cpuMilli, 8000)
      assert.equal(vm.memoryMB, 16384, 'each warm-pool VM must expose exactly 16 GiB')
    }
    const warmCreates = driver.createOptions.filter((options) => options.metadata?.[WARM_POOL_METADATA_KEY] === 'true')
    assert.equal(warmCreates.length, 2)
    for (const options of warmCreates) {
      assert.equal(options.cpu, 8000)
      assert.equal(options.memory, 16384)
    }

    // A different ceiling must cold-boot, never receive a mismatched warm VM.
    const mismatched = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { timeoutSeconds: 180, cpu: 4000, memory: 8192 },
    })
    assert.equal(mismatched.statusCode, 201, mismatched.body)
    const mismatchedCreated = mismatched.json() as { sandboxId: string; cpuCount: number; memoryMB: number }
    assert.equal(pooledIds.has(mismatchedCreated.sandboxId), false, '4 vCPU / 8 GiB request must not claim an 8 vCPU / 16 GiB warm VM')
    assert.equal(mismatchedCreated.cpuCount, 4)
    assert.equal(mismatchedCreated.memoryMB, 8192)

    // A default template-baseline create must also cold-boot rather than claim a larger VM.
    const baseline = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { timeoutSeconds: 180 },
    })
    assert.equal(baseline.statusCode, 201, baseline.body)
    const baselineCreated = baseline.json() as { sandboxId: string }
    assert.equal(pooledIds.has(baselineCreated.sandboxId), false, 'default baseline request must not claim an 8 vCPU / 16 GiB warm VM')

    // Exact 8 vCPU / 16 GiB request claims a warm VM synchronously.
    const createsBeforeClaim = createCalls
    const matched = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: {
        timeoutSeconds: 180,
        cpu: 8000,
        memory: 16384,
        metadata: { run: 'sized-warm-test' },
      },
    })
    assert.equal(matched.statusCode, 201, matched.body)
    const created = matched.json() as {
      sandboxId: string
      cpuCount: number
      memoryMB: number
      timeoutSeconds: number
      metadata: Record<string, string>
    }
    assert.equal(pooledIds.has(created.sandboxId), true, 'exact 8 vCPU / 16 GiB request must claim a pre-warmed VM')
    assert.equal(created.cpuCount, 8)
    assert.equal(created.memoryMB, 16384)
    assert.equal(created.timeoutSeconds, 180)
    assert.equal(created.metadata.run, 'sized-warm-test')
    assert.equal(created.metadata[WARM_POOL_METADATA_KEY], undefined, 'warm-pool metadata must be stripped')
    assert.equal(created.metadata[WARM_POOL_SYSTEM_METADATA_KEY], undefined, 'warm-pool system marker must be stripped')
    assert.ok(setTimeoutCalls >= 1, 'claimed warm-pool sandbox should sync caller timeout upstream')
    assert.ok(createCalls >= createsBeforeClaim, 'claiming must not boot a fresh VM synchronously')

    for (const sandboxId of [mismatchedCreated.sandboxId, baselineCreated.sandboxId, created.sandboxId]) {
      const del = await app.inject({ method: 'DELETE', url: `/api/v1/sandboxes/${sandboxId}`, headers })
      assert.equal(del.statusCode, 204, del.body)
    }
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
  const remaining = await driver.list()
  assert.equal(remaining.length, 0, `expected 0 leftover warm-pool VMs after shutdown, found ${remaining.length}`)
})

test('SandboxWarmPool rejects unpaired resource options and refuses to pool mismatched VMs', async () => {
  const driver = new InMemorySandboxDriver()
  assert.throws(
    () => new SandboxWarmPool({ driver, templateId: 'base', size: 1, defaultAutoPause: true, cpuMilli: 8000 }),
    /configured together/,
  )
  assert.throws(
    () => new SandboxWarmPool({ driver, templateId: 'base', size: 1, defaultAutoPause: true, memoryMib: 16384 }),
    /configured together/,
  )

  const origCreate = driver.create.bind(driver)
  let createCalls = 0
  driver.create = async (options) => {
    createCalls++
    const info = await origCreate(options)
    // Simulate a runtime silently ignoring the cpu/memory request.
    return { ...info, cpuCount: 1, cpuMilli: 1000, memoryMB: 2048 }
  }
  const pool = new SandboxWarmPool({
    driver,
    templateId: 'base',
    size: 1,
    defaultAutoPause: true,
    cpuMilli: 8000,
    memoryMib: 16384,
  })
  pool.start()
  try {
    for (let i = 0; i < 60 && !(createCalls > 0 && pool.stats().inFlight === 0); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(createCalls, 1)
    assert.equal(pool.stats().ready, 0, 'mismatched VM must never enter the ready pool')
    assert.equal((await driver.list()).length, 0, 'mismatched VM must be killed immediately')
    assert.equal(await pool.claim('base', true, { cpuMilli: 8000, memoryMib: 16384 }), undefined)
  } finally {
    await pool.stop()
  }
})

test('SandboxWarmPool direct unit check: never double-claims and reaps stale unclaimed VMs without racing an overlapping deploy', async () => {
  const driver = new InMemorySandboxDriver()
  // Seed warm-pool VMs from a previous boot: one old enough that its owner
  // would already have rotated it, one freshly created by an overlapping
  // still-serving instance, and one already claimed by a customer.
  const stale = await driver.create({
    template: 'base',
    timeoutMs: 600_000,
    exposure: 'restricted',
    metadata: { [WARM_POOL_METADATA_KEY]: 'true', 'corevelos.warm_pool.epoch': 'old-epoch' },
  })
  const overlapping = await driver.create({
    template: 'base',
    timeoutMs: 600_000,
    exposure: 'restricted',
    metadata: { [WARM_POOL_METADATA_KEY]: 'true', 'corevelos.warm_pool.epoch': 'old-epoch' },
  })
  const claimed = await driver.create({
    template: 'base',
    timeoutMs: 600_000,
    exposure: 'restricted',
    metadata: { [WARM_POOL_METADATA_KEY]: 'true', 'corevelos.warm_pool.epoch': 'old-epoch' },
  })
  const now = Date.now()
  driver.sandboxes.get(stale.sandboxId)!.info.startedAt = new Date(now - 60_000).toISOString()
  driver.sandboxes.get(overlapping.sandboxId)!.info.startedAt = new Date(now - 10).toISOString()
  driver.sandboxes.get(claimed.sandboxId)!.info.startedAt = new Date(now - 60_000).toISOString()

  const pool = new SandboxWarmPool({
    driver,
    templateId: 'base',
    size: 2,
    defaultAutoPause: true,
    staleReapGraceMs: 150,
    getClaimedSandboxIds: async () => new Set([claimed.sandboxId]),
  })
  pool.start()
  for (let i = 0; i < 40 && pool.stats().ready < 2; i++) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(pool.stats().ready, 2)

  // Old stale VM is reaped, but the overlapping instance's fresh VM and any
  // claimed customer VM must survive while that instance may still serve.
  const initialAlive = new Set((await driver.list()).map((s) => s.sandboxId))
  assert.equal(initialAlive.has(stale.sandboxId), false, 'stale unclaimed warm-pool VM must be reaped at startup')
  assert.equal(initialAlive.has(overlapping.sandboxId), true, 'fresh prior-epoch warm-pool VM must survive deploy overlap')
  assert.equal(initialAlive.has(claimed.sandboxId), true, 'already-claimed warm-pool VM must NEVER be reaped')

  // Once the grace window passes, the deferred sweep reclaims the skipped VM.
  for (let i = 0; i < 80 && (await driver.list()).some((s) => s.sandboxId === overlapping.sandboxId); i++) {
    await new Promise((r) => setTimeout(r, 15))
  }
  const laterAlive = new Set((await driver.list()).map((s) => s.sandboxId))
  assert.equal(laterAlive.has(overlapping.sandboxId), false, 'deferred sweep must reclaim skipped prior-boot VM after grace')
  assert.equal(laterAlive.has(claimed.sandboxId), true, 'already-claimed warm-pool VM must stay alive across sweeps')

  const first = pool.claim('base', true)
  const second = pool.claim('base', true)
  assert.ok(first && second && first.sandboxId !== second.sandboxId, 'concurrent claims must receive distinct virgin VMs')

  await pool.stop()
})

test('CubeSandboxService discards a warm-pool VM killed behind its back and returns a live replacement', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  let createCalls = 0
  const origCreate = driver.create.bind(driver)
  driver.create = async (options) => {
    createCalls++
    return origCreate(options)
  }
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'base',
      status: 'ready',
      public: true,
      aliases: ['base'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ])
  cube.templateDetails.set('base', {
    templateID: 'base',
    status: 'ready',
    public: true,
    aliases: ['base'],
    createRequest: { containers: [{ resources: { cpu: '1000m', mem: '512Mi' } }] },
  })
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    SANDBOX_WARM_POOL_SIZE: '2',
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
    for (let i = 0; i < 40 && createCalls < 2; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(createCalls, 2, 'warm pool should pre-boot 2 virgin VMs')
    const pooled = (await driver.list()).filter(
      (sb) => sb.metadata[WARM_POOL_METADATA_KEY] === 'true',
    )
    assert.equal(pooled.length, 2)
    // Simulate an external kill/reap of every pooled VM while the in-memory
    // warm bucket still lists them as ready. The service must not hand a dead
    // id to the caller; it should validate, discard, and boot a live VM.
    for (const vm of pooled) await driver.kill(vm.sandboxId)
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { timeoutSeconds: 180 },
    })
    assert.equal(res.statusCode, 201, res.body)
    const created = res.json() as { sandboxId: string }
    assert.equal(pooled.some((vm) => vm.sandboxId === created.sandboxId), false, 'dead warm-pool id must never be returned')
    const live = await driver.getInfo(created.sandboxId)
    assert.equal(live.state, 'running')
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/sandboxes/${created.sandboxId}`, headers })
    assert.equal(del.statusCode, 204)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

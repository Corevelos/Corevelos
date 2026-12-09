import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { HostedReleaseRunner } from '@corevelos/control-plane/hosting/releaseRunner.js'
import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import {
  HARD_MAX_LIFETIME_METADATA_KEY,
  noopResourcePolicyHooks,
  type HostedRecoveryDecision,
  type ResourcePolicyHooks,
} from '@corevelos/control-plane/ports/policy.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

class WorkerReadyDriver extends InMemorySandboxDriver {
  readonly timeoutCalls: Array<{ sandboxId: string; timeoutMs: number }> = []
  readonly createCalls: Array<{ sandboxId: string; timeoutMs: number; metadata: Record<string, string> }> = []

  override async create(options: Parameters<InMemorySandboxDriver['create']>[0]) {
    const info = await super.create(options)
    this.createCalls.push({
      sandboxId: info.sandboxId,
      timeoutMs: options.timeoutMs,
      metadata: { ...info.metadata },
    })
    return info
  }

  override async setTimeout(sandboxId: string, timeoutMs: number) {
    this.timeoutCalls.push({ sandboxId, timeoutMs })
    await super.setTimeout(sandboxId, timeoutMs)
  }

  override async runCommand(sandboxId: string, options: Parameters<InMemorySandboxDriver['runCommand']>[1]) {
    if (options.command.includes('application.pid')) {
      this.getInfo(sandboxId)
      return { exitCode: 0, stdout: '4242', stderr: '' }
    }
    return super.runCommand(sandboxId, options)
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T
  while (true) {
    last = await fn()
    if (predicate(last)) return last
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition. Last value: ${JSON.stringify(last)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('hosted releases with hardMaxLifetimeSeconds stamp expires_at, stop cleanly on deadline, and never auto-recover', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new WorkerReadyDriver()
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

  let hardMaxSeconds: number | null = 10_800
  let recoveryDecision: HostedRecoveryDecision = { allowed: true }

  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    hardMaxLifetimeSecondsFor: async () => hardMaxSeconds,
    canRecoverHostedRelease: async (_subjectId, _sandboxId, options) => {
      if (!recoveryDecision.allowed) return recoveryDecision
      if (hardMaxSeconds !== null && hardMaxSeconds > 0) {
        return options?.hasDeadline
          ? { allowed: false, status: 'failed', reason: 'The runtime disappeared from the compute fleet.' }
          : { allowed: false, status: 'retired', reason: 'The free app reached its runtime deadline.' }
      }
      return { allowed: true }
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
    logger: false,
  })
  // Wire our test policy directly into the sandbox service for metadata stamping as well.
  Object.assign(app.sandboxes as unknown as { billing: ResourcePolicyHooks }, { billing: policy })

  const hostingSettings = readHostingEnv({
    HOSTING_ENABLED: 'true',
    HOSTING_DOMAIN: 'hosted.example',
    HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'),
    HOSTING_DNS_MODE: 'wildcard',
    HOSTING_RELEASES_ENABLED: 'true',
  })!
  const hosting = new HostingService(schema.db, app.projects, hostingSettings, { policy })
  const runner = new HostedReleaseRunner(hosting, app.sandboxes, app.keys, app.log, hostingSettings, undefined, policy, 86_400)

  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const defaultProject = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const projectId = defaultProject.id

    // 1. Deploy a worker app under a 3-hour (10,800s) hard lifetime policy.
    const service = await hosting.create(actor, { name: 'free-worker', projectId, mode: 'worker' })
    const rel1 = await hosting.releases.enqueue(actor, service.id, randomUUID(), {
      source: { kind: 'template', templateId: 'base' },
      command: ['python3', '-m', 'http.server'],
      readinessTimeoutSeconds: 15,
    })

    const claimed1 = (await hosting.releases.claim())!
    assert.equal(claimed1.id, rel1.id)
    await (runner as unknown as { deploy(r: typeof claimed1): Promise<void> }).deploy(claimed1)

    const active1 = await hosting.releases.get(service.id, rel1.id)
    assert.equal(active1.status, 'active')
    assert.ok(active1.sandboxId, 'expected sandboxId')
    assert.ok(active1.expiresAt, 'expected expiresAt stamped on timed release')
    const deltaMs = Date.parse(active1.expiresAt!) - Date.now()
    assert.ok(deltaMs > 10_700_000 && deltaMs <= 10_810_000, `expected ~3h expiresAt, got ${deltaMs}ms`)

    // Verify finite timeout and hard_max_lifetime metadata; setTimeout(-1) MUST NOT be called.
    const createCall = driver.createCalls.find((c) => c.sandboxId === active1.sandboxId)
    assert.ok(createCall)
    assert.equal(createCall.metadata[HARD_MAX_LIFETIME_METADATA_KEY], '10800')
    assert.ok(createCall.timeoutMs > 0 && createCall.timeoutMs <= 10_800_000)
    assert.equal(
      driver.timeoutCalls.filter((c) => c.sandboxId === active1.sandboxId && c.timeoutMs < 0).length,
      0,
      'timed release must never be granted unlimited (-1) sandbox timeout',
    )

    // 2. Simulate reaching the 3-hour deadline where the runtime kills the VM slightly BEFORE expire().
    await driver.kill(active1.sandboxId!)
    await schema.db.query(
      `UPDATE hosted_releases SET expires_at = now() - interval '1 second', probe_after = now() - interval '1 second' WHERE id = $1`,
      [rel1.id],
    )
    // Run maintain() — expire() retires the release cleanly without enqueuing recovery.
    await (runner as unknown as { maintain(): Promise<void> }).maintain()
    await (runner as unknown as { maintain(): Promise<void> }).maintain()

    const afterExpiry = await hosting.releases.get(service.id, rel1.id)
    assert.equal(afterExpiry.status, 'retired')
    assert.equal(afterExpiry.failure, 'The free app reached its runtime deadline.')
    const allReleases1 = await hosting.releases.list(service.id)
    assert.equal(allReleases1.releases.length, 1, 'must NOT enqueue a 2nd recovery deployment after deadline expiry')
    const svcAfter1 = await hosting.get(actor, service.id)
    assert.equal(svcAfter1.sandboxId, null)

    // 3. Simulate a PRE-EXISTING legacy timed release (expires_at IS NULL) whose VM is killed by the runtime.
    const relLegacy = await hosting.releases.enqueue(actor, service.id, randomUUID(), {
      source: { kind: 'template', templateId: 'base' },
      command: ['python3', '-m', 'http.server'],
      readinessTimeoutSeconds: 15,
    })
    const claimedLegacy = (await hosting.releases.claim())!
    await (runner as unknown as { deploy(r: typeof claimedLegacy): Promise<void> }).deploy(claimedLegacy)
    const activeLegacy = await hosting.releases.get(service.id, relLegacy.id)
    assert.equal(activeLegacy.status, 'active')
    // Erase expires_at to simulate a release deployed BEFORE this fix.
    await schema.db.query(
      `UPDATE hosted_releases SET expires_at = NULL, probe_after = now() - interval '1 second' WHERE id = $1`,
      [relLegacy.id],
    )
    await driver.kill(activeLegacy.sandboxId!)
    // Probe 1 records missing_at; age missing_at > 20s and probe 2 confirms loss.
    await (runner as unknown as { maintain(): Promise<void> }).maintain()
    await schema.db.query(
      `UPDATE hosted_releases SET missing_at = now() - interval '25 seconds', probe_after = now() - interval '1 second' WHERE id = $1`,
      [relLegacy.id],
    )
    await (runner as unknown as { maintain(): Promise<void> }).maintain()

    const afterLegacy = await hosting.releases.get(service.id, relLegacy.id)
    assert.equal(afterLegacy.status, 'retired')
    assert.equal(afterLegacy.failure, 'The free app reached its runtime deadline.')
    const allReleasesLegacy = await hosting.releases.list(service.id)
    assert.equal(
      allReleasesLegacy.releases.filter((r) => r.recoveryFrom === relLegacy.id).length,
      0,
      'legacy free-tier release without expires_at must NOT auto-recover',
    )

    // 4. Paid/unlimited tier (hardMaxSeconds = null, recovery allowed) DOES still auto-recover on unexpected crash!
    hardMaxSeconds = null
    recoveryDecision = { allowed: true }
    const paidService = await hosting.create(actor, { name: 'paid-worker', projectId, mode: 'worker' })
    const relPaid = await hosting.releases.enqueue(actor, paidService.id, randomUUID(), {
      source: { kind: 'template', templateId: 'base' },
      command: ['python3', '-m', 'http.server'],
      readinessTimeoutSeconds: 15,
    })
    const claimedPaid = (await hosting.releases.claim())!
    await (runner as unknown as { deploy(r: typeof claimedPaid): Promise<void> }).deploy(claimedPaid)
    const activePaid = await hosting.releases.get(paidService.id, relPaid.id)
    assert.equal(activePaid.status, 'active')
    assert.equal(activePaid.expiresAt, undefined)
    assert.equal(
      driver.timeoutCalls.filter((c) => c.sandboxId === activePaid.sandboxId && c.timeoutMs === -1000).length,
      1,
      'unlimited release must receive -1 timeout',
    )

    await driver.kill(activePaid.sandboxId!)
    await schema.db.query(`UPDATE hosted_releases SET probe_after = now() - interval '1 second' WHERE id = $1`, [relPaid.id])
    await (runner as unknown as { maintain(): Promise<void> }).maintain()
    await schema.db.query(
      `UPDATE hosted_releases SET missing_at = now() - interval '25 seconds', probe_after = now() - interval '1 second' WHERE id = $1`,
      [relPaid.id],
    )
    await (runner as unknown as { maintain(): Promise<void> }).maintain()

    const paidList = await waitFor(
      () => hosting.releases.list(paidService.id),
      (res) => res.releases.some((r) => r.recoveryFrom === relPaid.id),
      2000,
    )
    const recoveryRel = paidList.releases.find((r) => r.recoveryFrom === relPaid.id)!
    assert.equal(recoveryRel.status, 'queued')
    assert.equal(recoveryRel.trigger, 'recovery')

    // 5. retireActiveBySandbox and retireActiveByWorkspace stop everything cleanly without recovery.
    const retiredByWorkspace = await hosting.releases.retireActiveByWorkspace(
      OSS_LOCAL_SUBJECT_ID,
      'The deployment was stopped because the workspace was suspended.',
    )
    assert.ok(retiredByWorkspace >= 1)
    const cancelledRecovery = await hosting.releases.get(paidService.id, recoveryRel.id)
    assert.equal(cancelledRecovery.status, 'cancelled')
    assert.equal(cancelledRecovery.failure, 'The deployment was stopped because the workspace was suspended.')
  } finally {
    await runner.close()
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

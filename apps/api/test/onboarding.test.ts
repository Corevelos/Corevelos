import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  MemoryOnboardingStore,
  OnboardingService,
  PgOnboardingStore,
  type OnboardingStore,
} from '@corevelos/control-plane'

import { createOssApp } from '../src/app.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function makeTestEnv(dataDir: string, cubeBaseUrl: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    COREVELOS_DATA_DIR: dataDir,
    DATABASE_URL: TEST_DB_URL,
    E2B_API_URL: cubeBaseUrl,
    CUBE_API_KEY: 'test-cube-key',
    CUBE_TEMPLATE_ID: 'corevelos-base',
    COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
    HOSTING_ENABLED: 'true',
    HOSTING_DOMAIN: 'apps.test.local',
    HOSTING_CONNECT_HOST: 'connect.apps.test.local',
    HOSTING_EDGE_TOKEN: 'e'.repeat(48),
  }
}

test('Onboarding graduation: API key mint does not graduate; creating & killing 1 VM via API key permanently graduates the user', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const dataDir = mkdtempSync(join(tmpdir(), 'corevelos-onboarding-vm-'))
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const app = await createOssApp({
    db: schema.db,
    ownsDb: false,
    driver,
    env: makeTestEnv(dataDir, cube.baseUrl),
    logger: false,
  })
  await app.ready()

  try {
    // 1. Brand-new user starts ungraduated.
    const initial = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal(initial.statusCode, 200)
    assert.deepEqual(initial.json(), {
      graduated: false,
      workspaceHasApps: false,
      firstVmAt: null,
      firstAppAt: null,
      quickstartDismissedAt: null,
    })

    // 2. Minting an API key does NOT graduate the user (Quickstart coding-agent dock expects this).
    const minted = await app.inject({
      method: 'POST',
      url: '/api/v1/keys',
      payload: { name: 'coding-agent' },
    })
    assert.equal(minted.statusCode, 201)
    const apiKey = (minted.json() as { key: string }).key

    const afterKey = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal(afterKey.statusCode, 200)
    assert.equal((afterKey.json() as { graduated: boolean }).graduated, false)

    // 3. Programmatic API keys are refused on browser-session onboarding endpoints.
    const keyGet = await app.inject({
      method: 'GET',
      url: '/api/v1/onboarding',
      headers: { authorization: `Bearer ${apiKey}` },
    })
    assert.equal(keyGet.statusCode, 403)
    const keyDismiss = await app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/quickstart/dismiss',
      headers: { authorization: `Bearer ${apiKey}` },
    })
    assert.equal(keyDismiss.statusCode, 403)

    // 4. Creating 1 VM via the API key (CLI/SDK/MCP path) graduates the user.
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { template: 'corevelos-base', timeoutSeconds: 300 },
    })
    assert.equal(created.statusCode, 201)
    const sandboxId = (created.json() as { sandboxId: string }).sandboxId

    // Kill the VM so live fleet returns to 0.
    const killed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sandboxes/${sandboxId}`,
    })
    assert.equal(killed.statusCode, 204)

    // 5. Even with 0 live VMs, the user remains permanently graduated.
    const afterVm = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal(afterVm.statusCode, 200)
    const afterVmBody = afterVm.json() as {
      graduated: boolean
      workspaceHasApps: boolean
      firstVmAt: string | null
      firstAppAt: string | null
      quickstartDismissedAt: string | null
    }
    assert.equal(afterVmBody.graduated, true)
    assert.equal(afterVmBody.workspaceHasApps, false)
    assert.ok(afterVmBody.firstVmAt !== null)
    assert.equal(afterVmBody.firstAppAt, null)
    assert.equal(afterVmBody.quickstartDismissedAt, null)

    // 6. Creating a second VM keeps firstVmAt immutable.
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      payload: { template: 'corevelos-base', timeoutSeconds: 300 },
    })
    assert.equal(second.statusCode, 201)
    const afterSecond = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal((afterSecond.json() as { firstVmAt: string | null }).firstVmAt, afterVmBody.firstVmAt)
  } finally {
    await app.close()
    await cube.close()
    rmSync(dataDir, { recursive: true, force: true })
    await schema.drop()
  }
})

test('Onboarding graduation: creating and deleting 1 hosted app permanently graduates the user and updates workspaceHasApps', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const dataDir = mkdtempSync(join(tmpdir(), 'corevelos-onboarding-app-'))
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const app = await createOssApp({
    db: schema.db,
    ownsDb: false,
    driver,
    env: makeTestEnv(dataDir, cube.baseUrl),
    logger: false,
  })
  await app.ready()

  try {
    const projectsRes = await app.inject({ method: 'GET', url: '/api/v1/projects' })
    assert.equal(projectsRes.statusCode, 200)
    const defaultProjectId = (projectsRes.json() as { items: Array<{ id: string }> }).items[0]!.id

    const before = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal((before.json() as { graduated: boolean }).graduated, false)

    const createSvc = await app.inject({
      method: 'POST',
      url: '/api/v1/hosting/services',
      payload: { projectId: defaultProjectId, name: 'demo-app', mode: 'https', port: 8080 },
    })
    assert.equal(createSvc.statusCode, 201)
    const serviceId = (createSvc.json() as { id: string }).id

    const afterCreate = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal(afterCreate.statusCode, 200)
    const createdState = afterCreate.json() as {
      graduated: boolean
      workspaceHasApps: boolean
      firstAppAt: string | null
      firstVmAt: string | null
    }
    assert.equal(createdState.graduated, true)
    assert.equal(createdState.workspaceHasApps, true)
    assert.ok(createdState.firstAppAt !== null)
    assert.equal(createdState.firstVmAt, null)

    const delSvc = await app.inject({
      method: 'DELETE',
      url: `/api/v1/hosting/services/${serviceId}`,
    })
    assert.equal(delSvc.statusCode, 204)

    const afterDelete = await app.inject({ method: 'GET', url: '/api/v1/onboarding' })
    assert.equal(afterDelete.statusCode, 200)
    const deletedState = afterDelete.json() as {
      graduated: boolean
      workspaceHasApps: boolean
      firstAppAt: string | null
    }
    assert.equal(deletedState.graduated, true)
    assert.equal(deletedState.workspaceHasApps, false)
    assert.equal(deletedState.firstAppAt, createdState.firstAppAt)
  } finally {
    await app.close()
    await cube.close()
    rmSync(dataDir, { recursive: true, force: true })
    await schema.drop()
  }
})

test('Onboarding graduation: explicit Quickstart dismissal is durable and idempotent', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const dataDir = mkdtempSync(join(tmpdir(), 'corevelos-onboarding-dismiss-'))
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const app = await createOssApp({
    db: schema.db,
    ownsDb: false,
    driver,
    env: makeTestEnv(dataDir, cube.baseUrl),
    logger: false,
  })
  await app.ready()

  try {
    const first = await app.inject({ method: 'POST', url: '/api/v1/onboarding/quickstart/dismiss' })
    assert.equal(first.statusCode, 200)
    const firstBody = first.json() as { graduated: boolean; quickstartDismissedAt: string | null }
    assert.equal(firstBody.graduated, true)
    assert.ok(firstBody.quickstartDismissedAt !== null)

    const second = await app.inject({ method: 'POST', url: '/api/v1/onboarding/quickstart/dismiss' })
    assert.equal(second.statusCode, 200)
    assert.equal(
      (second.json() as { quickstartDismissedAt: string | null }).quickstartDismissedAt,
      firstBody.quickstartDismissedAt,
    )

    // Verify persistence via a fresh store instance (simulates process restart / new device).
    const freshStore = new PgOnboardingStore({ db: schema.db })
    const row = await freshStore.get('local')
    assert.ok(row !== null)
    assert.ok(row.quickstartDismissedAt !== null)
  } finally {
    await app.close()
    await cube.close()
    rmSync(dataDir, { recursive: true, force: true })
    await schema.drop()
  }
})

test('Onboarding migration SQL backfills existing experienced users from historical VMs, apps, and Velos, without graduating key-only users', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const migrationPath = fileURLToPath(
    new URL('../../../packages/control-plane/migrations/20261210100000_core_user_onboarding.sql', import.meta.url),
  )
  const migrationSql = readFileSync(migrationPath, 'utf8')

  try {
    // Clear table and seed historical activity as if upgrading an existing deployment.
    await schema.db.query('DELETE FROM user_onboarding_state')

    // User A: historical sandbox.create in audit_events (now 0 live VMs).
    await schema.db.query(
      `INSERT INTO audit_events (occurred_at_ms, subject_id, organization_id, actor_kind, actor_key_id, action, resource_type, resource_id, details)
       VALUES ($1, 'user_vm', NULL, 'api_key', 'k1', 'sandbox.create', 'sandbox', 'sbx_old', '{}')`,
      [1_700_000_000_000],
    )

    // User B: soft-deleted hosted service in a personal project (even without audit rows).
    await schema.db.query(
      `INSERT INTO projects (id, workspace_kind, workspace_id, slug, name, is_default, created_at, updated_at)
       VALUES ('proj_user_app', 'personal', 'user_app', 'default', 'Default', TRUE, 1700000000000, 1700000000000)`,
    )
    await schema.db.query(
      `INSERT INTO hosted_services (id, project_id, name, mode, port, hostname, created_at, deleted_at)
       VALUES ('svc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'proj_user_app', 'legacy-app', 'https', 8080, 'legacy.apps.test.local', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z')`,
    )

    // User C: Velos conversation that booted a VM.
    await schema.db.query(
      `INSERT INTO velos_conversations (id, subject_id, owner_sub, title, state, sandbox_id, last_activity_at, created_at, updated_at)
       VALUES ('conv_1', 'user_velos', 'user_velos', 'Build app', 'stopped', 'sbx_velos_1', 1700000500000, 1700000500000, 1700000500000)`,
    )

    // User D: only minted an API key, never created a VM or app.
    await schema.db.query(
      `INSERT INTO audit_events (occurred_at_ms, subject_id, organization_id, actor_kind, actor_key_id, action, resource_type, resource_id, details)
       VALUES ($1, 'user_key_only', NULL, 'session', NULL, 'key.minted', 'api_key', 'key_1', '{}')`,
      [1_700_000_900_000],
    )

    // Re-run migration SQL (idempotent backfill).
    await schema.db.query(migrationSql)

    const store = new PgOnboardingStore({ db: schema.db })
    const userVm = await store.get('user_vm')
    assert.equal(userVm?.firstVmAt, 1_700_000_000_000)
    assert.equal(userVm?.firstAppAt, null)

    const userApp = await store.get('user_app')
    assert.equal(userApp?.firstVmAt, null)
    assert.ok(userApp?.firstAppAt !== null)

    const userVelos = await store.get('user_velos')
    assert.equal(userVelos?.firstVmAt, 1_700_000_500_000)

    const userKeyOnly = await store.get('user_key_only')
    assert.equal(userKeyOnly, null)
  } finally {
    await schema.drop()
  }
})

test('OnboardingService retries after transient store failure and separates org workspace maturity from personal graduation', async () => {
  const backing = new MemoryOnboardingStore()
  backing.setWorkspaceHasActiveApps('organization', 'org_acme', true)

  let failFirstVmWrite = true
  let vmWriteCalls = 0
  const flakyStore: OnboardingStore = {
    kind: 'memory',
    get: (sub) => backing.get(sub),
    markVmCreated: async (sub, atMs) => {
      vmWriteCalls += 1
      if (failFirstVmWrite) {
        failFirstVmWrite = false
        throw new Error('simulated transient DB outage')
      }
      await backing.markVmCreated(sub, atMs)
    },
    markAppCreated: (sub, atMs) => backing.markAppCreated(sub, atMs),
    dismissQuickstart: (sub, atMs) => backing.dismissQuickstart(sub, atMs),
    workspaceHasActiveApps: (kind, id) => backing.workspaceHasActiveApps(kind, id),
  }

  let warned = 0
  const logger = {
    warn: () => {
      warned += 1
    },
  } as unknown as import('fastify').FastifyBaseLogger

  const service = new OnboardingService({ store: flakyStore, logger, now: () => 1_750_000_000_000 })

  // Brand-new teammate Bob sees workspaceHasApps=true in org_acme, but remains ungraduated in Personal.
  const bobInOrg = await service.getState('user_bob', { kind: 'organization', id: 'org_acme' })
  assert.equal(bobInOrg.graduated, false)
  assert.equal(bobInOrg.workspaceHasApps, true)

  const bobPersonal = await service.getState('user_bob', { kind: 'personal', id: 'user_bob' })
  assert.equal(bobPersonal.graduated, false)
  assert.equal(bobPersonal.workspaceHasApps, false)

  // First VM write fails softly (never throws) and does NOT poison the in-memory memo cache.
  service.markVmCreated('user_bob')
  await service.flush()
  assert.equal(warned, 1)
  assert.equal((await service.getState('user_bob', { kind: 'personal', id: 'user_bob' })).graduated, false)

  // Second VM write succeeds and is memoized so a third write performs zero extra store calls.
  service.markVmCreated('user_bob')
  await service.flush()
  assert.equal(vmWriteCalls, 2)
  assert.equal((await service.getState('user_bob', { kind: 'personal', id: 'user_bob' })).graduated, true)

  service.markVmCreated('user_bob')
  await service.flush()
  assert.equal(vmWriteCalls, 2)
})

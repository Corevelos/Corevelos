import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client, Pool } from 'pg'

import {
  DirectPgDatabaseExecutor,
  ManagedPgProxy,
  buildPgErrorResponse,
  createRemotePgBackend,
  isClientIpAllowed,
  noopResourcePolicyHooks,
  parsePgEndpointLabel,
  type BackendTcpEndpoint,
  type DatabasePolicy,
  type ResourcePolicyHooks,
} from '@corevelos/control-plane'

import { createOssApp } from '../src/app.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parsePgConnectionUrl(rawUrl: string) {
  const u = new URL(rawUrl)
  return {
    host: u.hostname || '127.0.0.1',
    port: Number(u.port || 5432),
    user: decodeURIComponent(u.username || 'corevelos'),
    password: decodeURIComponent(u.password || 'devpassword'),
    database: decodeURIComponent(u.pathname.replace(/^\//, '') || 'corevelos_dev'),
  }
}

function generateSelfSignedCert(): { cert: Buffer; key: Buffer; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-pg-proxy-tls-'))
  const keyPath = join(dir, 'server.key')
  const certPath = join(dir, 'server.crt')
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-nodes',
    '-subj',
    '/CN=*.db.corevelos.test',
  ], { stdio: 'ignore' })
  return {
    cert: readFileSync(certPath),
    key: readFileSync(keyPath),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function createTestHarness(options?: {
  backupConfigured?: boolean
  databasePolicy?: DatabasePolicy | null
  edgeToken?: string
  resolveBackend?: (record: { id: string; slug: string }, opts: { pooled: boolean }) => Promise<BackendTcpEndpoint>
}) {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const studioSchema = `studio_${schema.schema.slice(5)}`
  const studioPool = new Pool({ connectionString: TEST_DB_URL, max: 4 })
  await studioPool.query(`CREATE SCHEMA ${studioSchema}`)
  await studioPool.query(`SET search_path TO ${studioSchema}, public`)

  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    getDatabasePolicy: async () => options?.databasePolicy ?? null,
  }

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DB_URL,
    COREVELOS_AUTH_MODE: 'none',
    COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
    COREVELOS_SERVE_CONSOLE: 'false',
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    CUBE_TEMPLATE_ID: 'tpl-base',
    MANAGED_PG_ENABLED: 'true',
    MANAGED_PG_TEMPLATE_ID: 'tpl-base',
    MANAGED_PG_DOMAIN: 'db.corevelos.test',
    ...(options?.edgeToken ? { MANAGED_PG_EDGE_TOKEN: options.edgeToken } : {}),
    MANAGED_PG_PUBLIC_PORT: '5432',
    MANAGED_PG_PROXY_PORT: '0',
    ...(options?.backupConfigured
      ? {
          MANAGED_PG_BACKUP_S3_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
          MANAGED_PG_BACKUP_S3_BUCKET: 'corevelos-managed-pg-test',
          MANAGED_PG_BACKUP_S3_REGION: 'auto',
          MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID: 'r2-access-key-test',
          MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY: 'r2-secret-key-test',
          MANAGED_PG_BACKUP_S3_PREFIX: 'managed-pg-test',
        }
      : {}),
  }

  const config = parseOssConfig(env)
  const executor = new DirectPgDatabaseExecutor({ pool: studioPool, defaultSchema: studioSchema })

  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    databaseExecutor: executor,
    databasePolicy: policy,
    ...(options?.resolveBackend
      ? {
          resolveDatabaseBackend: (rec, o) => options.resolveBackend!(rec, o),
        }
      : {}),
    logger: false,
  })

  return {
    app,
    schema,
    studioSchema,
    studioPool,
    cube,
    close: async () => {
      await app.close()
      await cube.close()
      await studioPool.query(`DROP SCHEMA IF EXISTS ${studioSchema} CASCADE`).catch(() => {})
      await studioPool.end()
      await schema.drop()
    },
  }
}

test('Managed PostgreSQL unit helpers: SNI label parsing, CIDR allowlist, and PG error framing', () => {
  assert.deepEqual(parsePgEndpointLabel('my-app-abc123.db.corevelos.com', 'db.corevelos.com'), {
    slug: 'my-app-abc123',
    pooled: false,
  })
  assert.deepEqual(parsePgEndpointLabel('my-app-abc123-pooler.db.corevelos.com', 'db.corevelos.com'), {
    slug: 'my-app-abc123',
    pooled: true,
  })
  assert.equal(parsePgEndpointLabel('nested.sub.db.corevelos.com', 'db.corevelos.com'), null)
  assert.equal(parsePgEndpointLabel('other.example.com', 'db.corevelos.com'), null)

  assert.equal(isClientIpAllowed('203.0.113.42', []), true)
  assert.equal(isClientIpAllowed('203.0.113.42', ['203.0.113.0/24']), true)
  assert.equal(isClientIpAllowed('::ffff:203.0.113.42', ['203.0.113.42/32']), true)
  assert.equal(isClientIpAllowed('198.51.100.5', ['203.0.113.0/24']), false)
  assert.equal(isClientIpAllowed('2001:db8::1', ['2001:db8::/32']), true)

  const errFrame = buildPgErrorResponse('28000', 'IP blocked')
  assert.equal(errFrame[0], 0x45) // 'E'
  assert.ok(errFrame.toString('utf8').includes('C28000'))
  assert.ok(errFrame.toString('utf8').includes('MIP blocked'))
})

test('Managed PostgreSQL full lifecycle: create, credentials, policy seam, two-tier auto-pause & cold archive, branching, backups & PITR', async () => {
  const trialLikePolicy: DatabasePolicy = {
    tierName: 'Free Trial',
    maxDatabases: 3,
    maxBranchesPerDatabase: 2,
    maxCpuMilli: 2000,
    maxMemoryMib: 2048,
    maxStorageMib: 8192,
    defaultIdlePauseSeconds: 300,
    maxIdlePauseSeconds: 600,
    allowDisableAutoPause: false,
    defaultColdArchiveSeconds: 1800,
    allowPublicEndpoint: true,
    allowPointInTimeRecovery: true,
    allowBranching: true,
  }

  const h = await createTestHarness({ backupConfigured: true, databasePolicy: trialLikePolicy })
  try {
    // Policy rejects disabling auto-pause on this tier
    const denied = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      payload: { name: 'denied-always-on', autoPause: false },
    })
    assert.equal(denied.statusCode, 403)

    // Policy rejects oversized compute
    const oversized = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      payload: { name: 'too-big', cpuMilli: 4000, memoryMib: 4096 },
    })
    assert.equal(oversized.statusCode, 429)

    // Create DB (returns full password & connection URIs once)
    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      payload: {
        name: 'primary-app',
        cpuMilli: 1000,
        memoryMib: 1024,
        storageMib: 4096,
        idleTimeoutSeconds: 300,
        coldArchiveAfterPauseSeconds: 1800,
      },
    })
    assert.equal(createRes.statusCode, 201, createRes.body)
    const created = createRes.json()
    assert.equal(created.state, 'running')
    assert.equal(created.pitrEnabled, true)
    assert.ok(created.connection.password && created.connection.password.length >= 20)
    assert.ok(created.connection.directUri.includes(created.connection.password))
    assert.ok(created.connection.poolerUri.includes('-pooler.db.corevelos.test'))

    // List masks credentials and exposes effective tier policy
    const listRes = await h.app.inject({ method: 'GET', url: '/api/v1/databases' })
    assert.equal(listRes.statusCode, 200)
    const listed = listRes.json()
    assert.equal(listed.databases.length, 1)
    assert.equal(listed.databases[0].connection.password, undefined)
    assert.equal(listed.databases[0].connection.directUri, undefined)
    assert.equal(listed.policy.tierName, 'Free Trial')

    // Reveal & rotate password
    const revealRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/connection-string`,
    })
    assert.equal(revealRes.statusCode, 200)
    assert.equal(revealRes.json().password, created.connection.password)

    const rotateRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/rotate-password`,
    })
    assert.equal(rotateRes.statusCode, 200)
    assert.notEqual(rotateRes.json().password, created.connection.password)

    // Tier-1 Idle Auto-Pause via DatabaseLifecycleReaper
    await h.schema.db.query(
      `UPDATE managed_databases SET last_activity_at = now() - interval '10 minutes' WHERE id = $1`,
      [created.id],
    )
    const sweep1 = await h.app.databaseReaper!.sweep()
    assert.equal(sweep1.paused, 1)
    assert.equal(sweep1.archived, 0)

    const afterPause = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(afterPause.state, 'paused')
    assert.ok(afterPause.pausedAt)

    // Warm Resume (~sub-second)
    const resumeRes = await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/resume` })
    assert.equal(resumeRes.statusCode, 200)
    assert.equal(resumeRes.json().state, 'running')
    assert.ok(resumeRes.json().lastWakeLatencyMs >= 1)

    // Pause again, backdate paused_at -> Tier-2 Cold Archive to R2/S3 (reclaims VM!)
    await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/pause` })
    await h.schema.db.query(
      `UPDATE managed_databases SET paused_at = now() - interval '2 hours' WHERE id = $1`,
      [created.id],
    )
    const sweep2 = await h.app.databaseReaper!.sweep()
    assert.equal(sweep2.archived, 1)

    const archivedDb = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(archivedDb.state, 'archived')
    assert.equal(archivedDb.sandboxId, null)
    assert.ok(archivedDb.archivedAt)

    // Rehydrate archived DB from R2/S3 into a fresh MicroVM
    const rehydrateRes = await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/resume` })
    assert.equal(rehydrateRes.statusCode, 200)
    const rehydrated = rehydrateRes.json()
    assert.equal(rehydrated.state, 'running')
    assert.ok(rehydrated.sandboxId && rehydrated.sandboxId !== created.sandboxId)

    // Manual backup + list backups
    const bkpRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/backups`,
      payload: { type: 'full', label: 'before-migration' },
    })
    assert.equal(bkpRes.statusCode, 201)
    const bkp = bkpRes.json()
    assert.equal(bkp.status, 'completed')

    const bkpList = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}/backups` })).json()
    assert.ok(bkpList.backups.length >= 2)
    assert.equal(bkpList.pitrEnabled, true)

    // Instant CoW Branching
    const branchRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/branches`,
      payload: { name: 'primary-app-pr42', branchName: 'pr-42' },
    })
    assert.equal(branchRes.statusCode, 201, branchRes.body)
    const branch = branchRes.json()
    assert.equal(branch.parentDatabaseId, created.id)
    assert.equal(branch.branchName, 'pr-42')
    assert.equal(branch.state, 'running')
    assert.notEqual(branch.slug, created.slug)

    // PITR Restore into a new database
    const restoreRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/restore`,
      payload: { targetName: 'primary-app-restored', backupId: bkp.id },
    })
    assert.equal(restoreRes.statusCode, 201, restoreRes.body)
    assert.equal(restoreRes.json().state, 'running')

    // Delete branch cleanly
    const delRes = await h.app.inject({ method: 'DELETE', url: `/api/v1/databases/${branch.id}` })
    assert.equal(delRes.statusCode, 200)
    assert.equal(delRes.json().deleted, true)
  } finally {
    await h.close()
  }
})

test('Database Studio: real PostgreSQL 17 SQL editor, read-only guard, table explorer, row CRUD, extensions & metrics', async () => {
  const h = await createTestHarness()
  try {
    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      payload: { name: 'studio-db' },
    })
    assert.equal(createRes.statusCode, 201)
    const db = createRes.json()

    // Create table via SQL Studio
    const ddl = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/query`,
      payload: {
        sql: `CREATE TABLE ${h.studioSchema}.products (id SERIAL PRIMARY KEY, title TEXT NOT NULL, price INT NOT NULL)`,
      },
    })
    assert.equal(ddl.statusCode, 200, ddl.body)
    assert.equal(ddl.json().command, 'CREATE')

    // Read-only mode blocks mutations cleanly
    const roDenied = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/query`,
      payload: {
        sql: `INSERT INTO ${h.studioSchema}.products (title, price) VALUES ('blocked', 10)`,
        readOnly: true,
      },
    })
    assert.equal(roDenied.statusCode, 400)

    // List tables & inspect table schema/indexes
    const tablesRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/databases/${db.id}/studio/tables?schema=${h.studioSchema}`,
    })
    assert.equal(tablesRes.statusCode, 200)
    assert.ok(tablesRes.json().tables.some((t: { name: string }) => t.name === 'products'))

    const detailRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/databases/${db.id}/studio/tables/products?schema=${h.studioSchema}`,
    })
    assert.equal(detailRes.statusCode, 200)
    assert.deepEqual(detailRes.json().primaryKeyColumns, ['id'])
    assert.equal(detailRes.json().columns.length, 3)

    // Parameterized Row CRUD (Insert -> List -> Update -> Delete)
    const ins = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/tables/products/rows`,
      payload: { schema: h.studioSchema, values: { title: 'Widget', price: 2500 } },
    })
    assert.equal(ins.statusCode, 201, ins.body)
    const insertedId = ins.json().row.id

    const rowsRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/databases/${db.id}/studio/tables/products/rows?schema=${h.studioSchema}&limit=10&offset=0`,
    })
    assert.equal(rowsRes.statusCode, 200)
    assert.equal(rowsRes.json().totalRows, 1)
    assert.equal(rowsRes.json().rows[0].title, 'Widget')

    const upd = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${db.id}/studio/tables/products/rows`,
      payload: { schema: h.studioSchema, primaryKey: { id: insertedId }, values: { price: 3200 } },
    })
    assert.equal(upd.statusCode, 200)
    assert.equal(upd.json().row.price, 3200)

    const del = await h.app.inject({
      method: 'DELETE',
      url: `/api/v1/databases/${db.id}/studio/tables/products/rows`,
      payload: { schema: h.studioSchema, primaryKey: { id: insertedId } },
    })
    assert.equal(del.statusCode, 200)
    assert.equal(del.json().affectedRows, 1)

    // Extensions: list, reject uncurated, enable & disable curated `pg_trgm`
    const extList = await h.app.inject({ method: 'GET', url: `/api/v1/databases/${db.id}/extensions` })
    assert.equal(extList.statusCode, 200)
    assert.ok(extList.json().extensions.some((e: { name: string }) => e.name === 'vector'))

    const badExt = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/extensions`,
      payload: { name: 'evil_untrusted_ext' },
    })
    assert.equal(badExt.statusCode, 400)

    const enableTrgm = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/extensions`,
      payload: { name: 'pg_trgm', schema: h.studioSchema },
    })
    assert.equal(enableTrgm.statusCode, 200, enableTrgm.body)
    assert.ok(enableTrgm.json().extensions.some((e: { name: string; installed: boolean }) => e.name === 'pg_trgm' && e.installed))

    const disableTrgm = await h.app.inject({
      method: 'DELETE',
      url: `/api/v1/databases/${db.id}/extensions/pg_trgm`,
    })
    assert.equal(disableTrgm.statusCode, 200)

    // Live PostgreSQL 17 metrics
    const metricsRes = await h.app.inject({ method: 'GET', url: `/api/v1/databases/${db.id}/metrics` })
    assert.equal(metricsRes.statusCode, 200)
    assert.ok(metricsRes.json().databaseSizeBytes > 0)
    assert.ok(metricsRes.json().maxConnections >= 10)
  } finally {
    await h.close()
  }
})

test('ManagedPgProxy: real pg.Client TLS+SNI wake-on-connect, pooler routing, plaintext endpoint fallback, and Auth-Before-Wake IP block', async () => {
  const pgTarget = parsePgConnectionUrl(TEST_DB_URL)
  const observedTargets: Array<{ slug: string; pooled: boolean }> = []
  const h = await createTestHarness({
    resolveBackend: async (rec, opts) => {
      observedTargets.push({ slug: rec.slug, pooled: opts.pooled })
      return { host: pgTarget.host, port: pgTarget.port }
    },
  })
  const tlsCreds = generateSelfSignedCert()
  const proxy = new ManagedPgProxy({
    service: h.app.databases!,
    domain: 'db.corevelos.test',
    host: '127.0.0.1',
    port: 0,
    tls: { cert: tlsCreds.cert, key: tlsCreds.key },
    logger: h.app.log,
  })

  try {
    const { port } = await proxy.listen()
    const created = (
      await h.app.inject({
        method: 'POST',
        url: '/api/v1/databases',
        payload: { name: 'proxy-db' },
      })
    ).json()

    // Pause DB first to prove TLS SNI wake-on-connect wakes a sleeping MicroVM transparently
    await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/pause` })
    const paused = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(paused.state, 'paused')

    // 1. Connect REAL node-postgres Client over TLS with SNI -> wakes DB & executes SQL!
    const tlsClient = new Client({
      host: '127.0.0.1',
      port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      ssl: {
        rejectUnauthorized: false,
        servername: `${created.slug}.db.corevelos.test`,
      },
    })
    await tlsClient.connect()
    try {
      const during = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
      assert.equal(during.state, 'running')
      assert.equal(during.activeConnections, 1)

      const q = await tlsClient.query<{ answer: number }>('SELECT 42::int AS answer')
      assert.equal(q.rows[0]?.answer, 42)
    } finally {
      await tlsClient.end()
    }
    // Wait briefly for close delta to flush
    await new Promise((r) => setTimeout(r, 100))
    const afterClose = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(afterClose.activeConnections, 0)
    assert.deepEqual(observedTargets.at(-1), { slug: created.slug, pooled: false })

    // 2. Connect via PgBouncer pooler SNI hostname (`<slug>-pooler.db.corevelos.test`)
    const poolClient = new Client({
      host: '127.0.0.1',
      port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      ssl: {
        rejectUnauthorized: false,
        servername: `${created.slug}-pooler.db.corevelos.test`,
      },
    })
    await poolClient.connect()
    try {
      const q = await poolClient.query<{ ok: number }>('SELECT 7::int AS ok')
      assert.equal(q.rows[0]?.ok, 7)
    } finally {
      await poolClient.end()
    }
    assert.deepEqual(observedTargets.at(-1), { slug: created.slug, pooled: true })

    // 3. Connect without TLS using Neon-style `options=endpoint=<slug>`
    const optClient = new Client({
      host: '127.0.0.1',
      port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      options: `endpoint=${created.slug}`,
      ssl: false,
    })
    await optClient.connect()
    try {
      const q = await optClient.query<{ n: number }>('SELECT 9::int AS n')
      assert.equal(q.rows[0]?.n, 9)
    } finally {
      await optClient.end()
    }

    // 4. Auth-Before-Wake: pause DB, restrict IP allowlist to non-loopback -> refused WITHOUT waking!
    await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${created.id}`,
      payload: { ipAllowlist: ['203.0.113.10/32'] },
    })
    await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/pause` })

    const blockedClient = new Client({
      host: '127.0.0.1',
      port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      ssl: {
        rejectUnauthorized: false,
        servername: `${created.slug}.db.corevelos.test`,
      },
    })
    await assert.rejects(
      () => blockedClient.connect(),
      (err: Error & { code?: string }) =>
        err.code === '28000' && /allowlist/i.test(err.message),
    )
    const stillPaused = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(stillPaused.state, 'paused', 'blocked connection must NOT wake paused database')
  } finally {
    await proxy.close()
    tlsCreds.cleanup()
    await h.close()
  }
})

test('MCP server exposes Managed PostgreSQL tools in full/agent profiles', async () => {
  const h = await createTestHarness()
  try {
    const keyRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/keys',
      payload: { name: 'mcp-pg-test-key' },
    })
    assert.equal(keyRes.statusCode, 201, keyRes.body)
    const token = keyRes.json<{ key: string }>().key
    assert.ok(token.startsWith('cv_'), 'expected minted API key token')

    // Verify built-in MCP server initializes and lists the managed database tools
    const parseMcpJson = (raw: string): Record<string, unknown> => {
      const jsonText = raw.includes('data: ')
        ? raw
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .map((l) => l.slice(6))
            .join('')
        : raw
      return JSON.parse(jsonText) as Record<string, unknown>
    }

    const listRes = await h.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      },
    })
    assert.equal(listRes.statusCode, 200, listRes.body)
    const listBody = parseMcpJson(listRes.body) as {
      result?: { tools?: Array<{ name: string; annotations?: { destructiveHint?: boolean } }> }
    }
    const toolNames = new Set((listBody.result?.tools ?? []).map((t) => t.name))
    for (const expectedTool of [
      'list_databases',
      'create_database',
      'get_database',
      'update_database',
      'pause_database',
      'resume_database',
      'archive_database',
      'branch_database',
      'list_database_backups',
      'create_database_backup',
      'restore_database',
      'list_database_extensions',
      'enable_database_extension',
      'disable_database_extension',
      'list_database_tables',
      'get_database_table',
      'run_database_sql',
      'get_database_metrics',
      'get_database_logs',
      'delete_database',
      'attach_volume',
    ]) {
      assert.ok(toolNames.has(expectedTool), `missing MCP database tool: ${expectedTool}`)
    }
    const deleteTool = (listBody.result?.tools ?? []).find((t) => t.name === 'delete_database')
    assert.equal(deleteTool?.annotations?.destructiveHint, true)
    const disableExtTool = (listBody.result?.tools ?? []).find((t) => t.name === 'disable_database_extension')
    assert.equal(disableExtTool?.annotations?.destructiveHint, true)

    // Invoke `create_database` via MCP and confirm plaintext password/URIs are scrubbed from output
    const createCall = await h.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'create_database', arguments: { name: 'mcp-scrub-test' } },
      },
    })
    assert.equal(createCall.statusCode, 200, createCall.body)
    const createBody = parseMcpJson(createCall.body) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean }
    }
    assert.notEqual(createBody.result?.isError, true, createCall.body)
    const createdPayload = JSON.parse(createBody.result?.content?.[0]?.text ?? '{}') as {
      data: { id: string; connection: Record<string, unknown> }
    }
    assert.ok(createdPayload.data.id.startsWith('db_'))
    assert.equal(createdPayload.data.connection.password, undefined, 'MCP must withhold plaintext DB password')
    assert.equal(createdPayload.data.connection.directUri, undefined, 'MCP must withhold plaintext directUri')
    assert.equal(createdPayload.data.connection.poolerUri, undefined, 'MCP must withhold plaintext poolerUri')
    assert.equal(typeof createdPayload.data.connection.directUriMasked, 'string')
    await h.app.inject({ method: 'DELETE', url: `/api/v1/databases/${createdPayload.data.id}` })

    // Invoke `list_databases` through MCP tools/call to confirm end-to-end execution
    const callRes = await h.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_databases', arguments: {} },
      },
    })
    assert.equal(callRes.statusCode, 200, callRes.body)
    const callBody = parseMcpJson(callRes.body) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean }
    }
    assert.notEqual(callBody.result?.isError, true, callRes.body)
    assert.ok((callBody.result?.content?.[0]?.text ?? '').includes('"databases"'))
  } finally {
    await h.close()
  }
})

test('remote Managed PG edge endpoints enforce bearer auth, wake on resolve, and route localNodeIp via sandboxHost', async () => {
  const edgeToken = 'test-managed-pg-edge-token-0123456789abcdef'
  const pgTarget = parsePgConnectionUrl(TEST_DB_URL)
  const h = await createTestHarness({
    edgeToken,
    // Simulate a same-host Cube compute node where hostIP:hostPort is PREROUTING DNAT
    // (unreachable locally on port 1) while sandboxHost:sandboxPort reaches PostgreSQL directly.
    resolveBackend: async () => ({
      host: '10.72.1.2',
      port: 1,
      sandboxHost: pgTarget.host,
      sandboxPort: pgTarget.port,
    }),
  })
  const tlsCreds = generateSelfSignedCert()
  let proxy: ManagedPgProxy | undefined
  try {
    // Missing or wrong bearer token must return 404 (not reveal internal edge endpoint)
    const noAuth = await h.app.inject({ method: 'POST', url: '/api/v1/databases/edge/health', payload: {} })
    assert.equal(noAuth.statusCode, 404)
    const badAuth = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases/edge/health',
      headers: { authorization: 'Bearer wrong-token-0123456789abcdef' },
      payload: {},
    })
    assert.equal(badAuth.statusCode, 404)

    // Start real HTTP listener so createRemotePgBackend can talk over fetch()
    const baseUrl = await h.app.listen({ host: '127.0.0.1', port: 0 })

    // Create + pause a database
    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      payload: { name: 'edge-wake-db' },
    })
    assert.equal(createRes.statusCode, 201, createRes.body)
    const db = createRes.json<{ id: string; slug: string }>()

    const pauseRes = await h.app.inject({ method: 'POST', url: `/api/v1/databases/${db.id}/pause` })
    assert.equal(pauseRes.statusCode, 200)

    const remoteBackend = createRemotePgBackend({
      controlUrl: baseUrl,
      token: edgeToken,
    })
    await remoteBackend.checkHealth()

    // Direct postgres superuser probe must fail with 403 BEFORE waking
    await assert.rejects(
      () =>
        remoteBackend.resolveProxyConnection({
          slug: db.slug,
          pooled: false,
          clientIp: '203.0.113.10',
          startupUser: 'postgres',
        }),
      /superuser/i,
    )
    const stillPaused = (
      await h.app.inject({ method: 'GET', url: `/api/v1/databases/${db.id}` })
    ).json<{ state: string }>()
    assert.equal(stillPaused.state, 'paused')

    // Start ManagedPgProxy with remoteBackend + localNodeIp='10.72.1.2'
    proxy = new ManagedPgProxy({
      service: remoteBackend,
      domain: 'db.corevelos.test',
      host: '127.0.0.1',
      port: 0,
      tls: { cert: tlsCreds.cert, key: tlsCreds.key },
      requireTls: true,
      localNodeIp: '10.72.1.2',
      logger: h.app.log,
    })
    const addr = await proxy.listen()

    // Connect real node-pg client with TLS SNI -> wakes VM + dials sandboxHost directly!
    const client = new Client({
      host: '127.0.0.1',
      port: addr.port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      ssl: {
        rejectUnauthorized: false,
        servername: `${db.slug}.db.corevelos.test`,
      },
    })
    await client.connect()
    const res = await client.query('SELECT 42 AS answer')
    assert.equal(res.rows[0]?.answer, 42)
    await client.end()

    const nowRunning = (
      await h.app.inject({ method: 'GET', url: `/api/v1/databases/${db.id}` })
    ).json<{ state: string }>()
    assert.equal(nowRunning.state, 'running')
  } finally {
    if (proxy) await proxy.close()
    tlsCreds.cleanup()
    h.app.server.closeAllConnections?.()
    await h.close()
  }
})



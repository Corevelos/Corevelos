/**
 * Deep Professional QA & Hardening Test Suite for Managed PostgreSQL 17.
 *
 * Exercises real PostgreSQL 17, real TCP/TLS/SNI/GSSENC wire sockets, real
 * concurrent races, adversarial security attacks, policy/billing/audit hooks,
 * and S3/R2 cleanup edge cases:
 *  1. P0-SEC-1: Cross-tenant `ensureRunning()` TOCTOU attack blocked during live wake
 *  2. P0-SEC-2: Adversarial `readOnly: true` Simple Query Protocol escape suite +
 *     legitimate complex SQL (semicolons in strings/dollar-quotes/comments, multi-statement
 *     `readOnly: false`, duplicate column names, PG error -> 400 mapping)
 *  3. P0-SEC-3: IP allowlist fuzzing (`10.0.0.1/`, extra slashes, invalid octets/IPv6,
 *     uppercase `::FFFF:` normalization)
 *  4. P0-NET-1..4: `ManagedPgProxy` GSSENCRequest (`80877104`) -> 'N' -> SSLRequest -> TLS,
 *     PG 17 direct TLS (`0x16`), TLS SNI + `options=endpoint=` stripping, conflicting SNI/endpoint
 *     rejection (`3D000`), 20-connection single-flight wake storm with exact connection accounting,
 *     uppercase `POSTGRES` superuser rejection before wake, transient state `57P03` SQLSTATE,
 *     and direct `0x16` clean close when TLS is unconfigured
 *  5. P1-LIFE-1..5: `update()` guest-resize-before-persist atomicity, `update()` cold-archive
 *     tier enforcement & invalid-state guard, `create()` policy/config default timeouts,
 *     `restore()` duplicate-name 409 & concurrent create 409, `branch()`/`restore()` billing
 *     recorder & audit recording, failed create `sandboxId: null` cleanup, `pauseIdleById()`
 *     `autoPause: false` guard
 *  6. P2-PG-6: `s3Cleanup.ts` `&amp;lt;` XML decode order, HTTP 200 `<Error>` detection,
 *     unsafe prefix refusal, and multi-page pagination
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import tls from 'node:tls'
import { Client, Pool } from 'pg'

import {
  DirectPgDatabaseExecutor,
  ManagedPgProxy,
  assertReadOnlySqlSafe,
  encodeStartupPacket,
  ipMatchesCidr,
  isClientIpAllowed,
  measureDatabaseBackupPrefixBytes,
  noopResourcePolicyHooks,
  purgeDatabaseBackupPrefix,
  splitPostgresStatements,
  type BackendTcpEndpoint,
  type DatabaseExecutor,
  type DatabasePolicy,
  type ResourcePolicyHooks,
} from '@corevelos/control-plane'
import { IpCidrEntrySchema } from '@corevelos/contract'

import { createOssApp } from '../src/app.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parsePgUrl(rawUrl: string) {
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
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-pg-harden-tls-'))
  const keyPath = join(dir, 'server.key')
  const certPath = join(dir, 'server.crt')
  execFileSync(
    'openssl',
    [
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
    ],
    { stdio: 'ignore' },
  )
  return {
    cert: readFileSync(certPath),
    key: readFileSync(keyPath),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function createHardeningHarness(options?: {
  backupConfigured?: boolean
  databasePolicy?: DatabasePolicy | null
  wrapExecutor?: (base: DirectPgDatabaseExecutor) => DatabaseExecutor
  resolveBackend?: (record: { id: string; slug: string }, opts: { pooled: boolean }) => Promise<BackendTcpEndpoint>
  recorderEvents?: { created: string[]; paused: string[]; resumed: string[]; archived: string[]; deleted: string[]; storage: number[] }
}) {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const studioSchema = `harden_${schema.schema.slice(5)}`
  const studioPool = new Pool({ connectionString: TEST_DB_URL, max: 6 })
  await studioPool.query(`CREATE SCHEMA "${studioSchema}"`)

  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  const rec = options?.recorderEvents
  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    getDatabasePolicy: async () => options?.databasePolicy ?? null,
    recorder: {
      ...noopResourcePolicyHooks.recorder,
      databaseCreated: async (ev) => {
        rec?.created.push(ev.resourceId)
      },
      databasePaused: async (ev) => {
        rec?.paused.push(ev.resourceId)
      },
      databaseResumed: async (ev) => {
        rec?.resumed.push(ev.resourceId)
      },
      databaseArchived: async (ev) => {
        rec?.archived.push(ev.resourceId)
      },
      databaseDeleted: async (ev) => {
        rec?.deleted.push(ev.resourceId)
      },
      databaseStorageUpdated: async (ev) => {
        rec?.storage.push(ev.bytes)
      },
    },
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
    MANAGED_PG_PUBLIC_PORT: '5432',
    MANAGED_PG_PROXY_PORT: '0',
    MANAGED_PG_DEFAULT_IDLE_PAUSE_SECONDS: '240',
    MANAGED_PG_DEFAULT_COLD_ARCHIVE_SECONDS: '1200',
    ...(options?.backupConfigured
      ? {
          MANAGED_PG_BACKUP_S3_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
          MANAGED_PG_BACKUP_S3_BUCKET: 'corevelos-managed-pg-harden',
          MANAGED_PG_BACKUP_S3_REGION: 'auto',
          MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID: 'r2-ak-harden',
          MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY: 'r2-sk-harden',
          MANAGED_PG_BACKUP_S3_PREFIX: 'managed-pg-harden',
        }
      : {}),
  }

  const config = parseOssConfig(env)
  const baseExecutor = new DirectPgDatabaseExecutor({ pool: studioPool, defaultSchema: studioSchema })
  const executor = options?.wrapExecutor ? options.wrapExecutor(baseExecutor) : baseExecutor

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
      ? { resolveDatabaseBackend: (r, o) => options.resolveBackend!(r, o) }
      : {}),
    logger: false,
  })

  return {
    app,
    schema,
    studioSchema,
    studioPool,
    driver,
    cube,
    close: async () => {
      await app.close()
      await cube.close()
      await studioPool.query(`DROP SCHEMA IF EXISTS "${studioSchema}" CASCADE`).catch(() => {})
      await studioPool.end()
      await schema.drop()
    },
  }
}

test('P0-SEC-1: cross-tenant ensureRunning() TOCTOU attack is blocked even while owner wake is in flight', async () => {
  const h = await createHardeningHarness()
  try {
    const svc = h.app.databases!
    const alice = { sub: 'tenant_alice', claims: { sub: 'tenant_alice' }, scopeId: 'tenant_alice' }
    const bob = { sub: 'tenant_bob', claims: { sub: 'tenant_bob' }, scopeId: 'tenant_bob' }

    const db = await svc.create(alice, {
      name: 'alice-secret-db',
      version: '17',
      databaseName: 'app',
      username: 'corevelos_admin',
      cpuMilli: 1000,
      memoryMib: 2048,
      storageMib: 4096,
      autoPause: true,
      publicAccess: true,
      poolingEnabled: true,
      ipAllowlist: [],
      extensions: [],
    })
    await svc.pause(alice, db.id)

    // Gate `sandboxes.resume` so Alice's wake stays in `wakeInFlight` while Bob attacks
    const origResume = h.app.sandboxes.resume.bind(h.app.sandboxes)
    let releaseWake!: () => void
    const wakeStarted = new Promise<void>((resolve) => {
      let calls = 0
      h.app.sandboxes.resume = async (...args) => {
        calls++
        assert.equal(calls, 1, 'single-flight wake must resume the VM exactly once')
        resolve()
        await new Promise<void>((r) => {
          releaseWake = r
        })
        return origResume(...args)
      }
    })

    const aliceWake1 = svc.resume(alice, db.id)
    await wakeStarted

    // Concurrent second request from Alice joins single-flight wake
    const aliceWake2 = svc.resume(alice, db.id)

    // Meanwhile Bob tries to hijack the in-flight wake via resume, query, rotate-password, extensions!
    for (const attack of [
      () => svc.resume(bob, db.id),
      () => svc.runQuery(bob, db.id, { sql: 'SELECT 1', readOnly: true, maxRows: 10, timeoutMs: 5000 }),
      () => svc.rotatePassword(bob, db.id),
      () => svc.listExtensions(bob, db.id),
    ]) {
      await assert.rejects(attack, (err: { statusCode?: number; code?: string }) => {
        assert.equal(err.statusCode, 404)
        assert.equal(err.code, 'not_found')
        return true
      })
    }

    // Release Alice's wake and verify both of Alice's concurrent calls succeed cleanly
    releaseWake()
    const [r1, r2] = await Promise.all([aliceWake1, aliceWake2])
    assert.equal(r1.state, 'running')
    assert.equal(r2.state, 'running')
  } finally {
    await h.close()
  }
})

test('P0-SEC-2: adversarial readOnly SQL escape attempts are blocked; complex read-only, multi-statement write, duplicate cols & PG 400 errors work', async () => {
  // Unit lexer verification
  assert.deepEqual(
    splitPostgresStatements("SELECT 'a;b', $$c;d$$, E'x\\';y', \"col;1\" /* outer /* inner ; */ */; -- trailing ;\n"),
    ["SELECT 'a;b', $$c;d$$, E'x\\';y', \"col;1\""],
  )
  assert.throws(() => assertReadOnlySqlSafe('COMMIT; DROP TABLE users;'), /single SQL statement/i)
  assert.throws(() => assertReadOnlySqlSafe('/* c */ SET default_transaction_read_only = off'), /not permitted/i)
  assert.throws(() => assertReadOnlySqlSafe("DO $$ BEGIN PERFORM 1; END $$"), /not permitted/i)

  const h = await createHardeningHarness()
  try {
    const db = (
      await h.app.inject({ method: 'POST', url: '/api/v1/databases', payload: { name: 'sql-harden-db' } })
    ).json<{ id: string }>()

    // Create test table (relies on search_path set to studioSchema!)
    const ddl = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/query`,
      payload: {
        sql: `CREATE TABLE harden_items (id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, note TEXT NOT NULL)`,
      },
    })
    assert.equal(ddl.statusCode, 200, ddl.body)

    // Adversarial Simple Query Protocol escape attempts with readOnly: true
    const attacks = [
      `COMMIT; CREATE TABLE pwned_1 (x int);`,
      `COMMIT; SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE; INSERT INTO harden_items (code, note) VALUES ('pwn', 'x');`,
      `SELECT 1; INSERT INTO harden_items (code, note) VALUES ('pwn2', 'x');`,
      `/* nested /* ; */ */ COMMIT; DROP TABLE harden_items;`,
      `-- comment\nSET default_transaction_read_only = off`,
      `DO $$ BEGIN EXECUTE 'CREATE TABLE pwned_do (x int)'; END $$;`,
      `COPY harden_items TO PROGRAM 'id'`,
      `(DELETE FROM harden_items)`,
      `WITH del AS (DELETE FROM harden_items RETURNING *) SELECT * FROM del`,
    ]
    for (const sql of attacks) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/api/v1/databases/${db.id}/studio/query`,
        payload: { sql, readOnly: true },
      })
      assert.equal(res.statusCode, 400, `readOnly escape MUST return 400 for: ${sql} (got ${res.statusCode}: ${res.body})`)
    }

    // Verify table still exists and has 0 rows (no attack escaped)
    const verifyClean = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/query`,
      payload: { sql: `SELECT count(*)::int AS cnt FROM harden_items`, readOnly: true },
    })
    assert.equal(verifyClean.statusCode, 200, verifyClean.body)
    assert.equal(verifyClean.json().rows[0].cnt, 0)

    // Legitimate complex read-only SQL with semicolons inside literals/dollar-quotes + duplicate column names
    const complexRo = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/query`,
      payload: {
        sql: `/* ok /* nested */ */ SELECT 'semi;colon' AS a, $$dollar;semi$$ AS a, E'esc\\';ok' AS c`,
        readOnly: true,
      },
    })
    assert.equal(complexRo.statusCode, 200, complexRo.body)
    assert.deepEqual(complexRo.json().rows[0], { a: 'semi;colon', a_2: 'dollar;semi', c: "esc';ok" })

    // Legitimate multi-statement write SQL returns the final SELECT result instead of empty rows
    const multiWrite = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/query`,
      payload: {
        sql: `INSERT INTO harden_items (code, note) VALUES ('k1', 'one'), ('k2', 'two'); SELECT code, note FROM harden_items ORDER BY code;`,
        readOnly: false,
      },
    })
    assert.equal(multiWrite.statusCode, 200, multiWrite.body)
    assert.equal(multiWrite.json().rowCount, 2)
    assert.deepEqual(multiWrite.json().rows, [
      { code: 'k1', note: 'one' },
      { code: 'k2', note: 'two' },
    ])

    // Row CRUD constraint errors MUST return 400 with pgCode (NEVER 500)
    const dupInsert = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${db.id}/studio/tables/harden_items/rows`,
      payload: { schema: h.studioSchema, values: { code: 'k1', note: 'dup' } },
    })
    assert.equal(dupInsert.statusCode, 400, dupInsert.body)
    assert.equal(dupInsert.json().error.details?.pgCode, '23505')

    const nullPkUpdate = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${db.id}/studio/tables/harden_items/rows`,
      payload: { schema: h.studioSchema, primaryKey: { id: null }, values: { note: 'x' } },
    })
    assert.equal(nullPkUpdate.statusCode, 400, nullPkUpdate.body)

    const nullPkDelete = await h.app.inject({
      method: 'DELETE',
      url: `/api/v1/databases/${db.id}/studio/tables/harden_items/rows`,
      payload: { schema: h.studioSchema, primaryKey: { id: null } },
    })
    assert.equal(nullPkDelete.statusCode, 400, nullPkDelete.body)
  } finally {
    await h.close()
  }
})

test('P0-SEC-3: IP allowlist rejects empty-prefix bypasses, invalid octets/IPv6, extra slashes, and normalizes uppercase ::FFFF:', async () => {
  const malformed = [
    '10.0.0.1/',
    '10.0.0.1/ ',
    '10.0.0.1/24/0',
    '10.0.0.1/-1',
    '10.0.0.1/33',
    '10.0.0.1/08',
    '999.999.999.999/32',
    '2001:db8::/',
    '2001:db8::/129',
    '1::2::3/64',
    '',
    '/',
    'not-an-ip',
  ]
  for (const bad of malformed) {
    assert.equal(ipMatchesCidr('198.51.100.77', bad), false, `ipMatchesCidr MUST reject ${bad}`)
    assert.equal(ipMatchesCidr('2001:db8::99', bad), false, `ipMatchesCidr MUST reject IPv6 for ${bad}`)
    assert.equal(IpCidrEntrySchema.safeParse(bad).success, false, `IpCidrEntrySchema MUST reject ${bad}`)
  }

  // Uppercase IPv4-mapped IPv6 normalization + valid explicit 0.0.0.0/0 & ::/0
  assert.equal(isClientIpAllowed('::FFFF:203.0.113.42', ['203.0.113.0/24']), true)
  assert.equal(isClientIpAllowed('::FFFF:198.51.100.1', ['203.0.113.0/24']), false)
  assert.equal(isClientIpAllowed('198.51.100.1', ['0.0.0.0/0']), true)
  assert.equal(isClientIpAllowed('2001:db8::1', ['::/0']), true)
  assert.equal(IpCidrEntrySchema.safeParse('203.0.113.10/32').success, true)
  assert.equal(IpCidrEntrySchema.safeParse('2001:db8::/32').success, true)
  assert.equal(IpCidrEntrySchema.safeParse('::ffff:192.0.2.128').success, true)
})

test('P0-NET-1..4: ManagedPgProxy handles GSSENCRequest, PG17 direct TLS, SNI+options stripping, conflicting endpoint 3D000, 20-way concurrent wake storm, and 57P03', async () => {
  const pgTarget = parsePgUrl(TEST_DB_URL)
  const h = await createHardeningHarness({
    resolveBackend: async () => ({ host: pgTarget.host, port: pgTarget.port }),
  })
  const tlsCreds = generateSelfSignedCert()
  const proxy = new ManagedPgProxy({
    service: h.app.databases!,
    domain: 'db.corevelos.test',
    host: '127.0.0.1',
    port: 0,
    tls: { cert: tlsCreds.cert, key: tlsCreds.key },
    requireTls: true,
    logger: h.app.log,
  })

  try {
    const { port } = await proxy.listen()
    const created = (
      await h.app.inject({ method: 'POST', url: '/api/v1/databases', payload: { name: 'wire-harden-db' } })
    ).json<{ id: string; slug: string }>()

    // 1. Raw wire test: GSSENCRequest (80877104) -> 'N' -> SSLRequest (80877103) -> 'S' -> TLS SNI -> PG startup!
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port })
      let stage = 0
      const gssReq = Buffer.alloc(8)
      gssReq.writeInt32BE(8, 0)
      gssReq.writeInt32BE(80877104, 4)

      const sslReq = Buffer.alloc(8)
      sslReq.writeInt32BE(8, 0)
      sslReq.writeInt32BE(80877103, 4)

      sock.once('error', reject)
      sock.once('connect', () => sock.write(gssReq))
      sock.on('data', (chunk) => {
        if (stage === 0) {
          assert.equal(chunk.toString('ascii'), 'N', 'proxy must decline GSSENCRequest with N')
          stage = 1
          sock.write(sslReq)
        } else if (stage === 1) {
          assert.equal(chunk.toString('ascii'), 'S', 'proxy must accept SSLRequest after GSSENCRequest with S')
          stage = 2
          sock.removeAllListeners('data')
          const tlsSock = tls.connect({
            socket: sock,
            servername: `${created.slug}.db.corevelos.test`,
            rejectUnauthorized: false,
          })
          tlsSock.once('error', reject)
          tlsSock.once('secureConnect', () => {
            // Send startup packet with BOTH SNI and options=endpoint=<slug> (proxy MUST strip endpoint=!)
            const startup = encodeStartupPacket({
              user: pgTarget.user,
              database: pgTarget.database,
              options: `endpoint=${created.slug}`,
            })
            tlsSock.write(startup)
          })
          tlsSock.once('data', (pgFrame) => {
            // Real PG 17 responds with Authentication ('R', 0x52) — NOT ErrorResponse ('E')!
            assert.equal(pgFrame[0], 0x52, `expected PG Auth frame 'R', got: ${pgFrame.toString('utf8')}`)
            tlsSock.end()
            resolve()
          })
        }
      })
    })

    // 2. PostgreSQL 17 Direct TLS (`sslnegotiation=direct`, immediate 0x16 ClientHello over TCP)
    await new Promise<void>((resolve, reject) => {
      const tlsSock = tls.connect({
        host: '127.0.0.1',
        port,
        servername: `${created.slug}.db.corevelos.test`,
        rejectUnauthorized: false,
      })
      tlsSock.once('error', reject)
      tlsSock.once('secureConnect', () => {
        tlsSock.write(encodeStartupPacket({ user: pgTarget.user, database: pgTarget.database }))
      })
      tlsSock.once('data', (pgFrame) => {
        assert.equal(pgFrame[0], 0x52, `expected PG Auth frame 'R' over direct TLS, got: ${pgFrame.toString('utf8')}`)
        tlsSock.end()
        resolve()
      })
    })

    // 3. Real pg.Client with TLS SNI + options=endpoint=<slug> AND `-c endpoint=<slug> -c search_path=...` succeed end-to-end!
    for (const optionsStr of [
      `endpoint=${created.slug}`,
      `-c endpoint=${created.slug} -c search_path=${h.studioSchema}`,
      `-cendpoint=${created.slug} -c statement_timeout=5000`,
    ]) {
      const sniPlusOpt = new Client({
        host: '127.0.0.1',
        port,
        user: pgTarget.user,
        password: pgTarget.password,
        database: pgTarget.database,
        options: optionsStr,
        ssl: { rejectUnauthorized: false, servername: `${created.slug}.db.corevelos.test` },
      })
      await sniPlusOpt.connect()
      try {
        const q = await sniPlusOpt.query<{ v: number }>('SELECT 99::int AS v')
        assert.equal(q.rows[0]?.v, 99)
      } finally {
        await sniPlusOpt.end()
      }
    }

    // 4. Conflicting TLS SNI vs options=endpoint=<other> MUST be rejected with 3D000
    const mismatchClient = new Client({
      host: '127.0.0.1',
      port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      options: 'endpoint=different-db-slug',
      ssl: { rejectUnauthorized: false, servername: `${created.slug}.db.corevelos.test` },
    })
    await assert.rejects(
      () => mismatchClient.connect(),
      (err: Error & { code?: string }) => err.code === '3D000' && /conflicting/i.test(err.message),
    )

    // 5. Pause DB -> uppercase 'POSTGRES' probe MUST fail with 28000 WITHOUT waking
    await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/pause` })
    const superProbe = new Client({
      host: '127.0.0.1',
      port,
      user: 'POSTGRES',
      password: 'x',
      database: 'app',
      ssl: { rejectUnauthorized: false, servername: `${created.slug}.db.corevelos.test` },
    })
    await assert.rejects(
      () => superProbe.connect(),
      (err: Error & { code?: string }) => err.code === '28000' && /superuser/i.test(err.message),
    )
    const stillPaused = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(stillPaused.state, 'paused')

    // 6. 20-way concurrent TLS SNI wake storm against paused DB -> single wake + exact activeConnections=0 after close
    let resumeCount = 0
    const origResume = h.app.sandboxes.resume.bind(h.app.sandboxes)
    h.app.sandboxes.resume = async (...args) => {
      resumeCount++
      await new Promise((r) => setTimeout(r, 40))
      return origResume(...args)
    }
    const results = await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        const c = new Client({
          host: '127.0.0.1',
          port,
          user: pgTarget.user,
          password: pgTarget.password,
          database: pgTarget.database,
          ssl: { rejectUnauthorized: false, servername: `${created.slug}.db.corevelos.test` },
        })
        await c.connect()
        try {
          const r = await c.query<{ n: number }>(`SELECT ${idx + 1}::int AS n`)
          return r.rows[0]?.n
        } finally {
          await c.end()
        }
      }),
    )
    assert.equal(results.length, 20)
    assert.equal(resumeCount, 1, '20 concurrent clients hitting paused DB must trigger exactly 1 VM resume')
    await new Promise((r) => setTimeout(r, 150))
    const afterStorm = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(afterStorm.activeConnections, 0, 'activeConnections must return to 0 after storm disconnects')

    // 7. Transient state ('pausing') returns SQLSTATE 57P03 (cannot_connect_now)
    await h.schema.db.query(`UPDATE managed_databases SET state = 'pausing' WHERE id = $1`, [created.id])
    const transientClient = new Client({
      host: '127.0.0.1',
      port,
      user: pgTarget.user,
      password: pgTarget.password,
      database: pgTarget.database,
      ssl: { rejectUnauthorized: false, servername: `${created.slug}.db.corevelos.test` },
    })
    await assert.rejects(
      () => transientClient.connect(),
      (err: Error & { code?: string }) => err.code === '57P03',
    )
  } finally {
    await proxy.close()
    tlsCreds.cleanup()
    await h.close()
  }
})

test('P1-LIFE-1..5: resize atomicity, tier defaults & cold-archive update guard, duplicate restore 409, billing/audit hooks & failure cleanup', async () => {
  let failResize = false
  let failInit = false
  const recorderEvents = { created: [] as string[], paused: [] as string[], resumed: [] as string[], archived: [] as string[], deleted: [] as string[], storage: [] as number[] }
  const customPolicy: DatabasePolicy = {
    tierName: 'TrialHardened',
    maxDatabases: 5,
    maxBranchesPerDatabase: 3,
    maxCpuMilli: 4000,
    maxMemoryMib: 4096,
    maxStorageMib: 16_384,
    defaultIdlePauseSeconds: 180,
    maxIdlePauseSeconds: 600,
    allowDisableAutoPause: false,
    defaultColdArchiveSeconds: 900,
    allowPublicEndpoint: true,
    allowPointInTimeRecovery: true,
    allowBranching: true,
  }

  const h = await createHardeningHarness({
    backupConfigured: true,
    databasePolicy: customPolicy,
    recorderEvents,
    wrapExecutor: (base) => ({
      ...base,
      init: async (target, payload) => {
        if (failInit) throw new Error('Simulated init failure')
        return base.init(target, payload)
      },
      quiesce: base.quiesce.bind(base),
      reinitBranch: base.reinitBranch.bind(base),
      backup: base.backup.bind(base),
      restore: base.restore.bind(base),
      rotatePassword: base.rotatePassword.bind(base),
      resize: async (target, opts) => {
        if (failResize) throw new Error('Simulated guest resize failure')
        return (base as DatabaseExecutor).resize(target, opts)
      },
      extensions: base.extensions.bind(base),
      listTables: base.listTables.bind(base),
      getTableDetail: base.getTableDetail.bind(base),
      listTableRows: base.listTableRows.bind(base),
      insertRow: base.insertRow.bind(base),
      updateRow: base.updateRow.bind(base),
      deleteRow: base.deleteRow.bind(base),
      runQuery: base.runQuery.bind(base),
      metrics: base.metrics.bind(base),
      logs: base.logs.bind(base),
    }),
  })

  try {
    // 1. Omitting idleTimeoutSeconds & coldArchiveAfterPauseSeconds honors policy defaults (180s / 900s), NOT hardcoded 300/1800!
    const created = (
      await h.app.inject({ method: 'POST', url: '/api/v1/databases', payload: { name: 'policy-defaults-db' } })
    ).json<{ id: string; idleTimeoutSeconds: number; coldArchiveAfterPauseSeconds: number; cpuMilli: number; memoryMib: number }>()
    assert.equal(created.idleTimeoutSeconds, 180)
    assert.equal(created.coldArchiveAfterPauseSeconds, 900)
    assert.ok(recorderEvents.created.includes(created.id))

    // 2. PATCH cannot bypass cold-archive policy by setting coldArchiveAfterPauseSeconds: 0 on trial tier
    const bypassCold = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${created.id}`,
      payload: { coldArchiveAfterPauseSeconds: 0 },
    })
    assert.equal(bypassCold.statusCode, 403, bypassCold.body)

    // 3. Guest resize failure MUST NOT mutate control-plane cpuMilli/memoryMib!
    failResize = true
    const badResize = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${created.id}`,
      payload: { cpuMilli: 2000, memoryMib: 4096 },
    })
    assert.equal(badResize.statusCode, 500)
    failResize = false

    const afterFailedResize = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(afterFailedResize.cpuMilli, 1000, 'failed guest resize must leave cpuMilli unchanged')
    assert.equal(afterFailedResize.memoryMib, 2048, 'failed guest resize must leave memoryMib unchanged')

    // 4. Branch & restore BOTH fire databaseCreated billing recorder + duplicate restore targetName returns 409 (not 500)!
    const branch = (
      await h.app.inject({
        method: 'POST',
        url: `/api/v1/databases/${created.id}/branches`,
        payload: { name: 'policy-branch-1' },
      })
    ).json<{ id: string }>()
    assert.ok(recorderEvents.created.includes(branch.id), 'branch must invoke databaseCreated billing recorder')

    const bkp = (
      await h.app.inject({
        method: 'POST',
        url: `/api/v1/databases/${created.id}/backups`,
        payload: { type: 'full' },
      })
    ).json<{ id: string }>()

    const dupRestore = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/restore`,
      payload: { targetName: 'policy-branch-1', backupId: bkp.id },
    })
    assert.equal(dupRestore.statusCode, 409, 'duplicate targetName on restore must return 409 Conflict, not 500')

    const restored = (
      await h.app.inject({
        method: 'POST',
        url: `/api/v1/databases/${created.id}/restore`,
        payload: { targetName: 'policy-restored-1', backupId: bkp.id },
      })
    ).json<{ id: string }>()
    assert.ok(recorderEvents.created.includes(restored.id), 'restore must invoke databaseCreated billing recorder')

    // 5. Failed provisioning clears sandboxId=null AND update() refuses state='error' with 409!
    failInit = true
    const failedCreate = await h.app.inject({
      method: 'POST',
      url: '/api/v1/databases',
      payload: { name: 'will-fail-init' },
    })
    assert.equal(failedCreate.statusCode, 500)
    failInit = false

    const errDb = (await h.app.inject({ method: 'GET', url: '/api/v1/databases?state=error' })).json().databases[0]
    assert.ok(errDb)
    assert.equal(errDb.sandboxId, null, 'failed provisioning must clear sandboxId after killing VM')

    const patchErrDb = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${errDb.id}`,
      payload: { idleTimeoutSeconds: 300 },
    })
    assert.equal(patchErrDb.statusCode, 409, 'update() must refuse databases in state=error')

    // 6. pauseIdleById() refuses to pause when autoPause is false
    await h.schema.db.query(`UPDATE managed_databases SET auto_pause = false WHERE id = $1`, [created.id])
    const pausedNonAuto = await h.app.databases!.pauseIdleById(created.id)
    assert.equal(pausedNonAuto, false, 'pauseIdleById must never pause a database with auto_pause=false')
  } finally {
    await h.close()
  }
})

test('P2-PG-6: s3Cleanup XML decode order, HTTP 200 <Error> rejection, unsafe prefix guard & pagination', async () => {
  const cfg = {
    endpoint: 'https://r2.example.test',
    bucket: 'backups',
    region: 'auto',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    prefix: 'managed-pg/db_abc12345',
    verifyTls: true,
  }

  // 1. Unsafe prefix refused
  await assert.rejects(
    () => purgeDatabaseBackupPrefix({ ...cfg, prefix: 'managed-pg' }, 'db_abc12345'),
    /unsafe backup prefix/i,
  )

  // 2. Multi-page ListObjectsV2 + `&amp;lt;` decode order (must NOT double-unescape to `<`)
  let pageCalls = 0
  const deletedBodies: string[] = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'GET') {
      pageCalls++
      if (pageCalls === 1) {
        return new Response(
          `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;1</NextContinuationToken>` +
            `<Contents><Key>managed-pg/db_abc12345/a&amp;lt;b.zst</Key><Size>100</Size></Contents></ListBucketResult>`,
          { status: 200 },
        )
      }
      assert.ok(url.includes('continuation-token=tok%261'), `expected decoded token tok&1, got ${url}`)
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated>` +
          `<Contents><Key>managed-pg/db_abc12345/wal/0001</Key><Size>250</Size></Contents></ListBucketResult>`,
        { status: 200 },
      )
    }
    deletedBodies.push(Buffer.from(init?.body as Uint8Array).toString('utf8'))
    return new Response('<DeleteResult></DeleteResult>', { status: 200 })
  }) as typeof fetch

  const measured = await measureDatabaseBackupPrefixBytes(cfg, 'db_abc12345', mockFetch)
  assert.equal(measured.objectCount, 2)
  assert.equal(measured.totalBytes, 350)
  assert.equal(measured.truncated, false)

  pageCalls = 0
  const purged = await purgeDatabaseBackupPrefix(cfg, 'db_abc12345', mockFetch)
  assert.equal(purged.deletedCount, 2)
  assert.equal(purged.truncated, false)
  // Key `a&lt;b.zst` must be XML-escaped back as `a&amp;lt;b.zst`, NOT `a&lt;b.zst`!
  assert.ok(deletedBodies[0]?.includes('a&amp;lt;b.zst'), `double-unescape bug detected: ${deletedBodies[0]}`)

  // 3. HTTP 200 DeleteObjects with <Error> MUST throw!
  const partialErrorFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET') {
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>managed-pg/db_abc12345/x</Key><Size>10</Size></Contents></ListBucketResult>`,
        { status: 200 },
      )
    }
    return new Response(
      `<DeleteResult><Error><Key>managed-pg/db_abc12345/x</Key><Code>AccessDenied</Code></Error></DeleteResult>`,
      { status: 200 },
    )
  }) as typeof fetch
  await assert.rejects(
    () => purgeDatabaseBackupPrefix(cfg, 'db_abc12345', partialErrorFetch),
    /AccessDenied/,
  )
})

test('Round-2 Security: repeated GSSENCRequest cannot bypass requireTls, and scanner/unconfigured-TLS traffic fails safely', async () => {
  const pgTarget = parsePgUrl(TEST_DB_URL)
  const h = await createHardeningHarness({
    resolveBackend: async () => ({ host: pgTarget.host, port: pgTarget.port }),
  })
  const tlsCreds = generateSelfSignedCert()
  const tlsProxy = new ManagedPgProxy({
    service: h.app.databases!,
    domain: 'db.corevelos.test',
    host: '127.0.0.1',
    port: 0,
    tls: { cert: tlsCreds.cert, key: tlsCreds.key },
    requireTls: true,
    logger: h.app.log,
  })
  const plainProxy = new ManagedPgProxy({
    service: h.app.databases!,
    domain: 'db.corevelos.test',
    host: '127.0.0.1',
    port: 0,
    requireTls: false,
    logger: h.app.log,
  })

  try {
    const { port: tlsPort } = await tlsProxy.listen()
    const { port: plainPort } = await plainProxy.listen()

    // 1. Sending repeated GSSENCRequest packets to requireTls:true proxy MUST return FATAL 28000, NEVER allow plaintext StartupMessage
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: tlsPort })
      const gss = Buffer.alloc(8)
      gss.writeInt32BE(8, 0)
      gss.writeInt32BE(80877104, 4)
      let gotN = false
      const chunks: Buffer[] = []
      sock.once('error', reject)
      sock.once('connect', () => sock.write(gss))
      sock.on('data', (chunk) => {
        if (!gotN) {
          assert.equal(chunk.toString('ascii'), 'N')
          gotN = true
          // Attempt 2nd GSSENCRequest + plaintext startup to try to exhaust loop and bypass requireTls
          sock.write(Buffer.concat([gss, gss, gss]))
        } else {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        }
      })
      sock.once('close', () => {
        const combined = Buffer.concat(chunks)
        assert.equal(combined[0], 0x45, 'proxy must send PG ErrorResponse E when requireTls is bypassed')
        assert.ok(combined.toString('utf8').includes('28000'), `expected SQLSTATE 28000, got: ${combined.toString('utf8')}`)
        resolve()
      })
    })

    // 2. Slowloris HTTP scanner hitting port 5432 that NEVER drains response or sends FIN
    //    must still be evicted from server activeSockets within ~1s (preventing FD/maxConnections DoS)
    {
      const scanner = net.createConnection({ host: '127.0.0.1', port: tlsPort })
      scanner.on('error', () => {})
      await new Promise<void>((resolve) => scanner.once('connect', resolve))
      scanner.write('GET / HTTP/1.1\r\nHost: evil\r\n\r\n')
      // Deliberately do NOT read or close `scanner` — verify server reclaims its socket anyway
      const deadline = Date.now() + 3_000
      while (tlsProxy.activeConnectionCount > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(
        tlsProxy.activeConnectionCount,
        0,
        'server must evict half-closed Slowloris scanner socket after error flush grace period',
      )
      scanner.destroy()
    }

    // 3. Direct TLS ClientHello (0x16) against proxy WITHOUT TLS configured closes cleanly without emitting plaintext PG frame
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: plainPort })
      const received: Buffer[] = []
      sock.on('error', () => {})
      sock.once('connect', () => sock.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00])))
      sock.on('data', (d) => received.push(typeof d === 'string' ? Buffer.from(d) : d))
      sock.once('close', () => {
        assert.equal(Buffer.concat(received).length, 0, 'unconfigured TLS proxy must not send plaintext PG error over 0x16 ClientHello')
        resolve()
      })
    })

    // 4. Client disconnecting mid-wake MUST NOT leak active_connections (+1) or stall auto-pause
    let resolveWake!: () => void
    let wakeStarted!: () => void
    const wakeStartedPromise = new Promise<void>((r) => {
      wakeStarted = r
    })
    const deltas: Array<1 | -1> = []
    const slowWakeProxy = new ManagedPgProxy({
      service: {
        async resolveProxyConnection() {
          wakeStarted()
          await new Promise<void>((r) => {
            resolveWake = r
          })
          return {
            databaseId: 'db_disconnect_mid_wake',
            endpoint: { host: '127.0.0.1', port: 5432 },
            wokeMs: 50,
          }
        },
        async recordProxyConnectionDelta(_id, delta) {
          deltas.push(delta)
        },
      },
      domain: 'db.corevelos.test',
      host: '127.0.0.1',
      port: 0,
      requireTls: false,
      logger: h.app.log,
    })
    try {
      const { port: slowPort } = await slowWakeProxy.listen()
      const sock = net.createConnection({ host: '127.0.0.1', port: slowPort })
      sock.on('error', () => {})
      await new Promise<void>((resolve) => sock.once('connect', resolve))
      // Send a minimal PG v3 StartupMessage with options=endpoint=demo-db
      const pairs = Buffer.from('user\0postgres\0database\0postgres\0options\0endpoint=demo-db\0\0', 'utf8')
      const pkt = Buffer.alloc(8 + pairs.length)
      pkt.writeInt32BE(pkt.length, 0)
      pkt.writeInt32BE(196608, 4)
      pairs.copy(pkt, 8)
      sock.write(pkt)
      await wakeStartedPromise
      // Client aborts connection BEFORE wake finishes
      sock.destroy()
      await new Promise((r) => setTimeout(r, 30))
      resolveWake()
      await new Promise((r) => setTimeout(r, 80))
      const netDelta = deltas.reduce((acc, d) => acc + d, 0)
      assert.equal(netDelta, 0, `mid-wake client disconnect must not leak active_connections (deltas=${JSON.stringify(deltas)})`)
    } finally {
      await slowWakeProxy.close()
    }
  } finally {
    await tlsProxy.close()
    await plainProxy.close()
    tlsCreds.cleanup()
    await h.close()
  }
})

test('Round-2 Concurrency: concurrent delete during archive rehydration reaps newly booted VM; parallel duplicate creates return 1x201 + 4x409', async () => {
  const recorderEvents = { created: [] as string[], paused: [] as string[], resumed: [] as string[], archived: [] as string[], deleted: [] as string[], storage: [] as number[] }
  let gateRestore = false
  let releaseRestore!: () => void
  let restoreEntered!: () => void
  const restoreEnteredPromise = new Promise<void>((r) => {
    restoreEntered = r
  })

  const h = await createHardeningHarness({
    backupConfigured: true,
    recorderEvents,
    wrapExecutor: (base) => ({
      ...base,
      init: base.init.bind(base),
      quiesce: base.quiesce.bind(base),
      reinitBranch: base.reinitBranch.bind(base),
      backup: base.backup.bind(base),
      restore: async (target, opts) => {
        if (gateRestore) {
          restoreEntered()
          await new Promise<void>((r) => {
            releaseRestore = r
          })
        }
        return base.restore(target, opts)
      },
      rotatePassword: base.rotatePassword.bind(base),
      resize: base.resize.bind(base),
      extensions: base.extensions.bind(base),
      listTables: base.listTables.bind(base),
      getTableDetail: base.getTableDetail.bind(base),
      listTableRows: base.listTableRows.bind(base),
      insertRow: base.insertRow.bind(base),
      updateRow: base.updateRow.bind(base),
      deleteRow: base.deleteRow.bind(base),
      runQuery: base.runQuery.bind(base),
      metrics: base.metrics.bind(base),
      logs: base.logs.bind(base),
    }),
  })

  try {
    // 1. 5 parallel duplicate creates with identical name -> exactly 1x201 and 4x409 (zero 500s!)
    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        h.app.inject({ method: 'POST', url: '/api/v1/databases', payload: { name: 'race-dup-db' } }),
      ),
    )
    const statuses = burst.map((r) => r.statusCode).sort((a, b) => a - b)
    assert.deepEqual(statuses, [201, 409, 409, 409, 409], `expected 1x201 + 4x409, got ${JSON.stringify(statuses)}`)
    const db = burst.find((r) => r.statusCode === 201)!.json<{ id: string }>()

    // 2. Archive DB, start rehydration, and DELETE while restore is mid-flight -> newly booted VM MUST be reaped!
    const arch = await h.app.inject({ method: 'POST', url: `/api/v1/databases/${db.id}/archive` })
    assert.equal(arch.statusCode, 200, arch.body)
    assert.equal(h.driver.sandboxes.size, 0, 'archived DB must have 0 live VMs')

    gateRestore = true
    const wakePromise = h.app.inject({ method: 'POST', url: `/api/v1/databases/${db.id}/resume` })
    await restoreEnteredPromise
    assert.equal(h.driver.sandboxes.size, 1, 'rehydration booted 1 fresh VM')

    // User deletes DB mid-rehydration!
    const delRes = await h.app.inject({ method: 'DELETE', url: `/api/v1/databases/${db.id}` })
    assert.equal(delRes.statusCode, 200, delRes.body)

    // Now let restore finish -> wakeInternal must see row deleted, reap the fresh VM, return 404, and NOT fire databaseResumed!
    releaseRestore()
    const wakeRes = await wakePromise
    assert.equal(wakeRes.statusCode, 404, wakeRes.body)
    assert.equal(h.driver.sandboxes.size, 0, 'concurrently deleted rehydrating DB must leave 0 leaked VMs')
    assert.equal(recorderEvents.resumed.length, 0, 'must not emit zombie databaseResumed for deleted DB')
  } finally {
    await h.close()
  }
})

test('Round-2 PG17 Deep Data & Crypto: complex PG types, composite PK CRUD, statement_timeout 57014, maxRows cap, paused non-wake metrics, and AES-GCM password confidentiality', async () => {
  const h = await createHardeningHarness()
  try {
    const created = (
      await h.app.inject({ method: 'POST', url: '/api/v1/databases', payload: { name: 'pg17-types-db' } })
    ).json<{ id: string; connection: { password: string } }>()

    // 1. Verify password is encrypted at rest in managed_databases (plaintext NEVER stored in DB row)
    const rawRow = (
      await h.schema.db.query<{ password_ciphertext: Buffer; password_iv: Buffer; password_tag: Buffer }>(
        `SELECT password_ciphertext, password_iv, password_tag FROM managed_databases WHERE id = $1`,
        [created.id],
      )
    ).rows[0]!
    assert.equal(rawRow.password_iv.length, 12)
    assert.equal(rawRow.password_tag.length, 16)
    assert.ok(!rawRow.password_ciphertext.toString('utf8').includes(created.connection.password))

    // 2. Complex PG 17 types + composite PK + view + SQLi text payloads
    const ddl = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/studio/query`,
      payload: {
        sql: `
          CREATE TABLE rich_items (
            tenant_id TEXT NOT NULL,
            item_id INT NOT NULL,
            big_num BIGINT NOT NULL,
            amount NUMERIC(20, 6) NOT NULL,
            meta JSONB NOT NULL,
            raw_bytes BYTEA NOT NULL,
            tags TEXT[] NOT NULL,
            active BOOLEAN NOT NULL DEFAULT true,
            note TEXT,
            PRIMARY KEY (tenant_id, item_id)
          );
          CREATE VIEW active_rich_items AS SELECT tenant_id, item_id, amount FROM rich_items WHERE active;
        `,
      },
    })
    assert.equal(ddl.statusCode, 200, ddl.body)

    const insertSql = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/studio/query`,
      payload: {
        sql: `
          INSERT INTO rich_items (tenant_id, item_id, big_num, amount, meta, raw_bytes, tags, note)
          VALUES ('t1', 1, 9007199254740993, 12345678901234.567890, '{"nested":{"k":[1,2]}}'::jsonb, E'\\\\xdeadbeef', ARRAY['α','🚀'], '''; DROP TABLE rich_items; --')
          RETURNING tenant_id, item_id, big_num, amount, meta, raw_bytes, tags, note;
        `,
      },
    })
    assert.equal(insertSql.statusCode, 200, insertSql.body)
    const row = insertSql.json().rows[0]
    assert.equal(String(row.big_num), '9007199254740993')
    assert.equal(String(row.amount), '12345678901234.567890')
    assert.deepEqual(row.meta, { nested: { k: [1, 2] } })
    assert.equal(row.raw_bytes, '\\xdeadbeef', 'bytea must serialize as hex string \\xdeadbeef')
    assert.deepEqual(row.tags, ['α', '🚀'])
    assert.equal(row.note, "'; DROP TABLE rich_items; --")

    // 3. Composite PK inspection + update + delete via Studio Table CRUD
    const tblDetail = (
      await h.app.inject({
        method: 'GET',
        url: `/api/v1/databases/${created.id}/studio/tables/rich_items?schema=${h.studioSchema}`,
      })
    ).json()
    assert.deepEqual(tblDetail.primaryKeyColumns, ['tenant_id', 'item_id'])

    const upd = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/databases/${created.id}/studio/tables/rich_items/rows`,
      payload: {
        schema: h.studioSchema,
        primaryKey: { tenant_id: 't1', item_id: 1 },
        values: { note: 'updated-safely', active: false },
      },
    })
    assert.equal(upd.statusCode, 200, upd.body)
    assert.equal(upd.json().affectedRows, 1)
    assert.equal(upd.json().row.raw_bytes, '\\xdeadbeef')

    const tablesList = (
      await h.app.inject({
        method: 'GET',
        url: `/api/v1/databases/${created.id}/studio/tables?schema=${h.studioSchema}`,
      })
    ).json()
    assert.ok(tablesList.tables.some((t: { name: string; kind: string }) => t.name === 'active_rich_items' && t.kind === 'view'))

    // 4. statement_timeout enforcement (`pg_sleep(5)` aborted at 500ms with 57014, pool remains healthy afterwards)
    const t0 = performance.now()
    const slow = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/studio/query`,
      payload: { sql: 'SELECT pg_sleep(5)', readOnly: true, timeoutMs: 500 },
    })
    const elapsedMs = performance.now() - t0
    assert.equal(slow.statusCode, 400, slow.body)
    assert.equal(slow.json().error.details?.pgCode, '57014')
    assert.ok(elapsedMs < 3_000, `statement_timeout should cancel promptly, took ${elapsedMs}ms`)

    // 5. maxRows truncation works cleanly & connection pool is NOT poisoned after timeout
    const capped = await h.app.inject({
      method: 'POST',
      url: `/api/v1/databases/${created.id}/studio/query`,
      payload: { sql: 'SELECT generate_series(1, 200) AS n', readOnly: true, maxRows: 25 },
    })
    assert.equal(capped.statusCode, 200, capped.body)
    assert.equal(capped.json().rowCount, 25)
    assert.equal(capped.json().rows.length, 25)
    assert.equal(capped.json().truncated, true)

    // 6. getMetrics() & getLogs() on paused DB MUST NOT wake it!
    await h.app.inject({ method: 'POST', url: `/api/v1/databases/${created.id}/pause` })
    const pausedMetrics = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}/metrics` })).json()
    assert.equal(pausedMetrics.state, 'paused')
    assert.equal(pausedMetrics.activeConnections, 0)
    const pausedLogs = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}/logs` })).json()
    assert.deepEqual(pausedLogs.lines, [])
    const stillPaused = (await h.app.inject({ method: 'GET', url: `/api/v1/databases/${created.id}` })).json()
    assert.equal(stillPaused.state, 'paused', 'metrics/logs must never wake a paused database')
  } finally {
    await h.close()
  }
})

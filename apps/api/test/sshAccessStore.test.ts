import assert from 'node:assert/strict'
import { test } from 'node:test'

import { MemorySshAccessStore, PgSshAccessStore, type InsertSshAccessInput } from '@corevelos/control-plane/ssh/store.js'

import { createOssSchemaDb } from '../src/migrate.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function keyGrant(overrides: Partial<InsertSshAccessInput> & { id: string; sandboxId: string; fingerprint: string }): InsertSshAccessInput {
  const now = Date.now()
  return {
    ownerSub: 'user_test',
    organizationId: null,
    projectId: 'proj_test',
    kind: 'key',
    tokenHash: null,
    publicKey: 'ssh-ed25519 AAAA test',
    label: 'test-key',
    username: 'corevelos',
    createdAt: now,
    expiresAt: null,
    ...overrides,
  }
}

test('memory SSH store serializes per-sandbox mutations and handles username/expired grants', async () => {
  const store = new MemorySshAccessStore()
  const now = Date.now()
  await store.insert(keyGrant({ id: 'sshkey_a', sandboxId: 'sbx', fingerprint: 'SHA256:A', username: 'corevelos' }))
  const stored = await store.getById('sshkey_a')
  assert.equal(stored?.username, 'corevelos')

  // Duplicate active key fingerprint is refused like the Postgres unique index.
  await assert.rejects(
    () => store.insert(keyGrant({ id: 'sshkey_dup', sandboxId: 'sbx', fingerprint: 'SHA256:A' })),
    (error: unknown) => (error as { code?: string }).code === '23505',
  )

  // An expired-but-unrevoked row is released so the same key can be re-added.
  await store.insert(
    keyGrant({ id: 'sshkey_exp', sandboxId: 'sbx', fingerprint: 'SHA256:B', username: 'legacyuser', expiresAt: now - 1000 }),
  )
  const expired = await store.revokeExpiredKeyGrants('sbx', 'SHA256:B', now)
  assert.deepEqual(expired, [{ id: 'sshkey_exp', username: 'legacyuser' }])
  assert.notEqual((await store.getById('sshkey_exp'))?.revokedAt, null)
  await store.insert(keyGrant({ id: 'sshkey_new', sandboxId: 'sbx', fingerprint: 'SHA256:B', username: 'newuser' }))
  assert.equal((await store.getById('sshkey_new'))?.username, 'newuser')

  let active = 0
  let max = 0
  const order: string[] = []
  await Promise.all(
    [1, 2, 3, 4].map((i) =>
      store.withSandboxLock('sbx-lock', async () => {
        active += 1
        max = Math.max(max, active)
        order.push(`start-${i}`)
        await new Promise((resolve) => setTimeout(resolve, 15))
        order.push(`end-${i}`)
        active -= 1
      }),
    ),
  )
  assert.equal(max, 1)
  for (let i = 0; i < order.length; i += 2) {
    assert.equal(order[i]!.startsWith('start-'), true)
    assert.equal(order[i + 1]!.startsWith('end-'), true)
    assert.equal(order[i]!.slice(6), order[i + 1]!.slice(4))
  }
})

test('Postgres SSH store persists username, leases cross-instance locks, and enforces active-key uniqueness', { timeout: 30_000 }, async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const storeA = new PgSshAccessStore({ db: schema.db })
    const storeB = new PgSshAccessStore({ db: schema.db })
    const now = Date.now()

    await storeA.insert(keyGrant({ id: 'sshkey_pg', sandboxId: 'sbx-pg', fingerprint: 'SHA256:PG', username: 'corevelos' }))
    const stored = await storeB.getById('sshkey_pg')
    assert.equal(stored?.username, 'corevelos')
    await assert.rejects(
      () => storeB.insert(keyGrant({ id: 'sshkey_pg_dup', sandboxId: 'sbx-pg', fingerprint: 'SHA256:PG' })),
      (error: unknown) => (error as { code?: string }).code === '23505',
    )

    // Unique active-key index: expired rows must be revoked before replacement.
    await storeA.insert(
      keyGrant({ id: 'sshkey_pg_exp', sandboxId: 'sbx-pg', fingerprint: 'SHA256:EXP', username: 'legacy', expiresAt: now - 1000 }),
    )
    const revoked = await storeB.revokeExpiredKeyGrants('sbx-pg', 'SHA256:EXP', now)
    assert.deepEqual(revoked, [{ id: 'sshkey_pg_exp', username: 'legacy' }])
    await storeA.insert(keyGrant({ id: 'sshkey_pg_new', sandboxId: 'sbx-pg', fingerprint: 'SHA256:EXP', username: 'new' }))
    assert.equal((await storeA.getById('sshkey_pg_new'))?.username, 'new')

    // Two store instances model two API replicas sharing only Postgres: the
    // lease row must serialize them without pinning a connection.
    let active = 0
    let max = 0
    const tasks = [storeA, storeB, storeA, storeB].map((store) =>
      store.withSandboxLock('sbx-lock', async () => {
        active += 1
        max = Math.max(max, active)
        await new Promise((resolve) => setTimeout(resolve, 35))
        active -= 1
      }),
    )
    await Promise.all(tasks)
    assert.equal(max, 1, 'at most one replica may hold the sandbox SSH lease at once')

    // Stale lease recovery and release on thrown work.
    await schema.db.query(
      `INSERT INTO sandbox_ssh_locks (sandbox_id, lock_token, expires_at) VALUES ('sbx-stale', 'dead', 1)`,
    )
    assert.equal(await storeA.withSandboxLock('sbx-stale', async () => 'recovered'), 'recovered')
    await assert.rejects(() => storeA.withSandboxLock('sbx-err', async () => { throw new Error('boom') }))
    assert.equal(await storeB.withSandboxLock('sbx-err', async () => 'free'), 'free')
    const locks = await schema.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sandbox_ssh_locks`)
    assert.equal(locks.rows[0]?.n, 0, 'leases are released after work and errors')
  } finally {
    await schema.drop()
  }
})

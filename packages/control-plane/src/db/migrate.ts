/**
 * Multi-directory migration runner + test-isolation schema factory.
 *
 * ── Layered Migrations ────────────────────────────────────────────────────────
 * Supports independent core (`migrations/core/`), Cloud (`migrations/cloud/`),
 * and OSS-shell migration directories without filename collisions:
 *
 * - Default Cloud mode (when `migrationDirs` is omitted):
 *   Loads the frozen historical chain `migrations/0001..0070_*.sql` PLUS all
 *   timestamped (`YYYYMMDDHHMMSS_*.sql`) migrations from `migrations/core/` and
 *   `migrations/cloud/`, deterministically ordered so existing production DBs,
 *   fresh Cloud DBs, and logical backup/restore share the exact same
 *   `schema_migrations` row count.
 * - Explicit multi-directory mode (e.g. OSS self-host `[coreDir, ossDir]` or
 *   baseline parity verification `[coreDir, cloudDir]`):
 *   Loads ALL `.sql` files across the provided directories, ordering `0000_*`
 *   baselines in directory order (`core` before `cloud`/`oss`) followed by all
 *   chronological timestamped migrations sorted by filename.
 *
 * This module deliberately does NOT import `config.ts`.
 */
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

import { PgPoolDb, type Db, type Queryable } from './pool.js'

/** Core control-plane migrations (`0000_core_baseline.sql` + `YYYYMMDDHHMMSS_core_*.sql`). */
export const CORE_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))

const MIGRATION_LOCK_KEY = 0x436f7265
const BASELINE_RE = /^0000_.*\.sql$/
const TIMESTAMPED_RE = /^\d{14}_.*\.sql$/

export interface Migration {
  name: string
  sql: string
}

export interface MigrationOptions {
  /**
   * Explicit ordered list of migration directories (e.g. `[CORE_MIGRATIONS_DIR, ossDir]`
   * for OSS or `[CORE_MIGRATIONS_DIR, cloudDir]` for baseline parity mode).
   */
  migrationDirs?: readonly string[]
  /** Optional legacy sequential migrations directory (`0001..0070`) used by Cloud upgrades. */
  legacyDir?: string
  /** Optional override for core timestamped migrations directory (defaults to `CORE_MIGRATIONS_DIR`). */
  coreDir?: string
  /** Optional Cloud timestamped migrations directory (merged chronologically with `coreDir`). */
  cloudDir?: string
}

async function readSqlFiles(dir: string, filter?: (name: string) => boolean): Promise<Migration[]> {
  if (!existsSync(dir)) return []
  const entries = await readdir(dir)
  const files = entries
    .filter((f) => f.endsWith('.sql') && (filter ? filter(f) : true))
    .sort()
  const out: Migration[] = []
  for (const name of files) {
    const sql = await readFile(join(dir, name), 'utf8')
    out.push({ name, sql })
  }
  return out
}

/**
 * Loads and deterministically orders all migration files for the active deployment.
 * Throws immediately if two directories declare the same migration filename.
 */
export async function loadMigrations(options: MigrationOptions = {}): Promise<Migration[]> {
  const seen = new Set<string>()
  const addUnique = (target: Migration[], list: readonly Migration[]) => {
    for (const item of list) {
      if (seen.has(item.name)) {
        throw new Error(`Duplicate migration filename across migration directories: ${item.name}`)
      }
      seen.add(item.name)
      target.push(item)
    }
  }

  const dirs = options.migrationDirs ?? (options.legacyDir === undefined ? [options.coreDir ?? CORE_MIGRATIONS_DIR] : undefined)
  if (dirs !== undefined) {
    const baselines: Migration[] = []
    const incremental: Migration[] = []
    for (const dir of dirs) {
      const files = await readSqlFiles(dir)
      for (const file of files) {
        if (BASELINE_RE.test(file.name)) {
          addUnique(baselines, [file])
        } else {
          addUnique(incremental, [file])
        }
      }
    }
    incremental.sort((a, b) => a.name.localeCompare(b.name))
    return [...baselines, ...incremental]
  }

  // Legacy sequential composition: historical sequential files followed by
  // chronological timestamped migrations from core and cloud directories.
  const legacy = await readSqlFiles(options.legacyDir!, (name) => !BASELINE_RE.test(name))
  const coreTimestamped = await readSqlFiles(options.coreDir ?? CORE_MIGRATIONS_DIR, (name) => TIMESTAMPED_RE.test(name))
  const cloudTimestamped = options.cloudDir
    ? await readSqlFiles(options.cloudDir, (name) => TIMESTAMPED_RE.test(name))
    : []

  const ordered: Migration[] = []
  addUnique(ordered, legacy)
  const timestamped: Migration[] = []
  addUnique(timestamped, coreTimestamped)
  addUnique(timestamped, cloudTimestamped)
  timestamped.sort((a, b) => a.name.localeCompare(b.name))
  ordered.push(...timestamped)
  return ordered
}

/** Read-only boot gate. Application processes never apply deployment DDL themselves. */
export async function assertMigrationsCurrent(
  db: Queryable,
  options: MigrationOptions = {},
): Promise<void> {
  const initialized = await db.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = 'schema_migrations') AS present`,
  )
  const instruction = 'Run the API migration command with the same DATABASE_URL and DATABASE_SCHEMA before starting the API (pnpm --filter @corevelos/api run migrate).'
  if (!initialized.rows[0]?.present) throw new Error(`Database schema is not initialized. ${instruction}`)
  const applied = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map(row => row.name))
  const pending = (await loadMigrations(options)).filter(migration => !applied.has(migration.name)).map(migration => migration.name)
  if (pending.length > 0) throw new Error(`Database migrations are pending: ${pending.join(', ')}. ${instruction}`)
}

/**
 * Applies every pending migration into whatever schema the `db` is pinned to.
 * Idempotent and concurrency-safe: already-applied files are skipped, and the
 * advisory lock serializes concurrent runners.
 */
export async function runMigrations(
  db: Db,
  options: MigrationOptions & { log?: (message: string) => void } = {},
): Promise<{ applied: string[] }> {
  const migrations = await loadMigrations(options)
  const log = options.log ?? (() => {})
  return db.withTransaction(async (tx: Queryable) => {
    await tx.query('SELECT pg_advisory_xact_lock($1, hashtext(current_schema()))', [MIGRATION_LOCK_KEY])
    await tx.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name       TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    )
    const done = await tx.query<{ name: string }>('SELECT name FROM schema_migrations')
    const already = new Set(done.rows.map((r) => r.name))
    const pending = migrations.filter(migration => !already.has(migration.name))
    const applied = pending.map(migration => migration.name)
    if (pending.length > 0) {
      for (const migration of pending) log(`applying ${migration.name}`)
      await tx.query(pending.map(migration => migration.sql).join('\n;\n'))
      await tx.query('INSERT INTO schema_migrations (name) SELECT unnest($1::text[])', [applied])
    }
    return { applied }
  })
}

function uniqueSchemaName(): string {
  return `test_${randomUUID().replace(/-/g, '')}`
}

export interface SchemaDb {
  /** The migrated, schema-pinned handle the stores run against. */
  db: PgPoolDb
  /** The generated schema name (for diagnostics). */
  schema: string
  /** Drops the schema and drains both pools. Idempotent-safe to call once. */
  drop(): Promise<void>
}

/**
 * Mints a fresh schema, runs every migration into it, and returns a `Db` bound to
 * it. Supports explicit `migrationDirs` so tests can exercise pure OSS schemas,
 * Cloud baseline schemas, or the default legacy+timestamped chain.
 */
export async function createSchemaDb(
  options?: MigrationOptions & { connectionString?: string; max?: number },
): Promise<SchemaDb> {
  const connectionString =
    options?.connectionString ?? process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'
  const schema = uniqueSchemaName()

  const admin = new PgPoolDb({ connectionString, schema: 'public', max: 1,
    connectionTimeoutMs: 15_000, queryTimeoutMs: 120_000,
    statementTimeoutMs: 90_000, lockTimeoutMs: 60_000 })
  try { await admin.query(`CREATE SCHEMA ${schema}`) }
  catch (error) { await admin.end(); throw error }

  const setup = new PgPoolDb({ connectionString, schema, max: 1,
    connectionTimeoutMs: 15_000, queryTimeoutMs: 120_000,
    statementTimeoutMs: 90_000, lockTimeoutMs: 60_000 })
  try {
    await runMigrations(setup, options ?? {})
  } catch (error) {
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) }
    finally { await admin.end() }
    throw error
  } finally { await setup.end() }
  const db = new PgPoolDb({ connectionString, schema, max: options?.max ?? 4 })

  return {
    db,
    schema,
    drop: async () => {
      try {
        await db.end()
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally { await admin.end() }
    },
  }
}

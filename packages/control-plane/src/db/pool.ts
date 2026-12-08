/**
 * The process's PostgreSQL access seam.
 *
 * One `pg.Pool` per process, wrapped in a deliberately narrow `Db` interface so
 * the stores above it can neither reach for a raw client nor forget to release
 * one. `node:sqlite` was synchronous; Postgres is not, so every store method is
 * a `Promise` — the billing `LedgerStore` port already promised this shape, and
 * the other six stores are brought up to it.
 *
 * The pool is NOT opened at module load. Like the rest of `config.ts`'s
 * discipline, a connection is made on first use, never merely because the
 * process started — a route-only test that touches no store opens no socket.
 *
 * ── Test isolation ──────────────────────────────────────────────────────────
 * `node:sqlite`'s `:memory:` gave every store instance a private, empty
 * database. The Postgres equivalent is a private **schema**: `createSchemaDb`
 * mints a uniquely named schema, runs every migration into it, and hands back a
 * `Db` whose `search_path` points at it. `drop()` removes it. `node --test`
 * runs test files as parallel processes and builds many harnesses per file, so
 * one schema per harness reproduces the old per-instance isolation exactly — no
 * table-name collides across the seven stores, so a schema holds them all.
 */
import { Pool } from 'pg'
import type { PoolClient, QueryResultRow } from 'pg'
import { databaseOperation, DatabaseUnavailableError } from './availability.js'
import { measureSql } from '../requestContext.js'

/** A thing queries can run against — the pool itself, or a transaction's client. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number }>
}

export interface Db extends Queryable {
  /**
   * Runs `fn` inside a single transaction on one dedicated client: `BEGIN`,
   * then `COMMIT` on resolve or `ROLLBACK` on throw. The client is released
   * either way. This is the `BEGIN IMMEDIATE` replacement — Postgres takes row
   * locks as they are touched, so no up-front lock mode is needed.
   */
  withTransaction<T>(fn: (tx: Queryable) => Promise<T>, options?: TransactionOptions): Promise<T>
  /** Drains the pool. Called from the app's `onClose`. */
  end(): Promise<void>
}

/** Explicit budgets for bounded bulk work; ordinary operations retain defaults. */
export interface TransactionOptions {
  statementTimeoutMs: number
  queryTimeoutMs: number
}

export interface PgDbOptions {
  connectionString: string
  /** Schema to pin `search_path` to (plus `public` for extensions). Default `public`. */
  schema?: string
  /** Pool ceiling. Small for a per-schema test Db; larger for the shared app pool. */
  max?: number
  connectionTimeoutMs?: number
  queryTimeoutMs?: number
  statementTimeoutMs?: number
  lockTimeoutMs?: number
  onError?: (error: Error) => void
  /** Explicit opt-in for a transaction pooler. */
  transactionPooling?: boolean
}

/** Schema identifiers we generate/accept are simple; reject anything that isn't. */
function assertSafeSchema(schema: string): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`unsafe schema name: ${JSON.stringify(schema)}`)
  }
}

export class PgPoolDb implements Db {
  private readonly pool: Pool
  private ended = false
  readonly schema: string
  private readonly transactionPooling: boolean
  private readonly transactionSettings: string

  constructor(options: PgDbOptions) {
    this.schema = options.schema ?? 'public'
    assertSafeSchema(this.schema)
    this.transactionPooling = options.transactionPooling ?? false
    const statementTimeout = options.statementTimeoutMs ?? 10_000
    const lockTimeout = options.lockTimeoutMs ?? 5_000
    for (const timeout of [statementTimeout, lockTimeout]) {
      if (!Number.isSafeInteger(timeout) || timeout < 0) throw new Error('Invalid database timeout')
    }
    // PgBouncer assigns a backend for one transaction. Session/startup settings
    // cannot pin a schema there. SET LOCAL resets at COMMIT/ROLLBACK, and unlike
    // SELECT set_config it still permits callers to SET TRANSACTION isolation.
    this.transactionSettings = `SET LOCAL search_path TO "${this.schema}", public;
      SET LOCAL statement_timeout TO ${statementTimeout};
      SET LOCAL lock_timeout TO ${lockTimeout};
      SET LOCAL idle_in_transaction_session_timeout TO 30000`
    this.pool = new Pool({
      connectionString: options.connectionString,
      // Independent queries on a checked-out transaction can share the wire.
      // Execution order, parameter binding and transaction locks stay in pg.
      pipeline: true,
      max: options.max ?? 10,
      // Retain warm connections across provisioning phases on remote databases.
      // pg's 10s default otherwise expires them during a single slow boot.
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
      query_timeout: options.queryTimeoutMs ?? 15_000,
      keepAlive: true,
      // libpq applies `options` at connection establishment, before any query
      // runs — so a pooled connection can never leak the wrong schema the way a
      // fire-and-forget `SET search_path` on the pool's `connect` event can.
      // `public` stays on the path so extension functions resolve.
      ...(this.transactionPooling ? {} : {
        options: `-c search_path=${this.schema},public -c statement_timeout=${statementTimeout} -c lock_timeout=${lockTimeout} -c idle_in_transaction_session_timeout=30000`,
      }),
    })
    // Idle socket failures are normal during a database restart. Report them
    // without letting EventEmitter turn a recoverable pool fault into a crash.
    this.pool.on('error', (error: Error) => options.onError?.(error))
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number }> {
    if (this.transactionPooling) return this.withTransaction(tx => tx.query<R>(text, params))
    const result = await measureSql(() => databaseOperation(() => this.pool.query<R>(text, params as unknown[] | undefined)))
    return { rows: result.rows, rowCount: result.rowCount ?? 0 }
  }

  async withTransaction<T>(fn: (tx: Queryable) => Promise<T>, options?: TransactionOptions): Promise<T> {
    if (options && (!Number.isSafeInteger(options.statementTimeoutMs) ||
        !Number.isSafeInteger(options.queryTimeoutMs) || options.statementTimeoutMs <= 0 ||
        options.queryTimeoutMs <= options.statementTimeoutMs || options.queryTimeoutMs > 120_000)) {
      throw new Error('Invalid bulk transaction timeout')
    }
    const client: PoolClient = await databaseOperation(() => this.pool.connect())
    let discard = false
    let connectionError: Error | undefined
    const onClientError = (error: Error) => { connectionError ??= error; discard = true }
    // A checked-out client can lose its wire while a callback is awaiting a
    // provider/native call. Handle that event and discard the wire rather than
    // allowing EventEmitter to crash the process.
    client.on('error', onClientError)
    try {
      await measureSql(() => databaseOperation(() => client.query(this.transactionPooling
        ? `BEGIN; ${this.transactionSettings}` : 'BEGIN')))
      if (options) await databaseOperation(() => client.query(`SET LOCAL statement_timeout TO ${options.statementTimeoutMs}`))
      const tx: Queryable = {
        query: async <R extends QueryResultRow = QueryResultRow>(
          text: string,
          params?: readonly unknown[],
        ) => {
          if (connectionError) throw new DatabaseUnavailableError(connectionError)
          const bulkQuery = { text, values: params as unknown[] | undefined,
            query_timeout: options?.queryTimeoutMs }
          const result = await measureSql(() => databaseOperation(() => options
            ? client.query<R>(bulkQuery)
            : client.query<R>(text, params as unknown[] | undefined)))
          return { rows: result.rows, rowCount: result.rowCount ?? 0 }
        },
      }
      const out = await fn(tx)
      if (connectionError) throw new DatabaseUnavailableError(connectionError)
      await measureSql(() => databaseOperation(() => client.query('COMMIT')))
      return out
    } catch (error) {
      try {
        // A timed-out wire may never acknowledge ROLLBACK. Destroy it instead
        // of adding another full client deadline before safety code can proceed.
        if (error instanceof Error && /Query read timeout|Connection terminated/i.test(error.message)) discard = true
        else await client.query('ROLLBACK')
      } catch {
        // A rollback that itself fails means the connection is already broken;
        // releasing it (below) with the error discards it from the pool.
        discard = true
      }
      throw error
    } finally {
      client.removeListener('error', onClientError)
      client.release(discard)
    }
  }

  async end(): Promise<void> {
    // Idempotent: `pg` rejects a second `pool.end()`, but callers legitimately
    // drain the same handle more than once — a test that ends the pool to
    // simulate a dead database, then the harness teardown that drops its schema.
    if (this.ended) return
    this.ended = true
    await this.pool.end()
  }
}

/**
 * The process-wide application pool, created once from validated config and
 * shared by every store. Memoized so a second app boot in the same process (the
 * test harness never uses this path, but a live reload could) reuses the pool.
 */
let shared: PgPoolDb | null = null

export function getAppDb(options: PgDbOptions): PgPoolDb {
  if (shared === null) shared = new PgPoolDb(options)
  return shared
}

/** Drops the memoized app pool. For the rare in-process second boot / tests. */
export async function resetAppDb(): Promise<void> {
  if (shared !== null) {
    await shared.end()
    shared = null
  }
}

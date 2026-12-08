/**
 * Idempotency-key storage.
 *
 * Ported from SQLite to Postgres. The table (`idempotency_records`) is created
 * by migration `0006_idempotency.sql`, never by this file — no DDL, no PRAGMA,
 * no schema version lives here anymore. The table lives in the same schema as billing and is included in a full
 * schema restore. Recovery must fence traffic and reconcile live resources
 * before serving copied responses again; see docs/backup.md.
 *
 * What a row holds: the key (client-chosen, scoped to the caller's subject),
 * a fingerprint of the request it was first seen on (the key is *bound* to
 * that request — same key with a different body is a client bug, not a
 * replay), and the completed response for replay. The response body is stored
 * verbatim, traffic token included: a retry of a restricted create that lost
 * the first response is exactly the client the one-time delivery exists for.
 *
 * BIGINT precision: `created_at_ms` / `updated_at_ms` are BIGINT and come back
 * from `pg` as strings; `num()` funnels them to the same JS numbers the SQLite
 * adapter produced. `status_code` is a plain INTEGER (an HTTP status), and the
 * TEXT `response_body` (stored JSON) stays a verbatim string for byte-exact
 * replay.
 */
import type { Db } from '../db/pool.js'

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

function str(value: unknown): string {
  return String(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

export interface ClaimRow {
  subjectId: string
  key: string
  fingerprint: string
  state: 'in_flight' | 'done'
  statusCode: number | null
  responseBody: string | null
  createdAtMs: number
  updatedAtMs: number
  claimToken: string
}

export interface PgIdempotencyStoreOptions {
  db: Db
}

export class PgIdempotencyStore {
  readonly kind: 'memory' | 'sqlite' | 'postgres' = 'postgres' as const
  private readonly db: Db

  constructor(options: PgIdempotencyStoreOptions) {
    this.db = options.db
  }

  /** Claim a fresh/expired key in one statement. RETURNING is the ownership
   * proof; a conflict that returns no row never authorizes execution. */
  async insertAvailable(
    input: ClaimRow,
    expiredBefore: number,
    legacySubject?: string,
  ): Promise<'claimed' | 'legacy' | 'busy'> {
    const result = await this.db.query<{ claimed: boolean; legacy: boolean }>(
      `WITH legacy AS MATERIALIZED (
      SELECT EXISTS(SELECT 1 FROM idempotency_records WHERE subject_id=$7 AND key=$2 AND created_at_ms>=$6) blocked
    ), inserted AS (
      INSERT INTO idempotency_records(subject_id,key,fingerprint,state,status_code,response_body,created_at_ms,updated_at_ms,claim_token)
      SELECT $1,$2,$3,'in_flight',NULL,NULL,$4,$4,$5 WHERE NOT (SELECT blocked FROM legacy)
      ON CONFLICT(subject_id,key) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,state='in_flight',status_code=NULL,response_body=NULL,
        created_at_ms=EXCLUDED.created_at_ms,updated_at_ms=EXCLUDED.updated_at_ms,claim_token=EXCLUDED.claim_token
      WHERE idempotency_records.updated_at_ms<$6 RETURNING claim_token
    ) SELECT EXISTS(SELECT 1 FROM inserted) claimed,(SELECT blocked FROM legacy) legacy`,
      [
        input.subjectId,
        input.key,
        input.fingerprint,
        input.createdAtMs,
        input.claimToken,
        expiredBefore,
        legacySubject ?? null,
      ],
    )
    return result.rows[0]!.legacy ? 'legacy' : result.rows[0]!.claimed ? 'claimed' : 'busy'
  }

  /** The row for one caller's key, when there is one. */
  async get(subjectId: string, key: string): Promise<ClaimRow | undefined> {
    const result = await this.db.query(
      'SELECT subject_id, key, fingerprint, state, status_code, response_body, created_at_ms, updated_at_ms, claim_token FROM idempotency_records WHERE subject_id = $1 AND key = $2',
      [subjectId, key],
    )
    const r = result.rows[0]
    if (r === undefined) return undefined
    return {
      subjectId: str(r.subject_id),
      key: str(r.key),
      fingerprint: str(r.fingerprint),
      state: str(r.state) as 'in_flight' | 'done',
      statusCode: nullableNum(r.status_code),
      responseBody: nullableStr(r.response_body),
      createdAtMs: num(r.created_at_ms),
      updatedAtMs: num(r.updated_at_ms),
      claimToken: str(r.claim_token),
    }
  }

  /**
   * Insert a fresh in-flight claim. The caller has already ensured no live row.
   *
   * A plain INSERT on purpose: a primary-key collision raises SQLSTATE `23505`
   * (as SQLite raised `SQLITE_CONSTRAINT_PRIMARYKEY`) rather than being
   * swallowed. That throw is the race backstop — if two first-requests for the
   * same key interleave across the new `await` boundary in the service's
   * get-then-insert, exactly one wins the INSERT and the loser errors instead
   * of silently double-executing the create/fork. `ON CONFLICT DO NOTHING`
   * would be the unsafe choice here.
   */
  async insertClaim(input: ClaimRow & { state: 'in_flight' }): Promise<void> {
    await this.db.query(
      'INSERT INTO idempotency_records (subject_id, key, fingerprint, state, status_code, response_body, created_at_ms, updated_at_ms, claim_token) VALUES ($1, $2, $3, $4, NULL, NULL, $5, $6, $7)',
      [
        input.subjectId,
        input.key,
        input.fingerprint,
        'in_flight',
        input.createdAtMs,
        input.updatedAtMs,
        input.claimToken,
      ],
    )
  }

  /** Exactly one reader of the old generation may take over a stalled claim. */
  async takeOver(input: ClaimRow, expected: ClaimRow): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE idempotency_records SET claim_token=$3, created_at_ms=$4, updated_at_ms=$4
       WHERE subject_id=$1 AND key=$2 AND state='in_flight' AND claim_token=$5
         AND updated_at_ms=$6 AND fingerprint=$7`,
      [
        input.subjectId,
        input.key,
        input.claimToken,
        input.updatedAtMs,
        expected.claimToken,
        expected.updatedAtMs,
        input.fingerprint,
      ],
    )
    return result.rowCount === 1
  }

  /** An old operation cannot replace a newer generation's saved response. */
  async complete(
    subjectId: string,
    key: string,
    claimToken: string,
    statusCode: number,
    responseBody: string,
    nowMs: number,
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE idempotency_records SET state='done', status_code=$4, response_body=$5, updated_at_ms=$6
       WHERE subject_id=$1 AND key=$2 AND claim_token=$3 AND state='in_flight'`,
      [subjectId, key, claimToken, statusCode, responseBody, nowMs],
    )
    return result.rowCount === 1
  }

  /** A failed operation can release only its own generation. */
  async release(subjectId: string, key: string, claimToken: string): Promise<void> {
    await this.db.query(
      "DELETE FROM idempotency_records WHERE subject_id=$1 AND key=$2 AND claim_token=$3 AND state='in_flight'",
      [subjectId, key, claimToken],
    )
  }

  async renew(subjectId: string, key: string, claimToken: string, nowMs: number): Promise<boolean> {
    const result = await this.db.query(
      "UPDATE idempotency_records SET updated_at_ms=$4 WHERE subject_id=$1 AND key=$2 AND claim_token=$3 AND state='in_flight'",
      [subjectId, key, claimToken, nowMs],
    )
    return result.rowCount === 1
  }

  /** Rows past their TTL are gone on sight — lazy expiry, no sweeper process. */
  async deleteExpired(nowMs: number, ttlMs: number): Promise<void> {
    await this.db.query('DELETE FROM idempotency_records WHERE updated_at_ms < $1', [nowMs - ttlMs])
  }

  // The shared pool's lifecycle belongs to the Db (owned by servicesPlugin's
  // onClose), never to a single store — several stores share one pool.
  async close(): Promise<void> {}
}

/**
 * Audit-log storage (Postgres).
 *
 * A faithful port of `SqliteAuditStore`: the same append-only API surface, the
 * same row-id-descending pagination. The differences are exactly the driver's —
 * `?`→`$n` placeholders, `await` on every call because `pg` is asynchronous
 * where `node:sqlite` was not, and the auto-increment PK is now
 * `BIGINT GENERATED ALWAYS AS IDENTITY` so the INSERT never supplies `id` and
 * uses `RETURNING id` in its place. Schema lives in `migrations/0003_audit.sql`;
 * this file neither creates tables nor knows a location.
 *
 * Append-only is a property of the API surface, not the schema: this class
 * exposes `insert` and `list` and nothing else. There is deliberately no
 * update, no delete, and no truncate — a row that can change is a row that
 * cannot answer "who did this" under oath. Retention is the backup chain's
 * concern (`corevelos/audit` offsite prefix), not a method here.
 *
 * Pagination is by row id, descending, with the id as the cursor. The row id is
 * monotonic across restarts and matches insert order — unlike a timestamp,
 * which is only *mostly* monotonic and would make a stable cursor a lie.
 * `pg` returns BIGINT columns (`id`, `occurred_at_ms`) as strings to avoid
 * precision loss past 2^53; `num()` funnels them back to the numbers the SQLite
 * adapter produced, and the DESC cursor comparison stays numeric.
 */
import type { Db } from '../db/pool.js'

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

export interface AuditRow {
  id: number
  occurredAtMs: number
  subjectId: string
  organizationId: string | null
  actorKind: 'session' | 'api_key'
  actorKeyId: string | null
  action: string
  resourceType: string
  resourceId: string
  /** Pre-serialized JSON — the caller owns the shape, the store owns the bytes. */
  details: string
}

export interface ListAuditFilters {
  subjectId?: string
  action?: string
  resourceType?: string
  resourceId?: string
  actorKeyId?: string
  fromMs?: number
  toMs?: number
  /** Exclusive upper bound on `id` — the last id of the previous page. */
  beforeId?: number
  limit: number
}

export interface PgAuditStoreOptions {
  db: Db
}

function toAuditRow(r: Row): AuditRow {
  return {
    id: num(r.id),
    occurredAtMs: num(r.occurred_at_ms),
    subjectId: str(r.subject_id),
    organizationId: nullableStr(r.organization_id),
    actorKind: str(r.actor_kind) as 'session' | 'api_key',
    actorKeyId: nullableStr(r.actor_key_id),
    action: str(r.action),
    resourceType: str(r.resource_type),
    resourceId: str(r.resource_id),
    details: str(r.details),
  }
}

export class PgAuditStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: PgAuditStoreOptions) {
    this.db = options.db
  }

  /** Appends one event. The only write this store will ever have. */
  async insert(row: Omit<AuditRow, 'id'>): Promise<number> {
    const result = await this.db.query(
      `INSERT INTO audit_events (
         occurred_at_ms, subject_id, organization_id, actor_kind, actor_key_id,
         action, resource_type, resource_id, details
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        row.occurredAtMs,
        row.subjectId,
        row.organizationId,
        row.actorKind,
        row.actorKeyId,
        row.action,
        row.resourceType,
        row.resourceId,
        row.details,
      ],
    )
    const inserted = result.rows[0]
    if (inserted === undefined) throw new Error('audit insert returned no id')
    return num(inserted.id)
  }

  /**
   * Newest first, filtered, paged by row id. Filters are AND-ed and each is
   * optional; `beforeId` is the cursor (rows strictly below it).
   */
  async list(filters: ListAuditFilters): Promise<AuditRow[]> {
    const where: string[] = []
    const params: (string | number)[] = []
    const bind = (value: string | number): string => {
      params.push(value)
      return `$${params.length}`
    }
    if (filters.subjectId !== undefined) where.push(`subject_id = ${bind(filters.subjectId)}`)
    if (filters.action !== undefined) where.push(`action = ${bind(filters.action)}`)
    if (filters.resourceType !== undefined) where.push(`resource_type = ${bind(filters.resourceType)}`)
    if (filters.resourceId !== undefined) where.push(`resource_id = ${bind(filters.resourceId)}`)
    if (filters.actorKeyId !== undefined) where.push(`actor_key_id = ${bind(filters.actorKeyId)}`)
    if (filters.fromMs !== undefined) where.push(`occurred_at_ms >= ${bind(filters.fromMs)}`)
    if (filters.toMs !== undefined) where.push(`occurred_at_ms < ${bind(filters.toMs)}`)
    if (filters.beforeId !== undefined) where.push(`id < ${bind(filters.beforeId)}`)
    const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`
    // One row more than asked for: the presence of that row is how the caller
    // knows a next page exists without a second count query.
    const result = await this.db.query(
      `SELECT id, occurred_at_ms, subject_id, organization_id, actor_kind, actor_key_id, action, resource_type, resource_id, details
         FROM audit_events${clause} ORDER BY id DESC LIMIT ${bind(filters.limit + 1)}`,
      params,
    )
    return result.rows.map(toAuditRow)
  }

  // The shared pool's lifecycle belongs to the Db (owned elsewhere), never to a
  // single store — several stores share one pool.
  async close(): Promise<void> {}
}

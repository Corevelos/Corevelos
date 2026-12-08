/**
 * Schedule storage (PostgreSQL).
 *
 * A faithful port of the former `SqliteScheduleStore`: the same SQL shape, the
 * same compare-and-set double-fire guard in `markFiring`, the same COALESCE
 * partial update. The differences are exactly the driver's: `?`→`$n`
 * placeholders, `enabled` is a native BOOLEAN (no `=== 1`), the epoch-ms
 * columns come back from `pg` as strings and are funnelled through `num()`, and
 * every method is a `Promise` because `pg` is asynchronous where `node:sqlite`
 * was not. Schema lives in the migrations (`0005_schedules.sql`), not here.
 *
 * Nothing secret is stored: the create body is the owner's own request, and
 * the bound key is an id, never a token.
 */
import type { Db } from '../db/pool.js'
import type { ScheduleJob, ScheduleJobRun } from '@corevelos/contract'

type CommandOutput = Pick<ScheduleJobRun, 'exitCode' | 'stdout' | 'stderr'>

export interface ScheduleRecord {
  scheduleId: string
  /** The billing subject the schedule belongs to (`organizationId ?? ownerSub`). */
  subjectId: string
  /** The user whose create the fire performs — the synthetic user's `sub`. */
  ownerSub: string
  organizationId: string | null
  /**
   * The project the schedule fires into. Resolved at create (from the body or the
   * creating key) and travels with the schedule — the fire's synthetic user is
   * bound to it, so a fire holds across role/membership drift. Null only for a
   * legacy schedule, which resolves its project from the create body at fire time.
   */
  projectId: string | null
  /** The key the fire is attributed to, when the schedule was key-created. */
  keyId: string | null
  name: string | null
  cron: string
  /** The validated, defaulted create body, stored as JSON — fires send it verbatim. */
  createBody: string
  job: ScheduleJob | null
  enabled: boolean
  nextRunAt: number
  lastRunAt: number | null
  lastRunStatus: 'firing' | 'fired' | 'failed' | null
  lastRunError: string | null
  createdAt: number
  updatedAt: number
}

export interface InsertScheduleInput {
  scheduleId: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  keyId: string | null
  name: string | null
  cron: string
  createBody: string
  job?: ScheduleJob | null
  enabled: boolean
  nextRunAt: number
  createdAt: number
}

export interface UpdateScheduleInput {
  scheduleId: string
  subjectId: string
  name?: string | null
  cron?: string
  createBody?: string
  job?: ScheduleJob | null
  enabled?: boolean
  nextRunAt?: number
  updatedAt: number
}

export interface ScheduleStore {
  readonly kind: 'memory' | 'sqlite' | 'postgres'
  insert(input: InsertScheduleInput): Promise<void>
  getBySubjectAndId(subjectId: string, scheduleId: string): Promise<ScheduleRecord | null>
  listBySubject(subjectId: string): Promise<ScheduleRecord[]>
  countBySubject(subjectId: string): Promise<number>
  update(input: UpdateScheduleInput): Promise<ScheduleRecord | null>
  delete(subjectId: string, scheduleId: string): Promise<boolean>
  /** Enabled schedules whose `nextRunAt` has passed, oldest first. */
  due(now: number, limit: number, commandJobs?: boolean): Promise<ScheduleRecord[]>
  /**
   * Marks a run in flight and advances the schedule past it in one write:
   * the next occurrence is computed by the caller (it owns the cron engine)
   * and this UPDATE is the commit point after which a crash can cost at most
   * the run in flight — never a double-fire.
   *
   * The guard is a compare-and-set on `next_run_at`: the caller states the
   * value it read, and only the first of two concurrent sweeps (two API
   * processes on one store file) can win — the loser's UPDATE matches zero
   * rows and returns false. Without the expected value, both processes would
   * pass the `enabled = TRUE` check and fire twice.
   */
  markFiring(schedule: ScheduleRecord, runAt: number, nextRunAt: number, leaseUntil?: number): Promise<boolean>
  /** Settles a run: the outcome, the optional failure message, and the touch. */
  markRun(scheduleId: string, runAt: number, status: 'fired' | 'failed', error: string | null, now: number, output?: CommandOutput): Promise<boolean>
  assignJobSandbox(scheduleId: string, runAt: number, sandboxId: string): Promise<boolean>
  interruptExpired(now: number): Promise<void>
  listRuns(scheduleId: string, before?: number): Promise<{ runs: Omit<ScheduleJobRun, 'stdout' | 'stderr'>[], nextCursor: string | null }>
  getRun(scheduleId: string, runAt: number): Promise<ScheduleJobRun | null>
  close(): Promise<void>
}

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

/** BIGINT columns come back from `pg` as strings; funnel them to numbers. */
function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

const toRecord = (row: Row): ScheduleRecord => ({
  scheduleId: str(row.schedule_id),
  subjectId: str(row.subject_id),
  ownerSub: str(row.owner_sub),
  organizationId: nullableStr(row.organization_id),
  projectId: nullableStr(row.project_id),
  keyId: nullableStr(row.key_id),
  name: nullableStr(row.name),
  cron: str(row.cron),
  createBody: str(row.create_body),
  job: row.job as ScheduleJob | null,
  enabled: row.enabled === true,
  nextRunAt: num(row.next_run_at),
  lastRunAt: nullableNum(row.last_run_at),
  lastRunStatus: (nullableStr(row.last_run_status) as ScheduleRecord['lastRunStatus']) ?? null,
  lastRunError: nullableStr(row.last_run_error),
  createdAt: num(row.created_at),
  updatedAt: num(row.updated_at),
})

function jobRun(row: Row) {
  return {
    runAt: new Date(num(row.run_at)).toISOString(), scheduledFor: new Date(num(row.scheduled_for)).toISOString(),
    finishedAt: row.finished_at === null ? null : new Date(num(row.finished_at)).toISOString(),
    status: str(row.status) as ScheduleJobRun['status'], sandboxId: nullableStr(row.sandbox_id),
    exitCode: nullableNum(row.exit_code), failure: nullableStr(row.failure),
  }
}

/**
 * The Postgres `ScheduleStore` implementation. The pool's lifecycle belongs to
 * the shared `Db` (owned by the services plugin's `onClose`), never to a single
 * store — several stores share one pool.
 */
export class PgScheduleStore implements ScheduleStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async insert(input: InsertScheduleInput): Promise<void> {
    await this.db.query(
      `INSERT INTO schedules (
         schedule_id, subject_id, owner_sub, organization_id, project_id, key_id, name, cron,
         create_body, enabled, next_run_at, created_at, updated_at, job
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13)`,
      [
        input.scheduleId,
        input.subjectId,
        input.ownerSub,
        input.organizationId,
        input.projectId,
        input.keyId,
        input.name,
        input.cron,
        input.createBody,
        input.enabled,
        input.nextRunAt,
        input.createdAt,
        input.job ?? null,
      ],
    )
  }

  async getBySubjectAndId(subjectId: string, scheduleId: string): Promise<ScheduleRecord | null> {
    const result = await this.db.query('SELECT * FROM schedules WHERE subject_id = $1 AND schedule_id = $2', [
      subjectId,
      scheduleId,
    ])
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async listBySubject(subjectId: string): Promise<ScheduleRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM schedules WHERE subject_id = $1 ORDER BY created_at DESC, schedule_id',
      [subjectId],
    )
    return result.rows.map(toRecord)
  }

  async countBySubject(subjectId: string): Promise<number> {
    const result = await this.db.query('SELECT count(*) AS c FROM schedules WHERE subject_id = $1', [subjectId])
    return num((result.rows[0] ?? { c: 0 }).c)
  }

  async update(input: UpdateScheduleInput): Promise<ScheduleRecord | null> {
    const result = await this.db.query(
      'UPDATE schedules SET ' +
        'name = COALESCE($1, name), ' +
        'cron = COALESCE($2, cron), ' +
        'create_body = COALESCE($3, create_body), ' +
        'enabled = COALESCE($4, enabled), ' +
        'next_run_at = COALESCE($5, next_run_at), ' +
        'job = CASE WHEN $9 THEN $10::jsonb ELSE job END, ' +
        'updated_at = $6 ' +
        'WHERE subject_id = $7 AND schedule_id = $8 RETURNING *',
      [
        input.name === undefined ? null : input.name,
        input.cron ?? null,
        input.createBody ?? null,
        input.enabled === undefined ? null : input.enabled,
        input.nextRunAt ?? null,
        input.updatedAt,
        input.subjectId,
        input.scheduleId,
        input.job !== undefined,
        input.job ?? null,
      ],
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async delete(subjectId: string, scheduleId: string): Promise<boolean> {
    const result = await this.db.query('DELETE FROM schedules WHERE subject_id = $1 AND schedule_id = $2', [
      subjectId,
      scheduleId,
    ])
    return result.rowCount > 0
  }

  async due(now: number, limit: number, commandJobs?: boolean): Promise<ScheduleRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM schedules WHERE enabled AND next_run_at <= $1
        AND (job_lease_until IS NULL OR job_lease_until <= $1)
        AND ($3::boolean IS NULL OR (job IS NOT NULL) = $3)
        ORDER BY next_run_at, schedule_id LIMIT $2`,
      [now, limit, commandJobs ?? null],
    )
    return result.rows.map(toRecord)
  }

  async markFiring(
    schedule: ScheduleRecord,
    runAt: number,
    nextRunAt: number,
    leaseUntil?: number,
  ): Promise<boolean> {
    const result = await this.db.query(
      `WITH claimed AS (UPDATE schedules SET next_run_at=$1, last_run_at=$2, last_run_status='firing',
        last_run_error=NULL, updated_at=$2, job_lease_until=$3
        WHERE schedule_id=$4 AND enabled AND next_run_at=$5 AND cron=$6 AND create_body=$7
          AND job IS NOT DISTINCT FROM $8::jsonb AND (job_lease_until IS NULL OR job_lease_until <= $2)
        RETURNING schedule_id),
        ended AS (UPDATE schedule_job_runs SET status='interrupted',finished_at=$2,failure='The execution claim expired.'
          WHERE schedule_id IN (SELECT schedule_id FROM claimed) AND status='firing'),
        added AS (INSERT INTO schedule_job_runs (schedule_id,run_at,scheduled_for,status)
          SELECT schedule_id,$2,$5,'firing' FROM claimed WHERE $3::bigint IS NOT NULL),
        pruned AS (DELETE FROM schedule_job_runs WHERE schedule_id IN (SELECT schedule_id FROM claimed)
          AND status<>'firing' AND run_at IN (SELECT run_at FROM schedule_job_runs WHERE schedule_id=$4
            ORDER BY run_at DESC OFFSET 99))
        SELECT schedule_id FROM claimed`,
      [nextRunAt, runAt, leaseUntil ?? null, schedule.scheduleId, schedule.nextRunAt, schedule.cron, schedule.createBody, schedule.job],
    )
    return result.rowCount === 1
  }

  async markRun(
    scheduleId: string,
    runAt: number,
    status: 'fired' | 'failed',
    error: string | null,
    now: number,
    output?: CommandOutput,
  ): Promise<boolean> {
    const result = await this.db.query(
      `WITH settled AS (UPDATE schedules SET last_run_status=$1, last_run_error=$2, updated_at=$3, job_lease_until=NULL
        WHERE schedule_id=$4 AND last_run_at=$5 AND last_run_status='firing'
          AND (job_lease_until IS NULL OR job_lease_until>$3) RETURNING schedule_id),
        history AS (UPDATE schedule_job_runs SET status=$1,finished_at=$3,exit_code=$6,
          failure=$2,stdout=$7,stderr=$8 WHERE schedule_id IN (SELECT schedule_id FROM settled) AND run_at=$5 AND status='firing')
        SELECT schedule_id FROM settled`,
      [status, error, now, scheduleId, runAt, output?.exitCode ?? null, output?.stdout ?? '', output?.stderr ?? ''],
    )
    return result.rowCount > 0
  }

  async assignJobSandbox(scheduleId: string, runAt: number, sandboxId: string) {
    return (await this.db.query(`UPDATE schedule_job_runs SET sandbox_id=$3
      WHERE schedule_id=$1 AND run_at=$2 AND status='firing'`, [scheduleId, runAt, sandboxId])).rowCount === 1
  }

  async interruptExpired(now: number) {
    await this.db.query(`WITH expired AS (UPDATE schedules SET last_run_status='failed',
      last_run_error='The execution claim expired.',updated_at=$1,job_lease_until=NULL
      WHERE last_run_status='firing' AND job_lease_until<=$1 RETURNING schedule_id,last_run_at)
      UPDATE schedule_job_runs r SET status='interrupted',finished_at=$1,failure='The execution claim expired.'
      FROM expired e WHERE r.schedule_id=e.schedule_id AND r.run_at=e.last_run_at AND r.status='firing'`, [now])
  }

  async listRuns(scheduleId: string, before?: number) {
    const { rows } = await this.db.query(`SELECT run_at,scheduled_for,finished_at,status,sandbox_id,exit_code,failure
      FROM schedule_job_runs WHERE schedule_id=$1 AND ($2::bigint IS NULL OR run_at<$2)
      ORDER BY run_at DESC LIMIT 51`, [scheduleId, before ?? null])
    const runs = rows.slice(0, 50).map(jobRun)
    return { runs, nextCursor: rows.length > 50 ? runs.at(-1)!.runAt : null }
  }

  async getRun(scheduleId: string, runAt: number) {
    const { rows: [row] } = await this.db.query(`SELECT * FROM schedule_job_runs WHERE schedule_id=$1 AND run_at=$2`, [scheduleId, runAt])
    return row ? { ...jobRun(row), stdout: str(row.stdout), stderr: str(row.stderr) } : null
  }

  async close(): Promise<void> {}
}

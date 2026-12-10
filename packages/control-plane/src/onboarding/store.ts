/**
 * Durable per-user Quickstart onboarding storage (PostgreSQL + in-memory test double).
 *
 * One monotonic row per `user_sub`: once `first_vm_at`, `first_app_at`, or
 * `quickstart_dismissed_at` is set, it is never cleared or overwritten.
 * Schema lives in `migrations/20261210100000_core_user_onboarding.sql`.
 */
import type { Db } from '../db/pool.js'
import type { WorkspaceKind } from '../projects/store.js'

export interface UserOnboardingRecord {
  userSub: string
  firstVmAt: number | null
  firstAppAt: number | null
  quickstartDismissedAt: number | null
  updatedAt: number
}

export interface OnboardingStore {
  readonly kind: 'memory' | 'postgres'
  get(userSub: string): Promise<UserOnboardingRecord | null>
  markVmCreated(userSub: string, atMs: number): Promise<void>
  markAppCreated(userSub: string, atMs: number): Promise<void>
  dismissQuickstart(userSub: string, atMs: number): Promise<UserOnboardingRecord>
  workspaceHasActiveApps(workspaceKind: WorkspaceKind, workspaceId: string): Promise<boolean>
}

type Row = Record<string, unknown>

const str = (value: unknown): string => String(value)
const num = (value: unknown): number => Number(value)
const nullableNum = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value)

function toRecord(row: Row): UserOnboardingRecord {
  return {
    userSub: str(row.user_sub),
    firstVmAt: nullableNum(row.first_vm_at),
    firstAppAt: nullableNum(row.first_app_at),
    quickstartDismissedAt: nullableNum(row.quickstart_dismissed_at),
    updatedAt: num(row.updated_at),
  }
}

export class PgOnboardingStore implements OnboardingStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async get(userSub: string): Promise<UserOnboardingRecord | null> {
    const result = await this.db.query(
      `SELECT user_sub, first_vm_at, first_app_at, quickstart_dismissed_at, updated_at
         FROM user_onboarding_state
        WHERE user_sub = $1`,
      [userSub],
    )
    const row = result.rows[0]
    return row === undefined ? null : toRecord(row)
  }

  async markVmCreated(userSub: string, atMs: number): Promise<void> {
    await this.db.query(
      `INSERT INTO user_onboarding_state (user_sub, first_vm_at, updated_at)
       VALUES ($1, $2, $2)
       ON CONFLICT (user_sub) DO UPDATE SET
         first_vm_at = COALESCE(user_onboarding_state.first_vm_at, EXCLUDED.first_vm_at),
         updated_at = GREATEST(user_onboarding_state.updated_at, EXCLUDED.updated_at)
       WHERE user_onboarding_state.first_vm_at IS NULL`,
      [userSub, atMs],
    )
  }

  async markAppCreated(userSub: string, atMs: number): Promise<void> {
    await this.db.query(
      `INSERT INTO user_onboarding_state (user_sub, first_app_at, updated_at)
       VALUES ($1, $2, $2)
       ON CONFLICT (user_sub) DO UPDATE SET
         first_app_at = COALESCE(user_onboarding_state.first_app_at, EXCLUDED.first_app_at),
         updated_at = GREATEST(user_onboarding_state.updated_at, EXCLUDED.updated_at)
       WHERE user_onboarding_state.first_app_at IS NULL`,
      [userSub, atMs],
    )
  }

  async dismissQuickstart(userSub: string, atMs: number): Promise<UserOnboardingRecord> {
    const result = await this.db.query(
      `INSERT INTO user_onboarding_state (user_sub, quickstart_dismissed_at, updated_at)
       VALUES ($1, $2, $2)
       ON CONFLICT (user_sub) DO UPDATE SET
         quickstart_dismissed_at = COALESCE(user_onboarding_state.quickstart_dismissed_at, EXCLUDED.quickstart_dismissed_at),
         updated_at = GREATEST(user_onboarding_state.updated_at, EXCLUDED.updated_at)
       RETURNING user_sub, first_vm_at, first_app_at, quickstart_dismissed_at, updated_at`,
      [userSub, atMs],
    )
    const row = result.rows[0]
    if (row === undefined) throw new Error('dismissQuickstart returned no row')
    return toRecord(row)
  }

  async workspaceHasActiveApps(workspaceKind: WorkspaceKind, workspaceId: string): Promise<boolean> {
    const result = await this.db.query<{ has_apps: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM hosted_services s
         JOIN projects p ON p.id = s.project_id
         WHERE p.workspace_kind = $1
           AND p.workspace_id = $2
           AND s.deleted_at IS NULL
       ) AS has_apps`,
      [workspaceKind, workspaceId],
    )
    return result.rows[0]?.has_apps === true
  }
}

export class MemoryOnboardingStore implements OnboardingStore {
  readonly kind = 'memory' as const
  private readonly records = new Map<string, UserOnboardingRecord>()
  private readonly activeAppWorkspaces = new Set<string>()

  setWorkspaceHasActiveApps(workspaceKind: WorkspaceKind, workspaceId: string, hasApps: boolean): void {
    const key = `${workspaceKind}:${workspaceId}`
    if (hasApps) this.activeAppWorkspaces.add(key)
    else this.activeAppWorkspaces.delete(key)
  }

  async get(userSub: string): Promise<UserOnboardingRecord | null> {
    const rec = this.records.get(userSub)
    return rec ? { ...rec } : null
  }

  async markVmCreated(userSub: string, atMs: number): Promise<void> {
    const existing = this.records.get(userSub)
    if (existing) {
      if (existing.firstVmAt === null) {
        existing.firstVmAt = atMs
        existing.updatedAt = Math.max(existing.updatedAt, atMs)
      }
      return
    }
    this.records.set(userSub, {
      userSub,
      firstVmAt: atMs,
      firstAppAt: null,
      quickstartDismissedAt: null,
      updatedAt: atMs,
    })
  }

  async markAppCreated(userSub: string, atMs: number): Promise<void> {
    const existing = this.records.get(userSub)
    if (existing) {
      if (existing.firstAppAt === null) {
        existing.firstAppAt = atMs
        existing.updatedAt = Math.max(existing.updatedAt, atMs)
      }
      return
    }
    this.records.set(userSub, {
      userSub,
      firstVmAt: null,
      firstAppAt: atMs,
      quickstartDismissedAt: null,
      updatedAt: atMs,
    })
  }

  async dismissQuickstart(userSub: string, atMs: number): Promise<UserOnboardingRecord> {
    const existing = this.records.get(userSub)
    if (existing) {
      if (existing.quickstartDismissedAt === null) {
        existing.quickstartDismissedAt = atMs
        existing.updatedAt = Math.max(existing.updatedAt, atMs)
      }
      return { ...existing }
    }
    const created: UserOnboardingRecord = {
      userSub,
      firstVmAt: null,
      firstAppAt: null,
      quickstartDismissedAt: atMs,
      updatedAt: atMs,
    }
    this.records.set(userSub, created)
    return { ...created }
  }

  async workspaceHasActiveApps(workspaceKind: WorkspaceKind, workspaceId: string): Promise<boolean> {
    return this.activeAppWorkspaces.has(`${workspaceKind}:${workspaceId}`)
  }
}

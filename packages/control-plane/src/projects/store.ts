/**
 * Project storage (PostgreSQL).
 *
 * The durable catalog of projects and their per-project membership. Mirrors the
 * shape of the other Pg stores (`schedules/store.ts`, `sandboxTokens/store.ts`):
 * `$n` placeholders, epoch-ms columns funnelled back through `num()`, every
 * method a `Promise`. Schema lives in `migrations/0009_projects.sql`.
 *
 * Nothing secret is stored — a project is a name, a slug, two optional ceilings,
 * and a set of member subs. The workspace is identified by `(kind, id)`:
 * `personal` → the user's `sub`, `organization` → its `org_id`.
 */
import type { Db } from '../db/pool.js'

export type WorkspaceKind = 'personal' | 'organization'
export type ProjectRole = 'member' | 'admin'

export interface ProjectRecord {
  id: string
  workspaceKind: WorkspaceKind
  workspaceId: string
  slug: string
  name: string
  isDefault: boolean
  maxConcurrentSandboxes: number | null
  monthlySpendCapMicros: number | null
  archivedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ProjectMemberRecord {
  projectId: string
  userSub: string
  role: ProjectRole
  addedAt: number
}

export interface InsertProjectInput {
  id: string
  workspaceKind: WorkspaceKind
  workspaceId: string
  slug: string
  name: string
  isDefault: boolean
  maxConcurrentSandboxes: number | null
  monthlySpendCapMicros: number | null
  createdAt: number
}

export interface UpdateProjectInput {
  id: string
  name?: string
  /** `undefined` leaves the column untouched; `null` clears the ceiling. */
  maxConcurrentSandboxes?: number | null
  monthlySpendCapMicros?: number | null
  updatedAt: number
}

export interface ProjectStore {
  readonly kind: 'memory' | 'postgres'
  insert(input: InsertProjectInput): Promise<void>
  getById(id: string): Promise<ProjectRecord | null>
  getDefault(workspaceKind: WorkspaceKind, workspaceId: string): Promise<ProjectRecord | null>
  getBySlug(
    workspaceKind: WorkspaceKind,
    workspaceId: string,
    slug: string,
  ): Promise<ProjectRecord | null>
  listByWorkspace(workspaceKind: WorkspaceKind, workspaceId: string): Promise<ProjectRecord[]>
  /** Projects the user is a member of, across every workspace — the visibility lookup. */
  listByMember(userSub: string): Promise<ProjectRecord[]>
  countByWorkspace(workspaceKind: WorkspaceKind, workspaceId: string): Promise<number>
  update(input: UpdateProjectInput): Promise<ProjectRecord | null>
  archive(id: string, archivedAt: number): Promise<ProjectRecord | null>
  // ── membership ──
  addMember(input: ProjectMemberRecord): Promise<void>
  getMember(projectId: string, userSub: string): Promise<ProjectMemberRecord | null>
  listMembers(projectId: string): Promise<ProjectMemberRecord[]>
  removeMember(projectId: string, userSub: string): Promise<boolean>
  /** Drops a user from every project in one workspace — used at org member removal. */
  removeMemberFromWorkspace(
    workspaceKind: WorkspaceKind,
    workspaceId: string,
    userSub: string,
  ): Promise<number>
  close(): Promise<void>
}

type Row = Record<string, unknown>

const str = (value: unknown): string => String(value)
const num = (value: unknown): number => Number(value)
const nullableNum = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value)

const toRecord = (row: Row): ProjectRecord => ({
  id: str(row.id),
  workspaceKind: str(row.workspace_kind) as WorkspaceKind,
  workspaceId: str(row.workspace_id),
  slug: str(row.slug),
  name: str(row.name),
  isDefault: row.is_default === true,
  maxConcurrentSandboxes: nullableNum(row.max_concurrent_sandboxes),
  monthlySpendCapMicros: nullableNum(row.monthly_spend_cap_micros),
  archivedAt: nullableNum(row.archived_at),
  createdAt: num(row.created_at),
  updatedAt: num(row.updated_at),
})

const toMember = (row: Row): ProjectMemberRecord => ({
  projectId: str(row.project_id),
  userSub: str(row.user_sub),
  role: str(row.role) as ProjectRole,
  addedAt: num(row.added_at),
})

/**
 * The Postgres `ProjectStore`. The pool's lifecycle belongs to the shared `Db`
 * (owned by the services plugin's `onClose`), never to a single store.
 */
export class PgProjectStore implements ProjectStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async insert(input: InsertProjectInput): Promise<void> {
    await this.db.query(
      `INSERT INTO projects (
         id, workspace_kind, workspace_id, slug, name, is_default,
         max_concurrent_sandboxes, monthly_spend_cap_micros, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [
        input.id,
        input.workspaceKind,
        input.workspaceId,
        input.slug,
        input.name,
        input.isDefault,
        input.maxConcurrentSandboxes,
        input.monthlySpendCapMicros,
        input.createdAt,
      ],
    )
  }

  async getById(id: string): Promise<ProjectRecord | null> {
    const result = await this.db.query('SELECT * FROM projects WHERE id = $1', [id])
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async getDefault(workspaceKind: WorkspaceKind, workspaceId: string): Promise<ProjectRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM projects WHERE workspace_kind = $1 AND workspace_id = $2 AND is_default = TRUE',
      [workspaceKind, workspaceId],
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async getBySlug(
    workspaceKind: WorkspaceKind,
    workspaceId: string,
    slug: string,
  ): Promise<ProjectRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM projects WHERE workspace_kind = $1 AND workspace_id = $2 AND slug = $3',
      [workspaceKind, workspaceId, slug],
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async listByWorkspace(workspaceKind: WorkspaceKind, workspaceId: string): Promise<ProjectRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM projects WHERE workspace_kind = $1 AND workspace_id = $2 ORDER BY is_default DESC, created_at, id',
      [workspaceKind, workspaceId],
    )
    return result.rows.map(toRecord)
  }

  async listByMember(userSub: string): Promise<ProjectRecord[]> {
    const result = await this.db.query(
      'SELECT p.* FROM projects p JOIN project_members m ON m.project_id = p.id WHERE m.user_sub = $1 ORDER BY p.created_at, p.id',
      [userSub],
    )
    return result.rows.map(toRecord)
  }

  async countByWorkspace(workspaceKind: WorkspaceKind, workspaceId: string): Promise<number> {
    const result = await this.db.query(
      'SELECT count(*) AS c FROM projects WHERE workspace_kind = $1 AND workspace_id = $2 AND archived_at IS NULL',
      [workspaceKind, workspaceId],
    )
    return num((result.rows[0] ?? { c: 0 }).c)
  }

  async update(input: UpdateProjectInput): Promise<ProjectRecord | null> {
    // Dynamic SET so `null` can clear a ceiling while `undefined` leaves it —
    // COALESCE cannot express both, since it treats NULL as "leave".
    const sets: string[] = []
    const params: unknown[] = []
    let n = 1
    if (input.name !== undefined) {
      sets.push(`name = $${n++}`)
      params.push(input.name)
    }
    if (input.maxConcurrentSandboxes !== undefined) {
      sets.push(`max_concurrent_sandboxes = $${n++}`)
      params.push(input.maxConcurrentSandboxes)
    }
    if (input.monthlySpendCapMicros !== undefined) {
      sets.push(`monthly_spend_cap_micros = $${n++}`)
      params.push(input.monthlySpendCapMicros)
    }
    sets.push(`updated_at = $${n++}`)
    params.push(input.updatedAt)
    params.push(input.id)
    const result = await this.db.query(
      `UPDATE projects SET ${sets.join(', ')} WHERE id = $${n} RETURNING *`,
      params,
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async archive(id: string, archivedAt: number): Promise<ProjectRecord | null> {
    // A default project is the workspace's catch-all and cannot be archived.
    const result = await this.db.query(
      'UPDATE projects SET archived_at = $1, updated_at = $1 WHERE id = $2 AND is_default = FALSE RETURNING *',
      [archivedAt, id],
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async addMember(input: ProjectMemberRecord): Promise<void> {
    await this.db.query(
      'INSERT INTO project_members (project_id, user_sub, role, added_at) VALUES ($1, $2, $3, $4) ' +
        'ON CONFLICT (project_id, user_sub) DO UPDATE SET role = EXCLUDED.role',
      [input.projectId, input.userSub, input.role, input.addedAt],
    )
  }

  async getMember(projectId: string, userSub: string): Promise<ProjectMemberRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM project_members WHERE project_id = $1 AND user_sub = $2',
      [projectId, userSub],
    )
    return result.rows[0] === undefined ? null : toMember(result.rows[0])
  }

  async listMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM project_members WHERE project_id = $1 ORDER BY added_at, user_sub',
      [projectId],
    )
    return result.rows.map(toMember)
  }

  async removeMember(projectId: string, userSub: string): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM project_members WHERE project_id = $1 AND user_sub = $2',
      [projectId, userSub],
    )
    return result.rowCount > 0
  }

  async removeMemberFromWorkspace(
    workspaceKind: WorkspaceKind,
    workspaceId: string,
    userSub: string,
  ): Promise<number> {
    const result = await this.db.query(
      'DELETE FROM project_members WHERE user_sub = $1 AND project_id IN ' +
        '(SELECT id FROM projects WHERE workspace_kind = $2 AND workspace_id = $3)',
      [userSub, workspaceKind, workspaceId],
    )
    return result.rowCount
  }

  async close(): Promise<void> {}
}

/**
 * An in-process `ProjectStore`, the constructible-alone default for a service
 * built directly in a unit test. The wiring layer always injects the Postgres
 * store; nothing here survives the process.
 */
export class MemoryProjectStore implements ProjectStore {
  readonly kind = 'memory' as const
  private readonly projects = new Map<string, ProjectRecord>()
  private readonly members = new Map<string, ProjectMemberRecord>()

  private memberKey(projectId: string, userSub: string): string {
    return `${projectId}\u0000${userSub}`
  }

  async insert(input: InsertProjectInput): Promise<void> {
    if (
      input.isDefault &&
      [...this.projects.values()].some(
        (p) =>
          p.isDefault &&
          p.workspaceKind === input.workspaceKind &&
          p.workspaceId === input.workspaceId,
      )
    ) {
      throw new Error('duplicate default project for workspace')
    }
    if (
      [...this.projects.values()].some(
        (p) =>
          p.workspaceKind === input.workspaceKind &&
          p.workspaceId === input.workspaceId &&
          p.slug === input.slug,
      )
    ) {
      throw new Error('duplicate slug for workspace')
    }
    this.projects.set(input.id, {
      id: input.id,
      workspaceKind: input.workspaceKind,
      workspaceId: input.workspaceId,
      slug: input.slug,
      name: input.name,
      isDefault: input.isDefault,
      maxConcurrentSandboxes: input.maxConcurrentSandboxes,
      monthlySpendCapMicros: input.monthlySpendCapMicros,
      archivedAt: null,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    })
  }

  async getById(id: string): Promise<ProjectRecord | null> {
    return this.projects.get(id) ?? null
  }

  async getDefault(workspaceKind: WorkspaceKind, workspaceId: string): Promise<ProjectRecord | null> {
    return (
      [...this.projects.values()].find(
        (p) => p.isDefault && p.workspaceKind === workspaceKind && p.workspaceId === workspaceId,
      ) ?? null
    )
  }

  async getBySlug(
    workspaceKind: WorkspaceKind,
    workspaceId: string,
    slug: string,
  ): Promise<ProjectRecord | null> {
    return (
      [...this.projects.values()].find(
        (p) => p.workspaceKind === workspaceKind && p.workspaceId === workspaceId && p.slug === slug,
      ) ?? null
    )
  }

  async listByWorkspace(workspaceKind: WorkspaceKind, workspaceId: string): Promise<ProjectRecord[]> {
    return [...this.projects.values()]
      .filter((p) => p.workspaceKind === workspaceKind && p.workspaceId === workspaceId)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt - b.createdAt)
  }

  async listByMember(userSub: string): Promise<ProjectRecord[]> {
    const ids = new Set(
      [...this.members.values()].filter((m) => m.userSub === userSub).map((m) => m.projectId),
    )
    return [...this.projects.values()]
      .filter((p) => ids.has(p.id))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  async countByWorkspace(workspaceKind: WorkspaceKind, workspaceId: string): Promise<number> {
    return [...this.projects.values()].filter(
      (p) =>
        p.workspaceKind === workspaceKind && p.workspaceId === workspaceId && p.archivedAt === null,
    ).length
  }

  async update(input: UpdateProjectInput): Promise<ProjectRecord | null> {
    const existing = this.projects.get(input.id)
    if (existing === undefined) return null
    const next: ProjectRecord = {
      ...existing,
      name: input.name ?? existing.name,
      maxConcurrentSandboxes:
        input.maxConcurrentSandboxes === undefined
          ? existing.maxConcurrentSandboxes
          : input.maxConcurrentSandboxes,
      monthlySpendCapMicros:
        input.monthlySpendCapMicros === undefined
          ? existing.monthlySpendCapMicros
          : input.monthlySpendCapMicros,
      updatedAt: input.updatedAt,
    }
    this.projects.set(input.id, next)
    return next
  }

  async archive(id: string, archivedAt: number): Promise<ProjectRecord | null> {
    const existing = this.projects.get(id)
    if (existing === undefined || existing.isDefault) return null
    const next = { ...existing, archivedAt, updatedAt: archivedAt }
    this.projects.set(id, next)
    return next
  }

  async addMember(input: ProjectMemberRecord): Promise<void> {
    this.members.set(this.memberKey(input.projectId, input.userSub), { ...input })
  }

  async getMember(projectId: string, userSub: string): Promise<ProjectMemberRecord | null> {
    return this.members.get(this.memberKey(projectId, userSub)) ?? null
  }

  async listMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    return [...this.members.values()]
      .filter((m) => m.projectId === projectId)
      .sort((a, b) => a.addedAt - b.addedAt)
  }

  async removeMember(projectId: string, userSub: string): Promise<boolean> {
    return this.members.delete(this.memberKey(projectId, userSub))
  }

  async removeMemberFromWorkspace(
    workspaceKind: WorkspaceKind,
    workspaceId: string,
    userSub: string,
  ): Promise<number> {
    const ids = new Set(
      [...this.projects.values()]
        .filter((p) => p.workspaceKind === workspaceKind && p.workspaceId === workspaceId)
        .map((p) => p.id),
    )
    let removed = 0
    for (const [key, member] of this.members) {
      if (member.userSub === userSub && ids.has(member.projectId)) {
        this.members.delete(key)
        removed++
      }
    }
    return removed
  }

  async close(): Promise<void> {}
}

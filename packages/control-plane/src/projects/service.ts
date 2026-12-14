/**
 * Project service — the durable catalog of projects, their per-project
 * membership, and the access rule every resource gate consults.
 *
 * A **workspace** is the billing subject (`personal` → the user's `sub`,
 * `organization` → its `org_id`) — the same split `billing.subjectOf` makes. A
 * **project** groups resources inside one workspace. This service owns creating
 * the lazily-materialised **Default** project (so a caller that never mentions a
 * project keeps working), the CRUD and membership operations the routes expose,
 * and `canAccessProject`, the single authorization predicate Phase 4 replaces
 * the ~15 `ownerSub` gates with.
 *
 * Access rule (`canAccessProject`):
 *   - personal project owned by the caller, OR
 *   - org project and the caller is owner/admin of that (currently active) org, OR
 *   - an active org member has a membership row or a bound project key.
 * Every grant requires the matching active workspace and current org standing.
 * Org owner/admin are therefore a superset over every project in their org.
 */
import { randomUUID } from 'node:crypto'
import { requestMemo } from '../requestContext.js'

import type {
  CreateProjectBody,
  Project,
  ProjectMember,
  UpdateProjectBody,
  WorkspaceSummary,
} from '@corevelos/contract'

import { badRequest, conflict, forbidden, notFound } from '../errors.js'
import type {
  ProjectMemberRecord,
  ProjectRecord,
  ProjectRole,
  ProjectStore,
  WorkspaceKind,
} from './store.js'

/** The minimal caller shape the service reasons about — `AuthenticatedUser` fits it. */
export interface ProjectActor {
  sub: string
  organizationId?: string
  role?: string
  /**
   * When the caller authenticated with a project-bound API key, the project it
   * is bound to. A bound key is confined to this one project: it creates only
   * here and sees only this project's resources, regardless of what its owning
   * user could reach through a session. Absent for session callers and legacy
   * unbound keys (which behave exactly as a session does).
   */
  keyProjectId?: string
}

export interface Workspace {
  kind: WorkspaceKind
  id: string
}

/**
 * One org membership as the workspace feed needs it — the trimmed shape the
 * identity/session provider returns (`listActiveOrganizationMemberships`).
 * The route reads memberships from the membership port and hands them here so the service
 * stays free of any WorkOS dependency.
 */
export interface OrgMembershipSummary {
  organizationId: string
  organizationName: string
  role: string
}

/**
 * A resource's attribution, as the access gate reads it. Every registry record
 * (sandbox, snapshot, volume, template) carries these three: who created it, the
 * org it bills to (if any), and the project it belongs to (if the control plane
 * knows one — `null` for a resource that predates the feature or was forgotten
 * across a restart before the reconciler re-attributed it).
 */
export interface ResourceAttribution {
  ownerSub: string
  organizationId?: string | null
  projectId?: string | null
}

/**
 * The narrow project seam the sandbox service depends on, so `CubeSandboxService`
 * carries no knowledge of the project catalog beyond "give me the id to stamp"
 * and "may this caller touch this resource". `ProjectService` implements it; the
 * noop (below) is what an isolated construction with no project system wired uses
 * — resolving every create to `null` and gating on bare ownership, the pre-feature
 * behaviour the resource gates already had.
 */
export interface ProjectResolver {
  /**
   * The project id a create should attribute to: the requested one when the
   * caller may use it and it lives in their active workspace, otherwise the
   * workspace's Default project. `null` only when no project system is wired.
   */
  resolveForCreate(actor: ProjectActor, requestedProjectId: string | undefined): Promise<string | null>
  /**
   * May this caller see and manage this resource? Read and manage are one grant
   * in v1. When the resource carries a project, the answer is
   * {@link ProjectService.canAccessProject} over that project; when it does not
   * (pre-feature or restart-forgotten), it falls back to bare ownership plus the
   * org owner/admin superset over an org-billed resource.
   */
  canAccessResource(actor: ProjectActor, resource: ResourceAttribution): Promise<boolean>
  /**
   * Filter a list of resources to the ones this caller may see — the exact
   * {@link canAccessResource} rule applied across a batch, so a list endpoint
   * returns all *accessible* resources rather than only the caller's own. The
   * result preserves input order.
   */
  filterAccessible<T extends ResourceAttribution>(actor: ProjectActor, resources: readonly T[]): Promise<T[]>
  /**
   * The two ceilings a create must honour for one project, or `null` when the
   * project does not resolve (or no project system is wired). Read by the sandbox
   * service to gate per-project concurrency and spend — attribution the create
   * path already resolved, turned into the limits it is bounded by. A `null`
   * field is "no limit set for this axis".
   */
  projectLimits(
    projectId: string,
  ): Promise<{ maxConcurrentSandboxes: number | null; monthlySpendCapMicros: number | null } | null>
}

/** No project system wired: every create attributes to `null` (pre-feature). */
export const noopProjectResolver: ProjectResolver = {
  resolveForCreate: async () => null,
  // Exactly the pre-feature gate: only the creator, and no org superset. A
  // deployment with no project catalog behaves byte-identically to before.
  canAccessResource: async (actor, resource) => resource.ownerSub === actor.sub,
  filterAccessible: async (actor, resources) =>
    resources.filter((r) => r.ownerSub === actor.sub),
  // No project system → no per-project ceilings; the account guard is the gate.
  projectLimits: async () => null,
}

export interface ProjectServiceOptions {
  store: ProjectStore
  now?: () => number
  /** Required for organization authorization; absence fails closed. */
  isActiveOrganizationMember?: (userSub: string, organizationId: string) => Promise<boolean>
}

/** `proj_` + a lowercase hex suffix. Opaque and server-minted, per the contract. */
const newProjectId = (): string => `proj_${randomUUID().replace(/-/g, '')}`

/** A short lowercase token for disambiguating a clashing slug. */
const shortId = (): string => randomUUID().replace(/-/g, '').slice(0, 8)

const epochToIso = (ms: number): string => new Date(ms).toISOString()

/**
 * A DNS-label slug derived from a display name: lowercase, non-alphanumerics
 * collapsed to single hyphens, trimmed, capped at 63 chars. Empty input (e.g. a
 * name of only punctuation) falls back to `project` so the result is always a
 * valid `ProjectSlugSchema` value.
 */
const slugify = (name: string): string => {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '')
  return base.length > 0 ? base : 'project'
}

/** The record → wire DTO mapper. Epoch-ms columns become ISO strings. */
export const toProjectDto = (record: ProjectRecord): Project => ({
  id: record.id,
  workspaceKind: record.workspaceKind,
  workspaceId: record.workspaceId,
  slug: record.slug,
  name: record.name,
  isDefault: record.isDefault,
  limits: {
    maxConcurrentSandboxes: record.maxConcurrentSandboxes,
    monthlySpendCapMicros: record.monthlySpendCapMicros,
  },
  archivedAt: record.archivedAt === null ? null : epochToIso(record.archivedAt),
  createdAt: epochToIso(record.createdAt),
})

export const toProjectMemberDto = (record: ProjectMemberRecord): ProjectMember => ({
  projectId: record.projectId,
  userSub: record.userSub,
  role: record.role,
  addedAt: epochToIso(record.addedAt),
})

export class ProjectService implements ProjectResolver {
  private readonly store: ProjectStore
  private readonly now: () => number
  private readonly isActiveOrganizationMember: (userSub: string, organizationId: string) => Promise<boolean>

  constructor(options: ProjectServiceOptions) {
    this.store = options.store
    this.isActiveOrganizationMember = options.isActiveOrganizationMember ?? (async () => false)
    this.now = options.now ?? (() => Date.now())
  }

  /** The billing subject / workspace the caller is currently acting in. */
  workspaceOf(actor: ProjectActor): Workspace {
    return actor.organizationId !== undefined
      ? { kind: 'organization', id: actor.organizationId }
      : { kind: 'personal', id: actor.sub }
  }

  /** Owner/admin of the *currently active* org — the superset over its projects. */
  private isOrgManager(actor: ProjectActor, project: ProjectRecord): boolean {
    return (
      project.workspaceKind === 'organization' &&
      actor.organizationId === project.workspaceId &&
      (actor.role === 'owner' || actor.role === 'admin')
    )
  }

  /** A credential acts in exactly one workspace, including unbound credentials. */
  private matchesWorkspace(actor: ProjectActor, kind: WorkspaceKind, id: string): boolean {
    const workspace = this.workspaceOf(actor)
    return workspace.kind === kind && workspace.id === id
  }

  async canAccessProject(actor: ProjectActor, project: ProjectRecord): Promise<boolean> {
    if (!this.matchesWorkspace(actor, project.workspaceKind, project.workspaceId)) return false
    if (actor.keyProjectId !== undefined && actor.keyProjectId !== project.id) return false
    if (project.workspaceKind === 'personal') return true
    if (!await this.isActiveOrganizationMember(actor.sub, project.workspaceId)) return false
    if (actor.keyProjectId === project.id) return true
    if (this.isOrgManager(actor, project)) return true
    return await this.store.getMember(project.id, actor.sub) !== null
  }

  /** Per-request memoized project lookup: eliminates duplicate DB reads across resolveForCreate, canAccessResource, and projectLimits within one HTTP request. */
  private getProjectById(projectId: string): Promise<ProjectRecord | null> {
    return requestMemo(`project-by-id:${projectId}`, () => this.store.getById(projectId))
  }

  /** Workspace standing precedes creator, project-member and key grants. */
  async canAccessResource(actor: ProjectActor, resource: ResourceAttribution): Promise<boolean> {
    const organizationId = resource.organizationId ?? null
    if (organizationId !== (actor.organizationId ?? null)) return false
    // Preserve the creator grant only inside its workspace and current org
    // standing. A personal credential can never exercise this grant on org data.
    if (actor.keyProjectId === undefined && resource.ownerSub === actor.sub) {
      return organizationId === null || await this.isActiveOrganizationMember(actor.sub, organizationId)
    }
    if (resource.projectId != null) {
      const project = await this.getProjectById(resource.projectId)
      if (project !== null) return this.canAccessProject(actor, project)
      // Missing attribution must never turn a project key into a broader grant.
      if (actor.keyProjectId !== undefined) return false
    } else if (actor.keyProjectId !== undefined) return false
    if (organizationId !== null) {
      if (!await this.isActiveOrganizationMember(actor.sub, organizationId)) return false
      return resource.ownerSub === actor.sub || actor.role === 'owner' || actor.role === 'admin'
    }
    return resource.ownerSub === actor.sub
  }

  async filterAccessible<T extends ResourceAttribution>(actor: ProjectActor, resources: readonly T[]): Promise<T[]> {
    // Cache only inside this request: revocation is rechecked on subsequent requests.
    const decisions = new Map<string, Promise<boolean>>()
    const kept: T[] = []
    for (const resource of resources) {
      const key = JSON.stringify([resource.projectId ?? null, resource.organizationId ?? null, resource.ownerSub])
      let allowed = decisions.get(key)
      if (allowed === undefined) {
        allowed = this.canAccessResource(actor, resource)
        decisions.set(key, allowed)
      }
      if (await allowed) kept.push(resource)
    }
    return kept
  }

  /**
   * The workspace's catch-all project, created on first demand. Legacy resources
   * with no project resolve here, so a caller that never mentions a project keeps
   * working. Concurrency-safe: the `ux_projects_one_default` unique index means a
   * racing insert loses, and we re-read the winner rather than surface the clash.
   */
  async getOrCreateDefault(kind: WorkspaceKind, id: string): Promise<ProjectRecord> {
    const existing = await this.store.getDefault(kind, id)
    if (existing !== null) return existing
    const now = this.now()
    const record: ProjectRecord = {
      id: newProjectId(),
      workspaceKind: kind,
      workspaceId: id,
      slug: 'default',
      name: 'Default',
      isDefault: true,
      maxConcurrentSandboxes: null,
      monthlySpendCapMicros: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    }
    try {
      await this.store.insert({ ...record })
      return record
    } catch {
      // Lost the default race, or a non-default project already holds the
      // `default` slug. Re-read the winner; retry once with a distinct slug only
      // if no default exists yet (the slug-clash case).
      const winner = await this.store.getDefault(kind, id)
      if (winner !== null) return winner
      const retry: ProjectRecord = { ...record, id: newProjectId(), slug: `default-${shortId()}` }
      await this.store.insert({ ...retry })
      return retry
    }
  }

  /**
   * Projects the caller can see in their active workspace. Personal workspace →
   * every project (they own it). Org owner/admin → every project in the org.
   * Plain org member → only projects they hold a membership row in.
   */
  async listAccessible(actor: ProjectActor): Promise<ProjectRecord[]> {
    const ws = this.workspaceOf(actor)
    if (ws.kind === 'organization' && !await this.isActiveOrganizationMember(actor.sub, ws.id)) return []
    if (ws.kind === 'personal' || actor.role === 'owner' || actor.role === 'admin') {
      return this.store.listByWorkspace(ws.kind, ws.id)
    }
    const memberships = await this.store.listByMember(actor.sub)
    return memberships.filter(
      (p) => p.workspaceKind === 'organization' && p.workspaceId === ws.id,
    )
  }

  /**
   * The workspaces the caller can switch between: their personal account, plus
   * every organization they are an active member of. `projectCount` is the
   * number of projects they can see inside each — every project for a personal
   * account or an org owner/admin, only their own memberships for a plain org
   * member. The org list is supplied by the route (from the membership port); this service
   * has no WorkOS dependency of its own.
   */
  async listWorkspaces(
    sub: string,
    orgs: ReadonlyArray<OrgMembershipSummary>,
  ): Promise<WorkspaceSummary[]> {
    const workspaces: WorkspaceSummary[] = [
      {
        kind: 'personal',
        id: sub,
        name: 'Personal',
        projectCount: await this.store.countByWorkspace('personal', sub),
      },
    ]
    // The member-role count needs the caller's memberships across every
    // workspace; read once and reuse rather than per org.
    let memberProjects: ProjectRecord[] | null = null
    for (const org of orgs) {
      const manager = org.role === 'owner' || org.role === 'admin'
      let projectCount: number
      if (manager) {
        projectCount = await this.store.countByWorkspace('organization', org.organizationId)
      } else {
        memberProjects ??= await this.store.listByMember(sub)
        projectCount = memberProjects.filter(
          (p) =>
            p.workspaceKind === 'organization' &&
            p.workspaceId === org.organizationId &&
            p.archivedAt === null,
        ).length
      }
      workspaces.push({
        kind: 'organization',
        id: org.organizationId,
        name: org.organizationName,
        role: org.role,
        projectCount,
      })
    }
    return workspaces
  }

  /** Load one project the caller may access, or 404 (never 403 — cross-tenant is invisible). */
  async getAccessible(actor: ProjectActor, projectId: string): Promise<ProjectRecord> {
    const project = await this.store.getById(projectId)
    if (project === null || !(await this.canAccessProject(actor, project))) {
      throw notFound('project not found')
    }
    return project
  }

  /**
   * The project id a create should attribute to (the {@link ProjectResolver}
   * seam). No requested id → the caller's workspace Default (materialised on
   * demand), so a caller that never mentions a project keeps working. A requested
   * id must live in the caller's active workspace and be one they can access —
   * cross-workspace or inaccessible is 404 (never 403), matching every other
   * lookup — and must not be archived. Returns the id to stamp; never `null` (the
   * noop resolver is what returns `null`, and only when no project system is wired).
   */
  async resolveForCreate(actor: ProjectActor, requestedProjectId: string | undefined): Promise<string> {
    return requestMemo('create-project:'+JSON.stringify([actor.sub,actor.organizationId,actor.role,actor.keyProjectId,requestedProjectId]),
      () => this.resolveForCreateUncached(actor, requestedProjectId))
  }
  private async resolveForCreateUncached(actor: ProjectActor, requestedProjectId: string | undefined): Promise<string> {
    const ws = this.workspaceOf(actor)
    if (ws.kind === 'organization' && !await this.isActiveOrganizationMember(actor.sub, ws.id)) throw forbidden('active organization membership is required')
    // A project-bound key creates only in its project. A body that names a
    // different project is a conflict (not silently overridden): the caller
    // asked for something the credential cannot do. The bound project is trusted
    // (authorized at mint) but still re-checked for existence and archival.
    if (actor.keyProjectId !== undefined) {
      if (requestedProjectId !== undefined && requestedProjectId !== actor.keyProjectId) {
        throw conflict(
          'this API key is bound to a different project and cannot create resources in the requested one',
        )
      }
      const bound = await this.getProjectById(actor.keyProjectId)
      if (bound === null || !await this.canAccessProject(actor, bound)) throw notFound('project not found')
      if (bound.archivedAt !== null) throw badRequest('cannot create resources in an archived project')
      return bound.id
    }
    if (requestedProjectId === undefined) {
      const def = await this.getOrCreateDefault(ws.kind, ws.id)
      // Seed the per-request project-by-id memo so downstream `projectLimits(def.id)`
      // inside the same HTTP request reuses the row without a second DB read.
      void requestMemo(`project-by-id:${def.id}`, () => Promise.resolve(def))
      return def.id
    }
    const project = await this.getProjectById(requestedProjectId)
    if (
      project === null ||
      project.workspaceKind !== ws.kind ||
      project.workspaceId !== ws.id ||
      !(await this.canAccessProject(actor, project))
    ) {
      throw notFound('project not found')
    }
    if (project.archivedAt !== null) throw badRequest('cannot create resources in an archived project')
    return project.id
  }

  /**
   * The two ceilings for a project (the {@link ProjectResolver} seam). Reads the
   * record directly — the create path has already resolved and authorized the id,
   * so this is a straight limit lookup, not an access check. `null` when the id
   * no longer resolves (a project archived-then-deleted between resolve and gate,
   * say), in which case the sandbox service falls back to the account guard alone.
   */
  async projectLimits(
    projectId: string,
  ): Promise<{ maxConcurrentSandboxes: number | null; monthlySpendCapMicros: number | null } | null> {
    const project = await this.getProjectById(projectId)
    if (project === null) return null
    return {
      maxConcurrentSandboxes: project.maxConcurrentSandboxes,
      monthlySpendCapMicros: project.monthlySpendCapMicros,
    }
  }

  /** A slug free within the workspace, appending `-N` until one is (derived path only). */
  private async uniqueSlug(ws: Workspace, desired: string): Promise<string> {
    if ((await this.store.getBySlug(ws.kind, ws.id, desired)) === null) return desired
    for (let n = 2; ; n++) {
      const suffix = `-${n}`
      const candidate = `${desired.slice(0, 63 - suffix.length)}${suffix}`
      if ((await this.store.getBySlug(ws.kind, ws.id, candidate)) === null) return candidate
    }
  }

  private assertCanManageWorkspace(actor: ProjectActor, ws: Workspace): void {
    if (ws.kind === 'organization' && actor.role !== 'owner' && actor.role !== 'admin') {
      throw forbidden('only an organization owner or admin can manage projects')
    }
  }

  /**
   * Create a project in the caller's active workspace. Org workspaces require
   * owner/admin. A caller-supplied slug that clashes is a 409; a derived slug is
   * auto-uniquified. The creator becomes an explicit admin member of org projects.
   */
  async create(actor: ProjectActor, body: CreateProjectBody): Promise<ProjectRecord> {
    const ws = this.workspaceOf(actor)
    if (actor.keyProjectId !== undefined) throw forbidden('a project key cannot administer projects')
    this.assertCanManageWorkspace(actor, ws)
    if (ws.kind === 'organization' && !await this.isActiveOrganizationMember(actor.sub, ws.id)) throw forbidden('active organization membership is required')
    let slug: string
    if (body.slug !== undefined) {
      if ((await this.store.getBySlug(ws.kind, ws.id, body.slug)) !== null) {
        throw conflict('a project with that slug already exists')
      }
      slug = body.slug
    } else {
      slug = await this.uniqueSlug(ws, slugify(body.name))
    }
    const now = this.now()
    const record: ProjectRecord = {
      id: newProjectId(),
      workspaceKind: ws.kind,
      workspaceId: ws.id,
      slug,
      name: body.name,
      isDefault: false,
      maxConcurrentSandboxes: body.limits?.maxConcurrentSandboxes ?? null,
      monthlySpendCapMicros: body.limits?.monthlySpendCapMicros ?? null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.insert({ ...record })
    if (ws.kind === 'organization') {
      await this.store.addMember({
        projectId: record.id,
        userSub: actor.sub,
        role: 'admin',
        addedAt: now,
      })
    }
    return record
  }

  /**
   * Rename a project and/or adjust its ceilings. Requires project administration.
   * Limit semantics follow the store: an omitted field is
   * left untouched, an explicit `null` clears the ceiling.
   */
  async update(
    actor: ProjectActor,
    projectId: string,
    body: UpdateProjectBody,
  ): Promise<ProjectRecord> {
    const project = await this.getAccessible(actor, projectId)
    await this.assertCanManageProject(actor, project)
    const updated = await this.store.update({
      id: project.id,
      name: body.name,
      maxConcurrentSandboxes: body.limits?.maxConcurrentSandboxes,
      monthlySpendCapMicros: body.limits?.monthlySpendCapMicros,
      updatedAt: this.now(),
    })
    if (updated === null) throw notFound('project not found')
    return updated
  }

  /** Archive a project. The workspace's default catch-all cannot be archived. */
  async archive(actor: ProjectActor, projectId: string): Promise<ProjectRecord> {
    const project = await this.getAccessible(actor, projectId)
    await this.assertCanManageProject(actor, project)
    if (project.isDefault) throw conflict('the default project cannot be archived')
    const archived = await this.store.archive(project.id, this.now())
    if (archived === null) throw notFound('project not found')
    return archived
  }

  async canManageProject(actor: ProjectActor, projectId: string): Promise<boolean> {
    const project = await this.getAccessible(actor, projectId)
    return this.hasManagerStanding(actor, project)
  }

  private async hasManagerStanding(actor: ProjectActor, project: ProjectRecord): Promise<boolean> {
    if (actor.keyProjectId !== undefined) return false
    if (project.workspaceKind === 'personal' && project.workspaceId === actor.sub) return true
    if (this.isOrgManager(actor, project)) return true
    return (await this.store.getMember(project.id, actor.sub))?.role === 'admin'
  }

  /** Administering membership needs manager standing, not mere access. */
  private async assertCanManageProject(actor: ProjectActor, project: ProjectRecord): Promise<void> {
    // Execution credentials never grant administration, even when their owner is
    // an organization/project administrator.
    if (actor.keyProjectId !== undefined) throw forbidden('a project key cannot administer projects')
    if (await this.hasManagerStanding(actor, project)) return
    throw forbidden('project administration requires an owner or administrator')
  }

  /** Members of an org project. Personal projects have none (ownership is implicit). */
  async listMembers(actor: ProjectActor, projectId: string): Promise<ProjectMemberRecord[]> {
    const project = await this.getAccessible(actor, projectId)
    if (project.workspaceKind !== 'organization') return []
    return this.store.listMembers(project.id)
  }

  /** Add (or re-role) a member of an org project. Personal projects reject this. */
  async addMember(
    actor: ProjectActor,
    projectId: string,
    userSub: string,
    role: ProjectRole,
  ): Promise<ProjectMemberRecord> {
    const project = await this.getAccessible(actor, projectId)
    if (project.workspaceKind !== 'organization') {
      throw badRequest('personal projects do not have members')
    }
    await this.assertCanManageProject(actor, project)
    if (!await this.isActiveOrganizationMember(userSub, project.workspaceId)) {
      throw badRequest('project members must be active members of the organization')
    }
    const record: ProjectMemberRecord = {
      projectId: project.id,
      userSub,
      role,
      addedAt: this.now(),
    }
    await this.store.addMember({ ...record })
    return record
  }

  /** Remove a member from an org project. A no-op removal is a 404. */
  async removeMember(actor: ProjectActor, projectId: string, userSub: string): Promise<void> {
    const project = await this.getAccessible(actor, projectId)
    if (project.workspaceKind !== 'organization') {
      throw badRequest('personal projects do not have members')
    }
    await this.assertCanManageProject(actor, project)
    const removed = await this.store.removeMember(project.id, userSub)
    if (!removed) throw notFound('project member not found')
  }

  /**
   * Drop a user from every project in one workspace. Used when an org member is
   * removed (Phase 5): their project access must vanish with their org standing.
   */
  async removeMemberFromWorkspace(
    kind: WorkspaceKind,
    id: string,
    userSub: string,
  ): Promise<number> {
    return this.store.removeMemberFromWorkspace(kind, id, userSub)
  }
}

/**
 * `projects.ts` — workspaces and projects.
 *
 * A **workspace** is the billing subject: a personal account
 * (`kind: 'personal'`, id = the user's `sub`) or an organization
 * (`kind: 'organization'`, id = its `org_id`). A **project** is a named
 * container of resources inside exactly one workspace — every sandbox,
 * snapshot, volume and template belongs to one — and it is the unit of
 * per-project membership, per-project limits, and the slug that namespaces its
 * resources. The active (workspace, project) pair drives both what a caller is
 * billed to and what they can see.
 *
 * Mirrors the E2B Teams→Projects model: a workspace groups projects; each
 * project groups keys/sandboxes/templates/billing; tier limits apply per
 * project.
 */
import { z } from 'zod'

/** A workspace is either a personal account or an organization. */
export const WorkspaceKindSchema = z.enum(['personal', 'organization'])

/**
 * A project id is server-minted and opaque: `proj_` + a lowercase suffix.
 * Callers pass it back verbatim; they never construct one.
 */
export const ProjectIdSchema = z.string().regex(/^proj_[a-z0-9]+$/, 'must be a project id')

/**
 * The slug namespaces a project's resources and is unique within its workspace.
 * DNS-label shape (lowercase alphanumeric with internal hyphens, ≤63 chars) so
 * a slug can safely appear in a template reference or a URL.
 */
export const ProjectSlugSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'must be a lowercase DNS-label slug')

/** A member's standing within one org project. Personal projects have no member rows. */
export const ProjectRoleSchema = z.enum(['member', 'admin'])

/**
 * Per-project ceilings. Both are optional: an absent value means "no project
 * limit" (the per-user quota and platform guards still apply). `null` on the
 * wire is an explicit clear.
 */
export const ProjectLimitsSchema = z
  .object({
    maxConcurrentSandboxes: z.number().int().min(0).nullish(),
    /** Monthly operational resource budget. Retained storage continues billing. See docs/PROJECT_LIMITS.md. */
    monthlySpendCapMicros: z.number().int().min(0).nullish(),
  })
  .strict()

export const ProjectSchema = z.object({
  id: ProjectIdSchema,
  workspaceKind: WorkspaceKindSchema,
  workspaceId: z.string().min(1),
  slug: ProjectSlugSchema,
  name: z.string().min(1),
  /** The lazily-created catch-all every legacy resource resolves to; not deletable. */
  isDefault: z.boolean(),
  limits: ProjectLimitsSchema,
  /** Set when archived; an archived project takes no new resources but keeps its own. */
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
})

export const ProjectMemberSchema = z.object({
  projectId: ProjectIdSchema,
  userSub: z.string().min(1),
  role: ProjectRoleSchema,
  addedAt: z.string(),
})

/**
 * One entry in the top-bar switcher: a workspace the caller belongs to. `role`
 * is the caller's org role (absent for a personal workspace); `projectCount` is
 * the number of projects they can see inside it.
 */
export const WorkspaceSummarySchema = z.object({
  kind: WorkspaceKindSchema,
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1).optional(),
  projectCount: z.number().int().min(0),
})

// ── request bodies ──────────────────────────────────────────────────────────

export const CreateProjectBodySchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    /** Optional; the server derives a unique slug from the name when omitted. */
    slug: ProjectSlugSchema.optional(),
    limits: ProjectLimitsSchema.optional(),
  })
  .strict()

export const UpdateProjectBodySchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    limits: ProjectLimitsSchema.optional(),
  })
  .strict()

export const AddProjectMemberBodySchema = z
  .object({
    /** The user id to add — must already be an active workspace member. */
    userId: z.string().min(1),
    role: ProjectRoleSchema.default('member'),
  })
  .strict()

export const ProjectIdParamsSchema = z.object({ projectId: ProjectIdSchema })
export const ProjectMemberParamsSchema = z.object({
  projectId: ProjectIdSchema,
  userSub: z.string().min(1),
})

// ── responses ─────────────────────────────────────────────────────────────

export const ListProjectsResponseSchema = z.object({ items: z.array(ProjectSchema) })
export const ListWorkspacesResponseSchema = z.object({ items: z.array(WorkspaceSummarySchema) })
export const ListProjectMembersResponseSchema = z.object({ items: z.array(ProjectMemberSchema) })

// ── inferred types ──────────────────────────────────────────────────────────

export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>
export type ProjectRole = z.infer<typeof ProjectRoleSchema>
export type ProjectLimits = z.infer<typeof ProjectLimitsSchema>
export type Project = z.infer<typeof ProjectSchema>
export type ProjectMember = z.infer<typeof ProjectMemberSchema>
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>
export type CreateProjectBody = z.infer<typeof CreateProjectBodySchema>
export type UpdateProjectBody = z.infer<typeof UpdateProjectBodySchema>
export type AddProjectMemberBody = z.infer<typeof AddProjectMemberBodySchema>
/** As a caller spells it: `role` still optional, defaulted to `member` on parse. */
export type AddProjectMemberBodyInput = z.input<typeof AddProjectMemberBodySchema>
export type ProjectIdParams = z.infer<typeof ProjectIdParamsSchema>
export type ProjectMemberParams = z.infer<typeof ProjectMemberParamsSchema>
export type ListProjectsResponse = z.infer<typeof ListProjectsResponseSchema>
export type ListWorkspacesResponse = z.infer<typeof ListWorkspacesResponseSchema>
export type ListProjectMembersResponse = z.infer<typeof ListProjectMembersResponseSchema>

/**
 * Projects — the workspace's named resource containers, and the switcher feed
 * that lists the workspaces a caller can act in.
 *
 * Every route is human-only (`requireHuman`): project and membership management
 * is a browser-session surface, exactly like organization management, and API
 * keys are refused across it (SDK/CLI project targeting is a deferred follow-up).
 * The service owns authorization — `canAccessProject` behind `getAccessible`,
 * workspace-management gating behind `create`, manager standing behind the
 * membership mutations — so the handlers stay thin: resolve the actor, call the
 * service, map to the wire DTO, and record the audit row on every mutation.
 *
 * Cross-tenant stays invisible: a project the caller cannot access is a 404, not
 * a 403, because the service raises `notFound` from `getAccessible`.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

import {
  AddProjectMemberBodySchema,
  CreateProjectBodySchema,
  ErrorResponseSchema,
  ListProjectMembersResponseSchema,
  ListProjectsResponseSchema,
  ListWorkspacesResponseSchema,
  ProjectIdParamsSchema,
  ProjectMemberParamsSchema,
  ProjectMemberSchema,
  ProjectSchema,
  UpdateProjectBodySchema,
} from '@corevelos/contract'

import { forbidden } from '../errors.js'
import { requireUser, type AuthActor } from '../ports/auth.js'
import {
  singleWorkspaceMembershipProvider,
  type WorkspaceMembershipProvider,
} from '../ports/projects.js'
import { toProjectDto, toProjectMemberDto } from '../projects/service.js'

const TAGS = ['projects'] as const
const SECURITY = [{ bearerAuth: [] }] as const
const AcceptedResponseSchema = z.object({ accepted: z.literal(true) })

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

/**
 * Projects are a browser-session surface. A key credential carries no `role`
 * claim and cannot be a project member either, so it could only ever act in a
 * personal workspace it happens to own — a capability with no product use yet
 * and a footgun otherwise. Refuse it outright, as organization management does.
 */
function requireHuman(request: Parameters<typeof requireUser>[0]): AuthActor {
  const user = requireUser(request)
  if (user.viaApiKey) {
    throw forbidden('API keys cannot manage projects. Sign in with a browser session.')
  }
  return user
}

export interface ProjectRoutesOptions {
  memberships?: WorkspaceMembershipProvider
}

const projectRoutes: FastifyPluginAsyncZod<ProjectRoutesOptions> = async (fastify, opts) => {
  const memberships = opts.memberships ?? singleWorkspaceMembershipProvider
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.get(
    '/workspaces',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List the workspaces the caller can switch between',
        response: { 200: ListWorkspacesResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      const orgs = await memberships.listActiveOrganizationMemberships(user.sub)
      const items = await fastify.projects.listWorkspaces(user.sub, orgs)
      return { items }
    },
  )

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List the projects the caller can see in their active workspace',
        response: { 200: ListProjectsResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      // Materialise the workspace's Default project on first demand so the list
      // is never empty for a caller who owns/manages the workspace, and so
      // legacy resources always have a project to resolve to.
      const ws = fastify.projects.workspaceOf(user)
      await fastify.projects.getOrCreateDefault(ws.kind, ws.id)
      const projects = await fastify.projects.listAccessible(user)
      return { items: projects.map(toProjectDto) }
    },
  )

  fastify.post(
    '/',
    {
      config: { rateLimit: { max: 30, timeWindow: 60 * 60 * 1000 } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a project in the active workspace',
        body: CreateProjectBodySchema,
        response: { 201: ProjectSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireHuman(request)
      const project = await fastify.projects.create(user, request.body)
      fastify.audit.record(user, {
        action: 'project.created',
        resourceType: 'project',
        resourceId: project.id,
        details: {
          workspaceKind: project.workspaceKind,
          slug: project.slug,
          name: project.name,
        },
      })
      reply.code(201)
      return toProjectDto(project)
    },
  )

  fastify.get(
    '/:projectId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read one project the caller can access',
        params: ProjectIdParamsSchema,
        response: { 200: ProjectSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      const project = await fastify.projects.getAccessible(user, request.params.projectId)
      return toProjectDto(project)
    },
  )

  fastify.patch(
    '/:projectId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Rename a project or adjust its ceilings',
        params: ProjectIdParamsSchema,
        body: UpdateProjectBodySchema,
        response: { 200: ProjectSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      const project = await fastify.projects.update(user, request.params.projectId, request.body)
      fastify.audit.record(user, {
        action: 'project.updated',
        resourceType: 'project',
        resourceId: project.id,
        details: {
          name: project.name,
          maxConcurrentSandboxes: project.maxConcurrentSandboxes,
          monthlySpendCapMicros: project.monthlySpendCapMicros,
        },
      })
      return toProjectDto(project)
    },
  )

  fastify.post(
    '/:projectId/archive',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Archive a project (the workspace default cannot be archived)',
        params: ProjectIdParamsSchema,
        response: { 200: ProjectSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      const project = await fastify.projects.archive(user, request.params.projectId)
      fastify.audit.record(user, {
        action: 'project.archived',
        resourceType: 'project',
        resourceId: project.id,
      })
      return toProjectDto(project)
    },
  )

  fastify.get(
    '/:projectId/members',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List the members of an org project',
        params: ProjectIdParamsSchema,
        response: { 200: ListProjectMembersResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      const members = await fastify.projects.listMembers(user, request.params.projectId)
      return { items: members.map(toProjectMemberDto) }
    },
  )

  fastify.post(
    '/:projectId/members',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Add or re-role a member of an org project',
        params: ProjectIdParamsSchema,
        body: AddProjectMemberBodySchema,
        response: { 201: ProjectMemberSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireHuman(request)
      const member = await fastify.projects.addMember(
        user,
        request.params.projectId,
        request.body.userId,
        request.body.role,
      )
      fastify.audit.record(user, {
        action: 'project_member.added',
        resourceType: 'project_member',
        resourceId: member.userSub,
        details: { projectId: member.projectId, role: member.role },
      })
      reply.code(201)
      return toProjectMemberDto(member)
    },
  )

  fastify.delete(
    '/:projectId/members/:userSub',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Remove a member from an org project',
        params: ProjectMemberParamsSchema,
        response: { 200: AcceptedResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      await fastify.projects.removeMember(user, request.params.projectId, request.params.userSub)
      fastify.audit.record(user, {
        action: 'project_member.removed',
        resourceType: 'project_member',
        resourceId: request.params.userSub,
        details: { projectId: request.params.projectId },
      })
      return { accepted: true as const }
    },
  )
}

export default projectRoutes

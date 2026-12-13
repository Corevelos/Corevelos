/**
 * Schedule management routes — `/api/v1/schedules`.
 *
 * Session **and** API-key auth, like `/webhooks`: a schedule is automation
 * surface, not credential management. A key-created schedule binds that key,
 * so every sandbox it fires is attributed to the key in the ledger
 * (`openedByKeyId`) and the key's own usage view — per-key attribution
 * already exists, and this is its standing-create form.
 *
 * Tenant isolation follows the billing identity (`organizationId ?? sub`),
 * the webhook rule: another subject's schedule id reads as `404`, never
 * `403` — the no-enumeration discipline the rest of the surface follows.
 *
 * Nothing here fires anything: the tick loop in the service does that, and
 * the create it performs is the same one this route validates.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'

import {
  ErrorResponseSchema,
  ListSchedulesResponseSchema,
  IsoTimestampSchema,
  ListScheduleJobRunsSchema,
  ScheduleJobRunSchema,
  MAX_SCHEDULES_PER_SUBJECT,
  ScheduleIdParamsSchema,
  ScheduleSchema,
  type ContractLimits,
} from '@corevelos/contract'

import { AppError, conflict, quotaExceeded } from '../errors.js'
import { requireUser } from '../ports/auth.js'
import { createControlPlaneSchemas } from '../schemas.js'
import {
  ScheduleCronError,
  ScheduleQuotaError,
  ScheduleWebhookRequiredError,
  scheduleToDto,
  type SchedulesService,
} from '../schedules/service.js'

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  402: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

const TAGS = ['schedules'] as const
const SECURITY = [{ bearerAuth: [] }] as const

/** Schedule creation is rare and arms a standing create; keep the cap tight. */
const MUTATE_RATE_LIMIT = { max: 20, timeWindow: 60 * 60 * 1000 } as const

/** A 204 has no body; the webhook delete route established this spelling. */
const z204 = z.null()

declare module 'fastify' {
  interface FastifyInstance {
    schedules: SchedulesService
  }
}

/** The billing subject the caller acts for — the identity schedules belong to. */
function subjectOfRequest(request: FastifyRequest): string {
  const user = requireUser(request)
  return user.organizationId ?? user.sub
}

/** Maps the service's refusals onto the HTTP surface they already mean. */
function throwScheduleError(error: unknown): never {
  if (error instanceof ScheduleWebhookRequiredError) {
    throw new AppError(400, 'webhook_required', error.message)
  }
  if (error instanceof ScheduleQuotaError) {
    throw quotaExceeded(error.message, { max: error.max })
  }
  if (error instanceof ScheduleCronError) {
    throw new AppError(400, 'invalid_cron', error.message)
  }
  throw error
}

export interface ScheduleRoutesOptions {
  /** Deployment execution ceilings served by `/api/v1/limits` (defaults to `DEFAULT_LIMITS`). */
  limits?: ContractLimits
}

const scheduleRoutes: FastifyPluginAsyncZod<ScheduleRoutesOptions> = async (fastify, opts) => {
  const { CreateScheduleBodySchema, UpdateScheduleBodySchema } = createControlPlaneSchemas(opts.limits)
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.post(
    '/',
    {
      config: { rateLimit: MUTATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a scheduled sandbox',
        description:
          'A cron expression plus a sandbox configuration. The control plane creates a sandbox at the scheduled time (UTC, five fields) and optionally runs a timed command and releases the sandbox. Standard quota, spend and template-ownership rules apply. A registered webhook endpoint is required for `schedule.fired` and `schedule.failed`. At most ' +
          `${MAX_SCHEDULES_PER_SUBJECT} schedules per organization. Works with session or API-key auth; a key-created schedule attributes every sandbox it fires to that key.`,
        body: CreateScheduleBodySchema,
        response: { 201: ScheduleSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const body = request.body
      // Resolve the project the same way a sandbox create does: a bound key forces
      // its project (409 on a conflicting body), a session uses the body's project
      // or the workspace Default. The resolved id is stamped back into the stored
      // create body so the fire names the same project the schedule is bound to.
      const projectId = await fastify.projects.resolveForCreate(
        user,
        (body.sandbox as { projectId?: string }).projectId,
      )
      const createBody = { ...body.sandbox, projectId }
      let created
      try {
        created = await fastify.schedules.createSchedule({
          subjectId: subjectOfRequest(request),
          ownerSub: user.sub,
          organizationId: user.organizationId ?? null,
          projectId,
          keyId: user.viaApiKey === true ? (user.apiKeyId ?? null) : null,
          name: body.name ?? null,
          cron: body.cron,
          createBody,
          ...(body.job === undefined ? {} : { job: body.job }),
          enabled: body.enabled,
        })
      } catch (error) {
        throwScheduleError(error)
      }
      // The cron line and the label are telling context; the create body is
      // the owner's own request, echoed by the read routes anyway.
      fastify.audit.record(user, {
        action: 'schedule.created',
        resourceType: 'schedule',
        resourceId: created.scheduleId,
        details: { cron: created.cron, name: created.name, projectId },
      })
      reply.code(201)
      return scheduleToDto(created)
    },
  )

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List schedules',
        description:
          'Every schedule the caller’s organization holds, newest first, with each one’s next fire, last outcome, and stored create body.',
        response: { 200: ListSchedulesResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireUser(request)
      const schedules = await fastify.schedules.listSchedules(subjectOfRequest(request))
      // Project-gated like every other resource list: a plain member sees only
      // schedules in projects they can access; a project-bound key sees only its
      // project's. Legacy (null-project) schedules fall back to the owner/org rule.
      const visible = await fastify.projects.filterAccessible(user, schedules)
      return { schedules: visible.map(scheduleToDto) }
    },
  )

  const readOne = async (request: FastifyRequest) => {
    const user = requireUser(request)
    const { scheduleId } = request.params as { scheduleId: string }
    const schedule = await fastify.schedules.getSchedule(subjectOfRequest(request), scheduleId)
    // 404 (never 403) when the schedule is in a project the caller cannot access —
    // the same no-enumeration rule the rest of the surface follows.
    if (schedule === null || !(await fastify.projects.canAccessResource(user, schedule))) {
      throw new AppError(404, 'not_found', `Schedule ${scheduleId} was not found.`)
    }
    return schedule
  }

  fastify.get(
    '/:scheduleId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read one schedule',
        response: { 200: ScheduleSchema, ...ERRORS },
        params: ScheduleIdParamsSchema,
      },
    },
    async (request) => scheduleToDto(await readOne(request)),
  )

  fastify.get('/:scheduleId/runs', {
    schema: { tags: TAGS, security: SECURITY, params: ScheduleIdParamsSchema,
      querystring: z.object({ before: IsoTimestampSchema.optional() }), response: { 200: ListScheduleJobRunsSchema, ...ERRORS } },
  }, async request => {
    const schedule = await readOne(request)
    return fastify.schedules.listRuns(schedule.scheduleId, request.query.before ? Date.parse(request.query.before) : undefined)
  })

  fastify.get('/:scheduleId/runs/:runAt', {
    schema: { tags: TAGS, security: SECURITY, params: ScheduleIdParamsSchema.extend({ runAt: IsoTimestampSchema }),
      response: { 200: ScheduleJobRunSchema, ...ERRORS } },
  }, async (request, reply) => {
    const schedule = await readOne(request)
    const run = await fastify.schedules.getRun(schedule.scheduleId, Date.parse(request.params.runAt))
    if (!run) throw new AppError(404, 'not_found', 'Scheduled job run was not found.')
    reply.header('Cache-Control', 'no-store')
    return run
  })

  fastify.patch(
    '/:scheduleId',
    {
      config: { rateLimit: MUTATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Update a schedule',
        description:
          'Changes the label, the cron expression, the stored create body, or the enabled flag. A new cron is validated like a new schedule’s (including the never-fires check); re-enabling schedules from that moment — never the backlog of runs missed while disabled.',
        body: UpdateScheduleBodySchema,
        params: ScheduleIdParamsSchema,
        response: { 200: ScheduleSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireUser(request)
      const existing = await readOne(request)
      const body = request.body
      const { scheduleId } = request.params as { scheduleId: string }
      let createBody: typeof body.sandbox
      if (body.sandbox !== undefined) {
        const requestedProjectId = (body.sandbox as { projectId?: string }).projectId
        if (existing.projectId !== null) {
          if (requestedProjectId !== undefined && requestedProjectId !== existing.projectId) {
            throw conflict(
              'A schedule is bound to its original project; create a new schedule to target a different project.',
            )
          }
          createBody = { ...body.sandbox, projectId: existing.projectId }
        } else {
          if (
            user.keyProjectId !== undefined &&
            requestedProjectId !== undefined &&
            requestedProjectId !== user.keyProjectId
          ) {
            throw conflict(
              'this API key is bound to a different project and cannot update a schedule to target the requested one',
            )
          }
          createBody = body.sandbox
        }
      }
      let updated
      try {
        updated = await fastify.schedules.updateSchedule(subjectOfRequest(request), scheduleId, {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.cron === undefined ? {} : { cron: body.cron }),
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(createBody === undefined ? {} : { createBody }),
          ...(body.job === undefined ? {} : { job: body.job }),
        })
      } catch (error) {
        throwScheduleError(error)
      }
      if (updated === null) {
        throw new AppError(404, 'not_found', `Schedule ${scheduleId} was not found.`)
      }
      fastify.audit.record(user, {
        action: 'schedule.updated',
        resourceType: 'schedule',
        resourceId: scheduleId,
        details: { cron: updated.cron, enabled: updated.enabled },
      })
      return scheduleToDto(updated)
    },
  )

  fastify.delete(
    '/:scheduleId',
    {
      config: { rateLimit: MUTATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete a schedule',
        description: 'Deletes the schedule. Idempotent: an unknown or already-deleted id answers 204. Sandboxes a past fire created are unaffected.',
        params: ScheduleIdParamsSchema,
        response: { 204: z204, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const { scheduleId } = request.params as { scheduleId: string }
      const existing = await fastify.schedules.getSchedule(subjectOfRequest(request), scheduleId)
      // Only a schedule the caller can access is theirs to delete; one they cannot
      // see answers the same idempotent 204 as an unknown id (no enumeration).
      if (existing !== null && (await fastify.projects.canAccessResource(user, existing))) {
        await fastify.schedules.deleteSchedule(subjectOfRequest(request), scheduleId)
        // Recorded only for a delete that actually happened — the idempotent
        // 204 for an unknown id is a no-op, not an action worth a row.
        fastify.audit.record(user, {
          action: 'schedule.deleted',
          resourceType: 'schedule',
          resourceId: scheduleId,
          details: { cron: existing.cron, name: existing.name },
        })
      }
      reply.code(204)
      return null
    },
  )
}

export default scheduleRoutes

/**
 * Agent Swarm routes, mounted at `/api/v1/swarms`.
 *
 * A swarm fans out N coding-agent tasks across N sandboxes (fresh from a
 * template or forked from a prepared source sandbox), drives each worker's
 * in-sandbox Agent Runtime, records a durable event log, and can collect git
 * patches, merge them into an integration sandbox, verify and preview.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

import {
  AgentInterruptResponseSchema,
  ErrorResponseSchema,
  ListSwarmsQuerySchema,
  ListSwarmsResponseSchema,
  SwarmCancelBodySchema,
  SwarmDetailSchema,
  SwarmEventsQuerySchema,
  SwarmEventsResponseSchema,
  SwarmIdParamsSchema,
  SwarmSchema,
  SwarmTaskParamsSchema,
  SwarmTaskPatchSchema,
  SwarmTaskSchema,
  SwarmTaskSteerBodySchema,
  SwarmTaskSteerResponseSchema,
  CreateSwarmBodySchema,
} from '@corevelos/contract'

import { requireUser } from '../ports/auth.js'
import type { SwarmService } from '../swarms/service.js'

declare module 'fastify' {
  interface FastifyInstance {
    swarms: SwarmService
  }
}

const TAGS = ['swarms']
const SECURITY = [{ bearerAuth: [] }]
const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  402: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  413: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

const z204 = z.null()

const swarmRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.post(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create an agent swarm',
        description:
          'Fan out 1–64 coding-agent tasks across sandboxes. Workers are created from a template or forked from a running source sandbox (prepare once, fork N copies), driven concurrently up to `concurrency`, and tracked in a durable event log. Returns immediately with the swarm detail; follow `/swarms/{id}/events`. Pass `integration` to collect each worker’s git patch, merge into an integration sandbox, run a verify command and expose a preview port. `idempotencyKey` makes retries safe.',
        body: CreateSwarmBodySchema,
        response: { 200: SwarmDetailSchema, 201: SwarmDetailSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const result = await fastify.swarms.create(user, request.body)
      if (result.created) {
        fastify.audit.record(user, {
          action: 'swarm.created',
          resourceType: 'swarm',
          resourceId: result.detail.swarm.id,
          details: {
            mode: result.detail.swarm.mode,
            taskCount: result.detail.swarm.taskCount,
            concurrency: result.detail.swarm.concurrency,
          },
        })
      }
      return reply.code(result.created ? 201 : 200).send(result.detail)
    },
  )

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List agent swarms',
        description: 'Every swarm the caller can access in the active workspace, newest first.',
        querystring: ListSwarmsQuerySchema,
        response: { 200: ListSwarmsResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.swarms.list(requireUser(request), request.query),
  )

  fastify.get(
    '/:swarmId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one swarm with its tasks',
        params: SwarmIdParamsSchema,
        response: { 200: SwarmDetailSchema, ...ERRORS },
      },
    },
    async (request) => fastify.swarms.get(requireUser(request), request.params.swarmId),
  )

  fastify.delete(
    '/:swarmId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Cancel and delete a swarm',
        description:
          'Cancels any active workers (killing their sandboxes and fork snapshots), then deletes the swarm row and its event log. Idempotent: deleting an already-terminal swarm cleans up its sandboxes and removes it.',
        params: SwarmIdParamsSchema,
        response: { 204: z204, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      await fastify.swarms.purge(user, request.params.swarmId)
      fastify.audit.record(user, {
        action: 'swarm.deleted',
        resourceType: 'swarm',
        resourceId: request.params.swarmId,
      })
      return reply.code(204).send(null)
    },
  )

  fastify.get(
    '/:swarmId/events',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read swarm events',
        description:
          'Cursor-paged log of swarm, task, normalized agent, integration and error events. Use `after` to resume and `waitMs` to long-poll; optionally filter by `taskId` and comma-separated `types`.',
        params: SwarmIdParamsSchema,
        querystring: SwarmEventsQuerySchema,
        response: { 200: SwarmEventsResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.swarms.events(requireUser(request), request.params.swarmId, request.query),
  )

  fastify.post(
    '/:swarmId/collect',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Collect worker patches and run integration',
        description:
          'Collects the git diff from every completed worker sandbox that has not been collected yet. When `integration` is enabled and every task is terminal, applies the patches to the integration sandbox, runs `verifyCommand`, and records the result and preview path.',
        params: SwarmIdParamsSchema,
        response: { 200: SwarmDetailSchema, ...ERRORS },
      },
    },
    async (request) => fastify.swarms.collect(requireUser(request), request.params.swarmId),
  )

  fastify.post(
    '/:swarmId/cancel',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Cancel a swarm',
        description:
          'Interrupts running workers, marks non-terminal tasks cancelled, and (by default) kills all worker sandboxes and deletes their fork snapshots. A terminal swarm is returned unchanged unless `killSandboxes` is explicitly true (which still cleans up its sandboxes).',
        params: SwarmIdParamsSchema,
        body: SwarmCancelBodySchema,
        response: { 200: SwarmDetailSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireUser(request)
      const detail = await fastify.swarms.cancel(user, request.params.swarmId, request.body)
      fastify.audit.record(user, {
        action: 'swarm.cancelled',
        resourceType: 'swarm',
        resourceId: request.params.swarmId,
        details: { killSandboxes: request.body.killSandboxes },
      })
      return detail
    },
  )

  fastify.get(
    '/:swarmId/tasks/:taskId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one swarm task',
        params: SwarmTaskParamsSchema,
        response: { 200: SwarmTaskSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.swarms.getTask(requireUser(request), request.params.swarmId, request.params.taskId),
  )

  fastify.get(
    '/:swarmId/tasks/:taskId/patch',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get a task’s collected git patch',
        description:
          'Returns the git diff collected from the worker sandbox (`git add -A && git diff --cached --binary`), plus shortstat. Call `/collect` first if the task completed with `autoCleanup` disabled and its patch has not been captured yet.',
        params: SwarmTaskParamsSchema,
        response: { 200: SwarmTaskPatchSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.swarms.getTaskPatch(requireUser(request), request.params.swarmId, request.params.taskId),
  )

  fastify.post(
    '/:swarmId/tasks/:taskId/steer',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Steer a running swarm task',
        description:
          'Interrupts the task’s current agent turn and immediately queues the new prompt in the same conversation, preserving its history. Polling picks up the new prompt automatically.',
        params: SwarmTaskParamsSchema,
        body: SwarmTaskSteerBodySchema,
        response: { 200: SwarmTaskSteerResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.swarms.steerTask(
        requireUser(request),
        request.params.swarmId,
        request.params.taskId,
        request.body,
      ),
  )

  fastify.post(
    '/:swarmId/tasks/:taskId/interrupt',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Interrupt a running swarm task',
        description:
          'Stops the task’s current agent turn. The task settles as `interrupted` (or is re-polled if a new prompt arrives).',
        params: SwarmTaskParamsSchema,
        response: { 200: AgentInterruptResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.swarms.interruptTask(requireUser(request), request.params.swarmId, request.params.taskId),
  )
}

export default swarmRoutes

/**
 * Webhook management routes — `/api/v1/webhooks`.
 *
 * Session **and** API-key auth, unlike `/keys`: a webhook is automation
 * surface, not credential management. A program that runs agents is exactly
 * the thing that wants to register an endpoint for sandbox lifecycle events,
 * and it holds a key, not a browser session.
 *
 * Tenant isolation follows the billing identity rather than the minting user:
 * an endpoint belongs to the subject (`organizationId ?? sub`) that created
 * it, because the events it can receive are that subject's events. Another
 * subject's webhook id reads as `404`, never `403` — the same no-enumeration
 * rule the rest of the surface follows.
 *
 * The signing secret appears on exactly two responses — create and rotate —
 * and on neither read. There is no fetch-it-again route by design.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'

import {
  CreateWebhookBodySchema,
  CreateWebhookResponseSchema,
  ErrorResponseSchema,
  ListWebhookDeliveriesQuerySchema,
  ListWebhookDeliveriesResponseSchema,
  ListWebhooksResponseSchema,
  MAX_WEBHOOKS_PER_SUBJECT,
  RedeliverWebhookResponseSchema,
  RotateWebhookResponseSchema,
  UpdateWebhookBodySchema,
  WebhookEndpointSchema,
  WebhookDeliveryIdParamsSchema,
  WebhookIdParamsSchema,
} from '@corevelos/contract'

import { AppError, conflict, quotaExceeded } from '../errors.js'
import { requireUser } from '../ports/auth.js'
import { deliveryToDto, endpointToDto, WebhookQuotaError, type WebhookService } from '../webhooks/service.js'

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

const TAGS = ['webhooks'] as const
const SECURITY = [{ bearerAuth: [] }] as const

/** Registration and rotation are rare and mint secrets; keep the cap tight. */
const MUTATE_RATE_LIMIT = { max: 20, timeWindow: 60 * 60 * 1000 } as const

/** A 204 has no body; the sandbox kill route established this spelling. */
const z204 = z.null()

declare module 'fastify' {
  interface FastifyInstance {
    webhooks: WebhookService
  }
}

/** The billing subject the caller acts for — the identity webhooks belong to. */
function subjectOfRequest(request: FastifyRequest): string {
  const user = requireUser(request)
  return user.organizationId ?? user.sub
}

async function canManageWebhook(fastify: FastifyInstance, request: FastifyRequest, endpoint: NonNullable<Awaited<ReturnType<WebhookService['getEndpoint']>>>): Promise<boolean> {
  const user = requireUser(request)
  if (endpoint.subjectId !== subjectOfRequest(request)) return false
  if (endpoint.projectId === null) {
    return !user.viaApiKey && (user.organizationId === undefined || user.role === 'owner' || user.role === 'admin')
  }
  try {
    await fastify.projects.getAccessible(user, endpoint.projectId)
    return true
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) return false
    throw error
  }
}

async function assertVisibleWebhook(fastify: FastifyInstance, request: FastifyRequest, webhookId: string) {
  const endpoint = await fastify.webhooks.getEndpoint(webhookId)
  if (endpoint === null || !await canManageWebhook(fastify, request, endpoint)) {
    throw new AppError(404, 'not_found', `Webhook ${webhookId} was not found.`)
  }
  return endpoint
}

const webhookRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.post(
    '/',
    {
      config: { rateLimit: MUTATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Register a webhook endpoint',
        description:
          'Registers a URL to receive signed lifecycle-event POSTs (`sandbox.created`, `sandbox.paused`, `sandbox.resumed`, `sandbox.killed`, `sandbox.timed_out`, `snapshot.created`). The signing secret `whsec_…` is returned **exactly once** — deliveries carry it as the `x-corevelos-signature` HMAC; verify with the SDKs’ `verifyWebhookSignature`. At most ' +
          `${MAX_WEBHOOKS_PER_SUBJECT} endpoints per organization. Works with session or API-key auth.`,
        body: CreateWebhookBodySchema,
        response: { 201: CreateWebhookResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const service = fastify.webhooks
      // Resolve the endpoint's project scope. A bound key is confined to its
      // project (409 on a conflicting body); a session may name an accessible
      // project in its workspace, or omit it for a workspace-wide endpoint.
      const requested = request.body.projectId
      let projectId: string | null
      if (user.keyProjectId !== undefined) {
        if (requested !== undefined && requested !== user.keyProjectId) {
          throw conflict(
            'this API key is bound to a different project and cannot register a webhook for the requested one',
          )
        }
        projectId = await fastify.projects.resolveForCreate(user, requested)
      } else if (requested === undefined) {
        if (user.viaApiKey || (user.organizationId !== undefined && user.role !== 'owner' && user.role !== 'admin')) {
          throw new AppError(403, 'forbidden', 'Workspace-wide webhooks require a workspace administrator session.')
        }
        projectId = null
      } else {
        const project = await fastify.projects.getAccessible(user, requested)
        const wsId = user.organizationId ?? user.sub
        const wsKind = user.organizationId !== undefined ? 'organization' : 'personal'
        if (project.workspaceKind !== wsKind || project.workspaceId !== wsId) {
          throw new AppError(404, 'not_found', 'project not found')
        }
        projectId = project.id
      }
      let created
      try {
        created = await service.createEndpoint(subjectOfRequest(request), {
          url: request.body.url,
          events: request.body.events,
          description: request.body.description ?? null,
          projectId,
        })
      } catch (error) {
        if (error instanceof WebhookQuotaError) {
          throw quotaExceeded(error.message, { max: error.max })
        }
        throw error
      }
      // The URL and the event list are telling context; the whsec_ secret is
      // not, and never enters a row.
      fastify.audit.record(user, {
        action: 'webhook.registered',
        resourceType: 'webhook_endpoint',
        resourceId: created.endpoint.webhookId,
        details: { url: created.endpoint.url, eventTypes: created.endpoint.events, projectId },
      })
      reply.header('cache-control', 'no-store')
      reply.header('pragma', 'no-cache')
      reply.code(201)
      return { ...endpointToDto(created.endpoint), secret: created.secret }
    },
  )

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List webhook endpoints',
        description: 'Every endpoint registered by the caller’s organization, newest last. Never includes secrets.',
        response: { 200: ListWebhooksResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const endpoints = await fastify.webhooks.listEndpoints(subjectOfRequest(request))
      const visible = []
      for (const endpoint of endpoints) if (await canManageWebhook(fastify, request, endpoint)) visible.push(endpointToDto(endpoint))
      return { webhooks: visible }
    },
  )

  fastify.get(
    '/:webhookId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read one webhook endpoint',
        response: { 200: WebhookEndpointSchema, ...ERRORS },
        params: WebhookIdParamsSchema,
      },
    },
    async (request) => {
      const endpoint = await assertVisibleWebhook(fastify, request, request.params.webhookId)
      return endpointToDto(endpoint)
    },
  )

  fastify.patch(
    '/:webhookId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Update a webhook endpoint',
        description:
          'Changes the URL, the subscribed event types, or the description. Applies to future events only — deliveries already queued keep the payload and URL they were queued with.',
        body: UpdateWebhookBodySchema,
        params: WebhookIdParamsSchema,
        response: { 200: WebhookEndpointSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireUser(request)
      await assertVisibleWebhook(fastify, request, request.params.webhookId)
      const updated = await fastify.webhooks.updateEndpoint(request.params.webhookId, request.body)
      if (updated === null) {
        throw new AppError(404, 'not_found', `Webhook ${request.params.webhookId} was not found.`)
      }
      fastify.audit.record(user, {
        action: 'webhook.updated',
        resourceType: 'webhook_endpoint',
        resourceId: request.params.webhookId,
        details: { url: updated.url, eventTypes: updated.events },
      })
      return endpointToDto(updated)
    },
  )

  fastify.post(
    '/:webhookId/rotate',
    {
      config: { rateLimit: MUTATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Rotate the signing secret',
        description:
          'Mints a new `whsec_…` secret and returns it **exactly once**. The previous secret stops signing immediately; deliveries already queued are signed with the secret in force at their attempt time.',
        params: WebhookIdParamsSchema,
        response: { 200: RotateWebhookResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      await assertVisibleWebhook(fastify, request, request.params.webhookId)
      const rotated = await fastify.webhooks.rotateSecret(request.params.webhookId)
      if (rotated === null) {
        throw new AppError(404, 'not_found', `Webhook ${request.params.webhookId} was not found.`)
      }
      // Rotation's whole story is "a new secret exists now" — the secret itself
      // stays out of the row, exactly as it stays out of every read.
      fastify.audit.record(user, {
        action: 'webhook.secret_rotated',
        resourceType: 'webhook_endpoint',
        resourceId: request.params.webhookId,
      })
      reply.header('cache-control', 'no-store')
      reply.header('pragma', 'no-cache')
      return rotated
    },
  )

  fastify.delete(
    '/:webhookId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete a webhook endpoint',
        description: 'Deletes the endpoint and its delivery history. Idempotent: an unknown or already-deleted id answers 204.',
        params: WebhookIdParamsSchema,
        response: { 204: z204, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const endpoint = await fastify.webhooks.getEndpoint(request.params.webhookId)
      if (endpoint !== null && await canManageWebhook(fastify, request, endpoint)) {
        await fastify.webhooks.deleteEndpoint(request.params.webhookId)
        // Recorded only for a delete that actually happened — the idempotent
        // 204 for an unknown id is a no-op, not an action worth a row.
        fastify.audit.record(user, {
          action: 'webhook.deleted',
          resourceType: 'webhook_endpoint',
          resourceId: request.params.webhookId,
          details: { url: endpoint.url, eventTypes: endpoint.events },
        })
      }
      reply.code(204)
      return null
    },
  )

  fastify.get(
    '/:webhookId/deliveries',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List deliveries',
        description: 'Delivery attempts for this endpoint, newest first, with a cursor for paging. Does not echo payload bodies.',
        params: WebhookIdParamsSchema,
        querystring: ListWebhookDeliveriesQuerySchema,
        response: { 200: ListWebhookDeliveriesResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      await assertVisibleWebhook(fastify, request, request.params.webhookId)
      const query = request.query
      const page = await fastify.webhooks.listDeliveries(request.params.webhookId, {
        ...(query.status === undefined ? {} : { status: query.status }),
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      })
      return {
        deliveries: page.deliveries.map(deliveryToDto),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      }
    },
  )

  fastify.post(
    '/:webhookId/deliveries/:deliveryId/redeliver',
    {
      config: { rateLimit: MUTATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Redeliver an event',
        description:
          'Queues a fresh delivery of a past event’s exact payload bytes — a new delivery id, so the original’s attempt history is never rewritten.',
        params: WebhookDeliveryIdParamsSchema,
        response: { 202: RedeliverWebhookResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      await assertVisibleWebhook(fastify, request, request.params.webhookId)
      const queued = await fastify.webhooks.redeliver(request.params.webhookId, request.params.deliveryId)
      if (queued === null) {
        throw new AppError(404, 'not_found', `Delivery ${request.params.deliveryId} was not found.`)
      }
      fastify.audit.record(user, {
        action: 'webhook.redelivered',
        resourceType: 'webhook_endpoint',
        resourceId: request.params.webhookId,
        details: { deliveryId: request.params.deliveryId },
      })
      reply.code(202)
      return { deliveryId: queued.deliveryId, status: 'queued' as const }
    },
  )
}

export default webhookRoutes

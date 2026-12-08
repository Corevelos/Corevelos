/**
 * Core API key management routes — `/api/v1/keys`.
 *
 * Session-token auth only: a key cannot mint, list, or revoke keys. The rule
 * keeps credential lifetimes bounded by the interactive sessions that created
 * them; without it, one leaked key could roll a successor forever.
 *
 * Tenant isolation matches the rest of the surface: keys are owned by the
 * minting `sub`, and another tenant's keyId reads as `404`, never `403`.
 *
 * Cloud-specific extensions (`aiAccess`, `PUT /:keyId/model-access`,
 * `GET /:keyId/usage*`) are injected via `KeyRoutesOptions` and mounted by
 * `routes/cloud/keyExtensions.ts`.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

import {
  ApiKeyIdParamsSchema,
  ApiKeyInfoSchema,
  CreateApiKeyBodySchema,
  CreateApiKeyResponseSchema,
  EnableManagedApiKeyResponseSchema,
  ErrorResponseSchema,
  ListApiKeysResponseSchema,
  MAX_API_KEYS_PER_SUBJECT,
  RevokeApiKeyResponseSchema,
} from '@corevelos/contract'

import { AppError, badRequest, quotaExceeded } from '../errors.js'
import { KeyQuotaError } from '../keys/service.js'
import type { ApiKeyRecord } from '../keys/store.js'
import { requireUser } from '../ports/auth.js'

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

const TAGS = ['keys'] as const
const SECURITY = [{ bearerAuth: [] }] as const

/** Key minting is rare, so the cap is tight. */
const CREATE_RATE_LIMIT = { max: 10, timeWindow: 60 * 60 * 1000 } as const

function requireSessionUser(request: Parameters<typeof requireUser>[0]) {
  const user = requireUser(request)
  if (user.viaApiKey) {
    throw new AppError(
      403,
      'forbidden',
      'API keys cannot manage API keys. Sign in with a session token to mint, list, or revoke keys.',
    )
  }
  return user
}

const iso = (epochMs: number | null): string | null =>
  epochMs === null ? null : new Date(epochMs).toISOString()

export interface KeyRoutesOptions {
  createBodySchema?: z.ZodType
  createResponseSchema?: z.ZodType
  listResponseSchema?: z.ZodType
  itemResponseSchema?: z.ZodType
  extractAiAccess?: (body: Record<string, unknown>) => boolean
  extendDto?: (record: ApiKeyRecord) => Record<string, unknown>
}

const keyRoutes: FastifyPluginAsyncZod<KeyRoutesOptions> = async (fastify, opts) => {
  const createBodySchema = opts.createBodySchema ?? CreateApiKeyBodySchema
  const createResponseSchema = opts.createResponseSchema ?? CreateApiKeyResponseSchema
  const listResponseSchema = opts.listResponseSchema ?? ListApiKeysResponseSchema
  const itemResponseSchema = opts.itemResponseSchema ?? ApiKeyInfoSchema
  const extendDto = opts.extendDto ?? (() => ({}))

  const toKeyDto = (record: ApiKeyRecord) => ({
    keyId: record.keyId,
    name: record.name,
    category: record.category,
    managed: record.managed,
    projectId: record.projectId,
    createdAt: new Date(record.createdAt).toISOString(),
    lastUsedAt: iso(record.lastUsedAt),
    expiresAt: iso(record.expiresAt),
    revokedAt: iso(record.revokedAt),
    ...extendDto(record),
  })

  fastify.addHook('preHandler', fastify.authenticate)

  fastify.post(
    '/',
    {
      config: { rateLimit: CREATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Mint an API key',
        description:
          'Creates a machine credential bound to the caller. The complete token `cv_<keyId>_<secret>` is returned **exactly once** — the store keeps only a peppered HMAC of the secret, so it cannot be fetched again. At most ' +
          `${MAX_API_KEYS_PER_SUBJECT} non-revoked keys may be held at once. Session auth only: an API key cannot mint keys.`,
        body: createBodySchema,
        response: { 201: createResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireSessionUser(request)
      const body = request.body as { name: string; projectId?: string; expiresAt?: string; [k: string]: unknown }
      const projectId = await fastify.projects.resolveForCreate(user, body.projectId)
      const aiAccess = opts.extractAiAccess ? opts.extractAiAccess(body) : false
      let expiresAt: number | null = null
      if (body.expiresAt !== undefined) {
        const parsedMs = Date.parse(body.expiresAt)
        if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
          throw badRequest('expiresAt must be a valid future ISO timestamp.')
        }
        expiresAt = parsedMs
      }
      let created
      try {
        created = await fastify.keys.create(user.sub, body.name, user.organizationId ?? null, projectId, aiAccess, expiresAt)
      } catch (error) {
        if (error instanceof KeyQuotaError) {
          throw quotaExceeded(error.message, { max: error.max })
        }
        if (error instanceof RangeError) {
          throw badRequest(error.message)
        }
        throw error
      }
      fastify.audit.record(user, {
        action: 'key.minted',
        resourceType: 'api_key',
        resourceId: created.record.keyId,
        details: { name: created.record.name, projectId },
      })
      reply.header('cache-control', 'no-store')
      reply.header('pragma', 'no-cache')
      reply.code(201)
      return {
        ...toKeyDto(created.record),
        key: created.token,
      }
    },
  )

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List the caller’s API keys',
        querystring: z.object({ category: z.enum(['general', 'velos-agent']).optional() }),
        description:
          'Every key the caller owns, newest first, with no secrets — the secret exists nowhere after the create response that carried it. Session auth only.',
        response: { 200: listResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireSessionUser(request)
      const records = (await fastify.keys.list(user.sub)).filter(
        (record) => request.query.category === undefined || record.category === request.query.category,
      )
      return {
        keys: records.map(toKeyDto),
      }
    },
  )

  fastify.get(
    '/:keyId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Describe one API key',
        description:
          'One key of the caller’s, without the secret. A key owned by another tenant reports 404, not 403 — keyIds cannot be enumerated. Session auth only.',
        params: ApiKeyIdParamsSchema,
        response: { 200: itemResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireSessionUser(request)
      const record = await fastify.keys.get(user.sub, request.params.keyId)
      if (record === null) throw new AppError(404, 'not_found', 'No such API key.')
      return toKeyDto(record)
    },
  )

  fastify.post(
    '/:keyId/enable',
    {
      config: { rateLimit: CREATE_RATE_LIMIT },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Re-enable a managed Velos Agent identity',
        description:
          'Session-only recovery in the active workspace. Retires all previous runtime tokens before enabling fresh issuance. Ordinary API keys cannot be re-enabled.',
        params: ApiKeyIdParamsSchema,
        response: { 200: EnableManagedApiKeyResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireSessionUser(request)
      const record = await fastify.keys.get(user.sub, request.params.keyId)
      if (!record || record.organizationId !== (user.organizationId ?? null)) {
        throw new AppError(404, 'not_found', 'No such API key.')
      }
      if (!record.managed || record.projectId === null) {
        throw badRequest('Only managed Velos Agent identities can be enabled.')
      }
      if (record.revokedAt === null) {
        throw new AppError(409, 'conflict', 'This identity is already enabled.')
      }
      await fastify.projects.resolveForCreate(user, record.projectId)
      if (!(await fastify.keys.enableManaged(user.sub, record.keyId))) {
        throw new AppError(409, 'conflict', 'This identity is already enabled.')
      }
      fastify.audit.record(user, {
        action: 'key.enabled',
        resourceType: 'api_key',
        resourceId: record.keyId,
        details: { category: record.category, projectId: record.projectId },
      })
      return { status: 'enabled' as const, keyId: record.keyId }
    },
  )

  fastify.delete(
    '/:keyId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Revoke an API key',
        description:
          'Ordinary API key revocation is irreversible. A managed identity may be explicitly re-enabled with fresh runtime credentials. The key stops authenticating on the very next request — there is no verdict cache. Revoking an already-revoked key is a 200, not an error. Session auth only.',
        params: ApiKeyIdParamsSchema,
        response: { 200: RevokeApiKeyResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireSessionUser(request)
      const record = await fastify.keys.get(user.sub, request.params.keyId)
      if (record === null) throw new AppError(404, 'not_found', 'No such API key.')
      await fastify.keys.revoke(user.sub, request.params.keyId)
      fastify.audit.record(user, {
        action: 'key.revoked',
        resourceType: 'api_key',
        resourceId: request.params.keyId,
        details: { name: record.name },
      })
      return { status: 'revoked' as const, keyId: request.params.keyId }
    },
  )
}

export default keyRoutes

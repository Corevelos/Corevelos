/**
 * The deployment's own ceilings, mounted at `/api/v1/limits`.
 *
 * Every bound in here is already enforced somewhere — a request schema, a route's
 * `bodyLimit`, a driver's stat-before-read — and `DEFAULT_LIMITS` in the contract
 * package states what a client should assume before it has asked. This route
 * exists because an operator who tightens `MAX_UPLOAD_BYTES` would otherwise leave
 * every console in the fleet telling its user a ceiling this service does not have,
 * and the user would learn the real one from a 413 halfway through a large file.
 *
 * Authenticated, unlike `/health`: dynamic pool amounts are scoped to the caller's
 * billing workspace, while execution ceilings remain deployment-wide.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { DEFAULT_LIMITS, ErrorResponseSchema, LimitsResponseSchema, type ContractLimits } from '@corevelos/contract'

export interface LimitsRoutesOptions {
  limits?: ContractLimits
}

const limitsRoutes: FastifyPluginAsyncZod<LimitsRoutesOptions> = async (fastify, opts = {}) => {
  const limits = opts.limits ?? DEFAULT_LIMITS
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.get(
    '/',
    {
      schema: {
        tags: ['platform'],
        security: [{ bearerAuth: [] }],
        summary: "This deployment's execution and payload ceilings",
        description: 'Deployment execution and payload size ceilings.',
        response: {
          200: LimitsResponseSchema,
          401: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store')
      return limits
    },
  )
}

export default limitsRoutes

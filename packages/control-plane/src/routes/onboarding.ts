/**
 * Per-user Quickstart onboarding state routes, mounted at `/api/v1/onboarding`.
 *
 * Human-session surface only (`viaApiKey` is refused): programmatic API keys
 * still trigger server-side graduation when creating VMs or apps, while the
 * console reads and dismisses onboarding state on behalf of the signed-in human.
 */
import { ErrorResponseSchema, OnboardingStateSchema } from '@corevelos/contract'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import { AppError, forbidden } from '../errors.js'
import type { OnboardingService } from '../onboarding/service.js'
import { requireUser, type AuthActor } from '../ports/auth.js'

const TAGS = ['onboarding'] as const
const SECURITY = [{ bearerAuth: [] }] as const

const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

function requireHuman(request: Parameters<typeof requireUser>[0]): AuthActor {
  const user = requireUser(request)
  if (user.viaApiKey) {
    throw forbidden('API keys cannot access console onboarding state. Sign in with a browser session.')
  }
  return user
}

export interface OnboardingRoutesOptions {
  onboarding?: OnboardingService
}

const onboardingRoutes: FastifyPluginAsyncZod<OnboardingRoutesOptions> = async (fastify, opts) => {
  fastify.addHook('preHandler', fastify.authenticate)

  const resolveService = (): OnboardingService => {
    const service = opts.onboarding ?? fastify.onboarding
    if (!service) {
      throw new AppError(500, 'internal_error', 'Onboarding service is not configured.')
    }
    return service
  }

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read Quickstart onboarding graduation state for the signed-in user',
        response: { 200: OnboardingStateSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireHuman(request)
      reply.header('Cache-Control', 'no-store')
      const workspace = fastify.projects.workspaceOf(user)
      return resolveService().getState(user.sub, workspace)
    },
  )

  fastify.post(
    '/quickstart/dismiss',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Permanently dismiss automatic Quickstart for the signed-in user',
        response: { 200: OnboardingStateSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireHuman(request)
      reply.header('Cache-Control', 'no-store')
      const workspace = fastify.projects.workspaceOf(user)
      return resolveService().dismissQuickstart(user.sub, workspace)
    },
  )
}

export default onboardingRoutes

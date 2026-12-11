/**
 * Liveness and readiness HTTP surface.
 *
 * Deliberately unauthenticated: an orchestrator probing this endpoint has no
 * credentials, and the payload discloses nothing tenant-specific. The body
 * reports `degraded` — not a 5xx — when CubeAPI is unreachable, because this
 * process is still up and able to answer; the probe consumer decides what to do
 * about a degraded upstream.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import {
  HealthResponseSchema,
  ReadinessResponseSchema,
  type CubeReadinessFailureReason,
  type HealthResponse,
} from '@corevelos/contract'

import { AppError } from '../errors.js'
import { SERVICE_NAME, SERVICE_VERSION } from '../version.js'

function classifyCubeReadinessFailure(reason: unknown): CubeReadinessFailureReason {
  if (reason instanceof AppError) {
    if (reason.code === 'upstream_unauthorized') return 'unauthorized'
    if (reason.code === 'upstream_unavailable' || reason.code === 'request_timeout') return 'unreachable'
    if (reason.code === 'upstream_rate_limited') return 'rate_limited'
  }
  return 'error'
}

export interface HealthRoutesOptions {
  databaseReady: () => Promise<void>
  rateLimitReady?: () => Promise<void>
  cubeApiUrl?: string
  checkEgressHealth?: () => Promise<boolean | undefined>
  getCanarySnapshot?: () => HealthResponse['canary'] | undefined
}

const healthRoutes: FastifyPluginAsyncZod<HealthRoutesOptions> = async (fastify, opts) => {
  // Probe storms must not open one database/Cube request per connection.
  // Coalesce in-flight work. The edge still owns IP/connection limits; this
  // bounds dependency work without delaying recovery or caching health state.
  const coalesce = <T,>(run: () => Promise<T>): (() => Promise<T>) => {
    let pending: Promise<T> | undefined
    return () => {
      if (!pending) {
        pending = Promise.resolve().then(run).finally(() => { pending = undefined })
      }
      return pending
    }
  }
  const cubeHealth = coalesce(() => fastify.sandboxes.checkCubeHealth())
  const dependencies = coalesce(() => Promise.allSettled([
    opts.databaseReady(), fastify.sandboxes.checkCubeReadiness(),
    opts.checkEgressHealth ? opts.checkEgressHealth() : Promise.resolve(undefined),
    opts.rateLimitReady?.() ?? Promise.resolve(),
  ]))
  fastify.get('/ready', {
    config: { rateLimit: false },
    schema: { tags: ['health'], summary: 'Dependency readiness', response: { 200: ReadinessResponseSchema, 503: ReadinessResponseSchema } },
  }, async (_request, reply) => {
    const [database, cube, egress, rateLimit] = await dependencies()
    const canary = opts.getCanarySnapshot?.()
    const checks = {
      ...(opts.rateLimitReady ? { rateLimit: rateLimit.status === 'fulfilled' } : {}),
      database: database.status === 'fulfilled',
      cube: cube.status === 'fulfilled',
      // Allow a throttled/capacity-contended canary to keep `/ready` serving once
      // the probe has already proved a healthy end-to-end pass; a fresh unknown
      // process or a genuinely failing probe still reports not_ready.
      canary:
        canary === undefined ||
        canary.state === 'ok' ||
        (canary.state === 'throttled' && canary.lastSuccessAt !== undefined),
      ...(opts.checkEgressHealth && !(egress.status === 'fulfilled' && egress.value === undefined)
        ? { egress: egress.status === 'fulfilled' && egress.value === true }
        : {}),
    }
    const ready = Object.values(checks).every(Boolean)
    const reasons = cube.status === 'rejected'
      ? { cube: classifyCubeReadinessFailure(cube.reason) }
      : undefined
    reply.header('cache-control', 'no-store')
    return reply.code(ready ? 200 : 503).send({
      status: ready ? 'ready' as const : 'not_ready' as const,
      checks,
      ...(reasons === undefined ? {} : { reasons }),
    })
  })
  fastify.get(
    '/health',
    {
      // A liveness probe polls far more often than a human client; counting it
      // against the shared bucket would make the limiter report false trouble.
      config: { rateLimit: false },
      schema: {
        tags: ['health'],
        summary: 'Service and CubeAPI reachability',
        description:
          'Unauthenticated. Returns 200 with `status: "degraded"` when the CubeAPI gateway cannot be reached.',
        response: { 200: HealthResponseSchema },
      },
    },
    async () => {
      const cube = await cubeHealth()
      const canary = opts.getCanarySnapshot?.()
      const healthy = cube.reachable && canary?.state !== 'failing'
      return {
        status: healthy ? ('ok' as const) : ('degraded' as const),
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        uptimeSeconds: Number(process.uptime().toFixed(3)),
        cube: {
          reachable: cube.reachable,
          apiUrl: opts.cubeApiUrl ?? 'http://127.0.0.1:3000',
          ...(cube.latencyMs === undefined ? {} : { latencyMs: cube.latencyMs }),
          ...(cube.error === undefined ? {} : { error: cube.error }),
        },
        ...(canary === undefined ? {} : { canary }),
      }
    },
  )
}

export default healthRoutes

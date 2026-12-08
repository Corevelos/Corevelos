/**
 * OpenAPI document and Swagger UI.
 *
 * The document is generated from the same Zod schemas the routes validate with,
 * so it cannot drift from the running service. Registration is gated on
 * `ENABLE_DOCS` — the default is off in production, where an interactive console
 * for a sandbox-execution API is an unnecessary surface.
 */
import fastifySwagger from '@fastify/swagger'
import fastifySwaggerUi from '@fastify/swagger-ui'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod'

import { API_PREFIX, PLATFORM_NAME, SERVICE_NAME, SERVICE_VERSION } from '../version.js'

export const DOCS_ROUTE_PREFIX = '/docs'

export interface OpenApiPluginOptions {
  enabled?: boolean
  host?: string
  port?: number
  description?: string
  authTagDescription?: string
  bearerDescription?: string
}

const openapiPlugin: FastifyPluginAsync<OpenApiPluginOptions> = async (fastify, opts = {}) => {
  if (opts.enabled === false) {
    fastify.log.info('API documentation disabled (ENABLE_DOCS=false)')
    return
  }
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 8787

  await fastify.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: `${PLATFORM_NAME} Sandbox API`,
        description:
          opts.description ??
          [
            `${PLATFORM_NAME} runs untrusted code inside hardware-isolated MicroVMs on Tencent Cube Sandbox.`,
            '',
            'Clients authenticate with a session cookie + `X-CSRF-Token` header on state-changing requests, or an API key: `Authorization: Bearer cv_...`.',
            'Every sandbox and snapshot is scoped to its workspace; unknown ids report **404**.',
            '',
            'Errors always use the envelope `{ "error": { "code", "message", "details"? } }`.',
          ].join('\n'),
        version: SERVICE_VERSION,
      },
      servers: [{ url: `http://${host}:${port}`, description: SERVICE_NAME }],
      tags: [
        { name: 'health', description: 'Liveness and CubeAPI reachability' },
        { name: 'auth', description: opts.authTagDescription ?? 'Authentication and session lifecycle' },
        { name: 'sandboxes', description: 'MicroVM lifecycle, execution, and files' },
        { name: 'snapshots', description: 'Dirty-page CoW snapshot catalog' },
        { name: 'templates', description: 'Bootable images, and the builds that produce them' },
        { name: 'volumes', description: 'Persistent virtiofs volumes, mounted at boot' },
        {
          name: 'keys',
          description:
            'Machine credentials (`cv_…` bearer tokens). Session auth only — an API key cannot manage keys',
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'API Key / JWT',
            description: opts.bearerDescription ?? 'Corevelos API key (`cv_...`) or bearer token.',
          },
        },
      },
    },
    // Fastify registers a prefixed `/` route under both `/sandboxes` and
    // `/sandboxes/`; canonicalise on the un-slashed form so the document shows
    // one obvious URL per operation.
    transform: (data) => {
      const transformed = jsonSchemaTransform(data)
      const url =
        transformed.url.length > 1 && transformed.url.endsWith('/')
          ? transformed.url.slice(0, -1)
          : transformed.url
      return { ...transformed, url }
    },
    transformObject: jsonSchemaTransformObject,
  })

  await fastify.register(fastifySwaggerUi, {
    routePrefix: DOCS_ROUTE_PREFIX,
    uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true },
    staticCSP: true,
  })

  fastify.log.info(
    { docs: DOCS_ROUTE_PREFIX, json: `${DOCS_ROUTE_PREFIX}/json`, api: API_PREFIX },
    'API documentation ready',
  )
}

export default fp(openapiPlugin, { name: 'corevelos-openapi', fastify: '5.x' })

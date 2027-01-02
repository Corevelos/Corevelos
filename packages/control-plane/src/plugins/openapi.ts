/**
 * OpenAPI document, curated public JSON, and Swagger UI.
 *
 * The document is generated from the same Zod schemas the routes validate with,
 * so it cannot drift from the running service. The interactive `/docs` UI and
 * `/docs/json` remain gated on `ENABLE_DOCS` (off in production, where an
 * interactive console for the full route surface is unnecessary). A curated
 * public subset is always published at `GET /openapi.json` for API discovery
 * and agent/tooling integration; it excludes admin, internal webhook, MCP,
 * preview-proxy, and untagged operations.
 */
import fastifySwagger from '@fastify/swagger'
import fastifySwaggerUi from '@fastify/swagger-ui'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod'

import { API_PREFIX, PLATFORM_NAME, SERVICE_NAME, SERVICE_VERSION } from '../version.js'

export const DOCS_ROUTE_PREFIX = '/docs'
export const PUBLIC_OPENAPI_PATH = '/openapi.json'

/**
 * Customer-facing API tags included in the curated public OpenAPI document.
 * Keep this list conservative: cloud-only operator routes carry admin*,
 * audit, fleet, or identity tags and are never published here.
 */
export const PUBLIC_OPENAPI_TAGS = [
  'health',
  'auth',
  'platform',
  'onboarding',
  'sandboxes',
  'Sandboxes',
  'AI Gateway',
  'snapshots',
  'templates',
  'volumes',
  'keys',
  'projects',
  'tenants',
  'organizations',
  'schedules',
  'webhooks',
  'databases',
  'byoc',
  'billing',
  'notifications',
  'feedback',
  'velos',
  'ci',
  'agents',
  'swarms',
  'agent-credentials',
] as const

const PUBLIC_TAG_SET = new Set<string>(PUBLIC_OPENAPI_TAGS)
const PUBLIC_EXCLUDED_PATH_PREFIXES = ['/api/v1/admin/']

interface OpenApiDocument {
  openapi: string
  info: Record<string, unknown>
  paths: Record<string, Record<string, { tags?: string[] } & Record<string, unknown>>>
  tags?: { name?: string; description?: string }[]
  servers?: { url: string; description?: string }[]
  [key: string]: unknown
}

/** Return a copy of the generated document restricted to the public API surface. */
export function filterPublicOpenApiDocument(
  document: OpenApiDocument,
  servers: { url: string; description?: string }[],
): OpenApiDocument {
  const paths: OpenApiDocument['paths'] = {}
  for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
    if (PUBLIC_EXCLUDED_PATH_PREFIXES.some(prefix => path.startsWith(prefix))) continue
    const operations: Record<string, { tags?: string[] } & Record<string, unknown>> = {}
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      const tags = Array.isArray(operation?.tags) ? operation.tags : []
      if (!tags.some(tag => typeof tag === 'string' && PUBLIC_TAG_SET.has(tag))) continue
      operations[method] = operation
    }
    if (Object.keys(operations).length > 0) paths[path] = operations
  }
  return {
    ...document,
    paths,
    servers,
    tags: Array.isArray(document.tags)
      ? document.tags.filter(tag => typeof tag?.name === 'string' && PUBLIC_TAG_SET.has(tag.name))
      : document.tags,
  }
}

export interface OpenApiPluginOptions {
  enabled?: boolean
  host?: string
  port?: number
  description?: string
  authTagDescription?: string
  bearerDescription?: string
  /** Public origin for the `/openapi.json` servers entry; falls back to the request origin. */
  publicServerUrl?: string
}

const openapiPlugin: FastifyPluginAsync<OpenApiPluginOptions> = async (fastify, opts = {}) => {
  const docsEnabled = opts.enabled !== false
  if (!docsEnabled) {
    fastify.log.info(
      `API documentation UI disabled (ENABLE_DOCS=false); curated public OpenAPI JSON remains available at ${PUBLIC_OPENAPI_PATH}`,
    )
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

  if (docsEnabled) {
    await fastify.register(fastifySwaggerUi, {
      routePrefix: DOCS_ROUTE_PREFIX,
      uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true },
      staticCSP: true,
    })
  }

  fastify.get(
    PUBLIC_OPENAPI_PATH,
    { schema: { hide: true }, config: { rateLimit: false } },
    async (request, reply) => {
      const configured = opts.publicServerUrl?.trim()
      const servers = [{
        url: configured || `${request.protocol}://${request.hostname}`,
        description: SERVICE_NAME,
      }]
      const document = filterPublicOpenApiDocument(
        fastify.swagger() as unknown as OpenApiDocument,
        servers,
      )
      return reply
        .header('content-type', 'application/vnd.oai.openapi+json; charset=utf-8')
        .header('cache-control', 'public, max-age=300')
        .header('x-content-type-options', 'nosniff')
        .header('x-frame-options', 'DENY')
        .header('referrer-policy', 'no-referrer')
        .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        .send(JSON.stringify(document))
    },
  )

  fastify.log.info(
    {
      docs: docsEnabled ? DOCS_ROUTE_PREFIX : '(disabled)',
      json: docsEnabled ? `${DOCS_ROUTE_PREFIX}/json` : '(disabled)',
      publicOpenApi: PUBLIC_OPENAPI_PATH,
      api: API_PREFIX,
    },
    'API documentation ready',
  )
}

export default fp(openapiPlugin, { name: 'corevelos-openapi', fastify: '5.x' })

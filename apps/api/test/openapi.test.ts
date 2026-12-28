import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import openapiPlugin, {
  PUBLIC_OPENAPI_PATH,
  filterPublicOpenApiDocument,
} from '@corevelos/control-plane/plugins/openapi.js'

test('filterPublicOpenApiDocument keeps only allowlisted tags and drops admin/tagless operations', () => {
  const filtered = filterPublicOpenApiDocument(
    {
      openapi: '3.1.0',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/api/v1/sandboxes': { get: { tags: ['sandboxes'] } },
        '/api/v1/health': { get: { tags: ['health'] } },
        // Admin prefix is excluded even when the operation also carries a public tag.
        '/api/v1/admin/byoc/status': { get: { tags: ['byoc'] } },
        '/api/v1/webhooks/internal': { post: { tags: [] } },
        '/internal': { get: {} },
      },
      tags: [{ name: 'sandboxes' }, { name: 'admin' }, { name: 'health' }],
    },
    [{ url: 'https://api.example.test' }],
  )
  assert.deepEqual(Object.keys(filtered.paths).sort(), ['/api/v1/health', '/api/v1/sandboxes'])
  assert.deepEqual(filtered.tags?.map((tag) => tag.name), ['sandboxes', 'health'])
  assert.deepEqual(filtered.servers, [{ url: 'https://api.example.test' }])
})

test('curated public OpenAPI endpoint stays available when ENABLE_DOCS=false and never leaks hidden routes', async () => {
  const app = Fastify({ logger: false })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(openapiPlugin, {
    enabled: false,
    publicServerUrl: 'https://api.example.test',
  })
  app.get('/api/v1/health', { schema: { tags: ['health'], summary: 'Health' } }, async () => ({ ok: true }))
  app.get('/api/v1/sandboxes', { schema: { tags: ['sandboxes'], summary: 'List sandboxes' } }, async () => [])
  app.get('/api/v1/admin/byoc/status', { schema: { tags: ['byoc'], summary: 'Operator status' } }, async () => ({}))
  app.post('/api/v1/webhooks/internal', { schema: { tags: [], summary: 'Internal webhook' } }, async () => ({}))
  await app.ready()
  try {
    const res = await app.inject({ method: 'GET', url: PUBLIC_OPENAPI_PATH })
    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['content-type']), /^application\/vnd\.oai\.openapi\+json/)
    assert.equal(res.headers['cache-control'], 'public, max-age=300')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')

    const doc = res.json() as {
      openapi: string
      servers: { url: string }[]
      paths: Record<string, Record<string, { tags?: string[] }>>
      components: { securitySchemes?: Record<string, unknown> }
    }
    assert.equal(doc.openapi, '3.1.0')
    assert.equal(doc.servers[0]?.url, 'https://api.example.test')
    assert.deepEqual(Object.keys(doc.paths).sort(), ['/api/v1/health', '/api/v1/sandboxes'])
    assert.equal(doc.paths['/api/v1/admin/byoc/status'], undefined)
    assert.equal(doc.paths['/api/v1/webhooks/internal'], undefined)
    assert.ok(doc.components.securitySchemes?.bearerAuth)

    assert.equal((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode, 404)
    assert.equal((await app.inject({ method: 'GET', url: '/docs' })).statusCode, 404)
  } finally {
    await app.close()
  }
})

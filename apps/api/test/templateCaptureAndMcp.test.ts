import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import { AppError } from '@corevelos/control-plane/errors.js'
import { dockerImageRuntime, dockerTemplateRunner } from '@corevelos/control-plane/services/dockerTemplateGuest.js'
import {
  resolveTemplateCapture,
  templateCaptureApi,
  templateCaptureMaster,
} from '@corevelos/control-plane/services/templateCapture.js'

import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('dockerTemplateGuest Python runtime & rolling-log runner parse cleanly', () => {
  for (const script of [dockerImageRuntime, dockerTemplateRunner]) {
    execFileSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: script })
  }
  assert.match(dockerTemplateRunner, /def append_log\(chunk\):/)
  assert.match(dockerTemplateRunner, /log_output=False/)
})

test('templateCaptureApi and templateCaptureMaster validate envelopes, map errors, and scrub diagnostics', async () => {
  const api = templateCaptureApi({
    commitSandbox: async (id) => {
      if (id === 'sb-unsupported') {
        throw new AppError(503, 'template_capture_unavailable', 'upgrade cubeapi')
      }
      if (id === 'sb-missing') {
        throw new AppError(404, 'sandbox_not_found', 'missing')
      }
      if (id === 'sb-secret-err') {
        throw new Error('upstream token=secret-operator-value failed')
      }
      return { templateID: 'tpl-api-123', jobID: 'job-api-456', status: 'PENDING', phase: 'SNAPSHOTTING', progress: 0 }
    },
  })

  const ok = await api('sb-valid')
  assert.equal(ok.templateID, 'tpl-api-123')
  assert.equal(ok.jobID, 'job-api-456')

  await assert.rejects(api('../bad'), (err: unknown) => err instanceof AppError && err.code === 'validation_failed')
  await assert.rejects(
    api('sb-unsupported'),
    (err: unknown) => err instanceof AppError && err.code === 'template_capture_unavailable' && err.statusCode === 503,
  )
  await assert.rejects(
    api('sb-missing'),
    (err: unknown) => err instanceof AppError && err.statusCode === 404,
  )
  await assert.rejects(api('sb-secret-err'), (err: unknown) => {
    assert.ok(err instanceof AppError)
    assert.equal(err.code, 'template_capture_unconfirmed')
    assert.ok(!String(err).includes('secret-operator-value'))
    return true
  })

  // CubeMaster HTTP capture adapter
  const seenHeaders: Record<string, string | undefined>[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { sandbox_id?: string; requestID?: string }
    seenHeaders.push({ auth: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'application/json' })
    if (body.sandbox_id === 'sb-master-ok') {
      res.end(
        JSON.stringify({
          requestID: body.requestID,
          ret: { ret_code: 200, ret_msg: 'success' },
          template_id: 'tpl-master-789',
          build_id: 'job-master-012',
        }),
      )
      return
    }
    if (body.sandbox_id === 'sb-master-404') {
      res.end(JSON.stringify({ ret: { ret_code: 130404, ret_msg: 'sandbox not found' } }))
      return
    }
    res.end(JSON.stringify({ ret: { ret_code: 130500, ret_msg: 'internal secret-db-dsn' } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  try {
    const master = templateCaptureMaster({
      cubeMasterUrl: `http://127.0.0.1:${port}`,
      token: 'master-bearer-token',
    })
    const job = await master('sb-master-ok')
    assert.equal(job.templateID, 'tpl-master-789')
    assert.equal(job.jobID, 'job-master-012')
    assert.equal(seenHeaders[0]?.auth, 'Bearer master-bearer-token')

    await assert.rejects(master('sb-master-404'), (err: unknown) => err instanceof AppError && err.statusCode === 404)
    await assert.rejects(master('sb-master-500'), (err: unknown) => {
      assert.ok(err instanceof AppError)
      assert.equal(err.code, 'template_capture_unconfirmed')
      assert.ok(!String(err).includes('secret-db-dsn'))
      return true
    })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  assert.equal(resolveTemplateCapture({ mode: 'off' }), undefined)
  assert.ok(resolveTemplateCapture({ mode: 'api', cubeApi: { commitSandbox: async () => ok } }))
  assert.ok(resolveTemplateCapture({ mode: 'master', cubeMasterUrl: 'http://127.0.0.1:8080' }))
  assert.equal(resolveTemplateCapture({ mode: 'master', cubeMasterUrl: '' }), undefined)
})

test('OSS API mode template capture and built-in MCP create_template_from_sandbox work end-to-end', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    { templateID: 'tpl-base', status: 'READY', public: true, aliases: ['corevelos-base'] },
  ])

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    CUBE_TEMPLATE_ID: 'tpl-base',
    CUBE_TEMPLATE_CAPTURE_MODE: 'api',
    MCP_ENABLED: 'true',
  }

  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // Capabilities must report sandboxCapture: true in api mode
    const caps = await app.inject({ method: 'GET', url: '/api/v1/templates/capabilities', headers })
    assert.equal(caps.statusCode, 200, caps.body)
    assert.equal(caps.json().sandboxCapture, true)

    // Create a clean build VM
    const createdVm = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: {
        template: 'tpl-base',
        exposure: 'restricted',
        autoPause: false,
        metadata: { 'corevelos.templateBuild': 'true' },
      },
    })
    assert.equal(createdVm.statusCode, 201, createdVm.body)
    const sandboxId = createdVm.json().sandboxId as string

    // Capture via built-in OSS MCP (/mcp) — exercises the Idempotency-Key header fix!
    const mcpCall = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        ...headers,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_template_from_sandbox',
          arguments: {
            sandboxId,
            name: 'MCP Captured Image',
            prepared: true,
            idempotencyKey: 'oss-mcp-capture-001',
          },
        },
      },
    })
    assert.equal(mcpCall.statusCode, 200, mcpCall.body)
    const rpcBody = mcpCall.headers['content-type']?.includes('text/event-stream')
      ? JSON.parse(
          mcpCall.body
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .pop()!,
        )
      : mcpCall.json()
    assert.equal(rpcBody.result?.isError, undefined, JSON.stringify(rpcBody))
    const payload = JSON.parse(rpcBody.result.content[0].text) as {
      data: { templateId: string; buildId: string }
    }
    assert.ok(payload.data.templateId.startsWith('tpl-'))

    // Poll build status, alias, and delete
    const status = await app.inject({
      method: 'GET',
      url: `/api/v1/templates/${payload.data.templateId}/builds/${payload.data.buildId}/status`,
      headers,
    })
    assert.equal(status.statusCode, 200, status.body)
    assert.equal(status.json().state, 'ready')

    const aliased = await app.inject({
      method: 'PUT',
      url: `/api/v1/templates/${payload.data.templateId}/alias`,
      headers,
      payload: { alias: 'my-oss-captured-image' },
    })
    assert.equal(aliased.statusCode, 200, aliased.body)
    assert.deepEqual(aliased.json().aliases, ['my-oss-captured-image'])

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/templates/${payload.data.templateId}`,
      headers,
    })
    assert.equal(deleted.statusCode, 200, deleted.body)

    // Disposable template build VM must refuse unlimited lifetime (-1)
    const unlimited = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/timeout`,
      headers,
      payload: { timeoutSeconds: -1 },
    })
    assert.equal(unlimited.statusCode, 400, unlimited.body)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('TemplateBuildQueue serializes builds, prioritizes paid over free, wakes on release, and returns retryable 429 on timeout', async () => {
  const { TemplateBuildQueue } = await import('@corevelos/control-plane')
  let activeGlobal = 0
  const activeBySubject = new Map<string, number>()
  const queue = new TemplateBuildQueue({
    maxConcurrentGlobal: 1,
    waitMs: 500,
    pollMs: 50,
    countActive: (subject) => (subject ? (activeBySubject.get(subject) ?? 0) : activeGlobal),
  })
  try {
    // Hold the single global slot as a running build VM
    const releaseFirst = await queue.acquire({ subject: 'free_a', startClass: 'free', maxPerWorkspace: 1 })
    activeGlobal = 1
    activeBySubject.set('free_a', 1)
    releaseFirst()

    // Enqueue a free waiter and a paid waiter while busy -> paid must wake first!
    const order: string[] = []
    const freeWait = queue
      .acquire({ subject: 'free_b', startClass: 'free', maxPerWorkspace: 1 })
      .then((rel) => {
        order.push('free_b')
        activeGlobal += 1
        activeBySubject.set('free_b', 1)
        rel()
      })
    const paidWait = queue
      .acquire({ subject: 'paid_a', startClass: 'paid', maxPerWorkspace: 2 })
      .then((rel) => {
        order.push('paid_a')
        activeGlobal += 1
        activeBySubject.set('paid_a', 1)
        rel()
      })

    assert.equal(queue.queueLength(), 2)

    // Release free_a's running build VM -> paid_a wakes first
    activeGlobal = 0
    activeBySubject.delete('free_a')
    queue.notify()
    await paidWait
    assert.deepEqual(order, ['paid_a'])

    // Release paid_a's running build VM -> free_b wakes next
    activeGlobal = 0
    activeBySubject.delete('paid_a')
    queue.notify()
    await freeWait
    assert.deepEqual(order, ['paid_a', 'free_b'])

    // While free_b holds the slot, a short-wait acquire must reject with retryable 429 quota_exceeded
    await assert.rejects(
      () => queue.acquire({ subject: 'free_c', startClass: 'free', maxPerWorkspace: 1, waitMs: 40 }),
      (error: unknown) => {
        assert.ok(error instanceof AppError)
        assert.equal(error.statusCode, 429)
        assert.equal(error.code, 'quota_exceeded')
        assert.equal((error.details as { reason?: string })?.reason, 'template_build_queue')
        return true
      },
    )
  } finally {
    queue.close()
  }
})

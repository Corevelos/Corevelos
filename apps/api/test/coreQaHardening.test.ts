import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { FastifyBaseLogger } from 'fastify'

import {
  AttachSandboxVolumeBodySchema,
  ProcessIdParamsSchema,
  type ProcessOutputStreamEvent,
} from '@corevelos/contract'
import { createEdgeLookup } from '@corevelos/control-plane/hosting/edge.js'
import { resolveOciImageDigest } from '@corevelos/control-plane/hosting/imageResolve.js'
import { LocalReadinessTimeoutError } from '@corevelos/control-plane/hosting/install.js'
import { exampleEnvironmentKeys } from '@corevelos/control-plane/hosting/sourceDetect.js'
import { HostedReleaseStore } from '@corevelos/control-plane/hosting/releases.js'
import { ServiceCircuitBreaker } from '@corevelos/control-plane/hosting/trafficControl.js'
import { E2bSandboxDriver } from '@corevelos/control-plane/services/e2bDriver.js'
import { LogStreamHub } from '@corevelos/control-plane/services/logStream.js'
import type { DriverProcessOutput } from '@corevelos/control-plane/services/sandboxDriver.js'
import { SandboxStartAdmission } from '@corevelos/control-plane/services/sandboxStartAdmission.js'

import { createOssApp, redactRequestLogUrl } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

type WsLike = EventEmitter & {
  readonly readyState: number
  close: (code?: number, data?: string | Buffer) => void
  terminate: () => void
  send: (data: Buffer | string) => void
}
type WsServerLike = EventEmitter & {
  close: (cb?: () => void) => void
}
const controlPlaneRequire = createRequire(
  fileURLToPath(new URL('../../../packages/control-plane/package.json', import.meta.url)),
)
const { WebSocket, WebSocketServer } = controlPlaneRequire('ws') as {
  WebSocket: new (url: string, options?: { headers?: Record<string, string> }) => WsLike
  WebSocketServer: new (options: { server: http.Server }) => WsServerLike
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object')
      resolve(addr.port)
    })
  })
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  silent: () => {},
  child: () => silentLogger,
  level: 'silent',
} as unknown as FastifyBaseLogger

test('Contract validation rejects reserved volume mount paths and malformed process sandboxIds', () => {
  assert.equal(AttachSandboxVolumeBodySchema.safeParse({ volumeId: 'vol-a', path: '/data' }).success, true)
  assert.equal(AttachSandboxVolumeBodySchema.safeParse({ volumeId: 'vol-a', path: '/etc' }).success, false)
  assert.equal(AttachSandboxVolumeBodySchema.safeParse({ volumeId: 'vol-a', path: '/proc/self' }).success, false)
  assert.equal(AttachSandboxVolumeBodySchema.safeParse({ volumeId: 'vol-a', path: '//data' }).success, false)
  assert.equal(AttachSandboxVolumeBodySchema.safeParse({ volumeId: 'vol-a', path: '/data/..' }).success, false)

  assert.equal(ProcessIdParamsSchema.safeParse({ sandboxId: 'sbx_valid_123', pid: '42' }).success, true)
  assert.equal(ProcessIdParamsSchema.safeParse({ sandboxId: '../escape', pid: '42' }).success, false)
  assert.equal(ProcessIdParamsSchema.safeParse({ sandboxId: 'bad id with spaces', pid: '42' }).success, false)
})

test('Preview proxy enforces port validation, strips dangerous cookies/headers, forwards raw JSON, handles RFC 6455 WS close safely, and redacts access logs', async (t) => {
  const receivedBodies: string[] = []
  let upstreamMode: 'normal' | 'ws-empty-close' | 'ws-long-reason' = 'normal'

  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      receivedBodies.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'session=evil; Path=/',
        'clear-site-data': '"cookies"',
        'access-control-allow-credentials': 'true',
        'x-guest-header': 'preserved',
      })
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }))
    })
  })
  const wss = new WebSocketServer({ server: upstream })
  wss.on('connection', (socket: WsLike) => {
    if (upstreamMode === 'ws-empty-close') {
      // Closing with no code causes `ws` on the client side to observe code 1005 (No Status Received).
      socket.close()
    } else if (upstreamMode === 'ws-long-reason') {
      // Close with a valid 1000 code and near-limit multibyte UTF-8 reason to test safe propagation.
      socket.close(1000, 'é'.repeat(60))
    } else {
      socket.on('message', (msg: Buffer | string) => socket.send(msg))
    }
  })
  const upstreamPort = await listen(upstream)
  t.after(() => {
    wss.close()
    upstream.close()
  })

  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const logStream = new PassThrough()
  const logLines: string[] = []
  logStream.on('data', (chunk: Buffer) => {
    logLines.push(chunk.toString('utf8'))
  })

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://127.0.0.1:8787',
    SANDBOX_TOKEN_SECRET: '0123456789abcdef0123456789abcdef',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    previewUpstreamResolver: () => ({
      httpBaseUrl: `http://127.0.0.1:${upstreamPort}`,
    }),
    logger: {
      level: 'info',
      stream: logStream,
      serializers: {
        req: (request: { method?: string; url?: string }) => ({
          method: request.method,
          url: redactRequestLogUrl(request.url ?? ''),
        }),
      },
    },
  })

  t.after(async () => {
    await app.close()
    await cube.close()
    await schema.drop()
  })

  const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
  const auth = { authorization: `Bearer ${boot.bootstrapApiKey}` }

  // Create a restricted sandbox (default private preview).
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: auth,
    payload: { exposure: 'restricted' },
  })
  assert.equal(created.statusCode, 201)
  const sandboxId = created.json().sandboxId as string

  // Invalid port returns 400 validation_failed (never 500).
  const badPort = await app.inject({
    method: 'GET',
    url: `/api/v1/preview/${sandboxId}/notaport/`,
  })
  assert.equal(badPort.statusCode, 400)
  assert.equal(badPort.json().error.code, 'validation_failed')

  // Internal control ports 49983 & 49999 are forbidden on exposed-ports endpoint too.
  for (const internalPort of [49983, 49999]) {
    const exposed = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/exposed-ports/${internalPort}`,
      headers: auth,
    })
    assert.equal(exposed.statusCode, 403, `Expected 403 for internal port ${internalPort}`)
  }

  // Mint preview token for port 3000.
  const tokenRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${sandboxId}/preview-token`,
    headers: auth,
    payload: { port: 3000 },
  })
  assert.equal(tokenRes.statusCode, 201)
  const previewToken = tokenRes.json().token as string

  // Forward raw/non-JSON body with Content-Type: application/json and verify Set-Cookie / Clear-Site-Data / ACAC are stripped.
  const rawPayload = '{not-valid-json-from-guest-webhook'
  const proxied = await app.inject({
    method: 'POST',
    url: `/api/v1/preview/${sandboxId}/3000/webhook?cv_token=${encodeURIComponent(previewToken)}`,
    headers: { 'content-type': 'application/json' },
    payload: rawPayload,
  })
  assert.equal(proxied.statusCode, 200, `Unexpected proxy failure: ${proxied.body}`)
  assert.equal(receivedBodies.at(-1), rawPayload)
  assert.equal(proxied.headers['x-guest-header'], 'preserved')
  assert.equal(proxied.headers['clear-site-data'], undefined)
  assert.equal(proxied.headers['access-control-allow-credentials'], undefined)
  // Any Set-Cookie header present must only be Corevelos's own HttpOnly preview cookie, never the guest's `session=evil`.
  const setCookie = [proxied.headers['set-cookie']].flat().filter(Boolean).join('; ')
  assert.equal(setCookie.includes('session=evil'), false)

  // Verify access logs and helper redact preview & token query strings completely.
  assert.equal(redactRequestLogUrl(`/api/v1/preview/${sandboxId}/3000/?cv_token=${previewToken}`), `/api/v1/preview/${sandboxId}/3000/`)
  assert.equal(redactRequestLogUrl(`/api/v1/sandboxes/${sandboxId}/pty?cols=80&token=secret123`), `/api/v1/sandboxes/${sandboxId}/pty`)
  assert.equal(redactRequestLogUrl(`/api/v1/sandboxes?state=running&limit=20`), `/api/v1/sandboxes?state=running&limit=20`)
  const combinedLogs = logLines.join('')
  assert.equal(combinedLogs.includes(previewToken), false, 'Preview token leaked into access logs!')

  // Real TCP listen to test WebSocket close-code sanitization (1005 empty close + long UTF-8 reason).
  const appUrl = await app.listen({ port: 0, host: '127.0.0.1' })
  const wsBase = appUrl.replace(/^http/, 'ws')

  for (const mode of ['ws-empty-close', 'ws-long-reason'] as const) {
    upstreamMode = mode
    const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/api/v1/preview/${sandboxId}/3000/ws?cv_token=${encodeURIComponent(previewToken)}`)
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error(`WebSocket ${mode} timed out`))
      }, 5000)
      ws.once('error', (err: Error) => {
        clearTimeout(timer)
        reject(err)
      })
      ws.once('close', (code: number, reason: Buffer) => {
        clearTimeout(timer)
        resolve({ code, reason: reason.toString('utf8') })
      })
    })
    assert.equal(closed.code, 1000, `Expected clean RFC 6455 close code 1000 for ${mode}, got ${closed.code}`)
  }
})

test('Template builder sandboxes cannot be paused, and refresh enforces hardMaxLifetimeSeconds', async (t) => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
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
  t.after(async () => {
    await app.close()
    await cube.close()
    await schema.drop()
  })

  const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
  const auth = { authorization: `Bearer ${boot.bootstrapApiKey}` }

  // 1. Template builder VM rejects pause with 409.
  const builderRes = await app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: auth,
    payload: {
      exposure: 'restricted',
      autoPause: false,
      timeoutSeconds: 600,
      metadata: { 'corevelos.templateBuild': 'true' },
    },
  })
  assert.equal(builderRes.statusCode, 201)
  const builderId = builderRes.json().sandboxId as string

  const pauseRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${builderId}/pause`,
    headers: auth,
  })
  assert.equal(pauseRes.statusCode, 409)

  // 2. Refresh & timeout on template builder clamp to TEMPLATE_BUILD_MAX_SECONDS (1200s).
  const createdMs = Date.parse(driver.sandboxes.get(builderId)!.info.startedAt!)
  const refreshRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${builderId}/refresh`,
    headers: auth,
    payload: { extendBySeconds: 3000 },
  })
  assert.equal(refreshRes.statusCode, 200, `Unexpected refresh error: ${refreshRes.body}`)
  const applied = refreshRes.json().appliedSeconds as number
  assert.ok(applied > 0 && applied <= 1200, `Expected appliedSeconds <= 1200, got ${applied}`)

  const timeoutRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${builderId}/timeout`,
    headers: auth,
    payload: { timeoutSeconds: 3600 },
  })
  assert.equal(timeoutRes.statusCode, 200, `Unexpected timeout error: ${timeoutRes.body}`)
  const endMs = Date.parse(driver.sandboxes.get(builderId)!.info.endAt!)
  assert.ok(endMs <= createdMs + 1_205_000, `Expected clamped endAt <= ${createdMs + 1_205_000}, got ${endMs}`)
})

test('SandboxStartAdmission supports multi-node samples (nodesMeasured >= 1) and reschedules waiting starts', async () => {
  let memoryUsedBytes = 15 * 1024 ** 3 // 15 GiB of 16 GiB used -> temporarily under pressure
  const admission = new SandboxStartAdmission(
    async () => ({
      memoryBytes: 16 * 1024 ** 3,
      memoryUsedBytes,
      storageFreeBytes: 200 * 1024 ** 3,
      storageTotalBytes: 250 * 1024 ** 3,
      nodesMeasured: 2,
      measuredAt: Date.now(),
      measurementTimeKnown: true,
    }),
    2_000,
    40,
    { maxConcurrentStarts: 2, memoryOvercommitFactor: 1 },
  )

  setTimeout(() => {
    memoryUsedBytes = 4 * 1024 ** 3 // frees capacity on subsequent poll
  }, 80)

  const started = await admission.start('paid', async () => 'booted', { memoryMib: 2048 })
  assert.equal(started, 'booted')
})

test('ProcessOutputWatcher tracks stdout and stderr drop counters independently without duplicating stderr', async () => {
  const snapshots: DriverProcessOutput[] = [
    {
      pid: 77,
      running: true,
      stdout: 'aaaa',
      stderr: 'err1\n',
      droppedChars: 0,
      droppedStdoutChars: 0,
      droppedStderrChars: 0,
    },
    {
      pid: 77,
      running: true,
      stdout: 'aabbbb', // 2 chars clipped from stdout, 4 appended
      stderr: 'err1\nerr2\n', // 0 chars clipped from stderr, 5 appended
      droppedChars: 2,
      droppedStdoutChars: 2,
      droppedStderrChars: 0,
    },
    {
      pid: 77,
      running: false,
      exitCode: 0,
      stdout: 'aabbbb',
      stderr: 'err1\nerr2\n',
      droppedChars: 2,
      droppedStdoutChars: 2,
      droppedStderrChars: 0,
    },
  ]
  let pollIdx = 0
  const fakeDriver = new InMemorySandboxDriver()
  fakeDriver.processOutput = async () => snapshots[Math.min(pollIdx++, snapshots.length - 1)]!

  const hub = new LogStreamHub({
    cubeApi: {} as never,
    driver: fakeDriver,
    pollMs: 15,
    logger: silentLogger,
  })

  const events: ProcessOutputStreamEvent[] = []
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ProcessOutputWatcher test timed out')), 3000)
    const feed = hub.watchOutput('sbx_1', 77, (event) => {
      events.push(event)
      if (event.type === 'exit') {
        clearTimeout(timer)
        feed.close()
        resolve()
      }
    })
  })
  hub.close()

  const appends = events.filter((e): e is Extract<ProcessOutputStreamEvent, { type: 'append' }> => e.type === 'append')
  const stdoutText = appends.filter((a) => a.stream === 'stdout').map((a) => a.chunk).join('')
  const stderrText = appends.filter((a) => a.stream === 'stderr').map((a) => a.chunk).join('')
  assert.equal(stdoutText, 'bbbb')
  assert.equal(stderrText, 'err2\n', 'stderr must not be re-emitted or corrupted when stdout overflows')
  assert.equal(events.filter((e) => e.type === 'snapshot').length, 1, 'must not fall back to resnapshot on stdout-only clip')
})

test('Hosting hardening: circuit breaker half-open release, edge lookup invalidation epoch, example env filtering, and LocalReadinessTimeoutError', async () => {
  // 1. ServiceCircuitBreaker: aborted half-open probe releases slot instead of wedging breaker open.
  let now = 1_000
  const breaker = new ServiceCircuitBreaker(2, 10_000, 1_000, () => now, 15_000)
  breaker.recordFailure(now)
  breaker.recordFailure(now)
  assert.equal(breaker.state(now), 'open')

  now += 1_500
  assert.equal(breaker.state(now), 'half_open')
  const probe1 = breaker.tryAcquire(now)
  assert.equal(probe1.allowed, true)
  assert.equal(breaker.tryAcquire(now).allowed, false, 'second concurrent probe must be blocked while first is in flight')

  // Simulate client abort before upstream responds: release() unblocks next probe immediately.
  if (probe1.allowed) probe1.release()
  const probe2 = breaker.tryAcquire(now)
  assert.equal(probe2.allowed, true, 'releasing aborted half-open probe must allow the next probe')
  breaker.recordSuccess()
  assert.equal(breaker.state(now), 'closed')

  // 2. createEdgeLookup: invalidation during an in-flight lookup prevents stale route cache poisoning.
  const testServiceId = `svc_${'a'.repeat(32)}`
  let resolveFirstFetch!: () => void
  let fetchCount = 0
  const lookup = createEdgeLookup(
    new URL('http://edge.internal/lookup'),
    'tok',
    async () => {
      fetchCount += 1
      const callNumber = fetchCount
      if (callNumber === 1) {
        await new Promise<void>((resolve) => {
          resolveFirstFetch = resolve
        })
      }
      return new Response(
        JSON.stringify({
          route: {
            id: testServiceId,
            mode: 'https',
            port: 3000,
            hostname: 'app.corevelos.test',
            publisherTokenHash: 'a'.repeat(64),
            tier: 'paid',
            revision: callNumber,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    { cacheTtlMs: 30_000 },
  )

  const stalePromise = lookup({ kind: 'hostname', value: 'app.corevelos.test' })
  lookup.invalidateService(testServiceId)
  resolveFirstFetch()
  const stale = await stalePromise
  assert.equal(stale?.id, testServiceId)

  // Next lookup MUST refetch rather than serving the stale pre-invalidation response from cache!
  await lookup({ kind: 'hostname', value: 'app.corevelos.test' })
  assert.equal(fetchCount, 2, 'invalidated in-flight lookup must not poison the route cache')

  // 3. exampleEnvironmentKeys strips COREVELOS_* platform variables alongside PORT/HOST/NODE_ENV.
  const keys = exampleEnvironmentKeys(`
PORT=3000
NODE_ENV=production
COREVELOS_API_KEY=secret
COREVELOS_PROJECT_ID=proj_1
DATABASE_URL=postgres://...
STRIPE_SECRET_KEY=sk_test_123
`)
  assert.deepEqual(keys, ['DATABASE_URL', 'STRIPE_SECRET_KEY'])

  // 4. LocalReadinessTimeoutError attributes local startup timeouts distinctly from gateway egress failures.
  const err = new LocalReadinessTimeoutError(8080)
  assert.equal(err.name, 'LocalReadinessTimeoutError')
  assert.match(err.message, /8080/)
  assert.equal(err.message.toLowerCase().includes('gateway'), false)

  // 5. resolveOciImageDigest maps DNS ENOTFOUND to 400 bad_request (avoiding Cloudflare 502 HTML takeover).
  await assert.rejects(
    () =>
      resolveOciImageDigest(
        { image: 'nonexistent-registry-qa.invalid/app:v1' },
        {
          transport: async () => {
            const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND nonexistent-registry-qa.invalid'), {
              code: 'ENOTFOUND',
            })
            throw dnsErr
          },
        },
      ),
    (caught: unknown) =>
      caught instanceof Error &&
      'statusCode' in caught &&
      (caught as unknown as { statusCode?: number; code?: string }).statusCode === 400 &&
      (caught as unknown as { statusCode?: number; code?: string }).code === 'bad_request' &&
      /DNS/i.test(caught.message),
  )
})

test('Wave A hardening: reserved metadata spoofing, LIVE-06 templateBuild pause, LIVE-07 draining release retire, paid-upgrade lifetime unlock, and LIVE-05 408 timeout', async (t) => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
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
  t.after(async () => {
    await app.close()
    await cube.close()
    await schema.drop()
  })

  const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
  const auth = { authorization: `Bearer ${boot.bootstrapApiKey}` }

  // 1. Reserved metadata keys cannot be spoofed by callers to evade metering or lifetime caps.
  for (const reservedKey of [
    'corevelos.internal',
    'corevelos.canary',
    'corevelos.system',
    'corevelos.probe',
    'corevelos.hardMaxLifetimeSeconds',
    'corevelos_custom',
    'cube.template.build',
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: auth,
      payload: { metadata: { [reservedKey]: 'true' } },
    })
    assert.equal(res.statusCode, 400, `Expected 400 for reserved metadata key ${reservedKey}, got ${res.statusCode}: ${res.body}`)
  }

  // 2. Disposable templateBuild sandbox (`autoPause: false`) rejects pause with 409.
  const builderRes = await app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: auth,
    payload: {
      exposure: 'restricted',
      autoPause: false,
      timeoutSeconds: 600,
      metadata: { 'corevelos.templateBuild': 'true' },
    },
  })
  assert.equal(builderRes.statusCode, 201, builderRes.body)
  const builderId = builderRes.json().sandboxId as string
  const pauseRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${builderId}/pause`,
    headers: auth,
  })
  assert.equal(pauseRes.statusCode, 409, `Expected 409 pausing templateBuild VM, got ${pauseRes.statusCode}: ${pauseRes.body}`)

  // 3. LIVE-07: HostedReleaseStore.retire() accelerates cleanup_at on already-retired draining releases.
  const defaultProject = await app.projects.getOrCreateDefault('personal', 'local')
  const releases = new HostedReleaseStore(schema.db)
  await schema.db.query(
    `INSERT INTO hosted_services (id, project_id, name, mode, port, hostname)
     VALUES ('svc_drain_test', $1, 'Drain Test', 'https', 8080, 'drain-test.corevelos.app')`,
    [defaultProject.id],
  )
  const drainingReleaseId = randomUUID()
  await schema.db.query(
    `INSERT INTO hosted_releases (id, service_id, request_id, spec, actor_sub, status, sandbox_id, cleanup_at)
     VALUES ($1, 'svc_drain_test', $2, '{"kind":"image","image":"nginx:alpine"}'::jsonb, 'local', 'retired', 'sbx_draining_1', now() + interval '40 seconds')`,
    [drainingReleaseId, randomUUID()],
  )
  await releases.retire(schema.db, 'svc_drain_test')
  const { rows: afterRetire } = await schema.db.query<{ overdue: boolean }>(
    `SELECT cleanup_at <= now() + interval '1 second' AS overdue FROM hosted_releases WHERE id = $1`,
    [drainingReleaseId],
  )
  assert.equal(afterRetire[0]?.overdue, true, 'retire() must collapse remaining drain window on already-retired releases')

  // 4. Paid-upgrade lifetime unlock: a sandbox stamped with trial hardMaxLifetimeSeconds metadata
  //    is unlocked when billing.hardMaxLifetimeSecondsFor() now returns null (unlimited).
  const normalRes = await app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: auth,
    payload: { timeoutSeconds: 600 },
  })
  assert.equal(normalRes.statusCode, 201)
  const normalId = normalRes.json().sandboxId as string
  const stored = driver.sandboxes.get(normalId)!
  stored.info.metadata = { ...(stored.info.metadata ?? {}), 'corevelos.hardMaxLifetimeSeconds': '120' }
  const extendRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${normalId}/timeout`,
    headers: auth,
    payload: { timeoutSeconds: 1800 },
  })
  assert.equal(extendRes.statusCode, 200, extendRes.body)
  const extendedEndMs = Date.parse(driver.sandboxes.get(normalId)!.info.endAt!)
  const startedMs = Date.parse(driver.sandboxes.get(normalId)!.info.startedAt!)
  assert.ok(extendedEndMs >= startedMs + 1_700_000, 'unlimited tier must not be clamped by stale trial metadata')

  // 5. LIVE-05: E2bSandboxDriver maps TimeoutError on command execution to 408 request_timeout (not 504).
  const e2bMod = controlPlaneRequire('e2b') as { TimeoutError: new (message?: string) => Error }
  const fakeE2bDriver = new E2bSandboxDriver({
    cubeApi: cube.client,
    requestTimeoutMs: 5_000,
    maxBufferedGuestBytes: 128 * 1024 * 1024,
  })
  let killedHandle = false
  let disconnectedHandle = false
  ;(fakeE2bDriver as unknown as { resolve: () => Promise<unknown> }).resolve = async () => ({
    commands: {
      run: async () => ({
        pid: 99,
        wait: async () => {
          throw new e2bMod.TimeoutError('command timed out after 1000ms')
        },
        kill: async () => {
          killedHandle = true
          return true
        },
        disconnect: async () => {
          disconnectedHandle = true
        },
      }),
    },
  })
  await assert.rejects(
    () => fakeE2bDriver.runCommand('sbx_timeout_test', { command: 'sleep 10', timeoutMs: 1000 }),
    (caught: unknown) =>
      caught instanceof Error &&
      'statusCode' in caught &&
      (caught as unknown as { statusCode?: number; code?: string }).statusCode === 408 &&
      (caught as unknown as { statusCode?: number; code?: string }).code === 'request_timeout',
  )
  assert.equal(killedHandle, true, 'timed-out command handle must be killed')
  assert.equal(disconnectedHandle, true, 'timed-out command handle must be disconnected')
})

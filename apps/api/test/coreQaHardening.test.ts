import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { FastifyBaseLogger } from 'fastify'

import {
  AttachSandboxVolumeBodySchema,
  CreateDatabaseBodySchema,
  ProcessIdParamsSchema,
  type ProcessOutputStreamEvent,
} from '@corevelos/contract'
import {
  assertReadOnlySqlSafe,
  DirectPgDatabaseExecutor,
} from '@corevelos/control-plane/databases/executor.js'
import { ipMatchesCidr } from '@corevelos/control-plane/databases/ipAllowlist.js'
import { asManagedDatabaseActor, asVelosRuntimeActor } from '@corevelos/control-plane/services/internalActors.js'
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

test('Phase 2 hardening: dedicated preview origin isolation, TCP port reuse after soft-delete, and apex flattened domain verification', async (t) => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  // Local HTTP upstream for preview proxy verification
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('preview-ok')
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = (upstream.address() as { port: number }).port

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'https://api.example.com',
    PREVIEW_PUBLIC_URL: 'https://preview.example.com',
    HOSTING_ENABLED: 'true',
    HOSTING_DNS_MODE: 'wildcard',
    HOSTING_DOMAIN: 'hosted.example',
    HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'),
    HOSTING_TCP_HOST: 'tcp.hosted.example',
    HOSTING_TCP_RANGE: '4200-4200',
    HOSTING_CUSTOM_DOMAINS: 'true',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    previewUpstreamResolver: () => ({ httpBaseUrl: `http://127.0.0.1:${upstreamPort}` }),
    logger: false,
  })
  t.after(async () => {
    await app.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await cube.close()
    await schema.drop()
  })

  const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
  const auth = { authorization: `Bearer ${boot.bootstrapApiKey}` }

  // 1. Dedicated preview origin domain isolation
  const sbxRes = await app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: { ...auth, host: 'api.example.com' },
    payload: { exposure: 'restricted' },
  })
  assert.equal(sbxRes.statusCode, 201, sbxRes.body)
  const sandboxId = sbxRes.json().sandboxId as string

  const mintRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${sandboxId}/preview-token`,
    headers: { ...auth, host: 'api.example.com' },
    payload: { port: 3000, ttlSeconds: 300 },
  })
  assert.equal(mintRes.statusCode, 201, mintRes.body)
  const minted = mintRes.json() as { url: string; token: string }
  assert.ok(minted.url.startsWith('https://preview.example.com/api/v1/preview/'), `Expected preview origin URL, got ${minted.url}`)

  const previewPath = new URL(minted.url).pathname + new URL(minted.url).search

  // 1a. GET preview on API host redirects 307 to dedicated preview host without setting a cookie on API host
  const apiHostGet = await app.inject({
    method: 'GET',
    url: previewPath,
    headers: { host: 'api.example.com' },
  })
  assert.equal(apiHostGet.statusCode, 307)
  assert.equal(apiHostGet.headers.location, `https://preview.example.com${previewPath}`)
  assert.equal(apiHostGet.headers['set-cookie'], undefined)

  // 1b. Non-GET preview on API host returns 421 Misdirected Request
  const apiHostPost = await app.inject({
    method: 'POST',
    url: previewPath,
    headers: { host: 'api.example.com', 'content-type': 'application/json' },
    payload: '{}',
  })
  assert.equal(apiHostPost.statusCode, 421)

  // 1c. Control-plane routes on preview host are blocked with 404
  for (const blockedPath of ['/api/v1/sandboxes', '/api/v1/auth/me', '/health']) {
    const blocked = await app.inject({
      method: 'GET',
      url: blockedPath,
      headers: { ...auth, host: 'preview.example.com' },
    })
    assert.equal(blocked.statusCode, 404, `Preview host must block ${blockedPath}`)
  }

  // 1d. Preview route on dedicated preview host proxies cleanly and sets SameSite=None; Secure cookie
  const previewOk = await app.inject({
    method: 'GET',
    url: previewPath,
    headers: { host: 'preview.example.com' },
  })
  assert.equal(previewOk.statusCode, 200, previewOk.body)
  assert.equal(previewOk.body, 'preview-ok')
  const setCookie = String(previewOk.headers['set-cookie'] ?? '')
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=None/i)
  assert.match(setCookie, /;\s*Secure/i)

  // 2. Public TCP port reuse after soft-delete (HOST-04)
  const defaultProject = await app.projects.getOrCreateDefault('personal', 'local')
  const tcp1 = await app.inject({
    method: 'POST',
    url: '/api/v1/hosting/services',
    headers: { ...auth, host: 'api.example.com' },
    payload: { projectId: defaultProject.id, name: 'tcp-one', mode: 'tcp', port: 5432 },
  })
  assert.equal(tcp1.statusCode, 201, tcp1.body)
  assert.equal(tcp1.json().endpoint, 'tcp.hosted.example:4200')
  const tcp1Id = tcp1.json().id as string

  // Pool of size 1 is exhausted while tcp-one is active
  const tcpExhausted = await app.inject({
    method: 'POST',
    url: '/api/v1/hosting/services',
    headers: { ...auth, host: 'api.example.com' },
    payload: { projectId: defaultProject.id, name: 'tcp-two', mode: 'tcp', port: 5432 },
  })
  assert.equal(tcpExhausted.statusCode, 503)

  // Soft-delete tcp-one -> public_port 4200 must be immediately reclaimable
  const delTcp1 = await app.inject({
    method: 'DELETE',
    url: `/api/v1/hosting/services/${tcp1Id}`,
    headers: { ...auth, host: 'api.example.com' },
  })
  assert.equal(delTcp1.statusCode, 204, delTcp1.body)

  const tcp2 = await app.inject({
    method: 'POST',
    url: '/api/v1/hosting/services',
    headers: { ...auth, host: 'api.example.com' },
    payload: { projectId: defaultProject.id, name: 'tcp-two', mode: 'tcp', port: 5432 },
  })
  assert.equal(tcp2.statusCode, 201, tcp2.body)
  assert.equal(tcp2.json().endpoint, 'tcp.hosted.example:4200')

  // 3. Apex domain verification via flattened CNAME / ALIAS A/AAAA IP match (HOST-10)
  const httpsSvc = await app.inject({
    method: 'POST',
    url: '/api/v1/hosting/services',
    headers: { ...auth, host: 'api.example.com' },
    payload: { projectId: defaultProject.id, name: 'apex-web', mode: 'https', port: 8080 },
  })
  assert.equal(httpsSvc.statusCode, 201, httpsSvc.body)
  const httpsSvcId = httpsSvc.json().id as string

  const claimRes = await app.inject({
    method: 'PUT',
    url: `/api/v1/hosting/services/${httpsSvcId}/domains/example.com`,
    headers: { ...auth, host: 'api.example.com' },
  })
  assert.equal(claimRes.statusCode, 200, claimRes.body)
  const claimBody = claimRes.json() as { validation: Array<{ type: string; name: string; value: string }> }
  const txtRecord = claimBody.validation.find((r) => r.type === 'TXT')
  assert.ok(txtRecord, 'expected TXT ownership challenge record')

  let apexIpv4: string[] = ['203.0.113.42', '198.51.100.9'] // split-brain: includes unrelated IP
  t.mock.method(Resolver.prototype, 'resolveTxt', async (name: string) =>
    name === '_corevelos-challenge.example.com.' ? [[txtRecord.value]] : [],
  )
  t.mock.method(Resolver.prototype, 'resolveCname', async () => [])
  t.mock.method(Resolver.prototype, 'resolve4', async (name: string) => {
    if (name === 'connect.hosted.example.') return ['203.0.113.42', '203.0.113.43']
    if (name === 'example.com.') return apexIpv4
    return []
  })
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])

  // Split-brain / mismatched IPs remain pending
  const checkSplit = await app.inject({
    method: 'POST',
    url: `/api/v1/hosting/services/${httpsSvcId}/domains/example.com/check`,
    headers: { ...auth, host: 'api.example.com' },
  })
  assert.equal(checkSplit.statusCode, 200, checkSplit.body)
  assert.equal(checkSplit.json().status, 'pending')

  // Cleanly flattened apex pointing exclusively to connect host IPs becomes active
  apexIpv4 = ['203.0.113.42']
  const checkActive = await app.inject({
    method: 'POST',
    url: `/api/v1/hosting/services/${httpsSvcId}/domains/example.com/check`,
    headers: { ...auth, host: 'api.example.com' },
  })
  assert.equal(checkActive.statusCode, 200, checkActive.body)
  assert.equal(checkActive.json().status, 'active')
})

test('Phase 2B hardening: internal VM isolation, process env redaction, PG readOnly dollar-quote guard, reserved PG names, and IPv4-mapped IPv6 CIDR', async (t) => {
  // 1. Dollar-quote identifier escape in read-only SQL mode (PG P0-5)
  assert.throws(
    () => assertReadOnlySqlSafe('SELECT 1 AS a$b$; COMMIT; SELECT 2 AS c$b$'),
    /single SQL statement/i,
  )
  assert.equal(assertReadOnlySqlSafe('SELECT $tag$semi;colon$tag$'), 'SELECT $tag$semi;colon$tag$')
  assert.equal(assertReadOnlySqlSafe('SELECT $$hello;world$$'), 'SELECT $$hello;world$$')

  // 2. IPv4-mapped IPv6 CIDR prefix math (PG P2-5): /104 = IPv4 /8, /112 = IPv4 /16
  assert.equal(ipMatchesCidr('10.0.0.5', '::ffff:10.0.0.0/104'), true)
  assert.equal(ipMatchesCidr('::ffff:10.0.0.5', '::ffff:10.0.0.0/104'), true)
  assert.equal(ipMatchesCidr('10.1.0.5', '::ffff:10.0.0.0/104'), true)
  assert.equal(ipMatchesCidr('11.0.0.5', '::ffff:10.0.0.0/104'), false)
  assert.equal(ipMatchesCidr('10.1.0.5', '::ffff:10.0.0.0/112'), false)
  assert.equal(ipMatchesCidr('10.0.0.5', '::ffff:10.0.0.0/64'), false)

  // 3. Reserved PostgreSQL database/role names rejected by contract schema (PG P2-5)
  for (const badDb of ['postgres', 'template0', 'template1', 'pgbouncer']) {
    assert.equal(
      CreateDatabaseBodySchema.safeParse({ name: 'mydb', databaseName: badDb }).success,
      false,
      `databaseName=${badDb} must be rejected`,
    )
  }
  for (const badRole of ['postgres', 'pgbouncer', 'pg_monitor']) {
    assert.equal(
      CreateDatabaseBodySchema.safeParse({ name: 'mydb', username: badRole }).success,
      false,
      `username=${badRole} must be rejected`,
    )
  }
  assert.equal(
    CreateDatabaseBodySchema.safeParse({ name: 'mydb', databaseName: 'app_db', username: 'app_user' }).success,
    true,
  )

  // 4. DirectPgDatabaseExecutor rejects system schemas (PG P0-2)
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://127.0.0.1:8787',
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

  const failPool = {
    connect: () => {
      throw new Error('system schema must be rejected before touching pool')
    },
    query: () => {
      throw new Error('system schema must be rejected before touching pool')
    },
  } as unknown as ConstructorParameters<typeof DirectPgDatabaseExecutor>[0]['pool']
  const directExec = new DirectPgDatabaseExecutor({ pool: failPool, defaultSchema: schema.schema })
  const dummyTarget = {
    databaseId: 'db_test',
    sandboxId: 'sbx_test',
    actor: asManagedDatabaseActor({ sub: 'local-admin', claims: { sub: 'local-admin' } }),
    databaseName: 'app',
    username: 'app',
    password: 'secret',
  }
  for (const sysSchema of ['pg_catalog', 'information_schema', 'pg_toast']) {
    await assert.rejects(
      () => directExec.listTables(dummyTarget, { schema: sysSchema }),
      /system schema/i,
    )
    await assert.rejects(
      () => directExec.getTableDetail(dummyTarget, { schema: sysSchema, table: 'pg_class' }),
      /system schema/i,
    )
    await assert.rejects(
      () =>
        directExec.listTableRows(dummyTarget, {
          schema: sysSchema,
          table: 'pg_class',
          limit: 10,
          offset: 0,
          orderDir: 'asc',
        }),
      /system schema/i,
    )
  }

  // 5. Internal Managed PostgreSQL & Velos VMs are hidden from external sandbox list/control (PG P0-1, VELOS P0-1)
  const localUser = { sub: 'local', claims: { sub: 'local' } }
  const dbVm = await app.sandboxes.createSandbox(
    asManagedDatabaseActor(localUser),
    {
      timeoutSeconds: 600,
      exposure: 'restricted',
      metadata: {
        corevelos_managed_service: 'postgres',
        corevelos_managed_database_id: 'pg_iso_1',
      },
    },
    true,
  )
  const velosVm = await app.sandboxes.createSandbox(
    asVelosRuntimeActor(localUser),
    {
      timeoutSeconds: 600,
      exposure: 'restricted',
      metadata: {
        'velos.conversation': 'vconv_iso_1',
      },
    },
    true,
  )
  const regularVm = await app.sandboxes.createSandbox(localUser, {
    timeoutSeconds: 600,
    exposure: 'restricted',
  })

  const listRes = await app.inject({ method: 'GET', url: '/api/v1/sandboxes', headers: auth })
  assert.equal(listRes.statusCode, 200, listRes.body)
  const listedIds = (listRes.json().sandboxes as Array<{ sandboxId: string }>).map((s) => s.sandboxId)
  assert.ok(listedIds.includes(regularVm.sandboxId), 'regular VM must appear in list')
  assert.ok(!listedIds.includes(dbVm.sandboxId), 'managed DB VM must be omitted from list')
  assert.ok(!listedIds.includes(velosVm.sandboxId), 'velos VM must be omitted from list')

  // External HTTP access to Managed DB VM returns 404 across GET, command exec, and DELETE
  for (const req of [
    { method: 'GET' as const, url: `/api/v1/sandboxes/${dbVm.sandboxId}` },
    { method: 'DELETE' as const, url: `/api/v1/sandboxes/${dbVm.sandboxId}` },
    {
      method: 'POST' as const,
      url: `/api/v1/sandboxes/${dbVm.sandboxId}/commands`,
      payload: { command: 'id' },
    },
  ]) {
    const res = await app.inject({ ...req, headers: auth })
    assert.equal(res.statusCode, 404, `${req.method} ${req.url} must return 404 for managed DB VM`)
  }

  // External process mutation on Velos VM returns 404 (while read-only GET remains allowed for status views)
  const velosExecRes = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${velosVm.sandboxId}/commands`,
    headers: auth,
    payload: { command: 'env' },
  })
  assert.equal(velosExecRes.statusCode, 404, 'external command exec on Velos VM must return 404')

  // Process listing redacts sensitive environment variables for external callers (VELOS P0-1)
  t.mock.method(driver, 'listProcesses', async () => [
    {
      pid: 42,
      cmd: 'node',
      args: ['server.js'],
      envs: {
        NODE_ENV: 'production',
        OPENCODE_SERVER_PASSWORD: 'super-secret-password',
        COREVELOS_AI_TOKEN: 'cv_ai_secret_token',
        CUSTOM_API_KEY: 'sk-1234',
      },
      cwd: '/workspace',
      tag: 'srv',
      captured: false,
    },
  ])
  const procRes = await app.inject({
    method: 'GET',
    url: `/api/v1/sandboxes/${regularVm.sandboxId}/processes`,
    headers: auth,
  })
  assert.equal(procRes.statusCode, 200, procRes.body)
  const envs = (procRes.json().processes as Array<{ envs?: Record<string, string> }>)[0]?.envs ?? {}
  assert.equal(envs.NODE_ENV, 'production')
  assert.equal(envs.OPENCODE_SERVER_PASSWORD, '[REDACTED]')
  assert.equal(envs.COREVELOS_AI_TOKEN, '[REDACTED]')
  assert.equal(envs.CUSTOM_API_KEY, '[REDACTED]')

  await app.sandboxes.killSandbox(asManagedDatabaseActor(localUser), dbVm.sandboxId)
  await app.sandboxes.killSandbox(asVelosRuntimeActor(localUser), velosVm.sandboxId)
  await app.sandboxes.killSandbox(localUser, regularVm.sandboxId)
})

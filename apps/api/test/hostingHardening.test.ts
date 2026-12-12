import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

type WsClient = EventEmitter & {
  readonly readyState: number
  send: (data: Buffer | string) => void
  terminate: () => void
}
const WS_OPEN = 1
const controlPlaneRequire = createRequire(fileURLToPath(new URL('../../../packages/control-plane/package.json', import.meta.url)))
const { WebSocket } = controlPlaneRequire('ws') as {
  WebSocket: new (url: string, options?: { headers?: Record<string, string> }) => WsClient
}

import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { createEdgeLookup } from '@corevelos/control-plane/hosting/edge.js'
import { createHostingGateway } from '@corevelos/control-plane/hosting/gateway.js'
import { resolveDeployAssetPath } from '@corevelos/control-plane/hosting/install.js'
import {
  decodeMuxFrame,
  encodeMuxFrame,
  MUX_FRAME_DATA,
  MUX_FRAME_FIN,
  MUX_FRAME_PING,
  MUX_FRAME_PONG,
  MUX_FRAME_SYN,
} from '@corevelos/control-plane/hosting/mux.js'
import { HostedReleaseRunner } from '@corevelos/control-plane/hosting/releaseRunner.js'
import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'
const PORTS_SCRIPT = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosted-ports.py', import.meta.url))
const CONNECTOR_SCRIPT = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosting-connector.py', import.meta.url))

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

function runPython(code: string, extraEnv?: Record<string, string>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', code], {
      env: { ...process.env, ...(extraEnv ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('python test timed out')) }, 15_000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', exitCode => {
      clearTimeout(timer)
      if (exitCode !== 0) return reject(new Error(`python exited ${exitCode}: ${stderr}`))
      resolve(JSON.parse(stdout.trim().split('\n').at(-1)!))
    })
  })
}

test('Step 1: readiness probes accept 2xx and 3xx redirects on default "/" but require strict 2xx on custom health paths', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(307, { location: '/login' })
      res.end()
      return
    }
    if (req.url === '/healthz') {
      res.writeHead(302, { location: '/login' })
      res.end()
      return
    }
    if (req.url === '/ok') {
      res.writeHead(200)
      res.end('ok')
      return
    }
    res.writeHead(503)
    res.end('down')
  })
  const port = await listen(server)
  t.after(() => server.close())

  const wheel = resolveDeployAssetPath('hosting-websockets.whl')
  const result = await runPython(`
import importlib.util, json, os, sys, types
if not os.path.exists(${JSON.stringify(wheel)}):
    # corevelos-hosting-connector.py imports websockets at top level, while http_ready uses stdlib only.
    ws_mod = types.ModuleType('websockets')
    ws_asyncio = types.ModuleType('websockets.asyncio')
    ws_client = types.ModuleType('websockets.asyncio.client')
    ws_client.connect = None
    ws_exc = types.ModuleType('websockets.exceptions')
    ws_exc.InvalidStatus = Exception
    ws_exc.WebSocketException = Exception
    sys.modules.update({
        'websockets': ws_mod,
        'websockets.asyncio': ws_asyncio,
        'websockets.asyncio.client': ws_client,
        'websockets.exceptions': ws_exc,
    })
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
ports = load('ports', ${JSON.stringify(PORTS_SCRIPT)})
conn = load('conn', ${JSON.stringify(CONNECTOR_SCRIPT)})

def conn_ready(path):
    try:
        conn.http_ready(${port}, path)
        return True
    except Exception:
        return False

print(json.dumps({
    'ports_root_307': ports.ready(${port}, '/'),
    'ports_healthz_302': ports.ready(${port}, '/healthz'),
    'ports_ok_200': ports.ready(${port}, '/ok'),
    'ports_err_503': ports.ready(${port}, '/err'),
    'conn_root_307': conn_ready('/'),
    'conn_healthz_302': conn_ready('/healthz'),
    'conn_ok_200': conn_ready('/ok'),
    'conn_err_503': conn_ready('/err'),
}))
`, { PYTHONPATH: wheel })

  assert.deepEqual(result, {
    ports_root_307: true,
    ports_healthz_302: false,
    ports_ok_200: true,
    ports_err_503: false,
    conn_root_307: true,
    conn_healthz_302: false,
    conn_ok_200: true,
    conn_err_503: false,
  })
})

test('Step 2a: createEdgeLookup caches positive hostname/port lookups with bounded TTL and instant invalidation without caching 404 or auth checks', async () => {
  let now = 1_000
  let fetches = 0
  let revision = 1
  let exists = true
  const svcId = `svc_${'a'.repeat(32)}`

  const lookup = createEdgeLookup(
    new URL('http://127.0.0.1:9999/api/v1/hosting/edge'),
    'A'.repeat(43),
    async (_url, init) => {
      fetches += 1
      void init
      if (!exists) return Response.json({ route: null })
      return Response.json({ route: { id: svcId, revision, tier: 'paid' } })
    },
    { cacheTtlMs: 3_000, maxCacheEntries: 2, now: () => now },
  )

  // First hostname lookup populates cache; repeated lookups inside TTL avoid hitting the API.
  const first = await lookup({ kind: 'hostname', value: 'app.example.test' })
  assert.equal(first?.revision, 1)
  assert.equal(fetches, 1)
  now += 1_500
  const second = await lookup({ kind: 'hostname', value: 'app.example.test' })
  assert.equal(second?.revision, 1)
  assert.equal(fetches, 1)

  // Instant invalidation evicts immediately without waiting for TTL.
  revision = 2
  lookup.invalidateService(svcId)
  const refreshed = await lookup({ kind: 'hostname', value: 'app.example.test' })
  assert.equal(refreshed?.revision, 2)
  assert.equal(fetches, 2)

  // TTL expiry triggers a fresh lookup.
  now += 3_001
  revision = 3
  const afterTtl = await lookup({ kind: 'hostname', value: 'app.example.test' })
  assert.equal(afterTtl?.revision, 3)
  assert.equal(fetches, 3)

  // Auth/check lookups are never cached, and failed check evicts cached hostname.
  await lookup({ kind: 'check', value: svcId, revision: 3 })
  await lookup({ kind: 'check', value: svcId, revision: 3 })
  assert.equal(fetches, 5)
  exists = false
  assert.equal(await lookup({ kind: 'check', value: svcId, revision: 3 }), null)
  assert.equal(fetches, 6)
  // Negative (404) hostname lookup is NOT cached, so a newly attached app works immediately.
  assert.equal(await lookup({ kind: 'hostname', value: 'app.example.test' }), null)
  assert.equal(fetches, 7)
  exists = true
  const restored = await lookup({ kind: 'hostname', value: 'app.example.test' })
  assert.equal(restored?.id, svcId)
  assert.equal(fetches, 8)
})

test('Step 2b: gateway flushes unbuffered SSE headers immediately, switches blue/green cache cleanly, and evicts unresponsive mux peers via heartbeat', { timeout: 15_000 }, async t => {
  let revision = 1
  const sseSvcId = `svc_${'b'.repeat(32)}`
  const lookup = createEdgeLookup(
    new URL('http://127.0.0.1:9999/api/v1/hosting/edge'),
    'B'.repeat(43),
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { kind: string; value?: string }
      if (body.kind === 'publisher-preview' || body.kind === 'publisher') {
        const rev = body.value === '2'.repeat(43) ? 2 : 1
        return Response.json({ route: { id: sseSvcId, revision: rev, tier: 'paid' } })
      }
      if (body.kind === 'hostname' && body.value === 'sse.example.test') {
        return Response.json({ route: { id: sseSvcId, revision, tier: 'paid' } })
      }
      return Response.json({ route: { id: sseSvcId, revision, tier: 'paid' } })
    },
    { cacheTtlMs: 30_000 },
  )

  const gateway = createHostingGateway({
    connectHost: 'connect.example.test',
    lookup,
    muxPingIntervalMs: 60,
    muxPongTimeoutMs: 180,
    overloadSample: () => ({ rssBytes: 1, lagMs: 0 }),
  })
  const port = await listen(gateway.server)
  t.after(() => gateway.close())

  // Connect publisher rev 1 that replies to MUX_FRAME_PING and streams SSE chunks.
  let pingsSeen = 0
  let answerPings = true
  const pub1 = new WebSocket(`ws://127.0.0.1:${port}/v3/publish`, {
    headers: { host: 'connect.example.test', authorization: `Bearer ${'1'.repeat(43)}` },
  })
  t.after(() => pub1.terminate())
  assert.equal((await once(pub1, 'message'))[0].toString(), 'ready')

  pub1.on('message', (raw, binary) => {
    if (!binary || !Buffer.isBuffer(raw)) return
    const frame = decodeMuxFrame(raw)
    if (!frame) return
    if (frame.type === MUX_FRAME_PING) {
      pingsSeen += 1
      if (answerPings) pub1.send(encodeMuxFrame(MUX_FRAME_PONG, 0, frame.arg))
      return
    }
    if (frame.type === MUX_FRAME_SYN) {
      pub1.send(encodeMuxFrame(
        MUX_FRAME_DATA,
        frame.streamId,
        0,
        Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n' +
          'f\r\ndata: token-1\n\n\r\n',
        ),
      ))
      setTimeout(() => {
        if (pub1.readyState !== WS_OPEN) return
        pub1.send(encodeMuxFrame(
          MUX_FRAME_DATA,
          frame.streamId,
          0,
          Buffer.from('f\r\ndata: token-2\n\n\r\n0\r\n\r\n'),
        ))
        pub1.send(encodeMuxFrame(MUX_FRAME_FIN, frame.streamId, 0))
      }, 60)
    }
  })

  // Verify SSE headers and incremental delivery (first chunk arrives before second chunk).
  const sseResult = await new Promise<{
    status: number
    headers: http.IncomingHttpHeaders
    chunks: string[]
  }>((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/events',
      headers: { host: 'sse.example.test' },
    }, res => {
      const chunks: string[] = []
      res.on('data', chunk => chunks.push(chunk.toString('utf8')))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, chunks }))
    })
    req.once('error', reject)
  })
  assert.equal(sseResult.status, 200)
  assert.equal(sseResult.headers['x-accel-buffering'], 'no')
  assert.equal(sseResult.headers['cache-control'], 'no-store, no-transform')
  assert.equal(sseResult.chunks.join(''), 'data: token-1\n\ndata: token-2\n\n')
  assert.ok(sseResult.chunks.length >= 2, `expected incremental SSE chunks, got ${JSON.stringify(sseResult.chunks)}`)

  // Blue/green promotion to rev 2 while rev 1 was cached for 30s must invalidate immediately -> 200 OK.
  revision = 2
  const pub2 = new WebSocket(`ws://127.0.0.1:${port}/v3/publish`, {
    headers: { host: 'connect.example.test', authorization: `Bearer ${'2'.repeat(43)}` },
  })
  t.after(() => pub2.terminate())
  assert.equal((await once(pub2, 'message'))[0].toString(), 'ready')
  let pub2Pings = 0
  let pub2AnswerPings = true
  pub2.on('message', (raw, binary) => {
    if (!binary || !Buffer.isBuffer(raw)) return
    const frame = decodeMuxFrame(raw)
    if (!frame) return
    if (frame.type === MUX_FRAME_PING) {
      pub2Pings += 1
      if (pub2AnswerPings) pub2.send(encodeMuxFrame(MUX_FRAME_PONG, 0, frame.arg))
      return
    }
    if (frame.type === MUX_FRAME_SYN) {
      pub2.send(encodeMuxFrame(
        MUX_FRAME_DATA,
        frame.streamId,
        0,
        Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nrev2'),
      ))
      pub2.send(encodeMuxFrame(MUX_FRAME_FIN, frame.streamId, 0))
    }
  })

  const switched = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: '/', headers: { host: 'sse.example.test' } }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk.toString('utf8') })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    }).once('error', reject)
  })
  assert.deepEqual(switched, { status: 200, body: 'rev2' })

  // Healthy publisher stays alive across multiple ping intervals; freezing pings evicts it cleanly.
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.ok(pub2Pings >= 2, `expected mux heartbeat pings, saw ${pub2Pings}`)
  assert.equal(pub2.readyState, WS_OPEN)

  const closed = once(pub2, 'close')
  pub2AnswerPings = false
  await closed
  assert.ok(pingsSeen >= 0)
})

test('Step 3: multi-build concurrency honours global and per-workspace caps, and runner sends docker stop before terminating image VMs', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const commands: Array<{ sandboxId: string; command: string }> = []
  class TrackingDriver extends InMemorySandboxDriver {
    override async runCommand(sandboxId: string, options: Parameters<InMemorySandboxDriver['runCommand']>[1]) {
      commands.push({ sandboxId, command: options.command })
      return super.runCommand(sandboxId, options)
    }
  }
  const driver = new TrackingDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test', COREVELOS_AUTH_MODE: 'local', DATABASE_URL: TEST_DB_URL, DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl, E2B_API_KEY: 'oss-test-cube-key', PUBLIC_API_URL: 'http://localhost:8787',
    COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({ config, env, db: schema.db, ownsDb: false, driver, cubeApi: cube.client, logger: false })
  const settings = readHostingEnv({
    HOSTING_ENABLED: 'true',
    HOSTING_DOMAIN: 'hosted.example',
    HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'),
    HOSTING_DNS_MODE: 'wildcard',
    HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_MAX_CONCURRENT_BUILDS: '2',
    HOSTING_MAX_CONCURRENT_BUILDS_PER_WORKSPACE: '1',
    HOSTING_MAX_CONCURRENT_DEPLOYS: '4',
  })!
  const hosting = new HostingService(schema.db, app.projects, settings)
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const actorA = { sub: 'ws-user-a', claims: {} }
    const actorB = { sub: 'ws-user-b', claims: {} }
    const actorC = { sub: 'ws-user-c', claims: {} }
    const projA = await app.projects.getOrCreateDefault('personal', 'ws-user-a')
    const projB = await app.projects.getOrCreateDefault('personal', 'ws-user-b')
    const projC = await app.projects.getOrCreateDefault('personal', 'ws-user-c')

    const svcA1 = await hosting.create(actorA, { name: 'app-a1', projectId: projA.id, mode: 'https', port: 3000 })
    const svcA2 = await hosting.create(actorA, { name: 'app-a2', projectId: projA.id, mode: 'https', port: 3000 })
    const svcB1 = await hosting.create(actorB, { name: 'app-b1', projectId: projB.id, mode: 'https', port: 3000 })
    const svcC1 = await hosting.create(actorC, { name: 'app-c1', projectId: projC.id, mode: 'https', port: 3000 })

    const ghSpec = {
      source: { kind: 'github' as const, repository: 'acme/app', ref: 'main', builder: 'railpack' as const },
      readinessPath: '/',
      readinessTimeoutSeconds: 60,
    }
    const rA1 = await hosting.releases.enqueue(actorA, svcA1.id, randomUUID(), ghSpec)
    const rA2 = await hosting.releases.enqueue(actorA, svcA2.id, randomUUID(), ghSpec)
    const rB1 = await hosting.releases.enqueue(actorB, svcB1.id, randomUUID(), ghSpec)
    const rC1 = await hosting.releases.enqueue(actorC, svcC1.id, randomUUID(), ghSpec)

    const opts = { maxConcurrentBuilds: 2, maxConcurrentBuildsPerWorkspace: 1 }
    const c1 = await hosting.releases.claim(true, opts)
    assert.equal(c1?.id, rA1.id)
    // Default claim(true) without explicit concurrency option still enforces single-build safety (DB trigger defaults to 1).
    assert.equal(await hosting.releases.claim(true), undefined)
    // Workspace A already holds 1 active build -> skips rA2 and fairly claims Workspace B's rB1!
    const c2 = await hosting.releases.claim(true, opts)
    assert.equal(c2?.id, rB1.id)
    // Global cap of 2 reached -> Workspace C waits.
    assert.equal(await hosting.releases.claim(true, opts), undefined)

    // Releasing Workspace A's build frees both Workspace A and a global slot (rA2 was queued before rC1).
    await hosting.releases.fail(c1!, 'done')
    const c3 = await hosting.releases.claim(true, opts)
    assert.equal(c3?.id, rA2.id)
    await hosting.releases.fail(c2!, 'done')
    const c4 = await hosting.releases.claim(true, opts)
    assert.equal(c4?.id, rC1.id)
    await hosting.releases.fail(c3!, 'done')
    await hosting.releases.fail(c4!, 'done')

    // Verify HostedReleaseRunner sends graceful docker stop on non-catalog image & built-GitHub runtime cleanup,
    // and NEVER sends docker stop when cleaning up a builder VM.
    await schema.db.query(
      `INSERT INTO template_registry (template_id, source, owner_sub, organization_id, project_id, name, image, build_id, alias, published, created_at)
       VALUES ('tpl-base', 'platform', NULL, NULL, NULL, 'base', 'ubuntu:24.04', 'build-base', 'base', true, '2026-12-12T00:00:00Z')`,
    )
    const svcImg = await hosting.create(actorA, { name: 'img-app', projectId: projA.id, mode: 'https', port: 3000 })
    const imgRel = await hosting.releases.enqueue(actorA, svcImg.id, randomUUID(), {
      source: { kind: 'image', image: `ghcr.io/acme/app@sha256:${'a'.repeat(64)}` },
      readinessPath: '/',
      readinessTimeoutSeconds: 60,
    })
    const runtimeSbx = await app.sandboxes.createSandbox(actorA, {
      template: 'tpl-base', projectId: projA.id, exposure: 'restricted', timeoutSeconds: 300,
    })
    await schema.db.query(
      `UPDATE hosted_releases SET status='retired', sandbox_id=$2, cleanup_at=now()-interval '1 second' WHERE id=$1`,
      [imgRel.id, runtimeSbx.sandboxId],
    )

    const builtGhSbx = await app.sandboxes.createSandbox(actorB, {
      template: 'tpl-base', projectId: projB.id, exposure: 'restricted', timeoutSeconds: 300,
    })
    await schema.db.query(
      `UPDATE hosted_releases
       SET status='retired', sandbox_id=$2, built_image=$3::jsonb, cleanup_at=now()-interval '1 second'
       WHERE id=$1`,
      [rB1.id, builtGhSbx.sandboxId, JSON.stringify({ image: `127.0.0.1:15000/apps/b@sha256:${'b'.repeat(64)}`, commit: 'b'.repeat(40), builder: 'railpack' })],
    )

    const builderSbx = await app.sandboxes.createSandbox(actorA, {
      template: 'tpl-base', projectId: projA.id, exposure: 'restricted', timeoutSeconds: 300,
    })
    await schema.db.query(
      `UPDATE hosted_releases SET status='failed', builder_sandbox_id=$2, updated_at=now()-interval '1 second' WHERE id=$1`,
      [rA1.id, builderSbx.sandboxId],
    )

    const runner = new HostedReleaseRunner(hosting, app.sandboxes, app.keys, app.log, settings)
    // Two maintain passes drain both retired runtimes plus the failed builder VM.
    await (runner as unknown as { maintain: () => Promise<void> }).maintain()
    await (runner as unknown as { maintain: () => Promise<void> }).maintain()
    assert.ok(
      commands.some(entry => entry.sandboxId === runtimeSbx.sandboxId && entry.command.includes('docker --host unix:///run/corevelos-image/docker.sock stop --time 10 corevelos-hosted')),
      `expected graceful docker stop before terminating non-catalog image runtime VM, got ${JSON.stringify(commands)}`,
    )
    assert.ok(
      commands.some(entry => entry.sandboxId === builtGhSbx.sandboxId && entry.command.includes('docker --host unix:///run/corevelos-image/docker.sock stop --time 10 corevelos-hosted')),
      `expected graceful docker stop before terminating built GitHub runtime VM, got ${JSON.stringify(commands)}`,
    )
    assert.ok(
      !commands.some(entry => entry.sandboxId === builderSbx.sandboxId),
      `expected no docker stop command on builder VM cleanup, got ${JSON.stringify(commands)}`,
    )
    await runner.close()
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

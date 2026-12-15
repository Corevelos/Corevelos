import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import http from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

import { AppError } from '@corevelos/control-plane/errors.js'
import { catalogApp, catalogMount, catalogReleaseSpec } from '@corevelos/control-plane/hosting/catalog.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { createEdgeLookup } from '@corevelos/control-plane/hosting/edge.js'
import { createHostingGateway } from '@corevelos/control-plane/hosting/gateway.js'
import { LocalReadinessTimeoutError, preparePublisher, resolveDeployAssetPath } from '@corevelos/control-plane/hosting/install.js'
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
const RUNTIME_SCRIPT = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosted-runtime.py', import.meta.url))
const SUPERVISOR_SCRIPT = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosted-supervisor.py', import.meta.url))
const CATALOG_INIT_SCRIPT = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-catalog-init.py', import.meta.url))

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

test('Step 4: auto-port discovery works via /proc PID namespace and cgroup without ps/docker top', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-ports-'))
  try {
    const result = await runPython(`
import importlib.util, json, os
from pathlib import Path
spec = importlib.util.spec_from_file_location('ports', ${JSON.stringify(PORTS_SCRIPT)})
ports = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ports)

proc = Path(${JSON.stringify(dir)}) / 'proc'
# Synthetic /proc with container PID namespace (125 + 126) and unrelated host PID (99).
for pid, ns, sock in [('99', 'pid:[1000]', 'socket:[9001]'), ('125', 'pid:[2000]', 'socket:[2001]'), ('126', 'pid:[2000]', 'socket:[2002]')]:
    (proc / pid / 'ns').mkdir(parents=True)
    (proc / pid / 'fd').mkdir(parents=True)
    os.symlink(ns, proc / pid / 'ns' / 'pid')
    os.symlink(sock, proc / pid / 'fd' / '3')

(proc / 'net').mkdir(parents=True)
# 0050 = 80, 1F90 = 8080, C33F = 49983 (envd ignored)
(proc / 'net' / 'tcp').write_text(
    'sl local_address rem_address st tx_queue tr tm->when retrnsmt uid timeout inode\\n'
    '0: 00000000:0050 00000000:0000 0A 0:0 0:0 0 0 0 2002\\n'
    '1: 0100007F:C33F 00000000:0000 0A 0:0 0:0 0 0 0 2001\\n'
    '2: 00000000:1F90 00000000:0000 0A 0:0 0:0 0 0 0 9001\\n'
)
(proc / 'net' / 'tcp6').write_text(
    'sl local_address rem_address st tx_queue tr tm->when retrnsmt uid timeout inode\\n'
    '0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 0:0 0:0 0 0 0 2001\\n'
)

found_pids = sorted(ports.container_pids(proc, '125'))
found_ports = sorted(ports.listening_ports(proc, ports.socket_ids(proc, found_pids)))

# Cgroup fallback when ns/pid is unavailable.
proc_cg = Path(${JSON.stringify(dir)}) / 'proc_cg'
for pid, cg in [('10', '0::/docker/aaa'), ('11', '0::/docker/aaa'), ('12', '0::/system.slice')]:
    (proc_cg / pid).mkdir(parents=True)
    (proc_cg / pid / 'cgroup').write_text(cg + '\\n')
cg_pids = sorted(ports.container_pids(proc_cg, '10'))
print(json.dumps({'found_pids': found_pids, 'found_ports': found_ports, 'cg_pids': cg_pids}))
`) as { found_pids: string[]; found_ports: number[]; cg_pids: string[] }

    assert.deepEqual(result.found_pids, ['125', '126'])
    assert.deepEqual(result.found_ports, [80, 3000])
    assert.deepEqual(result.cg_pids, ['10', '11'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 5: runtime classifies zstd/auth/disk pull failures and checkpoints SQLite WAL before atomic bootstrap copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-runtime-'))
  try {
    const result = await runPython(`
import importlib.util, json, os, sqlite3, sys, types
from pathlib import Path
# Stub runtime docker module so corevelos-hosted-runtime.py imports cleanly on host.
sys.modules['docker'] = types.ModuleType('docker')
spec = importlib.util.spec_from_file_location('hosted_runtime', ${JSON.stringify(RUNTIME_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

src = Path(${JSON.stringify(dir)}) / 'src'
dst = Path(${JSON.stringify(dir)}) / 'dst'
src.mkdir()
dst.mkdir()
db = src / 'grafana.db'
conn = sqlite3.connect(str(db))
conn.execute('PRAGMA journal_mode=WAL')
conn.execute('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)')
conn.execute("INSERT INTO items (name) VALUES ('dashboard-1')")
conn.commit()
conn.close()

mod._checkpoint_sqlite(db)
mod._atomic_copy_file(db, dst / 'grafana.db', os.getuid(), os.getgid())

check = sqlite3.connect(str(dst / 'grafana.db'))
rows = check.execute('SELECT name FROM items').fetchall()
check.close()
print(json.dumps({
    'zstd': mod.classify_failure('pull', 'ApplyLayer exit status 1 stderr: archive/tar: invalid tar header'),
    'auth': mod.classify_failure('pull', 'Error response from daemon: unauthorized: authentication required'),
    'not_found': mod.classify_failure('pull', 'manifest unknown'),
    'disk': mod.classify_failure('pull', 'write /var/lib/docker: no space left on device'),
    'generic': mod.classify_failure('pull', 'temporary network reset'),
    'rows': rows,
    'has_wal_dst': (dst / 'grafana.db-wal').exists(),
}))
`) as Record<string, unknown>

    assert.equal(result.zstd, 'unsupported_media')
    assert.equal(result.auth, 'auth')
    assert.equal(result.not_found, 'not_found')
    assert.equal(result.disk, 'disk')
    assert.equal(result.generic, 'pull')
    assert.deepEqual(result.rows, [['dashboard-1']])
    assert.equal(result.has_wal_dst, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 6: preparePublisher chunks readiness waits into short RPC slices and preserves LocalReadinessTimeoutError vs gateway errors', async t => {
  const prevAssetsDir = process.env.COREVELOS_DEPLOY_ASSETS_DIR
  const assetsDir = mkdtempSync(join(tmpdir(), 'corevelos-assets-'))
  writeFileSync(join(assetsDir, 'hosting-websockets.whl'), Buffer.from('PK\x05\x06' + '\0'.repeat(18)))
  process.env.COREVELOS_DEPLOY_ASSETS_DIR = assetsDir
  t.after(() => {
    if (prevAssetsDir === undefined) delete process.env.COREVELOS_DEPLOY_ASSETS_DIR
    else process.env.COREVELOS_DEPLOY_ASSETS_DIR = prevAssetsDir
    rmSync(assetsDir, { recursive: true, force: true })
  })

  const actor = { sub: 'user_test', claims: {} }
  const connector = { gateway: 'wss://connect.hosted.example', serviceId: 'svc_1', port: 8080, token: 'A'.repeat(43) }

  // 1. Multiple exit-75 slices + transient transport interruption -> succeeds on READY (exit 0).
  let calls = 0
  const sliceTimeouts: number[] = []
  const fakeSandboxes = {
    uploadFile: async () => undefined,
    runCommand: async (_actor: unknown, _id: string, opts: { command: string; timeoutMs?: number }) => {
      if (opts.command.includes('sys.version_info')) return { exitCode: 0, stdout: '', stderr: '' }
      sliceTimeouts.push(opts.timeoutMs ?? 0)
      calls += 1
      if (calls === 1) return { exitCode: 75, stdout: '', stderr: '' }
      if (calls === 2) throw new AppError(503, 'upstream_unavailable', 'transient gateway blip')
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  } as unknown as Parameters<typeof preparePublisher>[0]

  const publish = await preparePublisher(fakeSandboxes, actor, 'sbx-1', 8080, { waitSeconds: 60, pollIntervalMs: 1_000 })
  await publish(connector)
  assert.equal(calls, 3)
  assert.ok(sliceTimeouts.every(ms => ms <= 30_000), `expected bounded per-slice RPC timeouts, got ${JSON.stringify(sliceTimeouts)}`)

  // 2. Exit 42 -> LocalReadinessTimeoutError; Exit 1 -> 503 gateway error.
  const makeFailSandbox = (exitCode: number) => ({
    uploadFile: async () => undefined,
    runCommand: async (_actor: unknown, _id: string, opts: { command: string }) => {
      if (opts.command.includes('sys.version_info')) return { exitCode: 0, stdout: '', stderr: '' }
      return { exitCode, stdout: '', stderr: '' }
    },
  }) as unknown as Parameters<typeof preparePublisher>[0]

  const publishLocalTimeout = await preparePublisher(makeFailSandbox(42), actor, 'sbx-2', 8080, { waitSeconds: 1 })
  await assert.rejects(publishLocalTimeout(connector), LocalReadinessTimeoutError)

  const publishGatewayFail = await preparePublisher(makeFailSandbox(1), actor, 'sbx-3', 8080, { waitSeconds: 1 })
  await assert.rejects(publishGatewayFail(connector), (error: unknown) =>
    error instanceof AppError && error.statusCode === 503 && error.code === 'upstream_unavailable')
})

test('Step 7: catalog recipes configure JuiceFS-safe SQLite WAL, OpenClaw local tool submounts, and readiness budgets', () => {
  const grafana = catalogApp('grafana')!
  assert.equal(grafana.variables.GF_DATABASE_WAL, 'true')
  assert.equal(grafana.variables.GF_DATABASE_QUERY_RETRIES, '5')
  assert.equal(catalogReleaseSpec(grafana).readinessTimeoutSeconds, 180)

  const openclaw = catalogApp('openclaw')!
  assert.equal(openclaw.variables.OPENCLAW_NO_RESPAWN, '1')
  assert.equal(openclaw.variables.NODE_COMPILE_CACHE, '/var/tmp/openclaw-compile-cache')
  assert.equal(catalogMount(openclaw).localRoot, true)
  assert.deepEqual(catalogMount(openclaw).persistentSubmounts, ['workspace'])
  assert.deepEqual(catalogMount(openclaw).localSubmounts, [
    { name: 'linuxbrew', seedFrom: '/home/linuxbrew/.linuxbrew' },
    { name: 'venv', venv: true },
  ])
  assert.deepEqual(catalogMount(openclaw).syncedSubmounts, [
    { name: '.openclaw', intervalSeconds: 30 },
    { name: 'npm-global', intervalSeconds: 60 },
    { name: 'uv', intervalSeconds: 60 },
    { name: 'go', intervalSeconds: 60 },
  ])

  const n8n = catalogApp('n8n')!
  assert.equal(n8n.variables.DB_SQLITE_POOL_SIZE, '2')
  assert.equal(catalogReleaseSpec(n8n).readinessTimeoutSeconds, 180)
})

test('Step 8: supervisor syncedSubmounts restores and transactionally backs up live WAL SQLite databases and config files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-sup-'))
  try {
    const result = await runPython(`
import importlib.util, json, sqlite3
from pathlib import Path

spec = importlib.util.spec_from_file_location('hosted_supervisor', ${JSON.stringify(SUPERVISOR_SCRIPT)})
sup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sup)

local_dir = Path(${JSON.stringify(dir)}) / 'local'
backing_dir = Path(${JSON.stringify(dir)}) / 'backing'
stage_dir = Path(${JSON.stringify(dir)}) / 'stage'
restored_dir = Path(${JSON.stringify(dir)}) / 'restored'
for p in (local_dir, backing_dir, stage_dir, restored_dir):
    p.mkdir()

# Open a LIVE WAL SQLite DB (keep connection open with uncommitted WAL frames not yet checkpointed!)
state_dir = local_dir / 'state'
state_dir.mkdir()
db_path = state_dir / 'openclaw.sqlite'
conn = sqlite3.connect(str(db_path))
conn.execute('PRAGMA journal_mode=WAL')
conn.execute('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)')
conn.execute("INSERT INTO kv VALUES ('reaction', 'ok')")
conn.commit()
# Write regular config + transient lock file
(local_dir / 'openclaw.json').write_text('{"mode":"live"}')
(local_dir / 'gateway.lock').write_text('123')
(local_dir / 'old.txt').write_text('remove-me')

cache = {}
sup.sync_tree(local_dir, backing_dir, stage_dir, cache, final=False)

# Remove old.txt and update SQLite while STILL open, then run final sync.
(local_dir / 'old.txt').unlink()
conn.execute("INSERT INTO kv VALUES ('second', 'persisted')")
conn.commit()
sup.sync_tree(local_dir, backing_dir, stage_dir, cache, final=True)
conn.close()

# Restore into a fresh VM directory and verify DB + config + deletion + skipped lock/WAL sidecars.
restored_cache = sup.restore_tree(backing_dir, restored_dir)
check = sqlite3.connect(str(restored_dir / 'state' / 'openclaw.sqlite'))
rows = sorted(check.execute('SELECT k, v FROM kv').fetchall())
check.close()

print(json.dumps({
    'rows': rows,
    'config': (restored_dir / 'openclaw.json').read_text(),
    'has_lock': (backing_dir / 'gateway.lock').exists(),
    'has_wal': (backing_dir / 'state' / 'openclaw.sqlite-wal').exists(),
    'has_deleted': (backing_dir / 'old.txt').exists(),
    'restored_keys': sorted(restored_cache.keys()),
}))
`) as Record<string, unknown>

    assert.deepEqual(result.rows, [['reaction', 'ok'], ['second', 'persisted']])
    assert.equal(result.config, '{"mode":"live"}')
    assert.equal(result.has_lock, false)
    assert.equal(result.has_wal, false)
    assert.equal(result.has_deleted, false)
    assert.deepEqual(result.restored_keys, ['openclaw.json', 'state/openclaw.sqlite'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Step 9: initialize_n8n retries non-JSON startup 200 responses before completing owner setup', async t => {
  let settingsCalls = 0
  let setupPayload: Record<string, unknown> | null = null
  const server = http.createServer((req, res) => {
    if (req.url === '/rest/settings') {
      settingsCalls += 1
      if (settingsCalls === 1) {
        // n8n 2.x can answer HTTP 200 with an empty body while starting up.
        res.writeHead(200)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { userManagement: { showSetupOnFirstLoad: true } } }))
      return
    }
    if (req.url === '/rest/owner/setup' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        setupPayload = JSON.parse(body) as Record<string, unknown>
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { id: 'owner-1' } }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = await listen(server)
  t.after(() => server.close())

  const dir = mkdtempSync(join(tmpdir(), 'corevelos-n8n-init-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const entries = join(dir, 'entries')
  writeFileSync(entries, Buffer.from('N8N_INITIAL_OWNER_EMAIL=admin@corevelos.local\0N8N_INITIAL_OWNER_PASSWORD=StrongPass123!\0', 'utf8'))

  const res = await runPython(`
import importlib.util, json
spec = importlib.util.spec_from_file_location('catalog_init', ${JSON.stringify(CATALOG_INIT_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.initialize_n8n(${JSON.stringify(entries)}, ${port})
print(json.dumps({'ok': True}))
`) as { ok: boolean }

  assert.equal(res.ok, true)
  assert.equal(settingsCalls, 2)
  assert.deepEqual(setupPayload, {
    email: 'admin@corevelos.local',
    password: 'StrongPass123!',
    firstName: 'Workspace',
    lastName: 'Admin',
  })
})

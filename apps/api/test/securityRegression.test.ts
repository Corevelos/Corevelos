import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { hostedBuildActor, hostedReleaseActor } from '@corevelos/control-plane/hosting/releases.js'
import { assertPreviewGuestPathAllowed } from '@corevelos/control-plane/routes/previewProxy.js'
import { isGuestControlledTrafficUrl, trafficTokenFetch, TRAFFIC_TOKEN_HEADERS } from '@corevelos/control-plane/sandboxEnvdAuth.js'
import { OpencodeClient } from '@corevelos/control-plane/velos/opencodeClient.js'

import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'
const controlPlaneRequire = createRequire(fileURLToPath(new URL('../../../packages/control-plane/package.json', import.meta.url)))
const { WebSocket } = controlPlaneRequire('ws') as {
  WebSocket: new (url: string) => {
    terminate: () => void
    once: (event: string, listener: (...args: any[]) => void) => void
  }
}

async function createHarness(options?: {
  previewUpstreamPort?: number
}) {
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
    ...(options?.previewUpstreamPort === undefined
      ? {}
      : { previewUpstreamResolver: () => ({ httpBaseUrl: `http://127.0.0.1:${options.previewUpstreamPort}` }) }),
    logger: false,
  })
  const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
  return {
    app,
    driver,
    auth: { authorization: `Bearer ${boot.bootstrapApiKey}` },
    close: async () => {
      await app.close()
      await cube.close()
      await schema.drop()
    },
  }
}

test('tenant metadata cannot request Cube host-mount or other Cube control keys on create or fork', async (t) => {
  const h = await createHarness()
  t.after(h.close)

  const mount = JSON.stringify([{ hostPath: '/data/shared', mountPath: '/mnt/host', readOnly: false }])
  for (const key of ['host-mount', 'plugin-volume-mounts', 'plugin-volume-sources', 'cube.master.vm.max_cpu', 'cube.template.build']) {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: h.auth,
      payload: { metadata: { [key]: key === 'host-mount' ? mount : '1' } },
    })
    assert.equal(res.statusCode, 400, `create must reject metadata key ${key}: ${res.statusCode} ${res.body}`)
  }

  const created = await h.app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: h.auth,
    payload: { metadata: { env: 'regression' } },
  })
  assert.equal(created.statusCode, 201, created.body)
  const parentId = created.json().sandboxId as string

  for (const key of ['host-mount', 'cube.master.vm.max_cpu']) {
    const fork = await h.app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${parentId}/fork`,
      headers: h.auth,
      payload: { metadata: { [key]: key === 'host-mount' ? mount : '1' } },
    })
    assert.equal(fork.statusCode, 400, `fork must reject metadata key ${key}: ${fork.statusCode} ${fork.body}`)
  }
})

test('fork keeps a default-created parent on the deployment network default and inherits explicit policies', async (t) => {
  const h = await createHarness()
  t.after(h.close)

  // A parent created without a policy uses the deployment default (open internet in the SDK path).
  // Forking it must not synthesize an explicit deny-all policy that takes the child offline.
  const defaultParent = await h.app.inject({ method: 'POST', url: '/api/v1/sandboxes', headers: h.auth, payload: {} })
  assert.equal(defaultParent.statusCode, 201, defaultParent.body)
  const defaultFork = await h.app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${defaultParent.json().sandboxId}/fork`,
    headers: h.auth,
    payload: {},
  })
  assert.equal(defaultFork.statusCode, 201, defaultFork.body)
  const defaultForkOptions = h.driver.createOptions.at(-1)
  assert.ok(defaultForkOptions)
  assert.equal('network' in defaultForkOptions ? defaultForkOptions.network : undefined, undefined,
    'a fork of a default-created parent must not invent an explicit network policy')
  const defaultChildNetwork = await h.app.inject({
    method: 'GET',
    url: `/api/v1/sandboxes/${defaultFork.json().sandboxId}/network`,
    headers: h.auth,
  })
  assert.equal(defaultChildNetwork.statusCode, 200, defaultChildNetwork.body)
  assert.equal(defaultChildNetwork.json().known, false)

  // A recorded parent policy is inherited by the child and reflected in its network state.
  const parentPolicy = {
    allowInternetAccess: false,
    rules: [{ name: 'deny-all', match: {}, action: { allow: false } }],
  }
  const policyParent = await h.app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: h.auth,
    payload: { network: parentPolicy },
  })
  assert.equal(policyParent.statusCode, 201, policyParent.body)
  const inheritedFork = await h.app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${policyParent.json().sandboxId}/fork`,
    headers: h.auth,
    payload: {},
  })
  assert.equal(inheritedFork.statusCode, 201, inheritedFork.body)
  assert.deepEqual(h.driver.createOptions.at(-1)?.network, parentPolicy)
  const inheritedNetwork = await h.app.inject({
    method: 'GET',
    url: `/api/v1/sandboxes/${inheritedFork.json().sandboxId}/network`,
    headers: h.auth,
  })
  assert.equal(inheritedNetwork.statusCode, 200, inheritedNetwork.body)
  assert.equal(inheritedNetwork.json().known, true)
  assert.deepEqual(inheritedNetwork.json().policy, parentPolicy)

  // An explicit fork policy replaces the inherited one without altering the parent.
  const overrideFork = await h.app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${policyParent.json().sandboxId}/fork`,
    headers: h.auth,
    payload: { network: { allowInternetAccess: true } },
  })
  assert.equal(overrideFork.statusCode, 201, overrideFork.body)
  assert.deepEqual(h.driver.createOptions.at(-1)?.network, { allowInternetAccess: true })
  const parentAfter = await h.app.inject({
    method: 'GET',
    url: `/api/v1/sandboxes/${policyParent.json().sandboxId}/network`,
    headers: h.auth,
  })
  assert.equal(parentAfter.statusCode, 200, parentAfter.body)
  assert.deepEqual(parentAfter.json().policy, parentPolicy)
})

test('internal hosted builder VMs are hidden from tenant sandbox surfaces but usable by the release actor', async (t) => {
  const h = await createHarness()
  t.after(h.close)

  const project = await h.app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
  const builderCreateActor = {
    sub: OSS_LOCAL_SUBJECT_ID,
    claims: {},
    [hostedReleaseActor]: true as const,
    [hostedBuildActor]: true as const,
  } as never
  const builder = await h.app.sandboxes.createSandbox(builderCreateActor, {
    projectId: project.id,
    exposure: 'restricted',
    autoPause: false,
    timeoutSeconds: 600,
  }, true)
  const builderId = builder.sandboxId
  assert.ok(builderId)

  const detail = await h.app.inject({ method: 'GET', url: `/api/v1/sandboxes/${builderId}`, headers: h.auth })
  assert.equal(detail.statusCode, 404, `tenant detail must hide builder: ${detail.body}`)
  const command = await h.app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${builderId}/commands`,
    headers: h.auth,
    payload: { command: 'echo owned', timeoutMs: 1000 },
  })
  assert.equal(command.statusCode, 404, `tenant command must hide builder: ${command.body}`)
  const token = await h.app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${builderId}/preview-token`,
    headers: h.auth,
    payload: { port: 3000 },
  })
  assert.equal(token.statusCode, 404, `tenant preview token must hide builder: ${token.body}`)
  const list = await h.app.inject({ method: 'GET', url: '/api/v1/sandboxes', headers: h.auth })
  assert.equal(list.statusCode, 200)
  assert.ok(!list.json().sandboxes.some((s: { sandboxId: string }) => s.sandboxId === builderId), 'builder omitted from list')
  const groups = await h.app.inject({ method: 'GET', url: '/api/v1/sandboxes/groups?groupBy=run_id', headers: h.auth })
  assert.equal(groups.statusCode, 200, groups.body)
  const bulk = await h.app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes/bulk-kill',
    headers: h.auth,
    payload: { metadata: { owner: 'x' }, dryRun: true },
  })
  assert.notEqual(bulk.statusCode, 500)

  // Internal release actor (which runs the builder) still reaches its commands.
  const releaseActor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {}, [hostedReleaseActor]: true as const } as never
  const result = await h.app.sandboxes.runCommand(releaseActor, builderId, {
    command: 'echo builder-ok', timeoutMs: 1000, background: false, stdin: false,
  })
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /builder-ok/)
})

test('preview proxy rejects sandbox control paths after decoding/normalization for HTTP and WebSocket', async (t) => {
  let hits = 0
  const upstream = createServer((req, res) => {
    hits += 1
    req.resume()
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`upstream:${req.url}`)
  })
  upstream.on('upgrade', (_req, socket) => {
    hits += 1
    socket.destroy()
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.close(); upstream.closeAllConnections() })
  const upstreamPort = (upstream.address() as AddressInfo).port

  const h = await createHarness({ previewUpstreamPort: upstreamPort })
  t.after(h.close)

  const created = await h.app.inject({ method: 'POST', url: '/api/v1/sandboxes', headers: h.auth, payload: { exposure: 'restricted' } })
  assert.equal(created.statusCode, 201, created.body)
  const sandboxId = created.json().sandboxId as string
  const tokenRes = await h.app.inject({
    method: 'POST', url: `/api/v1/sandboxes/${sandboxId}/preview-token`, headers: h.auth, payload: { port: 3000 },
  })
  assert.equal(tokenRes.statusCode, 201, tokenRes.body)
  const previewToken = tokenRes.json().token as string
  const query = `cv_token=${encodeURIComponent(previewToken)}`

  const blockedPaths = [
    `/sandbox/${sandboxId}/49983/process.Process/Start`,
    `/%73andbox/${sandboxId}/49983/files`,
    `//sandbox/${sandboxId}/49999/api/kernels`,
    `/foo/../sandbox/${sandboxId}/49983/files`,
    `/%2e/sandbox/${sandboxId}/49983/files`,
    `/%2573andbox/${sandboxId}/49983/files`,
    `/%5csandbox/${sandboxId}/49983/files`,
    `/sandbox`,
  ]
  for (const path of blockedPaths) {
    const before = hits
    const res = await h.app.inject({
      method: 'GET',
      url: `/api/v1/preview/${sandboxId}/3000${path}?${query}`,
    })
    assert.equal(res.statusCode, 403, `path ${path} must be rejected, got ${res.statusCode}: ${res.body}`)
    assert.equal(hits, before, `path ${path} must not reach upstream`)
  }

  // Ordinary guest paths still proxy.
  const okRes = await h.app.inject({ method: 'GET', url: `/api/v1/preview/${sandboxId}/3000/hello?${query}` })
  assert.equal(okRes.statusCode, 200, okRes.body)
  assert.match(okRes.body, /upstream:\/hello/)
  assert.equal(hits, 1)

  // Direct helper coverage for variants URL parsers may fold before routing.
  for (const path of ['/sandbox/x/49983', '/%73andbox/x/49983', '/a/../sandbox/x/49983', '/%2f%2fsandbox/x/49983', '/.//sandbox/x/49983']) {
    assert.throws(() => assertPreviewGuestPathAllowed(path), /control paths/i)
  }
  assert.doesNotThrow(() => assertPreviewGuestPathAllowed('/hello/sandbox'))
  assert.doesNotThrow(() => assertPreviewGuestPathAllowed('/100%25?x=1'))

  // WebSocket path must also be rejected before upstream upgrade.
  const wsUrl = await h.app.listen({ port: 0, host: '127.0.0.1' })
  const wsBase = wsUrl.replace(/^http/, 'ws')
  const beforeWs = hits
  const code = await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/v1/preview/${sandboxId}/3000/sandbox/${sandboxId}/49983/ws?${query}`)
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('ws timeout')) }, 5000)
    ws.once('error', (error: Error) => { clearTimeout(timer); reject(error) })
    ws.once('close', (closeCode: number) => { clearTimeout(timer); resolve(closeCode) })
  })
  assert.equal(code, 4403)
  assert.equal(hits, beforeWs, 'blocked WS must not reach upstream')
})

test('isGuestControlledTrafficUrl limits the global fetch redirect guard to guest endpoints', () => {
  const env = (overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv => overrides
  assert.equal(isGuestControlledTrafficUrl(new URL('https://3000-sbx-a.cube.test/files'), 'cube.test'), true)
  assert.equal(isGuestControlledTrafficUrl(new URL('https://cube.test/health'), 'cube.test'), true)
  assert.equal(isGuestControlledTrafficUrl(new URL('https://api.example.test/health'), 'cube.test'), false)

  const debug = env({ E2B_DEBUG: 'true' })
  assert.equal(isGuestControlledTrafficUrl(new URL('http://localhost:49999/execute'), 'cube.test', debug), true)
  assert.equal(isGuestControlledTrafficUrl(new URL('http://127.0.0.1:49983/files'), 'cube.test', debug), true)
  assert.equal(isGuestControlledTrafficUrl(new URL('http://localhost:49999/execute'), 'cube.test', env({ E2B_DEBUG: 'false' })), false)
  assert.equal(isGuestControlledTrafficUrl(new URL('http://localhost:49998/health'), 'cube.test', debug), false)

  const direct = env({ E2B_SANDBOX_URL: 'http://127.0.0.1:49983/sandbox' })
  assert.equal(isGuestControlledTrafficUrl(new URL('http://127.0.0.1:49983/files'), 'cube.test', direct), true)
  assert.equal(isGuestControlledTrafficUrl(new URL('http://127.0.0.1:49984/files'), 'cube.test', direct), false)
})

test('trafficTokenFetch and OpencodeClient refuse guest-controlled redirects', async (t) => {
  const internalHits: string[] = []
  const internal = createServer((req, res) => {
    internalHits.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('INTERNAL-CANARY')
  })
  internal.listen(0, '127.0.0.1')
  await once(internal, 'listening')
  const internalUrl = `http://127.0.0.1:${(internal.address() as AddressInfo).port}/internal/secret`

  let redirectStatus = 302
  const guest = createServer((req, res) => {
    req.resume()
    res.writeHead(redirectStatus, { Location: internalUrl })
    res.end()
  })
  guest.listen(0, '127.0.0.1')
  await once(guest, 'listening')
  const guestUrl = `http://127.0.0.1:${(guest.address() as AddressInfo).port}`
  const closeServer = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()))
  t.after(async () => {
    await closeServer(guest)
    await closeServer(internal)
    guest.closeAllConnections()
    internal.closeAllConnections()
  })

  // The sandbox host policy applies even without a traffic token (public sandbox).
  const seenInits: Array<Record<string, unknown> | undefined> = []
  const wrapped = trafficTokenFetch(async (_input, init) => {
    seenInits.push(init as Record<string, unknown> | undefined)
    return new Response('ok')
  }, (id) => (id === 'sbx-a' ? 'secret-traffic-token' : undefined), 'cube.test')
  await wrapped('https://3000-sbx-a.cube.test/files', { method: 'GET' })
  await wrapped('https://3000-sbx-b.cube.test/files')
  await wrapped('https://3000-sbx-a.cube.test/files', { redirect: 'manual' })
  await wrapped('https://api.example.test/health')
  assert.equal(seenInits[0]?.redirect, 'error')
  assert.equal(seenInits[1]?.redirect, 'error')
  assert.equal(seenInits[2]?.redirect, 'manual')
  assert.equal(seenInits[3]?.redirect, 'error')
  const injectedHeaders = new Headers(seenInits[0]?.headers as Headers)
  for (const name of TRAFFIC_TOKEN_HEADERS) assert.equal(injectedHeaders.get(name), 'secret-traffic-token')

  const isRedirectRefusal = (error: unknown) => {
    const text = `${(error as Error)?.message ?? error} ${String((error as { cause?: unknown })?.cause ?? '')}`
    return /redirect/i.test(text)
  }

  // Real fetch: a 302 from a sandbox host must never be followed.
  const realWrapped = trafficTokenFetch(fetch as unknown as Parameters<typeof trafficTokenFetch>[0], () => undefined, '127.0.0.1')
  await assert.rejects(realWrapped(`${guestUrl}/files`), isRedirectRefusal)
  assert.deepEqual(internalHits, [])

  // 307 POST replay must also be refused.
  redirectStatus = 307
  await assert.rejects(realWrapped(`${guestUrl}/submit`, {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'payload',
  }), isRedirectRefusal)
  assert.deepEqual(internalHits, [])

  // OpencodeClient uses direct fetch; both request() and openEventStream() must refuse redirects.
  for (const mode of ['302', '307'] as const) {
    redirectStatus = mode === '302' ? 302 : 307
    const client = new OpencodeClient({ baseUrlOverride: guestUrl })
    const target = { sandboxId: 'sbx', domain: 'cube.test', trafficToken: 'traffic', serverPassword: 'pw' }
    await assert.rejects(client.listFiles(target, '/'), isRedirectRefusal)
    if (mode === '307') {
      await assert.rejects(client.abort(target, 'session-1'), isRedirectRefusal)
    }
    assert.deepEqual(internalHits, [], `OpencodeClient ${mode} must not follow redirect`)
  }
})

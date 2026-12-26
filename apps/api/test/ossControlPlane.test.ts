import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { AppError, mapSdkError } from '@corevelos/control-plane/errors.js'
import { registerSandboxTrafficToken, unregisterSandboxTrafficToken } from '@corevelos/control-plane/sandboxEnvdAuth.js'

import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { configureOssSandboxTransport } from '../src/sandboxTransport.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parseCookies(setCookies: string | string[] | undefined): Record<string, { value: string; attrs: string }> {
  const list = Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : []
  const out: Record<string, { value: string; attrs: string }> = {}
  for (const header of list) {
    const parts = header.split(';').map((p) => p.trim())
    const [pair, ...rest] = parts
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    out[pair.slice(0, eq)] = { value: pair.slice(eq + 1), attrs: rest.join('; ') }
  }
  return out
}

function cookieHeader(jar: Record<string, { value: string }>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v.value}`)
    .join('; ')
}

async function startMockPreviewUpstream() {
  const seen: Array<{ url: string; trafficToken?: string }> = []
  const server = createServer((req, res) => {
    seen.push({
      url: req.url ?? '/',
      trafficToken: typeof req.headers['e2b-traffic-access-token'] === 'string'
        ? req.headers['e2b-traffic-access-token']
        : undefined,
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('OSS migrations create ONLY core + OSS tables and ZERO Cloud billing/WorkOS/AI tables', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const { rows } = await schema.db.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1
       ORDER BY table_name`,
      [schema.schema],
    )
    const tables = new Set(rows.map((r) => r.table_name))

    // Core + OSS tables must exist
    for (const required of [
      'projects',
      'api_keys',
      'sandbox_exposure',
      'hosted_services',
      'hosted_domains',
      'velos_conversations',
      'velos_credentials',
      'oss_local_users',
      'oss_local_sessions',
      'user_onboarding_state',
      'webhook_endpoints',
      'schedules',
    ]) {
      assert.ok(tables.has(required), `Expected table ${required} in OSS schema`)
    }

    // Cloud-only tables must NOT exist
    for (const forbidden of [
      'billing_wallets',
      'billing_wallet_transactions',
      'billing_intervals',
      'billing_invoices',
      'billing_entitlements',
      'billing_spend_caps',
      'workos_identities',
      'ai_inference_events',
      'ai_model_catalog',
      'project_tenant_quotas',
    ]) {
      assert.ok(!tables.has(forbidden), `Forbidden Cloud table ${forbidden} leaked into OSS schema`)
    }
  } finally {
    await schema.drop()
  }
})

test('OSS local auth lifecycle, HTTP cookie flags, CSRF, bootstrap, API keys with expiry, sandboxes, preview proxy, wildcard hosting, Velos BYOC, MCP, and 404 on Cloud routes', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const dataDir = mkdtempSync(join(tmpdir(), 'corevelos-oss-test-'))
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const upstream = await startMockPreviewUpstream()

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production', // verify OSS works in production mode over plain HTTP without AuthKit!
    COREVELOS_AUTH_MODE: 'local',
    COREVELOS_DATA_DIR: dataDir,
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    HOSTING_ENABLED: 'true',
    HOSTING_DNS_MODE: 'wildcard',
    HOSTING_DOMAIN: 'apps.local.test',
    HOSTING_CONNECT_HOST: 'connect.apps.local.test',
    HOSTING_EDGE_TOKEN: 'oss_hosting_edge_token_0123456789abcdefghijklmnopqrstuvwxyz',
    HOSTING_CUSTOM_DOMAINS: 'true',
  }

  const config = parseOssConfig(env)
  assert.ok(config.API_KEY_PEPPER.length >= 32, 'auto-generated API_KEY_PEPPER')
  assert.ok(config.SESSION_SECRET.length >= 32, 'auto-generated SESSION_SECRET')
  assert.ok(config.VELOS_ENCRYPTION_KEY.length >= 32, 'auto-generated VELOS_ENCRYPTION_KEY')
  assert.equal(statSync(join(dataDir, 'secrets.json')).mode & 0o777, 0o600)

  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    hostingEnv: env,
    previewUpstreamResolver: ({ trafficToken }) => ({
      httpBaseUrl: upstream.baseUrl,
      ...(trafficToken ? { trafficToken } : {}),
    }),
    logger: false,
  })

  try {
    // 1. First-boot bootstrap creates Default project + 0600 bootstrap API key
    const boot1 = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.ok(boot1.bootstrapApiKey?.startsWith('cv_'), 'bootstrap key minted')
    assert.ok(boot1.bootstrapKeyFile, 'bootstrap key file written')
    assert.equal(statSync(boot1.bootstrapKeyFile!).mode & 0o777, 0o600)
    assert.equal(readFileSync(boot1.bootstrapKeyFile!, 'utf8').trim(), boot1.bootstrapApiKey)

    // Idempotent second run does not rotate or mint another key
    const boot2 = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.equal(boot2.bootstrapApiKey, undefined)

    const apiKeyHeaders = { authorization: `Bearer ${boot1.bootstrapApiKey}` }

    // 2. Local auth status -> setup -> duplicate setup 409 -> logout -> login -> CSRF check
    const status0 = await app.inject({ method: 'GET', url: '/api/v1/auth/status' })
    assert.equal(status0.statusCode, 200)
    assert.deepEqual(status0.json(), {
      mode: 'local',
      needsSetup: true,
      authenticated: false,
      user: null,
    })

    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'admin@selfhost.local', password: 'super-secure-password-123' },
    })
    assert.equal(setupRes.statusCode, 201)
    assert.equal(setupRes.json().user.email, 'admin@selfhost.local')
    const setupCookies = parseCookies(setupRes.headers['set-cookie'])
    assert.ok(setupCookies.cv_oss_session?.value.startsWith('ls_'))
    assert.ok(setupCookies.cv_oss_session?.attrs.includes('HttpOnly'))
    assert.ok(setupCookies.cv_oss_session?.attrs.includes('SameSite=Lax'))
    assert.ok(!setupCookies.cv_oss_session?.attrs.includes('Secure'), 'HTTP localhost must NOT set Secure cookie')
    assert.ok((setupCookies['cv-csrf']?.value.length ?? 0) >= 32)

    // Setup is permanently locked once 1 admin exists
    const setupAgain = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'attacker@evil.test', password: 'another-password-123' },
    })
    assert.equal(setupAgain.statusCode, 409)

    // Cookie POST without X-CSRF-Token is rejected 403
    const noCsrfRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: cookieHeader(setupCookies) },
      payload: { name: 'Should Fail' },
    })
    assert.equal(noCsrfRes.statusCode, 403)

    // Cookie POST WITH matching X-CSRF-Token succeeds
    const withCsrfRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: {
        cookie: cookieHeader(setupCookies),
        'x-csrf-token': setupCookies['cv-csrf']!.value,
      },
      payload: { name: 'OSS Workspace Project' },
    })
    assert.equal(withCsrfRes.statusCode, 201)
    const createdProjectId = withCsrfRes.json().id as string

    // Logout clears session and invalidates old cookie
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        cookie: cookieHeader(setupCookies),
        'x-csrf-token': setupCookies['cv-csrf']!.value,
      },
    })
    assert.equal(logoutRes.statusCode, 204)

    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: { cookie: cookieHeader(setupCookies) },
    })
    assert.equal(afterLogout.statusCode, 401)

    // Login with scrypt password succeeds
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@selfhost.local', password: 'super-secure-password-123' },
    })
    assert.equal(loginRes.statusCode, 200)
    const sessionCookies = parseCookies(loginRes.headers['set-cookie'])
    const browserHeaders = {
      cookie: cookieHeader(sessionCookies),
      'x-csrf-token': sessionCookies['cv-csrf']!.value,
    }

    // 3. Mint an API key with `expiresAt` and verify + revoke it
    const futureExpiry = new Date(Date.now() + 3_600_000).toISOString()
    const mintKeyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/keys',
      headers: browserHeaders,
      payload: { name: 'CI Key', projectId: createdProjectId, expiresAt: futureExpiry },
    })
    assert.equal(mintKeyRes.statusCode, 201)
    const minted = mintKeyRes.json() as { keyId: string; expiresAt: string | null; key: string }
    assert.ok(minted.key.startsWith('cv_'))
    assert.equal(minted.expiresAt, futureExpiry)

    const keyCheckRes = await app.inject({
      method: 'GET',
      url: '/api/v1/sandboxes',
      headers: { authorization: `Bearer ${minted.key}` },
    })
    assert.equal(keyCheckRes.statusCode, 200)

    // Revoke key -> immediate 401
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/keys/${minted.keyId}`,
      headers: browserHeaders,
    })
    assert.equal(revokeRes.statusCode, 200)
    const revokedCheck = await app.inject({
      method: 'GET',
      url: '/api/v1/sandboxes',
      headers: { authorization: `Bearer ${minted.key}` },
    })
    assert.equal(revokedCheck.statusCode, 401)

    // 4. Sandbox lifecycle + zero burn-rate summary + commands + files + snapshots + volumes
    const createSbx = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: apiKeyHeaders,
      payload: {
        exposure: 'restricted',
        autoPause: true,
        autoResume: true,
        idleTimeoutSeconds: 60,
        metadata: { env: 'oss-test' },
      },
    })
    assert.equal(createSbx.statusCode, 201)
    const sbx = createSbx.json() as { sandboxId: string; trafficAccessToken?: string }
    assert.ok(sbx.sandboxId.startsWith('sbx_oss_'))
    assert.ok(sbx.trafficAccessToken)

    const cmdRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/commands`,
      headers: apiKeyHeaders,
      payload: { command: 'echo hello-oss', timeoutMs: 5000 },
    })
    assert.equal(cmdRes.statusCode, 200)
    assert.equal(cmdRes.json().stdout, 'hello-oss\n')

    const writeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/files`,
      headers: apiKeyHeaders,
      payload: { path: '/workspace/hi.txt', content: 'hello self-hosted world' },
    })
    assert.equal(writeRes.statusCode, 201)

    const readRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/files?path=%2Fworkspace%2Fhi.txt`,
      headers: apiKeyHeaders,
    })
    assert.equal(readRes.statusCode, 200)
    assert.equal(readRes.json().content, 'hello self-hosted world')

    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/v1/sandboxes/summary',
      headers: apiKeyHeaders,
    })
    assert.equal(summaryRes.statusCode, 200)
    assert.equal(summaryRes.json().running, 1)
    assert.equal(summaryRes.json().burnRateMicrosPerHour, 0)

    // Live CPU/memory resize: auth, schema, ownership, success, and paused conflict.
    const unauthResize = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/resize`,
      payload: { cpu: 2000 },
    })
    assert.equal(unauthResize.statusCode, 401)

    for (const invalid of [{}, { cpu: 1500 }, { memory: 100 }, { cpu: 2000, extra: true }]) {
      const badResize = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sbx.sandboxId}/resize`,
        headers: apiKeyHeaders,
        payload: invalid,
      })
      assert.equal(badResize.statusCode, 400, `invalid resize body ${JSON.stringify(invalid)} must 400`)
    }

    const missingResize = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes/sbx_oss_missing/resize',
      headers: apiKeyHeaders,
      payload: { cpu: 2000 },
    })
    assert.equal(missingResize.statusCode, 404)

    const resizeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/resize`,
      headers: apiKeyHeaders,
      payload: { cpu: 4000, memory: 4096 },
    })
    assert.equal(resizeRes.statusCode, 200)
    assert.deepEqual(resizeRes.json(), { sandboxId: sbx.sandboxId, cpuCount: 4, memoryMB: 4096 })
    assert.equal(driver.sandboxes.get(sbx.sandboxId)?.info.cpuCount, 4)
    assert.equal(driver.sandboxes.get(sbx.sandboxId)?.info.memoryMB, 4096)
    assert.deepEqual(cube.resizeCalls, [{ sandboxId: sbx.sandboxId, cpu: 4000, memory: 4096 }])

    // 5. Idle auto-pause -> Auth-Before-Wake -> signed preview token sets HTTP-safe SameSite=Lax cookie
    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/pause`,
      headers: apiKeyHeaders,
    })
    assert.equal(pauseRes.statusCode, 200)
    assert.equal(driver.sandboxes.get(sbx.sandboxId)?.info.state, 'paused')

    const pausedResize = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/resize`,
      headers: apiKeyHeaders,
      payload: { cpu: 4000 },
    })
    assert.equal(pausedResize.statusCode, 409)
    assert.equal(cube.resizeCalls.length, 1)

    // Unauthenticated preview access MUST fail 401 WITHOUT waking the paused sandbox
    const unauthPreview = await app.inject({
      method: 'GET',
      url: `/api/v1/preview/${sbx.sandboxId}/3000/hello`,
    })
    assert.equal(unauthPreview.statusCode, 401)
    assert.equal(cube.resumeCalls.length, 0, 'Auth-Before-Wake must not wake paused sandbox on 401')

    // Mint signed preview token -> bootstrap over HTTP -> wakes sandbox + sets SameSite=Lax (non-Secure) cookie
    const previewTokRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/preview-token`,
      headers: apiKeyHeaders,
      payload: { port: 3000, ttlSeconds: 300 },
    })
    assert.equal(previewTokRes.statusCode, 201)
    const previewTokBody = previewTokRes.json() as { token: string; url: string }
    const previewToken = previewTokBody.token
    assert.ok(previewTokBody.url.includes('cv_token='))

    const previewRes = await app.inject({
      method: 'GET',
      url: `/api/v1/preview/${sbx.sandboxId}/3000/hello?cv_token=${encodeURIComponent(previewToken)}`,
    })
    assert.equal(previewRes.statusCode, 200)
    assert.equal(previewRes.json().ok, true)
    assert.equal(cube.resumeCalls.length, 1, 'Authenticated preview request transparently woke sandbox')
    const previewCookies = parseCookies(previewRes.headers['set-cookie'])
    const pvCookie = Object.values(previewCookies)[0]
    assert.ok(pvCookie, 'preview proxy must set signed preview cookie')
    assert.ok(pvCookie.attrs.includes('SameSite=Lax'), `Expected SameSite=Lax over HTTP, got: ${pvCookie.attrs}`)
    assert.ok(!pvCookie.attrs.includes('Secure'), `HTTP preview cookie must NOT set Secure, got: ${pvCookie.attrs}`)

    // 6. Scoped browser token (`cvs_...`) enforces single-sandbox + GET-only `?token=cvs_...`
    const browserTokRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/tokens`,
      headers: apiKeyHeaders,
      payload: { scopes: ['files'], ttlSeconds: 300 },
    })
    assert.equal(browserTokRes.statusCode, 201)
    const cvsToken = browserTokRes.json().token as string
    assert.ok(cvsToken.startsWith('cvs_'))

    // Allowed via Bearer `cvs_...` for its permitted scope (`files`)
    const cvsAllowed = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/files?path=%2Fworkspace%2Fhi.txt`,
      headers: { authorization: `Bearer ${cvsToken}` },
    })
    assert.equal(cvsAllowed.statusCode, 200)

    // Refused on disallowed scope (`exec` / `POST /commands`)
    const cvsDenied = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sbx.sandboxId}/commands`,
      headers: { authorization: `Bearer ${cvsToken}` },
      payload: { command: 'echo nope' },
    })
    assert.equal(cvsDenied.statusCode, 403)

    // 7. App Hosting works in wildcard DNS mode + custom domain claim with ZERO Cloudflare
    const createSvcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/hosting/services',
      headers: browserHeaders,
      payload: {
        name: 'my-oss-app',
        projectId: createdProjectId,
        mode: 'https',
        port: 3000,
      },
    })
    assert.equal(createSvcRes.statusCode, 201, `Create hosted service failed: ${createSvcRes.body}`)
    const hostedSvc = createSvcRes.json() as { id: string; endpoint: string | null }
    assert.ok(hostedSvc.endpoint?.includes('apps.local.test'), `Expected apps.local.test in ${hostedSvc.endpoint}`)

    const claimDomainRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/hosting/services/${hostedSvc.id}/domains/app.example.org`,
      headers: browserHeaders,
    })
    assert.equal(claimDomainRes.statusCode, 200, `Claim domain failed: ${claimDomainRes.body}`)
    assert.equal(claimDomainRes.json().hostname, 'app.example.org')

    // 8. Velos BYOC encrypted credentials CRUD + provider list (zero plaintext in DB or DTO)
    const createCredRes = await app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      headers: browserHeaders,
      payload: {
        providerId: 'anthropic',
        label: 'My Local Claude Key',
        apiKey: 'sk-ant-oss-super-secret-value-12345',
      },
    })
    assert.equal(createCredRes.statusCode, 201)
    const credDto = createCredRes.json() as { id: string; providerId: string; label: string }
    assert.equal(credDto.providerId, 'anthropic')
    assert.ok(!JSON.stringify(credDto).includes('sk-ant-oss-super-secret'))

    // Confirm Postgres row contains ciphertext only (never plaintext)
    const dbCredRows = await schema.db.query<{ ciphertext: Buffer }>(
      'SELECT ciphertext FROM velos_credentials WHERE id = $1',
      [credDto.id],
    )
    assert.equal(dbCredRows.rows.length, 1)
    assert.ok(!dbCredRows.rows[0]!.ciphertext.toString('utf8').includes('sk-ant-oss-super-secret'))

    const providersRes = await app.inject({
      method: 'GET',
      url: '/api/v1/velos/providers',
      headers: browserHeaders,
    })
    assert.equal(providersRes.statusCode, 200)
    const anthropicProvider = (providersRes.json().providers as Array<{ providerId: string }>).find((p) => p.providerId === 'anthropic')
    assert.ok(anthropicProvider, 'BYOC Anthropic provider must appear in /velos/providers')

    const delCredRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/velos/credentials/${credDto.id}`,
      headers: browserHeaders,
    })
    assert.equal(delCredRes.statusCode, 200)

    // 9. Streamable HTTP `/mcp` works with standard `Authorization: Bearer cv_...` in production mode (zero AuthKit)
    const mcpInitRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        ...apiKeyHeaders,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'oss-test', version: '1.0.0' },
        },
      },
    })
    assert.equal(mcpInitRes.statusCode, 200, `Expected MCP 200, got ${mcpInitRes.statusCode}: ${mcpInitRes.body}`)
    assert.ok(mcpInitRes.body.includes('corevelos') || mcpInitRes.body.includes('protocolVersion'))

    // 10. All Cloud-only routes return 404
    for (const cloudPath of [
      '/api/v1/billing/estimate',
      '/api/v1/organizations',
      '/api/v1/ai/v1/models',
      '/api/v1/admin/fleet',
      `/api/v1/projects/${createdProjectId}/tenants`,
    ]) {
      const res = await app.inject({ method: 'GET', url: cloudPath, headers: apiKeyHeaders })
      assert.equal(res.statusCode, 404, `Cloud route ${cloudPath} must return 404 in OSS, got ${res.statusCode}`)
    }
  } finally {
    await app.close()
    await upstream.close()
    await cube.close()
    rmSync(dataDir, { recursive: true, force: true })
    await schema.drop()
  }
})

test('OSS COREVELOS_AUTH_MODE=api-key and COREVELOS_AUTH_MODE=none loopback guard', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)

  try {
    // Mode: `api-key`
    const apiKeyEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      COREVELOS_AUTH_MODE: 'api-key',
      DATABASE_URL: TEST_DB_URL,
      DATABASE_SCHEMA: schema.schema,
      E2B_API_URL: cube.baseUrl,
      E2B_API_KEY: 'oss-test-cube-key',
    }
    const apiKeyConfig = parseOssConfig(apiKeyEnv)
    const appApiKey = await createOssApp({
      config: apiKeyConfig,
      env: apiKeyEnv,
      db: schema.db,
      ownsDb: false,
      driver,
      cubeApi: cube.client,
      logger: false,
    })
    try {
      const boot = await runOssBootstrap({ db: schema.db, keys: appApiKey.keys, projects: appApiKey.projects, config: apiKeyConfig })
      assert.ok(boot.bootstrapApiKey)

      const loginRes = await appApiKey.inject({
        method: 'POST',
        url: '/api/v1/auth/api-key',
        payload: { apiKey: boot.bootstrapApiKey },
      })
      assert.equal(loginRes.statusCode, 200)
      const cookies = parseCookies(loginRes.headers['set-cookie'])
      assert.ok(cookies.cv_oss_session?.value.startsWith('ak_'))

      const projectsRes = await appApiKey.inject({
        method: 'GET',
        url: '/api/v1/projects',
        headers: { cookie: cookieHeader(cookies) },
      })
      assert.equal(projectsRes.statusCode, 200)
    } finally {
      await appApiKey.close()
    }

    // Mode: `none` (loopback allowed, non-loopback refused 403)
    const noAuthEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      COREVELOS_AUTH_MODE: 'none',
      DATABASE_URL: TEST_DB_URL,
      DATABASE_SCHEMA: schema.schema,
      E2B_API_URL: cube.baseUrl,
      E2B_API_KEY: 'oss-test-cube-key',
    }
    const appNone = await createOssApp({
      config: parseOssConfig(noAuthEnv),
      env: noAuthEnv,
      db: schema.db,
      ownsDb: false,
      driver,
      cubeApi: cube.client,
      logger: false,
    })
    try {
      const loopbackOk = await appNone.inject({
        method: 'GET',
        url: '/api/v1/sandboxes',
        remoteAddress: '127.0.0.1',
      })
      assert.equal(loopbackOk.statusCode, 200)

      const lanBlocked = await appNone.inject({
        method: 'GET',
        url: '/api/v1/sandboxes',
        remoteAddress: '192.168.1.50',
      })
      assert.equal(lanBlocked.statusCode, 403)
    } finally {
      await appNone.close()
    }
  } finally {
    await cube.close()
    await schema.drop()
  }
})

test('OSS automatically syncs READY host Cube templates, resolves default template from host, and supports on-demand resync', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'tpl-local-base-0001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-local-base-clean'],
      imageInfo: '127.0.0.1:15000/corevelos-local/base:clean@sha256:aaa',
      createdAt: '2026-12-08T10:00:00Z',
    },
    {
      templateID: 'tpl-local-docker-0002',
      status: 'READY',
      public: true,
      aliases: ['corevelos-local-docker-clean'],
      imageInfo: '127.0.0.1:15000/corevelos-local/docker:clean@sha256:bbb',
      createdAt: '2026-12-08T11:00:00Z',
    },
    {
      templateID: 'tpl-local-building-0003',
      status: 'BUILDING',
      public: true,
      aliases: ['building-template'],
      imageInfo: '127.0.0.1:15000/corevelos-local/building:latest',
      createdAt: '2026-12-08T12:00:00Z',
    },
    {
      templateID: 'snap-should-skip-0004',
      status: 'READY',
      public: false,
      aliases: [],
      imageInfo: '',
      createdAt: '2026-12-08T12:00:00Z',
    },
    {
      templateID: 'tpl-private-velos-0005',
      status: 'READY',
      public: false,
      aliases: ['velos-internal'],
      imageInfo: '127.0.0.1:15000/corevelos-local/velos:clean',
      createdAt: '2026-12-08T12:00:00Z',
    },
  ])

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    VELOS_TEMPLATE_ID: 'tpl-private-velos-0005',
    // CUBE_TEMPLATE_ID intentionally omitted (defaults to 'base', which does not exist on Cube)
  }

  const app = await createOssApp({
    config: parseOssConfig(env),
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  try {
    // 1. Only READY non-snapshot, non-private-internal templates were synced, and Base was chosen as default
    assert.equal(app.templateSync.syncedCount, 2)
    assert.equal(app.templateSync.totalReady, 2)
    assert.equal(app.templateSync.defaultTemplateId, 'tpl-local-base-0001')
    assert.equal(app.templateSync.defaultResolvedFromHost, true)

    // 2. GET /api/v1/templates returns both templates with Base marked as default
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/templates?kind=template',
      remoteAddress: '127.0.0.1',
    })
    assert.equal(listRes.statusCode, 200)
    const listed = listRes.json() as {
      templates: Array<{ templateId: string; name?: string; aliases: string[]; isDefault?: boolean }>
    }
    assert.equal(listed.templates.length, 2)
    const baseTpl = listed.templates.find((t) => t.templateId === 'tpl-local-base-0001')
    const dockerTpl = listed.templates.find((t) => t.templateId === 'tpl-local-docker-0002')
    assert.ok(baseTpl)
    assert.equal(baseTpl.name, 'Base')
    assert.equal(baseTpl.isDefault, true)
    assert.ok(baseTpl.aliases.includes('corevelos-base'))
    assert.ok(dockerTpl)
    assert.equal(dockerTpl.name, 'Docker')
    assert.ok(dockerTpl.aliases.includes('corevelos-docker'))

    // 3. Creating a VM with omitted template uses the resolved real host template ID (not phantom 'base')
    const defaultCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { metadata: { name: 'default-vm' } },
    })
    assert.equal(defaultCreate.statusCode, 201)
    assert.equal((defaultCreate.json() as { template: string }).template, 'tpl-local-base-0001')

    // 4. Creating a VM by explicit canonical template ID and by derived platform alias both work
    const byIdCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { template: 'tpl-local-docker-0002', metadata: { name: 'docker-vm' } },
    })
    assert.equal(byIdCreate.statusCode, 201)
    assert.equal((byIdCreate.json() as { template: string }).template, 'tpl-local-docker-0002')

    const byAliasCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      remoteAddress: '127.0.0.1',
      payload: { template: 'corevelos-docker', metadata: { name: 'alias-vm' } },
    })
    assert.equal(byAliasCreate.statusCode, 201)
    assert.equal((byAliasCreate.json() as { template: string }).template, 'tpl-local-docker-0002')

    // 5. Adding another READY template on Cube later and calling POST /api/v1/templates/sync registers it idempotently
    cube.templates.push({
      templateID: 'tpl-local-chromium-0006',
      status: 'READY',
      public: true,
      aliases: ['corevelos-local-chromium-clean'],
      imageInfo: '127.0.0.1:15000/corevelos-local/chromium:clean@sha256:ccc',
      createdAt: '2026-12-08T13:00:00Z',
    })
    const syncRes = await app.inject({
      method: 'POST',
      url: '/api/v1/templates/sync',
      remoteAddress: '127.0.0.1',
    })
    assert.equal(syncRes.statusCode, 200)
    const syncBody = syncRes.json() as { syncedCount: number; totalReady: number; defaultTemplateId: string }
    assert.equal(syncBody.syncedCount, 1)
    assert.equal(syncBody.totalReady, 3)
    assert.equal(syncBody.defaultTemplateId, 'tpl-local-base-0001')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('CubeApiClient and mapSdkError classify 404 template-not-found on create as not_found rather than sandbox_not_found or 502', async () => {
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [])
  try {
    // Native POST /sandboxes 404 (missing template) must NOT be misclassified as sandbox_not_found
    await assert.rejects(
      () => cube.client.createSandbox({ templateID: 'missing-tpl' }),
      (error: unknown) => {
        assert.ok(error instanceof AppError)
        assert.equal(error.statusCode, 404)
        assert.equal(error.code, 'not_found')
        assert.match(error.message, /template missing-tpl not found/i)
        return true
      },
    )

    // POST /sandboxes/:id/pause 404 must still be classified as sandbox_not_found
    await assert.rejects(
      () => cube.client.pauseSandbox('sbx-does-not-exist'),
      (error: unknown) => {
        assert.ok(error instanceof AppError)
        assert.equal(error.statusCode, 404)
        assert.equal(error.code, 'sandbox_not_found')
        return true
      },
    )

    // SDK SandboxError('404: template base not found...') must map to 404 not_found (not 502 upstream_error)
    const mapped = mapSdkError(
      new Error('404: template base not found: failed to resolve template identifier "base": template not found'),
      'create sandbox from template base',
    )
    assert.equal(mapped.statusCode, 404)
    assert.equal(mapped.code, 'not_found')
  } finally {
    await cube.close()
  }
})

test('configureOssSandboxTransport arms SDK env, gateway pin, and restricted envd traffic-token auth', () => {
  const savedEnv = {
    E2B_API_URL: process.env.E2B_API_URL,
    E2B_API_KEY: process.env.E2B_API_KEY,
    E2B_DOMAIN: process.env.E2B_DOMAIN,
    E2B_SANDBOX_URL: process.env.E2B_SANDBOX_URL,
  }
  try {
    const state = configureOssSandboxTransport({
      E2B_API_URL: 'http://127.0.0.1:3000',
      E2B_API_KEY: 'test-cube-key',
      E2B_DOMAIN: 'sandbox.corevelos.test',
      E2B_SANDBOX_URL: '',
      CUBE_SANDBOX_GATEWAY: '',
      NODE_EXTRA_CA_CERTS: '',
    })

    // 1. SDK env values are exported for @e2b/code-interpreter
    assert.equal(process.env.E2B_API_URL, 'http://127.0.0.1:3000')
    assert.equal(process.env.E2B_API_KEY, 'test-cube-key')
    assert.equal(process.env.E2B_DOMAIN, 'sandbox.corevelos.test')

    // 2. Empty CUBE_SANDBOX_GATEWAY falls back to E2B_API_URL host (127.0.0.1)
    assert.ok(state.sandboxGateway !== null)
    assert.equal(state.sandboxGateway.address, '127.0.0.1')

    // 3. Restricted sandbox traffic-token auth patches global fetch + SDK undici
    const allSeen = [...state.sandboxTrafficAuth.patched, ...state.sandboxTrafficAuth.skipped]
    assert.ok(allSeen.includes('global') || state.sandboxTrafficAuth.patched.length > 0)
    registerSandboxTrafficToken('sbx-transport-test', 'tok_test_123')
    unregisterSandboxTrafficToken('sbx-transport-test')
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('GET /ready reports reasons.cube=unauthorized and template sync sets authFailed when CubeAPI rejects E2B_API_KEY', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(
    driver,
    [
      {
        templateID: 'tpl-auth-base',
        status: 'READY',
        public: false,
        aliases: ['base'],
        imageInfo: 'ghcr.io/corevelos/base:latest',
      },
    ],
    { requiredApiKey: 'expected-runtime-secret', clientApiKey: 'wrong-runtime-key' },
  )

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'none',
    COREVELOS_AUTO_SYNC_TEMPLATES: 'true',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'wrong-runtime-key',
    E2B_DOMAIN: 'cube.app',
  }

  const badApp = await createOssApp({
    config: parseOssConfig(env),
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })
  try {
    // Startup template sync distinguishes auth failure (reachable=true, authFailed=true) from network unreachable
    assert.equal(badApp.templateSync.reachable, true)
    assert.equal(badApp.templateSync.authFailed, true)

    // /health keeps liveness semantics (200 reachable=true) while /ready surfaces 503 unauthorized reason
    const healthRes = await badApp.inject({ method: 'GET', url: '/health' })
    assert.equal(healthRes.statusCode, 200)
    assert.equal((healthRes.json() as { cube: { reachable: boolean } }).cube.reachable, true)

    const readyRes = await badApp.inject({ method: 'GET', url: '/ready' })
    assert.equal(readyRes.statusCode, 503)
    const readyBody = readyRes.json() as {
      status: string
      checks: { database: boolean; cube: boolean }
      reasons?: { cube?: string }
    }
    assert.equal(readyBody.status, 'not_ready')
    assert.equal(readyBody.checks.database, true)
    assert.equal(readyBody.checks.cube, false)
    assert.equal(readyBody.reasons?.cube, 'unauthorized')

    // Manual template sync also returns authFailed=true
    const syncRes = await badApp.inject({
      method: 'POST',
      url: '/api/v1/templates/sync',
      remoteAddress: '127.0.0.1',
    })
    assert.equal(syncRes.statusCode, 200)
    assert.equal((syncRes.json() as { reachable: boolean; authFailed: boolean }).reachable, true)
    assert.equal((syncRes.json() as { reachable: boolean; authFailed: boolean }).authFailed, true)
  } finally {
    await badApp.close()
  }

  // With the matching runtime key, /ready returns 200 with no failure reasons and template sync succeeds
  const cubeOk = await startInMemoryCubeDouble(
    driver,
    [
      {
        templateID: 'tpl-auth-base',
        status: 'READY',
        public: false,
        aliases: ['base'],
        imageInfo: 'ghcr.io/corevelos/base:latest',
      },
    ],
    { requiredApiKey: 'expected-runtime-secret', clientApiKey: 'expected-runtime-secret' },
  )
  const goodApp = await createOssApp({
    config: parseOssConfig({ ...env, E2B_API_URL: cubeOk.baseUrl, E2B_API_KEY: 'expected-runtime-secret' }),
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cubeOk.client,
    logger: false,
  })
  try {
    assert.equal(goodApp.templateSync.reachable, true)
    assert.equal(goodApp.templateSync.authFailed, false)
    assert.equal(goodApp.templateSync.totalReady, 1)

    const readyRes = await goodApp.inject({ method: 'GET', url: '/ready' })
    assert.equal(readyRes.statusCode, 200)
    const readyBody = readyRes.json() as {
      status: string
      checks: { database: boolean; cube: boolean }
      reasons?: { cube?: string }
    }
    assert.equal(readyBody.status, 'ready')
    assert.equal(readyBody.checks.cube, true)
    assert.equal(readyBody.reasons, undefined)
  } finally {
    await goodApp.close()
    await cubeOk.close()
    await cube.close()
    await schema.drop()
  }
})

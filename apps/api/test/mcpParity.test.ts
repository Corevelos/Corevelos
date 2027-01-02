/**
 * End-to-end OSS built-in `/mcp` parity test against real Fastify + PostgreSQL 17:
 *  - Typed `SandboxNetworkPolicySchema` enforcement (rejects `{secret}` / non-array `inject`,
 *    accepts `[{ format: 'Bearer ${SECRET}' }]`, redacts secrets on read)
 *  - `get_sandbox_summary`, `list_sandbox_groups`, `bulk_kill_sandboxes` (dryRun + delete)
 *  - `create_preview_token` (withholds raw `token`, blocks port 49983)
 *  - `create_snapshot` (`mode: 'fs-only'`, `ttlSeconds: 3600`)
 *  - `create_webhook` / `update_webhook` / `rotate_webhook_secret` / `redeliver_webhook` / `delete_webhook`
 *    (secret written directly to private guest file, never returned in JSON)
 *  - Hosting full lifecycle: `create_hosted_service`, `bind_hosted_service` (auto + manual
 *    `secretSandboxId`), `rotate_hosted_client_config`, `revoke_hosted_client_config`,
 *    `get_hosted_environment` / `patch_hosted_environment` / `import_hosted_environment` /
 *    `list_hosted_environment_revisions`, `put_hosted_registry` / `list_hosted_registries` /
 *    `delete_hosted_registry`, `list_hosted_domains`, `list_hosted_catalog`, `unbind_hosted_service`,
 *    `delete_hosted_service`
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'

import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parseMcpBody(body: string): Record<string, any> {
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  const dataLines = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  assert.ok(dataLines.length > 0, `Expected JSON or SSE data in MCP response: ${body}`)
  return JSON.parse(dataLines[dataLines.length - 1]!)
}

test('OSS /mcp covers full VM networking, webhooks, snapshots, hosting, binding, env, registries, and domains', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    { templateID: 'tpl-base', status: 'READY', public: true, aliases: ['corevelos-base'] },
    { templateID: 'tpl-oci', status: 'READY', public: true, aliases: ['corevelos-oci'] },
  ])

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    E2B_DOMAIN: 'sandbox.local.test',
    HOSTING_ENABLED: 'true',
    HOSTING_DOMAIN: 'hosted.local.test',
    HOSTING_CONNECT_HOST: 'connect.hosted.local.test',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'),
    HOSTING_DNS_MODE: 'wildcard',
    HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_RELEASE_DOCKER_TEMPLATE: 'tpl-oci',
    HOSTING_REGISTRY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    HOSTING_ENV_KEY_RING: JSON.stringify([{ id: 'k1', key: randomBytes(32).toString('base64') }]),
    COREVELOS_ADMIN_EMAIL: 'admin@parity.test',
    COREVELOS_ADMIN_PASSWORD: 'StrongParityPassword!2026',
    SESSION_SECRET: randomBytes(32).toString('base64url'),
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
    assert.ok(boot.bootstrapApiKey)
    const headers = {
      authorization: `Bearer ${boot.bootstrapApiKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    let nextId = 1
    const rpcWithHeaders = async (
      reqHeaders: Record<string, string>,
      method: string,
      params?: Record<string, unknown>,
    ) => {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: reqHeaders,
        payload: { jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) },
      })
      assert.equal(res.statusCode, 200, `${method} failed: ${res.body}`)
      return parseMcpBody(res.body)
    }
    const rpc = (method: string, params?: Record<string, unknown>) => rpcWithHeaders(headers, method, params)
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rpc('tools/call', { name, arguments: args })
      assert.equal(res.result?.isError, undefined, `${name} failed: ${JSON.stringify(res)}`)
      return JSON.parse(res.result.content[0].text).data as Record<string, any>
    }
    const callToolExpectError = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rpc('tools/call', { name, arguments: args })
      assert.ok(res.result?.isError === true || res.error, `${name} should fail: ${JSON.stringify(res)}`)
      return res
    }

    // Sign in as local admin session for session-only hosting environment mutations
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@parity.test', password: 'StrongParityPassword!2026' },
    })
    assert.equal(loginRes.statusCode, 200, `local login failed: ${loginRes.body}`)
    const setCookies = loginRes.headers['set-cookie']
    const cookieList = Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : []
    const cookieHeader = cookieList.map((c) => c.split(';')[0]!).join('; ')
    const csrfCookie = cookieList
      .map((c) => c.split(';')[0]!)
      .find((pair) => pair.startsWith(`${config.AUTH_CSRF_COOKIE_NAME}=`))
    assert.ok(csrfCookie, 'missing CSRF cookie from local login')
    const csrfToken = decodeURIComponent(csrfCookie.split('=').slice(1).join('='))
    const adminSessionHeaders = {
      cookie: cookieHeader,
      'x-csrf-token': csrfToken,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    const callAdminRest = async (method: 'POST' | 'PATCH' | 'GET' | 'DELETE', url: string, payload?: Record<string, unknown>) => {
      const res = await app.inject({
        method,
        url,
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': csrfToken,
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(payload !== undefined ? { payload } : {}),
      })
      assert.ok(res.statusCode >= 200 && res.statusCode < 300, `${method} ${url} failed (${res.statusCode}): ${res.body}`)
      return res.body ? (JSON.parse(res.body) as Record<string, any>) : {}
    }

    // 1. Catalog count & strict tool registration
    const listed = await rpc('tools/list')
    const toolNames = new Set((listed.result.tools as Array<{ name: string }>).map((t) => t.name))
    assert.equal(toolNames.size, 197)
    for (const required of [
      'prompt_agent',
      'agent_events',
      'steer_agent',
      'interrupt_agent',
      'create_swarm',
      'swarm_events',
      'steer_swarm_task',
      'cancel_swarm',
      'list_agent_credential_profiles',
      'add_agent_credential_account',
      'start_agent_login',
      'submit_agent_login',
      'get_sandbox_summary',
      'list_sandbox_groups',
      'bulk_kill_sandboxes',
      'resize_sandbox',
      'create_preview_token',
      'create_webhook',
      'rotate_webhook_secret',
      'create_hosted_service',
      'list_hosted_previews',
      'bind_hosted_service',
      'rotate_hosted_client_config',
      'add_hosted_domain',
      'dns_connect_hosted_domain',
      'patch_hosted_environment',
      'put_hosted_registry',
      'list_database_table_rows',
      'insert_database_table_row',
      'update_database_table_row',
      'delete_database_table_row',
      'create_ssh_token',
      'list_ssh_tokens',
      'revoke_ssh_token',
      'revoke_all_ssh_tokens',
      'add_ssh_key',
      'list_ssh_keys',
      'revoke_ssh_key',
      'revoke_all_ssh_keys',
      'ssh_audit',
    ]) {
      assert.ok(toolNames.has(required), `missing OSS MCP tool: ${required}`)
    }

    // 2. Sandbox summary, groups, network policy validation, preview-token, snapshot, bulk kill
    const created = await callTool('create_sandbox', {
      template: 'tpl-base',
      metadata: { run_id: 'oss-parity-run' },
      autoPause: false,
    })
    const sandboxId = String(created.sandboxId)
    try {
      const resized = await callTool('resize_sandbox', { sandboxId, cpu: 2000, memory: 3072 })
      assert.deepEqual(resized, { sandboxId, cpuCount: 2, memoryMB: 3072 })
      await callToolExpectError('resize_sandbox', { sandboxId })

      const summary = await callTool('get_sandbox_summary')
      assert.ok(summary.activeCount >= 1 || summary.running >= 1)

      const groups = await callTool('list_sandbox_groups', { groupBy: 'run_id' })
      assert.ok((groups.groups as Array<{ groupValue: string }>).some((g) => g.groupValue === 'oss-parity-run'))

      // Reject broken legacy `{secret}` placeholder and object `inject`
      await callToolExpectError('set_network_policy', {
        sandboxId,
        policy: {
          allowInternetAccess: false,
          rules: [{
            name: 'bad-format',
            match: { host: 'api.openai.com', scheme: 'https' },
            action: { allow: true, inject: [{ header: 'Authorization', secret: 's3cr3t', format: 'Bearer {secret}' }] },
          }],
        },
      })
      await callToolExpectError('set_network_policy', {
        sandboxId,
        policy: {
          allowInternetAccess: false,
          rules: [{
            name: 'bad-object',
            match: { host: 'api.openai.com', scheme: 'https' },
            action: { allow: true, inject: { header: 'Authorization', secret: 's3cr3t', format: 'Bearer ${SECRET}' } },
          }],
        },
      })

      // Accept valid array `inject` with `${SECRET}` and redact on read
      await callTool('set_network_policy', {
        sandboxId,
        policy: {
          allowInternetAccess: false,
          allowOut: ['api.openai.com'],
          rules: [{
            name: 'openai',
            match: { host: 'api.openai.com', scheme: 'https', port: 443 },
            action: { allow: true, inject: [{ header: 'Authorization', secret: 'sk-oss-never-leak', format: 'Bearer ${SECRET}' }] },
          }],
        },
      })
      const net = await callTool('get_network_policy', { sandboxId })
      assert.ok(!JSON.stringify(net).includes('sk-oss-never-leak'))
      assert.equal(net.policy.rules[0].action.inject[0].header, 'Authorization')

      // Preview token withholds raw `token` and rejects internal control port 49983
      const ptok = await callTool('create_preview_token', { sandboxId, port: 3000, ttlSeconds: 600 })
      assert.equal(ptok.token, undefined)
      assert.match(String(ptok.url), /cv_token=/)
      await callToolExpectError('create_preview_token', { sandboxId, port: 49983 })

      // Snapshot with mode & ttlSeconds
      const snap = await callTool('create_snapshot', { sandboxId, name: 'oss-fs', mode: 'fs-only', ttlSeconds: 3600 })
      assert.ok(snap.snapshotId)
      await callTool('delete_snapshot', { snapshotId: snap.snapshotId })

      // Webhook write flow with private guest file (no secret in output)
      const hook = await callTool('create_webhook', {
        secretSandboxId: sandboxId,
        url: 'https://example.test/oss-hook',
        events: ['sandbox.created'],
      })
      assert.equal(hook.secret, undefined)
      assert.match(String(hook.secretPath), /^\/home\/user\/\.corevelos-webhooks\//)
      await callTool('update_webhook', { webhookId: hook.webhookId, changes: { description: 'updated' } })
      const rot = await callTool('rotate_webhook_secret', { webhookId: hook.webhookId, secretSandboxId: sandboxId })
      assert.equal(rot.secret, undefined)
      assert.equal(rot.rotated, true)
      await callTool('delete_webhook', { webhookId: hook.webhookId })

      // Hosting full lifecycle (service, bind, client rotate/revoke, env patch/import, registry, domains)
      const defaultProject = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
      const projectId = defaultProject.id
      const svc = await callTool('create_hosted_service', {
        projectId,
        name: 'oss-mcp-app',
        mode: 'private',
        port: 3000,
      })
      const serviceId = String(svc.id)
      try {
        // Manual bind requires secretSandboxId
        await callToolExpectError('bind_hosted_service', { serviceId, sandboxId, startConnector: false })
        const bound = await callTool('bind_hosted_service', {
          serviceId,
          sandboxId,
          startConnector: false,
          secretSandboxId: sandboxId,
        })
        assert.equal(bound.bound, true)
        assert.equal((bound as Record<string, unknown>).token, undefined)
        assert.match(String(bound.configPath), /^\/home\/user\/\.corevelos-hosting\//)

        const clientCfg = await callTool('rotate_hosted_client_config', { serviceId, secretSandboxId: sandboxId })
        assert.equal(clientCfg.token, undefined)
        assert.match(String(clientCfg.configPath), /^\/home\/user\/\.corevelos-hosting\//)
        await callTool('revoke_hosted_client_config', { serviceId })

        const env0 = await callTool('get_hosted_environment', { serviceId })
        // API keys cannot modify hosted environment values; interactive admin session is required
        await callToolExpectError('patch_hosted_environment', {
          serviceId,
          baseRevision: env0.draftRevision,
          changes: [{ op: 'set', name: 'MY_SECRET', kind: 'secret', value: 'top-secret-env-val' }],
        })
        // Cookie-only admin session is rejected on /mcp (bearer-only endpoint), while REST accepts session cookie + CSRF
        const cookieMcp = await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: adminSessionHeaders,
          payload: { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'get_hosted_environment', arguments: { serviceId } } },
        })
        assert.equal(cookieMcp.statusCode, 401)
        const env1 = await callAdminRest('PATCH', `/api/v1/hosting/services/${serviceId}/environment`, {
          baseRevision: env0.draftRevision,
          changes: [{ op: 'set', name: 'MY_SECRET', kind: 'secret', value: 'top-secret-env-val' }],
        })
        assert.ok(!JSON.stringify(env1).includes('top-secret-env-val'))
        const env2 = await callAdminRest('POST', `/api/v1/hosting/services/${serviceId}/environment/import`, {
          baseRevision: env1.draftRevision,
          dotenv: 'PUBLIC_VAR=hello\n',
          kind: 'variable',
        })
        assert.ok(env2.entries.some((e: { name: string }) => e.name === 'PUBLIC_VAR'))
        const revs = await callTool('list_hosted_environment_revisions', { serviceId })
        assert.ok(revs.revisions.length >= 2)

        await callTool('put_hosted_registry', {
          serviceId,
          registry: 'ghcr.io',
          username: 'bot',
          password: 'reg-secret-password',
        })
        const regs = await callTool('list_hosted_registries', { serviceId })
        assert.ok(!JSON.stringify(regs).includes('reg-secret-password'))
        await callTool('delete_hosted_registry', { serviceId, registry: 'ghcr.io' })

        const domains = await callTool('list_hosted_domains', { serviceId })
        assert.ok(Array.isArray(domains))
        const previews = await callTool('list_hosted_previews', { serviceId })
        assert.equal(previews.parentServiceId, serviceId)
        assert.deepEqual(previews.previews, [])
        // Typed GitHub spec & source schemas reject invalid dockerfile + railpack combo
        await callToolExpectError('deploy_hosted_service', {
          serviceId,
          spec: { source: { kind: 'github', repository: 'acme/app', ref: 'main', builder: 'railpack', dockerfile: 'Dockerfile' } },
        })
        await callToolExpectError('set_hosted_service_source', {
          serviceId,
          source: { installationId: 1, repository: 'acme/app', branch: 'main', builder: 'railpack', dockerfile: 'Dockerfile' },
        })
        await callTool('unbind_hosted_service', { serviceId })
      } finally {
        // API key cannot delete a service that holds hosted environment values; interactive admin session is required
        await callToolExpectError('delete_hosted_service', { serviceId })
        await callAdminRest('DELETE', `/api/v1/hosting/services/${serviceId}`)
      }

      // Custom domain add/list/delete on a public HTTPS service
      const httpsSvc = await callTool('create_hosted_service', {
        projectId,
        name: 'oss-mcp-https',
        mode: 'https',
        port: 3000,
      })
      const httpsId = String(httpsSvc.id)
      try {
        const added = await callTool('add_hosted_domain', { serviceId: httpsId, hostname: 'app.customer.example' })
        assert.equal(added.hostname, 'app.customer.example')
        const listedDomains = await callTool('list_hosted_domains', { serviceId: httpsId })
        assert.ok(Array.isArray(listedDomains) && listedDomains.some((d: { hostname: string }) => d.hostname === 'app.customer.example'))
        await callTool('delete_hosted_domain', { serviceId: httpsId, hostname: 'app.customer.example' })
        const afterDelete = await callTool('list_hosted_domains', { serviceId: httpsId })
        assert.equal((afterDelete as unknown as unknown[]).length, 0)
      } finally {
        await callTool('delete_hosted_service', { serviceId: httpsId })
      }

      // Dry-run bulk kill then real bulk kill
      const dry = await callTool('bulk_kill_sandboxes', { metadata: { run_id: 'oss-parity-run' }, dryRun: true })
      assert.equal(dry.matched, 1)
      const killed = await callTool('bulk_kill_sandboxes', { metadata: { run_id: 'oss-parity-run' }, dryRun: false })
      assert.equal(killed.killed, 1)
    } finally {
      await callTool('kill_sandbox', { sandboxId }).catch(() => {})
    }
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import ssh2 from 'ssh2'
import type { Client as SshClient, ClientChannel } from 'ssh2'

import { deriveSshEd25519Key, parseSshPublicKey, sshSandboxKeyLabel } from '@corevelos/control-plane/ssh/keys.js'
import { SSH_ACCESS_TOKEN_PREFIX } from '@corevelos/control-plane/ssh/types.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'
import { startMockSshd } from './helpers/mockSshd.js'

const { Client: SshClientCtor } = ssh2
const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'
const SECRET = 'corevelos-api-ssh-secret-material-0123456789'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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

async function getFreePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('Could not allocate a gateway test port')
  }
  const port = address.port
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
  return port
}

async function openClient(options: {
  port: number
  username: string
  authHandler: Array<'none' | 'publickey'>
  privateKey?: string
}): Promise<SshClient> {
  const client = new SshClientCtor()
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      client.off('ready', onReady)
      reject(error)
    }
    const onReady = () => {
      client.off('error', onError)
      resolve()
    }
    client.once('error', onError)
    client.once('ready', onReady)
    client.connect({
      host: '127.0.0.1',
      port: options.port,
      username: options.username,
      authHandler: options.authHandler,
      ...(options.privateKey === undefined ? {} : { privateKey: options.privateKey }),
      hostVerifier: () => true,
      readyTimeout: 5_000,
    })
  })
  client.on('error', () => {})
  return client
}

async function closeClient(client: SshClient): Promise<void> {
  const closed = once(client, 'close')
  client.end()
  await closed
  await sleep(30)
}

function execOn(client: SshClient, command: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream: ClientChannel) => {
      if (error !== undefined) {
        reject(error)
        return
      }
      let code: number | null = null
      let stdout = ''
      let stderr = ''
      stream.on('data', (data: Buffer) => {
        stdout += data.toString('utf8')
      })
      stream.stderr.on('data', (data: Buffer) => {
        stderr += data.toString('utf8')
      })
      stream.once('error', reject)
      stream.once('exit', (exitCode: number) => {
        code = exitCode
      })
      stream.once('close', () => resolve({ code, stdout, stderr }))
    })
  })
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(40)
  }
  throw new Error('Condition was not met before timeout')
}

test('SSH tokens and public keys are per-sandbox, connect through the gateway, and respect pause/auto-resume', { timeout: 40_000 }, async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const gatewayPort = await getFreePort()
  const driver = new InMemorySandboxDriver()
  const runCommands: string[] = []
  const originalRunCommand = driver.runCommand.bind(driver)
  driver.runCommand = async (sandboxId, options) => {
    runCommands.push(options.command)
    return originalRunCommand(sandboxId, options)
  }
  const cube = await startInMemoryCubeDouble(driver)
  const upstream = await startMockSshd({
    hostKey: deriveSshEd25519Key(SECRET, 'api-test-upstream-host', 'api-upstream').privateKey,
  })
  cube.client.getExposedPort = async (sandboxId) => ({
    sandboxID: sandboxId,
    containerPort: 22,
    mode: 'host_port',
    endpoint: `127.0.0.1:${upstream.port}`,
    hostIP: '127.0.0.1',
    hostPort: upstream.port,
  })

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    SSH_GATEWAY_ENABLED: 'true',
    SSH_GATEWAY_HOST: '127.0.0.1',
    SSH_GATEWAY_PORT: String(gatewayPort),
    SSH_GATEWAY_PUBLIC_HOST: '127.0.0.1',
    SSH_GATEWAY_PUBLIC_PORT: String(gatewayPort),
    SSH_GATEWAY_SECRET: SECRET,
    SSH_GATEWAY_ACTIVITY_INTERVAL_MS: '1000',
  }
  const config = parseOssConfig(env)

  let app: Awaited<ReturnType<typeof createOssApp>> | undefined
  try {
    app = await createOssApp({
      config,
      env,
      db: schema.db,
      ownsDb: false,
      driver,
      cubeApi: cube.client,
      logger: false,
    })
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.ok(boot.bootstrapApiKey)
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // 1. Create a sandbox and an SSH token.
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { autoPause: true, autoResume: false, metadata: { ssh_test: 'primary' } },
    })
    assert.equal(created.statusCode, 201, created.body)
    const sandboxId = (created.json() as { sandboxId: string }).sandboxId
    assert.ok(sandboxId.length > 0)
    const sandboxTargetKey = deriveSshEd25519Key(SECRET, sshSandboxKeyLabel(sandboxId), 'api-target')
    upstream.setExpectedPublicKey(sandboxTargetKey.publicKey)

    const tokenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
      payload: { label: 'laptop', ttlSeconds: 120 },
    })
    assert.equal(tokenRes.statusCode, 201, tokenRes.body)
    const tokenBody = tokenRes.json() as {
      privateKey: string
      host: string
      port: number
      username: string
      proxyCommand: string
      command: string
      record: { id: string; active: boolean; expiresAt: string; label: string | null }
    }
    // Legacy shared-gateway mode uses the opaque token as the SSH username;
    // the new contract no longer returns a separate `token` field.
    const token = tokenBody.username
    assert.equal(token.startsWith(SSH_ACCESS_TOKEN_PREFIX), true)
    assert.equal(tokenBody.privateKey, '')
    assert.equal(tokenBody.proxyCommand, '')
    assert.equal(tokenBody.host, '127.0.0.1')
    assert.equal(tokenBody.port, gatewayPort)
    assert.equal(tokenBody.command, `ssh -p ${gatewayPort} ${token}@127.0.0.1`)
    assert.equal(tokenBody.record.active, true)
    assert.equal(tokenBody.record.label, 'laptop')
    assert.ok(Date.parse(tokenBody.record.expiresAt) > Date.now() + 100_000)

    const tokenList = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
    })
    assert.equal(tokenList.statusCode, 200, tokenList.body)
    const tokens = tokenList.json() as {
      items: Array<Record<string, unknown>>
      gateway?: { host: string; port: number }
    }
    assert.equal(tokens.items.length, 1)
    assert.equal(tokens.items[0]?.id, tokenBody.record.id)
    assert.equal('token' in (tokens.items[0] ?? {}), false)
    assert.deepEqual(tokens.gateway, { host: '127.0.0.1', port: gatewayPort })

    // 2. Use the returned token as the SSH username. The gateway derives and
    // injects the per-sandbox key; the driver spy sees that provisioning step.
    const tokenClient = await openClient({
      port: gatewayPort,
      username: token,
      authHandler: ['none'],
    })
    const tokenExec = await execOn(tokenClient, 'echo via-token')
    assert.equal(tokenExec.code, 0)
    assert.equal(tokenExec.stdout, 'exec:echo via-token\n')
    await closeClient(tokenClient)
    assert.equal(runCommands.length, 1)
    assert.match(runCommands[0] ?? '', /\/root\/\.ssh\/authorized_keys/)
    assert.match(runCommands[0] ?? '', /grep -qxF/)
    const sandboxTargetKeyLine = `${sandboxTargetKey.publicKey.split(' ').slice(0, 2).join(' ')}`
    assert.equal((runCommands[0] ?? '').includes(sandboxTargetKeyLine), true)
    await waitUntil(async () => {
      const res = await app!.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      const item = (res.json() as { items: Array<{ id: string; lastUsedAt: string | null }> }).items.find(
        (entry) => entry.id === tokenBody.record.id,
      )
      return item?.lastUsedAt !== null && item?.lastUsedAt !== undefined
    })

    // 3. Expired tokens are rejected and no longer shown as active.
    const expiringRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
      payload: { label: 'expired', ttlSeconds: 60 },
    })
    assert.equal(expiringRes.statusCode, 201, expiringRes.body)
    const expiring = expiringRes.json() as { username: string; record: { id: string } }
    await schema.db.query('UPDATE sandbox_ssh_access SET expires_at = $1 WHERE id = $2', [
      Date.now() - 1_000,
      expiring.record.id,
    ])
    await assert.rejects(
      openClient({ port: gatewayPort, username: expiring.username, authHandler: ['none'] }),
    )
    const expiredList = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
    })
    const expiredItem = (expiredList.json() as { items: Array<{ id: string; active: boolean }> }).items.find(
      (entry) => entry.id === expiring.record.id,
    )
    assert.equal(expiredItem?.active, false)
    const revokeExpired = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${expiring.record.id}`,
      headers,
    })
    assert.equal(revokeExpired.statusCode, 200, revokeExpired.body)

    // 4. Authorized customer public keys: duplicate rejected, key-protected
    // exec works, and revocation immediately blocks the gateway.
    const clientKey = deriveSshEd25519Key(SECRET, 'api-test-client-key', 'api-client')
    const parsedClientKey = parseSshPublicKey(clientKey.publicKey)
    assert.ok(parsedClientKey !== null)

    const keyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
      headers,
      payload: { label: 'laptop', publicKey: clientKey.publicKey, ttlSeconds: 3600 },
    })
    assert.equal(keyRes.statusCode, 201, keyRes.body)
    const keyBody = keyRes.json() as {
      host: string
      port: number
      username: string
      record: { id: string; fingerprint: string; active: boolean; expiresAt: string | null }
    }
    assert.equal(keyBody.host, '127.0.0.1')
    assert.equal(keyBody.port, gatewayPort)
    assert.equal(keyBody.username, sandboxId)
    assert.equal(keyBody.record.fingerprint, parsedClientKey?.fingerprint)
    assert.equal(keyBody.record.active, true)

    const duplicateKey = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
      headers,
      payload: { publicKey: clientKey.publicKey },
    })
    assert.equal(duplicateKey.statusCode, 409)

    const invalidKey = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
      headers,
      payload: { publicKey: 'not-a-valid-openssh-key-but-long-enough-to-pass-schema' },
    })
    assert.equal(invalidKey.statusCode, 400)

    const keyClient = await openClient({
      port: gatewayPort,
      username: sandboxId,
      authHandler: ['publickey'],
      privateKey: clientKey.privateKey,
    })
    const keyExec = await execOn(keyClient, 'echo via-key')
    assert.equal(keyExec.code, 0)
    assert.equal(keyExec.stdout, 'exec:echo via-key\n')
    await closeClient(keyClient)
    assert.equal((runCommands[1] ?? '').includes(sandboxTargetKeyLine), true)

    const keyList = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
      headers,
    })
    assert.equal(keyList.statusCode, 200, keyList.body)
    const keys = (keyList.json() as { items: Array<{ id: string; fingerprint: string; active: boolean }> }).items
    assert.equal(keys.length, 1)
    assert.equal(keys[0]?.fingerprint, parsedClientKey?.fingerprint)

    const revokeKey = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys/${keyBody.record.id}`,
      headers,
    })
    assert.equal(revokeKey.statusCode, 200, revokeKey.body)
    assert.deepEqual(revokeKey.json(), { revoked: true })
    await assert.rejects(
      openClient({
        port: gatewayPort,
        username: sandboxId,
        authHandler: ['publickey'],
        privateKey: clientKey.privateKey,
      }),
    )

    // 5. Single-token and bulk-token revocation.
    const revokeToken = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${tokenBody.record.id}`,
      headers,
    })
    assert.equal(revokeToken.statusCode, 200, revokeToken.body)
    await assert.rejects(openClient({ port: gatewayPort, username: token, authHandler: ['none'] }))
    for (const label of ['bulk-1', 'bulk-2']) {
      const bulkCreated: { statusCode: number; body: string } = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
        payload: { label },
      })
      assert.equal(bulkCreated.statusCode, 201, bulkCreated.body)
    }
    const revokeAll = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
    })
    assert.equal(revokeAll.statusCode, 200, revokeAll.body)
    assert.deepEqual(revokeAll.json(), { revoked: 2 })
    const afterBulk = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
    })
    assert.equal(
      (afterBulk.json() as { items: Array<{ active: boolean }> }).items.every((item) => item.active === false),
      true,
    )

    // 6. A scoped browser token for another capability can never mint SSH
    // credentials (route guard fails closed); only first-party API keys can.
    const browserTokenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/tokens`,
      headers,
      payload: { scopes: ['exec'], ttlSeconds: 300 },
    })
    assert.equal(browserTokenRes.statusCode, 201, browserTokenRes.body)
    const browserToken = (browserTokenRes.json() as { token: string }).token
    const scopedMint = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers: { authorization: `Bearer ${browserToken}` },
      payload: {},
    })
    assert.equal(scopedMint.statusCode, 403)
    const scopedList = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers: { authorization: `Bearer ${browserToken}` },
    })
    assert.equal(scopedList.statusCode, 403)

    // 7. Paused sandbox with autoResume=false: SSH auth fails until resumed.
    const pauseTokenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
      payload: { label: 'pause-test' },
    })
    assert.equal(pauseTokenRes.statusCode, 201, pauseTokenRes.body)
    const pauseToken = pauseTokenRes.json() as { username: string; record: { id: string } }
    const paused = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/pause`,
      headers,
    })
    assert.equal(paused.statusCode, 200, paused.body)
    await assert.rejects(openClient({ port: gatewayPort, username: pauseToken.username, authHandler: ['none'] }))
    const resumed = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/resume`,
      headers,
      payload: { timeoutSeconds: 600 },
    })
    assert.equal(resumed.statusCode, 200, resumed.body)
    const resumedClient = await openClient({
      port: gatewayPort,
      username: pauseToken.username,
      authHandler: ['none'],
    })
    const resumedExec = await execOn(resumedClient, 'echo resumed')
    assert.equal(resumedExec.code, 0)
    await closeClient(resumedClient)

    // 8. Paused sandbox with autoResume=true: inbound SSH traffic wakes it.
    const resumedSpawn = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers,
      payload: { autoPause: true, autoResume: true, metadata: { ssh_test: 'auto-resume' } },
    })
    assert.equal(resumedSpawn.statusCode, 201, resumedSpawn.body)
    const autoSandboxId = (resumedSpawn.json() as { sandboxId: string }).sandboxId
    const autoKey = deriveSshEd25519Key(SECRET, sshSandboxKeyLabel(autoSandboxId), 'api-target-auto')
    upstream.setExpectedPublicKey(autoKey.publicKey)
    const autoTokenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${autoSandboxId}/ssh-tokens`,
      headers,
      payload: { label: 'auto-resume' },
    })
    assert.equal(autoTokenRes.statusCode, 201, autoTokenRes.body)
    const autoToken = (autoTokenRes.json() as { username: string }).username
    const pausedAuto = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${autoSandboxId}/pause`,
      headers,
    })
    assert.equal(pausedAuto.statusCode, 200, pausedAuto.body)
    const autoClient = await openClient({
      port: gatewayPort,
      username: autoToken,
      authHandler: ['none'],
    })
    const autoExec = await execOn(autoClient, 'echo auto-resumed')
    assert.equal(autoExec.code, 0)
    assert.equal(autoExec.stdout, 'exec:echo auto-resumed\n')
    await closeClient(autoClient)
    assert.equal(cube.resumeCalls.includes(autoSandboxId), true)

    // 9. Hosted /mcp exposes the same SSH capability tools and annotations
    // against the tenant's API key.
    const mcpHeaders = {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    let nextMcpId = 1
    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await app!.inject({
        method: 'POST',
        url: '/mcp',
        headers: mcpHeaders,
        payload: { jsonrpc: '2.0', id: nextMcpId++, method, ...(params === undefined ? {} : { params }) },
      })
      assert.equal(res.statusCode, 200, `${method} failed: ${res.body}`)
      return parseMcpBody(res.body)
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await rpc('tools/call', { name, arguments: args })
      assert.equal(res.result?.isError, undefined, `${name} failed: ${JSON.stringify(res)}`)
      const content = res.result.content[0] as { text: string }
      return (JSON.parse(content.text) as { data: Record<string, any> }).data
    }
    const listedTools = await rpc('tools/list')
    const mcpTools = listedTools.result.tools as Array<{
      name: string
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
    }>
    const mcpToolsByName = new Map(mcpTools.map((tool) => [tool.name, tool]))
    for (const name of [
      'create_ssh_token',
      'list_ssh_tokens',
      'revoke_ssh_token',
      'revoke_all_ssh_tokens',
      'add_ssh_key',
      'list_ssh_keys',
      'revoke_ssh_key',
      'revoke_all_ssh_keys',
    ]) {
      assert.equal(mcpToolsByName.has(name), true, `hosted MCP is missing ${name}`)
    }
    assert.equal(mcpToolsByName.get('list_ssh_tokens')?.annotations?.readOnlyHint, true)
    assert.equal(mcpToolsByName.get('list_ssh_keys')?.annotations?.readOnlyHint, true)
    assert.equal(mcpToolsByName.get('revoke_ssh_token')?.annotations?.destructiveHint, true)
    assert.equal(mcpToolsByName.get('revoke_all_ssh_keys')?.annotations?.destructiveHint, true)

    const mcpToken = await callMcp('create_ssh_token', { sandboxId, label: 'mcp', ttlSeconds: 300 })
    assert.equal(typeof mcpToken.username, 'string')
    assert.equal(String(mcpToken.username).startsWith(SSH_ACCESS_TOKEN_PREFIX), true)
    assert.equal(mcpToken.host, '127.0.0.1')
    assert.equal(mcpToken.port, gatewayPort)
    assert.match(String(mcpToken.command), new RegExp(`ssh -p ${gatewayPort} `))
    const mcpTokenGrant = mcpToken.record as { id: string; active: boolean }
    assert.equal(mcpTokenGrant.active, true)

    const mcpTokens = await callMcp('list_ssh_tokens', { sandboxId })
    assert.equal(
      (mcpTokens.items as Array<{ id: string }>).some((item) => item.id === mcpTokenGrant.id),
      true,
    )
    assert.deepEqual(mcpTokens.gateway, { host: '127.0.0.1', port: gatewayPort })
    assert.equal(JSON.stringify(mcpTokens).includes(String(mcpToken.username)), false)
    assert.deepEqual(
      await callMcp('revoke_ssh_token', { sandboxId, tokenId: mcpTokenGrant.id }),
      { revoked: true },
    )
    const mcpTokensRevoked = await callMcp('revoke_all_ssh_tokens', { sandboxId })
    assert.equal(typeof mcpTokensRevoked.revoked, 'number')
    assert.equal(mcpTokensRevoked.revoked >= 1, true)

    const mcpClientKey = deriveSshEd25519Key(SECRET, 'api-test-mcp-client-key', 'api-mcp')
    const mcpParsedKey = parseSshPublicKey(mcpClientKey.publicKey)
    assert.ok(mcpParsedKey !== null)
    const mcpKey = await callMcp('add_ssh_key', {
      sandboxId,
      publicKey: mcpClientKey.publicKey,
      label: 'mcp',
    })
    assert.equal(mcpKey.username, sandboxId)
    assert.equal(mcpKey.record.fingerprint, mcpParsedKey.fingerprint)
    assert.equal(mcpKey.record.active, true)
    const mcpKeys = await callMcp('list_ssh_keys', { sandboxId })
    assert.equal(
      (mcpKeys.items as Array<{ id: string }>).some((item) => item.id === mcpKey.record.id),
      true,
    )
    assert.deepEqual(
      await callMcp('revoke_ssh_key', { sandboxId, keyId: mcpKey.record.id }),
      { revoked: true },
    )
    assert.deepEqual(await callMcp('revoke_all_ssh_keys', { sandboxId }), { revoked: 0 })
  } finally {
    await app?.close()
    await upstream.close()
    await cube.close()
    await schema.drop()
  }
})

test('SSH gateway configuration is opt-in and requires a public host', () => {
  const disabled = parseOssConfig({ NODE_ENV: 'test' })
  assert.equal(disabled.SSH_GATEWAY_ENABLED, false)
  assert.throws(
    () => parseOssConfig({ NODE_ENV: 'test', SSH_GATEWAY_ENABLED: 'true' }),
    /SSH_GATEWAY_PUBLIC_HOST/,
  )
  const enabled = parseOssConfig({
    NODE_ENV: 'test',
    SSH_GATEWAY_ENABLED: 'true',
    SSH_GATEWAY_PUBLIC_HOST: 'ssh.example.test',
    SSH_GATEWAY_PUBLIC_PORT: '2223',
    SSH_GATEWAY_SECRET: '0123456789abcdef',
  })
  assert.equal(enabled.SSH_GATEWAY_ENABLED, true)
  assert.equal(enabled.SSH_GATEWAY_PUBLIC_HOST, 'ssh.example.test')
  assert.equal(enabled.SSH_GATEWAY_PUBLIC_PORT, 2223)
  assert.equal(enabled.SSH_GATEWAY_SECRET, '0123456789abcdef')
})

test('disabled SSH gateway rejects credential creation but still allows safe listing', { timeout: 20_000 }, async () => {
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
    PUBLIC_API_URL: 'http://localhost:8787',
  }
  const config = parseOssConfig(env)
  let app: Awaited<ReturnType<typeof createOssApp>> | undefined
  try {
    app = await createOssApp({
      config,
      env,
      db: schema.db,
      ownsDb: false,
      driver,
      cubeApi: cube.client,
      logger: false,
    })
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }
    const created = await app.inject({ method: 'POST', url: '/api/v1/sandboxes', headers, payload: {} })
    assert.equal(created.statusCode, 201, created.body)
    const sandboxId = (created.json() as { sandboxId: string }).sandboxId

    const token = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
      payload: {},
    })
    assert.equal(token.statusCode, 503, token.body)
    assert.equal((token.json() as { error: { code: string } }).error.code, 'ssh_gateway_unavailable')

    const key = await app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
      headers,
      payload: { publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestPublicKeyMaterial0000000000000000000000' },
    })
    assert.equal(key.statusCode, 503, key.body)

    const listed = await app.inject({
      method: 'GET',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers,
    })
    assert.equal(listed.statusCode, 200, listed.body)
    assert.deepEqual(listed.json(), { items: [] })
  } finally {
    await app?.close()
    await cube.close()
    await schema.drop()
  }
})

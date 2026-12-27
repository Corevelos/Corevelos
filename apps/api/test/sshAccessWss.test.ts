import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import ssh2 from 'ssh2'

import {
  generateSshEd25519KeyPair,
  parseSshPublicKey,
  sshFingerprint,
} from '@corevelos/control-plane/ssh/keys.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const { utils: sshUtils } = ssh2
const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'
const DOMAIN = 'corevelos.test'
const WS_PORT = 8081
const PUBLIC_PORT = 443

type OssApp = Awaited<ReturnType<typeof createOssApp>>
type OssSchema = Awaited<ReturnType<typeof createOssSchemaDb>>
type OssCube = Awaited<ReturnType<typeof startInMemoryCubeDouble>>
type Headers = Record<string, string>

interface SshRow {
  id: string
  sandbox_id: string
  owner_sub: string
  organization_id: string | null
  project_id: string | null
  kind: string
  token_hash: string | null
  public_key: string | null
  fingerprint: string | null
  label: string | null
  username: string | null
  created_at: string
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
}

interface CommandFailure {
  match: RegExp
  exitCode?: number
  error?: Error
}

interface WssContext {
  app: OssApp
  schema: OssSchema
  cube: OssCube
  driver: InMemorySandboxDriver
  headers: Headers
  sshCommands: string[]
  sshOtherCommands: string[]
  setCommandFailure: (failure: CommandFailure | null) => void
}

function utcExpiry(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
}

function derivePublicKeyInfo(privateKey: string): { canonical: string; fingerprint: string } {
  const parsed = sshUtils.parseKey(privateKey)
  assert.equal(parsed instanceof Error, false)
  assert.equal(Array.isArray(parsed), false)
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('Generated private key did not parse')
  const blob = parsed.getPublicSSH()
  return { canonical: `ssh-ed25519 ${blob.toString('base64')}`, fingerprint: sshFingerprint(blob) }
}

function errorOf(res: { body: string; json(): unknown }): { code: string; message: string } {
  const body = res.json() as { error?: { code?: string; message?: string } }
  assert.ok(body.error, `Expected an error envelope: ${res.body}`)
  return { code: body.error.code ?? '', message: body.error.message ?? '' }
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

async function loadSshRow(schema: OssSchema, id: string): Promise<SshRow | undefined> {
  const result = await schema.db.query<SshRow>('SELECT * FROM sandbox_ssh_access WHERE id = $1', [id])
  return result.rows[0]
}

async function countSshRows(schema: OssSchema, sandboxId: string): Promise<number> {
  const result = await schema.db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM sandbox_ssh_access WHERE sandbox_id = $1',
    [sandboxId],
  )
  return Number(result.rows[0]?.count ?? 0)
}

async function withWssApp(
  run: (ctx: WssContext) => Promise<void>,
  envOverrides: Record<string, string> = {},
): Promise<void> {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const sshCommands: string[] = []
  const sshOtherCommands: string[] = []
  const controller: { failure: CommandFailure | null } = { failure: null }
  const originalRunCommand = driver.runCommand.bind(driver)
  driver.runCommand = async (sandboxId, options) => {
    if (
      options.command.includes('.ssh/authorized_keys') &&
      !options.command.includes('corevelos-ssh-user-ensure')
    ) {
      sshCommands.push(options.command)
    }
    if (options.command.includes('.corevelos-hostkey-v1')) {
      sshOtherCommands.push(options.command)
      return {
        exitCode: 0,
        stdout:
          'COREVELOS_SSH_HOSTKEY_ROTATED=1\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKeyMaterial00000000000000000000 host\n',
        stderr: '',
      }
    }
    const failure = controller.failure
    if (failure !== null && failure.match.test(options.command)) {
      if (failure.error !== undefined) throw failure.error
      return { exitCode: failure.exitCode ?? 1, stdout: '', stderr: 'simulated guest failure' }
    }
    if (options.command.includes('corevelos-ssh-user-ensure')) {
      sshOtherCommands.push(options.command)
      return { exitCode: 0, stdout: 'COREVELOS_SSH_USER=1\n', stderr: '' }
    }
    if (options.command.includes('corevelos-ssh-audit')) {
      sshOtherCommands.push(options.command)
      const auditNonce = /COREVELOS_SSH_LOG_BEGIN=([a-f0-9]+)/.exec(options.command)?.[1]
      return {
        exitCode: 0,
        stdout: [
          'COREVELOS_SSH_ACTIVE=2',
          'COREVELOS_SSH_LOG=1',
          ...(auditNonce === undefined ? [] : [`COREVELOS_SSH_LOG_BEGIN=${auditNonce}`]),
          'Accepted publickey for corevelos from 127.0.0.1 port 40000 ssh2: ED25519 SHA256:AAAA',
          'Failed publickey for invalid user bob from 127.0.0.1 port 40001 ssh2: ED25519 SHA256:BBBB',
          'Failed password for corevelos from 127.0.0.1 port 40002',
          'Invalid user mallory from 127.0.0.1 port 40003',
          'Connection closed by invalid user mallory 127.0.0.1 port 40003',
          auditNonce === undefined ? 'COREVELOS_SSH_LOG_END' : `COREVELOS_SSH_LOG_END=${auditNonce}`,
        ].join('\n'),
        stderr: '',
      }
    }
    if (options.command.includes('corevelos-ssh-terminate')) {
      sshOtherCommands.push(options.command)
      return { exitCode: 0, stdout: 'COREVELOS_SSH_TERMINATED=2\n', stderr: '' }
    }
    return originalRunCommand(sandboxId, options)
  }
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    E2B_DOMAIN: DOMAIN,
    SSH_ACCESS_ENABLED: 'true',
    SSH_ACCESS_WS_PORT: String(WS_PORT),
    SSH_ACCESS_PUBLIC_PORT: String(PUBLIC_PORT),
    SSH_ACCESS_USERNAME: 'root',
    ...envOverrides,
  }
  const config = parseOssConfig(env)
  let app: OssApp | undefined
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
    await run({
      app,
      schema,
      cube,
      driver,
      headers: { authorization: `Bearer ${boot.bootstrapApiKey}` },
      sshCommands,
      sshOtherCommands,
      setCommandFailure: (failure) => {
        controller.failure = failure
      },
    })
  } finally {
    await app?.close()
    await cube.close()
    await schema.drop()
  }
}

async function createSandbox(
  app: OssApp,
  headers: Headers,
  payload: Record<string, unknown> = {},
): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/sandboxes', headers, payload })
  assert.equal(res.statusCode, 201, res.body)
  return (res.json() as { sandboxId: string }).sandboxId
}

async function pauseSandbox(app: OssApp, headers: Headers, sandboxId: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: `/api/v1/sandboxes/${sandboxId}/pause`, headers })
  assert.equal(res.statusCode, 200, res.body)
}

async function resumeSandbox(app: OssApp, headers: Headers, sandboxId: string): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/sandboxes/${sandboxId}/resume`,
    headers,
    payload: { timeoutSeconds: 600 },
  })
  assert.equal(res.statusCode, 200, res.body)
}

test('SSH direct access configuration is opt-in with defaults', () => {
  const disabled = parseOssConfig({ NODE_ENV: 'test' })
  assert.equal(disabled.SSH_ACCESS_ENABLED, false)
  assert.equal(disabled.SSH_ACCESS_WS_PORT, 8081)
  assert.equal(disabled.SSH_ACCESS_PUBLIC_PORT, 443)
  assert.equal(disabled.SSH_ACCESS_USERNAME, 'root')

  // Enabling direct SSH access needs no separate public-host setting.
  const enabled = parseOssConfig({
    NODE_ENV: 'test',
    SSH_ACCESS_ENABLED: 'true',
    E2B_DOMAIN: DOMAIN,
    SSH_ACCESS_WS_PORT: '9000',
    SSH_ACCESS_PUBLIC_PORT: '8443',
    SSH_ACCESS_USERNAME: 'guest',
  })
  assert.equal(enabled.SSH_ACCESS_ENABLED, true)
  assert.equal(enabled.E2B_DOMAIN, DOMAIN)
  assert.equal(enabled.SSH_ACCESS_WS_PORT, 9000)
  assert.equal(enabled.SSH_ACCESS_PUBLIC_PORT, 8443)
  assert.equal(enabled.SSH_ACCESS_USERNAME, 'guest')
  assert.equal(enabled.SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD, 5)

  // Non-root usernames are validated and the failure-alert threshold is bounded.
  assert.throws(
    () => parseOssConfig({ NODE_ENV: 'test', SSH_ACCESS_USERNAME: 'Root User' }),
    /lowercase Linux user name/,
  )
  assert.throws(() => parseOssConfig({ NODE_ENV: 'test', SSH_ACCESS_USERNAME: '../root' }))
  const hardened = parseOssConfig({
    NODE_ENV: 'test',
    SSH_ACCESS_ENABLED: 'true',
    E2B_DOMAIN: DOMAIN,
    SSH_ACCESS_USERNAME: 'corevelos',
    SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD: '3',
  })
  assert.equal(hardened.SSH_ACCESS_USERNAME, 'corevelos')
  assert.equal(hardened.SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD, 3)
  assert.throws(
    () => parseOssConfig({ NODE_ENV: 'test', SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD: '0' }),
  )

  // Empty compose-style values fall back to the documented defaults.
  const defaults = parseOssConfig({
    NODE_ENV: 'test',
    SSH_ACCESS_ENABLED: 'true',
    E2B_DOMAIN: DOMAIN,
    SSH_ACCESS_WS_PORT: '',
    SSH_ACCESS_PUBLIC_PORT: '',
    SSH_ACCESS_USERNAME: '',
  })
  assert.equal(defaults.SSH_ACCESS_ENABLED, true)
  assert.equal(defaults.SSH_ACCESS_WS_PORT, 8081)
  assert.equal(defaults.SSH_ACCESS_PUBLIC_PORT, 443)
  assert.equal(defaults.SSH_ACCESS_USERNAME, 'root')

})

test('Generated SSH Ed25519 keypairs are random, parseable OpenSSH material', () => {
  const first = generateSshEd25519KeyPair()
  const second = generateSshEd25519KeyPair()
  assert.notEqual(first.privateKey, second.privateKey)
  assert.notEqual(first.publicKeyBlob.toString('base64'), second.publicKeyBlob.toString('base64'))
  assert.match(first.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/)
  const derived = derivePublicKeyInfo(first.privateKey)
  assert.equal(derived.canonical, `ssh-ed25519 ${first.publicKeyBlob.toString('base64')}`)
  assert.equal(derived.fingerprint, first.fingerprint)
  assert.equal(parseSshPublicKey(first.privateKey), null)
  assert.ok(parseSshPublicKey(first.publicKey) !== null)
})

test(
  'Direct SSH over WebSocket provisions guest authorized_keys, lists sshAccess, and revokes token/key grants',
  { timeout: 60_000 },
  async () => {
    await withWssApp(async ({ app, schema, headers, sshCommands, sshOtherCommands }) => {
      const sandboxId = await createSandbox(app, headers, {
        autoPause: true,
        autoResume: false,
        metadata: { ssh_wss: 'main' },
      })
      const expectedHost = `${WS_PORT}-${sandboxId}.${DOMAIN}`
      const expectedProxy = `corevelos sandbox ssh-proxy ${sandboxId}`
      const expectedSshAccess = {
        domain: DOMAIN,
        wsPort: WS_PORT,
        publicPort: PUBLIC_PORT,
        username: 'root',
        proxyCommand: expectedProxy,
      }

      // 1. A scoped sandbox browser token can never mint or list SSH access.
      const scopedRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/tokens`,
        headers,
        payload: { scopes: ['exec'], ttlSeconds: 300 },
      })
      assert.equal(scopedRes.statusCode, 201, scopedRes.body)
      const scopedToken = (scopedRes.json() as { token: string }).token
      const scopedHeaders = { authorization: `Bearer ${scopedToken}` }
      const scopedMintToken = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers: scopedHeaders,
        payload: {},
      })
      assert.equal(scopedMintToken.statusCode, 403, scopedMintToken.body)
      const scopedListTokens = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers: scopedHeaders,
      })
      assert.equal(scopedListTokens.statusCode, 403, scopedListTokens.body)
      const scopedAddKey = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers: scopedHeaders,
        payload: { publicKey: generateSshEd25519KeyPair('scoped-key').publicKey },
      })
      assert.equal(scopedAddKey.statusCode, 403, scopedAddKey.body)
      assert.equal(sshCommands.length, 0)

      // 2. Mint a token: a one-time generated OpenSSH keypair authorized with
      // its public key, marker, and expiry-time.
      const tokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
        payload: { label: 'laptop', ttlSeconds: 120 },
      })
      assert.equal(tokenRes.statusCode, 201, tokenRes.body)
      const tokenBody = tokenRes.json() as {
        record: {
          id: string
          sandboxId: string
          label: string | null
          createdAt: string
          expiresAt: string | null
          revokedAt: string | null
          lastUsedAt: string | null
          active: boolean
        }
        privateKey: string
        host: string
        port: number
        username: string
        hostKey?: string
        proxyCommand: string
        command: string
      }
      assert.equal('token' in tokenBody, false)
      assert.equal(tokenBody.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----\n'), true)
      const tokenKey = derivePublicKeyInfo(tokenBody.privateKey)
      assert.equal(tokenBody.host, expectedHost)
      assert.equal(tokenBody.port, PUBLIC_PORT)
      assert.equal(tokenBody.username, 'root')
      assert.equal(tokenBody.hostKey?.startsWith('ssh-ed25519 '), true)
      assert.equal(tokenBody.proxyCommand, expectedProxy)
      assert.equal(tokenBody.command, `corevelos sandbox ssh ${sandboxId}`)
      assert.equal(tokenBody.record.id.startsWith('sshtok_'), true)
      assert.equal(tokenBody.record.sandboxId, sandboxId)
      assert.equal(tokenBody.record.label, 'laptop')
      assert.equal(tokenBody.record.active, true)
      assert.equal(tokenBody.record.revokedAt, null)
      assert.equal(JSON.stringify(tokenBody.record).includes('PRIVATE KEY'), false)
      const tokenExpiresAt = Date.parse(tokenBody.record.expiresAt!)
      assert.ok(tokenExpiresAt > Date.now() + 100_000)
      assert.ok(tokenExpiresAt <= Date.now() + 121_000)

      assert.equal(sshCommands.length, 1)
      const tokenAddCommand = sshCommands[0]!
      const hostKeyCommand = sshOtherCommands.find((command) =>
        command.includes('corevelos-ssh-hostkey'),
      )
      assert.ok(hostKeyCommand, 'host-key rotation command ran')
      assert.equal(hostKeyCommand!.includes(sandboxId), true, 'host-key marker is bound to the sandbox id')
      assert.equal(hostKeyCommand!.includes('!= "$SANDBOX_ID"'), true)
      assert.equal(hostKeyCommand!.includes('/etc/ssh/.corevelos-hostkey-v1'), true)
      const tokenExpiry = utcExpiry(tokenExpiresAt)
      assert.match(tokenAddCommand, /\/root\/\.ssh\/authorized_keys/)
      assert.match(tokenAddCommand, /mkdir -p \/root\/\.ssh/)
      assert.match(tokenAddCommand, /chmod 700 \/root\/\.ssh/)
      assert.match(tokenAddCommand, /chmod 600 \/root\/\.ssh\/authorized_keys/)
      assert.equal(tokenAddCommand.includes(`corevelos-ssh:${tokenBody.record.id}`), true)
      assert.equal(
        tokenAddCommand.includes(`${tokenKey.canonical} corevelos-ssh:${tokenBody.record.id}`),
        true,
      )
      assert.equal(tokenAddCommand.includes(`expiry-time="${tokenExpiry}"`), true)
      assert.equal(tokenAddCommand.includes(tokenBody.privateKey), false)
      assert.equal(tokenAddCommand.includes('PRIVATE KEY'), false)

      const tokenRow = await loadSshRow(schema, tokenBody.record.id)
      assert.ok(tokenRow)
      assert.equal(tokenRow.kind, 'token')
      assert.equal(tokenRow.sandbox_id, sandboxId)
      assert.equal(tokenRow.token_hash, createHash('sha256').update(tokenBody.privateKey).digest('hex'))
      assert.notEqual(tokenRow.token_hash, tokenBody.privateKey)
      assert.equal(tokenRow.public_key, tokenKey.canonical)
      assert.equal(tokenRow.fingerprint, tokenKey.fingerprint)
      assert.equal(tokenRow.label, 'laptop')
      assert.equal(Number(tokenRow.expires_at), tokenExpiresAt)
      assert.equal(tokenRow.revoked_at, null)

      // 3. List tokens: metadata only plus the direct WebSocket endpoint.
      const tokenListRes = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      assert.equal(tokenListRes.statusCode, 200, tokenListRes.body)
      const tokenList = tokenListRes.json() as {
        items: Array<Record<string, unknown>>
        sshAccess?: Record<string, unknown>
        gateway?: unknown
      }
      assert.equal(tokenList.items.length, 1)
      assert.equal(tokenList.items[0]?.id, tokenBody.record.id)
      assert.equal('token' in (tokenList.items[0] ?? {}), false)
      assert.equal(JSON.stringify(tokenList).includes('PRIVATE KEY'), false)
      assert.equal(JSON.stringify(tokenList).includes(tokenBody.privateKey), false)
      assert.deepEqual(tokenList.sshAccess, expectedSshAccess)
      assert.equal('gateway' in tokenList, false)

      // 4. Authorize customer public keys, with and without expiry.
      const clientKey = generateSshEd25519KeyPair('wss-client')
      const parsedClientKey = parseSshPublicKey(clientKey.publicKey)
      assert.ok(parsedClientKey !== null)
      const keyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
        payload: { label: 'workstation', publicKey: clientKey.publicKey, ttlSeconds: 3600 },
      })
      assert.equal(keyRes.statusCode, 201, keyRes.body)
      const keyBody = keyRes.json() as {
        record: {
          id: string
          sandboxId: string
          label: string | null
          createdAt: string
          expiresAt: string | null
          revokedAt: string | null
          lastUsedAt: string | null
          active: boolean
          fingerprint: string
        }
        host: string
        port: number
        username: string
        hostKey?: string
        proxyCommand: string
        command: string
      }
      assert.equal('privateKey' in keyBody, false)
      assert.equal(keyBody.host, expectedHost)
      assert.equal(keyBody.port, PUBLIC_PORT)
      assert.equal(keyBody.username, 'root')
      assert.equal(keyBody.hostKey?.startsWith('ssh-ed25519 '), true)
      assert.equal(keyBody.proxyCommand, expectedProxy)
      assert.equal(
        keyBody.command,
        `ssh -i <your-private-key> -o ProxyCommand='${expectedProxy}' root@${sandboxId}`,
      )
      assert.equal(keyBody.record.id.startsWith('sshkey_'), true)
      assert.equal(keyBody.record.fingerprint, parsedClientKey.fingerprint)
      assert.equal(keyBody.record.active, true)
      const keyExpiresAt = Date.parse(keyBody.record.expiresAt!)
      assert.ok(keyExpiresAt > Date.now() + 3_500_000)

      assert.equal(sshCommands.length, 2)
      const keyAddCommand = sshCommands[1]!
      assert.equal(keyAddCommand.includes(`corevelos-ssh:${keyBody.record.id}`), true)
      assert.equal(
        keyAddCommand.includes(`${parsedClientKey.publicKey} corevelos-ssh:${keyBody.record.id}`),
        true,
      )
      assert.equal(keyAddCommand.includes(`expiry-time="${utcExpiry(keyExpiresAt)}"`), true)

      const keyRow = await loadSshRow(schema, keyBody.record.id)
      assert.ok(keyRow)
      assert.equal(keyRow.kind, 'key')
      assert.equal(keyRow.token_hash, null)
      assert.equal(keyRow.public_key, parsedClientKey.publicKey)
      assert.equal(keyRow.fingerprint, parsedClientKey.fingerprint)
      assert.equal(Number(keyRow.expires_at), keyExpiresAt)
      assert.equal(keyRow.revoked_at, null)

      // Duplicate active public key conflicts without touching the guest.
      const duplicateKey = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
        payload: { publicKey: clientKey.publicKey },
      })
      assert.equal(duplicateKey.statusCode, 409, duplicateKey.body)
      assert.equal(errorOf(duplicateKey).code, 'conflict')
      assert.equal(sshCommands.length, 2)
      const invalidKey = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
        payload: { publicKey: 'not-a-valid-openssh-key-but-long-enough-to-pass-schema' },
      })
      assert.equal(invalidKey.statusCode, 400, invalidKey.body)
      assert.equal(sshCommands.length, 2)

      const noExpiryKey = generateSshEd25519KeyPair('wss-no-expiry')
      const parsedNoExpiryKey = parseSshPublicKey(noExpiryKey.publicKey)
      assert.ok(parsedNoExpiryKey !== null)
      const noExpiryRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
        payload: { label: 'no-expiry', publicKey: noExpiryKey.publicKey },
      })
      assert.equal(noExpiryRes.statusCode, 201, noExpiryRes.body)
      const noExpiryBody = noExpiryRes.json() as {
        record: { id: string; expiresAt: string | null; active: boolean }
        command: string
      }
      assert.equal(noExpiryBody.record.expiresAt, null)
      assert.equal(noExpiryBody.record.active, true)
      assert.equal(sshCommands.length, 3)
      const noExpiryCommand = sshCommands[2]!
      assert.equal(noExpiryCommand.includes(`corevelos-ssh:${noExpiryBody.record.id}`), true)
      assert.equal(
        noExpiryCommand.includes(`${parsedNoExpiryKey.publicKey} corevelos-ssh:${noExpiryBody.record.id}`),
        true,
      )
      assert.equal(noExpiryCommand.includes('expiry-time='), false)

      const keyListRes = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
      })
      assert.equal(keyListRes.statusCode, 200, keyListRes.body)
      const keyList = keyListRes.json() as {
        items: Array<Record<string, unknown>>
        sshAccess?: Record<string, unknown>
        gateway?: unknown
      }
      assert.equal(keyList.items.length, 2)
      assert.deepEqual(keyList.sshAccess, expectedSshAccess)
      assert.equal('gateway' in keyList, false)
      assert.equal(
        keyList.items.some((item) => item.fingerprint === parsedClientKey.fingerprint),
        true,
      )

      // 5. Revoke one token: the guest marker is removed before the DB row.
      const beforeTokenRevoke = sshCommands.length
      const revokeTokenRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${tokenBody.record.id}`,
        headers,
      })
      assert.equal(revokeTokenRes.statusCode, 200, revokeTokenRes.body)
      assert.deepEqual(revokeTokenRes.json(), { revoked: true })
      assert.equal(sshCommands.length, beforeTokenRevoke + 1)
      const tokenRemoveCommand = sshCommands[beforeTokenRevoke]!
      assert.equal(tokenRemoveCommand.includes(`-e 'corevelos-ssh:${tokenBody.record.id}'`), true)
      assert.equal(tokenRemoveCommand.includes('/root/.ssh/authorized_keys'), true)
      assert.equal(tokenRemoveCommand.includes('printf'), false)
      const revokedTokenRow = await loadSshRow(schema, tokenBody.record.id)
      assert.notEqual(revokedTokenRow?.revoked_at, null)
      // Idempotent second revoke performs no guest call.
      const revokeTokenAgain = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${tokenBody.record.id}`,
        headers,
      })
      assert.equal(revokeTokenAgain.statusCode, 200, revokeTokenAgain.body)
      assert.deepEqual(revokeTokenAgain.json(), { revoked: true })
      assert.equal(sshCommands.length, beforeTokenRevoke + 1)
      const tokenListAfterRevoke = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      const revokedTokenItem = (
        tokenListAfterRevoke.json() as { items: Array<{ id: string; active: boolean; revokedAt: string | null }> }
      ).items.find((item) => item.id === tokenBody.record.id)
      assert.equal(revokedTokenItem?.active, false)
      assert.notEqual(revokedTokenItem?.revokedAt, null)

      // 6. Revoke one key.
      const beforeKeyRevoke = sshCommands.length
      const revokeKeyRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys/${keyBody.record.id}`,
        headers,
      })
      assert.equal(revokeKeyRes.statusCode, 200, revokeKeyRes.body)
      assert.deepEqual(revokeKeyRes.json(), { revoked: true })
      assert.equal(sshCommands.length, beforeKeyRevoke + 1)
      const keyRemoveCommand = sshCommands[beforeKeyRevoke]!
      assert.equal(keyRemoveCommand.includes(`-e 'corevelos-ssh:${keyBody.record.id}'`), true)
      assert.equal(keyRemoveCommand.includes('printf'), false)
      assert.notEqual((await loadSshRow(schema, keyBody.record.id))?.revoked_at, null)
      const revokeKeyAgain = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys/${keyBody.record.id}`,
        headers,
      })
      assert.equal(revokeKeyAgain.statusCode, 200, revokeKeyAgain.body)
      assert.equal(sshCommands.length, beforeKeyRevoke + 1)

      // 7. Bulk token revocation removes every unrevoked marker in one command.
      const bulkIds: string[] = []
      for (const label of ['bulk-1', 'bulk-2']) {
        const bulkRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
          headers,
          payload: { label },
        })
        assert.equal(bulkRes.statusCode, 201, bulkRes.body)
        bulkIds.push((bulkRes.json() as { record: { id: string } }).record.id)
      }
      const beforeBulkRevoke = sshCommands.length
      const revokeAllTokensRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      assert.equal(revokeAllTokensRes.statusCode, 200, revokeAllTokensRes.body)
      assert.deepEqual(revokeAllTokensRes.json(), { revoked: 2 })
      assert.equal(sshCommands.length, beforeBulkRevoke + 1)
      const bulkRemoveCommand = sshCommands[beforeBulkRevoke]!
      for (const id of bulkIds) {
        assert.equal(bulkRemoveCommand.includes(`-e 'corevelos-ssh:${id}'`), true)
        assert.notEqual((await loadSshRow(schema, id))?.revoked_at, null)
      }
      const revokeAllTokensAgain = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      assert.equal(revokeAllTokensAgain.statusCode, 200, revokeAllTokensAgain.body)
      assert.deepEqual(revokeAllTokensAgain.json(), { revoked: 0 })
      assert.equal(sshCommands.length, beforeBulkRevoke + 1)

      // 8. Bulk key revocation removes the remaining no-expiry key.
      const beforeBulkKeyRevoke = sshCommands.length
      const revokeAllKeysRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
      })
      assert.equal(revokeAllKeysRes.statusCode, 200, revokeAllKeysRes.body)
      assert.deepEqual(revokeAllKeysRes.json(), { revoked: 1 })
      assert.equal(sshCommands.length, beforeBulkKeyRevoke + 1)
      const bulkKeyRemove = sshCommands[beforeBulkKeyRevoke]!
      assert.equal(bulkKeyRemove.includes(`-e 'corevelos-ssh:${noExpiryBody.record.id}'`), true)
      assert.notEqual((await loadSshRow(schema, noExpiryBody.record.id))?.revoked_at, null)
      const revokeAllKeysAgain = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
      })
      assert.equal(revokeAllKeysAgain.statusCode, 200, revokeAllKeysAgain.body)
      assert.deepEqual(revokeAllKeysAgain.json(), { revoked: 0 })
      assert.equal(sshCommands.length, beforeBulkKeyRevoke + 1)

      // 9. An omitted ttlSeconds defaults to one hour.
      const defaultTtlRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
        payload: { label: 'default-ttl' },
      })
      assert.equal(defaultTtlRes.statusCode, 201, defaultTtlRes.body)
      const defaultTtlBody = defaultTtlRes.json() as {
        record: { id: string; expiresAt: string | null }
        privateKey: string
      }
      assert.equal(defaultTtlBody.record.id.startsWith('sshtok_'), true)
      const defaultExpiresAt = Date.parse(defaultTtlBody.record.expiresAt!)
      assert.ok(defaultExpiresAt > Date.now() + 3_500_000)
      assert.ok(defaultExpiresAt <= Date.now() + 3_610_000)
      assert.equal(defaultTtlRes.body.includes('-----BEGIN OPENSSH PRIVATE KEY-----'), true)
      const defaultTtlList = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      assert.equal(defaultTtlList.body.includes(defaultTtlBody.privateKey), false)
      assert.equal(defaultTtlList.body.includes('PRIVATE KEY'), false)
      const defaultTtlRevoke = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${defaultTtlBody.record.id}`,
        headers,
      })
      assert.equal(defaultTtlRevoke.statusCode, 200, defaultTtlRevoke.body)

      // 10. Hosted MCP exposes the direct SSH model, including ssh_audit.
      const mcpHeaders = {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }
      let nextMcpId = 1
      const rpc = async (method: string, params?: Record<string, unknown>) => {
        const res = await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: mcpHeaders,
          payload: { jsonrpc: '2.0', id: nextMcpId++, method, ...(params === undefined ? {} : { params }) },
        })
        assert.equal(res.statusCode, 200, `${method} failed: ${res.body}`)
        return parseMcpBody(res.body)
      }
      const callMcp = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
        const res = await rpc('tools/call', { name, arguments: args })
        assert.equal(res.result?.isError, undefined, `${name} failed: ${JSON.stringify(res)}`)
        const content = res.result.content[0] as { text: string }
        return (JSON.parse(content.text) as { data: Record<string, any> }).data
      }
      const listedTools = await rpc('tools/list')
      const tools = listedTools.result.tools as Array<{ name: string; description?: string }>
      const toolsByName = new Map(tools.map((tool) => [tool.name, tool]))
      for (const name of [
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
        assert.equal(toolsByName.has(name), true, `hosted MCP is missing ${name}`)
      }
      assert.match(toolsByName.get('create_ssh_token')?.description ?? '', /WebSocket/)
      assert.match(toolsByName.get('create_ssh_token')?.description ?? '', /authorized_keys/)
      assert.match(toolsByName.get('create_ssh_token')?.description ?? '', /hostKey/)
      assert.match(toolsByName.get('ssh_audit')?.description ?? '', /active/i)
      assert.match(toolsByName.get('ssh_audit')?.description ?? '', /alert/i)
      assert.match(toolsByName.get('add_ssh_key')?.description ?? '', /authorized_keys/)

      const beforeMcpCreate = sshCommands.length
      const mcpToken = await callMcp('create_ssh_token', { sandboxId, label: 'mcp', ttlSeconds: 300 })
      assert.equal(typeof mcpToken.privateKey, 'string')
      assert.equal(String(mcpToken.privateKey).startsWith('-----BEGIN OPENSSH PRIVATE KEY-----'), true)
      assert.equal('token' in mcpToken, false)
      assert.equal(mcpToken.host, expectedHost)
      assert.equal(mcpToken.port, PUBLIC_PORT)
      assert.equal(mcpToken.username, 'root')
      assert.equal(mcpToken.hostKey?.startsWith('ssh-ed25519 '), true)
      assert.equal(mcpToken.proxyCommand, expectedProxy)
      assert.equal(mcpToken.command, `corevelos sandbox ssh ${sandboxId}`)
      assert.equal(sshCommands.length, beforeMcpCreate + 1)
      const mcpTokenId = (mcpToken.record as { id: string }).id
      assert.equal(sshCommands[beforeMcpCreate]!.includes(`corevelos-ssh:${mcpTokenId}`), true)

      const mcpList = await callMcp('list_ssh_tokens', { sandboxId })
      assert.deepEqual(mcpList.sshAccess, expectedSshAccess)
      assert.equal('gateway' in mcpList, false)
      assert.equal(
        (mcpList.items as Array<{ id: string }>).some((item) => item.id === mcpTokenId),
        true,
      )
      assert.equal(JSON.stringify(mcpList).includes(String(mcpToken.privateKey)), false)
      assert.deepEqual(await callMcp('revoke_ssh_token', { sandboxId, tokenId: mcpTokenId }), {
        revoked: true,
      })
      assert.notEqual((await loadSshRow(schema, mcpTokenId))?.revoked_at, null)
      assert.deepEqual(await callMcp('revoke_all_ssh_keys', { sandboxId }), { revoked: 0 })
    })
  },
)

test(
  'MCP ssh_audit returns a strict projected snapshot and SSH outputs expose no legacy gateway fields',
  { timeout: 60_000 },
  async () => {
    await withWssApp(async ({ app, headers, sshOtherCommands }) => {
      const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      const expectedSshAccess = {
        domain: DOMAIN,
        wsPort: WS_PORT,
        publicPort: PUBLIC_PORT,
        username: 'root',
        proxyCommand: `corevelos sandbox ssh-proxy ${sandboxId}`,
      }
      const mcpHeaders = {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }
      let nextMcpId = 1
      const rpc = async (method: string, params?: Record<string, unknown>) => {
        const res = await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: mcpHeaders,
          payload: { jsonrpc: '2.0', id: nextMcpId++, method, ...(params === undefined ? {} : { params }) },
        })
        assert.equal(res.statusCode, 200, `${method} failed: ${res.body}`)
        return parseMcpBody(res.body)
      }
      const callMcp = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
        const res = await rpc('tools/call', { name, arguments: args })
        assert.equal(res.result?.isError, undefined, `${name} failed: ${JSON.stringify(res)}`)
        const content = res.result.content[0] as { text: string }
        return (JSON.parse(content.text) as { data: Record<string, any> }).data
      }

      const listed = await rpc('tools/list')
      const tools = listed.result.tools as Array<{
        name: string
        description?: string
        annotations?: { readOnlyHint?: boolean }
        inputSchema?: { additionalProperties?: boolean; required?: string[] }
      }>
      const byName = new Map(tools.map((tool) => [tool.name, tool]))
      const sshToolNames = [
        'create_ssh_token',
        'list_ssh_tokens',
        'revoke_ssh_token',
        'revoke_all_ssh_tokens',
        'add_ssh_key',
        'list_ssh_keys',
        'revoke_ssh_key',
        'revoke_all_ssh_keys',
        'ssh_audit',
      ] as const
      for (const name of sshToolNames) {
        const tool = byName.get(name)
        assert.ok(tool, `hosted MCP is missing ${name}`)
        const description = tool.description ?? ''
        assert.doesNotMatch(
          description,
          /cvssh_|SSH gateway token|shared Corevelos SSH gateway|sessions are not cut|not cut mid-stream/i,
        )
        assert.match(description, /WebSocket/)
      }
      const auditTool = byName.get('ssh_audit')!
      assert.equal(auditTool.annotations?.readOnlyHint, true)
      assert.equal(auditTool.inputSchema?.additionalProperties, false)
      assert.deepEqual(auditTool.inputSchema?.required, ['sandboxId'])
      assert.match(byName.get('create_ssh_token')?.description ?? '', /hostKey/)
      assert.match(byName.get('revoke_ssh_token')?.description ?? '', /terminates/i)
      assert.match(byName.get('revoke_ssh_token')?.description ?? '', /Expiry/i)

      const token = await callMcp('create_ssh_token', { sandboxId, label: 'mcp-audit', ttlSeconds: 120 })
      assert.equal(typeof token.privateKey, 'string')
      assert.equal(token.hostKey?.startsWith('ssh-ed25519 '), true)
      assert.equal(token.username, 'root')
      assert.equal('gateway' in token, false)
      assert.deepEqual(Object.keys(token).sort(), [
        'command',
        'host',
        'hostKey',
        'port',
        'privateKey',
        'proxyCommand',
        'record',
        'username',
      ])

      const tokenList = await callMcp('list_ssh_tokens', { sandboxId })
      assert.deepEqual(tokenList.sshAccess, expectedSshAccess)
      assert.equal('gateway' in tokenList, false)
      assert.deepEqual(Object.keys(tokenList).sort(), ['items', 'sshAccess'])
      assert.deepEqual(
        Object.keys((tokenList.items as Array<Record<string, unknown>>)[0] ?? {}).sort(),
        ['active', 'createdAt', 'expiresAt', 'id', 'label', 'lastUsedAt', 'revokedAt', 'sandboxId'],
      )
      assert.equal(JSON.stringify(tokenList).includes(token.privateKey), false)

      const key = await callMcp('add_ssh_key', {
        sandboxId,
        publicKey: generateSshEd25519KeyPair('mcp-audit').publicKey,
        label: 'mcp-audit-key',
      })
      assert.equal(key.hostKey?.startsWith('ssh-ed25519 '), true)
      assert.equal(key.username, 'root')
      assert.equal('gateway' in key, false)
      assert.deepEqual(Object.keys(key).sort(), [
        'command',
        'host',
        'hostKey',
        'port',
        'proxyCommand',
        'record',
        'username',
      ])

      const keyList = await callMcp('list_ssh_keys', { sandboxId })
      assert.deepEqual(keyList.sshAccess, expectedSshAccess)
      assert.equal('gateway' in keyList, false)
      assert.deepEqual(Object.keys(keyList).sort(), ['items', 'sshAccess'])
      assert.equal(typeof (keyList.items as Array<Record<string, unknown>>)[0]?.fingerprint, 'string')

      const audit = await callMcp('ssh_audit', { sandboxId })
      assert.deepEqual(Object.keys(audit).sort(), [
        'accepted',
        'activeSessions',
        'alert',
        'checkedAt',
        'failed',
        'logAvailable',
        'recent',
        'sandboxId',
        'username',
      ])
      assert.equal(audit.sandboxId, sandboxId)
      assert.equal(audit.username, 'root')
      assert.equal(audit.activeSessions, 2)
      assert.equal(audit.accepted, 1)
      assert.equal(audit.failed, 3)
      assert.equal(audit.logAvailable, true)
      assert.equal(typeof audit.checkedAt, 'string')
      assert.deepEqual(Object.keys(audit.alert).sort(), ['threshold', 'triggered'])
      assert.equal(audit.alert.threshold, 5)
      assert.equal(audit.alert.triggered, false)
      assert.equal(audit.recent.length, 4)
      assert.deepEqual(Object.keys(audit.recent[0]).sort(), [
        'event',
        'fingerprint',
        'reason',
        'source',
        'user',
      ])
      assert.equal(audit.recent[0].event, 'accepted')
      assert.equal(audit.recent[1].reason, 'invalid-user-publickey')
      assert.equal(audit.recent[3].reason, 'invalid-user')
      assert.equal(
        sshOtherCommands.some((command) => command.includes('corevelos-ssh-audit')),
        true,
      )
      assert.equal(JSON.stringify({ token, tokenList, key, keyList, audit }).includes('gateway'), false)

      assert.deepEqual(
        await callMcp('revoke_ssh_token', { sandboxId, tokenId: (token.record as { id: string }).id }),
        { revoked: true },
      )
      assert.deepEqual(
        await callMcp('revoke_ssh_key', { sandboxId, keyId: (key.record as { id: string }).id }),
        { revoked: true },
      )
    })
  },
)

test(
  'Preview proxy and preview tokens cannot expose the configured SSH WebSocket bridge port',
  { timeout: 30_000 },
  async () => {
    await withWssApp(async ({ app, headers }) => {
      const sandboxId = await createSandbox(app, headers, {
        exposure: 'restricted',
        autoPause: true,
        autoResume: false,
      })

      const mintPreview = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/preview-token`,
        headers,
        payload: { port: WS_PORT },
      })
      assert.equal(mintPreview.statusCode, 403, mintPreview.body)
      assert.equal(mintPreview.json().error.code, 'forbidden')

      const directPreview = await app.inject({
        method: 'GET',
        url: `/api/v1/preview/${sandboxId}/${WS_PORT}/`,
      })
      assert.equal(directPreview.statusCode, 403, directPreview.body)

      const scoped = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/tokens`,
        headers,
        payload: { scopes: ['exec'], allowedPorts: [WS_PORT], ttlSeconds: 300 },
      })
      assert.equal(scoped.statusCode, 403, scoped.body)
      assert.equal(scoped.json().error.code, 'forbidden')
    })
  },
)

test(
  'SSH grant labels reject control characters on tokens and keys',
  { timeout: 30_000 },
  async () => {
    await withWssApp(async ({ app, headers }) => {
      const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      const badLabels = ['line1\nline2', 'ansi\u001b[31mred', 'tab\there']
      for (const label of badLabels) {
        const tokenRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
          headers,
          payload: { label, ttlSeconds: 120 },
        })
        assert.equal(tokenRes.statusCode, 400, `token label ${JSON.stringify(label)}: ${tokenRes.body}`)
        assert.equal(tokenRes.json().error.code, 'validation_failed')

        const keyRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
          headers,
          payload: {
            label,
            publicKey: generateSshEd25519KeyPair('label-test').publicKey,
          },
        })
        assert.equal(keyRes.statusCode, 400, `key label ${JSON.stringify(label)}: ${keyRes.body}`)
        assert.equal(keyRes.json().error.code, 'validation_failed')
      }
      const tokens = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
      })
      assert.equal(tokens.statusCode, 200, tokens.body)
      assert.equal(tokens.json().items.length, 0)
      const keys = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
      })
      assert.equal(keys.statusCode, 200, keys.body)
      assert.equal(keys.json().items.length, 0)
    })
  },
)

test(
  'Direct SSH access enforces paused/auto-resume semantics, failure handling, and gone-sandbox revocation',
  { timeout: 90_000 },
  async () => {
    await withWssApp(async ({ app, schema, cube, headers, sshCommands, setCommandFailure }) => {
      // 1. A paused sandbox without auto-resume rejects token/key creation
      // without writing to the guest.
      const pausedId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      await pauseSandbox(app, headers, pausedId)
      const beforePausedWrites = sshCommands.length
      const pausedTokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens`,
        headers,
        payload: {},
      })
      assert.equal(pausedTokenRes.statusCode, 409, pausedTokenRes.body)
      assert.deepEqual(errorOf(pausedTokenRes), {
        code: 'sandbox_not_running',
        message: 'Resume the sandbox before creating SSH access.',
      })
      const pausedKeyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${pausedId}/ssh-keys`,
        headers,
        payload: { publicKey: generateSshEd25519KeyPair('paused-key').publicKey },
      })
      assert.equal(pausedKeyRes.statusCode, 409, pausedKeyRes.body)
      assert.deepEqual(errorOf(pausedKeyRes), {
        code: 'sandbox_not_running',
        message: 'Resume the sandbox before creating SSH access.',
      })
      assert.equal(sshCommands.length, beforePausedWrites)
      const pausedListRes = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens`,
        headers,
      })
      assert.equal(pausedListRes.statusCode, 200, pausedListRes.body)
      const pausedList = pausedListRes.json() as {
        items: unknown[]
        sshAccess?: Record<string, unknown>
      }
      assert.deepEqual(pausedList.items, [])
      assert.equal(pausedList.sshAccess?.proxyCommand, `corevelos sandbox ssh-proxy ${pausedId}`)

      // 2. Revocation is refused while paused (the snapshot still holds the
      // key), and neither the guest nor the DB grant is mutated.
      await resumeSandbox(app, headers, pausedId)
      const activeTokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens`,
        headers,
        payload: { label: 'pause-revoke' },
      })
      assert.equal(activeTokenRes.statusCode, 201, activeTokenRes.body)
      const activeTokenId = (activeTokenRes.json() as { record: { id: string } }).record.id
      const activeKeyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${pausedId}/ssh-keys`,
        headers,
        payload: { label: 'pause-key', publicKey: generateSshEd25519KeyPair('pause-key').publicKey },
      })
      assert.equal(activeKeyRes.statusCode, 201, activeKeyRes.body)
      const activeKeyId = (activeKeyRes.json() as { record: { id: string } }).record.id
      await pauseSandbox(app, headers, pausedId)
      const beforePausedRevoke = sshCommands.length
      const pausedRevokeRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens/${activeTokenId}`,
        headers,
      })
      assert.equal(pausedRevokeRes.statusCode, 409, pausedRevokeRes.body)
      assert.deepEqual(errorOf(pausedRevokeRes), {
        code: 'sandbox_paused',
        message: 'Resume the sandbox before revoking SSH access.',
      })
      const pausedRevokeKeyRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${pausedId}/ssh-keys/${activeKeyId}`,
        headers,
      })
      assert.equal(pausedRevokeKeyRes.statusCode, 409, pausedRevokeKeyRes.body)
      assert.equal(errorOf(pausedRevokeKeyRes).code, 'sandbox_paused')
      const pausedRevokeAllTokens = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens`,
        headers,
      })
      assert.equal(pausedRevokeAllTokens.statusCode, 409, pausedRevokeAllTokens.body)
      assert.equal(errorOf(pausedRevokeAllTokens).code, 'sandbox_paused')
      const pausedRevokeAllKeys = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${pausedId}/ssh-keys`,
        headers,
      })
      assert.equal(pausedRevokeAllKeys.statusCode, 409, pausedRevokeAllKeys.body)
      assert.equal(errorOf(pausedRevokeAllKeys).code, 'sandbox_paused')
      assert.equal(sshCommands.length, beforePausedRevoke)
      assert.equal((await loadSshRow(schema, activeTokenId))?.revoked_at, null)
      assert.equal((await loadSshRow(schema, activeKeyId))?.revoked_at, null)
      const pausedListActive = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens`,
        headers,
      })
      const pausedActiveItem = (
        pausedListActive.json() as { items: Array<{ id: string; active: boolean }> }
      ).items.find((item) => item.id === activeTokenId)
      assert.equal(pausedActiveItem?.active, true)

      await resumeSandbox(app, headers, pausedId)
      const resumeRevokeRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${pausedId}/ssh-tokens/${activeTokenId}`,
        headers,
      })
      assert.equal(resumeRevokeRes.statusCode, 200, resumeRevokeRes.body)
      assert.deepEqual(resumeRevokeRes.json(), { revoked: true })
      assert.equal(sshCommands.length, beforePausedRevoke + 1)
      assert.notEqual((await loadSshRow(schema, activeTokenId))?.revoked_at, null)
      const resumeRevokeKeyRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${pausedId}/ssh-keys/${activeKeyId}`,
        headers,
      })
      assert.equal(resumeRevokeKeyRes.statusCode, 200, resumeRevokeKeyRes.body)
      assert.notEqual((await loadSshRow(schema, activeKeyId))?.revoked_at, null)

      // 3. Paused sandbox with autoResume=true is woken before provisioning.
      const autoId = await createSandbox(app, headers, { autoPause: true, autoResume: true })
      await pauseSandbox(app, headers, autoId)
      const beforeAutoCreate = sshCommands.length
      const autoTokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${autoId}/ssh-tokens`,
        headers,
        payload: { label: 'auto-resume' },
      })
      assert.equal(autoTokenRes.statusCode, 201, autoTokenRes.body)
      assert.equal(cube.resumeCalls.includes(autoId), true)
      assert.equal(sshCommands.length, beforeAutoCreate + 1)
      const autoTokenBody = autoTokenRes.json() as { record: { id: string; active: boolean }; host: string }
      assert.equal(autoTokenBody.record.active, true)
      assert.equal(autoTokenBody.host, `${WS_PORT}-${autoId}.${DOMAIN}`)
      assert.equal((await loadSshRow(schema, autoTokenBody.record.id))?.revoked_at, null)

      // 4. Guest provisioning failure returns 502 and never persists a grant.
      const failId = await createSandbox(app, headers, { metadata: { ssh_test: 'failure' } })
      setCommandFailure({ match: /corevelos-ssh:/, exitCode: 1 })
      const failedTokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens`,
        headers,
        payload: { label: 'will-fail' },
      })
      assert.equal(failedTokenRes.statusCode, 502, failedTokenRes.body)
      assert.equal(errorOf(failedTokenRes).code, 'ssh_provisioning_failed')
      assert.equal(failedTokenRes.body.includes('BEGIN OPENSSH'), false)
      assert.equal(failedTokenRes.body.includes('PRIVATE KEY'), false)
      const failedKeyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${failId}/ssh-keys`,
        headers,
        payload: { publicKey: generateSshEd25519KeyPair('fail-client').publicKey },
      })
      assert.equal(failedKeyRes.statusCode, 502, failedKeyRes.body)
      assert.equal(errorOf(failedKeyRes).code, 'ssh_provisioning_failed')
      setCommandFailure({
        match: /corevelos-ssh:/,
        exitCode: 0,
        error: new Error('guest transport failed'),
      })
      const thrownTokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens`,
        headers,
        payload: {},
      })
      assert.equal(thrownTokenRes.statusCode, 502, thrownTokenRes.body)
      assert.equal(errorOf(thrownTokenRes).code, 'ssh_provisioning_failed')
      setCommandFailure(null)
      assert.equal(await countSshRows(schema, failId), 0)
      const failList = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens`,
        headers,
      })
      assert.equal(failList.statusCode, 200, failList.body)
      assert.deepEqual((failList.json() as { items: unknown[] }).items, [])

      // 5. Guest revocation failure returns 502 and leaves the grant active.
      const keepRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens`,
        headers,
        payload: { label: 'keep' },
      })
      assert.equal(keepRes.statusCode, 201, keepRes.body)
      const keepId = (keepRes.json() as { record: { id: string } }).record.id
      setCommandFailure({ match: /corevelos-ssh:/, exitCode: 1 })
      const beforeFailedRevoke = sshCommands.length
      const failedRevokeRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens/${keepId}`,
        headers,
      })
      assert.equal(failedRevokeRes.statusCode, 502, failedRevokeRes.body)
      assert.equal(errorOf(failedRevokeRes).code, 'ssh_revocation_failed')
      assert.equal(sshCommands.length, beforeFailedRevoke + 1)
      assert.equal(failedRevokeRes.body.includes('PRIVATE KEY'), false)
      assert.equal((await loadSshRow(schema, keepId))?.revoked_at, null)
      const keepList = await app.inject({
        method: 'GET',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens`,
        headers,
      })
      const keepItem = (keepList.json() as { items: Array<{ id: string; active: boolean }> }).items.find(
        (item) => item.id === keepId,
      )
      assert.equal(keepItem?.active, true)
      setCommandFailure(null)
      const retryRevokeRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${failId}/ssh-tokens/${keepId}`,
        headers,
      })
      assert.equal(retryRevokeRes.statusCode, 200, retryRevokeRes.body)
      assert.notEqual((await loadSshRow(schema, keepId))?.revoked_at, null)

      // 6. A definitively gone sandbox is revoked without any guest call.
      const goneId = await createSandbox(app, headers, { metadata: { ssh_test: 'gone' } })
      const goneKeyPair = generateSshEd25519KeyPair('gone-key')
      const goneKeyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${goneId}/ssh-keys`,
        headers,
        payload: { publicKey: goneKeyPair.publicKey },
      })
      assert.equal(goneKeyRes.statusCode, 201, goneKeyRes.body)
      const goneKeyId = (goneKeyRes.json() as { record: { id: string } }).record.id
      const goneTokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${goneId}/ssh-tokens`,
        headers,
        payload: {},
      })
      assert.equal(goneTokenRes.statusCode, 201, goneTokenRes.body)
      const goneTokenId = (goneTokenRes.json() as { record: { id: string } }).record.id
      const killRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${goneId}`,
        headers,
      })
      assert.equal(killRes.statusCode, 204, killRes.body)
      const beforeGoneRevokes = sshCommands.length
      const goneKeyRevoke = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${goneId}/ssh-keys/${goneKeyId}`,
        headers,
      })
      assert.equal(goneKeyRevoke.statusCode, 200, goneKeyRevoke.body)
      assert.deepEqual(goneKeyRevoke.json(), { revoked: true })
      const goneTokenRevoke = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${goneId}/ssh-tokens/${goneTokenId}`,
        headers,
      })
      assert.equal(goneTokenRevoke.statusCode, 200, goneTokenRevoke.body)
      assert.deepEqual(goneTokenRevoke.json(), { revoked: true })
      assert.equal(sshCommands.length, beforeGoneRevokes)
      assert.notEqual((await loadSshRow(schema, goneKeyId))?.revoked_at, null)
      assert.notEqual((await loadSshRow(schema, goneTokenId))?.revoked_at, null)

      // 7. Bulk revocation on a gone sandbox marks every unrevoked grant.
      const goneBulkId = await createSandbox(app, headers, { metadata: { ssh_test: 'gone-bulk' } })
      const goneBulkTokenIds: string[] = []
      for (const label of ['gone-bulk-1', 'gone-bulk-2']) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${goneBulkId}/ssh-tokens`,
          headers,
          payload: { label },
        })
        assert.equal(res.statusCode, 201, res.body)
        goneBulkTokenIds.push((res.json() as { record: { id: string } }).record.id)
      }
      const killBulkRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${goneBulkId}`,
        headers,
      })
      assert.equal(killBulkRes.statusCode, 204, killBulkRes.body)
      const beforeGoneBulkRevoke = sshCommands.length
      const goneBulkRevoke = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${goneBulkId}/ssh-tokens`,
        headers,
      })
      assert.equal(goneBulkRevoke.statusCode, 200, goneBulkRevoke.body)
      assert.deepEqual(goneBulkRevoke.json(), { revoked: 2 })
      assert.equal(sshCommands.length, beforeGoneBulkRevoke)
      for (const id of goneBulkTokenIds) {
        assert.notEqual((await loadSshRow(schema, id))?.revoked_at, null)
      }
    })
  },
)

test(
  'Non-root SSH account is provisioned with sudo and hardened sshd; keys, audit, and session termination target that account',
  { timeout: 60_000 },
  async () => {
    await withWssApp(
      async ({ app, schema, headers, sshCommands, sshOtherCommands }) => {
        const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
        const tokenRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
          headers,
          payload: { label: 'nonroot', ttlSeconds: 120 },
        })
        assert.equal(tokenRes.statusCode, 201, tokenRes.body)
        const tokenBody = tokenRes.json() as {
          record: { id: string }
          privateKey: string
          host: string
          username: string
          hostKey?: string
        }
        assert.equal(tokenBody.username, 'corevelos')
        assert.equal(tokenBody.host, `${WS_PORT}-${sandboxId}.${DOMAIN}`)
        assert.equal(tokenBody.hostKey?.startsWith('ssh-ed25519 '), true)

        // The first grant provisions the account, installs sudo if missing,
        // migrates old root keys, disables root login, and hardens auth limits.
        const userCommand = sshOtherCommands.find((command) =>
          command.includes('corevelos-ssh-user-ensure'),
        )
        assert.ok(userCommand, 'non-root user provisioning command ran')
        for (const fragment of [
          'useradd -m -U',
          `usermod -p '*' "$USER"`,
          'unlock_ssh_user',
          'apt-get install -y -qq --no-install-recommends sudo',
          '/etc/sudoers.d/90-corevelos',
          'NOPASSWD:ALL',
          'PermitRootLogin no',
          'MaxAuthTries 3',
          'LoginGraceTime 20',
          'MaxStartups 10:30:60',
          '/usr/sbin/sshd -t',
          'effective=$(/usr/sbin/sshd -T',
          'grep -qx "permitrootlogin no"',
          'grep -qx "maxauthtries 3"',
          'grep -qx "logingracetime 20"',
          'grep -qx "maxstartups 10:30:60"',
          '/etc/ssh/.corevelos-nonroot-user-v1',
          'MARK_VALUE="$USER:$SANDBOX_ID"',
          'grep -vF \'corevelos-ssh:\' /root/.ssh/authorized_keys',
          'OLD_MARK="$(cat "$MARK" 2>/dev/null || true)"',
          'OLD_USER="${OLD_MARK%%:*}"',
          '[ "$OLD_USER" != "root" ]',
          'usermod -L "$OLD_USER"',
          'COREVELOS_SSH_RETIRED_USER=',
          'touch /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
          'Include /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
          '/root/.ssh/authorized_keys',
          '/home/corevelos/.ssh/authorized_keys',
          'COREVELOS_SSH_USER=1',
        ]) {
          assert.equal(userCommand!.includes(fragment), true, `user command missing: ${fragment}`)
        }
        assert.equal(userCommand!.includes(sandboxId), true, 'non-root marker is bound to the sandbox id')

        const addCommand = sshCommands.find((command) => command.includes(`sshtok_`))
        assert.ok(addCommand, 'token key add command recorded')
        assert.equal(addCommand!.includes('/home/corevelos/.ssh/authorized_keys'), true)
        assert.equal(addCommand!.includes('/root/.ssh/'), false)
        assert.equal(
          addCommand!.includes(
            'chown corevelos:corevelos /home/corevelos/.ssh /home/corevelos/.ssh/authorized_keys',
          ),
          true,
        )
        assert.equal(addCommand!.includes(`corevelos-ssh:${tokenBody.record.id}`), true)
        assert.equal(addCommand!.includes('expiry-time="'), true)
        assert.equal(addCommand!.includes('PRIVATE KEY'), false)

        const listTokens = await app.inject({
          method: 'GET',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
          headers,
        })
        assert.equal(listTokens.statusCode, 200, listTokens.body)
        assert.equal(
          (listTokens.json() as { sshAccess?: { username?: string } }).sshAccess?.username,
          'corevelos',
        )

        // Audit snapshot: active sessions, accepted/failed auth events and the
        // threshold alert for failed logins.
        const auditRes = await app.inject({
          method: 'GET',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-audit`,
          headers,
        })
        assert.equal(auditRes.statusCode, 200, auditRes.body)
        const audit = auditRes.json() as {
          username: string
          activeSessions: number
          accepted: number
          failed: number
          logAvailable: boolean
          recent: Array<{ event: string; reason: string | null }>
          alert: { threshold: number; triggered: boolean }
        }
        assert.equal(audit.username, 'corevelos')
        assert.equal(audit.activeSessions, 2)
        assert.equal(audit.accepted, 1)
        assert.equal(audit.failed, 3)
        assert.equal(audit.logAvailable, true)
        assert.equal(audit.alert.threshold, 2)
        assert.equal(audit.alert.triggered, true)
        assert.equal(audit.recent.length, 4)
        assert.equal(audit.recent[0]?.event, 'accepted')
        assert.equal(audit.recent[1]?.reason, 'invalid-user-publickey')
        assert.equal(audit.recent[3]?.reason, 'invalid-user')
        assert.equal(
          sshOtherCommands.some((command) => command.includes('corevelos-ssh-audit')),
          true,
        )

        // Customer key grants target the same non-root account.
        const addKeyRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
          headers,
          payload: {
            publicKey: generateSshEd25519KeyPair('extra-key').publicKey,
            label: 'extra',
          },
        })
        assert.equal(addKeyRes.statusCode, 201, addKeyRes.body)
        const keyBody = addKeyRes.json() as {
          record: { id: string }
          username: string
        }
        assert.equal(keyBody.username, 'corevelos')
        const keyAdd = sshCommands.find((command) =>
          command.includes(`corevelos-ssh:${keyBody.record.id}`),
        )
        assert.ok(keyAdd, 'public key add command recorded')
        assert.equal(keyAdd!.includes('/home/corevelos/.ssh/authorized_keys'), true)
        assert.equal(keyAdd!.includes('/root/.ssh/'), false)

        // Revocation removes the marker from /home/corevelos and terminates sessions.
        const revokeRes = await app.inject({
          method: 'DELETE',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${tokenBody.record.id}`,
          headers,
        })
        assert.equal(revokeRes.statusCode, 200, revokeRes.body)
        assert.equal((revokeRes.json() as { revoked: boolean }).revoked, true)
        const removeCommand = sshCommands.find((command) =>
          command.includes(`-e 'corevelos-ssh:${tokenBody.record.id}'`),
        )
        assert.ok(removeCommand, 'token marker removal command recorded')
        assert.equal(removeCommand!.includes('/home/corevelos/.ssh/authorized_keys'), true)
        assert.equal(removeCommand!.includes('/root/.ssh/'), false)
        assert.equal(
          sshOtherCommands.some((command) => command.includes('COREVELOS_SSH_TERMINATED')),
          true,
        )

        // Audit rows: user provisioning, audit read, and session termination
        // (audit writes are asynchronous/fire-and-forget).
        let rows: Array<{ action: string; details: string }> = []
        for (let i = 0; i < 40; i += 1) {
          const result = await schema.db.query<{ action: string; details: string }>(
            `SELECT action, details FROM audit_events WHERE resource_id = $1
               AND action IN ('sandbox.ssh_audit.read','sandbox.ssh_session.terminate','sandbox.ssh_user.provision')
             ORDER BY id`,
            [sandboxId],
          )
          rows = result.rows
          if (rows.some((row) => row.action === 'sandbox.ssh_session.terminate')) break
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        assert.equal(rows.some((row) => row.action === 'sandbox.ssh_user.provision'), true)
        assert.equal(rows.some((row) => row.action === 'sandbox.ssh_audit.read'), true)
        const termination = rows.find((row) => row.action === 'sandbox.ssh_session.terminate')
        assert.ok(termination, 'session termination audit row recorded')
        const terminationDetails = JSON.parse(termination!.details) as {
          terminated: number
          trigger: string
        }
        assert.equal(terminationDetails.terminated, 2)
        assert.equal(terminationDetails.trigger, 'token_revoke')

        // Audit refuses a paused sandbox until it is resumed.
        const pauseRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/pause`,
          headers,
        })
        assert.equal(pauseRes.statusCode, 200, pauseRes.body)
        const pausedAudit = await app.inject({
          method: 'GET',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-audit`,
          headers,
        })
        assert.equal(pausedAudit.statusCode, 409, pausedAudit.body)
        const resumeRes = await app.inject({
          method: 'POST',
          url: `/api/v1/sandboxes/${sandboxId}/resume`,
          headers,
          payload: { timeoutSeconds: 600 },
        })
        assert.equal(resumeRes.statusCode, 200, resumeRes.body)
        const resumedAudit = await app.inject({
          method: 'GET',
          url: `/api/v1/sandboxes/${sandboxId}/ssh-audit`,
          headers,
        })
        assert.equal(resumedAudit.statusCode, 200, resumedAudit.body)
      },
      { SSH_ACCESS_USERNAME: 'corevelos', SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD: '2' },
    )
  },
)

test(
  'SSH grant revocation targets the account stored on the grant',
  { timeout: 60_000 },
  async () => {
    await withWssApp(async ({ app, schema, headers, sshCommands }) => {
      const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      const tokenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
        payload: { label: 'legacy-account', ttlSeconds: 120 },
      })
      assert.equal(tokenRes.statusCode, 201, tokenRes.body)
      const tokenId = tokenRes.json().record.id as string
      const row = await loadSshRow(schema, tokenId)
      assert.equal(row?.username, 'corevelos')

      // Simulate an operator rename after the grant was issued: the marker
      // exists in the old account's home, so revocation must clean that home.
      await schema.db.query(`UPDATE sandbox_ssh_access SET username = 'legacyuser' WHERE id = $1`, [tokenId])
      const before = sshCommands.length
      const revoke = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens/${tokenId}`,
        headers,
      })
      assert.equal(revoke.statusCode, 200, revoke.body)
      const removeCommands = sshCommands.slice(before)
      assert.equal(
        removeCommands.some((command) => command.includes('/home/legacyuser/.ssh/authorized_keys')),
        true,
        'removal command must target the grant row account',
      )
      assert.equal(
        removeCommands.some((command) => command.includes('/home/corevelos/.ssh/authorized_keys')),
        false,
        'must not target the current config account when the row says otherwise',
      )
    }, { SSH_ACCESS_USERNAME: 'corevelos' })
  },
)

test(
  'Expired SSH key grants are released and replaced cleanly with the same public key',
  { timeout: 60_000 },
  async () => {
    await withWssApp(async ({ app, schema, headers, sshCommands }) => {
      const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      const publicKey = generateSshEd25519KeyPair('expire-replace').publicKey
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
        payload: { publicKey, label: 'first', ttlSeconds: 120 },
      })
      assert.equal(first.statusCode, 201, first.body)
      const firstId = first.json().record.id as string
      // Move the grant's expiry into the past; the row is still unrevoked and
      // occupies the active-key unique index until the replacement path clears it.
      await schema.db.query(`UPDATE sandbox_ssh_access SET expires_at = $2 WHERE id = $1`, [firstId, Date.now() - 1000])

      const before = sshCommands.length
      const second = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
        headers,
        payload: { publicKey, label: 'second' },
      })
      assert.equal(second.statusCode, 201, second.body)
      const secondId = second.json().record.id as string
      assert.notEqual(secondId, firstId)
      assert.notEqual((await loadSshRow(schema, firstId))?.revoked_at, null)
      assert.equal((await loadSshRow(schema, secondId))?.revoked_at, null)
      const active = await schema.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM sandbox_ssh_access
          WHERE sandbox_id = $1 AND kind = 'key' AND fingerprint = $2 AND revoked_at IS NULL`,
        [sandboxId, (await loadSshRow(schema, firstId))?.fingerprint],
      )
      assert.equal(active.rows[0]?.n, 1)
      const newCommands = sshCommands.slice(before)
      assert.equal(
        newCommands.some(
          (command) =>
            command.includes(`corevelos-ssh:${firstId}`) &&
            command.includes('/home/corevelos/.ssh/authorized_keys'),
        ),
        true,
        'expired marker is removed before the replacement marker is added',
      )
    }, { SSH_ACCESS_USERNAME: 'corevelos' })
  },
)

test(
  'Concurrent SSH token requests serialize guest provisioning per sandbox',
  { timeout: 60_000 },
  async () => {
    await withWssApp(async ({ app, schema, headers, driver }) => {
      const originalRunCommand = driver.runCommand.bind(driver)
      let active = 0
      let max = 0
      let userEnsures = 0
      driver.runCommand = async (id, options) => {
        if (options.command.includes('corevelos-ssh-user-ensure')) {
          active += 1
          max = Math.max(max, active)
          userEnsures += 1
          await new Promise((resolve) => setTimeout(resolve, 120))
          active -= 1
          return { exitCode: 0, stdout: 'COREVELOS_SSH_USER=1\n', stderr: '' }
        }
        return originalRunCommand(id, options)
      }
      const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      const responses = await Promise.all(
        [1, 2, 3, 4].map((i) =>
          app.inject({
            method: 'POST',
            url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
            headers,
            payload: { label: `concurrent-${i}`, ttlSeconds: 120 },
          }),
        ),
      )
      for (const response of responses) assert.equal(response.statusCode, 201, response.body)
      assert.equal(userEnsures, 4, 'each grant attempts provisioning')
      assert.equal(max, 1, 'provisioning must be serialized by the cross-replica SSH lease')
      const hostKeys = new Set(responses.map((response) => response.json().hostKey))
      assert.equal(hostKeys.size, 1, 'concurrent grants observe one host key')
      const rows = await schema.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM sandbox_ssh_access WHERE sandbox_id = $1 AND revoked_at IS NULL`,
        [sandboxId],
      )
      assert.equal(rows.rows[0]?.n, 4)
      const locks = await schema.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sandbox_ssh_locks`)
      assert.equal(locks.rows[0]?.n, 0, 'lease rows are cleaned up after mutations')
    }, { SSH_ACCESS_USERNAME: 'corevelos' })
  },
)

test(
  'A username switch retires the previous managed account and terminates its sessions',
  { timeout: 60_000 },
  async () => {
    await withWssApp(async ({ app, schema, headers, driver, sshOtherCommands }) => {
      const originalRunCommand = driver.runCommand.bind(driver)
      driver.runCommand = async (id, options) => {
        if (options.command.includes('corevelos-ssh-user-ensure')) {
          return {
            exitCode: 0,
            stdout: 'COREVELOS_SSH_USER=1\nCOREVELOS_SSH_RETIRED_USER=olduser\n',
            stderr: '',
          }
        }
        return originalRunCommand(id, options)
      }
      const sandboxId = await createSandbox(app, headers, { autoPause: true, autoResume: false })
      const token = await app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
        headers,
        payload: { label: 'switch', ttlSeconds: 120 },
      })
      assert.equal(token.statusCode, 201, token.body)
      assert.equal(
        sshOtherCommands.some((command) => command.includes('corevelos-ssh-terminate')),
        true,
        'old-account sessions are terminated when a username switch retires an account',
      )
      const audits = await schema.db.query<{ details: string }>(
        `SELECT details FROM audit_events WHERE resource_id = $1 AND action = 'sandbox.ssh_user.retire'`,
        [sandboxId],
      )
      assert.equal(audits.rows.length, 1)
      assert.deepEqual(JSON.parse(audits.rows[0]!.details), {
        retiredUsername: 'olduser',
        username: 'corevelos',
      })
    }, { SSH_ACCESS_USERNAME: 'corevelos' })
  },
)

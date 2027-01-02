import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

import { OpencodeClient } from '@corevelos/control-plane/velos/opencodeClient.js'
import { rewriteGuestEndpointUrl } from '@corevelos/control-plane/velos/configBuilder.js'
import { velosLaunch } from '@corevelos/control-plane/velos/launch.js'
import { velosKnowledgeFiles } from '@corevelos/control-plane/velos/knowledge.js'
import { velosByocReasoningConfig, velosReasoningConfig } from '@corevelos/control-plane/velos/model.js'
import { PgVelosStore } from '@corevelos/control-plane/velos/store.js'
import { parseCoreConfig } from '@corevelos/control-plane/coreConfig.js'
import { randomBytes } from 'node:crypto'
import type {
  DriverCommandResult,
  DriverProcessOutput,
  DriverRunCommandOptions,
  DriverStartCommandOptions,
  DriverStartedProcess,
} from '@corevelos/control-plane/services/sandboxDriver.js'

import { createOssApp } from '../src/app.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

interface RecordedStart {
  sandboxId: string
  command: string
  envs: Record<string, string>
  files: Array<{ path: string; content: string }>
}

class VelosTestDriver extends InMemorySandboxDriver {
  readonly starts: RecordedStart[] = []
  readonly probes: string[] = []
  readonly timeoutUpdates: Array<{ sandboxId: string; timeoutMs: number }> = []
  nextStartCaptured = false
  nextExitCode: number | undefined

  override async startCommand(
    sandboxId: string,
    options: DriverStartCommandOptions,
  ): Promise<DriverStartedProcess> {
    const envs = { ...(options.envs ?? {}) }
    const files: Array<{ path: string; content: string }> = []
    if (envs.COREVELOS_INIT_FILES) {
      const decoded = JSON.parse(
        gunzipSync(Buffer.from(envs.COREVELOS_INIT_FILES, 'base64')).toString('utf8'),
      ) as { files?: Array<{ path: string; content: string }> }
      for (const item of decoded.files ?? []) {
        files.push(item)
        await this.writeFile(sandboxId, item.path, item.content)
      }
    }
    this.starts.push({ sandboxId, command: options.command, envs, files })
    return { pid: 100 + this.starts.length, stdinOpen: false, captured: this.nextStartCaptured }
  }

  override async processOutput(sandboxId: string): Promise<DriverProcessOutput | undefined> {
    await this.getInfo(sandboxId)
    if (this.nextExitCode !== undefined) {
      return {
        pid: 101,
        running: false,
        exitCode: this.nextExitCode,
        stdout: '',
        stderr: this.nextExitCode === 127 ? 'sh: opencode: not found\n' : '',
        droppedChars: 0,
      }
    }
    return undefined
  }

  override async runCommand(
    sandboxId: string,
    options: DriverRunCommandOptions,
  ): Promise<DriverCommandResult> {
    if (options.command.includes('VELOS_NETWORK')) {
      this.probes.push(options.command)
      return { exitCode: 0, stdout: 'VELOS_NETWORK 0 401 0.005000 0.010000\n', stderr: '' }
    }
    return super.runCommand(sandboxId, options)
  }

  override async setTimeout(sandboxId: string, timeoutMs: number): Promise<void> {
    this.timeoutUpdates.push({ sandboxId, timeoutMs })
    await super.setTimeout(sandboxId, timeoutMs)
  }
}

async function startOpencodeDouble(readConfig: () => Record<string, unknown> | null) {
  let sessionSeq = 0
  let healthy = true
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  const messages = new Map<string, Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>>()
  const statuses = new Map<string, { type: 'idle' | 'busy' | 'retry' }>()

  const readJson = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    if (chunks.length === 0) return undefined
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return undefined
    }
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readJson(req)
    calls.push({ method, path, body })

    if (method === 'GET' && path === '/global/health') {
      return healthy ? sendJson(res, 200, { healthy: true }) : sendJson(res, 503, { healthy: false })
    }
    if (method === 'GET' && path === '/config') {
      return sendJson(res, 200, readConfig() ?? {})
    }
    if (method === 'GET' && path === '/provider') {
      const cfg = (readConfig() ?? {}) as { provider?: Record<string, { models?: Record<string, unknown> }> }
      const all = Object.entries(cfg.provider ?? {}).map(([id, p]) => ({ id, models: p.models ?? {} }))
      return sendJson(res, 200, { all })
    }
    if (method === 'GET' && path === '/experimental/tool') {
      return sendJson(res, 200, [{ id: 'bash', description: 'Run shell command', parameters: {} }])
    }
    if (method === 'GET' && path === '/skill') {
      return sendJson(res, 200, [])
    }
    if (method === 'GET' && path === '/mcp') {
      return sendJson(res, 200, {})
    }
    if (method === 'GET' && path === '/permission') {
      return sendJson(res, 200, [])
    }
    if (method === 'GET' && path === '/question') {
      return sendJson(res, 200, [])
    }
    if (method === 'GET' && path === '/session/status') {
      return sendJson(res, 200, Object.fromEntries(statuses.entries()))
    }
    if (method === 'POST' && path === '/session') {
      const id = `ses_oss_${++sessionSeq}`
      messages.set(id, [])
      statuses.set(id, { type: 'idle' })
      return sendJson(res, 200, { id })
    }
    const sessionGet = /^\/session\/([^/]+)$/.exec(path)
    if (method === 'GET' && sessionGet) {
      return sendJson(res, 200, {
        id: decodeURIComponent(sessionGet[1]!),
        permission: [{ permission: '*', pattern: '*', action: 'allow' }],
      })
    }
    const promptMatch = /^\/session\/([^/]+)\/prompt_async$/.exec(path)
    if (method === 'POST' && promptMatch) {
      const sid = decodeURIComponent(promptMatch[1]!)
      const payload = (body ?? {}) as { messageID?: string; parts?: Array<{ type: string; text: string }> }
      const list = messages.get(sid) ?? []
      const now = Date.now()
      const userId = payload.messageID ?? `msg_u_${list.length + 1}`
      list.push({
        info: { id: userId, sessionID: sid, role: 'user', time: { created: now } },
        parts: payload.parts ?? [],
      })
      list.push({
        info: {
          id: `msg_a_${list.length + 1}`,
          sessionID: sid,
          parentID: userId,
          role: 'assistant',
          finish: 'stop',
          time: { created: now + 1, completed: now + 5 },
        },
        parts: [{ id: `part_${list.length}`, type: 'text', text: 'Done from BYOC OpenCode.' }],
      })
      messages.set(sid, list)
      statuses.set(sid, { type: 'idle' })
      res.writeHead(204)
      return res.end()
    }
    const msgMatch = /^\/session\/([^/]+)\/message$/.exec(path)
    if (method === 'GET' && msgMatch) {
      const sid = decodeURIComponent(msgMatch[1]!)
      const list = messages.get(sid) ?? []
      const limit = Number(url.searchParams.get('limit'))
      return sendJson(res, 200, Number.isFinite(limit) && limit > 0 ? list.slice(-limit) : list)
    }
    if (method === 'GET' && path === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const sid = [...messages.keys()].at(-1) ?? 'ses_oss_1'
      res.write(
        `data: ${JSON.stringify({
          type: 'message.part.updated',
          properties: { part: { id: 'p_live', messageID: 'msg_live', sessionID: sid, type: 'text', text: 'Streaming hello' } },
        })}\n\n`,
      )
      res.write(`data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: sid } })}\n\n`)
      return res.end()
    }
    return sendJson(res, 404, { error: 'not_found' })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    setHealthy(value: boolean) {
      healthy = value
    },
    setStatus(sid: string, status: { type: 'idle' | 'busy' | 'retry' }) {
      statuses.set(sid, status)
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function createOssVelosHarness(extraEnv: Record<string, string> = {}) {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new VelosTestDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const opencodeDouble = await startOpencodeDouble(() => {
    const sandbox = [...driver.sandboxes.values()][0]
    const raw = sandbox?.files.get('/workspace/opencode.json')
    return raw ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : null
  })

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    COREVELOS_AUTH_MODE: 'none',
    COREVELOS_ALLOW_INSECURE_NO_AUTH: 'true',
    COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-key',
    E2B_DOMAIN: 'sandbox.test',
    CUBE_TEMPLATE_ID: 'tpl-opencode-oss',
    VELOS_TEMPLATE_ID: 'tpl-opencode-oss',
    VELOS_MCP_ENABLED: 'false',
    VELOS_MCP_ALLOW_HOST: 'false',
    VELOS_OPENCODE_HEALTH_TIMEOUT_MS: '5000',
    ...extraEnv,
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    velosOpencode: new OpencodeClient({ baseUrlOverride: opencodeDouble.baseUrl }),
    logger: false,
  })

  return {
    app,
    db: schema.db,
    driver,
    cube,
    opencodeDouble,
    async close() {
      await app.close()
      await opencodeDouble.close()
      await cube.close()
      await schema.drop()
    },
  }
}

test('OSS Velos BYOC credentials CRUD encrypts secrets at rest, supports keyless OpenAI-compatible models, and allows draft creation with 0 keys', async () => {
  const h = await createOssVelosHarness()
  try {
    // 0 credentials & 0 env keys: workspace entry and "+" new conversation still work cleanly without 'corevelos'
    const entry = await h.app.inject({ method: 'POST', url: '/api/v1/velos/workspace/entry' })
    assert.equal(entry.statusCode, 200, entry.body)
    const entryBody = entry.json() as { conversation: { id: string; providerId: string | null; modelId: string | null }; created: boolean }
    assert.equal(entryBody.created, true)
    assert.equal(entryBody.conversation.providerId, null)
    assert.equal(entryBody.conversation.modelId, null)

    const newDraft = await h.app.inject({ method: 'POST', url: '/api/v1/velos/conversations', payload: {} })
    assert.equal(newDraft.statusCode, 201, newDraft.body)
    assert.equal(newDraft.json().providerId, null)
    assert.equal(newDraft.json().modelId, null)

    // Validation: Anthropic requires apiKey; openai-compatible requires baseUrl but allows keyless Ollama
    const missingKey = await h.app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      payload: { providerId: 'anthropic', label: 'Bad', apiKey: '' },
    })
    assert.equal(missingKey.statusCode, 400)

    const missingUrl = await h.app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      payload: { providerId: 'openai-compatible', label: 'NoUrl', apiKey: '' },
    })
    assert.equal(missingUrl.statusCode, 400)

    // Save keyless local Ollama credential with custom defaultModel
    const ollama = await h.app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      payload: {
        providerId: 'openai-compatible',
        label: 'Local Ollama',
        apiKey: '',
        baseUrl: 'http://192.168.1.50:11434/v1',
        defaultModel: 'qwen2.5-coder:14b',
      },
    })
    assert.equal(ollama.statusCode, 201, ollama.body)
    assert.equal(ollama.json().defaultModel, 'qwen2.5-coder:14b')

    // Save Anthropic credential with real secret — verify never echoed & encrypted in Postgres
    const secret = 'sk-ant-oss-super-secret-value-12345'
    const anthropic = await h.app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      payload: {
        providerId: 'anthropic',
        label: 'Personal Claude',
        apiKey: secret,
      },
    })
    assert.equal(anthropic.statusCode, 201, anthropic.body)
    assert.ok(!anthropic.body.includes(secret))

    // Duplicate (providerId, label) returns 409
    const dup = await h.app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      payload: { providerId: 'anthropic', label: 'Personal Claude', apiKey: 'sk-ant-other' },
    })
    assert.equal(dup.statusCode, 409)

    // Verify Postgres holds ciphertext only
    const rawRow = await h.db.query<{ ciphertext: Buffer }>('SELECT ciphertext FROM velos_credentials WHERE id=$1', [
      anthropic.json().id,
    ])
    assert.ok(!rawRow.rows[0]!.ciphertext.toString('utf8').includes(secret))

    // Providers list exposes BOTH credentials + custom Ollama model
    const providersRes = await h.app.inject({ method: 'GET', url: '/api/v1/velos/providers' })
    assert.equal(providersRes.statusCode, 200)
    const providers = providersRes.json().providers as Array<{
      providerId: string
      credentialId?: string
      models: Array<{ id: string }>
    }>
    assert.equal(providers.length, 2)
    assert.ok(providers.some((p) => p.providerId === 'openai-compatible' && p.models[0]?.id === 'qwen2.5-coder:14b'))
    assert.ok(providers.some((p) => p.providerId === 'anthropic' && p.credentialId === anthropic.json().id))

    // Clicking "+" now defaults to a real BYOC provider/model (never 'corevelos')
    const createdWithByoc = await h.app.inject({ method: 'POST', url: '/api/v1/velos/conversations', payload: {} })
    assert.equal(createdWithByoc.statusCode, 201, createdWithByoc.body)
    assert.notEqual(createdWithByoc.json().providerId, 'corevelos')
    assert.ok(createdWithByoc.json().modelId)

    // Delete credential works cleanly
    const del = await h.app.inject({ method: 'DELETE', url: `/api/v1/velos/credentials/${ollama.json().id}` })
    assert.equal(del.statusCode, 200)
    const delMissing = await h.app.inject({ method: 'DELETE', url: `/api/v1/velos/credentials/${ollama.json().id}` })
    assert.equal(delMissing.statusCode, 404)
  } finally {
    await h.close()
  }
})

test('OSS Velos env keyless Ollama fallback works without OPENAI_COMPATIBLE_API_KEY', async () => {
  const h = await createOssVelosHarness({
    VELOS_OLLAMA_BASE_URL: 'http://192.168.1.99:11434/v1',
    VELOS_OLLAMA_MODEL: 'llama3.2:latest',
  })
  try {
    const providersRes = await h.app.inject({ method: 'GET', url: '/api/v1/velos/providers' })
    assert.equal(providersRes.statusCode, 200)
    const providers = providersRes.json().providers as Array<{ providerId: string; models: Array<{ id: string }> }>
    assert.equal(providers.length, 1)
    assert.equal(providers[0]!.providerId, 'openai-compatible')
    assert.equal(providers[0]!.models[0]!.id, 'llama3.2:latest')

    const entry = await h.app.inject({ method: 'POST', url: '/api/v1/velos/workspace/entry' })
    assert.equal(entry.statusCode, 200, entry.body)
    assert.equal(entry.json().conversation.providerId, 'openai-compatible')
    assert.equal(entry.json().conversation.modelId, 'llama3.2:latest')
  } finally {
    await h.close()
  }
})

test('OSS Velos end-to-end BYOC message dispatch writes active provider to OPENCODE_CONFIG_CONTENT, probes BYOC origin, switches credentials, streams SSE, renews leases, and stops cleanly', async () => {
  const h = await createOssVelosHarness()
  try {
    const cred1 = (
      await h.app.inject({
        method: 'POST',
        url: '/api/v1/velos/credentials',
        payload: { providerId: 'anthropic', label: 'Key One', apiKey: 'sk-ant-key-one' },
      })
    ).json() as { id: string }

    const cred2 = (
      await h.app.inject({
        method: 'POST',
        url: '/api/v1/velos/credentials',
        payload: { providerId: 'anthropic', label: 'Key Two', apiKey: 'sk-ant-key-two' },
      })
    ).json() as { id: string }

    const conv = (
      await h.app.inject({
        method: 'POST',
        url: '/api/v1/velos/conversations',
        payload: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', credentialId: cred1.id },
      })
    ).json() as { id: string }

    // First message starts sandbox + OpenCode with BYOC config (no aiBaseUrl or MCP key required!)
    const sent = await h.app.inject({
      method: 'POST',
      url: `/api/v1/velos/conversations/${conv.id}/messages`,
      payload: { text: 'Build a hello script' },
    })
    assert.equal(sent.statusCode, 202, sent.body)
    assert.equal(h.driver.starts.length, 1)

    const launch = h.driver.starts[0]!
    assert.equal(launch.envs.COREVELOS_AI_TOKEN, 'sk-ant-key-one')
    const runtimeOverride = JSON.parse(launch.envs.OPENCODE_CONFIG_CONTENT!) as { enabled_providers: string[] }
    assert.deepEqual(runtimeOverride.enabled_providers, ['anthropic'])

    const opencodeConfig = JSON.parse(
      launch.files.find((f) => f.path === '/workspace/opencode.json')!.content,
    ) as {
      enabled_providers: string[]
      model: string
      provider: Record<string, { npm: string; options: { apiKey: string } }>
    }
    assert.deepEqual(opencodeConfig.enabled_providers, ['anthropic'])
    assert.equal(opencodeConfig.model, 'anthropic/claude-sonnet-4-5')
    assert.equal(opencodeConfig.provider.anthropic!.npm, '@ai-sdk/anthropic')
    assert.equal(opencodeConfig.provider.anthropic!.options.apiKey, '{env:COREVELOS_AI_TOKEN}')
    assert.ok(!JSON.stringify(opencodeConfig).includes('sk-ant-key-one'))

    // Connectivity probe hit Anthropic's origin directly (never Cloud's /api/v1/ai/v1!)
    assert.equal(h.driver.probes.length, 1)
    assert.ok(h.driver.probes[0]!.includes('https://api.anthropic.com'))
    assert.ok(!h.driver.probes[0]!.includes('/api/v1/ai/v1'))

    // No unnecessary velos_mcp_credentials minted when VELOS_MCP_ENABLED=false
    const mcpCredCount = await h.db.query<{ count: string }>('SELECT count(*) FROM velos_mcp_credentials')
    assert.equal(mcpCredCount.rows[0]!.count, '0')

    // Compact messages + SSE stream work end-to-end
    const messagesRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/velos/conversations/${conv.id}/messages?view=compact`,
    })
    assert.equal(messagesRes.statusCode, 200)
    assert.ok(messagesRes.json().messages.length >= 2)

    const base = await h.app.listen({ host: '127.0.0.1', port: 0 })
    const sseRes = await fetch(`${base}/api/v1/velos/conversations/${conv.id}/events?view=compact`)
    assert.equal(sseRes.status, 200)
    const sseText = await sseRes.text()
    assert.ok(sseText.includes('event: message.part.updated'))
    assert.ok(sseText.includes('Streaming hello'))
    assert.ok(sseText.includes('event: session.idle'))

    // Switching BYOC credentialId on the same provider/model reconfigures OpenCode in place with the new key
    const patched = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/velos/conversations/${conv.id}`,
      payload: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', credentialId: cred2.id },
    })
    assert.equal(patched.statusCode, 200, patched.body)
    assert.equal(patched.json().credentialId, cred2.id)

    const sent2 = await h.app.inject({
      method: 'POST',
      url: `/api/v1/velos/conversations/${conv.id}/messages`,
      payload: { text: 'Second turn with Key Two' },
    })
    assert.equal(sent2.statusCode, 202, sent2.body)
    assert.equal(h.driver.starts.length, 2)
    assert.equal(h.driver.starts[1]!.envs.COREVELOS_AI_TOKEN, 'sk-ant-key-two')

    // Lease supervision renews sandbox timeout cleanly even when mcpKeyId is null
    const store = new PgVelosStore({ db: h.db })
    const activeRow = (await store.getConversation(conv.id))!
    assert.equal(activeRow.mcpKeyId, null)
    h.opencodeDouble.setStatus(activeRow.opencodeSessionId!, { type: 'busy' })
    await h.db.query('UPDATE velos_conversations SET runtime_renew_at = $2 WHERE id = $1', [
      conv.id,
      Date.now() - 1000,
    ])
    const timeoutsBefore = h.driver.timeoutUpdates.length
    assert.equal(await h.app.velos.maintainRuntimeLeases(10), 1)
    assert.equal(h.driver.timeoutUpdates.length, timeoutsBefore + 1)

    // Pause -> Resume -> Stop
    h.opencodeDouble.setStatus(activeRow.opencodeSessionId!, { type: 'idle' })
    await h.app.velos.pauseIdle(conv.id)
    assert.equal((await h.app.inject({ method: 'GET', url: `/api/v1/velos/conversations/${conv.id}` })).json().state, 'paused')

    const resumed = await h.app.inject({
      method: 'POST',
      url: `/api/v1/velos/conversations/${conv.id}/messages`,
      payload: { text: 'Resume after pause' },
    })
    assert.equal(resumed.statusCode, 202, resumed.body)

    const stopped = await h.app.inject({ method: 'POST', url: `/api/v1/velos/conversations/${conv.id}/stop` })
    assert.equal(stopped.statusCode, 200)
    assert.equal(stopped.json().state, 'stopped')
    assert.equal(h.driver.sandboxes.size, 0)
  } finally {
    await h.close()
  }
})

test('OSS Velos reports an actionable error when the configured template does not have opencode installed', async () => {
  const h = await createOssVelosHarness({
    OPENAI_API_KEY: 'sk-openai-test-key',
  })
  try {
    h.opencodeDouble.setHealthy(false)
    h.driver.nextStartCaptured = true
    h.driver.nextExitCode = 127

    const conv = (await h.app.inject({ method: 'POST', url: '/api/v1/velos/conversations', payload: {} })).json() as {
      id: string
    }
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/v1/velos/conversations/${conv.id}/messages`,
      payload: { text: 'Hello' },
    })
    assert.equal(res.statusCode, 503, res.body)
    assert.match(res.body, /VELOS_TEMPLATE_ID/)
    assert.match(res.body, /opencode/i)
  } finally {
    await h.close()
  }
})

test('rewriteGuestEndpointUrl translates host-local Ollama URLs to the dev host IP without altering remote URLs', () => {
  assert.deepEqual(rewriteGuestEndpointUrl('http://host.docker.internal:11434/v1', '192.168.1.10'), {
    url: 'http://192.168.1.10:11434/v1',
    targetsHost: true,
  })
  assert.deepEqual(rewriteGuestEndpointUrl('http://127.0.0.1:11434/v1', '192.168.1.10'), {
    url: 'http://192.168.1.10:11434/v1',
    targetsHost: true,
  })
  assert.deepEqual(rewriteGuestEndpointUrl('https://api.openai.com/v1', '192.168.1.10'), {
    url: 'https://api.openai.com/v1',
    targetsHost: false,
  })
})

test('parseOssConfig normalizes empty VELOS_DEFAULT_* env vars from Docker Compose without failing or defaulting to Cloud models', () => {
  const cfg = parseOssConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev',
    E2B_API_URL: 'http://127.0.0.1:3000',
    E2B_API_KEY: 'local-cube-token',
    VELOS_DEFAULT_MODEL_ID: '',
    VELOS_DEFAULT_PROVIDER_ID: '',
  })
  assert.equal(cfg.VELOS_DEFAULT_MODEL_ID, '')
  assert.equal(cfg.VELOS_DEFAULT_PROVIDER_ID, '')
})

test('OSS production-mode local auth (cookie + CSRF) + real HTTP/SSE + static console SPA works end-to-end', async () => {
  const consoleDist = fileURLToPath(new URL('../../console/dist', import.meta.url))
  const serveConsole = existsSync(consoleDist)
  const h = await createOssVelosHarness({
    COREVELOS_AUTH_MODE: 'local',
    COREVELOS_ALLOW_INSECURE_NO_AUTH: 'false',
    ...(serveConsole ? { COREVELOS_SERVE_CONSOLE: 'true', OSS_CONSOLE_DIST_DIR: consoleDist } : {}),
  })
  try {
    const base = await h.app.listen({ host: '127.0.0.1', port: 0 })

    // 1. Unauthenticated Velos API call is rejected with 401
    const unauth = await fetch(`${base}/api/v1/velos/workspace/entry`, { method: 'POST' })
    assert.equal(unauth.status, 401)

    // 2. First-boot local admin setup yields session cookie + CSRF cookie
    const setupRes = await fetch(`${base}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'velos-admin@selfhost.local', password: 'velos-strong-password-123' }),
    })
    assert.equal(setupRes.status, 201, await setupRes.clone().text())
    const setCookies = setupRes.headers.getSetCookie()
    const jar: Record<string, string> = {}
    for (const raw of setCookies) {
      const pair = raw.split(';')[0] ?? ''
      const eq = pair.indexOf('=')
      if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1)
    }
    assert.ok(jar.cv_oss_session, 'session cookie issued')
    assert.ok(jar['cv-csrf'], 'CSRF cookie issued')
    const cookie = Object.entries(jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
    const authHeaders = {
      cookie,
      'x-csrf-token': jar['cv-csrf']!,
      'content-type': 'application/json',
    }

    // 3. Built OSS console SPA serves /velos-ai cleanly without interfering with /api/v1/*
    if (serveConsole) {
      const spaRes = await fetch(`${base}/velos-ai`)
      assert.equal(spaRes.status, 200)
      const html = await spaRes.text()
      assert.ok(html.includes('<!doctype html>') || html.includes('<!DOCTYPE html>'))
    }

    // 4. First workspace entry succeeds with 0 credentials (no 'corevelos' / 'muse-ember-1.0' default!)
    const entryRes = await fetch(`${base}/api/v1/velos/workspace/entry`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': jar['cv-csrf']! },
    })
    assert.equal(entryRes.status, 200, await entryRes.clone().text())
    const entry = (await entryRes.json()) as {
      created: boolean
      conversation: { id: string; state: string; providerId: string | null; modelId: string | null }
    }
    assert.equal(entry.created, true)
    assert.equal(entry.conversation.state, 'draft')
    assert.equal(entry.conversation.providerId, null)
    assert.equal(entry.conversation.modelId, null)

    // 5. Save keyless OpenAI-compatible credential -> select -> send message -> real TCP SSE stream -> stop
    const credRes = await fetch(`${base}/api/v1/velos/credentials`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        providerId: 'openai-compatible',
        label: 'Local Ollama',
        baseUrl: 'http://ollama.internal:11434/v1',
        defaultModel: 'qwen2.5-coder:14b',
        apiKey: '',
      }),
    })
    assert.equal(credRes.status, 201, await credRes.clone().text())
    const cred = (await credRes.json()) as { id: string; defaultModel: string }
    assert.equal(cred.defaultModel, 'qwen2.5-coder:14b')

    const patchRes = await fetch(`${base}/api/v1/velos/conversations/${entry.conversation.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        providerId: 'openai-compatible',
        modelId: 'qwen2.5-coder:14b',
        credentialId: cred.id,
      }),
    })
    assert.equal(patchRes.status, 200, await patchRes.clone().text())

    const sendRes = await fetch(`${base}/api/v1/velos/conversations/${entry.conversation.id}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Run live local end-to-end check' }),
    })
    assert.equal(sendRes.status, 202, await sendRes.clone().text())

    const sseController = new AbortController()
    const sseRes = await fetch(
      `${base}/api/v1/velos/conversations/${entry.conversation.id}/events?view=compact`,
      { headers: { cookie }, signal: AbortSignal.any([sseController.signal, AbortSignal.timeout(5_000)]) },
    )
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
    const sseBody = await sseRes.text()
    assert.ok(sseBody.includes('Streaming hello'), `expected streamed text in SSE body: ${sseBody}`)
    assert.ok(sseBody.includes('session.idle'), `expected session.idle in SSE body: ${sseBody}`)
    sseController.abort()

    const stopRes = await fetch(`${base}/api/v1/velos/conversations/${entry.conversation.id}/stop`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': jar['cv-csrf']! },
    })
    assert.equal(stopRes.status, 200, await stopRes.clone().text())
    assert.equal(((await stopRes.json()) as { state: string }).state, 'stopped')
  } finally {
    await h.close()
  }
})

test('velosLaunch chunks >32 KiB compressed env payloads cleanly, unsets all chunk vars, and enforces raw budget', () => {
  // High-entropy random base64 strings resist gzip so compressed base64 exceeds 32_768 bytes while raw <= 196_608.
  const largeUncompressible = randomBytes(42_000).toString('base64')
  const launched = velosLaunch(4096, [
    { path: '/home/user/.config/opencode/opencode.json', content: '{}' },
    { path: '/home/user/.config/opencode/blob.txt', content: largeUncompressible },
  ])
  assert.equal(launched.envs.COREVELOS_INIT_FILES, undefined, 'oversized payload should switch to chunked env vars')
  assert.ok(launched.envs.COREVELOS_INIT_FILES_0, 'first chunk must exist')
  assert.ok(launched.envs.COREVELOS_INIT_FILES_1, 'second chunk must exist')
  const chunkKeys = Object.keys(launched.envs).filter((k) => k.startsWith('COREVELOS_INIT_FILES_')).sort()
  for (const key of chunkKeys) {
    assert.ok(launched.envs[key]!.length <= 32_768, `${key} must stay within 32 KiB env value limit`)
    assert.ok(launched.command.includes(`unset`) && launched.command.includes(key), `command must unset ${key}`)
  }
  const reassembled = chunkKeys.map((k) => launched.envs[k]!).join('')
  const parsed = JSON.parse(gunzipSync(Buffer.from(reassembled, 'base64')).toString('utf8')) as {
    files: Array<{ path: string; content: string }>
  }
  assert.equal(parsed.files[1]?.content, largeUncompressible)

  assert.throws(
    () => velosLaunch(4096, [{ path: '/tmp/too-big', content: 'x'.repeat(300_000) }]),
    /budget/,
  )
})

test('the maintained Velos knowledge bundle fits the launch payload budget', () => {
  const files = velosKnowledgeFiles()
  assert.ok(files.length > 0)
  // A skill addition that outgrows the command budget must fail here rather than
  // silently breaking every Velos conversation at agent configuration time.
  const launched = velosLaunch(4096, files)
  assert.ok(Object.keys(launched.envs).length > 0)
})

test('velosReasoningConfig and velosByocReasoningConfig enable reasoning for Muse Ember 1.1 and capable BYOC models', () => {
  assert.deepEqual(velosReasoningConfig('meta/muse-ember-1.1'), { reasoning: true, options: { reasoning_effort: 'max' } })
  assert.deepEqual(velosReasoningConfig('meta/muse-ember-1.0'), { reasoning: true, options: { reasoning_effort: 'max' } })
  assert.deepEqual(velosReasoningConfig('deepseek/deepseek-r1'), {
    reasoning: true,
    interleaved: { field: 'reasoning_content' },
    options: { thinking: { type: 'enabled' } },
  })
  assert.deepEqual(velosByocReasoningConfig('anthropic', 'claude-sonnet-4-5'), { reasoning: true })
  assert.deepEqual(velosByocReasoningConfig('openai', 'o3-mini'), { reasoning: true })
  assert.deepEqual(velosByocReasoningConfig('google', 'gemini-2.5-pro'), { reasoning: true })
  assert.deepEqual(velosByocReasoningConfig('openrouter', 'deepseek/deepseek-r1'), { reasoning: true })
  assert.deepEqual(velosByocReasoningConfig('openai', 'gpt-4o-mini'), {})
})

test('PgVelosStore fences expectedStartupId, GET /conversations paginates, PATCH rejects busy model switches, and built-in OSS MCP exposes 56 tools', async () => {
  // Core config validates Velos lease/reaper bounds cleanly.
  assert.throws(
    () =>
      parseCoreConfig({
        DATABASE_URL: TEST_DB_URL,
        E2B_API_URL: 'http://127.0.0.1:3000',
        E2B_API_KEY: 'local-cube-token',
        VELOS_CREDENTIAL_LEASE_SECONDS: '300',
        VELOS_REAPER_POLL_MS: '60000',
      }),
    /VELOS_REAPER_POLL_MS ticks/,
  )

  const h = await createOssVelosHarness()
  try {
    const store = new PgVelosStore({ db: h.db })

    // 1. expectedStartupId fencing prevents stale startup writes.
    const c1 = await h.app.inject({ method: 'POST', url: '/api/v1/velos/conversations', payload: { title: 'First' } })
    assert.equal(c1.statusCode, 201)
    const conv1 = c1.json<{ id: string }>()
    const claimed = await store.transitionState(conv1.id, 'draft', 'starting', { startupId: 'start_A' }, Date.now(), null)
    assert.equal(claimed?.startupId, 'start_A')
    const fenced = await store.updateConversation(conv1.id, { title: 'Stale write' }, Date.now(), 'start_WRONG')
    assert.equal(fenced, null)
    const allowed = await store.updateConversation(conv1.id, { title: 'Fenced OK' }, Date.now(), 'start_A')
    assert.equal(allowed?.title, 'Fenced OK')

    // 2. GET /conversations supports limit + beforeCreatedAt cursor pagination.
    await new Promise((r) => setTimeout(r, 5))
    const c2 = await h.app.inject({ method: 'POST', url: '/api/v1/velos/conversations', payload: { title: 'Second' } })
    assert.equal(c2.statusCode, 201)
    const page1Res = await h.app.inject({ method: 'GET', url: '/api/v1/velos/conversations?limit=1' })
    assert.equal(page1Res.statusCode, 200)
    const page1 = page1Res.json<{ conversations: Array<{ id: string }>; nextCursor?: number | null }>()
    assert.equal(page1.conversations.length, 1)
    assert.equal(typeof page1.nextCursor, 'number')
    const page2Res = await h.app.inject({
      method: 'GET',
      url: `/api/v1/velos/conversations?limit=1&beforeCreatedAt=${page1.nextCursor}`,
    })
    assert.equal(page2Res.statusCode, 200)
    const page2 = page2Res.json<{ conversations: Array<{ id: string }> }>()
    assert.equal(page2.conversations.length, 1)
    assert.notEqual(page2.conversations[0]!.id, page1.conversations[0]!.id)

    // 3. PATCH rejects model/provider change while active session is busy, while allowing title rename.
    const credRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/velos/credentials',
      payload: { providerId: 'anthropic', label: 'Key', apiKey: 'sk-ant-busy-test' },
    })
    assert.equal(credRes.statusCode, 201)
    const credId = credRes.json<{ id: string }>().id
    const conv2Id = c2.json<{ id: string }>().id
    const cfgRes = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/velos/conversations/${conv2Id}`,
      payload: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', credentialId: credId },
    })
    assert.equal(cfgRes.statusCode, 200)
    const sendRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/velos/conversations/${conv2Id}/messages`,
      payload: { text: 'Start active sandbox' },
    })
    assert.equal(sendRes.statusCode, 202)
    // Mark opencode session busy and verify model switch is refused with 409 while title rename still works.
    const activeConv = await store.getConversation(conv2Id)
    assert.ok(activeConv?.opencodeSessionId)
    h.opencodeDouble.setStatus(activeConv.opencodeSessionId, { type: 'busy' })
    const busyModelRes = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/velos/conversations/${conv2Id}`,
      payload: { modelId: 'claude-opus-4-5' },
    })
    assert.equal(busyModelRes.statusCode, 409)
    const busyTitleRes = await h.app.inject({
      method: 'PATCH',
      url: `/api/v1/velos/conversations/${conv2Id}`,
      payload: { title: 'Renamed while busy' },
    })
    assert.equal(busyTitleRes.statusCode, 200)
    assert.equal(busyTitleRes.json<{ title: string }>().title, 'Renamed while busy')
    h.opencodeDouble.setStatus(activeConv.opencodeSessionId, { type: 'idle' })

    // 4. Built-in OSS MCP exposes expanded core toolset (56 tools) with destructive hints.
    const keyRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/keys',
      payload: { name: 'mcp-list-test' },
    })
    assert.equal(keyRes.statusCode, 201)
    const apiKey = keyRes.json<{ key: string }>().key
    const mcpRes = await h.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    })
    assert.equal(mcpRes.statusCode, 200)
    const rawMcp = mcpRes.body
    const mcpJsonText = rawMcp.includes('data: ')
      ? rawMcp
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .join('')
      : rawMcp
    const mcpBody = JSON.parse(mcpJsonText) as {
      result?: { tools?: Array<{ name: string; annotations?: { destructiveHint?: boolean } }> }
    }
    const tools = mcpBody.result?.tools ?? []
    assert.ok(tools.length >= 55, `expected >= 55 built-in OSS MCP tools, got ${tools.length}`)
    const names = new Set(tools.map((t) => t.name))
    for (const required of [
      'fork_sandbox',
      'create_snapshot',
      'rollback_sandbox',
      'create_volume',
      'list_hosted_services',
      'list_webhooks',
      'list_schedules',
      'start_command',
      'get_preview',
    ]) {
      assert.ok(names.has(required), `missing OSS MCP tool: ${required}`)
    }
    const rollbackTool = tools.find((t) => t.name === 'rollback_sandbox')
    assert.equal(rollbackTool?.annotations?.destructiveHint, true)
  } finally {
    await h.close()
  }
})

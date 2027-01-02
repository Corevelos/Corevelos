/**
 * Real execution tests for the Codex and OpenCode harness adapters in the
 * in-sandbox Agent Runtime (`corevelos-agent`).
 *
 * Uses fake CLI binaries with the same argv/env/file contracts as the real
 * Codex CLI 0.180 and OpenCode 1.19 so the tests stay hermetic while covering:
 *  - Codex `CODEX_API_KEY` fallback from `OPENAI_API_KEY`
 *  - Codex `OPENAI_BASE_URL` translated to the `--config openai_base_url=...` override
 *  - Codex transient retry `error` events cleared by `turn.completed`
 *  - Codex `codex exec resume <sessionId> <prompt>` session continuation
 *  - OpenCode JSON event parsing (session, tool_result, text)
 *  - OpenCode gateway config (`OPENCODE_CONFIG_CONTENT` + model discovery)
 *  - OpenCode nested `error.data.message` extraction
 *  - OpenCode `--session <id>` resume
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { AGENT_RUNTIME_SOURCE } from '@corevelos/control-plane'

const API_KEY = 'test-agent-key-0123456789'
const CODEX_SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const OPENCODE_SESSION_ID = 'ses_fake_opencode'
const PROVIDER_BASE_URL_PATH = '/v1'

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('codex-cli 0.0.0-test\\n')
  process.exit(0)
}
if (args.includes('--help')) {
  process.stdout.write('--skip-git-repo-check\\n--dangerously-bypass-approvals-and-sandbox\\n')
  process.exit(0)
}
fs.appendFileSync(process.env.FAKE_HARNESS_LOG, JSON.stringify({
  harness: 'codex',
  args,
  env: {
    CODEX_API_KEY: process.env.CODEX_API_KEY ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL ?? null,
  },
}) + '\\n')
const resume = args[1] === 'resume'
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
emit({ type: 'thread.started', thread_id: '${CODEX_SESSION_ID}' })
emit({ type: 'turn.started' })
if (!resume) {
  // Real Codex emits transient retry errors before falling back to HTTPS.
  emit({ type: 'error', message: 'Reconnecting... 5/5 (unexpected status 401)' })
}
emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: resume ? 'codex resumed' : 'codex says hi' } })
emit({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } })
`

const FAKE_OPENCODE = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('0.0.0-test\\n')
  process.exit(0)
}
fs.appendFileSync(process.env.FAKE_HARNESS_LOG, JSON.stringify({
  harness: 'opencode',
  args,
  env: {
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
  },
}) + '\\n')
const prompt = args[args.length - 1] ?? ''
const sidIndex = args.indexOf('--session')
const resume = sidIndex !== -1
const sessionId = resume ? args[sidIndex + 1] : '${OPENCODE_SESSION_ID}'
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
if (prompt.includes('ERR')) {
  emit({ type: 'error', sessionID: sessionId, error: { name: 'APIError', data: { message: 'bad credentials from provider' } } })
  process.exit(1)
}
emit({ type: 'step_start', sessionID: sessionId, part: { type: 'step-start' } })
if (!resume) {
  emit({
    type: 'tool_use',
    sessionID: sessionId,
    part: {
      type: 'tool',
      tool: 'bash',
      callID: 'call_1',
      state: { status: 'completed', input: { command: 'echo ok' }, output: 'ok\\n' },
    },
  })
}
emit({
  type: 'text',
  sessionID: sessionId,
  part: { type: 'text', text: resume ? 'opencode resumed' : 'opencode says hi' },
})
emit({ type: 'step_finish', sessionID: sessionId, part: { type: 'step-finish', reason: 'stop' } })
`

const FAKE_PI = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('0.80.3\\n')
  process.exit(0)
}
const configDir = process.env.PI_CODING_AGENT_DIR ?? ''
let modelsJson = null
try { modelsJson = JSON.parse(fs.readFileSync(configDir + '/models.json', 'utf8')) } catch {}
fs.appendFileSync(process.env.FAKE_HARNESS_LOG, JSON.stringify({
  harness: 'pi',
  args,
  env: {
    PI_CODING_AGENT_DIR: configDir || null,
    PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR ?? null,
    COREVELOS_AI_API_KEY: process.env.COREVELOS_AI_API_KEY ?? null,
  },
  modelsJson,
}) + '\\n')
const prompt = args[args.length - 1] ?? ''
const sidIndex = args.indexOf('--session-id')
const sessionId = sidIndex !== -1 ? args[sidIndex + 1] : 'pi-generated-session'
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
emit({ type: 'session', version: 3, id: sessionId, cwd: '/workspace' })
emit({ type: 'agent_start' })
if (prompt.includes('PIERR')) {
  emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'pi auth failed' } })
  emit({ type: 'agent_end', messages: [] })
  process.exit(0)
}
emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: prompt.includes('second pi turn') ? 'pi resumed' : 'pi says hi' } })
if (prompt.includes('PITOOL')) {
  emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', toolCall: { type: 'toolCall', id: 'call_pi_1', name: 'bash', arguments: { command: 'echo ok' } } } })
  emit({ type: 'tool_execution_end', toolCallId: 'call_pi_1', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok\\n' }] }, isError: false })
}
emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } })
emit({ type: 'agent_end', messages: [] })
`

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('could not allocate a port')
  }
  const port = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  throw new Error(`timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`)
}

test('codex, opencode and pi adapters translate env, resume sessions, normalize events and surface nested errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-agent-adapters-test-'))
  const home = join(dir, 'home')
  const binDir = join(dir, 'bin')
  const stateDir = join(dir, 'state')
  const runtimePath = join(dir, 'runtime.py')
  const logPath = join(dir, 'harness.log')
  const port = await freePort()
  let child: ChildProcess | null = null
  const modelsServer = createHttpServer((req, res) => {
    if ((req.url ?? '').endsWith('/models')) {
      // Cloudflare's edge rejects Python's default urllib User-Agent (1010).
      assert.equal(req.headers['user-agent'], 'corevelos-agent/1.0')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'mock-model', context_length: 131072, max_output_tokens: 16384 }],
        }),
      )
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not found"}')
  })
  await new Promise<void>((resolve) => modelsServer.listen(0, '127.0.0.1', () => resolve()))
  const address = modelsServer.address()
  if (address === null || typeof address === 'string') throw new Error('models server failed to bind')
  const providerBaseUrl = `http://127.0.0.1:${address.port}${PROVIDER_BASE_URL_PATH}`

  try {
    writeFileSync(runtimePath, AGENT_RUNTIME_SOURCE)
    mkdirSync(binDir, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(binDir, 'codex'), FAKE_CODEX)
    writeFileSync(join(binDir, 'opencode'), FAKE_OPENCODE)
    writeFileSync(join(binDir, 'pi'), FAKE_PI)
    chmodSync(join(binDir, 'codex'), 0o755)
    chmodSync(join(binDir, 'opencode'), 0o755)
    chmodSync(join(binDir, 'pi'), 0o755)

    child = spawn(
      'python3',
      ['-I', runtimePath, '--port', String(port), '--bind', '127.0.0.1', '--state-dir', stateDir],
      {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          HOME: home,
          COREVELOS_AGENT_KEY: API_KEY,
          COREVELOS_AGENT_INSTANCE: 'test-instance',
          FAKE_HARNESS_LOG: logPath,
          // Codex credential env as injected by the credential catalogue.
          OPENAI_BASE_URL: providerBaseUrl,
          OPENAI_API_KEY: 'sk-test-codex-key',
          // OpenCode gateway env as injected by corevelos-ai-key.
          COREVELOS_AI_BASE_URL: providerBaseUrl,
          COREVELOS_AI_API_KEY: 'cv_test_gateway_key',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )

    const base = `http://127.0.0.1:${port}`
    const headers = { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' }
    const api = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await response.text()
      return { status: response.status, json: (text.length > 0 ? JSON.parse(text) : null) as T }
    }

    const capabilities = await waitFor(async () => {
      try {
        const res = await api<Record<string, any>>('GET', '/v1/capabilities')
        return res.status === 200 ? res.json : null
      } catch {
        return null
      }
    }, 15_000, 'runtime capabilities')
    const harnesses = capabilities.harnesses as Array<Record<string, any>>
    assert.equal(harnesses.find((h) => h.id === 'codex')?.available, true)
    assert.equal(harnesses.find((h) => h.id === 'opencode')?.available, true)

    const settle = async (promptId: string) =>
      waitFor(async () => {
        const res = await api<Record<string, any>>('GET', `/v1/prompts/${promptId}`)
        const status = res.json.status
        return status !== 'queued' && status !== 'running' ? res.json : null
      }, 15_000, `prompt ${promptId} settlement`)

    // ── Codex: first turn + transient retry error ignored ────────────────────
    const codexFirst = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'hello codex',
      harness: 'codex',
      timeoutSeconds: 20,
    })
    assert.equal(codexFirst.status, 202)
    const codexFirstSettled = await settle(String(codexFirst.json.id))
    assert.equal(codexFirstSettled.status, 'completed')
    assert.equal(codexFirstSettled.summary, 'codex says hi')
    assert.equal(codexFirstSettled.exitCode, 0)
    const codexConversationId = String(codexFirst.json.conversationId)

    // ── Codex: resume keeps the session id ──────────────────────────────────
    const codexSecond = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'second turn',
      harness: 'codex',
      conversationId: codexConversationId,
      timeoutSeconds: 20,
    })
    const codexSecondSettled = await settle(String(codexSecond.json.id))
    assert.equal(codexSecondSettled.status, 'completed')
    assert.equal(codexSecondSettled.summary, 'codex resumed')

    const codexLogs = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { harness: string; args: string[]; env: Record<string, string | null> })
      .filter((entry) => entry.harness === 'codex')
    assert.equal(codexLogs.length, 2)
    const firstCodex = codexLogs[0]!
    assert.equal(firstCodex.args[0], 'exec')
    assert.equal(firstCodex.args[1], '--json')
    const configIndex = firstCodex.args.indexOf('--config')
    assert.ok(configIndex > 0)
    assert.equal(firstCodex.args[configIndex + 1], `openai_base_url="${providerBaseUrl}"`)
    assert.ok(firstCodex.args.includes('--skip-git-repo-check'))
    assert.ok(firstCodex.args.includes('--dangerously-bypass-approvals-and-sandbox'))
    assert.equal(firstCodex.args[firstCodex.args.length - 1], 'hello codex')
    assert.equal(firstCodex.env.CODEX_API_KEY, 'sk-test-codex-key')
    assert.equal(firstCodex.env.OPENAI_API_KEY, 'sk-test-codex-key')
    assert.equal(firstCodex.env.OPENAI_BASE_URL, providerBaseUrl)

    const secondCodex = codexLogs[1]!
    assert.equal(secondCodex.args[0], 'exec')
    assert.equal(secondCodex.args[1], 'resume')
    assert.equal(secondCodex.args[secondCodex.args.indexOf('--config') + 1], `openai_base_url="${providerBaseUrl}"`)
    assert.ok(secondCodex.args.includes(CODEX_SESSION_ID))
    assert.equal(secondCodex.args[secondCodex.args.length - 1], 'second turn')

    // ── OpenCode: gateway config, tool event, text, session ─────────────────
    const opencodeFirst = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'hello opencode',
      harness: 'opencode',
      timeoutSeconds: 20,
    })
    assert.equal(opencodeFirst.status, 202)
    const opencodeFirstSettled = await settle(String(opencodeFirst.json.id))
    assert.equal(opencodeFirstSettled.status, 'completed')
    assert.equal(opencodeFirstSettled.summary, 'opencode says hi')
    assert.equal(opencodeFirstSettled.model, 'mock-model')
    const opencodeConversationId = String(opencodeFirst.json.conversationId)

    const opencodeEvents = await api<{ events: Array<Record<string, any>> }>(
      'GET',
      `/v1/events?conversationId=${opencodeConversationId}&after=-1&limit=100&waitMs=0`,
    )
    const events = opencodeEvents.json.events
    assert.ok(events.some((event) => event.type === 'session' && event.sessionId === OPENCODE_SESSION_ID))
    const opencodeToolStart = events.findIndex(
      (event) =>
        event.type === 'tool_start' &&
        event.tool?.name === 'bash' &&
        event.tool?.input?.command === 'echo ok',
    )
    const opencodeToolResult = events.findIndex(
      (event) =>
        event.type === 'tool_result' &&
        event.tool?.name === 'bash' &&
        event.tool?.output === 'ok\n' &&
        event.tool?.isError === false,
    )
    assert.ok(opencodeToolStart !== -1)
    assert.ok(opencodeToolResult > opencodeToolStart)
    assert.ok(events.some((event) => event.type === 'text' && event.text === 'opencode says hi'))

    // ── OpenCode: resume keeps the session id ───────────────────────────────
    const opencodeSecond = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'second opencode turn',
      harness: 'opencode',
      conversationId: opencodeConversationId,
      timeoutSeconds: 20,
    })
    const opencodeSecondSettled = await settle(String(opencodeSecond.json.id))
    assert.equal(opencodeSecondSettled.status, 'completed')
    assert.equal(opencodeSecondSettled.summary, 'opencode resumed')

    // ── OpenCode: nested error message surfaced verbatim ────────────────────
    const opencodeError = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'ERR please',
      harness: 'opencode',
      conversationId: opencodeConversationId,
      timeoutSeconds: 20,
    })
    const opencodeErrorSettled = await settle(String(opencodeError.json.id))
    assert.equal(opencodeErrorSettled.status, 'failed')
    assert.equal(opencodeErrorSettled.error, 'bad credentials from provider')

    const opencodeLogs = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { harness: string; args: string[]; env: Record<string, string | null> })
      .filter((entry) => entry.harness === 'opencode')
    assert.equal(opencodeLogs.length, 3)
    const firstOpencode = opencodeLogs[0]!
    assert.deepEqual(firstOpencode.args.slice(0, 4), [
      'run',
      '--format',
      'json',
      '--model',
    ])
    assert.equal(firstOpencode.args[4], 'corevelos/mock-model')
    assert.equal(firstOpencode.args[firstOpencode.args.length - 1], 'hello opencode')
    const config = JSON.parse(String(firstOpencode.env.OPENCODE_CONFIG_CONTENT)) as Record<string, any>
    assert.equal(config.model, 'corevelos/mock-model')
    assert.equal(config.provider.corevelos.options.baseURL, providerBaseUrl)
    assert.equal(config.provider.corevelos.options.apiKey, '{env:COREVELOS_AI_API_KEY}')
    assert.ok(config.provider.corevelos.models['mock-model'])
    assert.deepEqual(config.provider.corevelos.models['mock-model'].limit, {
      context: 131072,
      output: 16384,
    })

    const secondOpencode = opencodeLogs[1]!
    assert.equal(secondOpencode.args[secondOpencode.args.indexOf('--session') + 1], OPENCODE_SESSION_ID)
    assert.equal(secondOpencode.args[secondOpencode.args.length - 1], 'second opencode turn')

    // ── Pi: gateway models.json, normalized tool/text events, resume, error ──
    const piFirst = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'hello pi PITOOL',
      harness: 'pi',
      timeoutSeconds: 20,
    })
    assert.equal(piFirst.status, 202)
    const piFirstSettled = await settle(String(piFirst.json.id))
    assert.equal(piFirstSettled.status, 'completed')
    assert.equal(piFirstSettled.summary, 'pi says hi')
    assert.equal(piFirstSettled.model, 'mock-model')
    const piConversationId = String(piFirst.json.conversationId)
    const piEvents = (
      await api<{ events: Array<Record<string, any>> }>(
        'GET',
        `/v1/events?conversationId=${piConversationId}&after=-1&limit=100&waitMs=0`,
      )
    ).json.events
    assert.ok(piEvents.some((event) => event.type === 'session'))
    assert.ok(piEvents.some((event) => event.type === 'text' && event.text === 'pi says hi'))
    assert.ok(
      piEvents.some(
        (event) =>
          event.type === 'tool_start' &&
          event.tool?.name === 'bash' &&
          event.tool?.input?.command === 'echo ok',
      ),
    )
    assert.ok(
      piEvents.some(
        (event) =>
          event.type === 'tool_result' &&
          event.tool?.name === 'bash' &&
          event.tool?.output === 'ok\n' &&
          event.tool?.isError === false,
      ),
    )

    const piSecond = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'second pi turn',
      harness: 'pi',
      conversationId: piConversationId,
      timeoutSeconds: 20,
    })
    const piSecondSettled = await settle(String(piSecond.json.id))
    assert.equal(piSecondSettled.status, 'completed')
    assert.equal(piSecondSettled.summary, 'pi resumed')

    const piError = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'PIERR please',
      harness: 'pi',
      conversationId: piConversationId,
      timeoutSeconds: 20,
    })
    const piErrorSettled = await settle(String(piError.json.id))
    assert.equal(piErrorSettled.status, 'failed')
    assert.equal(piErrorSettled.error, 'pi auth failed')

    const piLogs = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as {
        harness: string
        args: string[]
        env: Record<string, string | null>
        modelsJson: Record<string, any> | null
      })
      .filter((entry) => entry.harness === 'pi')
    assert.equal(piLogs.length, 3)
    const firstPi = piLogs[0]!
    assert.equal(firstPi.args[0], '--print')
    assert.ok(firstPi.args.includes('--mode'))
    assert.equal(firstPi.args[firstPi.args.indexOf('--mode') + 1], 'json')
    assert.equal(firstPi.args[firstPi.args.indexOf('--provider') + 1], 'corevelos')
    assert.equal(firstPi.args[firstPi.args.indexOf('--model') + 1], 'mock-model')
    assert.equal(firstPi.args[firstPi.args.length - 1], 'hello pi PITOOL')
    const piSessionId = firstPi.args[firstPi.args.indexOf('--session-id') + 1]
    assert.ok(piSessionId)
    assert.equal(firstPi.env.COREVELOS_AI_API_KEY, 'cv_test_gateway_key')
    assert.ok(firstPi.env.PI_CODING_AGENT_DIR)
    assert.ok(firstPi.env.PI_CODING_AGENT_SESSION_DIR)
    const piProvider = firstPi.modelsJson?.providers?.corevelos
    assert.equal(piProvider?.baseUrl, providerBaseUrl)
    assert.equal(piProvider?.api, 'openai-completions')
    assert.equal(piProvider?.apiKey, '$COREVELOS_AI_API_KEY')
    const piModel = piProvider?.models?.find((model: { id: string }) => model.id === 'mock-model')
    assert.ok(piModel)
    assert.equal(piModel.contextWindow, 131072)
    assert.equal(piModel.maxTokens, 16384)

    const secondPi = piLogs[1]!
    assert.equal(secondPi.args[secondPi.args.indexOf('--session-id') + 1], piSessionId)
    assert.equal(secondPi.args[secondPi.args.length - 1], 'second pi turn')
    assert.equal(secondPi.args[secondPi.args.indexOf('--model') + 1], 'mock-model')
  } finally {
    if (child !== null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child?.kill('SIGKILL')
          resolve()
        }, 3000)
        child?.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    await new Promise<void>((resolve) => modelsServer.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

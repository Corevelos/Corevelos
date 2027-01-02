/**
 * Real execution test for the in-sandbox Agent Runtime (`corevelos-agent`).
 *
 * Spawns the actual generated Python runtime (`AGENT_RUNTIME_SOURCE`) against a
 * fake `claude` harness on PATH and exercises prompting, normalized event
 * streaming, conversation resume, idempotency, login-file delivery, steering,
 * interruption and failure handling over HTTP.
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { AGENT_RUNTIME_SOURCE } from '@corevelos/control-plane'

const API_KEY = 'test-agent-key-0123456789'
const SESSION_ID = '11111111-2222-3333-4444-555555555555'
const LOGIN_SECRET = 'secret-token-value-do-not-leak-0123456789'

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_HARNESS_LOG, JSON.stringify({ args, envToken: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null }) + '\\n')
const prompt = args[args.length - 1] ?? ''
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const sessionId = '${SESSION_ID}'
emit({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' })
if (prompt.includes('SLOW')) {
  setTimeout(() => {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'slow done' }] } })
    emit({ type: 'result', subtype: 'success', result: 'slow done', is_error: false })
    process.exit(0)
  }, 30000)
} else if (prompt.includes('FAIL')) {
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'boom failed' }] } })
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom failed' })
  process.exit(1)
} else {
  if (prompt.includes('TOOL')) {
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } }] } })
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file.txt', is_error: false }] } })
  }
  const text = 'Echo: ' + prompt
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: 'success', result: text, is_error: false })
}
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

test('corevelos-agent runtime drives a harness, streams events, resumes, steers, interrupts, injects login files and never leaks secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-agent-runtime-test-'))
  const home = join(dir, 'home')
  const binDir = join(dir, 'bin')
  const stateDir = join(dir, 'state')
  const runtimePath = join(dir, 'runtime.py')
  const logPath = join(dir, 'harness.log')
  const port = await freePort()
  let child: ChildProcess | null = null

  try {
    writeFileSync(runtimePath, AGENT_RUNTIME_SOURCE)
    const fs = await import('node:fs')
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(home, { recursive: true })
    writeFileSync(join(binDir, 'claude'), FAKE_CLAUDE)
    chmodSync(join(binDir, 'claude'), 0o755)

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
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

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
    assert.equal(capabilities.application, 'corevelos-agent')
    assert.equal(capabilities.protocolVersion, 1)
    const claude = (capabilities.harnesses as Array<Record<string, unknown>>).find((h) => h.id === 'claude')
    assert.equal(claude?.available, true)

    const unauthenticated = await fetch(`${base}/v1/capabilities`)
    assert.equal(unauthenticated.status, 401)

    // 1. Basic prompt with tool use + a login file. HOME is overridden so `~` expands inside the temp dir.
    const loginContent = JSON.stringify({ claudeAiOauth: { accessToken: LOGIN_SECRET } })
    const first = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'hello world TOOL',
      timeoutSeconds: 30,
      idempotencyKey: 'idem-key-00000001',
      loginFiles: [{ path: '~/.claude/.credentials.json', content: loginContent }],
    })
    assert.equal(first.status, 202)
    assert.equal(first.json.status, 'queued')
    const conversationId = String(first.json.conversationId)
    const firstPromptId = String(first.json.id)

    const firstEvents = await waitFor(async () => {
      const res = await api<{ events: Array<Record<string, any>> }>(
        'GET',
        `/v1/events?conversationId=${conversationId}&after=-1&limit=200&waitMs=0`,
      )
      const events = res.json.events
      const turnEnd = events.find((event) => event.type === 'turn_end' && event.promptId === firstPromptId)
      return turnEnd ? events : null
    }, 10_000, 'first turn_end')
    const types = firstEvents.map((event) => event.type)
    assert.ok(types.includes('prompt'))
    assert.ok(types.includes('session'))
    assert.ok(types.includes('text'))
    assert.ok(types.includes('tool_start'))
    assert.ok(types.includes('tool_result'))
    assert.deepEqual(firstEvents[firstEvents.length - 1]?.status, 'completed')
    assert.match(String(firstEvents[firstEvents.length - 1]?.summary ?? ''), /Echo: hello world TOOL/)
    const cursors = firstEvents.map((event) => Number(event.cursor))
    assert.deepEqual(cursors, [...cursors].sort((a, b) => a - b))
    assert.equal(new Set(cursors).size, cursors.length)

    const loginPath = join(home, '.claude', '.credentials.json')
    assert.ok(existsSync(loginPath), 'login file written')
    assert.equal(readFileSync(loginPath, 'utf8'), loginContent)
    assert.equal(statSync(loginPath).mode & 0o777, 0o600)

    // Secrets must not leak into events or persisted state.
    const allEventsRaw = JSON.stringify(
      (await api<Record<string, unknown>>('GET', `/v1/events?after=-1&limit=200&waitMs=0`)).json,
    )
    assert.ok(!allEventsRaw.includes(LOGIN_SECRET), 'login secret leaked into events')
    const stateRaw = readFileSync(join(stateDir, 'state.json'), 'utf8')
    assert.ok(!stateRaw.includes(LOGIN_SECRET), 'login secret leaked into state.json')

    const promptRecord = await api<Record<string, any>>('GET', `/v1/prompts/${firstPromptId}`)
    assert.equal(promptRecord.json.status, 'completed')
    assert.match(String(promptRecord.json.summary ?? ''), /Echo: hello world TOOL/)

    // 2. Idempotent replay returns the original acknowledgement.
    const replay = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'hello world TOOL',
      idempotencyKey: 'idem-key-00000001',
      loginFiles: [{ path: '~/.claude/.credentials.json', content: loginContent }],
    })
    assert.equal(replay.json.id, first.json.id)

    // 3. Continue the conversation: the adapter must resume the recorded session id.
    const followUp = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'second turn',
      conversationId,
      timeoutSeconds: 30,
    })
    assert.equal(followUp.status, 202)
    await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(followUp.json.id)}`)
      return res.json.status === 'completed' ? res.json : null
    }, 10_000, 'follow-up completion')
    const calls = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[] })
    const resumeCall = calls.find((call) => call.args.includes('--resume'))
    assert.ok(resumeCall, 'follow-up invoked claude with --resume')
    assert.equal(resumeCall?.args[resumeCall.args.indexOf('--resume') + 1], SESSION_ID)
    assert.equal(resumeCall?.args[resumeCall.args.length - 1], 'second turn')

    // 4. Steer: interrupts the slow in-flight turn and runs the new prompt in the same conversation.
    const slow = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'SLOW base task',
      conversationId,
      timeoutSeconds: 60,
    })
    assert.equal(slow.status, 202)
    await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(slow.json.id)}`)
      return res.json.status === 'running' ? res.json : null
    }, 10_000, 'slow prompt running')
    const steer = await api<Record<string, any>>('POST', '/v1/steer', {
      conversationId,
      prompt: 'after steer',
      timeoutSeconds: 30,
    })
    assert.equal(steer.status, 200)
    assert.equal(steer.json.interruptedPromptId, slow.json.id)
    assert.notEqual(steer.json.prompt.id, slow.json.id)
    const steered = await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(steer.json.prompt.id)}`)
      return res.json.status === 'completed' ? res.json : null
    }, 10_000, 'steered prompt completion')
    assert.equal(steered.summary, 'Echo: after steer')
    const interrupted = await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(slow.json.id)}`)
      return res.json.status === 'interrupted' ? res.json : null
    }, 10_000, 'steered prompt interrupted')
    assert.equal(interrupted.id, slow.json.id)

    // 5. Interrupt: stops the active turn.
    const slow2 = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'SLOW to interrupt',
      conversationId,
      timeoutSeconds: 60,
    })
    assert.equal(slow2.status, 202)
    await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(slow2.json.id)}`)
      return res.json.status === 'running' ? res.json : null
    }, 10_000, 'second slow prompt running')
    const interruptedResponse = await api<Record<string, any>>('POST', '/v1/interrupt', { conversationId })
    assert.equal(interruptedResponse.status, 200)
    assert.deepEqual(interruptedResponse.json.interrupted, [slow2.json.id])
    await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(slow2.json.id)}`)
      return res.json.status === 'interrupted' ? res.json : null
    }, 10_000, 'interrupt settlement')

    // 6. Failure: error event + failed prompt status + error summary; conversation remains usable.
    const failed = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'FAIL please',
      conversationId,
      timeoutSeconds: 30,
    })
    assert.equal(failed.status, 202)
    const failedPrompt = await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(failed.json.id)}`)
      return res.json.status === 'failed' ? res.json : null
    }, 10_000, 'failed prompt settlement')
    assert.ok(failedPrompt.error, 'failed prompt carries an error')
    const failedEvents = (
      await api<{ events: Array<Record<string, any>> }>(
        'GET',
        `/v1/events?promptId=${String(failed.json.id)}&after=-1&limit=100&waitMs=0`,
      )
    ).json.events
    assert.ok(failedEvents.some((event) => event.type === 'error'))
    assert.ok(failedEvents.some((event) => event.type === 'turn_end' && event.status === 'failed'))

    // 6b. An explicitly requested cwd that does not exist fails clearly instead of
    // silently running the harness in HOME.
    const invalidCwd = await api<Record<string, any>>('POST', '/v1/prompts', {
      prompt: 'must not run',
      conversationId,
      cwd: '/nonexistent-agent-cwd',
      timeoutSeconds: 30,
    })
    assert.equal(invalidCwd.status, 202)
    const invalidCwdPrompt = await waitFor(async () => {
      const res = await api<Record<string, any>>('GET', `/v1/prompts/${String(invalidCwd.json.id)}`)
      return res.json.status === 'failed' ? res.json : null
    }, 10_000, 'invalid cwd prompt settlement')
    assert.match(String(invalidCwdPrompt.error ?? ''), /cwd does not exist in sandbox/)
    const invalidCwdEvents = (
      await api<{ events: Array<Record<string, any>> }>(
        'GET',
        `/v1/events?promptId=${String(invalidCwd.json.id)}&after=-1&limit=100&waitMs=0`,
      )
    ).json.events
    assert.ok(invalidCwdEvents.some((event) => event.type === 'error' && /cwd does not exist/.test(String(event.error))))
    assert.ok(invalidCwdEvents.some((event) => event.type === 'turn_end' && event.status === 'failed'))

    // 7. Conversations listing reflects both conversations (if any) and vehicle health stays green.
    const conversations = await api<{ conversations: Array<Record<string, any>> }>('GET', '/v1/conversations')
    assert.equal(conversations.status, 200)
    assert.ok(conversations.json.conversations.some((conv) => conv.id === conversationId))
    assert.equal(conversations.json.conversations[0]?.promptCount, 7)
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
    rmSync(dir, { recursive: true, force: true })
  }
})

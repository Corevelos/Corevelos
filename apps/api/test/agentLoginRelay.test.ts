/**
 * Guided subscription sign-in relay: drives the Claude setup-token flow
 * (URL -> code submission -> token harvest) and the Codex device-auth flow
 * (URL + device code -> ~/.codex/auth.json) through a fake sandbox host, and
 * verifies cleanup, expiry, cancellation, failure and ownership isolation.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { FastifyBaseLogger } from 'fastify'
import type {
  AddAgentCredentialAccountBody,
  AgentCredentialAccount,
  AgentCredentialProfile,
} from '@corevelos/contract'
import {
  AgentLoginSessionService,
  AppError,
  type AgentCredentialService,
  type AuthActor,
  type CubeSandboxService,
} from '@corevelos/control-plane'

const user: AuthActor = { sub: 'login-user', claims: {} }
const otherUser: AuthActor = { sub: 'other-user', claims: {} }

interface FakeOutput {
  running: boolean
  stdout: string
  stderr: string
  exitCode?: number
}

class FakeSandboxHost {
  readonly created: Array<{ sandboxId: string; template?: string; metadata?: Record<string, string> }> = []
  readonly startCommands: Array<{ sandboxId: string; command: string; stdin?: boolean }> = []
  readonly stdins: Array<{ sandboxId: string; pid: number; data: string }> = []
  readonly killed: string[] = []
  readonly files = new Map<string, Map<string, string>>()
  readonly outputs = new Map<string, FakeOutput>()
  private sequence = 0

  createSandbox = async (_user: AuthActor, body: { template?: string; metadata?: Record<string, string> }) => {
    this.sequence += 1
    const sandboxId = `login-sbx-${this.sequence}`
    this.created.push({
      sandboxId,
      ...(body.template === undefined ? {} : { template: body.template }),
      ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
    })
    this.outputs.set(sandboxId, { running: true, stdout: '', stderr: '' })
    return { sandboxId } as never
  }

  startCommand = async (_user: AuthActor, sandboxId: string, body: { command: string; stdin?: boolean }) => {
    this.startCommands.push({ sandboxId, command: body.command, ...(body.stdin === undefined ? {} : { stdin: body.stdin }) })
    return { pid: 4242, command: body.command, startedAt: new Date().toISOString(), stdinOpen: true, captured: true } as never
  }

  processOutput = async (_user: AuthActor, sandboxId: string, pid: number) => {
    const output = this.outputs.get(sandboxId)
    if (output === undefined) throw Object.assign(new Error('not found'), { status: 404 })
    return {
      pid,
      running: output.running,
      stdout: output.stdout,
      stderr: output.stderr,
      ...(output.exitCode === undefined ? {} : { exitCode: output.exitCode }),
      truncated: false,
      droppedChars: 0,
    } as never
  }

  sendStdin = async (_user: AuthActor, sandboxId: string, pid: number, body: { data: string }) => {
    this.stdins.push({ sandboxId, pid, data: body.data })
    return { pid, bytesSent: Buffer.byteLength(body.data), stdinClosed: false } as never
  }

  runCommand = async () => ({ stdout: '/root\n', stderr: '', exitCode: 0, durationMs: 1 }) as never

  readFile = async (_user: AuthActor, sandboxId: string, path: string) => {
    const content = this.files.get(sandboxId)?.get(path)
    if (content === undefined) {
      throw new AppError(404, 'file_not_found', `no such file: ${path}`)
    }
    return { path, content, bytes: Buffer.byteLength(content) } as never
  }

  killSandbox = async (_user: AuthActor, sandboxId: string) => {
    this.killed.push(sandboxId)
  }

  setOutput(sandboxId: string, output: Partial<FakeOutput>): void {
    const current = this.outputs.get(sandboxId) ?? { running: true, stdout: '', stderr: '' }
    this.outputs.set(sandboxId, { ...current, ...output })
  }

  setFile(sandboxId: string, path: string, content: string): void {
    const files = this.files.get(sandboxId) ?? new Map<string, string>()
    files.set(path, content)
    this.files.set(sandboxId, files)
  }
}

class FakeCredentialService {
  readonly added: AddAgentCredentialAccountBody[] = []
  readonly knownProfiles = new Set(['work'])

  getProfile = async (_user: AuthActor, ref: string): Promise<AgentCredentialProfile> => {
    if (!this.knownProfiles.has(ref)) {
      throw new AppError(404, 'not_found', `Credential profile "${ref}" was not found.`)
    }
    return {
      id: 'prf_work0000000000000000000',
      name: ref,
      isDefault: false,
      accounts: [],
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    }
  }

  addAccount = async (_user: AuthActor, body: AddAgentCredentialAccountBody): Promise<AgentCredentialAccount> => {
    this.added.push(body)
    return {
      id: `acc_test${String(this.added.length).padStart(20, '0')}`,
      profileId: 'prf_work0000000000000000000',
      credentialId: body.credentialId,
      label: body.label ?? body.credentialId,
      summary: 'test account summary',
      active: true,
      metadata: body.metadata ?? {},
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      lastUsedAt: null,
    }
  }
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => silentLogger,
  level: 'silent',
  silent: () => {},
} as unknown as FastifyBaseLogger

function buildRelay(overrides: {
  templates?: Partial<Record<'claude-subscription' | 'chatgpt-subscription', string>>
  sessionTtlMs?: number
} = {}) {
  const host = new FakeSandboxHost()
  const credentials = new FakeCredentialService()
  const service = new AgentLoginSessionService({
    sandboxes: host as unknown as CubeSandboxService,
    credentials: credentials as unknown as AgentCredentialService,
    logger: silentLogger,
    templates: overrides.templates ?? {
      'claude-subscription': 'tpl-claude',
      'chatgpt-subscription': 'tpl-codex',
    },
    ...(overrides.sessionTtlMs === undefined ? {} : { sessionTtlMs: overrides.sessionTtlMs }),
    pollIntervalMs: 10,
  })
  return { host, credentials, service }
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ''}`)
}

test('Claude guided sign-in: URL, code submission to stdin, token harvest, account creation and sandbox cleanup', async () => {
  const { host, credentials, service } = buildRelay()
  try {
    const started = await service.start(user, {
      credentialId: 'claude-subscription',
      profile: 'work',
      label: 'Pro account',
    })
    assert.equal(started.credentialId, 'claude-subscription')
    assert.equal(started.status, 'pending')
    assert.equal(host.created[0]?.template, 'tpl-claude')
    assert.equal(host.created[0]?.metadata?.agent_login_credential, 'claude-subscription')
    assert.equal(host.created[0]?.metadata?.agent_login_session, started.id)
    const command = host.startCommands[0]?.command ?? ''
    assert.match(command, /claude setup-token/)
    assert.equal(host.startCommands[0]?.stdin, true)

    host.setOutput('login-sbx-1', {
      stdout:
        '\u001b[>0qBrowser didn\u2019t open? Use the URL below to sign in\n' +
        '\u001b]8;;https://claude.ai/oauth/authorize?code=abc\u0007https://claude.ai/oauth/authorize?code=abc\u001b]8;;\u0007\n' +
        'Paste code here if prompted\n > ',
    })
    const withUrl = await waitFor(async () => {
      const session = await service.get(user, started.id)
      return session.url === null ? null : session
    }, 3000, 'claude authorization url')
    assert.equal(withUrl.url, 'https://claude.ai/oauth/authorize?code=abc')
    assert.match(withUrl.instructions, /Open the URL/)

    const submitted = await service.submit(user, started.id, { input: 'verification-code-123' })
    assert.match(submitted.instructions, /Code submitted/)
    assert.equal(host.stdins.length, 1)
    assert.equal(host.stdins[0]?.data, 'verification-code-123\n')

    const token = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789'
    host.setOutput('login-sbx-1', {
      stdout: `Success! Your OAuth token (valid for 1 year):\n\u001b[32m${token}\u001b[0m\n`,
      running: false,
      exitCode: 0,
    })
    const completed = await waitFor(async () => {
      const session = await service.get(user, started.id)
      return session.status === 'completed' ? session : null
    }, 3000, 'claude login completion')
    assert.equal(completed.account?.credentialId, 'claude-subscription')
    assert.equal(completed.url, null)
    assert.equal(completed.code, null)
    assert.match(completed.instructions, /Sign-in completed/)
    assert.equal(credentials.added.length, 1)
    assert.deepEqual(credentials.added[0], {
      credentialId: 'claude-subscription',
      profile: 'work',
      label: 'Pro account',
      loginFile: token,
    })
    assert.deepEqual(host.killed, ['login-sbx-1'])
    // Completed sessions are terminal; further input is refused.
    await assert.rejects(
      service.submit(user, started.id, { input: 'late' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 409,
    )
    // Another subject cannot read or submit to someone else's sign-in session.
    await assert.rejects(
      service.get(otherUser, started.id),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    )
    await assert.rejects(
      service.submit(otherUser, started.id, { input: 'steal' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    )
  } finally {
    service.close()
  }
})

test('Codex guided sign-in: device code + auth.json harvest, failure reporting and cancellation', async () => {
  const { host, credentials, service } = buildRelay()
  try {
    const started = await service.start(user, { credentialId: 'chatgpt-subscription' })
    assert.equal(host.created[0]?.template, 'tpl-codex')
    assert.match(host.startCommands[0]?.command ?? '', /codex login --device-auth/)
    host.setOutput('login-sbx-1', {
      stdout:
        'To sign in, open https://auth.openai.com/codex/device in your browser\n' +
        'and enter the code: ABCD-1234\nWaiting for authorization...\n',
    })
    const withCode = await waitFor(async () => {
      const session = await service.get(user, started.id)
      return session.url !== null && session.code !== null ? session : null
    }, 3000, 'codex device code')
    assert.equal(withCode.url, 'https://auth.openai.com/codex/device')
    assert.equal(withCode.code, 'ABCD-1234')
    assert.match(withCode.instructions, /ABCD-1234/)

    const authJson = JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: { access_token: 'at', refresh_token: 'rt', account_id: 'acct_1' },
    })
    host.setFile('login-sbx-1', '/root/.codex/auth.json', authJson)
    const completed = await waitFor(async () => {
      const session = await service.get(user, started.id)
      return session.status === 'completed' ? session : null
    }, 3000, 'codex login completion')
    assert.equal(completed.account?.credentialId, 'chatgpt-subscription')
    assert.equal(credentials.added.length, 1)
    assert.deepEqual(credentials.added[0], {
      credentialId: 'chatgpt-subscription',
      loginFile: authJson,
    })
    assert.deepEqual(host.killed, ['login-sbx-1'])

    // Failure: process exits without producing auth; raw output (which may contain secrets) is not surfaced.
    const failing = await service.start(user, { credentialId: 'chatgpt-subscription' })
    host.setOutput('login-sbx-2', {
      stdout: 'fatal: secret-output-should-not-be-echoed sk-ant-oat01-shouldnotleak',
      running: false,
      exitCode: 7,
    })
    const failed = await waitFor(async () => {
      const session = await service.get(user, failing.id)
      return session.status === 'failed' ? session : null
    }, 3000, 'codex login failure')
    assert.match(failed.error ?? '', /exit 7/)
    assert.ok(!(failed.error ?? '').includes('secret-output-should-not-be-echoed'))
    assert.ok(!(failed.instructions ?? '').includes('shouldnotleak'))
    assert.ok(host.killed.includes('login-sbx-2'))

    // Cancel destroys the sandbox and is idempotent.
    const cancellable = await service.start(user, { credentialId: 'claude-subscription' })
    const cancelled = await service.cancel(user, cancellable.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.ok(host.killed.includes('login-sbx-3'))
    const cancelledAgain = await service.cancel(user, cancellable.id)
    assert.equal(cancelledAgain.status, 'cancelled')
  } finally {
    service.close()
  }
})

test('guided sign-in requires a configured template and expires cleanly', async () => {
  const { host, service } = buildRelay({ templates: {} })
  try {
    await assert.rejects(
      service.start(user, { credentialId: 'claude-subscription' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 400,
    )
    // Explicit template works even without a deployment default.
    const started = await service.start(user, {
      credentialId: 'claude-subscription',
      template: 'custom-claude-template',
    })
    assert.equal(host.created[0]?.template, 'custom-claude-template')
    await service.cancel(user, started.id)
  } finally {
    service.close()
  }

  const expiring = buildRelay({ sessionTtlMs: 40 })
  try {
    const started = await expiring.service.start(user, { credentialId: 'claude-subscription' })
    const expired = await waitFor(async () => {
      const session = await expiring.service.get(user, started.id)
      return session.status === 'expired' ? session : null
    }, 3000, 'session expiry')
    assert.equal(expired.status, 'expired')
    assert.ok(expiring.host.killed.includes('login-sbx-1'))
    assert.equal(expiring.credentials.added.length, 0)
  } finally {
    expiring.service.close()
  }
})

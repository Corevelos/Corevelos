/**
 * Guided subscription sign-in relay.
 *
 * Some credentials cannot be expressed as a bare API key: Claude Pro/Max
 * (`claude setup-token`) and ChatGPT Plus/Pro for Codex (`codex login
 * --device-auth`) both authorize through a browser. The relay provisions a
 * short-lived sandbox that ships the official vendor CLI, runs the sign-in
 * command under a pseudo-terminal, exposes the authorization URL / device code
 * to the caller, forwards any pasted verification code, watches for the
 * resulting token or `~/.codex/auth.json`, stores it as an encrypted credential
 * account, and destroys the sandbox. Raw CLI output is never persisted or
 * returned; only the URL, device code and resulting non-secret account summary.
 */
import { randomBytes } from 'node:crypto'

import type { FastifyBaseLogger } from 'fastify'

import type {
  AgentCredentialAccount,
  AgentLoginRelayCredentialId,
  AgentLoginSession,
  AgentLoginSessionStatus,
  StartAgentLoginBody,
  SubmitAgentLoginBody,
} from '@corevelos/contract'

import { AppError, badRequest, conflict, notFound } from '../../errors.js'
import type { AuthActor } from '../../ports/auth.js'
import type { CubeSandboxService } from '../../services/cubeSandbox.js'
import type { AgentCredentialService } from './service.js'

const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000
const DEFAULT_POLL_INTERVAL_MS = 1_500
const DEFAULT_SANDBOX_TIMEOUT_SECONDS = 900

export interface AgentLoginSessionServiceOptions {
  sandboxes: CubeSandboxService
  credentials: AgentCredentialService
  logger: FastifyBaseLogger
  /** Per-credential sandbox template that ships the vendor CLI. */
  templates?: Partial<Record<AgentLoginRelayCredentialId, string>>
  now?: () => number
  sessionTtlMs?: number
  pollIntervalMs?: number
  sandboxTimeoutSeconds?: number
}

interface InternalSession {
  id: string
  subjectId: string
  owner: AuthActor
  credentialId: AgentLoginRelayCredentialId
  profile: string | null
  label: string | null
  status: AgentLoginSessionStatus
  url: string | null
  code: string | null
  error: string | null
  account: AgentCredentialAccount | null
  sandboxId: string | null
  pid: number | null
  homeDir: string | null
  submitted: boolean
  createdAt: number
  updatedAt: number
  expiresAt: number
  timer: NodeJS.Timeout | null
  polling: boolean
  finalized: boolean
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function subjectOf(user: AuthActor): string {
  return user.organizationId ?? user.sub
}

function randomSessionId(): string {
  return `als_${randomBytes(12).toString('hex')}`
}

/** Strip ANSI/OSC/CSI terminal control sequences and fold CR into newlines. */
export function stripTerminalControl(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ' ')
    .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, ' ')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b[=>78]/g, '')
    .replace(/\r/g, '\n')
}

const CLAUDE_TOKEN_RE = /sk-ant-oat[0-9A-Za-z_-]{16,}/

export function extractAuthorizationUrl(cleaned: string): string | null {
  const match = cleaned.match(/https:\/\/[^\s"'<>\\]+/i)
  if (!match) return null
  return match[0].replace(/[)\],.;]+$/, '')
}

export function extractDeviceCode(cleaned: string): string | null {
  const matches = cleaned.match(/\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/g) ?? []
  for (const candidate of matches) {
    if (/[0-9]/.test(candidate)) return candidate
  }
  return null
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function signInCommand(credentialId: AgentLoginRelayCredentialId): string {
  const inner =
    credentialId === 'claude-subscription'
      ? // Disable browser launching in the headless sandbox so the CLI prints the
        // authorization URL to the terminal instead of waiting on a browser opener.
        'stty cols 400 rows 50 2>/dev/null; BROWSER=/bin/false claude setup-token'
      : 'stty cols 400 rows 50 2>/dev/null; codex login --device-auth'
  return `if command -v script >/dev/null 2>&1; then exec script -qec ${shellSingleQuote(inner)} /dev/null; else ${inner}; fi`
}

export class AgentLoginSessionService {
  private readonly sandboxes: CubeSandboxService
  private readonly credentials: AgentCredentialService
  private readonly log: FastifyBaseLogger
  private readonly templates: Partial<Record<AgentLoginRelayCredentialId, string>>
  private readonly now: () => number
  private readonly sessionTtlMs: number
  private readonly pollIntervalMs: number
  private readonly sandboxTimeoutSeconds: number
  private readonly sessions = new Map<string, InternalSession>()

  constructor(options: AgentLoginSessionServiceOptions) {
    this.sandboxes = options.sandboxes
    this.credentials = options.credentials
    this.log = options.logger
    this.templates = options.templates ?? {}
    this.now = options.now ?? (() => Date.now())
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.sandboxTimeoutSeconds = options.sandboxTimeoutSeconds ?? DEFAULT_SANDBOX_TIMEOUT_SECONDS
  }

  close(): void {
    for (const session of this.sessions.values()) {
      if (session.timer !== null) clearInterval(session.timer)
      session.timer = null
      if (!session.finalized) {
        session.finalized = true
        session.status = 'cancelled'
        void this.killSandbox(session)
      }
    }
    this.sessions.clear()
  }

  async start(user: AuthActor, body: StartAgentLoginBody): Promise<AgentLoginSession> {
    const credentialId = body.credentialId
    if (body.profile !== undefined) {
      // Validate profile access early so the user gets a 404 before a sandbox is created.
      await this.credentials.getProfile(user, body.profile)
    }
    const template = body.template ?? this.templates[credentialId]
    if (template === undefined) {
      const cli = credentialId === 'claude-subscription' ? 'Claude Code' : 'Codex'
      throw badRequest(
        `No sign-in sandbox template is configured for ${credentialId}. Pass \`template\` pointing at a sandbox image that includes the ${cli} CLI.`,
      )
    }
    const now = this.now()
    const owner: AuthActor = {
      sub: user.sub,
      ...(user.organizationId === undefined ? {} : { organizationId: user.organizationId }),
      ...(user.viaApiKey === true
        ? { viaApiKey: true as const, ...(user.apiKeyId === undefined ? {} : { apiKeyId: user.apiKeyId }) }
        : {}),
      ...(user.keyProjectId === undefined ? {} : { keyProjectId: user.keyProjectId }),
      claims: {},
    }
    const id = randomSessionId()
    const created = await this.sandboxes.createSandbox(owner, {
      template,
      timeoutSeconds: this.sandboxTimeoutSeconds,
      exposure: 'restricted',
      metadata: {
        agent_login_session: id,
        agent_login_credential: credentialId,
      },
    })
    const session: InternalSession = {
      id,
      subjectId: subjectOf(user),
      owner,
      credentialId,
      profile: body.profile ?? null,
      label: body.label ?? null,
      status: 'starting',
      url: null,
      code: null,
      error: null,
      account: null,
      sandboxId: created.sandboxId,
      pid: null,
      homeDir: null,
      submitted: false,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.sessionTtlMs,
      timer: null,
      polling: false,
      finalized: false,
    }
    try {
      const started = await this.sandboxes.startCommand(owner, created.sandboxId, {
        command: signInCommand(credentialId),
        cwd: '/',
        timeoutMs: this.sandboxTimeoutSeconds * 1000,
        background: true,
        stdin: true,
      })
      session.pid = started.pid
      session.status = 'pending'
      session.updatedAt = this.now()
    } catch (error) {
      await this.killSandbox(session)
      throw error
    }
    this.sessions.set(id, session)
    session.timer = setInterval(() => {
      void this.poll(session)
    }, this.pollIntervalMs)
    session.timer.unref?.()
    void this.poll(session)
    return this.snapshot(session)
  }

  async get(user: AuthActor, sessionId: string): Promise<AgentLoginSession> {
    const session = this.requireSession(user, sessionId)
    if (!session.finalized) void this.poll(session)
    return this.snapshot(session)
  }

  async submit(
    user: AuthActor,
    sessionId: string,
    body: SubmitAgentLoginBody,
  ): Promise<AgentLoginSession> {
    const session = this.requireSession(user, sessionId)
    if (session.finalized) {
      throw conflict(`The sign-in session is already ${session.status}.`)
    }
    if (session.sandboxId === null || session.pid === null) {
      throw conflict('The sign-in session has no running CLI process.')
    }
    const input = body.input.trim()
    if (input.length === 0) throw badRequest('Input is required.')
    await this.sandboxes.sendStdin(session.owner, session.sandboxId, session.pid, {
      data: `${input}\n`,
      eof: false,
    })
    session.submitted = true
    session.updatedAt = this.now()
    void this.poll(session)
    return this.snapshot(session)
  }

  async cancel(user: AuthActor, sessionId: string): Promise<AgentLoginSession> {
    const session = this.requireSession(user, sessionId)
    if (!session.finalized) {
      await this.finalize(session, 'cancelled', 'Sign-in was cancelled.')
    }
    return this.snapshot(session)
  }

  private requireSession(user: AuthActor, sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.subjectId !== subjectOf(user)) {
      throw notFound(`Sign-in session ${sessionId} was not found.`)
    }
    return session
  }

  private async poll(session: InternalSession): Promise<void> {
    if (session.finalized || session.polling) return
    session.polling = true
    try {
      const now = this.now()
      if (now >= session.expiresAt) {
        await this.finalize(session, 'expired', 'The sign-in session expired before it completed.')
        return
      }
      if (session.sandboxId === null || session.pid === null) return
      let output
      try {
        output = await this.sandboxes.processOutput(session.owner, session.sandboxId, session.pid)
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) {
          await this.finalize(session, 'failed', 'The sign-in process is no longer available.')
          return
        }
        throw error
      }
      const cleaned = stripTerminalControl(`${output.stdout}\n${output.stderr}`)
      if (session.credentialId === 'claude-subscription') {
        const token = cleaned.match(CLAUDE_TOKEN_RE)?.[0]
        if (token !== undefined) {
          await this.complete(session, token)
          return
        }
        const url = extractAuthorizationUrl(cleaned)
        if (url !== null && session.url !== url) {
          session.url = url
          session.updatedAt = this.now()
        }
      } else {
        const url = extractAuthorizationUrl(cleaned)
        const code = extractDeviceCode(cleaned)
        if (url !== null && session.url !== url) {
          session.url = url
          session.updatedAt = this.now()
        }
        if (code !== null && session.code !== code) {
          session.code = code
          session.updatedAt = this.now()
        }
        const content = await this.readCodexAuth(session)
        if (content !== null) {
          await this.complete(session, content)
          return
        }
      }
      if (!output.running) {
        // One final chance: the token / auth file may have landed as the CLI exited.
        if (session.credentialId === 'claude-subscription') {
          const token = cleaned.match(CLAUDE_TOKEN_RE)?.[0]
          if (token !== undefined) {
            await this.complete(session, token)
            return
          }
        } else {
          const content = await this.readCodexAuth(session)
          if (content !== null) {
            await this.complete(session, content)
            return
          }
        }
        const exitText = output.exitCode === undefined ? '' : ` (exit ${output.exitCode})`
        const vendor = session.credentialId === 'claude-subscription' ? 'Claude' : 'Codex'
        await this.finalize(
          session,
          'failed',
          `The ${vendor} sign-in process ended before completing${exitText}.`,
        )
      }
    } catch (error) {
      this.log.warn({ err: error, sessionId: session.id }, 'agent login session poll failed')
    } finally {
      session.polling = false
    }
  }

  private async readCodexAuth(session: InternalSession): Promise<string | null> {
    if (session.sandboxId === null) return null
    if (session.homeDir === null) {
      try {
        const result = await this.sandboxes.runCommand(session.owner, session.sandboxId, {
          command: 'printf "%s" "$HOME"',
          timeoutMs: 10_000,
          background: false,
          stdin: false,
        })
        const home = result.stdout.trim()
        session.homeDir = home.startsWith('/') ? home : '/root'
      } catch {
        session.homeDir = '/root'
      }
    }
    const path = `${session.homeDir}/.codex/auth.json`
    try {
      const file = await this.sandboxes.readFile(session.owner, session.sandboxId, path)
      if (file.content.trim().length === 0) return null
      const parsed = JSON.parse(file.content) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      return file.content
    } catch {
      return null
    }
  }

  private async complete(session: InternalSession, loginFileContent: string): Promise<void> {
    if (session.finalized) return
    try {
      const account = await this.credentials.addAccount(session.owner, {
        credentialId: session.credentialId,
        ...(session.profile === null ? {} : { profile: session.profile }),
        ...(session.label === null ? {} : { label: session.label }),
        loginFile: loginFileContent,
      })
      await this.finalize(session, 'completed', null, account)
    } catch (error) {
      const message =
        error instanceof AppError ? error.message : 'The credential could not be stored.'
      await this.finalize(session, 'failed', message)
    }
  }

  private async finalize(
    session: InternalSession,
    status: AgentLoginSessionStatus,
    error: string | null,
    account: AgentCredentialAccount | null = null,
  ): Promise<void> {
    if (session.finalized) return
    session.finalized = true
    session.status = status
    session.error = error
    session.account = account
    session.url = null
    session.code = null
    session.updatedAt = this.now()
    if (session.timer !== null) {
      clearInterval(session.timer)
      session.timer = null
    }
    await this.killSandbox(session)
  }

  private async killSandbox(session: InternalSession): Promise<void> {
    const sandboxId = session.sandboxId
    if (sandboxId === null) return
    session.sandboxId = null
    session.pid = null
    try {
      await this.sandboxes.killSandbox(session.owner, sandboxId)
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 404)) {
        this.log.warn({ err: error, sandboxId }, 'failed to kill agent login sandbox')
      }
    }
  }

  private instructionsFor(session: InternalSession): string {
    switch (session.status) {
      case 'starting':
        return 'Provisioning a sandbox for sign-in…'
      case 'pending': {
        if (session.credentialId === 'claude-subscription') {
          if (session.submitted) return 'Code submitted. Waiting for Claude to finish signing in…'
          if (session.url !== null) {
            return 'Open the URL in your browser, sign in to Claude, then submit the verification code shown.'
          }
          return 'Starting Claude sign-in… waiting for the authorization URL.'
        }
        if (session.url !== null && session.code !== null) {
          return `Open ${session.url} in your browser and enter the device code ${session.code}. The session completes automatically once authorized.`
        }
        if (session.url !== null) {
          return 'Open the URL in your browser and approve the device sign-in. Waiting for the device code…'
        }
        return 'Starting Codex sign-in… waiting for the device code.'
      }
      case 'completed':
        return 'Sign-in completed. The account was saved to your credential profile.'
      case 'failed':
        return session.error ?? 'Sign-in failed.'
      case 'expired':
        return 'The sign-in session expired. Start a new session.'
      case 'cancelled':
        return 'Sign-in was cancelled.'
    }
  }

  private snapshot(session: InternalSession): AgentLoginSession {
    return {
      id: session.id,
      credentialId: session.credentialId,
      status: session.status,
      url: session.finalized ? null : session.url,
      code: session.finalized ? null : session.code,
      instructions: this.instructionsFor(session),
      account: session.account,
      error: session.error,
      createdAt: iso(session.createdAt),
      updatedAt: iso(session.updatedAt),
      expiresAt: iso(session.expiresAt),
    }
  }
}

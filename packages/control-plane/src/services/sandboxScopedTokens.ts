/**
 * Short-lived HMAC-SHA256 signed preview and scoped browser tokens:
 *
 * 1. **Per-port Preview Tokens (`cvp_<payload>.<sig>`)**:
 *    Bound strictly to `(sandboxId, port, exp)`, refusing internal agent ports
 *    (`49983`, `49999`). Allows private-by-default preview URLs + WebSocket/HMR
 *    without exposing master API keys or sandbox-wide `trafficAccessToken`s.
 *
 * 2. **Scoped Single-Sandbox Browser Tokens (`cvs_<payload>.<sig>`)**:
 *    Bound strictly to ONE `sandboxId` and explicit capability scopes
 *    (`exec`, `pty`, `files`, `ports`) + optional `allowedPorts` + short TTL.
 *    Enforced fail-closed across every route in `authenticate()`.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SandboxBrowserTokenScope } from '@corevelos/contract'
import { AppError } from '../errors.js'

const PREVIEW_PREFIX = 'cvp_'
const SCOPED_PREFIX = 'cvs_'
const INTERNAL_CONTROL_PORTS = new Set([49983, 49999])

export interface PreviewTokenPayload {
  typ: 'preview'
  sid: string
  sub: string
  port: number
  iat: number
  exp: number
}

export interface ScopedSandboxTokenPayload {
  typ: 'sandbox_scope'
  sid: string
  sub: string
  orgId?: string
  pid?: string
  scopes: SandboxBrowserTokenScope[]
  ports?: number[]
  jti: string
  iat: number
  exp: number
}

export interface SandboxTokenScopeContext {
  sandboxId: string
  scopes: readonly SandboxBrowserTokenScope[]
  allowedPorts?: readonly number[]
}

function deriveKey(pepper: string, purpose: string): Buffer {
  return createHmac('sha256', pepper).update(`corevelos:${purpose}:v1`).digest()
}

function signPayload(key: Buffer, prefix: string, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', key).update(`${prefix}${body}`).digest('base64url')
  return `${prefix}${body}.${sig}`
}

function verifySignedPayload<T>(key: Buffer, prefix: string, token: string): T | null {
  if (!token.startsWith(prefix)) return null
  const rest = token.slice(prefix.length)
  const dot = rest.indexOf('.')
  if (dot <= 0 || dot === rest.length - 1) return null
  const body = rest.slice(0, dot)
  const providedSig = rest.slice(dot + 1)
  const expectedSig = createHmac('sha256', key).update(`${prefix}${body}`).digest('base64url')
  const a = Buffer.from(providedSig, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T
  } catch {
    return null
  }
}

export function isSandboxScopedToken(token: string): boolean {
  return token.startsWith(SCOPED_PREFIX) && token.includes('.')
}

export function isPreviewSignedToken(token: string): boolean {
  return token.startsWith(PREVIEW_PREFIX) && token.includes('.')
}

export function mintPreviewToken(
  pepper: string,
  input: { sandboxId: string; sub: string; port: number; ttlSeconds: number; nowMs?: number },
): { token: string; expiresAt: string } {
  if (INTERNAL_CONTROL_PORTS.has(input.port)) {
    throw new AppError(403, 'forbidden', 'Internal sandbox control ports cannot be exposed via preview tokens.')
  }
  const iat = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const exp = iat + input.ttlSeconds
  const payload: PreviewTokenPayload = {
    typ: 'preview',
    sid: input.sandboxId,
    sub: input.sub,
    port: input.port,
    iat,
    exp,
  }
  const key = deriveKey(pepper, 'preview-token')
  return {
    token: signPayload(key, PREVIEW_PREFIX, payload),
    expiresAt: new Date(exp * 1000).toISOString(),
  }
}

export function verifyPreviewToken(
  pepper: string,
  token: string,
  expected: { sandboxId: string; port: number; nowMs?: number },
): PreviewTokenPayload | null {
  if (INTERNAL_CONTROL_PORTS.has(expected.port)) return null
  const key = deriveKey(pepper, 'preview-token')
  const payload = verifySignedPayload<PreviewTokenPayload>(key, PREVIEW_PREFIX, token)
  if (!payload || payload.typ !== 'preview') return null
  if (payload.sid !== expected.sandboxId || payload.port !== expected.port) return null
  const nowSec = Math.floor((expected.nowMs ?? Date.now()) / 1000)
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null
  return payload
}

export function mintSandboxScopedToken(
  pepper: string,
  input: {
    sandboxId: string
    sub: string
    organizationId?: string
    projectId?: string
    scopes: readonly SandboxBrowserTokenScope[]
    allowedPorts?: readonly number[]
    ttlSeconds: number
    nowMs?: number
  },
): { token: string; expiresAt: string } {
  const iat = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const exp = iat + input.ttlSeconds
  const uniqueScopes = [...new Set(input.scopes)]
  const payload: ScopedSandboxTokenPayload = {
    typ: 'sandbox_scope',
    sid: input.sandboxId,
    sub: input.sub,
    ...(input.organizationId ? { orgId: input.organizationId } : {}),
    ...(input.projectId ? { pid: input.projectId } : {}),
    scopes: uniqueScopes,
    ...(input.allowedPorts && input.allowedPorts.length > 0 ? { ports: [...new Set(input.allowedPorts)] } : {}),
    jti: randomBytes(12).toString('base64url'),
    iat,
    exp,
  }
  const key = deriveKey(pepper, 'sandbox-scoped-token')
  return {
    token: signPayload(key, SCOPED_PREFIX, payload),
    expiresAt: new Date(exp * 1000).toISOString(),
  }
}

export function verifySandboxScopedToken(
  pepper: string,
  token: string,
  nowMs?: number,
): ScopedSandboxTokenPayload | null {
  const key = deriveKey(pepper, 'sandbox-scoped-token')
  const payload = verifySignedPayload<ScopedSandboxTokenPayload>(key, SCOPED_PREFIX, token)
  if (!payload || payload.typ !== 'sandbox_scope') return null
  if (typeof payload.sid !== 'string' || typeof payload.sub !== 'string') return null
  if (!Array.isArray(payload.scopes) || payload.scopes.length === 0) return null
  const nowSec = Math.floor((nowMs ?? Date.now()) / 1000)
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null
  return payload
}

/**
 * Fail-closed capability matrix enforced for every `cvs_...` scoped browser token.
 * Rejects any route outside the single bound sandbox or outside its granted scopes
 * with `403 scope_denied`.
 */
export function assertBrowserTokenRouteAccess(
  scope: SandboxTokenScopeContext,
  method: string,
  rawUrl: string,
): void {
  const pathname = rawUrl.split('?', 1)[0] ?? ''
  if (pathname.includes('..') || /%2e|%2f|%5c|\\/i.test(pathname)) {
    throw new AppError(403, 'scope_denied', 'Path traversal or encoded path separators are not permitted with scoped browser tokens.')
  }
  const upper = method.toUpperCase()
  const match = /^\/api\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(pathname)
  if (!match) {
    throw new AppError(
      403,
      'scope_denied',
      'Scoped sandbox browser tokens can only access endpoints on their bound sandbox.',
      { details: { sandboxId: scope.sandboxId, allowedScopes: scope.scopes } },
    )
  }

  let targetSandboxId: string
  try {
    targetSandboxId = decodeURIComponent(match[1]!)
  } catch {
    throw new AppError(403, 'scope_denied', 'Invalid sandbox identifier in scoped token request.')
  }
  if (targetSandboxId !== scope.sandboxId) {
    throw new AppError(
      403,
      'scope_denied',
      'This browser token is scoped to a different sandbox.',
      { details: { tokenSandboxId: scope.sandboxId } },
    )
  }

  const suffix = match[2] ?? ''
  const granted = new Set(scope.scopes)

  // Allow reading metadata/state of the single bound sandbox so browser widgets know running/paused state.
  if (suffix === '' && upper === 'GET') return

  // `exec` capability
  if (
    (suffix === '/commands' && upper === 'POST') ||
    ((suffix === '/code' || suffix === '/code/stream') && upper === 'POST') ||
    (suffix === '/code/languages' && upper === 'GET') ||
    (suffix === '/processes' && upper === 'GET') ||
    (/^\/processes\/\d+\/output(\/stream)?$/.test(suffix) && upper === 'GET') ||
    (/^\/processes\/\d+\/stdin$/.test(suffix) && upper === 'POST') ||
    (/^\/processes\/\d+$/.test(suffix) && upper === 'DELETE')
  ) {
    if (granted.has('exec')) return
    throw new AppError(403, 'scope_denied', 'This browser token does not include the "exec" scope.', {
      details: { requiredScope: 'exec', grantedScopes: scope.scopes },
    })
  }

  // `pty` capability
  if (suffix === '/pty' && upper === 'GET') {
    if (granted.has('pty')) return
    throw new AppError(403, 'scope_denied', 'This browser token does not include the "pty" scope.', {
      details: { requiredScope: 'pty', grantedScopes: scope.scopes },
    })
  }

  // `files` capability
  if (
    (suffix === '/files' && (upper === 'GET' || upper === 'POST' || upper === 'DELETE')) ||
    (suffix === '/files/upload' && upper === 'POST') ||
    (suffix === '/files/download' && upper === 'GET') ||
    ((suffix === '/files/list' || suffix === '/files/info' || suffix === '/files/exists' || suffix === '/files/watch') && upper === 'GET') ||
    ((suffix === '/files/mkdir' || suffix === '/files/move') && upper === 'POST')
  ) {
    if (granted.has('files')) return
    throw new AppError(403, 'scope_denied', 'This browser token does not include the "files" scope.', {
      details: { requiredScope: 'files', grantedScopes: scope.scopes },
    })
  }

  // `ports` capability — deliberately excludes `GET /preview-urls`, which returns
  // the permanent sandbox-wide `trafficAccessToken` that would bypass `allowedPorts` and TTL.
  if (
    (suffix === '/preview-token' && upper === 'POST') ||
    (/^\/exposed-ports\/\d+$/.test(suffix) && upper === 'GET')
  ) {
    if (!granted.has('ports')) {
      throw new AppError(403, 'scope_denied', 'This browser token does not include the "ports" scope.', {
        details: { requiredScope: 'ports', grantedScopes: scope.scopes },
      })
    }
    const portMatch = /^\/exposed-ports\/(\d+)$/.exec(suffix)
    if (portMatch && scope.allowedPorts && scope.allowedPorts.length > 0) {
      const requestedPort = Number(portMatch[1])
      if (!scope.allowedPorts.includes(requestedPort)) {
        throw new AppError(403, 'scope_denied', `Port ${requestedPort} is not in this token's allowedPorts.`, {
          details: { requestedPort, allowedPorts: scope.allowedPorts },
        })
      }
    }
    return
  }

  // Fail closed on everything else (kill, pause, fork, snapshots, volumes, network, minting new tokens, etc.)
  throw new AppError(
    403,
    'scope_denied',
    `Operation ${upper} ${pathname} is not permitted with a scoped sandbox browser token.`,
    { details: { grantedScopes: scope.scopes } },
  )
}

/**
 * Standalone self-hosted authentication plugin for `@corevelos/oss-api`.
 *
 * Supports three single-tenant auth modes with ZERO external IdP / WorkOS:
 *  - `local` (default): single local admin email/password hashed with Node's
 *    built-in `crypto.scrypt` + HMAC-signed `HttpOnly` session cookie + CSRF.
 *    First boot unlocks `POST /api/v1/auth/setup` until 1 admin exists.
 *  - `api-key`: E2B-dashboard style login exchanging a `cv_...` API key for an
 *    HMAC-sealed `HttpOnly` cookie + CSRF.
 *  - `none`: pre-authenticated local admin strictly restricted to loopback IPs
 *    (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) unless `COREVELOS_ALLOW_INSECURE_NO_AUTH=true`.
 *
 * Every mode also accepts:
 *  - `Authorization: Bearer cv_...` API keys (and WebSocket subprotocol `corevelos.bearer.<token>`)
 *  - Short-lived single-sandbox scoped browser tokens (`cvs_...`) via Bearer header,
 *    WebSocket subprotocol, or `GET`-only `?token=cvs_...` query parameter (exact Cloud parity).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify'
import fp from 'fastify-plugin'
import {
  isApiKeyToken,
  LocalAuthApiKeyLoginBodySchema,
  LocalAuthLoginBodySchema,
  LocalAuthSessionSchema,
  LocalAuthSetupBodySchema,
  LocalAuthStatusResponseSchema,
  PTY_BEARER_SUBPROTOCOL_PREFIX,
} from '@corevelos/contract'
import type { Db } from '@corevelos/control-plane/db/pool.js'
import { AppError, badRequest, conflict, forbidden, unauthorized } from '@corevelos/control-plane/errors.js'
import type { ApiKeyVerifier, AuthActor } from '@corevelos/control-plane/ports/auth.js'
import {
  assertBrowserTokenRouteAccess,
  isSandboxScopedToken,
  verifySandboxScopedToken,
} from '@corevelos/control-plane/services/sandboxScopedTokens.js'
import type { OssConfig } from './config.js'

const scrypt = promisify(scryptCb)

/** Fixed single-tenant principal/workspace id shared by browser sessions and API keys. */
export const OSS_LOCAL_SUBJECT_ID = 'local'

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/-]+=*$/
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

export async function hashLocalPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const derived = (await scrypt(password, salt, 64)) as Buffer
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

export async function verifyLocalPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const salt = Buffer.from(parts[1]!, 'base64url')
  const expected = Buffer.from(parts[2]!, 'base64url')
  const actual = (await scrypt(password, salt, expected.length)) as Buffer
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false
  return LOOPBACK_IPS.has(ip.trim())
}

function isHttpsRequest(config: OssConfig, request: FastifyRequest): boolean {
  if (config.AUTH_COOKIE_SECURE) return true
  if (config.PUBLIC_API_URL) return config.PUBLIC_API_URL.startsWith('https://')
  return request.protocol === 'https'
}

function signSessionToken(secret: string, sessionId: string): string {
  const mac = createHmac('sha256', secret).update(`cv-oss-session:${sessionId}`).digest('base64url')
  return `ls_${sessionId}.${mac}`
}

function verifySessionToken(secret: string, cookieValue: string): string | null {
  if (!cookieValue.startsWith('ls_')) return null
  const rest = cookieValue.slice(3)
  const dot = rest.indexOf('.')
  if (dot <= 0 || dot === rest.length - 1) return null
  const sessionId = rest.slice(0, dot)
  const provided = rest.slice(dot + 1)
  const expected = createHmac('sha256', secret).update(`cv-oss-session:${sessionId}`).digest('base64url')
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  return sessionId
}

function deriveCookieAesKey(secret: string): Buffer {
  return createHash('sha256').update(`cv-oss-apikey-cookie:${secret}`).digest()
}

function sealApiKeyCookie(secret: string, apiKey: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveCookieAesKey(secret), iv)
  const enc = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `ak_${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`
}

function unsealApiKeyCookie(secret: string, cookieValue: string): string | null {
  if (!cookieValue.startsWith('ak_')) return null
  const parts = cookieValue.slice(3).split('.')
  if (parts.length !== 3) return null
  try {
    const iv = Buffer.from(parts[0]!, 'base64url')
    const tag = Buffer.from(parts[1]!, 'base64url')
    const data = Buffer.from(parts[2]!, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', deriveCookieAesKey(secret), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

function bearerFromSubprotocol(request: FastifyRequest): string | undefined {
  if (request.headers.upgrade?.toLowerCase() !== 'websocket') return undefined
  const header = request.headers['sec-websocket-protocol']
  if (header === undefined) return undefined
  const offered = (Array.isArray(header) ? header.join(',') : header).split(',')
  for (const entry of offered) {
    const trimmed = entry.trim()
    if (!trimmed.startsWith(PTY_BEARER_SUBPROTOCOL_PREFIX)) continue
    const token = trimmed.slice(PTY_BEARER_SUBPROTOCOL_PREFIX.length)
    if (!TOKEN_SHAPE.test(token)) {
      throw unauthorized(`Malformed bearer subprotocol. Expected "${PTY_BEARER_SUBPROTOCOL_PREFIX}<access_token>".`)
    }
    return token
  }
  return undefined
}

function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization
  if (header !== undefined) {
    const match = /^Bearer[ ]+(?<token>[A-Za-z0-9._~+/-]+=*)$/i.exec(header.trim())
    const token = match?.groups?.token
    if (!token) {
      throw unauthorized('Malformed Authorization header. Expected "Bearer <token>".')
    }
    return token
  }
  const subprotocol = bearerFromSubprotocol(request)
  if (subprotocol !== undefined) return subprotocol
  return null
}

function makeLocalAdminActor(email: string): AuthActor {
  return {
    sub: OSS_LOCAL_SUBJECT_ID,
    scopeId: OSS_LOCAL_SUBJECT_ID,
    email,
    canSeeHostMetadata: true,
    claims: { sub: OSS_LOCAL_SUBJECT_ID, email },
  }
}

export interface LocalAuthPluginOptions {
  db: Db
  keys: ApiKeyVerifier
  config: OssConfig
  internalUser?: (request: FastifyRequest) => Promise<AuthActor> | AuthActor | undefined
}

const localAuthPlugin: FastifyPluginAsync<LocalAuthPluginOptions> = async (fastify, opts) => {
  const { db, keys, config } = opts

  function setSessionCookies(request: FastifyRequest, reply: FastifyReply, sessionCookieValue: string): void {
    const secure = isHttpsRequest(config, request)
    reply.setCookie(config.SESSION_COOKIE_NAME, sessionCookieValue, {
      path: '/',
      httpOnly: true,
      secure,
      sameSite: 'lax',
      maxAge: config.SESSION_TTL_SECONDS,
    })
    reply.setCookie(config.AUTH_CSRF_COOKIE_NAME, randomBytes(32).toString('base64url'), {
      path: '/',
      httpOnly: false,
      secure,
      sameSite: 'lax',
      maxAge: config.SESSION_TTL_SECONDS,
    })
  }

  function clearSessionCookies(request: FastifyRequest, reply: FastifyReply): void {
    const secure = isHttpsRequest(config, request)
    reply.clearCookie(config.SESSION_COOKIE_NAME, { path: '/', httpOnly: true, secure, sameSite: 'lax' })
    reply.clearCookie(config.AUTH_CSRF_COOKIE_NAME, { path: '/', httpOnly: false, secure, sameSite: 'lax' })
  }

  function requireCsrf(request: FastifyRequest): void {
    if (!UNSAFE_METHODS.has(request.method.toUpperCase())) return
    const cookieToken = request.cookies?.[config.AUTH_CSRF_COOKIE_NAME]
    const rawHeader = request.headers['x-csrf-token']
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
    if (
      typeof cookieToken !== 'string' ||
      cookieToken.length < 16 ||
      typeof headerToken !== 'string' ||
      headerToken.length !== cookieToken.length ||
      !timingSafeEqual(Buffer.from(cookieToken, 'utf8'), Buffer.from(headerToken, 'utf8'))
    ) {
      throw forbidden('Invalid or missing X-CSRF-Token header.')
    }
  }

  async function verifyAccessToken(token: string): Promise<AuthActor> {
    // 1. Short-lived single-sandbox scoped browser token (`cvs_...`)
    if (isSandboxScopedToken(token)) {
      const verified = verifySandboxScopedToken(config.API_KEY_PEPPER, token)
      if (verified === null) {
        throw unauthorized('Invalid or expired sandbox browser token.')
      }
      return {
        sub: verified.sub,
        scopeId: verified.orgId ?? verified.sub,
        ...(verified.orgId ? { organizationId: verified.orgId } : {}),
        ...(verified.pid ? { keyProjectId: verified.pid } : {}),
        claims: { sub: verified.sub, sid: verified.sid, jti: verified.jti },
        viaApiKey: true,
        sandboxTokenScope: {
          sandboxId: verified.sid,
          scopes: verified.scopes,
          ...(verified.ports ? { allowedPorts: verified.ports } : {}),
        },
      }
    }

    // 2. Standard Corevelos API key (`cv_<id>_<secret>`)
    if (isApiKeyToken(token)) {
      const key = await keys.verify(token)
      if (key === null) {
        throw unauthorized('Invalid API key: unknown, expired, revoked, or mistyped.')
      }
      return {
        sub: key.subjectId,
        scopeId: key.organizationId ?? key.subjectId,
        ...(key.organizationId ? { organizationId: key.organizationId } : {}),
        claims: { sub: key.subjectId, cvk: key.keyId },
        viaApiKey: true,
        apiKeyId: key.keyId,
        canSeeHostMetadata: true,
        ...(key.projectId === null ? {} : { keyProjectId: key.projectId }),
      }
    }

    throw unauthorized('Unsupported bearer token. Supply a Corevelos API key (`cv_...`) or sandbox browser token (`cvs_...`).')
  }

  async function resolveCookieActor(request: FastifyRequest): Promise<AuthActor | null> {
    const cookieVal = request.cookies?.[config.SESSION_COOKIE_NAME]
    if (!cookieVal) return null

    if (cookieVal.startsWith('ls_')) {
      const sessionId = verifySessionToken(config.SESSION_SECRET, cookieVal)
      if (!sessionId) return null
      const now = Date.now()
      const { rows } = await db.query<{ email: string }>(
        `SELECT u.email
         FROM oss_local_sessions s
         JOIN oss_local_users u ON u.id = s.user_id
         WHERE s.session_id = $1 AND s.expires_at > $2`,
        [sessionId, now],
      )
      const row = rows[0]
      if (!row) return null
      return makeLocalAdminActor(row.email)
    }

    if (cookieVal.startsWith('ak_')) {
      const apiKey = unsealApiKeyCookie(config.SESSION_SECRET, cookieVal)
      if (!apiKey || !isApiKeyToken(apiKey)) return null
      const key = await keys.verify(apiKey)
      if (!key) return null
      // Signed-in via API-key mode cookie: acts as local operator with full dashboard access.
      return {
        sub: key.subjectId,
        scopeId: key.subjectId,
        email: 'api-key@localhost',
        canSeeHostMetadata: true,
        claims: { sub: key.subjectId, cvk: key.keyId },
        ...(key.projectId === null ? {} : { keyProjectId: key.projectId }),
      }
    }

    return null
  }

  const authenticate: preHandlerAsyncHookHandler = async (request) => {
    const internal = opts.internalUser?.(request)
    if (internal !== undefined) {
      request.user = await internal
      return
    }

    // 1. Authorization: Bearer or WebSocket subprotocol
    const bearer = extractBearerToken(request)
    if (bearer !== null) {
      request.user = await verifyAccessToken(bearer)
      if (request.user.sandboxTokenScope !== undefined) {
        assertBrowserTokenRouteAccess(request.user.sandboxTokenScope, request.method, request.url)
      }
      return
    }

    // 2. GET-only `?token=cvs_...` for native browser EventSource / WebSocket PTY
    const queryToken = (request.query as Record<string, unknown> | undefined)?.token
    if (request.method === 'GET' && typeof queryToken === 'string' && isSandboxScopedToken(queryToken)) {
      request.user = await verifyAccessToken(queryToken)
      if (request.user.sandboxTokenScope !== undefined) {
        assertBrowserTokenRouteAccess(request.user.sandboxTokenScope, request.method, request.url)
      }
      return
    }

    // 3. HttpOnly local session or API-key cookie (+ double-submit CSRF on unsafe methods)
    const cookieActor = await resolveCookieActor(request)
    if (cookieActor !== null) {
      requireCsrf(request)
      request.user = cookieActor
      return
    }

    // 4. Optional `COREVELOS_AUTH_MODE=none` (strictly loopback unless explicitly unlocked)
    if (config.COREVELOS_AUTH_MODE === 'none') {
      if (!config.COREVELOS_ALLOW_INSECURE_NO_AUTH && !isLoopbackIp(request.ip)) {
        throw forbidden(
          'COREVELOS_AUTH_MODE=none only allows loopback connections (127.0.0.1 / ::1). Set COREVELOS_AUTH_MODE=local or COREVELOS_ALLOW_INSECURE_NO_AUTH=true.',
        )
      }
      request.user = makeLocalAdminActor('admin@localhost')
      return
    }

    throw unauthorized(
      request.headers.upgrade?.toLowerCase() === 'websocket'
        ? `Missing credential. Sign in or offer "${PTY_BEARER_SUBPROTOCOL_PREFIX}<api_key>" as a subprotocol.`
        : 'Authentication required. Sign in or send "Authorization: Bearer <api_key>".',
    )
  }

  fastify.decorate('authenticate', authenticate)
  fastify.decorate('verifyAccessToken', verifyAccessToken)

  // ── Self-hosted Local Auth HTTP Routes (`/api/v1/auth/*`) ─────────────────
  fastify.get('/api/v1/auth/status', async (request) => {
    const { rows } = await db.query<{ count: string }>('SELECT count(*)::text AS count FROM oss_local_users')
    const userCount = Number(rows[0]?.count ?? '0')
    const needsSetup = config.COREVELOS_AUTH_MODE === 'local' && userCount === 0

    let actor = await resolveCookieActor(request)
    if (actor === null && config.COREVELOS_AUTH_MODE === 'none') {
      if (config.COREVELOS_ALLOW_INSECURE_NO_AUTH || isLoopbackIp(request.ip)) {
        actor = makeLocalAdminActor('admin@localhost')
      }
    }

    return LocalAuthStatusResponseSchema.parse({
      mode: config.COREVELOS_AUTH_MODE,
      needsSetup,
      authenticated: actor !== null,
      user: actor ? { id: actor.sub, email: actor.email ?? 'admin@localhost' } : null,
    })
  })

  fastify.post('/api/v1/auth/setup', async (request, reply) => {
    if (config.COREVELOS_AUTH_MODE !== 'local') {
      throw badRequest('Initial admin setup is only available when COREVELOS_AUTH_MODE=local.')
    }
    const parsed = LocalAuthSetupBodySchema.safeParse(request.body)
    if (!parsed.success) {
      throw badRequest('Enter a valid email address and a password of at least 10 characters.')
    }
    const email = parsed.data.email.toLowerCase()
    const passwordHash = await hashLocalPassword(parsed.data.password)
    const now = Date.now()

    const sessionId = randomBytes(24).toString('base64url')
    const expiresAt = now + config.SESSION_TTL_SECONDS * 1000

    await db.withTransaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(704192, 1)')
      const existing = await tx.query<{ count: string }>('SELECT count(*)::text AS count FROM oss_local_users')
      if (Number(existing.rows[0]?.count ?? '0') > 0) {
        throw conflict('Local admin account is already configured. Sign in instead.')
      }
      await tx.query(
        `INSERT INTO oss_local_users (id, email, password_hash, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4)`,
        [OSS_LOCAL_SUBJECT_ID, email, passwordHash, now],
      )
      await tx.query(
        `INSERT INTO oss_local_sessions (session_id, user_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [sessionId, OSS_LOCAL_SUBJECT_ID, now, expiresAt],
      )
    })

    setSessionCookies(request, reply, signSessionToken(config.SESSION_SECRET, sessionId))
    return reply.code(201).send(
      LocalAuthSessionSchema.parse({
        authenticated: true,
        mode: config.COREVELOS_AUTH_MODE,
        user: { id: OSS_LOCAL_SUBJECT_ID, email },
      }),
    )
  })

  fastify.post('/api/v1/auth/login', async (request, reply) => {
    if (config.COREVELOS_AUTH_MODE !== 'local') {
      throw badRequest('Email/password login is only available when COREVELOS_AUTH_MODE=local.')
    }
    const parsed = LocalAuthLoginBodySchema.safeParse(request.body)
    if (!parsed.success) {
      throw badRequest('Enter a valid email address and password.')
    }
    const email = parsed.data.email.toLowerCase()
    const { rows } = await db.query<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM oss_local_users WHERE email = $1',
      [email],
    )
    const user = rows[0]
    if (!user || !(await verifyLocalPassword(parsed.data.password, user.password_hash))) {
      throw unauthorized('Invalid email or password.')
    }
    const now = Date.now()
    const sessionId = randomBytes(24).toString('base64url')
    await db.query(
      `INSERT INTO oss_local_sessions (session_id, user_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [sessionId, user.id, now, now + config.SESSION_TTL_SECONDS * 1000],
    )
    setSessionCookies(request, reply, signSessionToken(config.SESSION_SECRET, sessionId))
    return LocalAuthSessionSchema.parse({
      authenticated: true,
      mode: config.COREVELOS_AUTH_MODE,
      user: { id: user.id, email: user.email },
    })
  })

  fastify.post('/api/v1/auth/api-key', async (request, reply) => {
    if (config.COREVELOS_AUTH_MODE !== 'api-key') {
      throw badRequest('API-key dashboard login is only available when COREVELOS_AUTH_MODE=api-key.')
    }
    const parsed = LocalAuthApiKeyLoginBodySchema.safeParse(request.body)
    if (!parsed.success || !isApiKeyToken(parsed.data.apiKey)) {
      throw unauthorized('Enter a valid Corevelos API key (`cv_...`).')
    }
    const verified = await keys.verify(parsed.data.apiKey)
    if (!verified) {
      throw unauthorized('Invalid, expired, or revoked API key.')
    }
    setSessionCookies(request, reply, sealApiKeyCookie(config.SESSION_SECRET, parsed.data.apiKey))
    return LocalAuthSessionSchema.parse({
      authenticated: true,
      mode: config.COREVELOS_AUTH_MODE,
      user: { id: verified.subjectId, email: 'api-key@localhost' },
    })
  })

  fastify.post('/api/v1/auth/logout', async (request, reply) => {
    const cookieVal = request.cookies?.[config.SESSION_COOKIE_NAME]
    if (cookieVal) {
      requireCsrf(request)
      if (cookieVal.startsWith('ls_')) {
        const sessionId = verifySessionToken(config.SESSION_SECRET, cookieVal)
        if (sessionId) {
          await db.query('DELETE FROM oss_local_sessions WHERE session_id = $1', [sessionId])
        }
      }
    }
    clearSessionCookies(request, reply)
    return reply.code(204).send()
  })
}

export default fp(localAuthPlugin, { name: 'corevelos-oss-local-auth', fastify: '5.x' })

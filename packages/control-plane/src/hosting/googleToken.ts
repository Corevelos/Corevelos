import { createPrivateKey, createSign, type KeyObject } from 'node:crypto'
import { z } from 'zod'

/**
 * Short-lived Google OAuth2 access tokens for Docker registries hosted on
 * Artifact Registry (`*-docker.pkg.dev`) or Container Registry (`gcr.io`).
 *
 * A long-lived service-account JSON key never leaves the control plane: the
 * control plane signs a JWT-bearer assertion and hands guests only a token that
 * expires within an hour (`oauth2accesstoken` registry username).
 */

export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
const ASSERTION_SECONDS = 3600
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000

const serviceAccountSchema = z.object({
  type: z.literal('service_account').optional(),
  client_email: z.email().max(320),
  private_key: z.string().min(64).max(16_384),
  private_key_id: z.string().max(128).optional(),
  token_uri: z.string().max(512).optional(),
})

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/),
  expires_in: z.number().int().positive().max(86_400).optional(),
  token_type: z.string().optional(),
})

export interface GoogleServiceAccountKey {
  clientEmail: string
  privateKey: KeyObject
  privateKeyId?: string
  tokenUri: string
}

export class GoogleTokenError extends Error {}

/** True for Google-hosted Docker registries that accept `oauth2accesstoken`. */
export function isGoogleRegistryHost(registry: string): boolean {
  const host = registry.toLowerCase().replace(/:\d+$/, '')
  return host.endsWith('-docker.pkg.dev') || host === 'gcr.io' || host.endsWith('.gcr.io')
}

/** Only Google's own HTTPS token endpoints may receive a signed assertion. */
export function allowedTokenUri(raw: string | undefined): string {
  if (raw === undefined || raw === GOOGLE_TOKEN_URI) return GOOGLE_TOKEN_URI
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new GoogleTokenError('The service-account token_uri is not a valid URL.')
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      (host !== 'googleapis.com' && !host.endsWith('.googleapis.com'))) {
    throw new GoogleTokenError('The service-account token_uri must be an HTTPS googleapis.com endpoint.')
  }
  return url.toString()
}

/**
 * Parses Docker-style Google service-account credentials: `_json_key` with the
 * raw JSON key as password, or `_json_key_base64` with base64-encoded JSON.
 * Returns undefined for every other username so ordinary credentials pass through.
 */
export function parseGoogleServiceAccount(username: string, password: string): GoogleServiceAccountKey | undefined {
  if (username !== '_json_key' && username !== '_json_key_base64') return undefined
  let parsed: z.infer<typeof serviceAccountSchema>
  try {
    const json = username === '_json_key' ? password : Buffer.from(password.trim(), 'base64').toString('utf8')
    parsed = serviceAccountSchema.parse(JSON.parse(json))
  } catch {
    throw new GoogleTokenError('The platform registry service-account key is invalid.')
  }
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(parsed.private_key)
  } catch {
    throw new GoogleTokenError('The platform registry service-account private key is invalid.')
  }
  if (privateKey.asymmetricKeyType !== 'rsa') throw new GoogleTokenError('The service-account key must be an RSA key.')
  return {
    clientEmail: parsed.client_email, privateKey, tokenUri: allowedTokenUri(parsed.token_uri),
    ...(parsed.private_key_id ? { privateKeyId: parsed.private_key_id } : {}),
  }
}

/** Builds the RS256 JWT-bearer assertion defined by RFC 7523 and Google OAuth2. */
export function signGoogleAssertion(key: GoogleServiceAccountKey, nowSeconds: number): string {
  const header = { alg: 'RS256', typ: 'JWT', ...(key.privateKeyId ? { kid: key.privateKeyId } : {}) }
  const claims = { iss: key.clientEmail, scope: SCOPE, aud: key.tokenUri, iat: nowSeconds, exp: nowSeconds + ASSERTION_SECONDS }
  const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`
  const signer = createSign('RSA-SHA256')
  signer.update(input)
  return `${input}.${signer.sign(key.privateKey, 'base64url')}`
}

export interface GoogleAccessTokenOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
}

/** Mints and caches one service account's access token in memory. */
export class GoogleAccessTokenSource {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly timeoutMs: number
  private cached: { token: string, expiresAt: number } | undefined
  private pending: Promise<string> | undefined

  constructor(private readonly key: GoogleServiceAccountKey, options: GoogleAccessTokenOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  }

  async token(): Promise<string> {
    if (this.cached && this.now() < this.cached.expiresAt - REFRESH_MARGIN_MS) return this.cached.token
    this.pending ??= this.mint().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async mint(): Promise<string> {
    const issuedAt = this.now()
    const assertion = signGoogleAssertion(this.key, Math.floor(issuedAt / 1000))
    let response: Response
    try {
      response = await this.fetchImpl(this.key.tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch {
      throw new GoogleTokenError('Google OAuth is unreachable; could not mint a registry access token.')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new GoogleTokenError(`Google OAuth rejected the registry service account (HTTP ${response.status}).`)
    }
    const body = tokenResponseSchema.safeParse(await response.json().catch(() => null))
    if (!body.success) throw new GoogleTokenError('Google OAuth returned an invalid access token response.')
    const lifetimeMs = Math.min(body.data.expires_in ?? ASSERTION_SECONDS, ASSERTION_SECONDS) * 1000
    this.cached = { token: body.data.access_token, expiresAt: issuedAt + lifetimeMs }
    return body.data.access_token
  }
}

/**
 * API key lifecycle and verification.
 *
 * The service owns three rules the store cannot express:
 *
 *   - a mint caps the caller's active customer-managed keys (`MAX_API_KEYS_PER_SUBJECT`), so one
 *     subject cannot grow the table without bound;
 *   - verification is a two-leg constant-time operation (see `token.ts`);
 *   - `last_used_at` is touched at most once a minute per key, so the auth path
 *     adds at most one tiny write per key per minute instead of one per request.
 *
 * Verification is an uncached per-request read against Postgres followed by two
 * HMACs. Caching a verdict would be a revocation lag — the one property this
 * system must never have.
 */
import type { FastifyBaseLogger } from 'fastify'

import { MAX_API_KEYS_PER_SUBJECT } from '@corevelos/contract'

import { generateApiKey, parseApiKeyToken, secretMatches } from './token.js'
import type { ApiKeyRecord, KeyStore } from './store.js'

/** `last_used_at` granularity. Below this, the write is skipped. */
const LAST_USED_WRITE_INTERVAL_MS = 60_000

export interface KeyServiceOptions {
  store: KeyStore
  /** `API_KEY_PEPPER`. Empty means plain SHA-256 digests (dev; warned at boot). */
  pepper: string
  logger?: FastifyBaseLogger
  /** Injectable clock for tests. */
  now?: () => number
}

export interface CreatedApiKey {
  record: ApiKeyRecord
  /** The bearer token. The only copy that will ever exist. */
  token: string
}

export interface VerifiedKey {
  subjectId: string
  /** The minting session's org — the billing identity, inherited on purpose. */
  organizationId: string | null
  /**
   * The project the key is bound to (null for legacy keys, which resolve to the
   * workspace Default at use). A key-authenticated create may only reach this
   * project, and sees only its resources.
   */
  projectId: string | null
  keyId: string
  name: string
  aiAccess?: true
}

export class KeyQuotaError extends Error {
  constructor(readonly max: number) {
    super(`This account already holds ${max} active API keys. Revoke one before minting another.`)
    this.name = 'KeyQuotaError'
  }
}

export class KeyService {
  private readonly store: KeyStore
  private readonly pepper: string
  private readonly logger?: FastifyBaseLogger
  private readonly now: () => number

  constructor(options: KeyServiceOptions) {
    this.store = options.store
    this.pepper = options.pepper
    this.logger = options.logger
    this.now = options.now ?? (() => Date.now())
    if (options.pepper === '') {
      // Not fatal — the digest of a 256-bit secret is unbrute-forceable — but
      // production boots with this fault, so dev should hear about it too.
      this.logger?.warn(
        'API_KEY_PEPPER is unset: key digests are plain SHA-256. Set a pepper (32+ chars) so a leaked key store alone cannot verify a secret.',
      )
    }
  }

  /**
   * Mints a key for a subject. The secret exists only in the returned token.
   *
   * `organizationId` is the minting session's org, and it exists for exactly
   * one reason: `subjectOf` bills an org-scoped session to the org, so a key
   * minted by one must bill the same account — otherwise one user's usage
   * splits across two billing accounts depending on which credential they
   * presented. Role and permissions are deliberately NOT inherited: those are
   * authorization, and a machine credential is never an operator.
   *
   * `projectId` binds the key to one project (the E2B model): a create by this
   * key attributes to — and may only reach — that project. Null is the legacy
   * shape (resolves to the workspace Default at use); the route passes a
   * concrete id for every new mint.
   */
  async create(
    subjectId: string,
    name: string,
    organizationId: string | null = null,
    projectId: string | null = null,
    aiAccess = false,
    expiresAt: number | null = null,
  ): Promise<CreatedApiKey> {
    const createdAt = this.now()
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= createdAt)) {
      throw new RangeError('API key expiration must be in the future.')
    }
    if ((await this.store.countActive(subjectId, createdAt)) >= MAX_API_KEYS_PER_SUBJECT) {
      throw new KeyQuotaError(MAX_API_KEYS_PER_SUBJECT)
    }
    const generated = generateApiKey(this.pepper)
    await this.store.insert({
      keyId: generated.keyId,
      subjectId,
      organizationId,
      projectId,
      name,
      secretHash: generated.secretHash,
      aiAccess,
      expiresAt,
      createdAt,
    })
    return {
      token: generated.token,
      record: {
        keyId: generated.keyId,
        subjectId,
        organizationId,
        projectId,
        name,
        category: 'general',
        managed: false,
        aiAccess,
        createdAt,
        lastUsedAt: null,
        expiresAt,
        revokedAt: null,
      },
    }
  }

  async list(subjectId: string): Promise<ApiKeyRecord[]> {
    return this.store.listBySubject(subjectId)
  }

  /** Caller must authorize billing access to this workspace before resolving metadata. */
  async usageMetadata(subjectId: string, keyIds: string[]) {
    return this.store.usageMetadata(subjectId, keyIds)
  }

  /** Ownership-scoped read: another tenant's key is indistinguishable from none. */
  async get(subjectId: string, keyId: string): Promise<ApiKeyRecord | null> {
    return this.store.getBySubjectAndId(subjectId, keyId)
  }

  /**
   * Revoke. `true` when this call flipped it, `false` when it was already
   * revoked — both are success to the caller (an idempotent delete); a key that
   * was never the caller's is a 404 one layer up.
   */
  async revoke(subjectId: string, keyId: string): Promise<boolean> {
    return this.store.revoke(subjectId, keyId, this.now())
  }

  async setModelAccess(subjectId: string, keyId: string, enabled: boolean) {
    return this.store.setModelAccess(subjectId,keyId,enabled)
  }

  /** Explicit session-authorized recovery; every old runtime secret stays retired. */
  async enableManaged(subjectId: string, keyId: string): Promise<boolean> {
    return this.store.enableManaged(subjectId, keyId)
  }

  /**
   * Authenticates a presented token. `null` for anything malformed, unknown,
   * revoked — indistinguishable by design, and by timing.
   */
  async verify(token: string): Promise<VerifiedKey | null> {
    const parsed = parseApiKeyToken(token)
    if (parsed === null) return null
    const now = this.now()
    const row = await this.store.findSecret(parsed.keyId)
    const expired = row !== null && row.expiresAt !== null && row.expiresAt <= now
    if (row === null || row.revokedAt !== null || row.managed || expired) {
      // Burn the comparison anyway, so an unknown id, expired key, and wrong
      // secret cost the same. The result is already decided.
      secretMatches(parsed.secret, this.pepper, row === null ? null : row.secretHash)
      return null
    }
    if (!secretMatches(parsed.secret, this.pepper, row.secretHash)) return null
    if (row.lastUsedAt === null || now - row.lastUsedAt >= LAST_USED_WRITE_INTERVAL_MS) {
      try {
        await this.store.touch(parsed.keyId, now)
      } catch (error) {
        // A usage-timestamp write failing must never fail the request it
        // timestamps. The next eligible request retries it.
        this.logger?.warn({ keyId: parsed.keyId, err: error }, 'failed to update key last_used_at')
      }
    }
    return { subjectId: row.subjectId, organizationId: row.organizationId, projectId: row.projectId, keyId: parsed.keyId, name: row.name, ...(row.aiAccess ? { aiAccess: true as const } : {}) }
  }

  async close(): Promise<void> {
    await this.store.close()
  }
}

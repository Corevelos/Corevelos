/**
 * API key storage.
 *
 * Its own store, never a table alongside the ledger. The reason is the restore
 * drill: a ledger restore rolls a whole dataset back, and if keys lived in it a
 * rollback would resurrect revoked keys and drop newer ones — an auth state
 * change riding on a financial recovery. Two stores, two lifecycles.
 *
 * Only `secret_hash` is persisted — never a secret, never enough of one to
 * verify a guess offline without the deployment pepper.
 *
 * The schema is owned exclusively by the migration files (`0002_keys.sql`); this
 * adapter only reads and writes rows.
 */
import type { Db } from '../db/pool.js'

/** What a caller may see of a key. The secret is not in it because it is nowhere. */
export interface ApiKeyRecord {
  keyId: string
  subjectId: string
  /** The minting session's org, when it was org-scoped — the billing identity. */
  organizationId: string | null
  /**
   * The project the key is bound to. Null only for legacy keys minted before
   * project binding; those resolve to the workspace Default project at use.
   */
  projectId: string | null
  name: string
  category: 'general' | 'velos-agent'
  managed: boolean
  aiAccess: boolean
  createdAt: number
  lastUsedAt: number | null
  expiresAt: number | null
  revokedAt: number | null
}

/** The row needed to authenticate a presented token. */
export interface ApiKeySecretRow {
  subjectId: string
  organizationId: string | null
  projectId: string | null
  name: string
  category: 'general' | 'velos-agent'
  managed: boolean
  aiAccess: boolean
  secretHash: string
  expiresAt: number | null
  revokedAt: number | null
  lastUsedAt: number | null
}

export interface CreateKeyInput {
  keyId: string
  subjectId: string
  organizationId: string | null
  projectId: string | null
  name: string
  secretHash: string
  createdAt: number
  expiresAt?: number | null
  aiAccess?: boolean
}

export interface KeyStore {
  readonly kind: 'memory' | 'sqlite' | 'postgres'
  insert(input: CreateKeyInput): Promise<void>
  findSecret(keyId: string): Promise<ApiKeySecretRow | null>
  listBySubject(subjectId: string): Promise<ApiKeyRecord[]>
  getBySubjectAndId(subjectId: string, keyId: string): Promise<ApiKeyRecord | null>
  usageMetadata(subjectId: string, keyIds: string[]): Promise<Array<Pick<ApiKeyRecord, 'keyId' | 'name' | 'category'>>>
  countActive(subjectId: string, nowMs?: number): Promise<number>
  revoke(subjectId: string, keyId: string, revokedAt: number): Promise<boolean>
  setModelAccess(subjectId: string, keyId: string, enabled: boolean): Promise<boolean>
  enableManaged(subjectId: string, keyId: string): Promise<boolean>
  touch(keyId: string, at: number): Promise<void>
  close(): Promise<void>
}

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

const toRecord = (row: Row): ApiKeyRecord => ({
  keyId: str(row.key_id),
  subjectId: str(row.subject_id),
  organizationId: nullableStr(row.organization_id),
  projectId: nullableStr(row.project_id),
  name: str(row.name),
  category: row.category === 'velos-agent' ? 'velos-agent' : 'general',
  managed: row.managed === true,
  aiAccess: row.ai_access === true,
  // epoch-ms BIGINTs arrive as strings from the `pg` driver.
  createdAt: num(row.created_at),
  lastUsedAt: nullableNum(row.last_used_at),
  expiresAt: nullableNum(row.expires_at),
  revokedAt: nullableNum(row.revoked_at),
})

/**
 * The Postgres key store.
 *
 * A faithful port of `SqliteKeyStore`: the same SQL shape and the same behaviour,
 * differing only in the driver's — `?`→`$n` placeholders, `await` on every call,
 * and BIGINT epoch-ms columns coming back as strings run through `num()`.
 */
export class PgKeyStore implements KeyStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async insert(input: CreateKeyInput): Promise<void> {
    await this.db.query(
      'INSERT INTO api_keys (key_id, subject_id, organization_id, project_id, name, secret_hash, created_at, ai_access, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [input.keyId, input.subjectId, input.organizationId, input.projectId, input.name, input.secretHash, input.createdAt, input.aiAccess ?? false, input.expiresAt ?? null],
    )
  }

  async findSecret(keyId: string): Promise<ApiKeySecretRow | null> {
    const result = await this.db.query(
      'SELECT subject_id, organization_id, project_id, name, category, managed, ai_access, secret_hash, expires_at, revoked_at, last_used_at FROM api_keys WHERE key_id = $1',
      [keyId],
    )
    const row = result.rows[0]
    if (row === undefined) return null
    return {
      subjectId: str(row.subject_id),
      organizationId: nullableStr(row.organization_id),
      projectId: nullableStr(row.project_id),
      name: str(row.name),
      category: row.category === 'velos-agent' ? 'velos-agent' : 'general',
      managed: row.managed === true,
      aiAccess: row.ai_access === true,
      secretHash: str(row.secret_hash),
      expiresAt: nullableNum(row.expires_at),
      revokedAt: nullableNum(row.revoked_at),
      lastUsedAt: nullableNum(row.last_used_at),
    }
  }

  async listBySubject(subjectId: string): Promise<ApiKeyRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM api_keys WHERE subject_id = $1 ORDER BY created_at DESC, key_id',
      [subjectId],
    )
    return result.rows.map(toRecord)
  }

  async getBySubjectAndId(subjectId: string, keyId: string): Promise<ApiKeyRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM api_keys WHERE subject_id = $1 AND key_id = $2',
      [subjectId, keyId],
    )
    const row = result.rows[0]
    return row === undefined ? null : toRecord(row)
  }

  async usageMetadata(subjectId: string, keyIds: string[]): Promise<Array<Pick<ApiKeyRecord, 'keyId' | 'name' | 'category'>>> {
    const result = await this.db.query(`SELECT key_id,name,category FROM api_keys
      WHERE COALESCE(organization_id,subject_id)=$1 AND key_id=ANY($2::text[])`, [subjectId, keyIds])
    return result.rows.map(row => ({ keyId: str(row.key_id), name: str(row.name),
      category: row.category === 'velos-agent' ? 'velos-agent' : 'general' }))
  }

  async countActive(subjectId: string, nowMs = Date.now()): Promise<number> {
    const result = await this.db.query(
      'SELECT count(*) AS c FROM api_keys WHERE subject_id = $1 AND revoked_at IS NULL AND NOT managed AND (expires_at IS NULL OR expires_at > $2)',
      [subjectId, nowMs],
    )
    // COUNT(*) comes back as a BIGINT string.
    return num((result.rows[0] ?? { c: 0 }).c)
  }

  async revoke(subjectId: string, keyId: string, revokedAt: number): Promise<boolean> {
    const result = await this.db.query(
      'UPDATE api_keys SET revoked_at = $1 WHERE subject_id = $2 AND key_id = $3 AND revoked_at IS NULL',
      [revokedAt, subjectId, keyId],
    )
    return result.rowCount > 0
  }

  async setModelAccess(subjectId: string, keyId: string, enabled: boolean): Promise<boolean> {
    return (await this.db.query('UPDATE api_keys SET ai_access=$3 WHERE subject_id=$1 AND key_id=$2 AND NOT managed AND revoked_at IS NULL', [subjectId,keyId,enabled])).rowCount > 0
  }

  async enableManaged(subjectId: string, keyId: string): Promise<boolean> {
    return this.db.withTransaction(async tx => {
      const identity = await tx.query(`SELECT key_id FROM api_keys
        WHERE key_id=$1 AND subject_id=$2 AND managed AND revoked_at IS NOT NULL FOR UPDATE`, [keyId, subjectId])
      if (!identity.rowCount) return false
      // Re-enabling the identity must never resurrect a previously issued token.
      await tx.query('DELETE FROM velos_mcp_credentials WHERE key_id=$1', [keyId])
      await tx.query('UPDATE api_keys SET revoked_at=NULL WHERE key_id=$1', [keyId])
      return true
    })
  }

  async touch(keyId: string, at: number): Promise<void> {
    // Unconditional: the one-minute throttle is the service's decision, made
    // before calling this, so the read it based on is the same one that gates.
    await this.db.query('UPDATE api_keys SET last_used_at = $1 WHERE key_id = $2', [at, keyId])
  }

  // The shared pool's lifecycle belongs to the Db (owned by servicesPlugin's
  // onClose), never to a single store — several stores share one pool.
  async close(): Promise<void> {}
}

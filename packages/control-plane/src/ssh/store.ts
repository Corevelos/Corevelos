/**
 * Per-sandbox SSH access grants (tokens and customer public keys).
 *
 * Tokens are stored only as SHA-256 hashes: the plaintext is delivered once by
 * the create route and is never readable again. Key grants keep the canonical
 * OpenSSH public key so the gateway can verify a signature; the public key is
 * not secret. Both grant types expire or are revoked individually.
 */
import { randomUUID } from 'node:crypto'

import type { Db } from '../db/pool.js'
import { conflict } from '../errors.js'

export type SshAccessKind = 'token' | 'key'

export interface SshAccessRecord {
  id: string
  sandboxId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  kind: SshAccessKind
  tokenHash: string | null
  publicKey: string | null
  fingerprint: string | null
  label: string | null
  /** Guest account targeted by this grant's authorized_keys marker. Null only for legacy rows. */
  username: string | null
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
  lastUsedAt: number | null
}

export interface InsertSshAccessInput extends Omit<SshAccessRecord, 'revokedAt' | 'lastUsedAt'> {}

export interface SshAccessStore {
  readonly kind: 'memory' | 'postgres'
  insert(input: InsertSshAccessInput): Promise<void>
  getById(id: string): Promise<SshAccessRecord | null>
  findActiveToken(tokenHash: string, now: number): Promise<SshAccessRecord | null>
  findActiveKey(sandboxId: string, fingerprint: string, now: number): Promise<SshAccessRecord | null>
  listForSandbox(sandboxId: string): Promise<SshAccessRecord[]>
  revoke(id: string, sandboxId: string, at: number): Promise<boolean>
  revokeAll(sandboxId: string, kind: SshAccessKind, at: number): Promise<number>
  markUsed(id: string, at: number): Promise<void>
  /**
   * Serializes SSH mutations for one sandbox across API replicas. The
   * Postgres store uses a short-lived lease row so no connection is pinned
   * while guest provisioning runs.
   */
  withSandboxLock<T>(sandboxId: string, operation: () => Promise<T>): Promise<T>
  /**
   * Revokes expired-but-unrevoked key rows with this fingerprint so the unique
   * active-key index allows re-authorizing the same key. Returns the revoked
   * rows (for best-effort guest marker cleanup).
   */
  revokeExpiredKeyGrants(
    sandboxId: string,
    fingerprint: string,
    now: number,
  ): Promise<Array<{ id: string; username: string | null }>>
}

export class MemorySshAccessStore implements SshAccessStore {
  readonly kind = 'memory' as const
  private readonly rows = new Map<string, SshAccessRecord>()
  private readonly locks = new Map<string, Promise<void>>()

  async insert(input: InsertSshAccessInput): Promise<void> {
    if (input.kind === 'key') {
      for (const row of this.rows.values()) {
        if (
          row.kind === 'key' &&
          row.sandboxId === input.sandboxId &&
          row.fingerprint === input.fingerprint &&
          row.revokedAt === null
        ) {
          const error = new Error('duplicate active SSH key grant') as Error & { code?: string }
          error.code = '23505'
          throw error
        }
      }
    }
    this.rows.set(input.id, { ...input, revokedAt: null, lastUsedAt: null })
  }

  async getById(id: string): Promise<SshAccessRecord | null> {
    const row = this.rows.get(id)
    return row === undefined ? null : { ...row }
  }

  async findActiveToken(tokenHash: string, now: number): Promise<SshAccessRecord | null> {
    for (const row of this.rows.values()) {
      if (
        row.kind === 'token' &&
        row.tokenHash === tokenHash &&
        row.revokedAt === null &&
        (row.expiresAt === null || row.expiresAt > now)
      ) {
        return { ...row }
      }
    }
    return null
  }

  async findActiveKey(sandboxId: string, fingerprint: string, now: number): Promise<SshAccessRecord | null> {
    for (const row of this.rows.values()) {
      if (
        row.kind === 'key' &&
        row.sandboxId === sandboxId &&
        row.fingerprint === fingerprint &&
        row.revokedAt === null &&
        (row.expiresAt === null || row.expiresAt > now)
      ) {
        return { ...row }
      }
    }
    return null
  }

  async listForSandbox(sandboxId: string): Promise<SshAccessRecord[]> {
    return [...this.rows.values()]
      .filter((row) => row.sandboxId === sandboxId)
      .sort((left, right) => right.createdAt - left.createdAt)
      .map((row) => ({ ...row }))
  }

  async revoke(id: string, sandboxId: string, at: number): Promise<boolean> {
    const row = this.rows.get(id)
    if (row === undefined || row.sandboxId !== sandboxId || row.revokedAt !== null) return false
    row.revokedAt = at
    return true
  }

  async revokeAll(sandboxId: string, kind: SshAccessKind, at: number): Promise<number> {
    let count = 0
    for (const row of this.rows.values()) {
      if (row.sandboxId === sandboxId && row.kind === kind && row.revokedAt === null) {
        row.revokedAt = at
        count += 1
      }
    }
    return count
  }

  async markUsed(id: string, at: number): Promise<void> {
    const row = this.rows.get(id)
    if (row !== undefined) row.lastUsedAt = at
  }

  async withSandboxLock<T>(sandboxId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sandboxId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    const tail: Promise<void> = current.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(sandboxId, tail)
    try {
      return await current
    } finally {
      if (this.locks.get(sandboxId) === tail) this.locks.delete(sandboxId)
    }
  }

  async revokeExpiredKeyGrants(
    sandboxId: string,
    fingerprint: string,
    now: number,
  ): Promise<Array<{ id: string; username: string | null }>> {
    const revoked: Array<{ id: string; username: string | null }> = []
    for (const row of this.rows.values()) {
      if (
        row.kind === 'key' &&
        row.sandboxId === sandboxId &&
        row.fingerprint === fingerprint &&
        row.revokedAt === null &&
        row.expiresAt !== null &&
        row.expiresAt <= now
      ) {
        row.revokedAt = now
        revoked.push({ id: row.id, username: row.username })
      }
    }
    return revoked
  }
}

const COLUMNS = `id, sandbox_id, owner_sub, organization_id, project_id, kind, token_hash,
  public_key, fingerprint, label, username, created_at, expires_at, revoked_at, last_used_at`

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

function toRecord(row: Row): SshAccessRecord {
  return {
    id: str(row.id),
    sandboxId: str(row.sandbox_id),
    ownerSub: str(row.owner_sub),
    organizationId: nullableStr(row.organization_id),
    projectId: nullableStr(row.project_id),
    kind: str(row.kind) as SshAccessKind,
    tokenHash: nullableStr(row.token_hash),
    publicKey: nullableStr(row.public_key),
    fingerprint: nullableStr(row.fingerprint),
    label: nullableStr(row.label),
    username: nullableStr(row.username),
    createdAt: num(row.created_at),
    expiresAt: nullableNum(row.expires_at),
    revokedAt: nullableNum(row.revoked_at),
    lastUsedAt: nullableNum(row.last_used_at),
  }
}

export class PgSshAccessStore implements SshAccessStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async insert(input: InsertSshAccessInput): Promise<void> {
    await this.db.query(
      `INSERT INTO sandbox_ssh_access (${COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL, NULL)`,
      [
        input.id,
        input.sandboxId,
        input.ownerSub,
        input.organizationId,
        input.projectId,
        input.kind,
        input.tokenHash,
        input.publicKey,
        input.fingerprint,
        input.label,
        input.username,
        input.createdAt,
        input.expiresAt,
      ],
    )
  }

  async getById(id: string): Promise<SshAccessRecord | null> {
    const result = await this.db.query<Row>(`SELECT ${COLUMNS} FROM sandbox_ssh_access WHERE id = $1`, [id])
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async findActiveToken(tokenHash: string, now: number): Promise<SshAccessRecord | null> {
    const result = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM sandbox_ssh_access
       WHERE kind = 'token' AND token_hash = $1 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > $2)
       LIMIT 1`,
      [tokenHash, now],
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async findActiveKey(sandboxId: string, fingerprint: string, now: number): Promise<SshAccessRecord | null> {
    const result = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM sandbox_ssh_access
       WHERE kind = 'key' AND sandbox_id = $1 AND fingerprint = $2 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > $3)
       ORDER BY created_at DESC LIMIT 1`,
      [sandboxId, fingerprint, now],
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async listForSandbox(sandboxId: string): Promise<SshAccessRecord[]> {
    const result = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM sandbox_ssh_access WHERE sandbox_id = $1 ORDER BY created_at DESC`,
      [sandboxId],
    )
    return result.rows.map(toRecord)
  }

  async revoke(id: string, sandboxId: string, at: number): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE sandbox_ssh_access SET revoked_at = $3
       WHERE id = $1 AND sandbox_id = $2 AND revoked_at IS NULL`,
      [id, sandboxId, at],
    )
    return result.rowCount > 0
  }

  async revokeAll(sandboxId: string, kind: SshAccessKind, at: number): Promise<number> {
    const result = await this.db.query(
      `UPDATE sandbox_ssh_access SET revoked_at = $3
       WHERE sandbox_id = $1 AND kind = $2 AND revoked_at IS NULL`,
      [sandboxId, kind, at],
    )
    return result.rowCount
  }

  async markUsed(id: string, at: number): Promise<void> {
    await this.db.query(`UPDATE sandbox_ssh_access SET last_used_at = $2 WHERE id = $1`, [id, at])
  }

  async withSandboxLock<T>(sandboxId: string, operation: () => Promise<T>): Promise<T> {
    const token = randomUUID()
    const ttlMs = 180_000
    const deadline = Date.now() + 120_000
    for (;;) {
      const now = Date.now()
      const result = await this.db.query<{ lock_token: string }>(
        `INSERT INTO sandbox_ssh_locks (sandbox_id, lock_token, expires_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (sandbox_id) DO UPDATE
           SET lock_token = EXCLUDED.lock_token, expires_at = EXCLUDED.expires_at
           WHERE sandbox_ssh_locks.expires_at <= $4
         RETURNING lock_token`,
        [sandboxId, token, now + ttlMs, now],
      )
      if (result.rows[0]?.lock_token === token) break
      if (Date.now() >= deadline) {
        throw conflict('SSH access for this sandbox is busy; retry shortly.')
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    try {
      return await operation()
    } finally {
      await this.db
        .query(`DELETE FROM sandbox_ssh_locks WHERE sandbox_id = $1 AND lock_token = $2`, [sandboxId, token])
        .catch(() => undefined)
    }
  }

  async revokeExpiredKeyGrants(
    sandboxId: string,
    fingerprint: string,
    now: number,
  ): Promise<Array<{ id: string; username: string | null }>> {
    const result = await this.db.query<{ id: string; username: string | null }>(
      `UPDATE sandbox_ssh_access
         SET revoked_at = $3
       WHERE sandbox_id = $1 AND kind = 'key' AND fingerprint = $2
         AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $3
       RETURNING id, username`,
      [sandboxId, fingerprint, now],
    )
    return result.rows
  }
}

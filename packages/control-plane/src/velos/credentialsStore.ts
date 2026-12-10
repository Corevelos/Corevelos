/**
 * Encrypted-at-rest BYOC LLM credential store (`velos_credentials`).
 *
 * Used by OSS self-hosted Velos AI deployments where users bring their own
 * Anthropic, OpenAI, Google, OpenRouter, or OpenAI-compatible API keys instead
 * of routing through a managed billing gateway.
 *
 * Security invariants:
 * - API keys are encrypted with AES-256-GCM (`VelosCipher`) bound via AAD to
 *   `(subjectId, providerId, credentialId)` so rows cannot be transplanted.
 * - No plaintext secret column exists in Postgres and no secret is ever returned
 *   in any list/create/get DTO.
 */
import type { Db } from '../db/pool.js'
import type { SealedSecret } from './crypto.js'

export interface VelosCredentialRecord {
  id: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  providerId: string
  label: string
  baseUrl: string | null
  defaultModel: string | null
  secret: SealedSecret
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

export interface InsertVelosCredentialInput {
  id: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  providerId: string
  label: string
  baseUrl: string | null
  defaultModel?: string | null
  secret: SealedSecret
  createdAt: number
}

export interface VelosCredentialsStore {
  insert(input: InsertVelosCredentialInput): Promise<void>
  listBySubject(subjectId: string): Promise<VelosCredentialRecord[]>
  getBySubjectAndId(subjectId: string, id: string): Promise<VelosCredentialRecord | null>
  findLatestBySubjectAndProvider(subjectId: string, providerId: string): Promise<VelosCredentialRecord | null>
  touch(id: string, at: number): Promise<void>
  delete(subjectId: string, id: string): Promise<boolean>
}

type Row = Record<string, unknown>

const str = (v: unknown): string => String(v)
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v))
const nullableStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))
const nullableNum = (v: unknown): number | null => (v === null || v === undefined ? null : num(v))
const buf = (v: unknown): Buffer => (Buffer.isBuffer(v) ? v : Buffer.from(v as Uint8Array))

function toCredentialRecord(row: Row): VelosCredentialRecord {
  return {
    id: str(row.id),
    subjectId: str(row.subject_id),
    ownerSub: str(row.owner_sub),
    organizationId: nullableStr(row.organization_id),
    projectId: nullableStr(row.project_id),
    providerId: str(row.provider_id),
    label: str(row.label),
    baseUrl: nullableStr(row.base_url),
    defaultModel: nullableStr(row.default_model),
    secret: {
      iv: buf(row.iv),
      authTag: buf(row.auth_tag),
      ciphertext: buf(row.ciphertext),
    },
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    lastUsedAt: nullableNum(row.last_used_at),
  }
}

export class PgVelosCredentialsStore implements VelosCredentialsStore {
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async insert(input: InsertVelosCredentialInput): Promise<void> {
    await this.db.query(
      `INSERT INTO velos_credentials (
         id, subject_id, owner_sub, organization_id, project_id,
         provider_id, label, base_url, default_model, iv, auth_tag, ciphertext,
         created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
      [
        input.id,
        input.subjectId,
        input.ownerSub,
        input.organizationId,
        input.projectId,
        input.providerId,
        input.label,
        input.baseUrl,
        input.defaultModel ?? null,
        input.secret.iv,
        input.secret.authTag,
        input.secret.ciphertext,
        input.createdAt,
      ],
    )
  }

  async listBySubject(subjectId: string): Promise<VelosCredentialRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM velos_credentials WHERE subject_id = $1 ORDER BY created_at DESC, id',
      [subjectId],
    )
    return result.rows.map(toCredentialRecord)
  }

  async getBySubjectAndId(subjectId: string, id: string): Promise<VelosCredentialRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM velos_credentials WHERE subject_id = $1 AND id = $2',
      [subjectId, id],
    )
    return result.rows[0] ? toCredentialRecord(result.rows[0]) : null
  }

  async findLatestBySubjectAndProvider(
    subjectId: string,
    providerId: string,
  ): Promise<VelosCredentialRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM velos_credentials WHERE subject_id = $1 AND provider_id = $2 ORDER BY created_at DESC, id LIMIT 1',
      [subjectId, providerId],
    )
    return result.rows[0] ? toCredentialRecord(result.rows[0]) : null
  }

  async touch(id: string, at: number): Promise<void> {
    await this.db.query('UPDATE velos_credentials SET last_used_at = $1 WHERE id = $2', [at, id])
  }

  async delete(subjectId: string, id: string): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM velos_credentials WHERE subject_id = $1 AND id = $2',
      [subjectId, id],
    )
    return result.rowCount > 0
  }
}

export function credentialAadContext(subjectId: string, providerId: string, id: string): string {
  return `velos_cred:${subjectId}:${providerId}:${id}`
}

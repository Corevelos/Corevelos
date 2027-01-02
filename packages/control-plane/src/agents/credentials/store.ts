/**
 * PostgreSQL persistence for agent credential profiles and accounts.
 *
 * Accounts carry a sealed secret envelope; list/read methods return the
 * envelope only to the service layer, which never places it in an API
 * response. At most one account per (profile, credential) is active — enforced
 * both by the partial unique index and by serialising account mutations per
 * profile+credential with an advisory transaction lock.
 */
import { randomBytes } from 'node:crypto'

import type { AgentCredentialId } from '@corevelos/contract'

import type { Db } from '../../db/pool.js'

export interface AgentCredentialProfileRecord {
  id: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  name: string
  isDefault: boolean
  createdAt: number
  updatedAt: number
}

export interface AgentCredentialAccountRecord {
  id: string
  profileId: string
  credentialId: AgentCredentialId
  label: string
  summary: string
  secretEnvelope: string
  metadata: Record<string, string>
  active: boolean
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

export interface EnsureDefaultProfileInput {
  subjectId: string
  ownerSub: string
  organizationId: string | null
  now: number
}

export interface CreateProfileInput extends EnsureDefaultProfileInput {
  name: string
  isDefault?: boolean
}

export interface AddAccountInput {
  profileId: string
  credentialId: AgentCredentialId
  label: string
  summary: string
  secretEnvelope: string
  metadata: Record<string, string>
  active: boolean
  now: number
}

export interface AgentCredentialStore {
  ensureDefaultProfile(input: EnsureDefaultProfileInput): Promise<AgentCredentialProfileRecord>
  listProfiles(subjectId: string): Promise<AgentCredentialProfileRecord[]>
  getProfileForSubject(subjectId: string, ref: string): Promise<AgentCredentialProfileRecord | null>
  getProfileById(id: string): Promise<AgentCredentialProfileRecord | null>
  createProfile(input: CreateProfileInput): Promise<AgentCredentialProfileRecord>
  updateProfileName(
    subjectId: string,
    profileId: string,
    name: string,
    now: number,
  ): Promise<AgentCredentialProfileRecord | null>
  deleteProfile(subjectId: string, profileId: string): Promise<boolean>
  setDefaultProfile(
    subjectId: string,
    profileId: string,
    now: number,
  ): Promise<AgentCredentialProfileRecord | null>
  listAccounts(profileId: string): Promise<AgentCredentialAccountRecord[]>
  getAccountForSubject(
    subjectId: string,
    accountId: string,
  ): Promise<{ account: AgentCredentialAccountRecord; profile: AgentCredentialProfileRecord } | null>
  countAccountsByCredential(profileId: string, credentialId: AgentCredentialId): Promise<number>
  addAccount(input: AddAccountInput): Promise<AgentCredentialAccountRecord>
  activateAccount(
    subjectId: string,
    accountId: string,
    now: number,
  ): Promise<AgentCredentialAccountRecord | null>
  deleteAccount(subjectId: string, accountId: string, now: number): Promise<boolean>
  markAccountsUsed(accountIds: readonly string[], now: number): Promise<void>
}

function str(value: unknown): string {
  return String(value)
}
function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}
function num(value: unknown): number {
  return Number(value)
}
function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function parseMetadata(value: unknown): Record<string, string> {
  let raw = value
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      return {}
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key] = entry
  }
  return out
}

function toProfile(row: Record<string, unknown>): AgentCredentialProfileRecord {
  return {
    id: str(row.id),
    subjectId: str(row.subject_id),
    ownerSub: str(row.owner_sub),
    organizationId: nullableStr(row.organization_id),
    name: str(row.name),
    isDefault: row.is_default === true,
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  }
}

function toAccount(row: Record<string, unknown>): AgentCredentialAccountRecord {
  return {
    id: str(row.id),
    profileId: str(row.profile_id),
    credentialId: str(row.credential_id) as AgentCredentialId,
    label: str(row.label ?? ''),
    summary: str(row.summary ?? ''),
    secretEnvelope: str(row.secret_envelope),
    metadata: parseMetadata(row.metadata),
    active: row.is_active === true,
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    lastUsedAt: nullableNum(row.last_used_at),
  }
}

function newId(prefix: string): string {
  return `${prefix}${randomBytes(12).toString('hex')}`
}

function advisoryKey(value: string): string {
  return `agent-credentials:${value}`
}

export class PgAgentCredentialStore implements AgentCredentialStore {
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async ensureDefaultProfile(input: EnsureDefaultProfileInput): Promise<AgentCredentialProfileRecord> {
    return this.db.withTransaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        advisoryKey(`default:${input.subjectId}`),
      ])
      const existing = await tx.query(
        'SELECT * FROM agent_credential_profiles WHERE subject_id = $1 AND is_default LIMIT 1',
        [input.subjectId],
      )
      if (existing.rows[0] !== undefined) return toProfile(existing.rows[0])
      const inserted = await tx.query(
        `INSERT INTO agent_credential_profiles
           (id, subject_id, owner_sub, organization_id, name, is_default, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, $6, $6)
         RETURNING *`,
        [
          newId('prf_'),
          input.subjectId,
          input.ownerSub,
          input.organizationId,
          'default',
          input.now,
        ],
      )
      return toProfile(inserted.rows[0] as Record<string, unknown>)
    })
  }

  async listProfiles(subjectId: string): Promise<AgentCredentialProfileRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM agent_credential_profiles
       WHERE subject_id = $1
       ORDER BY is_default DESC, created_at ASC, id ASC`,
      [subjectId],
    )
    return result.rows.map((row) => toProfile(row))
  }

  async getProfileForSubject(
    subjectId: string,
    ref: string,
  ): Promise<AgentCredentialProfileRecord | null> {
    const result = await this.db.query(
      `SELECT * FROM agent_credential_profiles
       WHERE subject_id = $1 AND (id = $2 OR name = $2)
       ORDER BY (id = $2) DESC
       LIMIT 1`,
      [subjectId, ref],
    )
    const row = result.rows[0]
    return row === undefined ? null : toProfile(row)
  }

  async getProfileById(id: string): Promise<AgentCredentialProfileRecord | null> {
    const result = await this.db.query('SELECT * FROM agent_credential_profiles WHERE id = $1', [id])
    const row = result.rows[0]
    return row === undefined ? null : toProfile(row)
  }

  async createProfile(input: CreateProfileInput): Promise<AgentCredentialProfileRecord> {
    const inserted = await this.db.query(
      `INSERT INTO agent_credential_profiles
         (id, subject_id, owner_sub, organization_id, name, is_default, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       RETURNING *`,
      [
        newId('prf_'),
        input.subjectId,
        input.ownerSub,
        input.organizationId,
        input.name,
        input.isDefault === true,
        input.now,
      ],
    )
    return toProfile(inserted.rows[0] as Record<string, unknown>)
  }

  async updateProfileName(
    subjectId: string,
    profileId: string,
    name: string,
    now: number,
  ): Promise<AgentCredentialProfileRecord | null> {
    const result = await this.db.query(
      `UPDATE agent_credential_profiles
       SET name = $3, updated_at = $4
       WHERE id = $1 AND subject_id = $2
       RETURNING *`,
      [profileId, subjectId, name, now],
    )
    const row = result.rows[0]
    return row === undefined ? null : toProfile(row)
  }

  async deleteProfile(subjectId: string, profileId: string): Promise<boolean> {
    const result = await this.db.query(
      'DELETE FROM agent_credential_profiles WHERE id = $1 AND subject_id = $2 RETURNING id',
      [profileId, subjectId],
    )
    return result.rows.length > 0
  }

  async setDefaultProfile(
    subjectId: string,
    profileId: string,
    now: number,
  ): Promise<AgentCredentialProfileRecord | null> {
    return this.db.withTransaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        advisoryKey(`default:${subjectId}`),
      ])
      const target = await tx.query(
        'SELECT * FROM agent_credential_profiles WHERE id = $1 AND subject_id = $2 FOR UPDATE',
        [profileId, subjectId],
      )
      const row = target.rows[0]
      if (row === undefined) return null
      await tx.query(
        `UPDATE agent_credential_profiles
         SET is_default = FALSE, updated_at = $2
         WHERE subject_id = $1 AND is_default AND id <> $3`,
        [subjectId, now, profileId],
      )
      const updated = await tx.query(
        `UPDATE agent_credential_profiles
         SET is_default = TRUE, updated_at = $3
         WHERE id = $1 AND subject_id = $2
         RETURNING *`,
        [profileId, subjectId, now],
      )
      return toProfile(updated.rows[0] as Record<string, unknown>)
    })
  }

  async listAccounts(profileId: string): Promise<AgentCredentialAccountRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM agent_credential_accounts
       WHERE profile_id = $1
       ORDER BY created_at ASC, id ASC`,
      [profileId],
    )
    return result.rows.map((row) => toAccount(row))
  }

  async getAccountForSubject(
    subjectId: string,
    accountId: string,
  ): Promise<{ account: AgentCredentialAccountRecord; profile: AgentCredentialProfileRecord } | null> {
    const result = await this.db.query(
      `SELECT a.*, p.id AS p_id, p.subject_id AS p_subject_id, p.owner_sub AS p_owner_sub,
              p.organization_id AS p_organization_id, p.name AS p_name, p.is_default AS p_is_default,
              p.created_at AS p_created_at, p.updated_at AS p_updated_at
       FROM agent_credential_accounts a
       JOIN agent_credential_profiles p ON p.id = a.profile_id
       WHERE a.id = $1 AND p.subject_id = $2`,
      [accountId, subjectId],
    )
    const row = result.rows[0]
    if (row === undefined) return null
    return {
      account: toAccount(row),
      profile: toProfile({
        id: row.p_id,
        subject_id: row.p_subject_id,
        owner_sub: row.p_owner_sub,
        organization_id: row.p_organization_id,
        name: row.p_name,
        is_default: row.p_is_default,
        created_at: row.p_created_at,
        updated_at: row.p_updated_at,
      }),
    }
  }

  async countAccountsByCredential(
    profileId: string,
    credentialId: AgentCredentialId,
  ): Promise<number> {
    const result = await this.db.query(
      'SELECT COUNT(*)::int AS count FROM agent_credential_accounts WHERE profile_id = $1 AND credential_id = $2',
      [profileId, credentialId],
    )
    return num((result.rows[0] as Record<string, unknown> | undefined)?.count ?? 0)
  }

  async addAccount(input: AddAccountInput): Promise<AgentCredentialAccountRecord> {
    return this.db.withTransaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        advisoryKey(`${input.profileId}:${input.credentialId}`),
      ])
      if (input.active) {
        await tx.query(
          `UPDATE agent_credential_accounts
           SET is_active = FALSE, updated_at = $3
           WHERE profile_id = $1 AND credential_id = $2 AND is_active`,
          [input.profileId, input.credentialId, input.now],
        )
      }
      const inserted = await tx.query(
        `INSERT INTO agent_credential_accounts
           (id, profile_id, credential_id, label, summary, secret_envelope, metadata, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $9)
         RETURNING *`,
        [
          newId('acc_'),
          input.profileId,
          input.credentialId,
          input.label,
          input.summary,
          input.secretEnvelope,
          JSON.stringify(input.metadata),
          input.active,
          input.now,
        ],
      )
      return toAccount(inserted.rows[0] as Record<string, unknown>)
    })
  }

  async activateAccount(
    subjectId: string,
    accountId: string,
    now: number,
  ): Promise<AgentCredentialAccountRecord | null> {
    return this.db.withTransaction(async (tx) => {
      const found = await tx.query(
        `SELECT a.id, a.profile_id, a.credential_id
         FROM agent_credential_accounts a
         JOIN agent_credential_profiles p ON p.id = a.profile_id
         WHERE a.id = $1 AND p.subject_id = $2`,
        [accountId, subjectId],
      )
      const row = found.rows[0]
      if (row === undefined) return null
      const profileId = str(row.profile_id)
      const credentialId = str(row.credential_id)
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        advisoryKey(`${profileId}:${credentialId}`),
      ])
      await tx.query(
        `UPDATE agent_credential_accounts
         SET is_active = FALSE, updated_at = $3
         WHERE profile_id = $1 AND credential_id = $2 AND is_active AND id <> $4`,
        [profileId, credentialId, now, accountId],
      )
      const updated = await tx.query(
        `UPDATE agent_credential_accounts
         SET is_active = TRUE, updated_at = $2
         WHERE id = $1
         RETURNING *`,
        [accountId, now],
      )
      const updatedRow = updated.rows[0]
      return updatedRow === undefined ? null : toAccount(updatedRow)
    })
  }

  async deleteAccount(subjectId: string, accountId: string, now: number): Promise<boolean> {
    return this.db.withTransaction(async (tx) => {
      const found = await tx.query(
        `SELECT a.id, a.profile_id, a.credential_id, a.is_active
         FROM agent_credential_accounts a
         JOIN agent_credential_profiles p ON p.id = a.profile_id
         WHERE a.id = $1 AND p.subject_id = $2`,
        [accountId, subjectId],
      )
      const row = found.rows[0]
      if (row === undefined) return false
      const profileId = str(row.profile_id)
      const credentialId = str(row.credential_id)
      const wasActive = row.is_active === true
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        advisoryKey(`${profileId}:${credentialId}`),
      ])
      await tx.query('DELETE FROM agent_credential_accounts WHERE id = $1', [accountId])
      if (wasActive) {
        // Fall back to the oldest remaining account for the same credential.
        const next = await tx.query(
          `SELECT id FROM agent_credential_accounts
           WHERE profile_id = $1 AND credential_id = $2
           ORDER BY created_at ASC, id ASC
           LIMIT 1`,
          [profileId, credentialId],
        )
        const nextId = next.rows[0]?.id
        if (nextId !== undefined) {
          await tx.query(
            'UPDATE agent_credential_accounts SET is_active = TRUE, updated_at = $2 WHERE id = $1',
            [nextId, now],
          )
        }
      }
      return true
    })
  }

  async markAccountsUsed(accountIds: readonly string[], now: number): Promise<void> {
    if (accountIds.length === 0) return
    await this.db.query(
      'UPDATE agent_credential_accounts SET last_used_at = $2 WHERE id = ANY($1::text[])',
      [accountIds, now],
    )
  }
}

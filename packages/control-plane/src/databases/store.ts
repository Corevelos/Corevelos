/**
 * PostgreSQL persistence store for Managed PostgreSQL instances and backups.
 *
 * Passwords are encrypted at rest via AES-256-GCM (`VelosCipher`) bound with
 * AAD `managed-database:<id>` so a ciphertext row cannot be swapped across rows.
 */
import type {
  DatabaseBackup,
  ManagedDatabaseBackupStatus,
  ManagedDatabaseBackupType,
  ManagedDatabaseEngine,
  ManagedDatabaseState,
  ManagedDatabaseVersion,
} from '@corevelos/contract'

import type { Db } from '../db/pool.js'
import { conflict } from '../errors.js'
import type { VelosCipher } from '../velos/crypto.js'

export interface ManagedDatabaseRecord {
  id: string
  subjectId: string
  ownerId: string
  projectId: string | null
  name: string
  slug: string
  engine: ManagedDatabaseEngine
  version: ManagedDatabaseVersion
  state: ManagedDatabaseState
  sandboxId: string | null
  parentDatabaseId: string | null
  branchName: string | null
  databaseName: string
  username: string
  passwordIv: Buffer
  passwordTag: Buffer
  passwordCiphertext: Buffer
  scramVerifier: string | null
  cpuMilli: number
  memoryMib: number
  storageMib: number
  diskUsedMib: number
  autoPause: boolean
  idleTimeoutSeconds: number
  coldArchiveAfterPauseSeconds: number
  publicAccess: boolean
  poolingEnabled: boolean
  ipAllowlist: string[]
  backupStanza: string
  backupS3Prefix: string
  pitrEnabled: boolean
  lastBackupAt: string | null
  lastBackupLsn: string | null
  pitrEarliestAt: string | null
  pitrLatestAt: string | null
  activeConnections: number
  lastActivityAt: string
  lastWakeLatencyMs: number | null
  pausedAt: string | null
  archivedAt: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

interface RawDatabaseRow {
  id: string
  subject_id: string
  owner_id: string
  project_id: string | null
  name: string
  slug: string
  engine: string
  version: string
  state: string
  sandbox_id: string | null
  parent_database_id: string | null
  branch_name: string | null
  database_name: string
  username: string
  password_iv: Buffer
  password_tag: Buffer
  password_ciphertext: Buffer
  scram_verifier: string | null
  cpu_milli: number
  memory_mib: number
  storage_mib: number
  disk_used_mib: number
  auto_pause: boolean
  idle_timeout_seconds: number
  cold_archive_after_pause_seconds: number
  public_access: boolean
  pooling_enabled: boolean
  ip_allowlist: unknown
  backup_stanza: string
  backup_s3_prefix: string
  pitr_enabled: boolean
  last_backup_at: Date | string | null
  last_backup_lsn: string | null
  pitr_earliest_at: Date | string | null
  pitr_latest_at: Date | string | null
  active_connections: number
  last_activity_at: Date | string
  last_wake_latency_ms: number | null
  paused_at: Date | string | null
  archived_at: Date | string | null
  last_error: string | null
  created_at: Date | string
  updated_at: Date | string
  deleted_at: Date | string | null
}

interface RawBackupRow {
  id: string
  database_id: string
  subject_id: string
  backup_type: string
  status: string
  label: string | null
  stanza_label: string | null
  lsn_start: string | null
  lsn_stop: string | null
  size_bytes: string | number
  repo_size_bytes: string | number
  error: string | null
  started_at: Date | string
  completed_at: Date | string | null
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function mapDatabaseRow(row: RawDatabaseRow): ManagedDatabaseRecord {
  const allowlist = Array.isArray(row.ip_allowlist)
    ? row.ip_allowlist.filter((x): x is string => typeof x === 'string')
    : []
  return {
    id: row.id,
    subjectId: row.subject_id,
    ownerId: row.owner_id,
    projectId: row.project_id,
    name: row.name,
    slug: row.slug,
    engine: row.engine as ManagedDatabaseEngine,
    version: row.version as ManagedDatabaseVersion,
    state: row.state as ManagedDatabaseState,
    sandboxId: row.sandbox_id,
    parentDatabaseId: row.parent_database_id,
    branchName: row.branch_name,
    databaseName: row.database_name,
    username: row.username,
    passwordIv: row.password_iv,
    passwordTag: row.password_tag,
    passwordCiphertext: row.password_ciphertext,
    scramVerifier: row.scram_verifier,
    cpuMilli: row.cpu_milli,
    memoryMib: row.memory_mib,
    storageMib: row.storage_mib,
    diskUsedMib: row.disk_used_mib,
    autoPause: row.auto_pause,
    idleTimeoutSeconds: row.idle_timeout_seconds,
    coldArchiveAfterPauseSeconds: row.cold_archive_after_pause_seconds,
    publicAccess: row.public_access,
    poolingEnabled: row.pooling_enabled,
    ipAllowlist: allowlist,
    backupStanza: row.backup_stanza,
    backupS3Prefix: row.backup_s3_prefix,
    pitrEnabled: row.pitr_enabled,
    lastBackupAt: toIso(row.last_backup_at),
    lastBackupLsn: row.last_backup_lsn,
    pitrEarliestAt: toIso(row.pitr_earliest_at),
    pitrLatestAt: toIso(row.pitr_latest_at),
    activeConnections: row.active_connections,
    lastActivityAt: toIso(row.last_activity_at)!,
    lastWakeLatencyMs: row.last_wake_latency_ms,
    pausedAt: toIso(row.paused_at),
    archivedAt: toIso(row.archived_at),
    lastError: row.last_error,
    createdAt: toIso(row.created_at)!,
    updatedAt: toIso(row.updated_at)!,
    deletedAt: toIso(row.deleted_at),
  }
}

function mapBackupRow(row: RawBackupRow): DatabaseBackup {
  return {
    id: row.id,
    databaseId: row.database_id,
    type: row.backup_type as ManagedDatabaseBackupType,
    status: row.status as ManagedDatabaseBackupStatus,
    label: row.label,
    stanzaLabel: row.stanza_label,
    lsnStart: row.lsn_start,
    lsnStop: row.lsn_stop,
    sizeBytes: Number(row.size_bytes ?? 0),
    repoSizeBytes: Number(row.repo_size_bytes ?? 0),
    error: row.error,
    startedAt: toIso(row.started_at)!,
    completedAt: toIso(row.completed_at),
  }
}

export interface CreateDatabaseRecordInput {
  id: string
  subjectId: string
  ownerId: string
  projectId: string | null
  name: string
  slug: string
  version: ManagedDatabaseVersion
  state: ManagedDatabaseState
  sandboxId?: string | null
  parentDatabaseId?: string | null
  branchName?: string | null
  databaseName: string
  username: string
  passwordPlaintext: string
  cpuMilli: number
  memoryMib: number
  storageMib: number
  autoPause: boolean
  idleTimeoutSeconds: number
  coldArchiveAfterPauseSeconds: number
  publicAccess: boolean
  poolingEnabled: boolean
  ipAllowlist: string[]
  backupStanza: string
  backupS3Prefix: string
  pitrEnabled: boolean
}

export interface UpdateDatabaseRecordPatch {
  state?: ManagedDatabaseState
  sandboxId?: string | null
  passwordPlaintext?: string
  scramVerifier?: string | null
  cpuMilli?: number
  memoryMib?: number
  storageMib?: number
  diskUsedMib?: number
  autoPause?: boolean
  idleTimeoutSeconds?: number
  coldArchiveAfterPauseSeconds?: number
  publicAccess?: boolean
  poolingEnabled?: boolean
  ipAllowlist?: string[]
  pitrEnabled?: boolean
  lastBackupAt?: string | null
  lastBackupLsn?: string | null
  pitrEarliestAt?: string | null
  pitrLatestAt?: string | null
  activeConnections?: number
  lastActivityAt?: string
  lastWakeLatencyMs?: number | null
  pausedAt?: string | null
  archivedAt?: string | null
  lastError?: string | null
}

export class PgManagedDatabaseStore {
  private readonly db: Db
  private readonly cipher: VelosCipher

  constructor(options: { db: Db; cipher: VelosCipher }) {
    this.db = options.db
    this.cipher = options.cipher
  }

  private aad(id: string): string {
    return `managed-database:${id}`
  }

  revealPassword(record: ManagedDatabaseRecord): string {
    return this.cipher.open(
      {
        iv: record.passwordIv,
        authTag: record.passwordTag,
        ciphertext: record.passwordCiphertext,
      },
      this.aad(record.id),
    )
  }

  async create(input: CreateDatabaseRecordInput): Promise<ManagedDatabaseRecord> {
    const sealed = this.cipher.seal(input.passwordPlaintext, this.aad(input.id))
    let result
    try {
      result = await this.db.query<RawDatabaseRow>(
        `INSERT INTO managed_databases (
        id, subject_id, owner_id, project_id, name, slug, engine, version, state,
        sandbox_id, parent_database_id, branch_name, database_name, username,
        password_iv, password_tag, password_ciphertext,
        cpu_milli, memory_mib, storage_mib,
        auto_pause, idle_timeout_seconds, cold_archive_after_pause_seconds,
        public_access, pooling_enabled, ip_allowlist,
        backup_stanza, backup_s3_prefix, pitr_enabled
      ) VALUES (
        $1, $2, $3, $4, $5, $6, 'postgres', $7, $8,
        $9, $10, $11, $12, $13,
        $14, $15, $16,
        $17, $18, $19,
        $20, $21, $22,
        $23, $24, $25::jsonb,
        $26, $27, $28
      )
      RETURNING *`,
        [
          input.id,
          input.subjectId,
          input.ownerId,
          input.projectId,
          input.name,
          input.slug,
          input.version,
          input.state,
          input.sandboxId ?? null,
          input.parentDatabaseId ?? null,
          input.branchName ?? null,
          input.databaseName,
          input.username,
          sealed.iv,
          sealed.authTag,
          sealed.ciphertext,
          input.cpuMilli,
          input.memoryMib,
          input.storageMib,
          input.autoPause,
          input.idleTimeoutSeconds,
          input.coldArchiveAfterPauseSeconds,
          input.publicAccess,
          input.poolingEnabled,
          JSON.stringify(input.ipAllowlist),
          input.backupStanza,
          input.backupS3Prefix,
          input.pitrEnabled,
        ],
      )
    } catch (error) {
      if ((error as { code?: string } | null)?.code === '23505') {
        throw conflict(`A managed database named '${input.name}' already exists in this workspace.`)
      }
      throw error
    }
    return mapDatabaseRow(result.rows[0]!)
  }

  async getById(id: string): Promise<ManagedDatabaseRecord | null> {
    const result = await this.db.query<RawDatabaseRow>(
      `SELECT * FROM managed_databases WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    )
    return result.rows[0] ? mapDatabaseRow(result.rows[0]) : null
  }

  async getBySlug(slug: string): Promise<ManagedDatabaseRecord | null> {
    const result = await this.db.query<RawDatabaseRow>(
      `SELECT * FROM managed_databases WHERE slug = $1 AND deleted_at IS NULL`,
      [slug],
    )
    return result.rows[0] ? mapDatabaseRow(result.rows[0]) : null
  }

  async getBySubjectAndName(subjectId: string, name: string): Promise<ManagedDatabaseRecord | null> {
    const result = await this.db.query<RawDatabaseRow>(
      `SELECT * FROM managed_databases WHERE subject_id = $1 AND name = $2 AND deleted_at IS NULL`,
      [subjectId, name],
    )
    return result.rows[0] ? mapDatabaseRow(result.rows[0]) : null
  }

  async list(filter: {
    subjectId: string
    projectId?: string
    parentDatabaseId?: string
    state?: ManagedDatabaseState
  }): Promise<ManagedDatabaseRecord[]> {
    const conditions = ['subject_id = $1', 'deleted_at IS NULL']
    const values: unknown[] = [filter.subjectId]
    if (filter.projectId) {
      values.push(filter.projectId)
      conditions.push(`project_id = $${values.length}`)
    }
    if (filter.parentDatabaseId) {
      values.push(filter.parentDatabaseId)
      conditions.push(`parent_database_id = $${values.length}`)
    }
    if (filter.state) {
      values.push(filter.state)
      conditions.push(`state = $${values.length}`)
    }
    const result = await this.db.query<RawDatabaseRow>(
      `SELECT * FROM managed_databases WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
      values,
    )
    return result.rows.map(mapDatabaseRow)
  }

  async countActiveBySubject(subjectId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM managed_databases WHERE subject_id = $1 AND deleted_at IS NULL`,
      [subjectId],
    )
    return Number(result.rows[0]?.count ?? 0)
  }

  async countBranchesByParent(parentDatabaseId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM managed_databases WHERE parent_database_id = $1 AND deleted_at IS NULL`,
      [parentDatabaseId],
    )
    return Number(result.rows[0]?.count ?? 0)
  }

  async update(id: string, patch: UpdateDatabaseRecordPatch): Promise<ManagedDatabaseRecord | null> {
    const sets: string[] = ['updated_at = now()']
    const values: unknown[] = []
    const push = (col: string, val: unknown, cast = '') => {
      values.push(val)
      sets.push(`${col} = $${values.length}${cast}`)
    }

    if (patch.state !== undefined) push('state', patch.state)
    if (patch.sandboxId !== undefined) push('sandbox_id', patch.sandboxId)
    if (patch.passwordPlaintext !== undefined) {
      const sealed = this.cipher.seal(patch.passwordPlaintext, this.aad(id))
      push('password_iv', sealed.iv)
      push('password_tag', sealed.authTag)
      push('password_ciphertext', sealed.ciphertext)
    }
    if (patch.scramVerifier !== undefined) push('scram_verifier', patch.scramVerifier)
    if (patch.cpuMilli !== undefined) push('cpu_milli', patch.cpuMilli)
    if (patch.memoryMib !== undefined) push('memory_mib', patch.memoryMib)
    if (patch.storageMib !== undefined) push('storage_mib', patch.storageMib)
    if (patch.diskUsedMib !== undefined) push('disk_used_mib', patch.diskUsedMib)
    if (patch.autoPause !== undefined) push('auto_pause', patch.autoPause)
    if (patch.idleTimeoutSeconds !== undefined) push('idle_timeout_seconds', patch.idleTimeoutSeconds)
    if (patch.coldArchiveAfterPauseSeconds !== undefined) {
      push('cold_archive_after_pause_seconds', patch.coldArchiveAfterPauseSeconds)
    }
    if (patch.publicAccess !== undefined) push('public_access', patch.publicAccess)
    if (patch.poolingEnabled !== undefined) push('pooling_enabled', patch.poolingEnabled)
    if (patch.ipAllowlist !== undefined) push('ip_allowlist', JSON.stringify(patch.ipAllowlist), '::jsonb')
    if (patch.pitrEnabled !== undefined) push('pitr_enabled', patch.pitrEnabled)
    if (patch.lastBackupAt !== undefined) push('last_backup_at', patch.lastBackupAt)
    if (patch.lastBackupLsn !== undefined) push('last_backup_lsn', patch.lastBackupLsn)
    if (patch.pitrEarliestAt !== undefined) push('pitr_earliest_at', patch.pitrEarliestAt)
    if (patch.pitrLatestAt !== undefined) push('pitr_latest_at', patch.pitrLatestAt)
    if (patch.activeConnections !== undefined) push('active_connections', patch.activeConnections)
    if (patch.lastActivityAt !== undefined) push('last_activity_at', patch.lastActivityAt)
    if (patch.lastWakeLatencyMs !== undefined) push('last_wake_latency_ms', patch.lastWakeLatencyMs)
    if (patch.pausedAt !== undefined) push('paused_at', patch.pausedAt)
    if (patch.archivedAt !== undefined) push('archived_at', patch.archivedAt)
    if (patch.lastError !== undefined) push('last_error', patch.lastError)

    values.push(id)
    const result = await this.db.query<RawDatabaseRow>(
      `UPDATE managed_databases SET ${sets.join(', ')} WHERE id = $${values.length} AND deleted_at IS NULL RETURNING *`,
      values,
    )
    return result.rows[0] ? mapDatabaseRow(result.rows[0]) : null
  }

  /** Compare-and-set state transition with optional extra column patch for race-safe error recovery. */
  async transitionState(
    id: string,
    fromStates: readonly ManagedDatabaseState[],
    toState: ManagedDatabaseState,
    extraPatch?: Pick<UpdateDatabaseRecordPatch, 'sandboxId' | 'lastError'>,
  ): Promise<ManagedDatabaseRecord | null> {
    const sets: string[] = ['state = $1', 'updated_at = now()']
    const values: unknown[] = [toState, id, [...fromStates]]
    if (extraPatch?.sandboxId !== undefined) {
      values.push(extraPatch.sandboxId)
      sets.push(`sandbox_id = $${values.length}`)
    }
    if (extraPatch?.lastError !== undefined) {
      values.push(extraPatch.lastError)
      sets.push(`last_error = $${values.length}`)
    }
    const result = await this.db.query<RawDatabaseRow>(
      `UPDATE managed_databases
       SET ${sets.join(', ')}
       WHERE id = $2 AND deleted_at IS NULL AND state = ANY($3::text[])
       RETURNING *`,
      values,
    )
    return result.rows[0] ? mapDatabaseRow(result.rows[0]) : null
  }

  async adjustActiveConnections(id: string, delta: number, touchActivity: boolean): Promise<void> {
    await this.db.query(
      `UPDATE managed_databases
       SET active_connections = GREATEST(0, active_connections + $1),
           last_activity_at = CASE WHEN $2 THEN now() ELSE last_activity_at END,
           updated_at = now()
       WHERE id = $3 AND deleted_at IS NULL`,
      [delta, touchActivity, id],
    )
  }

  async touchActivity(id: string): Promise<void> {
    await this.db.query(
      `UPDATE managed_databases SET last_activity_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    )
  }

  async markDeleted(id: string): Promise<void> {
    await this.db.query(
      `UPDATE managed_databases
       SET state = 'deleted', sandbox_id = NULL, deleted_at = now(), updated_at = now()
       WHERE id = $1`,
      [id],
    )
  }

  async listIdlePauseCandidates(nowMs: number, limit = 20): Promise<ManagedDatabaseRecord[]> {
    const nowIso = new Date(nowMs).toISOString()
    const result = await this.db.query<RawDatabaseRow>(
      `SELECT * FROM managed_databases
       WHERE deleted_at IS NULL
         AND state = 'running'
         AND auto_pause = true
         AND active_connections = 0
         AND idle_timeout_seconds > 0
         AND (last_activity_at + make_interval(secs => idle_timeout_seconds)) <= $1::timestamptz
       ORDER BY last_activity_at ASC
       LIMIT $2`,
      [nowIso, limit],
    )
    return result.rows.map(mapDatabaseRow)
  }

  async listColdArchiveCandidates(nowMs: number, limit = 20): Promise<ManagedDatabaseRecord[]> {
    const nowIso = new Date(nowMs).toISOString()
    const result = await this.db.query<RawDatabaseRow>(
      `SELECT * FROM managed_databases
       WHERE deleted_at IS NULL
         AND state = 'paused'
         AND pitr_enabled = true
         AND last_backup_at IS NOT NULL
         AND cold_archive_after_pause_seconds > 0
         AND paused_at IS NOT NULL
         AND last_backup_at >= paused_at
         AND (paused_at + make_interval(secs => cold_archive_after_pause_seconds)) <= $1::timestamptz
       ORDER BY paused_at ASC
       LIMIT $2`,
      [nowIso, limit],
    )
    return result.rows.map(mapDatabaseRow)
  }

  // ── Backups ────────────────────────────────────────────────────────────────

  async createBackup(input: {
    id: string
    databaseId: string
    subjectId: string
    type: ManagedDatabaseBackupType
    status: ManagedDatabaseBackupStatus
    label?: string | null
    stanzaLabel?: string | null
    lsnStart?: string | null
    lsnStop?: string | null
    sizeBytes?: number
    repoSizeBytes?: number
    error?: string | null
    completedAt?: string | null
  }): Promise<DatabaseBackup> {
    const result = await this.db.query<RawBackupRow>(
      `INSERT INTO managed_database_backups (
        id, database_id, subject_id, backup_type, status, label, stanza_label,
        lsn_start, lsn_stop, size_bytes, repo_size_bytes, error, completed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [
        input.id,
        input.databaseId,
        input.subjectId,
        input.type,
        input.status,
        input.label ?? null,
        input.stanzaLabel ?? null,
        input.lsnStart ?? null,
        input.lsnStop ?? null,
        input.sizeBytes ?? 0,
        input.repoSizeBytes ?? 0,
        input.error ?? null,
        input.completedAt ?? null,
      ],
    )
    return mapBackupRow(result.rows[0]!)
  }

  async updateBackup(
    id: string,
    patch: {
      status?: ManagedDatabaseBackupStatus
      stanzaLabel?: string | null
      lsnStart?: string | null
      lsnStop?: string | null
      sizeBytes?: number
      repoSizeBytes?: number
      error?: string | null
      completedAt?: string | null
    },
  ): Promise<DatabaseBackup | null> {
    const sets: string[] = []
    const values: unknown[] = []
    const push = (col: string, val: unknown) => {
      values.push(val)
      sets.push(`${col} = $${values.length}`)
    }
    if (patch.status !== undefined) push('status', patch.status)
    if (patch.stanzaLabel !== undefined) push('stanza_label', patch.stanzaLabel)
    if (patch.lsnStart !== undefined) push('lsn_start', patch.lsnStart)
    if (patch.lsnStop !== undefined) push('lsn_stop', patch.lsnStop)
    if (patch.sizeBytes !== undefined) push('size_bytes', patch.sizeBytes)
    if (patch.repoSizeBytes !== undefined) push('repo_size_bytes', patch.repoSizeBytes)
    if (patch.error !== undefined) push('error', patch.error)
    if (patch.completedAt !== undefined) push('completed_at', patch.completedAt)
    if (sets.length === 0) return this.getBackupById(id)
    values.push(id)
    const result = await this.db.query<RawBackupRow>(
      `UPDATE managed_database_backups SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values,
    )
    return result.rows[0] ? mapBackupRow(result.rows[0]) : null
  }

  async getBackupById(id: string): Promise<DatabaseBackup | null> {
    const result = await this.db.query<RawBackupRow>(
      `SELECT * FROM managed_database_backups WHERE id = $1`,
      [id],
    )
    return result.rows[0] ? mapBackupRow(result.rows[0]) : null
  }

  async listBackups(databaseId: string, limit = 50): Promise<DatabaseBackup[]> {
    const result = await this.db.query<RawBackupRow>(
      `SELECT * FROM managed_database_backups WHERE database_id = $1 ORDER BY started_at DESC LIMIT $2`,
      [databaseId, limit],
    )
    return result.rows.map(mapBackupRow)
  }

  /**
   * Lists every non-deleted managed database that holds object-storage backups
   * along with its latest measured compressed repository size in bytes. Used by
   * billing reconcilers to guarantee zero unbilled or orphaned backup intervals.
   */
  async listActiveBackupSizes(): Promise<
    Array<{
      databaseId: string
      subjectId: string
      projectId: string | null
      name: string
      slug: string
      bytes: number
      lastBackupAt: string
    }>
  > {
    const result = await this.db.query<{
      database_id: string
      subject_id: string
      project_id: string | null
      name: string
      slug: string
      repo_size_bytes: string | number
      last_backup_at: string | Date
    }>(
      `SELECT
         d.id AS database_id,
         d.subject_id,
         d.project_id,
         d.name,
         d.slug,
         COALESCE(b.repo_size_bytes, GREATEST(d.disk_used_mib, 1)::bigint * 1048576) AS repo_size_bytes,
         d.last_backup_at
       FROM managed_databases d
       LEFT JOIN LATERAL (
         SELECT repo_size_bytes
         FROM managed_database_backups
         WHERE database_id = d.id AND status = 'completed' AND repo_size_bytes > 0
         ORDER BY completed_at DESC NULLS LAST, started_at DESC
         LIMIT 1
       ) b ON true
       WHERE d.deleted_at IS NULL
         AND d.state <> 'deleted'
         AND d.pitr_enabled = true
         AND d.last_backup_at IS NOT NULL`,
    )
    return result.rows.map((r) => ({
      databaseId: r.database_id,
      subjectId: r.subject_id,
      projectId: r.project_id,
      name: r.name,
      slug: r.slug,
      bytes: Math.max(0, Number(r.repo_size_bytes ?? 0)),
      lastBackupAt: r.last_backup_at instanceof Date ? r.last_backup_at.toISOString() : String(r.last_backup_at),
    }))
  }
}

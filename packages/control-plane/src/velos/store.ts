/**
 * Velos conversation + message storage (PostgreSQL).
 *
 * Three tables behind one store: `velos_conversations` (the lifecycle state
 * machine and its live sandbox binding) and `velos_messages` (a verbatim JSONB
 * mirror of opencode's `{info, parts}` messages, so history outlives the
 * sandbox), and `velos_workspace_selections` (private navigation preferences).
 * Same conventions as `projects/store.ts`.
 *
 * `transitionState` is the compare-and-set the reaper and the lazy-start path
 * both lean on: the UPDATE only lands if the row is still in the `expected`
 * state, so two racing actors (two API replicas, or a reaper against a live
 * request) can never both act on the same conversation. SQLite's single-writer
 * trick in `schedules/store.ts` is here `WHERE id = ? AND state = ?`.
 */
import type { Db, Queryable } from '../db/pool.js'
import type { SealedSecret } from './crypto.js'
import { isVelosAssistantFinished, isVelosInterruption, type VelosTurnSummary } from '@corevelos/contract'

export type VelosState = 'draft' | 'starting' | 'active' | 'paused' | 'stopped' | 'error'

export interface VelosConversationRecord {
  id: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  title: string
  state: VelosState
  startupId: string | null
  sandboxId: string | null
  opencodeSessionId: string | null
  providerId: string | null
  modelId: string | null
  credentialId: string | null
  serverPassword: SealedSecret | null
  /** The disposable MCP credential id (legacy rows contain an API key id); retired on stop. */
  mcpKeyId: string | null
  runtimeExpiresAt: number | null
  runtimeRenewAt: number | null
  lastActivityAt: number
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface InsertVelosConversationInput {
  id: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  title: string
  providerId: string | null
  modelId: string | null
  credentialId?: string | null
  createdAt: number
}

/** A partial update. `undefined` leaves a column; `null` clears it. */
export interface VelosConversationPatch {
  title?: string
  startupId?: string | null
  sandboxId?: string | null
  opencodeSessionId?: string | null
  providerId?: string | null
  modelId?: string | null
  credentialId?: string | null
  serverPassword?: SealedSecret | null
  mcpKeyId?: string | null
  runtimeExpiresAt?: number | null
  runtimeRenewAt?: number | null
  lastError?: string | null
  lastActivityAt?: number
}

export interface VelosMessageRecord {
  id: string
  conversationId: string
  opencodeMessageId: string
  seq: number
  role: string
  info: unknown
  parts: unknown
  createdAt: number
}

export interface VelosStore {
  readonly kind: 'memory' | 'postgres'
  insertConversation(input: InsertVelosConversationInput, remember?: boolean): Promise<void>
  getWorkspaceSelection(subjectId: string, ownerSub: string): Promise<string | null>
  selectWorkspaceConversation(subjectId: string, ownerSub: string, conversationId: string, at: number): Promise<boolean>
  resolveWorkspace(input: { subjectId: string; ownerSub: string; expectedId: string | null; permittedId: string | null; at: number; draft?: InsertVelosConversationInput }): Promise<WorkspaceResolution>
  getConversation(id: string): Promise<VelosConversationRecord | null>
  listConversationsBySubject(
    subjectId: string,
    options?: { limit?: number; beforeCreatedAt?: number },
  ): Promise<VelosConversationRecord[]>
  updateConversation(
    id: string,
    patch: VelosConversationPatch,
    at: number,
    expectedStartupId?: string | null,
  ): Promise<VelosConversationRecord | null>
  /** Compare-and-set the state. Returns the new row, or null if it was not in `expected`. */
  transitionState(
    id: string,
    expected: VelosState,
    next: VelosState,
    patch: VelosConversationPatch,
    at: number,
    expectedStartupId?: string | null,
    expectedActivityAt?: number,
  ): Promise<VelosConversationRecord | null>
  bumpActivity(id: string, at: number): Promise<void>
  deleteConversation(subjectId: string, id: string): Promise<VelosConversationRecord | null>
  /** Reaper driver: rows in `state` whose last_activity_at < threshold, capped. */
  dueByState(state: VelosState, olderThan: number, limit: number): Promise<VelosConversationRecord[]>
  /** Reaper driver: dirty stopped/error rows still holding a sandbox, MCP key, or cleanup claim. */
  dueDirtyByState?(state: VelosState, olderThan: number, limit: number): Promise<VelosConversationRecord[]>
  /** Returns true if any conversation currently owns `sandboxId`. */
  hasSandboxId?(sandboxId: string): Promise<boolean>
  /** Claim due renewals with SKIP LOCKED; crash claims expire after a minute. */
  claimRuntimeRenewals(at: number, limit: number): Promise<VelosConversationRecord[]>
  finishRuntimeRenewal(claim: VelosConversationRecord, nextAt: number): Promise<boolean>
  pauseRuntime(claim: VelosConversationRecord, cleanupId: string, reason: string, at: number): Promise<VelosConversationRecord | null>
  duePausedCleanup(at: number, limit: number): Promise<VelosConversationRecord[]>
  // messages
  upsertMessages(rows: VelosMessageRecord[]): Promise<void>
  listMessages(conversationId: string): Promise<VelosMessageRecord[]>
  messagePage(conversationId: string, beforeSeq?: number, afterSeq?: number, requestMessageId?: string): Promise<VelosMessageRecord[]>
  turnSummaries(conversationId: string, requestIds: string[]): Promise<VelosTurnSummary[]>
  messageRange(conversationId: string, requestMessageId: string): Promise<{ first: number; last: number }>
  getMessage(conversationId: string, messageId: string): Promise<VelosMessageRecord | null>
  precedingUserMessage(conversationId: string, beforeSeq: number): Promise<VelosMessageRecord | null>
  observeWork(input: { conversationId: string; sandboxId: string; sessionId: string; fingerprint: string; progressAt: number; at: number; runtime: string }): Promise<{ progressAt: number; idleSince: number | null } | null>
  maxSeq(conversationId: string): Promise<number>
  close(): Promise<void>
}

export type WorkspaceResolution = { kind: 'ready'; conversation: VelosConversationRecord; created: boolean } | { kind: 'retry' | 'create' }

type Row = Record<string, unknown>

const str = (value: unknown): string => String(value)
const num = (value: unknown): number => Number(value)
const nullableStr = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value)
const nullableNum = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value)
const buf = (value: unknown): Buffer => (Buffer.isBuffer(value) ? value : Buffer.from(value as never))

const toSealed = (iv: unknown, tag: unknown, ct: unknown): SealedSecret | null =>
  iv === null || iv === undefined ? null : { iv: buf(iv), authTag: buf(tag), ciphertext: buf(ct) }

const toRecord = (row: Row): VelosConversationRecord => ({
  id: str(row.id),
  subjectId: str(row.subject_id),
  ownerSub: str(row.owner_sub),
  organizationId: nullableStr(row.organization_id),
  projectId: nullableStr(row.project_id),
  title: str(row.title),
  state: str(row.state) as VelosState,
  startupId: nullableStr(row.startup_id),
  sandboxId: nullableStr(row.sandbox_id),
  opencodeSessionId: nullableStr(row.opencode_session_id),
  providerId: nullableStr(row.provider_id),
  modelId: nullableStr(row.model_id),
  credentialId: nullableStr(row.credential_id),
  serverPassword: toSealed(
    row.server_password_iv,
    row.server_password_auth_tag,
    row.server_password_ciphertext,
  ),
  mcpKeyId: nullableStr(row.mcp_key_id),
  runtimeExpiresAt: row.runtime_expires_at == null ? null : num(row.runtime_expires_at),
  runtimeRenewAt: row.runtime_renew_at == null ? null : num(row.runtime_renew_at),
  lastActivityAt: num(row.last_activity_at),
  lastError: nullableStr(row.last_error),
  createdAt: num(row.created_at),
  updatedAt: num(row.updated_at),
})

const toMessage = (row: Row): VelosMessageRecord => ({
  id: str(row.id),
  conversationId: str(row.conversation_id),
  opencodeMessageId: str(row.opencode_message_id),
  seq: num(row.seq),
  role: str(row.role),
  info: row.info,
  parts: row.parts,
  createdAt: num(row.created_at),
})

/** Builds dynamic `SET` clauses for a patch, starting at `$n`. */
function patchSets(patch: VelosConversationPatch, start: number): { sets: string[]; params: unknown[]; next: number } {
  const sets: string[] = []
  const params: unknown[] = []
  let n = start
  const put = (col: string, value: unknown): void => {
    sets.push(`${col} = $${n++}`)
    params.push(value)
  }
  if (patch.startupId !== undefined) put('startup_id', patch.startupId)
  if (patch.title !== undefined) put('title', patch.title)
  if (patch.sandboxId !== undefined) put('sandbox_id', patch.sandboxId)
  if (patch.opencodeSessionId !== undefined) put('opencode_session_id', patch.opencodeSessionId)
  if (patch.providerId !== undefined) put('provider_id', patch.providerId)
  if (patch.modelId !== undefined) put('model_id', patch.modelId)
  if (patch.credentialId !== undefined) put('credential_id', patch.credentialId)
  if (patch.mcpKeyId !== undefined) put('mcp_key_id', patch.mcpKeyId)
  if (patch.runtimeExpiresAt !== undefined) put('runtime_expires_at', patch.runtimeExpiresAt)
  if (patch.runtimeRenewAt !== undefined) put('runtime_renew_at', patch.runtimeRenewAt)
  if (patch.lastError !== undefined) put('last_error', patch.lastError)
  if (patch.lastActivityAt !== undefined) put('last_activity_at', patch.lastActivityAt)
  if (patch.serverPassword !== undefined) {
    put('server_password_iv', patch.serverPassword === null ? null : patch.serverPassword.iv)
    put('server_password_auth_tag', patch.serverPassword === null ? null : patch.serverPassword.authTag)
    put('server_password_ciphertext', patch.serverPassword === null ? null : patch.serverPassword.ciphertext)
  }
  return { sets, params, next: n }
}

export class PgVelosStore implements VelosStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  private async insertRow(db: Queryable, input: InsertVelosConversationInput): Promise<VelosConversationRecord> {
    if (input.credentialId !== undefined && input.credentialId !== null) {
      const result = await db.query(
        `INSERT INTO velos_conversations (
           id, subject_id, owner_sub, organization_id, project_id, title, state,
           provider_id, model_id, credential_id, last_activity_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8, $9, $10, $10, $10) RETURNING *`,
        [
          input.id,
          input.subjectId,
          input.ownerSub,
          input.organizationId,
          input.projectId,
          input.title,
          input.providerId,
          input.modelId,
          input.credentialId,
          input.createdAt,
        ],
      )
      return toRecord(result.rows[0]!)
    }
    const result = await db.query(
      `INSERT INTO velos_conversations (
         id, subject_id, owner_sub, organization_id, project_id, title, state,
         provider_id, model_id, last_activity_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8, $9, $9, $9) RETURNING *`,
      [
        input.id,
        input.subjectId,
        input.ownerSub,
        input.organizationId,
        input.projectId,
        input.title,
        input.providerId,
        input.modelId,
        input.createdAt,
      ],
    )
    return toRecord(result.rows[0]!)
  }

  /** Pure DB work only. Retry a delete/FK lock-order race without replaying any
   * external effects. Each attempt is a fresh, bounded transaction. */
  private async workspaceTransaction<T>(run: (tx: Queryable) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.db.withTransaction(run) }
      catch (error) { if (attempt >= 2 || !['40P01', '40001'].includes(String((error as { code?: unknown })?.code))) throw error }
    }
  }

  private async lockSelection(tx: Queryable, subjectId: string, ownerSub: string, at: number): Promise<string | null> {
    await tx.query('INSERT INTO velos_workspace_selections (subject_id, owner_sub, selected_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [subjectId, ownerSub, at])
    const row = await tx.query('SELECT conversation_id FROM velos_workspace_selections WHERE subject_id=$1 AND owner_sub=$2 FOR UPDATE', [subjectId, ownerSub])
    return nullableStr(row.rows[0]!.conversation_id)
  }

  async insertConversation(input: InsertVelosConversationInput, remember = false): Promise<void> {
    if (!remember) { await this.insertRow(this.db, input); return }
    await this.workspaceTransaction(async tx => {
      await this.lockSelection(tx, input.subjectId, input.ownerSub, input.createdAt)
      await this.insertRow(tx, input)
      await tx.query('UPDATE velos_workspace_selections SET conversation_id=$3, selected_at=$4 WHERE subject_id=$1 AND owner_sub=$2', [input.subjectId, input.ownerSub, input.id, input.createdAt])
    })
  }

  async getWorkspaceSelection(subjectId: string, ownerSub: string): Promise<string | null> {
    const result = await this.db.query('SELECT conversation_id FROM velos_workspace_selections WHERE subject_id=$1 AND owner_sub=$2', [subjectId, ownerSub])
    return nullableStr(result.rows[0]?.conversation_id)
  }

  async selectWorkspaceConversation(subjectId: string, ownerSub: string, conversationId: string, at: number): Promise<boolean> {
    return this.workspaceTransaction(async tx => {
      await this.lockSelection(tx, subjectId, ownerSub, at)
      const present = await tx.query('SELECT id FROM velos_conversations WHERE id=$1 AND subject_id=$2 FOR KEY SHARE', [conversationId, subjectId])
      if (!present.rowCount) return false
      await tx.query('UPDATE velos_workspace_selections SET conversation_id=$3, selected_at=$4 WHERE subject_id=$1 AND owner_sub=$2', [subjectId, ownerSub, conversationId, at])
      return true
    })
  }

  async resolveWorkspace(input: { subjectId: string; ownerSub: string; expectedId: string | null; permittedId: string | null; at: number; draft?: InsertVelosConversationInput }): Promise<WorkspaceResolution> {
    return this.workspaceTransaction(async tx => {
      const selectedId = await this.lockSelection(tx, input.subjectId, input.ownerSub, input.at)
      // Permission was checked outside the transaction. If selection changed,
      // re-authorize instead of trusting a different, possibly shared chat.
      if (selectedId !== input.expectedId) return { kind: 'retry' }
      const selected = selectedId && selectedId === input.permittedId
        ? await tx.query('SELECT * FROM velos_conversations WHERE id=$1 AND subject_id=$2 FOR KEY SHARE', [selectedId, input.subjectId]) : null
      // Keep the candidate alive until its FK preference commits. A racing
      // deletion may instead deadlock with its SET NULL; the bounded pure-DB
      // retry above releases both locks and resolves against fresh rows.
      const candidates = selected?.rowCount ? selected : await tx.query('SELECT * FROM velos_conversations WHERE subject_id=$1 AND owner_sub=$2 ORDER BY last_activity_at DESC, created_at DESC, id LIMIT 1 FOR KEY SHARE', [input.subjectId, input.ownerSub])
      if (!candidates.rowCount && !input.draft) return { kind: 'create' }
      const created = candidates.rowCount === 0
      const conversation = created ? await this.insertRow(tx, input.draft!) : toRecord(candidates.rows[0]!)
      if (selectedId !== conversation.id) await tx.query('UPDATE velos_workspace_selections SET conversation_id=$3, selected_at=$4 WHERE subject_id=$1 AND owner_sub=$2', [input.subjectId, input.ownerSub, conversation.id, input.at])
      return { kind: 'ready', conversation, created }
    })
  }

  async getConversation(id: string): Promise<VelosConversationRecord | null> {
    const result = await this.db.query('SELECT * FROM velos_conversations WHERE id = $1', [id])
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async listConversationsBySubject(
    subjectId: string,
    options?: { limit?: number; beforeCreatedAt?: number },
  ): Promise<VelosConversationRecord[]> {
    const params: unknown[] = [subjectId]
    let filter = ''
    if (options?.beforeCreatedAt !== undefined) {
      params.push(options.beforeCreatedAt)
      filter += ` AND created_at < $${params.length}`
    }
    let limitClause = ''
    if (options?.limit !== undefined) {
      params.push(options.limit)
      limitClause = ` LIMIT $${params.length}`
    }
    const result = await this.db.query(
      `SELECT * FROM velos_conversations WHERE subject_id = $1${filter} ORDER BY created_at DESC, id${limitClause}`,
      params,
    )
    return result.rows.map(toRecord)
  }

  async updateConversation(
    id: string,
    patch: VelosConversationPatch,
    at: number,
    expectedStartupId?: string | null,
  ): Promise<VelosConversationRecord | null> {
    const { sets, params, next } = patchSets(patch, 1)
    sets.push(`updated_at = $${next}`)
    params.push(at)
    params.push(id)
    const startupGuard = expectedStartupId === undefined ? '' : ` AND startup_id IS NOT DISTINCT FROM $${next + 2}`
    if (expectedStartupId !== undefined) params.push(expectedStartupId)
    const result = await this.db.query(
      `UPDATE velos_conversations SET ${sets.join(', ')} WHERE id = $${next + 1}${startupGuard} RETURNING *`,
      params,
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async transitionState(
    id: string,
    expected: VelosState,
    nextState: VelosState,
    patch: VelosConversationPatch,
    at: number,
    expectedStartupId?: string | null,
    expectedActivityAt?: number,
  ): Promise<VelosConversationRecord | null> {
    const { sets, params, next } = patchSets(patch, 1)
    sets.unshift(`state = $${next}`)
    params.push(nextState)
    sets.push(`updated_at = $${next + 1}`)
    params.push(at)
    params.push(id)
    params.push(expected)
    const guard = expectedStartupId === undefined ? '' : ` AND startup_id IS NOT DISTINCT FROM $${next + 4}`
    if (expectedStartupId !== undefined) params.push(expectedStartupId)
    const activityGuard = expectedActivityAt === undefined ? '' : ` AND last_activity_at = $${params.length + 1}`
    if (expectedActivityAt !== undefined) params.push(expectedActivityAt)
    const result = await this.db.query(
      `UPDATE velos_conversations SET ${sets.join(', ')} WHERE id = $${next + 2} AND state = $${next + 3}${guard}${activityGuard} RETURNING *`,
      params,
    )
    return result.rows[0] === undefined ? null : toRecord(result.rows[0])
  }

  async bumpActivity(id: string, at: number): Promise<void> {
    await this.db.query('UPDATE velos_conversations SET last_activity_at = $2 WHERE id = $1', [id, at])
  }

  async deleteConversation(subjectId: string, id: string): Promise<VelosConversationRecord | null> {
    // FK SET NULL can be the deadlock victim when a navigation transaction
    // holds the preference first. Retry this DB deletion only, never the
    // service's preceding VM cleanup or credential revocation.
    return this.workspaceTransaction(async tx => {
      const result = await tx.query(
        'DELETE FROM velos_conversations WHERE id = $1 AND subject_id = $2 RETURNING *',
        [id, subjectId],
      )
      return result.rows[0] === undefined ? null : toRecord(result.rows[0])
    })
  }

  async claimRuntimeRenewals(at: number, limit: number): Promise<VelosConversationRecord[]> {
    const result = await this.db.query(`WITH due AS (
      SELECT id FROM velos_conversations WHERE state='active' AND runtime_renew_at <= $1
      ORDER BY runtime_renew_at, id LIMIT $2 FOR UPDATE SKIP LOCKED
    ) UPDATE velos_conversations c SET runtime_renew_at=$1+60000 FROM due
      WHERE c.id=due.id RETURNING c.*`, [at, limit])
    return result.rows.map(toRecord)
  }

  async finishRuntimeRenewal(claim: VelosConversationRecord, nextAt: number): Promise<boolean> {
    const result = await this.db.query(`UPDATE velos_conversations SET runtime_renew_at=$2
      WHERE id=$1 AND state='active' AND sandbox_id=$3 AND opencode_session_id=$4
        AND mcp_key_id IS NOT DISTINCT FROM $5 AND runtime_expires_at=$6 AND runtime_renew_at=$7`,
    [claim.id, nextAt, claim.sandboxId, claim.opencodeSessionId, claim.mcpKeyId, claim.runtimeExpiresAt, claim.runtimeRenewAt])
    return result.rowCount > 0
  }

  async pauseRuntime(claim: VelosConversationRecord, cleanupId: string, reason: string, at: number): Promise<VelosConversationRecord | null> {
    const result = await this.db.query(`UPDATE velos_conversations
      SET state='paused',startup_id=$2,runtime_renew_at=NULL,last_error=$3,updated_at=$4
      WHERE id=$1 AND state='active' AND sandbox_id=$5 AND opencode_session_id=$6
        AND mcp_key_id IS NOT DISTINCT FROM $7 AND runtime_expires_at=$8 AND runtime_renew_at=$9 RETURNING *`,
    [claim.id, cleanupId, reason, at, claim.sandboxId, claim.opencodeSessionId, claim.mcpKeyId, claim.runtimeExpiresAt, claim.runtimeRenewAt])
    return result.rows[0] ? toRecord(result.rows[0]) : null
  }

  async duePausedCleanup(at: number, limit: number): Promise<VelosConversationRecord[]> {
    const result = await this.db.query(`SELECT * FROM velos_conversations
      WHERE state='paused' AND startup_id IS NOT NULL AND updated_at <= $1::bigint-60000
      ORDER BY updated_at,id LIMIT $2`, [at, limit])
    return result.rows.map(toRecord)
  }

  async dueByState(state: VelosState, olderThan: number, limit: number): Promise<VelosConversationRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM velos_conversations WHERE state = $1 AND last_activity_at < $2 ORDER BY last_activity_at LIMIT $3',
      [state, olderThan, limit],
    )
    return result.rows.map(toRecord)
  }

  /** Only returns stopped/error rows that still hold a sandbox, MCP key, or cleanup claim. */
  async dueDirtyByState(state: VelosState, olderThan: number, limit: number): Promise<VelosConversationRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM velos_conversations
        WHERE state = $1
          AND (sandbox_id IS NOT NULL OR mcp_key_id IS NOT NULL OR startup_id IS NOT NULL)
          AND updated_at < $2
        ORDER BY updated_at ASC, id ASC
        LIMIT $3`,
      [state, olderThan, limit],
    )
    return result.rows.map(toRecord)
  }

  async hasSandboxId(sandboxId: string): Promise<boolean> {
    const result = await this.db.query(
      'SELECT 1 FROM velos_conversations WHERE sandbox_id = $1 LIMIT 1',
      [sandboxId],
    )
    return (result.rowCount ?? 0) > 0
  }

  async upsertMessages(rows: VelosMessageRecord[]): Promise<void> {
    if (rows.length === 0) return
    const encoded = rows.map(row => ({ row, info: JSON.stringify(row.info ?? null), parts: JSON.stringify(row.parts ?? []) }))
    // Extended-protocol statement timing includes transfer of large bound JSON
    // values. Keep lossless history ingestion bounded separately from short
    // reads; same-conversation locking still has its normal acquisition limit.
    const large = encoded.some(value => Buffer.byteLength(value.info) + Buffer.byteLength(value.parts) > 1024 * 1024)
    // Serialize append allocation per conversation across API instances. New
    // OpenCode sessions restart their local indices; durable history must not.
    await this.db.withTransaction(async tx => {
      const ids = [...new Set(rows.map(row => row.conversationId))].sort()
      const next = new Map<string, number>()
      for (const id of ids) {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1, 0))", ['velos-messages:' + id])
        const result = await tx.query('SELECT COALESCE(MAX(seq), 0) AS m FROM velos_messages WHERE conversation_id = $1', [id])
        next.set(id, num(result.rows[0]?.m ?? 0))
      }
      for (const { row, info, parts } of encoded) {
        const seq = (next.get(row.conversationId) ?? 0) + 1
        const result = await tx.query(
          `INSERT INTO velos_messages (id, conversation_id, opencode_message_id, seq, role, info, parts, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (conversation_id, opencode_message_id)
           DO UPDATE SET role = EXCLUDED.role, info = EXCLUDED.info, parts = EXCLUDED.parts
           WHERE (velos_messages.role, velos_messages.info, velos_messages.parts)
             IS DISTINCT FROM (EXCLUDED.role, EXCLUDED.info, EXCLUDED.parts)
           RETURNING seq`,
          [row.id, row.conversationId, row.opencodeMessageId, seq, row.role,
            info, parts, row.createdAt],
        )
        const actual = Number(result.rows[0]?.seq ?? 0)
        if (actual === seq) next.set(row.conversationId, seq)
      }
    }, large ? { statementTimeoutMs: 60_000, queryTimeoutMs: 75_000 } : undefined)
  }

  async listMessages(conversationId: string): Promise<VelosMessageRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM velos_messages WHERE conversation_id = $1 ORDER BY seq, id',
      [conversationId],
    )
    return result.rows.map(toMessage)
  }

  async maxSeq(conversationId: string): Promise<number> {
    const result = await this.db.query(
      'SELECT COALESCE(MAX(seq), 0) AS m FROM velos_messages WHERE conversation_id = $1',
      [conversationId],
    )
    return num((result.rows[0] ?? { m: 0 }).m)
  }

  async messagePage(conversationId: string, beforeSeq?: number, afterSeq?: number, requestMessageId?: string): Promise<VelosMessageRecord[]> {
    const ascending = afterSeq !== undefined
    const cursor = beforeSeq ?? afterSeq
    const params: unknown[] = [conversationId]
    let filter = ''
    if (cursor !== undefined) { params.push(cursor); filter += ` AND seq ${ascending ? '>' : '<'} $${params.length}` }
    if (requestMessageId !== undefined) { params.push(requestMessageId); filter += ` AND role = 'assistant' AND info->>'parentID' = $${params.length}` }
    const result = await this.db.query(
      `SELECT * FROM velos_messages WHERE conversation_id = $1${filter} ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT 41`, params,
    )
    return result.rows.map(toMessage)
  }

  async messageRange(conversationId: string, requestMessageId: string): Promise<{ first: number; last: number }> {
    const result = await this.db.query(`SELECT COALESCE(MIN(seq), 0) AS first, COALESCE(MAX(seq), 0) AS last
      FROM velos_messages WHERE conversation_id = $1 AND role = 'assistant' AND info->>'parentID' = $2`, [conversationId, requestMessageId])
    return { first: num(result.rows[0]?.first ?? 0), last: num(result.rows[0]?.last ?? 0) }
  }

  /** One bounded metadata read for all requests in a transcript window. Large
   * tool output/provider metadata never crosses this query's DTO boundary. */
  async turnSummaries(conversationId: string, requestIds: string[]): Promise<VelosTurnSummary[]> {
    if (requestIds.length === 0) return []
    const result = await this.db.query(`SELECT p.opencode_message_id AS request_id, p.created_at AS started_at,
        NOT EXISTS (SELECT 1 FROM velos_messages newer WHERE newer.conversation_id = p.conversation_id AND newer.role = 'user' AND newer.seq > p.seq) AS is_latest,
        a.opencode_message_id AS final_id,
        jsonb_build_object('time', jsonb_build_object('completed', a.info#>'{time,completed}'),
          'finish', LEFT(a.info->>'finish', 64),
          'error', CASE WHEN COALESCE(a.info->'error', 'null'::jsonb) <> 'null'::jsonb
            THEN jsonb_build_object('name', LEFT(a.info#>>'{error,name}', 64)) ELSE NULL END) AS final_info,
        EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.parts) = 'array' THEN a.parts ELSE '[]'::jsonb END) part
          WHERE part->>'type' = 'tool' AND part#>>'{state,status}' IN ('pending', 'running')) AS pending_tool
      FROM velos_messages p LEFT JOIN LATERAL (
        SELECT opencode_message_id, info, parts FROM velos_messages
        WHERE conversation_id = p.conversation_id AND role = 'assistant' AND info->>'parentID' = p.opencode_message_id
        ORDER BY seq DESC LIMIT 1
      ) a ON true WHERE p.conversation_id = $1 AND p.role = 'user' AND p.opencode_message_id = ANY($2::text[])`, [conversationId, requestIds.slice(0, 40)])
    return result.rows.map(row => {
      const info = row.final_info as { time?: { completed?: unknown }; error?: { name?: string } | null }
      const terminal = row.final_id != null && isVelosAssistantFinished(info, row.pending_tool ? [{ type: 'tool', state: { status: 'running' } }] : [])
      const completed = info.time?.completed
      const started = num(row.started_at)
      return {
        requestMessageId: str(row.request_id), startedAt: Number.isFinite(started) && started >= 0 ? started : null, isLatest: row.is_latest === true,
        completedAt: terminal && typeof completed === 'number' && Number.isFinite(completed) && completed >= 0 ? completed : null,
        finalMessageId: terminal ? str(row.final_id) : null,
        outcome: !terminal ? null : info.error == null ? 'completed' : isVelosInterruption(info.error) ? 'stopped' : 'failed',
      }
    })
  }

  async getMessage(conversationId: string, messageId: string): Promise<VelosMessageRecord | null> {
    const result = await this.db.query('SELECT * FROM velos_messages WHERE conversation_id = $1 AND opencode_message_id = $2', [conversationId, messageId])
    return result.rows[0] === undefined ? null : toMessage(result.rows[0])
  }

  async precedingUserMessage(conversationId: string, beforeSeq: number): Promise<VelosMessageRecord | null> {
    const result = await this.db.query(
      "SELECT * FROM velos_messages WHERE conversation_id = $1 AND role = 'user' AND seq < $2 ORDER BY seq DESC LIMIT 1",
      [conversationId, beforeSeq],
    )
    return result.rows[0] === undefined ? null : toMessage(result.rows[0])
  }

  async observeWork(input: { conversationId: string; sandboxId: string; sessionId: string; fingerprint: string; progressAt: number; at: number; runtime: string }): Promise<{ progressAt: number; idleSince: number | null } | null> {
    const result = await this.db.query(`
      INSERT INTO velos_work_observations AS o
        (conversation_id, sandbox_id, session_id, fingerprint, progress_at, observed_at, runtime, idle_since)
      SELECT id, $2, $3, $4, $5, $6, $7, CASE WHEN $7 = 'idle' THEN $6::bigint ELSE NULL END
      FROM velos_conversations WHERE id = $1 AND sandbox_id = $2 AND opencode_session_id = $3 AND state = 'active'
      ON CONFLICT (conversation_id) DO UPDATE SET
        sandbox_id = EXCLUDED.sandbox_id, session_id = EXCLUDED.session_id, fingerprint = EXCLUDED.fingerprint,
        progress_at = CASE WHEN o.sandbox_id <> EXCLUDED.sandbox_id OR o.session_id <> EXCLUDED.session_id THEN EXCLUDED.progress_at
          WHEN o.fingerprint <> EXCLUDED.fingerprint THEN EXCLUDED.observed_at ELSE o.progress_at END,
        idle_since = CASE WHEN EXCLUDED.runtime <> 'idle' THEN NULL
          WHEN o.runtime = 'idle' AND o.fingerprint = EXCLUDED.fingerprint AND o.sandbox_id = EXCLUDED.sandbox_id AND o.session_id = EXCLUDED.session_id
          THEN COALESCE(o.idle_since, EXCLUDED.observed_at) ELSE EXCLUDED.observed_at END,
        observed_at = EXCLUDED.observed_at, runtime = EXCLUDED.runtime
      WHERE o.observed_at <= EXCLUDED.observed_at
      RETURNING progress_at, idle_since`,
      [input.conversationId, input.sandboxId, input.sessionId, input.fingerprint, input.progressAt, input.at, input.runtime])
    const row = result.rows[0]
    return row === undefined ? null : { progressAt: num(row.progress_at), idleSince: nullableNum(row.idle_since) }
  }

  async close(): Promise<void> {}
}

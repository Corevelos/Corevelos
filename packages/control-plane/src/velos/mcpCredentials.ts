import type { Db } from '../db/pool.js'
import { AppError } from '../errors.js'
import type { KeyService } from '../keys/service.js'
import { generateApiKey, secretMatches } from '../keys/token.js'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'

/** Distinct audience/format: these credentials are never accepted by REST auth. */
const TOKEN = /^cva_([A-Za-z0-9]{10})_([A-Za-z0-9]{43})$/

/** One durable identity per owner/workspace/project; one hash per live conversation. */
export class VelosMcpCredentials {
  constructor(private readonly db: Db, private readonly keys: KeyService,
    private readonly pepper: string, private readonly now = () => Date.now()) {}

  async create(subjectId: string, _name: string, organizationId: string | null = null,
    projectId: string | null = null, conversationId?: string, lifetimeSeconds = 3600,
    startupId?: string | null, hardExpiresAt?: number) {
    if (!projectId || !conversationId || !startupId || !Number.isInteger(lifetimeSeconds) || lifetimeSeconds <= 0)
      throw new Error('A claimed conversation, project and bounded lifetime are required')
    const runtime = generateApiKey(this.pepper)
    const inference = generateApiKey(this.pepper)
    const identity = generateApiKey(this.pepper)
    const at = this.now()
    if (hardExpiresAt !== undefined && (!Number.isSafeInteger(hardExpiresAt) || hardExpiresAt <= at || hardExpiresAt > at + 86_400_000))
      throw new Error('A run deadline within 24 hours is required')
    const expiresAt = Math.min(at + Math.min(lifetimeSeconds, 3600) * 1000, hardExpiresAt ?? Infinity)
    return this.db.withTransaction(async tx => {
      // Serialize issuance with Stop, project changes, and other startup claims.
      const claimed = await tx.query(`SELECT id FROM velos_conversations
        WHERE id=$1 AND owner_sub=$2 AND organization_id IS NOT DISTINCT FROM $3
          AND (project_id=$4 OR project_id IS NULL) AND state='starting' AND startup_id=$5
          AND ($6::bigint IS NULL OR runtime_expires_at=$6)
        FOR UPDATE`, [conversationId, subjectId, organizationId, projectId, startupId, hardExpiresAt ?? null])
      if (!claimed.rowCount) throw new AppError(409, 'conflict', 'Agent startup was cancelled.')
      const result = await tx.query(`INSERT INTO api_keys
          (key_id,subject_id,organization_id,project_id,name,secret_hash,created_at,category,managed,ai_access)
        VALUES ($1,$2,$3,$4,'Velos Agent',$5,$6,'velos-agent',true,true)
        ON CONFLICT (subject_id, (COALESCE(organization_id, '')), project_id) WHERE managed
        DO UPDATE SET managed=api_keys.managed
        RETURNING key_id,revoked_at`,
        [identity.keyId, subjectId, organizationId, projectId, identity.secretHash, at])
      const key = result.rows[0]!
      if (key.revoked_at !== null) throw new AppError(403, 'forbidden', 'The Velos Agent identity has been revoked for this project.')
      // Identity secrets are discarded. Only the dedicated MCP verifier accepts
      // runtime secrets; even discovering the identity's discarded secret cannot
      // authenticate it as a regular API key.
      await tx.query(`INSERT INTO velos_mcp_credentials
          (runtime_id,conversation_id,key_id,secret_hash,expires_at,created_at,ai_secret_hash,hard_expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (conversation_id) DO UPDATE SET runtime_id=EXCLUDED.runtime_id,
          key_id=EXCLUDED.key_id,secret_hash=EXCLUDED.secret_hash,ai_secret_hash=EXCLUDED.ai_secret_hash,
          expires_at=EXCLUDED.expires_at,created_at=EXCLUDED.created_at,hard_expires_at=EXCLUDED.hard_expires_at`,
        [runtime.keyId, conversationId, key.key_id, runtime.secretHash,
          expiresAt, at, inference.secretHash, hardExpiresAt ?? expiresAt])
      return { token: `cva_${runtime.keyId}_${runtime.secret}`, aiToken: `cvi_${runtime.keyId}_${inference.secret}`,
        record: { keyId: runtime.keyId, attributionKeyId: String(key.key_id) } }
    })
  }

  /** Controller-only renewal; bearer use cannot extend or revive its lease. */
  async renew(binding: { id: string; sandboxId: string | null; opencodeSessionId: string | null; mcpKeyId: string | null; runtimeExpiresAt: number | null }, lifetimeSeconds: number): Promise<boolean> {
    if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds <= 0 || lifetimeSeconds > 3600) return false
    const at = this.now()
    return this.db.withTransaction(async tx => {
      const current = await tx.query(`SELECT id,owner_sub,organization_id,project_id FROM velos_conversations WHERE id=$1 AND state='active'
        AND sandbox_id=$2 AND opencode_session_id=$3 AND mcp_key_id=$4
        AND runtime_expires_at=$5 AND runtime_expires_at>$6 FOR UPDATE`,
      [binding.id, binding.sandboxId, binding.opencodeSessionId, binding.mcpKeyId, binding.runtimeExpiresAt, at])
      if (!current.rowCount) return false
      const renewed = await tx.query(`UPDATE velos_mcp_credentials r
        SET expires_at=GREATEST(r.expires_at,LEAST(r.hard_expires_at,$3::bigint))
        FROM api_keys k WHERE r.runtime_id=$1 AND r.conversation_id=$2 AND r.key_id=k.key_id
          AND k.managed AND k.revoked_at IS NULL AND k.ai_access AND r.ai_secret_hash IS NOT NULL
          AND r.expires_at>$4 AND r.hard_expires_at=$5 AND r.hard_expires_at>$4
          AND k.subject_id=$6 AND k.organization_id IS NOT DISTINCT FROM $7
          AND ($8::text IS NULL OR k.project_id=$8)`,
      [binding.mcpKeyId, binding.id, at + lifetimeSeconds * 1000, at, binding.runtimeExpiresAt,
        current.rows[0]!.owner_sub, current.rows[0]!.organization_id, current.rows[0]!.project_id])
      return renewed.rowCount > 0
    })
  }

  async revoke(subjectId: string, runtimeId: string): Promise<boolean> {
    const result = await this.db.query(`DELETE FROM velos_mcp_credentials r USING api_keys k
      WHERE r.runtime_id=$1 AND r.key_id=k.key_id AND k.subject_id=$2`, [runtimeId, subjectId])
    if (result.rowCount) return true
    // Compatibility for pre-migration conversation bindings. Never revoke the
    // shared identity as a side effect of stopping one runtime.
    const legacy = await this.keys.get(subjectId, runtimeId)
    return legacy && !legacy.managed ? this.keys.revoke(subjectId, runtimeId) : false
  }

  async isActive(runtimeId: string): Promise<boolean> {
    const result = await this.db.query(`SELECT 1 FROM velos_mcp_credentials r
      JOIN api_keys k ON k.key_id=r.key_id
      WHERE r.runtime_id=$1 AND r.expires_at>$2 AND k.revoked_at IS NULL AND r.ai_secret_hash IS NOT NULL`, [runtimeId, this.now()])
    return result.rowCount > 0
  }

  async identityId(runtimeId: string): Promise<string | undefined> {
    const result = await this.db.query(`SELECT key_id FROM velos_mcp_credentials WHERE runtime_id=$1
      UNION ALL SELECT k.key_id FROM api_keys k JOIN velos_conversations c
        ON c.owner_sub=k.subject_id AND c.organization_id IS NOT DISTINCT FROM k.organization_id
        AND c.project_id=k.project_id
      WHERE c.mcp_key_id=$1 AND k.managed LIMIT 1`, [runtimeId])
    return result.rows[0] ? String(result.rows[0].key_id) : undefined
  }

  async verify(token: string, purpose: 'mcp' | 'ai' = 'mcp'): Promise<AuthenticatedUser | null> {
    const match = (purpose === 'mcp' ? TOKEN : /^cvi_([A-Za-z0-9]{10})_([A-Za-z0-9]{43})$/).exec(token)
    if (!match) return null
    const result = await this.db.query(`SELECT k.key_id,k.subject_id,k.organization_id,k.project_id,
        r.secret_hash,r.ai_secret_hash,k.ai_access,r.expires_at,k.revoked_at,c.state,c.sandbox_id,r.conversation_id
      FROM velos_mcp_credentials r JOIN api_keys k ON k.key_id=r.key_id
      JOIN velos_conversations c ON c.id=r.conversation_id
      WHERE r.runtime_id=$1 AND c.mcp_key_id=r.runtime_id AND k.managed
        AND c.owner_sub=k.subject_id AND c.organization_id IS NOT DISTINCT FROM k.organization_id
        AND (c.project_id=k.project_id OR c.project_id IS NULL)`, [match[1]])
    const row = result.rows[0]
    const digest = row ? (purpose === 'ai' ? row.ai_secret_hash : row.secret_hash) : null
    const validSecret = secretMatches(match[2]!, this.pepper, digest === null || digest === undefined ? null : String(digest))
    if (!row || !validSecret || (purpose === 'ai' && (!row.ai_access || !row.ai_secret_hash)) || row.revoked_at !== null || Number(row.expires_at) <= this.now()
      || !['active', 'starting'].includes(String(row.state)) || row.sandbox_id === null) return null
    await this.db.query(`UPDATE api_keys SET last_used_at=$2
      WHERE key_id=$1 AND (last_used_at IS NULL OR last_used_at<$2::bigint-60000)`, [row.key_id, this.now()])
    return { sub: String(row.subject_id),
      ...(row.organization_id === null ? {} : { organizationId: String(row.organization_id) }),
      ...(purpose === 'ai' ? { canUseAi: true as const } : {}),
      viaApiKey: true, apiKeyId: String(row.key_id), velosConversationId: String(row.conversation_id), velosRuntimeId: match[1]!, keyProjectId: String(row.project_id),
      claims: { sub: String(row.subject_id), cvk: String(row.key_id), velos: true } }
  }
}

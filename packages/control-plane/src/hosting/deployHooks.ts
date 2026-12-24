/**
 * Per-service deploy hooks — the secret URL an external CI/CD system calls to
 * start a release without holding a Corevelos API key.
 *
 * Only the SHA-256 digest of the 256-bit token is stored. The full URL is
 * returned exactly once, when the hook is created or rotated, matching the
 * platform's single-delivery rule for credentials. Creating or rotating a hook
 * replaces the previous token atomically.
 */
import { createHash, randomBytes } from 'node:crypto'
import { hostedDeployHookTokenPattern, type HostedDeployHook } from '@corevelos/contract'
import type { Db } from '../db/pool.js'

/** A 32-byte base64url token — the same shape every platform bearer token uses. */
export { hostedDeployHookTokenPattern }

export function newHostedDeployHookToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hostedDeployHookTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export interface HostedDeployHookRow {
  service_id: string
  token_hash: string
  actor_sub: string
  organization_id: string | null
  actor_role: string | null
  created_at: Date
  rotated_at: Date | null
  last_used_at: Date | null
}

export interface HostedDeployHookIdentity {
  readonly sub: string
  readonly organizationId?: string
  readonly role?: string
}

function dto(row: HostedDeployHookRow): HostedDeployHook {
  return {
    serviceId: row.service_id,
    createdAt: row.created_at.toISOString(),
    rotatedAt: row.rotated_at?.toISOString() ?? null,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  }
}

export class HostedDeployHooks {
  constructor(private readonly db: Db) {}

  async get(serviceId: string): Promise<HostedDeployHook | null> {
    const { rows: [row] } = await this.db.query<HostedDeployHookRow>(
      'SELECT * FROM hosting_deploy_hooks WHERE service_id=$1', [serviceId],
    )
    return row ? dto(row) : null
  }

  /**
   * Creates the service's deploy hook or rotates its token. Rotation updates
   * the stored digest and stamps `rotated_at`; the URL is returned once and
   * never persisted.
   */
  async rotate(serviceId: string, identity: HostedDeployHookIdentity): Promise<{ hook: HostedDeployHook; token: string }> {
    const token = newHostedDeployHookToken()
    const { rows: [row] } = await this.db.query<HostedDeployHookRow>(`
      INSERT INTO hosting_deploy_hooks
        (service_id, token_hash, actor_sub, organization_id, actor_role, created_at, rotated_at)
      VALUES ($1,$2,$3,$4,$5,now(),NULL)
      ON CONFLICT (service_id) DO UPDATE SET
        token_hash=EXCLUDED.token_hash,
        actor_sub=EXCLUDED.actor_sub,
        organization_id=EXCLUDED.organization_id,
        actor_role=EXCLUDED.actor_role,
        rotated_at=now()
      RETURNING *`,
    [serviceId, hostedDeployHookTokenHash(token), identity.sub, identity.organizationId ?? null, identity.role ?? null])
    return { hook: dto(row!), token }
  }

  async revoke(serviceId: string): Promise<boolean> {
    const { rowCount } = await this.db.query('DELETE FROM hosting_deploy_hooks WHERE service_id=$1', [serviceId])
    return (rowCount ?? 0) > 0
  }

  /**
   * Resolves a live deploy hook token for an existing, non-deleted service in
   * an active project. Invalid, revoked and deleted-service tokens all resolve
   * to `null` so callers can answer one indistinguishable 404.
   */
  async findLiveToken(token: string): Promise<HostedDeployHookRow | null> {
    if (!hostedDeployHookTokenPattern.test(token)) return null
    const { rows: [row] } = await this.db.query<HostedDeployHookRow>(`
      SELECT h.* FROM hosting_deploy_hooks h
      JOIN hosted_services s ON s.id=h.service_id
      JOIN projects p ON p.id=s.project_id
      WHERE h.token_hash=$1 AND s.deleted_at IS NULL AND p.archived_at IS NULL`,
    [hostedDeployHookTokenHash(token)])
    return row ?? null
  }

  async markUsed(serviceId: string): Promise<void> {
    await this.db.query('UPDATE hosting_deploy_hooks SET last_used_at=now() WHERE service_id=$1', [serviceId])
  }
}

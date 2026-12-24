import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { HostedBuildLogsSchema, HostedBuiltImage, HostedRailpackInfo, HostedRelease, HostedReleaseSpec, HostedService } from '@corevelos/contract'
import type { z } from 'zod'
import type { Db, Queryable } from '../db/pool.js'
import type { BuildEntitlementsPolicy, ResourcePolicyHooks } from '../ports/policy.js'
import { AppError, conflict, notFound } from '../errors.js'
import type { AuthActor } from '../ports/auth.js'
import type { HostingConfig } from './config.js'

type TriggerKind = NonNullable<HostedRelease['trigger']>

export const hostedReleaseActor = Symbol('hosted release actor')
export const hostedCatalogVolume = Symbol('hosted catalog volume service ID')
export const hostedBuildActor = Symbol('hosted build actor')
export const hostedSandboxStart = Symbol('hosted sandbox start')
export type HostedSandboxStart = {
  notAfter: number
  storageMib?: number
  record(sandboxId: string): Promise<boolean>
  beforeBoot?(): Promise<void>
  discarded?(sandboxId: string): Promise<void>
}

type ReleaseRow = {
  id: string
  service_id: string
  rollback_from: string | null
  recovery_from: string | null
  environment_revision_id: string | null
  use_current_environment: boolean
  spec: HostedReleaseSpec
  status: HostedRelease['status']
  sandbox_id: string | null
  builder_sandbox_id: string | null
  build_claim_until: Date | null
  built_image: HostedBuiltImage | null
  railpack_info: HostedRailpackInfo | null
  build_phase: z.infer<typeof HostedBuildLogsSchema>['phase']
  resolved_port: number | null
  trigger_kind: TriggerKind
  commit_message: string | null
  commit_author: string | null
  github_deployment_id: string | number | null
  pr_number: number | null
  lease_token: string | null
  failure: string | null
  actor_sub: string
  organization_id: string | null
  key_id: string | null
  actor_role: string | null
  activated_at: Date | null
  expires_at: Date | null
  created_at: Date
  updated_at: Date
}

export type ReleaseWork = ReleaseRow & { project_id: string, port: number | null, mode: HostedService['mode'], catalog_app?: string | null, catalog_volume_id?: string | null, active_sandbox_id?: string | null }
export type ReleaseProbe = Pick<ReleaseRow, 'id' | 'service_id' | 'actor_sub' | 'organization_id' | 'expires_at'> & { sandbox_id: string, archived: boolean }

/** A deployment held behind GitHub checks on its head commit. */
export type HostedCiGateRow = {
  release_id: string
  service_id: string
  installation_id: string | number
  repository: string
  head_sha: string
  state: 'waiting' | 'passed' | 'failed'
  failure: string | null
  deadline_at: Date
  last_checked_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface RecordLossOptions {
  /** When false, never auto-enqueue a recovery deployment. */
  allowRecovery?: boolean
  /** Terminal status recorded when recovery is disallowed (defaults to 'retired'). */
  status?: 'failed' | 'retired'
  /** Human-readable stop/failure message stored on the release row. */
  reason?: string
}

const deployLeaseSeconds = 10 * 60
export const hostedBuildSeconds = 20 * 60
const drainSeconds = 35
const maxBuildLogChars = 65_536
const maxRuntimeFailureLogChars = 20_000
const runtimeFailureLogHeader = '\n\n--- Runtime startup log (captured before container shutdown) ---\n'

/**
 * Appends a bounded tail of redacted runtime logs to `existing` build logs
 * while keeping total length within Postgres's 64 KiB `build_log` check.
 * When truncating an existing GitHub build log, preserves both the initial
 * build plan header and the newest build tail alongside the runtime traceback.
 */
export function mergeBuildAndFailureLog(existing: string, runtimeLog: string, maxChars = maxBuildLogChars): string {
  const cleanExisting = existing.replaceAll('\0', '')
  const cleanRuntime = runtimeLog.replaceAll('\0', '').trim()
  if (!cleanRuntime) return cleanExisting.slice(-maxChars)

  const header = cleanExisting ? runtimeFailureLogHeader : runtimeFailureLogHeader.trimStart()
  const maxRuntimeBody = Math.max(0, Math.min(maxRuntimeFailureLogChars, maxChars - header.length))
  const runtimeSection = header + (cleanRuntime.length > maxRuntimeBody ? cleanRuntime.slice(-maxRuntimeBody) : cleanRuntime)
  if (!cleanExisting) return runtimeSection.slice(-maxChars)
  if (cleanExisting.length + runtimeSection.length <= maxChars) return cleanExisting + runtimeSection

  const budget = maxChars - runtimeSection.length
  if (budget <= 0) return runtimeSection.slice(-maxChars)
  const marker = '\n... [truncated] ...\n'
  if (budget <= marker.length + 128) return cleanExisting.slice(-budget) + runtimeSection
  const headSize = Math.min(16_000, Math.floor((budget - marker.length) * 0.35))
  const tailSize = budget - marker.length - headSize
  return cleanExisting.slice(0, headSize) + marker + cleanExisting.slice(-tailSize) + runtimeSection
}

export function releaseActor(release: ReleaseWork): AuthActor & { [hostedReleaseActor]: true } {
  return {
    sub: release.actor_sub, claims: {}, [hostedReleaseActor]: true,
    ...(release.organization_id ? { organizationId: release.organization_id } : {}),
    ...(release.actor_role ? { role: release.actor_role } : {}),
    ...(release.key_id ? { apiKeyId: release.key_id, viaApiKey: true as const } : {}),
  }
}

function dto(row: ReleaseRow): HostedRelease {
  // Existing clients parse the nested release spec as a strict object.
  const { targetPort, ...spec } = row.spec
  return {
    id: row.id, serviceId: row.service_id, status: row.status, spec,
    ...(targetPort !== undefined ? { targetPort } : {}),
    rollbackFrom: row.rollback_from, recoveryFrom: row.recovery_from, sandboxId: row.sandbox_id, failure: row.failure,
    environmentRevision: row.environment_revision_id,
    trigger: row.trigger_kind,
    commitMessage: row.commit_message,
    commitAuthor: row.commit_author,
    pullRequestNumber: row.pr_number,
    ...(row.built_image ? { builtImage: row.built_image } : {}),
    ...(row.railpack_info ? { railpack: row.railpack_info } : {}),
    ...(row.build_phase ? { buildPhase: row.build_phase } : {}),
    ...(row.resolved_port != null ? { resolvedPort: row.resolved_port } : {}),
    activatedAt: row.activated_at?.toISOString() ?? null,
    ...(row.expires_at ? { expiresAt: row.expires_at.toISOString() } : {}),
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  }
}

export class HostedReleaseStore {
  private onTransition?: (releaseId: string) => void

  constructor(
    private readonly db: Db,
    private readonly trialBuildOverride?: HostingConfig['HOSTING_TRIAL_BUILD_OVERRIDE'],
    private readonly formatBuildQuotaError?: ResourcePolicyHooks['formatBuildQuotaError'],
    private readonly ciWaitTimeoutSeconds = 7200,
  ) {}

  /**
   * Enforces GitHub source-build attempt ceilings for the actor/workspace when
   * a deployment policy enables `enforceEntitlements`.
   *
   * `alreadyCounted` is true when called inside `startBuild()` right after
   * stamping `build_started_at = now()` on the current release row.
   */
  async assertBuildAttemptAllowed(
    actor: Pick<AuthActor, 'sub' | 'organizationId'>,
    policy: BuildEntitlementsPolicy | null | undefined,
    options?: { tx?: Queryable; alreadyCounted?: boolean },
  ): Promise<void> {
    if (!policy || !policy.enforceEntitlements) return
    const queryable = options?.tx ?? this.db
    const subjectId = actor.organizationId ?? actor.sub
    const personalOverride =
      policy.trialLifetimeCap &&
      (actor.organizationId ?? null) === null &&
      this.trialBuildOverride?.subjectId === subjectId
        ? this.trialBuildOverride
        : undefined
    const limit = personalOverride?.limit ?? policy.maxAttempts
    const { rows: [usage] } = await queryable.query<{ actor_count: number; workspace_count: number }>(
      `SELECT
         count(*) FILTER (WHERE actor_sub = $1)::int AS actor_count,
         count(*) FILTER (WHERE COALESCE(organization_id, actor_sub) = $2)::int AS workspace_count
       FROM hosted_releases
       WHERE spec #>> '{source,kind}' = 'github'
         AND rollback_from IS NULL
         AND recovery_from IS NULL
         AND build_started_at IS NOT NULL
         AND ($3::boolean OR build_started_at >= now() - interval '24 hours')
         AND (actor_sub = $1 OR COALESCE(organization_id, actor_sub) = $2)`,
      [actor.sub, subjectId, policy.trialLifetimeCap],
    )
    const used = policy.trialLifetimeCap
      ? Math.max(usage?.actor_count ?? 0, usage?.workspace_count ?? 0)
      : (usage?.workspace_count ?? 0)
    const exceeded = options?.alreadyCounted ? used > limit : used >= limit
    if (!exceeded) return
    if (this.formatBuildQuotaError) {
      throw this.formatBuildQuotaError({ policy, used, limit })
    }
    throw new AppError(
      429,
      'quota_exceeded',
      `GitHub source-build attempt limit (${limit}) reached.`,
      { details: { tierId: policy.tierId, entitlement: 'githubBuild.maxAttempts', used, limit } },
    )
  }

  setTransitionHook(hook: (releaseId: string) => void) {
    this.onTransition = hook
  }

  async setGitHubDeploymentId(releaseId: string, deploymentId: number) {
    await this.db.query(
      'UPDATE hosted_releases SET github_deployment_id=COALESCE(github_deployment_id,$2) WHERE id=$1',
      [releaseId, deploymentId],
    )
  }

  async enqueue(
    actor: AuthActor,
    serviceId: string,
    requestId: string,
    input: HostedReleaseSpec | string,
    useCurrentEnvironment = false,
    options?: {
      trigger?: TriggerKind
      commitMessage?: string | null
      commitAuthor?: string | null
      prNumber?: number | null
      supersedeQueued?: boolean
      /** Cancel a queued or in-flight deployment too (auto-cancel overlapping deploy). */
      supersedeInProgress?: boolean
      /** Hold this deployment behind GitHub checks on the head commit. */
      ciGate?: { installationId: number; repository: string; headSha: string }
      retryPublished?: boolean
      retryTargetPort?: number | 'auto'
      resizeCompute?: { cpu: number | null; memory: number | null; rootfsSize: string | null }
      catalogTransaction?: Queryable
      catalogRedeploy?: boolean
    },
  ) {
    const apply = async (tx: Queryable) => {
      const { rows: [service] } = await tx.query<{
        mode: string
        candidate_sandbox_id: string | null
        catalog_app?: string
        cpu: number | null
        memory: number | null
        rootfs_size: string | null
      }>(`
        SELECT s.mode, s.candidate_sandbox_id, s.catalog_app, s.cpu, s.memory, s.rootfs_size FROM hosted_services s JOIN projects p ON p.id=s.project_id
        WHERE s.id=$1 AND s.deleted_at IS NULL AND p.archived_at IS NULL FOR UPDATE OF s`, [serviceId])
      if (!service) throw notFound('Hosted service not found.')
      if (service.catalog_app && (options?.retryPublished || (typeof input !== 'string' && !options?.catalogTransaction))) {
        throw conflict('Catalog apps use their reviewed image and storage configuration. Use Redeploy to restart the app.')
      }
      const isResize = typeof input === 'string' && options?.resizeCompute !== undefined
      const retryFrom = typeof input === 'string' && !isResize && options?.retryPublished ? input : null
      const rollbackFrom = typeof input === 'string' && !isResize && !retryFrom ? input : null
      let spec: HostedReleaseSpec
      let environmentRevision: string | null = null
      let builtImage: HostedBuiltImage | null = null
      let railpack: HostedRailpackInfo | null = null
      let commitMessage = options?.commitMessage ?? null
      let commitAuthor = options?.commitAuthor ?? null
      if (typeof input === 'string') {
        const { rows: [previous] } = await tx.query<ReleaseRow>(`
          SELECT * FROM hosted_releases WHERE service_id=$1 AND id=$2
          AND (CASE
                 WHEN $3::boolean THEN status IN ('failed','retired') AND built_image IS NOT NULL
                 WHEN $5::boolean THEN activated_at IS NOT NULL OR built_image IS NOT NULL
                   OR ($4::boolean AND status IN ('failed','cancelled'))
                   OR spec #>> '{source,kind}' <> 'github'
                 ELSE activated_at IS NOT NULL OR ($4::boolean AND status IN ('failed','cancelled'))
               END)`,
        [serviceId, input, Boolean(retryFrom), Boolean(service.catalog_app && options?.catalogRedeploy), isResize])
        if (!previous) throw notFound(retryFrom ? 'No published image is available for this release.' : 'Previously active release not found.')
        if (isResize && options?.resizeCompute) {
          const { cpu: _prevCpu, memory: _prevMem, rootfsSize: _prevDisk, ...baseSpec } = previous.spec
          spec = {
            ...baseSpec,
            ...(options.resizeCompute.cpu !== null ? { cpu: options.resizeCompute.cpu } : {}),
            ...(options.resizeCompute.memory !== null ? { memory: options.resizeCompute.memory } : {}),
            ...(options.resizeCompute.rootfsSize !== null ? { rootfsSize: options.resizeCompute.rootfsSize } : {}),
          }
        } else if (retryFrom) {
          const { cpu: _prevCpu, memory: _prevMem, rootfsSize: _prevDisk, ...baseSpec } = previous.spec
          spec = {
            ...baseSpec,
            ...(service.cpu !== null ? { cpu: service.cpu } : {}),
            ...(service.memory !== null ? { memory: service.memory } : {}),
            ...(service.rootfs_size !== null ? { rootfsSize: service.rootfs_size } : {}),
            ...(options?.retryTargetPort !== undefined ? { targetPort: options.retryTargetPort } : {}),
          }
        } else {
          const { cpu: _prevCpu, memory: _prevMem, rootfsSize: _prevDisk, ...baseSpec } = previous.spec
          spec = {
            ...baseSpec,
            ...(service.cpu !== null ? { cpu: service.cpu } : {}),
            ...(service.memory !== null ? { memory: service.memory } : {}),
            ...(service.rootfs_size !== null ? { rootfsSize: service.rootfs_size } : {}),
          }
        }
        builtImage = previous.built_image
        railpack = previous.railpack_info
        environmentRevision = previous.environment_revision_id
        commitMessage ??= previous.commit_message
        commitAuthor ??= previous.commit_author
      } else {
        spec = input
      }
      if (spec.readinessPath && service.mode !== 'https' && !service.catalog_app) throw conflict('HTTP readiness is available for HTTPS services.')
      if (!spec.readinessPath && service.mode === 'https') throw conflict('Set an HTTP readiness path for this HTTPS release.')
      if (spec.targetPort !== undefined && service.mode !== 'https') throw conflict('A release target port is only available for HTTPS services.')
      if (spec.targetPort === 'auto' && spec.source.kind === 'template') throw conflict('Automatic ports require an application image.')

      const { rows: [existing] } = await tx.query<ReleaseRow>(`
        SELECT * FROM hosted_releases WHERE service_id=$1 AND request_id=$2`, [serviceId, requestId])
      if (existing) {
        if (existing.rollback_from !== rollbackFrom || existing.recovery_from !== retryFrom ||
            existing.use_current_environment !== useCurrentEnvironment || !isDeepStrictEqual(existing.spec, spec)) {
          throw conflict('This request ID already belongs to a different release.')
        }
        return { release: dto(existing), superseded: [] as string[], isNew: false }
      }
      let superseded: string[] = []
      if (options?.supersedeQueued || options?.supersedeInProgress) {
        const cancelledStatuses = options.supersedeInProgress ? ['queued', 'deploying'] : ['queued']
        const { rows: supersededRows } = await tx.query<{ id: string; sandbox_id: string | null }>(`UPDATE hosted_releases SET status='cancelled',
          failure='Superseded by a newer commit.',lease_token=NULL,lease_until=NULL,
          build_claim_until=CASE WHEN builder_sandbox_id IS NULL THEN NULL ELSE build_claim_until END,
          cleanup_at=CASE WHEN sandbox_id IS NOT NULL THEN now() ELSE cleanup_at END,updated_at=now()
          WHERE service_id=$1 AND status = ANY($2::text[]) RETURNING id,sandbox_id`, [serviceId, cancelledStatuses])
        superseded = supersededRows.map(row => row.id)
        for (const row of supersededRows) {
          if (row.sandbox_id) {
            await tx.query('UPDATE hosted_services SET candidate_sandbox_id=NULL,candidate_hash=NULL WHERE id=$1 AND candidate_sandbox_id=$2',
              [serviceId, row.sandbox_id])
          }
        }
        if (superseded.length > 0) {
          await tx.query('DELETE FROM hosting_release_ci_gates WHERE release_id = ANY($1::uuid[])', [superseded])
        }
      }
      const { rowCount } = await tx.query(`SELECT 1 FROM hosted_releases
        WHERE service_id=$1 AND status IN ('queued','deploying')`, [serviceId])
      if (rowCount || service.candidate_sandbox_id) throw conflict('A replacement is already pending for this service.')
      const { rows: [environment] } = !rollbackFrom || useCurrentEnvironment
        ? await tx.query<{ id: string, revoked_at: Date | null }>(`SELECT id,revoked_at FROM hosted_environment_revisions
          WHERE service_id=$1 ORDER BY sequence DESC LIMIT 1`, [serviceId])
        : await tx.query<{ id: string, revoked_at: Date | null }>(`SELECT id,revoked_at FROM hosted_environment_revisions
          WHERE service_id=$1 AND id=$2`, [serviceId, environmentRevision])
      if (environment?.revoked_at) throw conflict('This environment revision is revoked. Save a new draft or roll back with the current environment.')
      const trigger: TriggerKind = options?.trigger ?? (isResize ? 'resize' : rollbackFrom ? 'rollback' : 'manual')
      const prNumber = options?.prNumber ?? null
      const { rows: [created] } = await tx.query<ReleaseRow>(`
        INSERT INTO hosted_releases (id,service_id,request_id,spec,rollback_from,actor_sub,organization_id,key_id,actor_role,
          environment_revision_id,use_current_environment,built_image,build_phase,trigger_kind,commit_message,commit_author,pr_number,recovery_from,railpack_info)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CASE WHEN $12::jsonb IS NOT NULL THEN 'complete' END,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [randomUUID(), serviceId, requestId, spec, rollbackFrom, actor.sub, actor.organizationId ?? null, actor.apiKeyId ?? null,
        actor.role ?? null, environment?.id ?? null, useCurrentEnvironment, builtImage, trigger, commitMessage, commitAuthor, prNumber, retryFrom, railpack])
      if (options?.ciGate) {
        await tx.query(`INSERT INTO hosting_release_ci_gates
          (release_id, service_id, installation_id, repository, head_sha, deadline_at)
          VALUES ($1,$2,$3,$4,$5,now()+$6::int*interval '1 second')`,
        [created!.id, serviceId, options.ciGate.installationId, options.ciGate.repository.toLowerCase(),
          options.ciGate.headSha, this.ciWaitTimeoutSeconds])
      }
      if (service.catalog_app) {
        // Stateful releases use one writer. Close the route and let the normal
        // cleanup worker confirm VM termination before claiming the replacement.
        await tx.query(`UPDATE hosted_services SET sandbox_id=NULL,publisher_hash=NULL,revision=revision+1
          WHERE id=$1 AND sandbox_id IS NOT NULL`, [serviceId])
        await tx.query(`UPDATE hosted_releases SET status='retired',cleanup_at=now(),updated_at=now()
          WHERE service_id=$1 AND status='active'`, [serviceId])
      }
      return { release: dto(created!), superseded, isNew: true }
    }
    if (options?.catalogTransaction) return (await apply(options.catalogTransaction)).release
    const result = await this.db.withTransaction(apply).catch((error: unknown) => {
      const constraint = error && typeof error === 'object' && 'constraint' in error ? error.constraint : undefined
      if (constraint === 'hosted_image_reclaimed') throw conflict('This release image has expired. Build the source again to deploy it.')
      if (constraint === 'hosted_image_reclaim_pending') throw new AppError(503, 'upstream_unavailable',
        'Storage cleanup is finishing for this service. Retry shortly.', { retryAfterSeconds: 30 })
      throw error
    })
    for (const oldId of result.superseded) this.onTransition?.(oldId)
    if (result.isNew) this.onTransition?.(result.release.id)
    return result.release
  }

  async list(serviceId: string, before?: string) {
    const { rows } = await this.db.query<ReleaseRow>(`
      SELECT r.* FROM hosted_releases r WHERE r.service_id=$1 AND ($2::uuid IS NULL OR
        (r.created_at,r.id) < (SELECT b.created_at,b.id FROM hosted_releases b WHERE b.id=$2 AND b.service_id=$1))
      ORDER BY r.created_at DESC,r.id DESC LIMIT 51`, [serviceId, before ?? null])
    const page = rows.slice(0, 50)
    return { releases: page.map(dto), nextCursor: rows.length > 50 ? page.at(-1)!.id : null }
  }

  async get(serviceId: string, id: string) {
    const { rows: [release] } = await this.db.query<ReleaseRow>(`
      SELECT * FROM hosted_releases WHERE service_id=$1 AND id=$2`, [serviceId, id])
    if (!release) throw notFound('Hosted release not found.')
    return dto(release)
  }

  async byRequest(tx: Queryable, serviceId: string, requestId: string) {
    const { rows: [release] } = await tx.query<ReleaseRow>(`
      SELECT * FROM hosted_releases WHERE service_id=$1 AND request_id=$2`, [serviceId, requestId])
    if (!release) throw notFound('Hosted release not found.')
    return dto(release)
  }

  async buildLogs(serviceId: string, id: string) {
    const { rows: [row] } = await this.db.query<{ phase: ReleaseRow['build_phase'], output: string }>(`
      SELECT build_phase AS phase,build_log AS output FROM hosted_releases WHERE service_id=$1 AND id=$2`, [serviceId, id])
    if (!row) throw notFound('Hosted release not found.')
    return row
  }

  async expireBuildLogs() {
    await this.db.query(`WITH expired AS (
      SELECT id FROM hosted_releases WHERE build_log<>'' AND status IN ('failed','cancelled','retired')
        AND updated_at < now()-interval '14 days' ORDER BY updated_at LIMIT 100 FOR UPDATE SKIP LOCKED
    ) UPDATE hosted_releases r SET build_log='' FROM expired WHERE r.id=expired.id`)
  }

  async cancel(serviceId: string, id: string) {
    const settled = await this.db.withTransaction(async tx => {
      await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [serviceId])
      const { rows: [release] } = await tx.query<ReleaseRow>(`
        SELECT * FROM hosted_releases WHERE service_id=$1 AND id=$2 FOR UPDATE`, [serviceId, id])
      if (!release) throw notFound('Hosted release not found.')
      if (release.status === 'cancelled') return { release: dto(release), changed: false }
      if (release.status !== 'queued' && release.status !== 'deploying') throw conflict('Only pending releases can be cancelled.')
      const { rows: [updated] } = await tx.query<ReleaseRow>(`UPDATE hosted_releases SET status='cancelled',
        lease_token=NULL,lease_until=NULL,
        build_claim_until=CASE WHEN builder_sandbox_id IS NULL THEN NULL ELSE build_claim_until END,
        cleanup_at=CASE WHEN sandbox_id IS NOT NULL THEN now() END,updated_at=now()
        WHERE id=$1 RETURNING *`, [id])
      if (release.sandbox_id) await tx.query(`UPDATE hosted_services SET candidate_sandbox_id=NULL,candidate_hash=NULL
        WHERE id=$1 AND candidate_sandbox_id=$2`, [serviceId, release.sandbox_id])
      await tx.query('DELETE FROM hosting_release_ci_gates WHERE release_id=$1', [id])
      return { release: dto(updated!), changed: true }
    })
    if (settled.changed) this.onTransition?.(settled.release.id)
    return settled.release
  }

  async claim(
    source?: boolean,
    options?: { maxConcurrentBuilds?: number; maxConcurrentBuildsPerWorkspace?: number },
  ) {
    const maxConcurrentBuilds = Math.max(1, Math.floor(options?.maxConcurrentBuilds ?? 1))
    const maxPerWorkspace = Math.max(
      1,
      Math.min(maxConcurrentBuilds, Math.floor(options?.maxConcurrentBuildsPerWorkspace ?? 1)),
    )
    const claim = async (tx: Queryable) => (await tx.query<ReleaseWork>(`
      WITH candidate AS (
        SELECT r.id, (r.spec #>> '{source,kind}'='github' AND r.built_image IS NULL) AS build
        FROM hosted_releases r JOIN hosted_services s ON s.id=r.service_id
        JOIN projects p ON p.id=s.project_id WHERE r.status='queued' AND s.deleted_at IS NULL AND p.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM hosting_release_ci_gates gate
          WHERE gate.release_id=r.id AND gate.state='waiting')
        AND ($3::boolean IS NULL OR $3=(r.spec #>> '{source,kind}'='github' AND r.built_image IS NULL))
        AND (r.spec #>> '{source,kind}'<>'github' OR r.built_image IS NOT NULL OR (
          (SELECT count(*)::int FROM hosted_releases busy
           WHERE busy.build_claim_until IS NOT NULL OR busy.builder_sandbox_id IS NOT NULL
             OR (busy.status='deploying' AND busy.spec #>> '{source,kind}'='github' AND busy.built_image IS NULL)
          ) < $5::int
          AND (SELECT count(*)::int FROM hosted_releases busy
               JOIN hosted_services bs ON bs.id=busy.service_id
               JOIN projects bp ON bp.id=bs.project_id
               WHERE bp.workspace_id=p.workspace_id
                 AND (busy.build_claim_until IS NOT NULL OR busy.builder_sandbox_id IS NOT NULL
                   OR (busy.status='deploying' AND busy.spec #>> '{source,kind}'='github' AND busy.built_image IS NULL))
          ) < $6::int
        ))
        AND ((r.spec #>> '{source,kind}'='github' AND r.built_image IS NULL) OR NOT EXISTS (
          SELECT 1 FROM hosted_releases expired WHERE expired.service_id=r.service_id AND expired.expires_at<=now()
            AND expired.sandbox_id IS NOT NULL AND (expired.status='active' OR expired.cleanup_at IS NOT NULL)
        ))
        AND (s.catalog_app IS NULL OR NOT EXISTS (
          SELECT 1 FROM hosted_releases previous WHERE previous.service_id=r.service_id
            AND previous.sandbox_id IS NOT NULL AND previous.cleanup_at IS NOT NULL
        ))
        -- NO KEY UPDATE (not UPDATE) lets the claim coexist with FK KEY SHARE
        -- checks from lifecycle-event inserts while still excluding other claims/cancels.
        ORDER BY r.created_at,r.id LIMIT 1 FOR NO KEY UPDATE OF r SKIP LOCKED
      )
      UPDATE hosted_releases r SET status='deploying', lease_token=$1,
        lease_until=now()+($2+CASE WHEN c.build THEN $4 ELSE 0 END)*interval '1 second',
        build_claim_until=CASE WHEN c.build THEN now()+($2+$4)*interval '1 second' END, updated_at=now()
      FROM candidate c,hosted_services s WHERE r.id=c.id AND s.id=r.service_id
      RETURNING r.*,s.project_id,s.port,s.mode,s.catalog_app,s.catalog_volume_id,
        COALESCE(s.sandbox_id, (SELECT r2.sandbox_id FROM hosted_releases r2 WHERE r2.service_id=s.id AND r2.status='active' AND s.mode='worker' LIMIT 1)) AS active_sandbox_id`, [
      randomUUID(), deployLeaseSeconds, source ?? null, hostedBuildSeconds, maxConcurrentBuilds, maxPerWorkspace,
    ])).rows[0]
    const release = source === false ? await claim(this.db) : await this.db.withTransaction(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema(), 6241))')
      await tx.query(`SELECT set_config('corevelos.max_concurrent_builds', $1::text, true)`, [String(maxConcurrentBuilds)])
      await tx.query(`UPDATE hosted_releases SET build_claim_until=NULL WHERE build_claim_until IS NOT NULL
        AND builder_sandbox_id IS NULL AND (build_claim_until<=now()
          OR status IN ('failed','cancelled','active','retired')
          OR (status<>'deploying' AND build_started_at IS NULL))`)
      return claim(tx)
    })
    if (release) this.onTransition?.(release.id)
    return release
  }

  async startBuild(release: ReleaseWork, deadline: number, policy?: BuildEntitlementsPolicy | null) {
    await this.db.withTransaction(async tx => {
      const updated = await tx.query(`UPDATE hosted_releases SET build_started_at=COALESCE(build_started_at,now()),
        build_claim_until=LEAST(build_claim_until,$3::timestamptz)
        WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()
          AND build_claim_until>now() AND $3::timestamptz>now()`,
      [release.id, release.lease_token, new Date(deadline)])
      if (!updated.rowCount) throw conflict('This build no longer holds the builder slot.')
      await this.assertBuildAttemptAllowed(
        { sub: release.actor_sub, ...(release.organization_id ? { organizationId: release.organization_id } : {}) },
        policy,
        { tx, alreadyCounted: true },
      )
    })
  }

  async waivePlacementRefusal(release: ReleaseWork) {
    await this.db.query(`UPDATE hosted_releases SET build_claim_until=NULL, build_started_at=NULL
      WHERE id=$1 AND lease_token=$2 AND status='deploying'
        AND builder_sandbox_id IS NULL AND built_image IS NULL`,
    [release.id, release.lease_token])
  }

  async releaseUnusedBuildClaim(releaseId: string) {
    await this.db.query(`UPDATE hosted_releases SET build_claim_until=NULL
      WHERE id=$1 AND build_started_at IS NULL AND builder_sandbox_id IS NULL AND build_claim_until IS NOT NULL`, [releaseId])
  }

  async queueBuiltRuntime(release: ReleaseWork) {
    const { rowCount } = await this.db.query(`UPDATE hosted_releases SET status='queued',
        lease_token=NULL,lease_until=NULL,updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()
        AND built_image IS NOT NULL AND builder_sandbox_id IS NULL AND build_claim_until IS NULL`,
    [release.id, release.lease_token])
    if (rowCount) this.onTransition?.(release.id)
  }

  async recordSandbox(release: ReleaseWork, sandboxId: string) {
    return (await this.db.query(`UPDATE hosted_releases SET sandbox_id=$3,updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()
        AND (expires_at IS NULL OR expires_at>now())`,
    [release.id, release.lease_token, sandboxId])).rowCount === 1
  }

  async extendLease(release: ReleaseWork, seconds: number) {
    await this.db.query(`UPDATE hosted_releases SET lease_until=GREATEST(lease_until,now()+$3::int*interval '1 second'),
        updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()`,
    [release.id, release.lease_token, seconds])
  }

  /**
   * Stamps a hard wall-clock runtime deadline (`expires_at`) on a deploying
   * release when the workspace policy imposes a finite VM lifetime. Uses
   * `COALESCE` so retries within the same release cannot push the deadline out.
   */
  async beginRuntimeDeadline(release: ReleaseWork, seconds: number): Promise<Date> {
    const capped = Math.max(1, Math.floor(seconds))
    const { rows: [window] } = await this.db.query<{ expires_at: Date }>(`
      UPDATE hosted_releases
      SET expires_at=COALESCE(expires_at, now() + $3::int * interval '1 second'),
          updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()
      RETURNING expires_at`, [release.id, release.lease_token, capped])
    if (!window) throw conflict('The deployment is no longer pending.')
    return window.expires_at
  }

  async recordBuilder(release: ReleaseWork, sandboxId: string) {
    return (await this.db.query(`UPDATE hosted_releases SET builder_sandbox_id=$3,build_phase='checkout',updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()
        AND (expires_at IS NULL OR expires_at>now())`,
    [release.id, release.lease_token, sandboxId])).rowCount === 1
  }

  async ownsDeployment(release: ReleaseWork) {
    return (await this.db.query(`SELECT 1 FROM hosted_releases
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()`,
    [release.id, release.lease_token])).rowCount === 1
  }

  /**
   * Railpack package versions resolved by the service's most recent release
   * that went live, so a rebuild keeps runtimes stable across Railpack default
   * bumps (`railpack prepare --previous name@version`).
   */
  async previousRailpackPackages(serviceId: string, excludeReleaseId: string): Promise<Array<{ name: string, version: string }>> {
    const { rows: [row] } = await this.db.query<{ railpack_info: HostedRailpackInfo | null }>(`
      SELECT railpack_info FROM hosted_releases WHERE service_id=$1 AND id<>$2
        AND status IN ('active','retired') AND activated_at IS NOT NULL
        AND railpack_info IS NOT NULL AND built_image->>'builder'='railpack'
      ORDER BY activated_at DESC,created_at DESC LIMIT 1`, [serviceId, excludeReleaseId])
    return (row?.railpack_info?.packages ?? []).slice(0, 24).map(({ name, version }) => ({ name, version }))
  }

  async recordBuild(release: ReleaseWork, phase: NonNullable<ReleaseRow['build_phase']>, log: string, image?: HostedBuiltImage,
    railpack?: HostedRailpackInfo) {
    const update = async (tx: Queryable) => (await tx.query(`UPDATE hosted_releases SET build_phase=$3,build_log=$4,
      built_image=COALESCE($5::jsonb,built_image),railpack_info=COALESCE($6::jsonb,railpack_info),updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND status='deploying' AND lease_until>now()`,
    [release.id, release.lease_token, phase, log.replaceAll('\0', '').slice(-65_536), image ?? null, railpack ?? null])).rowCount === 1
    const ok = image ? await this.db.withTransaction(async tx => {
      const repository = image.image.split('@')[0]!
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 6731))', [repository])
      // A fenced build may publish identical source again after a previous deletion.
      await tx.query(`DELETE FROM hosted_image_reclaims reclaim WHERE reclaim.image=$3 AND reclaim.deleted_at IS NOT NULL
        AND reclaim.service_id=$4 AND EXISTS (SELECT 1 FROM hosted_releases WHERE id=$1 AND lease_token=$2
        AND service_id=$4 AND status='deploying' AND lease_until>now())`,
      [release.id, release.lease_token, image.image, release.service_id])
      return update(tx)
    }) : await update(this.db)
    if (ok && image) this.onTransition?.(release.id)
    return ok
  }

  async claimBuilderCleanup() {
    const { rows: [release] } = await this.db.query<ReleaseWork>(`
      WITH candidate AS (
        SELECT id FROM hosted_releases WHERE builder_sandbox_id IS NOT NULL
          AND status IN ('failed','cancelled','active','retired')
          AND (builder_cleanup_after IS NULL OR builder_cleanup_after<=now())
        ORDER BY builder_cleanup_after NULLS FIRST, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE hosted_releases r SET builder_cleanup_after=now()+interval '1 minute'
      FROM candidate c,hosted_services s WHERE r.id=c.id AND s.id=r.service_id
      RETURNING r.*,s.project_id,s.port,s.mode,s.catalog_app,s.catalog_volume_id`)
    return release
  }

  async forgetBuilder(releaseId: string, sandboxId: string) {
    await this.db.query(`UPDATE hosted_releases SET builder_sandbox_id=NULL,builder_cleanup_after=NULL,build_claim_until=NULL
      WHERE id=$1 AND (builder_sandbox_id=$2 OR builder_sandbox_id IS NULL)`, [releaseId, sandboxId])
  }

  async retire(tx: Queryable, serviceId: string) {
    await tx.query(`UPDATE hosted_releases SET status=CASE WHEN status='active' THEN 'retired' ELSE 'cancelled' END,
      lease_token=NULL,lease_until=NULL,cleanup_at=CASE WHEN sandbox_id IS NOT NULL THEN now() END,updated_at=now()
      WHERE service_id=$1 AND status IN ('queued','deploying','active')`, [serviceId])
    await tx.query('DELETE FROM hosting_release_ci_gates WHERE service_id=$1', [serviceId])
    // Immediately reclaim already-retired draining releases when the service is explicitly stopped or deleted.
    await tx.query(`UPDATE hosted_releases SET cleanup_at=now(),updated_at=now()
      WHERE service_id=$1 AND status='retired' AND cleanup_at IS NOT NULL AND cleanup_at>now()`, [serviceId])
  }

  async promote(tx: Queryable, serviceId: string, sandboxId: string) {
    const { rows: [release] } = await tx.query<{ id: string, eligible: boolean }>(`
      SELECT id,(status='deploying' AND lease_until>now() AND (expires_at IS NULL OR expires_at>now())) IS TRUE AS eligible FROM hosted_releases
      WHERE service_id=$1 AND sandbox_id=$2 FOR UPDATE`, [serviceId, sandboxId])
    if (!release) return true // Manually attached sandbox.
    if (!release.eligible) return false
    await tx.query(`UPDATE hosted_releases SET status='retired',cleanup_at=now()+$2*interval '1 second',updated_at=now()
      WHERE service_id=$1 AND status='active'`, [serviceId, drainSeconds])
    await tx.query(`UPDATE hosted_releases SET status='active',activated_at=now(),probe_after=now()+interval '30 seconds',
      lease_token=NULL,lease_until=NULL,updated_at=now()
      WHERE id=$1`, [release.id])
    return true
  }

  async fail(release: Pick<ReleaseRow, 'id' | 'service_id' | 'lease_token'>, failure: string, runtimeLog?: string) {
    const cleanRuntimeLog = runtimeLog?.replaceAll('\0', '').trim()
    const didFail = await this.db.withTransaction(async tx => {
      await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [release.service_id])
      const { rows: [current] } = await tx.query<{ build_log: string }>(
        `SELECT build_log FROM hosted_releases
         WHERE id=$1 AND lease_token IS NOT DISTINCT FROM $2::uuid AND status IN ('queued','deploying') FOR UPDATE`,
        [release.id, release.lease_token],
      )
      if (!current) return false
      const nextLog = cleanRuntimeLog
        ? mergeBuildAndFailureLog(current.build_log, cleanRuntimeLog)
        : current.build_log
      const { rows: [failed] } = await tx.query<{ sandbox_id: string | null }>(`
        UPDATE hosted_releases SET status='failed',failure=$3,build_log=$4,updated_at=now(),lease_token=NULL,lease_until=NULL,
          build_claim_until=CASE WHEN builder_sandbox_id IS NULL THEN NULL ELSE build_claim_until END,
          build_phase=CASE WHEN spec #>> '{source,kind}'='github' AND built_image IS NULL THEN 'failed' ELSE build_phase END,
          cleanup_at=CASE WHEN sandbox_id IS NOT NULL THEN now() END
        WHERE id=$1 AND lease_token IS NOT DISTINCT FROM $2::uuid AND status IN ('queued','deploying') RETURNING sandbox_id`,
      [release.id, release.lease_token, failure, nextLog])
      if (failed?.sandbox_id) await tx.query(`UPDATE hosted_services SET candidate_sandbox_id=NULL,candidate_hash=NULL
        WHERE id=$1 AND candidate_sandbox_id=$2`, [release.service_id, failed.sandbox_id])
      await tx.query('DELETE FROM hosting_release_ci_gates WHERE release_id=$1', [release.id])
      return Boolean(failed)
    })
    if (didFail) this.onTransition?.(release.id)
    return didFail
  }

  async expire() {
    const { rows } = await this.db.query<Pick<ReleaseRow, 'id' | 'service_id' | 'lease_token'>>(`
      SELECT r.id,r.service_id,r.lease_token FROM hosted_releases r
      JOIN hosted_services s ON s.id=r.service_id JOIN projects p ON p.id=s.project_id
      WHERE r.status IN ('queued','deploying') AND
        (r.lease_until<=now() OR (r.build_claim_until<=now() AND r.built_image IS NULL)
          OR s.deleted_at IS NOT NULL OR p.archived_at IS NOT NULL) LIMIT 10`)
    for (const release of rows) await this.fail(release, 'Deployment was interrupted or its project is unavailable.')
    const { rows: expired } = await this.db.query<{ id: string, service_id: string }>(`
      SELECT id,service_id FROM hosted_releases WHERE status='active' AND expires_at<=now()
      ORDER BY expires_at LIMIT 10`)
    for (const release of expired) {
      const retired = await this.db.withTransaction(async tx => {
        await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [release.service_id])
        const { rows: [row] } = await tx.query<{ sandbox_id: string }>(`
          UPDATE hosted_releases SET status='retired',failure='The free app reached its runtime deadline.',
            cleanup_at=now(),updated_at=now()
          WHERE id=$1 AND status='active' AND expires_at<=now() RETURNING sandbox_id`, [release.id])
        if (!row) return false
        await tx.query(`UPDATE hosted_services SET sandbox_id=NULL,publisher_hash=NULL,revision=revision+1
          WHERE id=$1 AND sandbox_id=$2`, [release.service_id, row.sandbox_id])
        return true
      })
      if (retired) this.onTransition?.(release.id)
    }
  }

  async claimCleanup() {
    const { rows: [release] } = await this.db.query<ReleaseWork>(`
      WITH candidate AS (
        SELECT id FROM hosted_releases WHERE cleanup_at<=now() ORDER BY cleanup_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE hosted_releases r SET lease_token=$1,lease_until=now()+interval '5 minutes',cleanup_at=now()+interval '5 minutes'
      FROM candidate c,hosted_services s WHERE r.id=c.id AND s.id=r.service_id
      RETURNING r.*,s.project_id,s.port,s.mode,s.catalog_app,s.catalog_volume_id`, [randomUUID()])
    return release
  }

  async finishCleanup(release: ReleaseWork) {
    await this.db.query(`UPDATE hosted_releases SET cleanup_at=NULL,lease_token=NULL,lease_until=NULL
      WHERE id=$1 AND lease_token=$2`, [release.id, release.lease_token])
  }

  /**
   * Retires any active or deploying hosted release bound to `sandboxId` after
   * an authoritative runtime deadline or policy enforcement termination. Never
   * enqueues an automatic recovery deployment.
   */
  async retireActiveBySandbox(sandboxId: string, reason: string): Promise<number> {
    const affected = await this.db.withTransaction(async tx => {
      const { rows: services } = await tx.query<{ service_id: string }>(`
        SELECT DISTINCT service_id FROM hosted_releases
        WHERE sandbox_id=$1 AND status IN ('active','deploying')
        ORDER BY service_id`, [sandboxId])
      const transitioned: string[] = []
      for (const { service_id } of services) {
        await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [service_id])
        const { rows: updated } = await tx.query<{ id: string }>(`
          UPDATE hosted_releases
          SET status=CASE WHEN status='active' THEN 'retired' ELSE 'failed' END,
              failure=$3,
              lease_token=NULL,
              lease_until=NULL,
              cleanup_at=now(),
              updated_at=now()
          WHERE service_id=$1 AND sandbox_id=$2 AND status IN ('active','deploying')
          RETURNING id`, [service_id, sandboxId, reason])
        if (!updated.length) continue
        for (const row of updated) transitioned.push(row.id)
        await tx.query('DELETE FROM hosting_release_ci_gates WHERE release_id = ANY($1::uuid[])', [updated.map(row => row.id)])
        await tx.query(`
          UPDATE hosted_services
          SET sandbox_id=CASE WHEN sandbox_id=$2 THEN NULL ELSE sandbox_id END,
              publisher_hash=CASE WHEN sandbox_id=$2 THEN NULL ELSE publisher_hash END,
              candidate_sandbox_id=CASE WHEN candidate_sandbox_id=$2 THEN NULL ELSE candidate_sandbox_id END,
              candidate_hash=CASE WHEN candidate_sandbox_id=$2 THEN NULL ELSE candidate_hash END,
              revision=CASE WHEN sandbox_id=$2 THEN revision+1 ELSE revision END
          WHERE id=$1 AND (sandbox_id=$2 OR candidate_sandbox_id=$2)`, [service_id, sandboxId])
      }
      return transitioned
    })
    for (const id of affected) this.onTransition?.(id)
    return affected.length
  }

  /**
   * Retires active releases and cancels pending releases across all hosted
   * services in a workspace (e.g. after workspace suspension/kill enforcement).
   * Never enqueues automatic recovery deployments.
   */
  async retireActiveByWorkspace(workspaceId: string, reason: string): Promise<number> {
    const affected = await this.db.withTransaction(async tx => {
      const { rows: services } = await tx.query<{ id: string }>(`
        SELECT s.id FROM hosted_services s
        JOIN projects p ON p.id=s.project_id
        WHERE p.workspace_id=$1 AND s.deleted_at IS NULL
          AND (
            s.sandbox_id IS NOT NULL
            OR s.candidate_sandbox_id IS NOT NULL
            OR EXISTS (SELECT 1 FROM hosted_releases r WHERE r.service_id=s.id AND r.status IN ('queued','deploying','active'))
          )
        ORDER BY s.id
        FOR UPDATE OF s`, [workspaceId])
      const transitioned: string[] = []
      for (const { id: serviceId } of services) {
        const { rows: updated } = await tx.query<{ id: string }>(`
          UPDATE hosted_releases
          SET status=CASE WHEN status='active' THEN 'retired' ELSE 'cancelled' END,
              failure=$2,
              lease_token=NULL,
              lease_until=NULL,
              build_claim_until=CASE WHEN builder_sandbox_id IS NULL THEN NULL ELSE build_claim_until END,
              cleanup_at=CASE WHEN sandbox_id IS NOT NULL THEN now() ELSE cleanup_at END,
              updated_at=now()
          WHERE service_id=$1 AND status IN ('queued','deploying','active')
          RETURNING id`, [serviceId, reason])
        for (const row of updated) transitioned.push(row.id)
        await tx.query('DELETE FROM hosting_release_ci_gates WHERE service_id=$1', [serviceId])
        await tx.query(`
          UPDATE hosted_services
          SET sandbox_id=NULL,
              publisher_hash=NULL,
              candidate_sandbox_id=NULL,
              candidate_hash=NULL,
              revision=revision+1
          WHERE id=$1 AND (sandbox_id IS NOT NULL OR candidate_sandbox_id IS NOT NULL)`, [serviceId])
      }
      return transitioned
    })
    for (const id of affected) this.onTransition?.(id)
    return affected.length
  }

  /** Waiting CI gates for one commit, oldest first. */
  async findWaitingCiGatesByCommit(installationId: number, repository: string, headSha: string): Promise<HostedCiGateRow[]> {
    const { rows } = await this.db.query<HostedCiGateRow>(`
      SELECT g.* FROM hosting_release_ci_gates g
      JOIN hosted_releases r ON r.id=g.release_id
      JOIN hosted_services s ON s.id=g.service_id
      JOIN projects p ON p.id=s.project_id
      WHERE g.state='waiting' AND g.installation_id=$1 AND g.repository=$2 AND g.head_sha=$3
        AND r.status='queued' AND s.deleted_at IS NULL AND p.archived_at IS NULL
      ORDER BY g.created_at, g.release_id`, [installationId, repository.toLowerCase(), headSha])
    return rows
  }

  /**
   * Claims waiting CI gates whose last check is stale for a fresh evaluation.
   * The claim only stamps `last_checked_at`; verdict updates stay conditional
   * so concurrent evaluators (webhook + poller) are safe.
   */
  async claimDueCiGates(limit = 4, staleSeconds = 10): Promise<HostedCiGateRow[]> {
    const { rows } = await this.db.query<HostedCiGateRow>(`
      WITH due AS (
        SELECT g.release_id FROM hosting_release_ci_gates g
        JOIN hosted_releases r ON r.id=g.release_id
        JOIN hosted_services s ON s.id=g.service_id
        JOIN projects p ON p.id=s.project_id
        WHERE g.state='waiting' AND r.status='queued' AND s.deleted_at IS NULL AND p.archived_at IS NULL
          AND (g.last_checked_at IS NULL OR g.last_checked_at <= now() - $2::int * interval '1 second')
        ORDER BY g.last_checked_at NULLS FIRST, g.deadline_at, g.release_id
        LIMIT $1 FOR UPDATE OF g SKIP LOCKED
      )
      UPDATE hosting_release_ci_gates g SET last_checked_at=now()
      FROM due WHERE g.release_id=due.release_id
      RETURNING g.*`, [Math.max(1, Math.floor(limit)), Math.max(0, Math.floor(staleSeconds))])
    return rows
  }

  /** Releases a deployment held behind checks; its queued row becomes claimable. */
  async passCiGate(releaseId: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `DELETE FROM hosting_release_ci_gates WHERE release_id=$1 AND state='waiting'`, [releaseId],
    )
    return (rowCount ?? 0) > 0
  }

  /**
   * Fails a still-queued deployment when its CI checks failed, timed out or
   * could not be verified. The gate row is removed either way so a late
   * verdict cannot resurrect a release that was cancelled meanwhile.
   */
  async failCiGate(gate: Pick<HostedCiGateRow, 'release_id' | 'service_id'>, reason: string): Promise<boolean> {
    const failed = await this.fail({ id: gate.release_id, service_id: gate.service_id, lease_token: null }, reason)
    if (!failed) await this.db.query('DELETE FROM hosting_release_ci_gates WHERE release_id=$1', [gate.release_id])
    return failed
  }

  async claimProbe() {
    const { rows: [probe] } = await this.db.query<ReleaseProbe>(`
      WITH candidate AS (
        SELECT r.id, (p.archived_at IS NOT NULL) AS archived FROM hosted_releases r
        JOIN hosted_services s ON s.id=r.service_id JOIN projects p ON p.id=s.project_id
        WHERE r.status='active' AND (s.mode='worker' OR r.sandbox_id=s.sandbox_id) AND r.probe_after<=now()
        ORDER BY r.probe_after LIMIT 1 FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE hosted_releases r SET probe_after=now()+interval '30 seconds'
      FROM candidate c WHERE r.id=c.id RETURNING r.id,r.service_id,r.sandbox_id,r.actor_sub,r.organization_id,r.expires_at,c.archived`)
    return probe
  }

  async clearMissing(probe: ReleaseProbe) {
    await this.db.query(`UPDATE hosted_releases SET missing_at=NULL WHERE id=$1 AND status='active' AND missing_at IS NOT NULL`, [probe.id])
  }

  async recordLoss(probe: ReleaseProbe, options?: RecordLossOptions) {
    const allowRecovery = options?.allowRecovery ?? true
    const fallbackStatus = allowRecovery ? 'failed' : (options?.status ?? 'retired')
    const fallbackReason =
      options?.reason ??
      (allowRecovery ? 'The runtime disappeared from the compute fleet.' : 'The free app reached its runtime deadline.')
    const transitioned = await this.db.withTransaction(async tx => {
      const { rows: [binding] } = await tx.query<{ archived: boolean }>(`
        SELECT p.archived_at IS NOT NULL AS archived FROM hosted_services s JOIN projects p ON p.id=s.project_id
        WHERE s.id=$1 AND (s.mode='worker' OR s.sandbox_id=$2) AND s.deleted_at IS NULL FOR UPDATE OF s`, [probe.service_id, probe.sandbox_id])
      if (!binding) return [] as string[]
      const ids: string[] = []
      if (binding.archived) {
        await this.retire(tx, probe.service_id)
      } else {
        if (probe.archived) return [] as string[]
        const { rows: [seen] } = await tx.query<{ confirmed: boolean }>(`
          UPDATE hosted_releases SET missing_at=COALESCE(missing_at,now()) WHERE id=$1 AND status='active'
          RETURNING (missing_at < now()-interval '20 seconds' OR (expires_at IS NOT NULL AND expires_at<=now())) AS confirmed`, [probe.id])
        if (!seen?.confirmed) return [] as string[]
        const { rows: [lost] } = await tx.query<ReleaseRow & { may_recover: boolean }>(`
          UPDATE hosted_releases
          SET status=CASE WHEN expires_at IS NOT NULL AND expires_at<=now() THEN 'retired' ELSE $2::text END,
              failure=CASE WHEN expires_at IS NOT NULL AND expires_at<=now() THEN 'The free app reached its runtime deadline.' ELSE $3::text END,
              updated_at=now()
          WHERE id=$1 AND status='active' RETURNING *,
            ($4::boolean AND expires_at IS NULL AND (recovery_from IS NULL OR activated_at<now()-interval '10 minutes')) AS may_recover`,
        [probe.id, fallbackStatus, fallbackReason, allowRecovery])
        if (!lost) return [] as string[]
        ids.push(lost.id)
        if (lost.may_recover) {
          const { rows: [queued] } = await tx.query<{ id: string }>(`INSERT INTO hosted_releases
            (id,service_id,request_id,spec,recovery_from,actor_sub,organization_id,key_id,actor_role,environment_revision_id,built_image,build_phase,trigger_kind,commit_message,commit_author,pr_number,railpack_info)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $11::jsonb IS NOT NULL THEN 'complete' END,'recovery',$12,$13,$14,$15 WHERE NOT EXISTS (
              SELECT 1 FROM hosted_releases WHERE service_id=$2 AND status IN ('queued','deploying')
            ) AND NOT EXISTS (
              SELECT 1 FROM hosted_environment_revisions WHERE id=$10 AND revoked_at IS NOT NULL
            ) RETURNING id`, [randomUUID(), probe.service_id, randomUUID(), lost.spec, lost.id,
            lost.actor_sub, lost.organization_id, lost.key_id, lost.actor_role, lost.environment_revision_id, lost.built_image,
            lost.commit_message, lost.commit_author, lost.pr_number, lost.railpack_info])
          if (queued) ids.push(queued.id)
        }
      }
      await tx.query(`UPDATE hosted_services SET sandbox_id=NULL,publisher_hash=NULL,revision=revision+1,
        candidate_sandbox_id=CASE WHEN $2 THEN NULL ELSE candidate_sandbox_id END,
        candidate_hash=CASE WHEN $2 THEN NULL ELSE candidate_hash END WHERE id=$1`, [probe.service_id, binding.archived])
      return ids
    })
    for (const id of transitioned) this.onTransition?.(id)
  }
}

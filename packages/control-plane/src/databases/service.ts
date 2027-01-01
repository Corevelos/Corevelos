import { slugifyPreservingHyphens } from '../text-normalize.js'
/**
 * Core Managed PostgreSQL orchestration service (`ManagedDatabaseService`).
 *
 * Orchestrates PostgreSQL 17 MicroVMs on CubeSandbox with:
 *  - Local XFS block storage for ACID `PGDATA` speed & crash consistency
 *  - Continuous WAL archiving + physical incremental/full backups + PITR on S3/Cloudflare R2
 *  - Two-tier scale-to-zero: Warm Pause (CHECKPOINT + WAL flush -> Cube pause, ~300ms wake)
 *    and Cold Archive (verified R2/S3 backup -> kill VM to reclaim 100% NVMe)
 *  - Instant CoW branching (CubeCoW snapshot/fork + isolated stanza reinit) & PITR branching
 *  - Curated extensions management (pgvector, PostGIS, pg_cron, etc.)
 *  - Safe Database Studio SQL, table inspector, and parameterized row CRUD
 *  - Narrow policy hooks (`ResourcePolicyHooks`) so pricing tiers plug in cleanly
 */
import type { FastifyBaseLogger } from 'fastify'
import {
  CURATED_POSTGRES_EXTENSIONS,
  CURATED_POSTGRES_EXTENSION_NAMES,
  type BranchDatabaseBody,
  type CreateDatabaseBackupBody,
  type CreateDatabaseBody,
  type DatabaseBackup,
  type DatabaseConnectionInfo,
  type DatabaseExtension,
  type DatabaseLogsResponse,
  type DatabaseMetrics,
  type DatabasePolicySummary,
  type DatabaseQueryResult,
  type DatabaseTableDetail,
  type DatabaseTableMutationResponse,
  type DeleteDatabaseResponse,
  type EnableDatabaseExtensionBody,
  type InsertTableRowBody,
  type ListDatabaseBackupsResponse,
  type ListDatabaseExtensionsResponse,
  type ListDatabaseTableRowsQuery,
  type ListDatabaseTableRowsResponse,
  type ListDatabaseTablesResponse,
  type ListDatabasesResponse,
  type ManagedDatabaseDetail,
  type ManagedDatabaseState,
  type ManagedDatabaseSummary,
  type RestoreDatabaseBody,
  type RunDatabaseQueryBody,
  type UpdateDatabaseBody,
  type UpdateTableRowBody,
  type DeleteTableRowBody,
} from '@corevelos/contract'

import type { AuditService } from '../audit/service.js'
import { AppError, badRequest, conflict, forbidden, notFound, quotaExceeded } from '../errors.js'
import type { AuthActor } from '../ports/auth.js'
import {
  noopResourcePolicyHooks,
  type DatabasePolicy,
  type ResourcePolicyHooks,
} from '../ports/policy.js'
import type { ProjectService } from '../projects/service.js'
import type { CubeApiClient } from '../services/cubeApiClient.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { asManagedDatabaseActor, managedDatabaseActor } from '../services/internalActors.js'
import {
  noopLifecycleEvents,
  randomBase62,
  type LifecycleEventPublisher,
} from '../webhooks/events.js'
import type { ManagedDatabaseBackupS3Config, ManagedDatabaseConfig } from './config.js'
import {
  CubeGuestDatabaseExecutor,
  type DatabaseExecTarget,
  type DatabaseExecutor,
} from './executor.js'
import { isClientIpAllowed } from './ipAllowlist.js'
import { measureDatabaseBackupPrefixBytes, purgeDatabaseBackupPrefix } from './s3Cleanup.js'
import type { ManagedDatabaseRecord, PgManagedDatabaseStore } from './store.js'

export interface BackendTcpEndpoint {
  host: string
  port: number
  /** Direct in-node MicroVM IP (`sandboxIP`) for same-host edge proxies that bypass PREROUTING DNAT. */
  sandboxHost?: string
  /** Direct in-node MicroVM port (`5432` or `6432`) paired with `sandboxHost`. */
  sandboxPort?: number
}

export type ResolveBackendEndpoint = (
  record: ManagedDatabaseRecord,
  options: { pooled: boolean },
) => Promise<BackendTcpEndpoint>

export interface ManagedDatabaseServiceOptions {
  store: PgManagedDatabaseStore
  sandboxes: CubeSandboxService
  cubeApi?: CubeApiClient
  projects?: ProjectService
  policy?: ResourcePolicyHooks
  audit?: AuditService
  events?: LifecycleEventPublisher
  config: ManagedDatabaseConfig
  logger: FastifyBaseLogger
  executor?: DatabaseExecutor
  resolveBackendEndpoint?: ResolveBackendEndpoint
}

const CURATED_EXT_MAP = new Map(CURATED_POSTGRES_EXTENSIONS.map((e) => [e.name, e]))

function newDatabaseId(): string {
  return `db_${randomBase62(14).toLowerCase()}`
}

function newBackupId(): string {
  return `dbb_${randomBase62(14).toLowerCase()}`
}

function newPassword(): string {
  return randomBase62(28)
}

function slugFor(name: string, id: string): string {
  const suffix = id.slice(3, 9).toLowerCase()
  const base = slugifyPreservingHyphens(name, 38) || 'pg'
  return `${base}-${suffix}`
}

function toPolicySummary(policy: DatabasePolicy | null): DatabasePolicySummary | null {
  if (!policy) return null
  return {
    ...(policy.tierName ? { tierName: policy.tierName } : {}),
    maxDatabases: policy.maxDatabases,
    maxBranchesPerDatabase: policy.maxBranchesPerDatabase,
    maxCpuMilli: policy.maxCpuMilli,
    maxMemoryMib: policy.maxMemoryMib,
    maxStorageMib: policy.maxStorageMib,
    defaultIdlePauseSeconds: policy.defaultIdlePauseSeconds,
    maxIdlePauseSeconds: policy.maxIdlePauseSeconds,
    allowDisableAutoPause: policy.allowDisableAutoPause,
    defaultColdArchiveSeconds: policy.defaultColdArchiveSeconds,
    allowPublicEndpoint: policy.allowPublicEndpoint,
    allowPointInTimeRecovery: policy.allowPointInTimeRecovery,
    allowBranching: policy.allowBranching,
  }
}

export class ManagedDatabaseService {
  private readonly store: PgManagedDatabaseStore
  private readonly sandboxes: CubeSandboxService
  private readonly cubeApi?: CubeApiClient
  private readonly projects?: ProjectService
  private readonly policy: ResourcePolicyHooks
  private readonly audit?: AuditService
  private readonly events: LifecycleEventPublisher
  readonly config: ManagedDatabaseConfig
  private readonly log: FastifyBaseLogger
  private readonly executor: DatabaseExecutor
  private readonly customBackendResolver?: ResolveBackendEndpoint
  private readonly wakeInFlight = new Map<string, Promise<ManagedDatabaseRecord>>()

  constructor(options: ManagedDatabaseServiceOptions) {
    this.store = options.store
    this.sandboxes = options.sandboxes
    this.cubeApi = options.cubeApi
    this.projects = options.projects
    this.policy = options.policy ?? noopResourcePolicyHooks
    this.audit = options.audit
    this.events = options.events ?? noopLifecycleEvents
    this.config = options.config
    this.log = options.logger
    this.executor = options.executor ?? new CubeGuestDatabaseExecutor(options.sandboxes)
    this.customBackendResolver = options.resolveBackendEndpoint
  }

  private subjectOf(actor: AuthActor): string {
    return this.policy.subjectOf(actor)
  }

  private ownerActorFor(record: ManagedDatabaseRecord): AuthActor {
    return asManagedDatabaseActor({
      sub: record.ownerId,
      claims: { sub: record.ownerId },
      scopeId: record.subjectId,
      ...(record.subjectId !== record.ownerId ? { organizationId: record.subjectId } : {}),
    })
  }

  private backupConfigFor(record: Pick<ManagedDatabaseRecord, 'backupS3Prefix'>): ManagedDatabaseBackupS3Config | undefined {
    if (!this.config.backup) return undefined
    return {
      ...this.config.backup,
      prefix: record.backupS3Prefix,
    }
  }

  private buildConnectionInfo(record: ManagedDatabaseRecord, revealSecret = false): DatabaseConnectionInfo {
    const host = `${record.slug}.${this.config.domain}`
    const poolerHost = `${record.slug}-pooler.${this.config.domain}`
    const port = this.config.publicPort
    const sslMode: 'require' | 'prefer' = this.config.domain.endsWith('.localhost') || this.config.domain === 'localhost'
      ? 'prefer'
      : 'require'
    const encodedUser = encodeURIComponent(record.username)
    const encodedDb = encodeURIComponent(record.databaseName)
    const query = `sslmode=${sslMode}`
    const directUriMasked = `postgresql://${encodedUser}:********@${host}:${port}/${encodedDb}?${query}`
    const poolerUriMasked = `postgresql://${encodedUser}:********@${poolerHost}:${port}/${encodedDb}?${query}`

    if (!revealSecret) {
      return {
        host,
        poolerHost,
        port,
        database: record.databaseName,
        username: record.username,
        sslMode,
        directUriMasked,
        poolerUriMasked,
      }
    }

    const password = this.store.revealPassword(record)
    const encodedPw = encodeURIComponent(password)
    return {
      host,
      poolerHost,
      port,
      database: record.databaseName,
      username: record.username,
      sslMode,
      directUriMasked,
      poolerUriMasked,
      directUri: `postgresql://${encodedUser}:${encodedPw}@${host}:${port}/${encodedDb}?${query}`,
      poolerUri: `postgresql://${encodedUser}:${encodedPw}@${poolerHost}:${port}/${encodedDb}?${query}`,
      password,
    }
  }

  private toSummary(record: ManagedDatabaseRecord, revealSecret = false): ManagedDatabaseSummary {
    return {
      id: record.id,
      subjectId: record.subjectId,
      projectId: record.projectId,
      name: record.name,
      slug: record.slug,
      engine: record.engine,
      version: record.version,
      state: record.state,
      sandboxId: record.sandboxId,
      parentDatabaseId: record.parentDatabaseId,
      branchName: record.branchName,
      databaseName: record.databaseName,
      username: record.username,
      cpuMilli: record.cpuMilli,
      memoryMib: record.memoryMib,
      storageMib: record.storageMib,
      diskUsedMib: record.diskUsedMib,
      autoPause: record.autoPause,
      idleTimeoutSeconds: record.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: record.coldArchiveAfterPauseSeconds,
      publicAccess: record.publicAccess,
      poolingEnabled: record.poolingEnabled,
      ipAllowlist: record.ipAllowlist,
      activeConnections: record.activeConnections,
      lastActivityAt: record.lastActivityAt,
      lastWakeLatencyMs: record.lastWakeLatencyMs,
      pausedAt: record.pausedAt,
      archivedAt: record.archivedAt,
      lastBackupAt: record.lastBackupAt,
      pitrEnabled: record.pitrEnabled,
      pitrEarliestAt: record.pitrEarliestAt,
      pitrLatestAt: record.pitrLatestAt,
      connection: this.buildConnectionInfo(record, revealSecret),
      lastError: record.lastError,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  private async toDetail(record: ManagedDatabaseRecord, revealSecret = false): Promise<ManagedDatabaseDetail> {
    const branchCount = await this.store.countBranchesByParent(record.id)
    return {
      ...this.toSummary(record, revealSecret),
      branchCount,
      backupConfigured: Boolean(this.config.backup),
    }
  }

  private async assertOwned(actor: AuthActor, databaseId: string): Promise<ManagedDatabaseRecord> {
    const record = await this.store.getById(databaseId)
    if (!record || record.subjectId !== this.subjectOf(actor)) {
      throw notFound(`Managed database '${databaseId}' not found.`)
    }
    if (!(managedDatabaseActor in actor)) {
      if (actor.keyProjectId !== undefined && record.projectId !== actor.keyProjectId) {
        throw notFound(`Managed database '${databaseId}' not found.`)
      }
      if (this.projects) {
        const accessible = await this.projects.canAccessResource(actor, {
          ownerSub: record.ownerId,
          organizationId: record.subjectId !== record.ownerId ? record.subjectId : null,
          projectId: record.projectId,
        })
        if (!accessible) {
          throw notFound(`Managed database '${databaseId}' not found.`)
        }
      }
    }
    return record
  }

  private targetFor(actor: AuthActor, record: ManagedDatabaseRecord): DatabaseExecTarget {
    if (!record.sandboxId) {
      throw conflict(`Managed database '${record.name}' has no active compute VM (state=${record.state}).`)
    }
    return {
      databaseId: record.id,
      sandboxId: record.sandboxId,
      actor: asManagedDatabaseActor(actor),
      databaseName: record.databaseName,
      username: record.username,
      password: this.store.revealPassword(record),
    }
  }

  private async enforcePolicyForCreate(
    subjectId: string,
    opts: {
      isBranch: boolean
      parentDatabaseId?: string
      cpuMilli: number
      memoryMib: number
      storageMib: number
      autoPause: boolean
      idleTimeoutSeconds?: number
      coldArchiveAfterPauseSeconds?: number
      publicAccess: boolean
    },
  ): Promise<{
    autoPause: boolean
    idleTimeoutSeconds: number
    coldArchiveAfterPauseSeconds: number
    policy: DatabasePolicy | null
  }> {
    const currentCount = await this.store.countActiveBySubject(subjectId)
    const currentBranchCount = opts.parentDatabaseId
      ? await this.store.countBranchesByParent(opts.parentDatabaseId)
      : 0
    const policy = (await this.policy.getDatabasePolicy?.(subjectId)) ?? null

    let effectiveAutoPause = opts.autoPause
    let effectiveIdle =
      opts.idleTimeoutSeconds ?? policy?.defaultIdlePauseSeconds ?? this.config.defaultIdlePauseSeconds
    let effectiveColdArchive =
      opts.coldArchiveAfterPauseSeconds ?? policy?.defaultColdArchiveSeconds ?? this.config.defaultColdArchiveSeconds

    if (policy) {
      if (currentCount >= policy.maxDatabases) {
        throw quotaExceeded(
          `Your ${policy.tierName ?? 'workspace'} tier allows up to ${policy.maxDatabases} managed database(s).`,
          { limit: policy.maxDatabases, current: currentCount },
        )
      }
      if (opts.isBranch) {
        if (!policy.allowBranching) {
          throw forbidden('Database branching is not enabled on this tier.')
        }
        if (currentBranchCount >= policy.maxBranchesPerDatabase) {
          throw quotaExceeded(
            `Up to ${policy.maxBranchesPerDatabase} branch(es) per database are allowed on this tier.`,
            { limit: policy.maxBranchesPerDatabase, current: currentBranchCount },
          )
        }
      }
      if (opts.cpuMilli > policy.maxCpuMilli) {
        throw quotaExceeded(`Requested CPU (${opts.cpuMilli}m) exceeds your tier maximum (${policy.maxCpuMilli}m).`)
      }
      if (opts.memoryMib > policy.maxMemoryMib) {
        throw quotaExceeded(`Requested memory (${opts.memoryMib} MiB) exceeds your tier maximum (${policy.maxMemoryMib} MiB).`)
      }
      if (opts.storageMib > policy.maxStorageMib) {
        throw quotaExceeded(`Requested storage (${opts.storageMib} MiB) exceeds your tier maximum (${policy.maxStorageMib} MiB).`)
      }
      if (!policy.allowDisableAutoPause && !effectiveAutoPause) {
        throw forbidden('Disabling auto-pause is not available on this tier.')
      }
      if (policy.maxIdlePauseSeconds !== null && effectiveIdle > policy.maxIdlePauseSeconds) {
        effectiveIdle = policy.maxIdlePauseSeconds
      }
      if (!policy.allowPublicEndpoint && opts.publicAccess) {
        throw forbidden('Public database endpoints are not enabled on this tier.')
      }
      if (policy.defaultColdArchiveSeconds !== null && effectiveColdArchive === 0) {
        effectiveColdArchive = policy.defaultColdArchiveSeconds
      }
    }

    await this.policy.assertCanCreateDatabase?.(subjectId, {
      currentCount,
      currentBranchCount,
      isBranch: opts.isBranch,
      cpuMilli: opts.cpuMilli,
      memoryMib: opts.memoryMib,
      storageMib: opts.storageMib,
      autoPause: effectiveAutoPause,
      idleTimeoutSeconds: effectiveIdle,
      publicAccess: opts.publicAccess,
    })

    return {
      autoPause: effectiveAutoPause,
      idleTimeoutSeconds: effectiveIdle,
      coldArchiveAfterPauseSeconds: effectiveColdArchive,
      policy,
    }
  }

  private async bootDatabaseVm(
    actor: AuthActor,
    options: {
      templateId: string
      databaseId: string
      projectId: string | null
      cpuMilli: number
      memoryMib: number
      storageMib: number
    },
  ): Promise<string> {
    const startClass = (await this.policy.startClassFor?.(this.subjectOf(actor))) ?? 'paid'
    const cpu = Math.max(1000, Math.ceil(options.cpuMilli / 1000) * 1000)
    const memory = Math.max(2048, Math.ceil(options.memoryMib / 128) * 128)
    // The official `corevelos-postgres-17` template uses a 20 GiB sparse ext4
    // writable layer. Only forward `rootfsSize` when scaling above 20 GiB so
    // smaller logical storage quotas never trigger Cube's scale-up-only disk guard.
    const rootfsSize =
      options.storageMib > 20_480
        ? `${Math.ceil((options.storageMib + 1024) / 512) * 512}Mi`
        : undefined
    const created = await this.sandboxes.createSandbox(
      asManagedDatabaseActor(actor),
      {
        template: options.templateId,
        timeoutSeconds: 86_400,
        autoPause: false,
        autoResume: false,
        exposure: 'restricted',
        cpu,
        memory,
        ...(rootfsSize ? { rootfsSize } : {}),
        restartPolicy: 'OnFailure',
        livenessProbe: {
          httpGet: { port: 49983, path: '/health' },
          initialDelaySecond: 15,
          periodSecond: 15,
          probeTimeoutSecond: 3,
          failureThreshold: 3,
        },
        ...(options.projectId ? { projectId: options.projectId } : {}),
        metadata: {
          corevelos_managed_database_id: options.databaseId,
          corevelos_managed_service: 'postgres',
        },
      },
      true,
      startClass,
    )
    return created.sandboxId
  }

  // ── CRUD & Provisioning ───────────────────────────────────────────────────

  async list(
    actor: AuthActor,
    filter: { projectId?: string; parentDatabaseId?: string; state?: ManagedDatabaseState } = {},
  ): Promise<ListDatabasesResponse> {
    const subjectId = this.subjectOf(actor)
    const effectiveFilter = { ...filter }
    if (actor.keyProjectId !== undefined) {
      if (effectiveFilter.projectId !== undefined && effectiveFilter.projectId !== actor.keyProjectId) {
        const policy = (await this.policy.getDatabasePolicy?.(subjectId)) ?? null
        return {
          databases: [],
          policy: toPolicySummary(policy),
          backupConfigured: Boolean(this.config.backup),
          proxyConfigured: this.config.proxyPort > 0 || Boolean(this.config.domain),
        }
      }
      effectiveFilter.projectId = actor.keyProjectId
    }
    const [rawRecords, policy] = await Promise.all([
      this.store.list({ subjectId, ...effectiveFilter }),
      this.policy.getDatabasePolicy?.(subjectId) ?? Promise.resolve(null),
    ])
    const records =
      this.projects && !(managedDatabaseActor in actor)
        ? (
            await this.projects.filterAccessible(
              actor,
              rawRecords.map((r) => ({
                ownerSub: r.ownerId,
                organizationId: r.subjectId !== r.ownerId ? r.subjectId : null,
                projectId: r.projectId,
                record: r,
              })),
            )
          ).map((entry) => entry.record)
        : rawRecords
    return {
      databases: records.map((r) => this.toSummary(r, false)),
      policy: toPolicySummary(policy),
      backupConfigured: Boolean(this.config.backup),
      proxyConfigured: this.config.proxyPort > 0 || Boolean(this.config.domain),
    }
  }

  async get(actor: AuthActor, databaseId: string): Promise<ManagedDatabaseDetail> {
    const record = await this.assertOwned(actor, databaseId)
    return this.toDetail(record, false)
  }

  async revealConnection(actor: AuthActor, databaseId: string): Promise<DatabaseConnectionInfo> {
    const record = await this.assertOwned(actor, databaseId)
    this.audit?.record(actor, {
      action: 'database.connection.reveal',
      resourceType: 'database',
      resourceId: record.id,
    })
    return this.buildConnectionInfo(record, true)
  }

  async create(actor: AuthActor, body: CreateDatabaseBody): Promise<ManagedDatabaseDetail> {
    const subjectId = this.subjectOf(actor)
    const existing = await this.store.getBySubjectAndName(subjectId, body.name)
    if (existing) {
      throw conflict(`A managed database named '${body.name}' already exists in this workspace.`)
    }

    for (const ext of body.extensions) {
      if (!CURATED_POSTGRES_EXTENSION_NAMES.has(ext)) {
        throw badRequest(`Extension '${ext}' is not in the curated managed PostgreSQL allowlist.`)
      }
    }

    const projectId = this.projects
      ? await this.projects.resolveForCreate(actor, body.projectId)
      : (body.projectId ?? null)
    const policyCheck = await this.enforcePolicyForCreate(subjectId, {
      isBranch: false,
      cpuMilli: body.cpuMilli,
      memoryMib: body.memoryMib,
      storageMib: body.storageMib,
      autoPause: body.autoPause,
      idleTimeoutSeconds: body.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: body.coldArchiveAfterPauseSeconds,
      publicAccess: body.publicAccess,
    })

    const id = newDatabaseId()
    const slug = slugFor(body.name, id)
    const password = newPassword()
    const prefix = `${this.config.backup?.prefix ?? 'managed-pg'}/${id}`

    let record = await this.store.create({
      id,
      subjectId,
      ownerId: actor.sub,
      projectId,
      name: body.name,
      slug,
      version: body.version,
      state: 'provisioning',
      databaseName: body.databaseName,
      username: body.username,
      passwordPlaintext: password,
      cpuMilli: body.cpuMilli,
      memoryMib: body.memoryMib,
      storageMib: body.storageMib,
      autoPause: policyCheck.autoPause,
      idleTimeoutSeconds: policyCheck.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: policyCheck.coldArchiveAfterPauseSeconds,
      publicAccess: body.publicAccess,
      poolingEnabled: body.poolingEnabled,
      ipAllowlist: body.ipAllowlist,
      backupStanza: id,
      backupS3Prefix: prefix,
      pitrEnabled: Boolean(this.config.backup),
    })

    let sandboxId: string | null = null
    try {
      sandboxId = await this.bootDatabaseVm(actor, {
        templateId: this.config.templateId,
        databaseId: id,
        projectId,
        cpuMilli: body.cpuMilli,
        memoryMib: body.memoryMib,
        storageMib: body.storageMib,
      })
      const attached = await this.store.update(id, { sandboxId })
      if (!attached) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
        sandboxId = null
        throw notFound(`Managed database '${id}' was deleted while provisioning.`)
      }
      record = attached

      const initResult = await this.executor.init(this.targetFor(actor, record), {
        databaseName: record.databaseName,
        username: record.username,
        password,
        stanza: record.backupStanza,
        cpuMilli: record.cpuMilli,
        memoryMib: record.memoryMib,
        extensions: body.extensions,
        backup: this.backupConfigFor(record),
      })

      const nowIso = new Date().toISOString()
      let initialRepoBytes = 0
      if (initResult.initialBackup) {
        initialRepoBytes = await this.resolveAuthoritativeBackupBytes(record, {
          repoSizeBytes: initResult.initialBackup.repoSizeBytes,
          sizeBytes: initResult.initialBackup.sizeBytes,
          diskUsedMib: initResult.diskUsedMib,
        })
        await this.store.createBackup({
          id: newBackupId(),
          databaseId: id,
          subjectId,
          type: 'full',
          status: 'completed',
          label: 'initial',
          stanzaLabel: initResult.initialBackup.stanzaLabel ?? null,
          lsnStart: initResult.initialBackup.lsnStart ?? null,
          lsnStop: initResult.initialBackup.lsnStop ?? null,
          sizeBytes: initResult.initialBackup.sizeBytes,
          repoSizeBytes: initialRepoBytes,
          completedAt: nowIso,
        })
      }

      const liveRecord = await this.store.update(id, {
        state: 'running',
        diskUsedMib: initResult.diskUsedMib,
        scramVerifier: initResult.scramVerifier ?? null,
        pitrEnabled: initResult.pitrEnabled,
        lastBackupAt: initResult.initialBackup ? nowIso : null,
        lastBackupLsn: initResult.initialBackup?.lsnStop ?? initResult.lsn ?? null,
        pitrEarliestAt: initResult.initialBackup?.pitrEarliestAt ?? null,
        pitrLatestAt: initResult.initialBackup?.pitrLatestAt ?? null,
        lastActivityAt: nowIso,
        lastError: null,
      })
      if (!liveRecord) {
        // Row was deleted concurrently while provisioning — kill the VM so it never leaks.
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
        throw notFound(`Managed database '${id}' was deleted while provisioning.`)
      }
      record = liveRecord

      await this.policy.recorder.databaseCreated?.({
        subjectId,
        resourceId: id,
        projectId: projectId ?? undefined,
        allocation: { cpuMilli: record.cpuMilli, memoryMib: record.memoryMib, diskMib: record.storageMib },
        ...(initialRepoBytes > 0 ? { backupSizeBytes: initialRepoBytes } : {}),
        at: nowIso,
      })
      if (initialRepoBytes > 0) {
        await this.reportBackupStorage(record, initialRepoBytes, nowIso)
      }
      await this.events.publish({
        type: 'database.created',
        subjectId,
        projectId,
        databaseId: id,
        sandboxId,
      })
      this.audit?.record(actor, {
        action: 'database.create',
        resourceType: 'database',
        resourceId: id,
        details: { name: record.name, version: record.version, pitrEnabled: record.pitrEnabled },
      })

      return this.toDetail(record, true)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Database provisioning failed'
      if (sandboxId) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
      }
      await this.store
        .update(id, { state: 'error', sandboxId: null, lastError: message.slice(0, 1000) })
        .catch(() => {})
      throw error
    }
  }

  async update(actor: AuthActor, databaseId: string, body: UpdateDatabaseBody): Promise<ManagedDatabaseDetail> {
    const record = await this.assertOwned(actor, databaseId)
    if (record.state !== 'running' && record.state !== 'paused' && record.state !== 'archived') {
      throw conflict(`Cannot update database while in state '${record.state}'.`)
    }
    const policy = (await this.policy.getDatabasePolicy?.(record.subjectId)) ?? null

    if (policy) {
      if (body.autoPause === false && !policy.allowDisableAutoPause) {
        throw forbidden('Disabling auto-pause is not enabled on this tier.')
      }
      if (body.idleTimeoutSeconds !== undefined && policy.maxIdlePauseSeconds !== null && body.idleTimeoutSeconds > policy.maxIdlePauseSeconds) {
        throw quotaExceeded(`Idle auto-pause cannot exceed ${policy.maxIdlePauseSeconds}s on this tier.`)
      }
      if (
        body.coldArchiveAfterPauseSeconds === 0 &&
        !policy.allowDisableAutoPause &&
        policy.defaultColdArchiveSeconds !== null &&
        policy.defaultColdArchiveSeconds > 0
      ) {
        throw forbidden('Disabling cold archive is not enabled on this tier.')
      }
      if (body.publicAccess === true && !policy.allowPublicEndpoint) {
        throw forbidden('Public database endpoints are not enabled on this tier.')
      }
      if (body.cpuMilli !== undefined && body.cpuMilli > policy.maxCpuMilli) {
        throw quotaExceeded(`CPU (${body.cpuMilli}m) exceeds tier maximum (${policy.maxCpuMilli}m).`)
      }
      if (body.memoryMib !== undefined && body.memoryMib > policy.maxMemoryMib) {
        throw quotaExceeded(`Memory (${body.memoryMib} MiB) exceeds tier maximum (${policy.maxMemoryMib} MiB).`)
      }
      if (body.storageMib !== undefined && body.storageMib > policy.maxStorageMib) {
        throw quotaExceeded(`Storage (${body.storageMib} MiB) exceeds tier maximum (${policy.maxStorageMib} MiB).`)
      }
    }

    if (body.storageMib !== undefined && body.storageMib < record.storageMib) {
      throw badRequest('Shrinking database storage in place is not supported. Create a new database or branch.')
    }

    const nextCpuMilli = body.cpuMilli ?? record.cpuMilli
    const nextMemoryMib = body.memoryMib ?? record.memoryMib
    const computeChanged = nextCpuMilli !== record.cpuMilli || nextMemoryMib !== record.memoryMib
    // Apply guest compute re-tuning BEFORE persisting to the control-plane store so
    // a failed guest resize never leaves metadata diverged from the live MicroVM.
    if (computeChanged && record.state === 'running' && record.sandboxId) {
      await this.executor.resize(this.targetFor(actor, record), {
        stanza: record.backupStanza,
        cpuMilli: nextCpuMilli,
        memoryMib: nextMemoryMib,
      })
    }

    const updated = await this.store.update(databaseId, {
      ...(body.autoPause !== undefined ? { autoPause: body.autoPause } : {}),
      ...(body.idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: body.idleTimeoutSeconds } : {}),
      ...(body.coldArchiveAfterPauseSeconds !== undefined
        ? { coldArchiveAfterPauseSeconds: body.coldArchiveAfterPauseSeconds }
        : {}),
      ...(body.publicAccess !== undefined ? { publicAccess: body.publicAccess } : {}),
      ...(body.poolingEnabled !== undefined ? { poolingEnabled: body.poolingEnabled } : {}),
      ...(body.ipAllowlist !== undefined ? { ipAllowlist: body.ipAllowlist } : {}),
      ...(body.cpuMilli !== undefined ? { cpuMilli: body.cpuMilli } : {}),
      ...(body.memoryMib !== undefined ? { memoryMib: body.memoryMib } : {}),
      ...(body.storageMib !== undefined ? { storageMib: body.storageMib } : {}),
    })
    if (!updated) throw notFound(`Managed database '${databaseId}' not found.`)

    return this.toDetail(updated, false)
  }

  async rotatePassword(actor: AuthActor, databaseId: string): Promise<DatabaseConnectionInfo> {
    const record = await this.ensureRunning(actor, databaseId)
    const nextPassword = newPassword()
    const res = await this.executor.rotatePassword(this.targetFor(actor, record), {
      newPassword: nextPassword,
      memoryMib: record.memoryMib,
    })
    const updated = await this.store.update(databaseId, {
      passwordPlaintext: nextPassword,
      scramVerifier: res.scramVerifier ?? null,
    })
    if (!updated) throw notFound(`Managed database '${databaseId}' not found.`)
    this.audit?.record(actor, {
      action: 'database.password.rotate',
      resourceType: 'database',
      resourceId: databaseId,
    })
    return this.buildConnectionInfo(updated, true)
  }

  // ── Pause / Cold Archive / Single-Flight Wake ─────────────────────────────

  async pause(
    actor: AuthActor,
    databaseId: string,
    options: { reason?: 'manual' | 'idle' } = {},
  ): Promise<ManagedDatabaseDetail> {
    const record = await this.assertOwned(actor, databaseId)
    if (record.state === 'paused' || record.state === 'archived') {
      return this.toDetail(record, false)
    }
    if (record.state !== 'running' || !record.sandboxId) {
      throw conflict(`Cannot pause database in state '${record.state}'.`)
    }

    const claimed = await this.store.transitionState(databaseId, ['running'], 'pausing')
    if (!claimed) {
      const current = await this.assertOwned(actor, databaseId)
      return this.toDetail(current, false)
    }

    try {
      const wantPrePauseBackup = Boolean(this.config.backup && claimed.pitrEnabled)
      const quiesce = await this.executor.quiesce(this.targetFor(actor, claimed), {
        stanza: claimed.backupStanza,
        takeBackup: wantPrePauseBackup,
      })

      const nowIso = new Date().toISOString()
      let pauseRepoBytes = 0
      if (quiesce.backup) {
        pauseRepoBytes = await this.resolveAuthoritativeBackupBytes(claimed, {
          repoSizeBytes: quiesce.backup.repoSizeBytes,
          sizeBytes: quiesce.backup.sizeBytes,
          diskUsedMib: quiesce.diskUsedMib,
        })
        await this.store.createBackup({
          id: newBackupId(),
          databaseId,
          subjectId: claimed.subjectId,
          type: 'incr',
          status: 'completed',
          label: options.reason === 'idle' ? 'pre-idle-pause' : 'pre-pause',
          stanzaLabel: quiesce.backup.stanzaLabel ?? null,
          lsnStart: quiesce.backup.lsnStart ?? null,
          lsnStop: quiesce.backup.lsnStop ?? null,
          sizeBytes: quiesce.backup.sizeBytes,
          repoSizeBytes: pauseRepoBytes,
          completedAt: nowIso,
        })
      }

      await this.sandboxes.pause(asManagedDatabaseActor(actor), claimed.sandboxId!)
      const paused = await this.store.update(databaseId, {
        state: 'paused',
        diskUsedMib: quiesce.diskUsedMib,
        activeConnections: 0,
        pausedAt: nowIso,
        lastBackupLsn: quiesce.lsn ?? claimed.lastBackupLsn,
        ...(quiesce.backup
          ? {
              lastBackupAt: nowIso,
              pitrLatestAt: quiesce.backup.pitrLatestAt ?? nowIso,
            }
          : {}),
        lastError: null,
      })

      await this.policy.recorder.databasePaused?.({ resourceId: databaseId, at: nowIso })
      if (pauseRepoBytes > 0) {
        await this.reportBackupStorage(claimed, pauseRepoBytes, nowIso)
      }
      await this.events.publish({
        type: 'database.paused',
        subjectId: claimed.subjectId,
        projectId: claimed.projectId,
        databaseId,
        sandboxId: claimed.sandboxId!,
      })
      return this.toDetail(paused ?? claimed, false)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Pause failed'
      // Only revert via CAS so a concurrent delete() is never clobbered.
      await this.store
        .transitionState(databaseId, ['pausing'], 'running', { lastError: message.slice(0, 1000) })
        .catch(() => {})
      throw error
    }
  }

  /**
   * Tier-2 Cold Hibernation: verifies a durable backup exists in R2/S3, then
   * terminates the paused MicroVM to reclaim 100% of host NVMe storage.
   */
  async archive(actor: AuthActor, databaseId: string): Promise<ManagedDatabaseDetail> {
    const record = await this.assertOwned(actor, databaseId)
    if (record.state === 'archived') return this.toDetail(record, false)
    if (!this.config.backup || !record.pitrEnabled) {
      throw badRequest(
        'Cold archive requires S3/Cloudflare R2 backup storage (MANAGED_PG_BACKUP_S3_*) to be configured.',
      )
    }
    if (record.state !== 'running' && record.state !== 'paused') {
      throw conflict(`Cannot archive database in state '${record.state}'.`)
    }
    if (
      record.state === 'paused' &&
      (!record.lastBackupAt ||
        (record.pausedAt && Date.parse(record.lastBackupAt) < Date.parse(record.pausedAt)))
    ) {
      throw conflict('Database must have a verified S3/R2 backup taken at or after pause before cold archiving.')
    }

    const priorState: 'running' | 'paused' = record.state
    const claimed = await this.store.transitionState(databaseId, [priorState], 'archiving')
    if (!claimed) {
      const current = await this.assertOwned(actor, databaseId)
      if (current.state === 'archived') return this.toDetail(current, false)
      throw conflict(`Cannot archive database concurrently transitioning (state='${current.state}').`)
    }

    try {
      const nowIso = new Date().toISOString()
      let backupSizeBytes: number | undefined
      if (priorState === 'running' && claimed.sandboxId) {
        const quiesce = await this.executor.quiesce(this.targetFor(actor, claimed), {
          stanza: claimed.backupStanza,
          takeBackup: true,
        })
        if (!quiesce.backup) {
          throw new AppError(502, 'upstream_error', 'Final backup did not complete before cold archive.')
        }
        backupSizeBytes = await this.resolveAuthoritativeBackupBytes(claimed, {
          repoSizeBytes: quiesce.backup.repoSizeBytes,
          sizeBytes: quiesce.backup.sizeBytes,
          diskUsedMib: quiesce.diskUsedMib,
        })
        await this.store.createBackup({
          id: newBackupId(),
          databaseId,
          subjectId: claimed.subjectId,
          type: 'incr',
          status: 'completed',
          label: 'pre-archive',
          stanzaLabel: quiesce.backup.stanzaLabel ?? null,
          lsnStart: quiesce.backup.lsnStart ?? null,
          lsnStop: quiesce.backup.lsnStop ?? null,
          sizeBytes: quiesce.backup.sizeBytes,
          repoSizeBytes: backupSizeBytes,
          completedAt: nowIso,
        })
        await this.store.update(databaseId, {
          diskUsedMib: quiesce.diskUsedMib,
          lastBackupAt: nowIso,
          lastBackupLsn: quiesce.lsn ?? claimed.lastBackupLsn,
          pitrLatestAt: quiesce.backup.pitrLatestAt ?? nowIso,
        })
      }

      if (claimed.sandboxId) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), claimed.sandboxId)
      }

      const archived = await this.store.update(databaseId, {
        state: 'archived',
        sandboxId: null,
        activeConnections: 0,
        archivedAt: nowIso,
        lastError: null,
      })

      if (!backupSizeBytes) {
        const recent = await this.store.listBackups(databaseId, 5)
        const latestCompleted = recent.find((b) => b.status === 'completed' && b.repoSizeBytes > 0)
        if (latestCompleted) backupSizeBytes = latestCompleted.repoSizeBytes
      }

      await this.policy.recorder.databaseArchived?.({
        subjectId: claimed.subjectId,
        projectId: claimed.projectId ?? undefined,
        resourceId: databaseId,
        backupSizeBytes,
        at: nowIso,
      })
      if (backupSizeBytes && backupSizeBytes > 0) {
        await this.reportBackupStorage(claimed, backupSizeBytes, nowIso)
      }
      await this.events.publish({
        type: 'database.archived',
        subjectId: claimed.subjectId,
        projectId: claimed.projectId,
        databaseId,
      })
      return this.toDetail(archived ?? claimed, false)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Cold archive failed'
      await this.store
        .transitionState(databaseId, ['archiving'], priorState, { lastError: message.slice(0, 1000) })
        .catch(() => {})
      throw error
    }
  }

  async resume(actor: AuthActor, databaseId: string): Promise<ManagedDatabaseDetail> {
    const running = await this.ensureRunning(actor, databaseId)
    return this.toDetail(running, false)
  }

  /**
   * Single-flight wake for both `paused` (warm Cube resume ~300ms) and `archived`
   * (fresh MicroVM + pgBackRest R2/S3 rehydration). Always enforces tenant
   * ownership BEFORE joining any in-flight wake, and policy BEFORE waking.
   */
  async ensureRunning(actor: AuthActor, databaseId: string): Promise<ManagedDatabaseRecord> {
    // SECURITY: Always verify tenant ownership BEFORE joining `wakeInFlight` so an
    // unauthorized caller can never attach to another tenant's waking database.
    const record = await this.assertOwned(actor, databaseId)

    const existing = this.wakeInFlight.get(databaseId)
    if (existing) return existing

    if (record.state === 'running' && record.sandboxId) {
      await this.store.touchActivity(databaseId)
      return record
    }

    // Multi-replica wake coordination: if another replica already claimed
    // `resuming` or `restoring`, wait for it to reach `running` instead of failing 409.
    if (record.state === 'resuming' || record.state === 'restoring') {
      const deadline = Date.now() + this.config.wakeTimeoutMs
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250))
        const current = await this.store.getById(databaseId)
        if (!current) throw notFound(`Managed database '${databaseId}' not found.`)
        if (current.state === 'running' && current.sandboxId) {
          await this.store.touchActivity(databaseId)
          return current
        }
        if (current.state !== 'resuming' && current.state !== 'restoring') {
          break
        }
      }
      const afterWait = await this.assertOwned(actor, databaseId)
      if (afterWait.state === 'running' && afterWait.sandboxId) {
        await this.store.touchActivity(databaseId)
        return afterWait
      }
      if (afterWait.state === 'resuming' || afterWait.state === 'restoring') {
        throw conflict(`Database '${afterWait.name}' is still waking on another node; retry shortly.`)
      }
    }

    const promise = this.wakeInternal(actor, record).finally(() => {
      if (this.wakeInFlight.get(databaseId) === promise) {
        this.wakeInFlight.delete(databaseId)
      }
    })
    this.wakeInFlight.set(databaseId, promise)
    return promise
  }

  private async wakeInternal(actor: AuthActor, record: ManagedDatabaseRecord): Promise<ManagedDatabaseRecord> {
    await this.policy.assertCanResumeDatabase?.(record.subjectId, record.id)
    const t0 = performance.now()

    if (record.state === 'paused' && record.sandboxId) {
      const claimed = await this.store.transitionState(record.id, ['paused'], 'resuming')
      if (!claimed) {
        const current = await this.store.getById(record.id)
        if (current && current.state === 'running' && current.sandboxId) return current
        throw conflict(`Database '${record.name}' cannot be resumed from state '${current?.state ?? 'deleted'}'.`)
      }
      try {
        const startClass = (await this.policy.startClassFor?.(record.subjectId)) ?? 'paid'
        await this.sandboxes.resume(asManagedDatabaseActor(actor), record.sandboxId, { timeoutSeconds: 86_400 }, startClass)
        const wakeMs = Math.max(1, Math.round(performance.now() - t0))
        const nowIso = new Date().toISOString()
        const resumed = await this.store.update(record.id, {
          state: 'running',
          pausedAt: null,
          lastWakeLatencyMs: wakeMs,
          lastActivityAt: nowIso,
          lastError: null,
        })
        if (!resumed) {
          await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), record.sandboxId).catch(() => {})
          throw notFound(`Managed database '${record.id}' was deleted while resuming.`)
        }

        await this.policy.recorder.databaseResumed?.({
          subjectId: record.subjectId,
          resourceId: record.id,
          projectId: record.projectId ?? undefined,
          allocation: { cpuMilli: record.cpuMilli, memoryMib: record.memoryMib, diskMib: record.storageMib },
          at: nowIso,
        })
        await this.events.publish({
          type: 'database.resumed',
          subjectId: record.subjectId,
          projectId: record.projectId,
          databaseId: record.id,
          sandboxId: record.sandboxId,
        })
        return resumed
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Resume failed'
        await this.store
          .transitionState(record.id, ['resuming'], 'paused', { lastError: message.slice(0, 1000) })
          .catch(() => {})
        throw error
      }
    }

    if (record.state === 'archived') {
      const backupCfg = this.backupConfigFor(record)
      if (!backupCfg) {
        throw badRequest('Cannot rehydrate archived database without S3/R2 backup storage configured.')
      }
      const claimed = await this.store.transitionState(record.id, ['archived'], 'restoring')
      if (!claimed) {
        const current = await this.store.getById(record.id)
        if (current && current.state === 'running' && current.sandboxId) return current
        throw conflict(`Database '${record.name}' cannot be rehydrated from state '${current?.state ?? 'deleted'}'.`)
      }
      let sandboxId: string | null = null
      try {
        sandboxId = await this.bootDatabaseVm(actor, {
          templateId: this.config.templateId,
          databaseId: record.id,
          projectId: record.projectId,
          cpuMilli: record.cpuMilli,
          memoryMib: record.memoryMib,
          storageMib: record.storageMib,
        })
        const attached = await this.store.update(record.id, { sandboxId })
        if (!attached) {
          await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
          sandboxId = null
          throw notFound(`Managed database '${record.id}' was deleted while rehydrating.`)
        }
        const updatedWithVm = attached
        const restored = await this.executor.restore(this.targetFor(actor, updatedWithVm), {
          sourceStanza: record.backupStanza,
          targetStanza: record.backupStanza,
          sourceBackup: backupCfg,
          targetBackup: backupCfg,
          cpuMilli: record.cpuMilli,
          memoryMib: record.memoryMib,
        })
        const wakeMs = Math.max(1, Math.round(performance.now() - t0))
        const nowIso = new Date().toISOString()
        const live = await this.store.update(record.id, {
          state: 'running',
          sandboxId,
          archivedAt: null,
          pausedAt: null,
          diskUsedMib: restored.diskUsedMib,
          lastWakeLatencyMs: wakeMs,
          lastActivityAt: nowIso,
          lastError: null,
        })
        if (!live) {
          // Database was deleted concurrently during archive rehydration — reap the fresh VM immediately.
          await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
          sandboxId = null
          throw notFound(`Managed database '${record.id}' was deleted while rehydrating.`)
        }

        await this.policy.recorder.databaseResumed?.({
          subjectId: record.subjectId,
          resourceId: record.id,
          projectId: record.projectId ?? undefined,
          allocation: { cpuMilli: record.cpuMilli, memoryMib: record.memoryMib, diskMib: record.storageMib },
          at: nowIso,
        })
        await this.events.publish({
          type: 'database.resumed',
          subjectId: record.subjectId,
          projectId: record.projectId,
          databaseId: record.id,
          sandboxId,
        })
        return live
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Rehydration from backup failed'
        if (sandboxId) await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
        await this.store
          .transitionState(record.id, ['restoring'], 'archived', {
            sandboxId: null,
            lastError: message.slice(0, 1000),
          })
          .catch(() => {})
        throw error
      }
    }

    throw conflict(`Database '${record.name}' is not wakeable from state '${record.state}'.`)
  }

  /** Background reaper entrypoints (use recorded owner actor). */
  async pauseIdleById(databaseId: string): Promise<boolean> {
    const record = await this.store.getById(databaseId)
    if (!record || record.state !== 'running' || !record.autoPause || record.activeConnections > 0) return false
    await this.pause(this.ownerActorFor(record), databaseId, { reason: 'idle' })
    return true
  }

  async archivePausedById(databaseId: string): Promise<boolean> {
    const record = await this.store.getById(databaseId)
    if (!record || record.state !== 'paused' || !record.pitrEnabled || !record.lastBackupAt) return false
    await this.archive(this.ownerActorFor(record), databaseId)
    return true
  }

  // ── Instant CoW & PITR Branching ──────────────────────────────────────────

  async branch(actor: AuthActor, parentId: string, body: BranchDatabaseBody): Promise<ManagedDatabaseDetail> {
    const parent = await this.assertOwned(actor, parentId)
    const existing = await this.store.getBySubjectAndName(parent.subjectId, body.name)
    if (existing) {
      throw conflict(`A managed database named '${body.name}' already exists in this workspace.`)
    }

    const policyCheck = await this.enforcePolicyForCreate(parent.subjectId, {
      isBranch: true,
      parentDatabaseId: parent.id,
      cpuMilli: parent.cpuMilli,
      memoryMib: parent.memoryMib,
      storageMib: parent.storageMib,
      autoPause: body.autoPause ?? parent.autoPause,
      idleTimeoutSeconds: body.idleTimeoutSeconds ?? parent.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: body.coldArchiveAfterPauseSeconds ?? parent.coldArchiveAfterPauseSeconds,
      publicAccess: parent.publicAccess,
    })

    const usePitr = Boolean(body.pointInTime) || parent.state === 'archived'
    if (usePitr) {
      if (!this.config.backup || !parent.pitrEnabled) {
        throw badRequest('Point-in-time branching requires S3/Cloudflare R2 backup storage to be enabled on the parent database.')
      }
      return this.restoreToNewDatabase(actor, parent, {
        targetName: body.name,
        branchName: body.branchName ?? body.name,
        parentDatabaseId: parent.id,
        pointInTime: body.pointInTime,
        autoPause: policyCheck.autoPause,
        idleTimeoutSeconds: policyCheck.idleTimeoutSeconds,
        coldArchiveAfterPauseSeconds: policyCheck.coldArchiveAfterPauseSeconds,
      })
    }

    if (!parent.sandboxId) {
      throw conflict(`Parent database '${parent.name}' has no active or paused VM to branch from.`)
    }

    const id = newDatabaseId()
    const slug = slugFor(body.name, id)
    const password = newPassword()
    const prefix = `${this.config.backup?.prefix ?? 'managed-pg'}/${id}`

    let child = await this.store.create({
      id,
      subjectId: parent.subjectId,
      ownerId: actor.sub,
      projectId: parent.projectId,
      name: body.name,
      slug,
      version: parent.version,
      state: 'provisioning',
      parentDatabaseId: parent.id,
      branchName: body.branchName ?? body.name,
      databaseName: parent.databaseName,
      username: parent.username,
      passwordPlaintext: password,
      cpuMilli: parent.cpuMilli,
      memoryMib: parent.memoryMib,
      storageMib: parent.storageMib,
      autoPause: policyCheck.autoPause,
      idleTimeoutSeconds: policyCheck.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: policyCheck.coldArchiveAfterPauseSeconds,
      publicAccess: parent.publicAccess,
      poolingEnabled: parent.poolingEnabled,
      ipAllowlist: parent.ipAllowlist,
      backupStanza: id,
      backupS3Prefix: prefix,
      pitrEnabled: Boolean(this.config.backup),
    })

    let childSandboxId: string | null = null
    let tempBranchSnapshotId: string | null = null
    try {
      if (parent.state === 'running') {
        await this.executor.quiesce(this.targetFor(actor, parent), {
          stanza: parent.backupStanza,
          takeBackup: false,
        })
      }

      // Fast CubeCoW branch: take an fs-only snapshot and boot child VM, falling back to forkSandbox
      try {
        const snap = await this.sandboxes.createSnapshot(asManagedDatabaseActor(actor), parent.sandboxId, {
          name: `pg-branch-${id}`,
          mode: 'fs-only',
          ttlSeconds: 3600,
        })
        tempBranchSnapshotId = snap.snapshotId
        childSandboxId = await this.bootDatabaseVm(actor, {
          templateId: snap.snapshotId,
          databaseId: id,
          projectId: parent.projectId,
          cpuMilli: parent.cpuMilli,
          memoryMib: parent.memoryMib,
          storageMib: parent.storageMib,
        })
      } catch {
        // Reclaim the temporary snapshot if booting from it failed before falling back to forkSandbox
        if (tempBranchSnapshotId) {
          await this.sandboxes.deleteSnapshot(asManagedDatabaseActor(actor), tempBranchSnapshotId).catch(() => {})
          tempBranchSnapshotId = null
        }
        const startClass = (await this.policy.startClassFor?.(parent.subjectId)) ?? 'paid'
        const forked = await this.sandboxes.forkSandbox(
          asManagedDatabaseActor(actor),
          parent.sandboxId,
          {
            timeoutSeconds: 86_400,
            snapshotMode: 'fs-only',
            metadata: { corevelos_managed_database_id: id, corevelos_managed_service: 'postgres' },
          },
          startClass,
        )
        childSandboxId = forked.sandboxId
      }

      const attachedChild = await this.store.update(id, { sandboxId: childSandboxId })
      if (!attachedChild) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), childSandboxId).catch(() => {})
        childSandboxId = null
        throw notFound(`Managed database branch '${id}' was deleted while provisioning.`)
      }
      child = attachedChild

      // Isolate child pgBackRest stanza so branch NEVER writes into parent's R2 archive!
      const reinit = await this.executor.reinitBranch(this.targetFor(actor, child), {
        databaseName: child.databaseName,
        username: child.username,
        password,
        stanza: child.backupStanza,
        cpuMilli: child.cpuMilli,
        memoryMib: child.memoryMib,
        backup: this.backupConfigFor(child),
      })

      const nowIso = new Date().toISOString()
      let branchRepoBytes = 0
      if (reinit.initialBackup) {
        branchRepoBytes = await this.resolveAuthoritativeBackupBytes(child, {
          repoSizeBytes: reinit.initialBackup.repoSizeBytes,
          sizeBytes: reinit.initialBackup.sizeBytes,
          diskUsedMib: reinit.diskUsedMib,
        })
        await this.store.createBackup({
          id: newBackupId(),
          databaseId: id,
          subjectId: parent.subjectId,
          type: 'full',
          status: 'completed',
          label: 'branch-initial',
          stanzaLabel: reinit.initialBackup.stanzaLabel ?? null,
          lsnStart: reinit.initialBackup.lsnStart ?? null,
          lsnStop: reinit.initialBackup.lsnStop ?? null,
          sizeBytes: reinit.initialBackup.sizeBytes,
          repoSizeBytes: branchRepoBytes,
          completedAt: nowIso,
        })
      }
      const liveChild = await this.store.update(id, {
        state: 'running',
        diskUsedMib: reinit.diskUsedMib,
        scramVerifier: reinit.scramVerifier ?? null,
        pitrEnabled: reinit.pitrEnabled,
        lastBackupAt: reinit.initialBackup ? nowIso : null,
        lastBackupLsn: reinit.initialBackup?.lsnStop ?? reinit.lsn ?? null,
        pitrEarliestAt: reinit.initialBackup?.pitrEarliestAt ?? null,
        pitrLatestAt: reinit.initialBackup?.pitrLatestAt ?? null,
        lastActivityAt: nowIso,
        lastError: null,
      })
      if (!liveChild) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), childSandboxId).catch(() => {})
        childSandboxId = null
        throw notFound(`Managed database branch '${id}' was deleted while provisioning.`)
      }
      child = liveChild

      await this.policy.recorder.databaseCreated?.({
        subjectId: parent.subjectId,
        resourceId: child.id,
        projectId: parent.projectId ?? undefined,
        allocation: { cpuMilli: child.cpuMilli, memoryMib: child.memoryMib, diskMib: child.storageMib },
        ...(branchRepoBytes > 0 ? { backupSizeBytes: branchRepoBytes } : {}),
        at: nowIso,
      })
      if (branchRepoBytes > 0) {
        await this.reportBackupStorage(child, branchRepoBytes, nowIso)
      }

      await this.events.publish({
        type: 'database.branched',
        subjectId: parent.subjectId,
        projectId: parent.projectId,
        databaseId: child.id,
        sandboxId: childSandboxId,
        extra: { parentDatabaseId: parent.id },
      })
      this.audit?.record(actor, {
        action: 'database.branch',
        resourceType: 'database',
        resourceId: child.id,
        details: { parentDatabaseId: parent.id, branchName: child.branchName },
      })
      return this.toDetail(child, true)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Database branching failed'
      if (childSandboxId) await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), childSandboxId).catch(() => {})
      if (tempBranchSnapshotId) {
        await this.sandboxes.deleteSnapshot(asManagedDatabaseActor(actor), tempBranchSnapshotId).catch(() => {})
      }
      await this.store
        .update(id, { state: 'error', sandboxId: null, lastError: message.slice(0, 1000) })
        .catch(() => {})
      throw error
    }
  }

  // ── Backups & Point-in-Time Recovery (PITR) ───────────────────────────────

  async listBackups(actor: AuthActor, databaseId: string): Promise<ListDatabaseBackupsResponse> {
    const record = await this.assertOwned(actor, databaseId)
    const backups = await this.store.listBackups(databaseId)
    return {
      backups,
      pitrEnabled: record.pitrEnabled,
      pitrEarliestAt: record.pitrEarliestAt,
      pitrLatestAt: record.pitrLatestAt,
    }
  }

  async createBackup(
    actor: AuthActor,
    databaseId: string,
    body: CreateDatabaseBackupBody,
  ): Promise<DatabaseBackup> {
    const record = await this.ensureRunning(actor, databaseId)
    if (!this.config.backup || !record.pitrEnabled) {
      throw badRequest(
        'Physical backups require S3/Cloudflare R2 backup storage (MANAGED_PG_BACKUP_S3_*) to be configured.',
      )
    }
    const backupId = newBackupId()
    await this.store.createBackup({
      id: backupId,
      databaseId,
      subjectId: record.subjectId,
      type: body.type,
      status: 'running',
      label: body.label ?? null,
    })
    try {
      const result = await this.executor.backup(this.targetFor(actor, record), {
        stanza: record.backupStanza,
        type: body.type,
      })
      const nowIso = new Date().toISOString()
      const measuredRepoBytes = await this.resolveAuthoritativeBackupBytes(record, {
        repoSizeBytes: result.repoSizeBytes,
        sizeBytes: result.sizeBytes,
        diskUsedMib: record.diskUsedMib,
      })
      const completed = await this.store.updateBackup(backupId, {
        status: 'completed',
        stanzaLabel: result.stanzaLabel ?? null,
        lsnStart: result.lsnStart ?? null,
        lsnStop: result.lsnStop ?? null,
        sizeBytes: result.sizeBytes,
        repoSizeBytes: measuredRepoBytes,
        completedAt: nowIso,
      })
      await this.store.update(databaseId, {
        lastBackupAt: nowIso,
        lastBackupLsn: result.lsnStop ?? record.lastBackupLsn,
        pitrEarliestAt: record.pitrEarliestAt ?? result.pitrEarliestAt ?? nowIso,
        pitrLatestAt: result.pitrLatestAt ?? nowIso,
      })
      if (measuredRepoBytes > 0) {
        await this.reportBackupStorage(record, measuredRepoBytes, nowIso)
      }
      await this.events.publish({
        type: 'database.backup_completed',
        subjectId: record.subjectId,
        projectId: record.projectId,
        databaseId,
        extra: { backupId, type: body.type },
      })
      return completed!
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Backup failed'
      await this.store.updateBackup(backupId, {
        status: 'failed',
        error: message.slice(0, 1000),
        completedAt: new Date().toISOString(),
      })
      throw error
    }
  }

  async restore(actor: AuthActor, sourceId: string, body: RestoreDatabaseBody): Promise<ManagedDatabaseDetail> {
    const source = await this.assertOwned(actor, sourceId)
    const existingTarget = await this.store.getBySubjectAndName(source.subjectId, body.targetName)
    if (existingTarget) {
      throw conflict(`A managed database named '${body.targetName}' already exists in this workspace.`)
    }
    if (!this.config.backup || !source.pitrEnabled) {
      throw badRequest('Restore / PITR requires S3/Cloudflare R2 backup storage to be configured.')
    }
    const policy = (await this.policy.getDatabasePolicy?.(source.subjectId)) ?? null
    if (body.pointInTime && policy && !policy.allowPointInTimeRecovery) {
      throw forbidden('Point-in-time recovery is not enabled on this tier.')
    }

    let stanzaLabel: string | undefined
    if (body.backupId) {
      const bkp = await this.store.getBackupById(body.backupId)
      if (!bkp || bkp.databaseId !== source.id || bkp.status !== 'completed') {
        throw notFound(`Completed backup '${body.backupId}' not found for database '${source.id}'.`)
      }
      stanzaLabel = bkp.stanzaLabel ?? undefined
    }

    const policyCheck = await this.enforcePolicyForCreate(source.subjectId, {
      isBranch: false,
      cpuMilli: source.cpuMilli,
      memoryMib: source.memoryMib,
      storageMib: source.storageMib,
      autoPause: source.autoPause,
      idleTimeoutSeconds: source.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: source.coldArchiveAfterPauseSeconds,
      publicAccess: source.publicAccess,
    })

    return this.restoreToNewDatabase(actor, source, {
      targetName: body.targetName,
      stanzaLabel,
      pointInTime: body.pointInTime,
      autoPause: policyCheck.autoPause,
      idleTimeoutSeconds: policyCheck.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: policyCheck.coldArchiveAfterPauseSeconds,
    })
  }

  private async restoreToNewDatabase(
    actor: AuthActor,
    source: ManagedDatabaseRecord,
    opts: {
      targetName: string
      branchName?: string
      parentDatabaseId?: string
      stanzaLabel?: string
      pointInTime?: string
      autoPause: boolean
      idleTimeoutSeconds: number
      coldArchiveAfterPauseSeconds: number
    },
  ): Promise<ManagedDatabaseDetail> {
    const sourceBackup = this.backupConfigFor(source)
    if (!sourceBackup) throw badRequest('Backup storage is not configured.')

    const id = newDatabaseId()
    const slug = slugFor(opts.targetName, id)
    const password = newPassword()
    const prefix = `${this.config.backup!.prefix}/${id}`

    let target = await this.store.create({
      id,
      subjectId: source.subjectId,
      ownerId: actor.sub,
      projectId: source.projectId,
      name: opts.targetName,
      slug,
      version: source.version,
      state: 'restoring',
      parentDatabaseId: opts.parentDatabaseId ?? source.id,
      branchName: opts.branchName ?? null,
      databaseName: source.databaseName,
      username: source.username,
      passwordPlaintext: password,
      cpuMilli: source.cpuMilli,
      memoryMib: source.memoryMib,
      storageMib: source.storageMib,
      autoPause: opts.autoPause,
      idleTimeoutSeconds: opts.idleTimeoutSeconds,
      coldArchiveAfterPauseSeconds: opts.coldArchiveAfterPauseSeconds,
      publicAccess: source.publicAccess,
      poolingEnabled: source.poolingEnabled,
      ipAllowlist: source.ipAllowlist,
      backupStanza: id,
      backupS3Prefix: prefix,
      pitrEnabled: true,
    })

    let sandboxId: string | null = null
    try {
      sandboxId = await this.bootDatabaseVm(actor, {
        templateId: this.config.templateId,
        databaseId: id,
        projectId: source.projectId,
        cpuMilli: source.cpuMilli,
        memoryMib: source.memoryMib,
        storageMib: source.storageMib,
      })
      const attachedTarget = await this.store.update(id, { sandboxId })
      if (!attachedTarget) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
        sandboxId = null
        throw notFound(`Restored database '${id}' was deleted while restoring.`)
      }
      target = attachedTarget

      const restored = await this.executor.restore(this.targetFor(actor, target), {
        sourceStanza: source.backupStanza,
        targetStanza: target.backupStanza,
        sourceBackup,
        targetBackup: this.backupConfigFor(target),
        stanzaLabel: opts.stanzaLabel,
        pointInTime: opts.pointInTime,
        cpuMilli: target.cpuMilli,
        memoryMib: target.memoryMib,
      })

      const nowIso = new Date().toISOString()
      const restoreRepoBytes = await this.resolveAuthoritativeBackupBytes(target, {
        repoSizeBytes: restored.initialBackup?.repoSizeBytes,
        sizeBytes: restored.initialBackup?.sizeBytes,
        diskUsedMib: restored.diskUsedMib,
      })
      if (restored.initialBackup) {
        await this.store.createBackup({
          id: newBackupId(),
          databaseId: id,
          subjectId: source.subjectId,
          type: 'full',
          status: 'completed',
          label: opts.branchName ? 'branch-initial' : 'restore-initial',
          stanzaLabel: restored.initialBackup.stanzaLabel ?? null,
          lsnStart: restored.initialBackup.lsnStart ?? null,
          lsnStop: restored.initialBackup.lsnStop ?? null,
          sizeBytes: restored.initialBackup.sizeBytes,
          repoSizeBytes: restoreRepoBytes,
          completedAt: nowIso,
        })
      }
      const liveTarget = await this.store.update(id, {
        state: 'running',
        diskUsedMib: restored.diskUsedMib,
        scramVerifier: restored.scramVerifier ?? null,
        pitrEnabled: restored.pitrEnabled ?? true,
        lastBackupAt: nowIso,
        lastBackupLsn: restored.initialBackup?.lsnStop ?? restored.lsn ?? null,
        pitrEarliestAt: restored.initialBackup?.pitrEarliestAt ?? nowIso,
        pitrLatestAt: restored.initialBackup?.pitrLatestAt ?? nowIso,
        lastActivityAt: nowIso,
        lastError: null,
      })
      if (!liveTarget) {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), sandboxId).catch(() => {})
        sandboxId = null
        throw notFound(`Restored database '${id}' was deleted while restoring.`)
      }
      target = liveTarget

      await this.policy.recorder.databaseCreated?.({
        subjectId: source.subjectId,
        resourceId: target.id,
        projectId: source.projectId ?? undefined,
        allocation: { cpuMilli: target.cpuMilli, memoryMib: target.memoryMib, diskMib: target.storageMib },
        ...(restoreRepoBytes > 0 ? { backupSizeBytes: restoreRepoBytes } : {}),
        at: nowIso,
      })
      if (restoreRepoBytes > 0) {
        await this.reportBackupStorage(target, restoreRepoBytes, nowIso)
      }

      await this.events.publish({
        type: opts.branchName ? 'database.branched' : 'database.created',
        subjectId: source.subjectId,
        projectId: source.projectId,
        databaseId: target.id,
        sandboxId,
        extra: { sourceDatabaseId: source.id },
      })
      this.audit?.record(actor, {
        action: opts.branchName ? 'database.branch' : 'database.restore',
        resourceType: 'database',
        resourceId: target.id,
        details: { sourceDatabaseId: source.id, ...(opts.pointInTime ? { pointInTime: opts.pointInTime } : {}) },
      })
      return this.toDetail(target, true)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Restore failed'
      if (sandboxId) await this.sandboxes.killSandbox(actor, sandboxId).catch(() => {})
      await this.store
        .update(id, { state: 'error', sandboxId: null, lastError: message.slice(0, 1000) })
        .catch(() => {})
      throw error
    }
  }

  // ── Extensions ────────────────────────────────────────────────────────────

  private mergeExtensions(raw: Array<{
    name: string
    defaultVersion: string | null
    installedVersion: string | null
    installed: boolean
    schema: string | null
    description: string
  }>): DatabaseExtension[] {
    const byName = new Map(raw.map((r) => [r.name, r]))
    const out: DatabaseExtension[] = []
    for (const curated of CURATED_POSTGRES_EXTENSIONS) {
      const live = byName.get(curated.name)
      out.push({
        name: curated.name,
        installed: live?.installed ?? false,
        installedVersion: live?.installedVersion ?? null,
        defaultVersion: live?.defaultVersion ?? null,
        schema: live?.schema ?? null,
        category: curated.category,
        description: live?.description || curated.description,
        curated: true,
      })
    }
    for (const live of raw) {
      if (CURATED_EXT_MAP.has(live.name) || !live.installed) continue
      out.push({
        name: live.name,
        installed: true,
        installedVersion: live.installedVersion,
        defaultVersion: live.defaultVersion,
        schema: live.schema,
        category: 'utility',
        description: live.description,
        curated: false,
      })
    }
    return out
  }

  async listExtensions(actor: AuthActor, databaseId: string): Promise<ListDatabaseExtensionsResponse> {
    const record = await this.ensureRunning(actor, databaseId)
    const raw = await this.executor.extensions(this.targetFor(actor, record), { action: 'list' })
    return { extensions: this.mergeExtensions(raw) }
  }

  async enableExtension(
    actor: AuthActor,
    databaseId: string,
    body: EnableDatabaseExtensionBody,
  ): Promise<ListDatabaseExtensionsResponse> {
    if (!CURATED_POSTGRES_EXTENSION_NAMES.has(body.name)) {
      throw badRequest(`Extension '${body.name}' is not in the curated allowlist.`)
    }
    const record = await this.ensureRunning(actor, databaseId)
    const raw = await this.executor.extensions(this.targetFor(actor, record), {
      action: 'enable',
      name: body.name,
      schema: body.schema,
    })
    return { extensions: this.mergeExtensions(raw) }
  }

  async disableExtension(
    actor: AuthActor,
    databaseId: string,
    extensionName: string,
  ): Promise<ListDatabaseExtensionsResponse> {
    if (!CURATED_POSTGRES_EXTENSION_NAMES.has(extensionName)) {
      throw badRequest(`Extension '${extensionName}' is not in the curated allowlist.`)
    }
    const record = await this.ensureRunning(actor, databaseId)
    const raw = await this.executor.extensions(this.targetFor(actor, record), {
      action: 'disable',
      name: extensionName,
    })
    return { extensions: this.mergeExtensions(raw) }
  }

  // ── Database Studio (Tables, Rows, SQL Editor, Metrics, Logs) ─────────────

  async listTables(
    actor: AuthActor,
    databaseId: string,
    schema?: string,
  ): Promise<ListDatabaseTablesResponse> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.listTables(this.targetFor(actor, record), { schema })
  }

  async getTableDetail(
    actor: AuthActor,
    databaseId: string,
    schema: string,
    table: string,
  ): Promise<DatabaseTableDetail> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.getTableDetail(this.targetFor(actor, record), { schema, table })
  }

  async listTableRows(
    actor: AuthActor,
    databaseId: string,
    table: string,
    query: ListDatabaseTableRowsQuery,
  ): Promise<ListDatabaseTableRowsResponse> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.listTableRows(this.targetFor(actor, record), {
      schema: query.schema,
      table,
      limit: query.limit,
      offset: query.offset,
      orderBy: query.orderBy,
      orderDir: query.orderDir,
    })
  }

  async insertTableRow(
    actor: AuthActor,
    databaseId: string,
    table: string,
    body: InsertTableRowBody,
  ): Promise<DatabaseTableMutationResponse> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.insertRow(this.targetFor(actor, record), {
      schema: body.schema,
      table,
      values: body.values,
    })
  }

  async updateTableRow(
    actor: AuthActor,
    databaseId: string,
    table: string,
    body: UpdateTableRowBody,
  ): Promise<DatabaseTableMutationResponse> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.updateRow(this.targetFor(actor, record), {
      schema: body.schema,
      table,
      primaryKey: body.primaryKey,
      values: body.values,
    })
  }

  async deleteTableRow(
    actor: AuthActor,
    databaseId: string,
    table: string,
    body: DeleteTableRowBody,
  ): Promise<DatabaseTableMutationResponse> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.deleteRow(this.targetFor(actor, record), {
      schema: body.schema,
      table,
      primaryKey: body.primaryKey,
    })
  }

  async runQuery(
    actor: AuthActor,
    databaseId: string,
    body: RunDatabaseQueryBody,
  ): Promise<DatabaseQueryResult> {
    const record = await this.ensureRunning(actor, databaseId)
    return this.executor.runQuery(this.targetFor(actor, record), {
      sql: body.sql,
      readOnly: body.readOnly,
      maxRows: body.maxRows,
      timeoutMs: body.timeoutMs,
    })
  }

  async getMetrics(actor: AuthActor, databaseId: string): Promise<DatabaseMetrics> {
    const record = await this.assertOwned(actor, databaseId)
    const storageLimitBytes = record.storageMib * 1024 * 1024
    if (record.state !== 'running' || !record.sandboxId) {
      return {
        databaseId: record.id,
        state: record.state,
        activeConnections: 0,
        maxConnections: 0,
        databaseSizeBytes: record.diskUsedMib * 1024 * 1024,
        storageLimitBytes,
        cacheHitRatio: null,
        transactionsCommitted: 0,
        transactionsRolledBack: 0,
        uptimeSeconds: 0,
        capturedAt: new Date().toISOString(),
      }
    }
    const m = await this.executor.metrics(this.targetFor(actor, record), storageLimitBytes)
    return { databaseId: record.id, state: record.state, ...m }
  }

  async getLogs(actor: AuthActor, databaseId: string, tail = 100): Promise<DatabaseLogsResponse> {
    const record = await this.assertOwned(actor, databaseId)
    if (record.state !== 'running' || !record.sandboxId) {
      return { databaseId: record.id, lines: [] }
    }
    const lines = await this.executor.logs(this.targetFor(actor, record), tail)
    return { databaseId: record.id, lines }
  }

  // ── Delete ────────────────────────────────────────────────────────────────

  async delete(actor: AuthActor, databaseId: string): Promise<DeleteDatabaseResponse> {
    const record = await this.assertOwned(actor, databaseId)
    await this.store.update(databaseId, { state: 'deleting' })
    if (record.sandboxId) {
      try {
        await this.sandboxes.killSandbox(asManagedDatabaseActor(actor), record.sandboxId)
      } catch (error) {
        this.log.warn({ databaseId, sandboxId: record.sandboxId, err: error }, 'ignoring VM kill failure during database delete')
      }
    }
    const backupCfg = this.backupConfigFor(record)
    if (backupCfg && record.pitrEnabled && backupCfg.prefix.endsWith(`/${record.id}`)) {
      try {
        const purged = await purgeDatabaseBackupPrefix(backupCfg, record.id)
        this.log.info({ databaseId, deletedObjects: purged.deletedCount }, 'purged deleted database R2/S3 backups')
      } catch (error) {
        this.log.warn({ databaseId, err: error }, 'failed to purge deleted database R2/S3 backups; continuing delete')
      }
    }
    await this.store.markDeleted(databaseId)
    await this.policy.recorder.databaseDeleted?.({ resourceId: databaseId, at: new Date().toISOString() })
    await this.events.publish({
      type: 'database.deleted',
      subjectId: record.subjectId,
      projectId: record.projectId,
      databaseId,
      ...(record.sandboxId ? { sandboxId: record.sandboxId } : {}),
    })
    this.audit?.record(actor, {
      action: 'database.delete',
      resourceType: 'database',
      resourceId: databaseId,
    })
    return { deleted: true, databaseId }
  }

  // ── SNI / Wake Proxy Integration ──────────────────────────────────────────

  /**
   * Resolves an incoming PostgreSQL wire connection (by SNI slug or endpoint option),
   * enforces publicAccess + IP allowlist + Auth-Before-Wake policy BEFORE waking,
   * wakes if paused/archived via single-flight lock, and returns backend TCP host:port.
   */
  async resolveProxyConnection(options: {
    slug: string
    pooled: boolean
    clientIp?: string
    startupUser?: string
    startupDatabase?: string
  }): Promise<{ databaseId: string; endpoint: BackendTcpEndpoint; wokeMs: number | null }> {
    const record = await this.store.getBySlug(options.slug)
    if (!record) {
      throw notFound(`Database endpoint '${options.slug}' does not exist.`)
    }
    if (
      record.state === 'deleting' ||
      record.state === 'deleted' ||
      record.state === 'error' ||
      record.state === 'provisioning' ||
      record.state === 'pausing' ||
      record.state === 'archiving'
    ) {
      throw conflict(`Database '${record.name}' is currently unavailable (state=${record.state}).`)
    }
    if (!record.publicAccess) {
      throw forbidden(`Public access is disabled for database '${record.name}'.`)
    }
    if (!isClientIpAllowed(options.clientIp, record.ipAllowlist)) {
      throw forbidden('Client IP address is not permitted by database IP allowlist.')
    }
    if (options.pooled && !record.poolingEnabled) {
      throw badRequest(`Connection pooling is disabled for database '${record.name}'.`)
    }
    // Reject obvious scanner probes targeting postgres superuser before waking a sleeping VM
    if (options.startupUser && options.startupUser.trim().toLowerCase() === 'postgres') {
      throw forbidden('Direct superuser connections are not permitted.')
    }

    const wasSleeping = record.state === 'paused' || record.state === 'archived'
    const t0 = performance.now()
    const live = await this.ensureRunning(this.ownerActorFor(record), record.id)
    const wokeMs = wasSleeping ? Math.max(1, Math.round(performance.now() - t0)) : null

    const endpoint = await this.resolveBackendTcp(live, { pooled: options.pooled })
    return { databaseId: live.id, endpoint, wokeMs }
  }

  private async resolveBackendTcp(
    record: ManagedDatabaseRecord,
    options: { pooled: boolean },
  ): Promise<BackendTcpEndpoint> {
    if (this.customBackendResolver) {
      return this.customBackendResolver(record, options)
    }
    if (!record.sandboxId || !this.cubeApi) {
      throw new AppError(503, 'upstream_unavailable', 'No backend TCP route resolver is configured for this database.')
    }
    const targetPort = options.pooled ? 6432 : 5432
    const mapped = await this.cubeApi.getExposedPort(record.sandboxId, targetPort)
    if (mapped.hostIP && mapped.hostPort) {
      return {
        host: mapped.hostIP,
        port: mapped.hostPort,
        ...(mapped.sandboxIP ? { sandboxHost: mapped.sandboxIP, sandboxPort: targetPort } : {}),
      }
    }
    if (mapped.sandboxIP) {
      return { host: mapped.sandboxIP, port: targetPort }
    }
    const [host, portStr] = mapped.endpoint.split(':')
    const port = Number(portStr)
    if (!host || !Number.isInteger(port) || port < 1) {
      throw new AppError(502, 'upstream_error', `Invalid backend endpoint returned for database '${record.id}'.`)
    }
    return {
      host,
      port,
      ...(mapped.sandboxIP ? { sandboxHost: mapped.sandboxIP, sandboxPort: targetPort } : {}),
    }
  }

  /** Active non-deleted databases with object-storage backups for billing reconciliation. */
  async listActiveBackupSizes() {
    return this.store.listActiveBackupSizes()
  }

  /**
   * Resolves true object-storage bytes stored for a database stanza. Prefers
   * an authoritative S3/R2 `ListObjectsV2` byte sum (covers compressed bundles +
   * WAL segments + manifests), gracefully falling back to pgBackRest-reported
   * repository/database size when S3 is unreachable (e.g., offline unit tests).
   */
  private async resolveAuthoritativeBackupBytes(
    record: ManagedDatabaseRecord,
    reported: { repoSizeBytes?: number; sizeBytes?: number; diskUsedMib?: number },
  ): Promise<number> {
    const backupCfg = this.backupConfigFor(record)
    if (backupCfg && backupCfg.prefix.endsWith(`/${record.id}`)) {
      try {
        const measured = await measureDatabaseBackupPrefixBytes(backupCfg, record.id)
        if (measured.totalBytes > 0) return measured.totalBytes
      } catch (error) {
        this.log.debug({ databaseId: record.id, err: error }, 'S3/R2 prefix byte measurement unavailable; falling back to pgBackRest size')
      }
    }
    if (reported.repoSizeBytes && reported.repoSizeBytes > 0) return Math.round(reported.repoSizeBytes)
    if (reported.sizeBytes && reported.sizeBytes > 0) return Math.round(reported.sizeBytes)
    if (reported.diskUsedMib && reported.diskUsedMib > 0) return Math.round(reported.diskUsedMib * 1024 * 1024)
    return 0
  }

  private async reportBackupStorage(
    record: Pick<ManagedDatabaseRecord, 'id' | 'subjectId' | 'projectId' | 'name' | 'slug'>,
    bytes: number,
    at: string,
  ): Promise<void> {
    if (!Number.isFinite(bytes) || bytes <= 0) return
    await this.policy.recorder.databaseStorageUpdated?.({
      subjectId: record.subjectId,
      resourceId: record.id,
      projectId: record.projectId ?? undefined,
      bytes: Math.round(bytes),
      attributes: { databaseName: record.name, databaseSlug: record.slug },
      at,
    })
  }

  /** Configured bearer secret for remote `databases/edge.js` proxies (empty disables `/edge/*`). */
  get edgeToken(): string {
    return this.config.edgeToken
  }

  /** Lightweight store check called by remote edge proxies on startup. */
  async checkEdgeHealth(): Promise<void> {
    await this.store.getBySlug('__edge_healthcheck__')
  }

  async recordProxyConnectionDelta(databaseId: string, delta: 1 | -1): Promise<void> {
    await this.store.adjustActiveConnections(databaseId, delta, true).catch((err) => {
      this.log.warn({ databaseId, delta, err }, 'failed to update database active connection count')
    })
  }
}

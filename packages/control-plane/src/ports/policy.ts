/**
 * Core resource policy, metering, and entitlement ports.
 *
 * Core control-plane services (`CubeSandboxService`, `HostingService`,
 * `HostedReleaseStore`, `ReleaseRunner`, `VelosService`) depend ONLY on this
 * neutral seam — never on Cloud billing, wallets, entitlements, or tenant quota
 * implementations.
 *
 * - In OSS / standalone deployments: `noopResourcePolicyHooks` allows full-power
 *   self-hosted operation with zero billing tables (`hostingEdgeTierFor` -> `'paid'`,
 *   `startClassFor` -> `'paid'`, no spend/entitlement locks).
 * - In Cloud SaaS: `BillingService` and `TenantQuotaService` implement this port.
 */
import type { Queryable } from '../db/pool.js'
import type { AppError } from '../errors.js'
import type { AuthActor } from './auth.js'

/** Stamped upstream so an operator reading CubeAPI can attribute a MicroVM. */
export const OWNER_METADATA_KEY = 'corevelos.owner'

/**
 * The billed/logical workspace subject, which is not always the owner: an
 * organization-scoped session stamps the organization.
 */
export const SUBJECT_METADATA_KEY = 'corevelos.subject'

/**
 * The project a resource belongs to. Stamped upstream so reconciliation can
 * re-attribute a sandbox to its project after a restart.
 */
export const PROJECT_METADATA_KEY = 'corevelos.project'

/**
 * Stamped on sandbox creation when a deployment policy sets a hard max lifetime
 * so the runtime enforces it independently of control-plane restarts.
 */
export const HARD_MAX_LIFETIME_METADATA_KEY = 'corevelos.hard_max_lifetime_seconds'

/** Compute/storage allocation reported for a sandbox. */
export interface SandboxAllocation {
  cpuMilli?: number
  memoryMib?: number
  diskMib?: number
  diskUsageMib?: number
  measuredDiskMib?: number
}

export interface SandboxUsageEvent {
  subjectId: string
  sandboxId: string
  allocation: SandboxAllocation
  attributes?: Record<string, string>
  at?: string
  openedByKeyId?: string
  projectId?: string
}

export interface ResourceUsageEvent {
  subjectId: string
  resourceId: string
  attributes?: Record<string, string>
  at?: string
  openedByKeyId?: string
  projectId?: string
}

export interface DatabaseUsageEvent extends ResourceUsageEvent {
  allocation: SandboxAllocation
  backupSizeBytes?: number
}

export interface DatabaseStorageUsageEvent extends ResourceUsageEvent {
  /** Measured object-storage bytes (e.g., compressed pgBackRest repository size). */
  bytes: number
}

/** Narrow lifecycle usage recorder interface implemented by Cloud's `BillingRecorder`. */
export interface ResourceUsageRecorder {
  sandboxStarted(event: SandboxUsageEvent): Promise<void>
  sandboxPaused(event: { sandboxId: string; at?: string }): Promise<void>
  sandboxResumed(event: SandboxUsageEvent): Promise<void>
  sandboxTerminated(event: { sandboxId: string; at?: string }): Promise<void>
  sandboxVoided(event: { sandboxId: string; at?: string }): Promise<void>
  volumeCreated(event: ResourceUsageEvent): Promise<void>
  volumeDeleted(event: { resourceId: string; at?: string }): Promise<void>
  snapshotCreated(event: ResourceUsageEvent): Promise<void>
  snapshotDeleted(event: { resourceId: string; at?: string }): Promise<void>
  databaseCreated?(event: DatabaseUsageEvent): Promise<void>
  databasePaused?(event: { resourceId: string; at?: string }): Promise<void>
  databaseResumed?(event: DatabaseUsageEvent): Promise<void>
  databaseStorageUpdated?(event: DatabaseStorageUsageEvent): Promise<void>
  databaseArchived?(event: {
    subjectId?: string
    projectId?: string
    resourceId: string
    backupSizeBytes?: number
    at?: string
  }): Promise<void>
  databaseDeleted?(event: { resourceId: string; at?: string }): Promise<void>
}

export const noopResourceUsageRecorder: ResourceUsageRecorder = {
  async sandboxStarted() {},
  async sandboxPaused() {},
  async sandboxResumed() {},
  async sandboxTerminated() {},
  async sandboxVoided() {},
  async volumeCreated() {},
  async volumeDeleted() {},
  snapshotCreated: async () => {},
  snapshotDeleted: async () => {},
  databaseCreated: async () => {},
  databasePaused: async () => {},
  databaseResumed: async () => {},
  databaseStorageUpdated: async () => {},
  databaseArchived: async () => {},
  databaseDeleted: async () => {},
}

/**
 * Deployment-configurable Managed PostgreSQL quota & lifecycle policy.
 *
 * Pricing tiers (Free Trial, Starter, Growth, Scale, etc.) plug in cleanly
 * through `ResourcePolicyHooks.getDatabasePolicy` without touching any core
 * database orchestration code.
 */
export interface DatabasePolicy {
  tierName?: string
  maxDatabases: number
  maxBranchesPerDatabase: number
  maxCpuMilli: number
  maxMemoryMib: number
  maxStorageMib: number
  defaultIdlePauseSeconds: number
  /** Upper bound for idle timeout (null = no upper cap). */
  maxIdlePauseSeconds: number | null
  allowDisableAutoPause: boolean
  /** Default cold-archive delay after pause (null = disabled by default). */
  defaultColdArchiveSeconds: number | null
  allowPublicEndpoint: boolean
  allowPointInTimeRecovery: boolean
  allowBranching: boolean
}

export interface DatabaseEntitlementCheck {
  currentCount: number
  currentBranchCount?: number
  isBranch?: boolean
  cpuMilli: number
  memoryMib: number
  storageMib: number
  autoPause: boolean
  idleTimeoutSeconds: number
  publicAccess: boolean
}

export interface SandboxEntitlementCheck {
  isBuilder?: boolean
  /** True for bounded disposable template-build VMs (`corevelos.templateBuild=true`, restricted, non-pausing, <= 20 min). */
  isTemplateBuilder?: boolean
  /** True only for internal Velos Agent conversation VMs (never customer-supplied metadata). */
  isVelos?: boolean
  /** True only for internal Managed PostgreSQL VMs governed by `DatabasePolicy`. */
  isManagedDatabase?: boolean
  isReplacement?: boolean
  activeSandboxes?: number
  activeVelosSandboxes?: number
  requestedCpuMilli?: number | undefined
  requestedMemoryMib?: number | undefined
  requestedRootfsSizeMib?: number | undefined
  requestedTimeoutSeconds?: number | undefined
}

export interface BuildEntitlementsPolicy {
  tierId: 'trial' | 'starter' | 'growth' | 'scale'
  tierName: string
  maxAttempts: number
  maxCpuMilli: number
  maxMemoryMib: number
  /** Max concurrent build VMs allowed for this workspace (defaults to 1 on trial). */
  maxConcurrentBuilds?: number
  /** True on Free Trial (lifetime attempt cap); false on paid tiers (rolling 24h cap). */
  trialLifetimeCap: boolean
  enforceEntitlements: boolean
}

export interface LiveQuotaAndRates {
  maxActiveMachines: number
  maxPausedMachines: number
  tierId: string
  currency: string
  vcpuMicrosPerVcpuHour: number
  memoryMicrosPerGibHour: number
  storageMicrosPerGibHour: number
}

export interface TenantLiveCounts {
  running: number
  paused: number
}

/** Optional per-tenant (`metadata.tenant_id`) concurrency & spend-cap enforcement port. */
export interface TenantPolicyHooks {
  assertTenantCanStart(
    subjectId: string,
    projectId: string,
    tenantId: string,
    runningCount: number,
    onSpendCapExceeded?: () => Promise<void>,
  ): Promise<void>
  assertTenantCanPause(
    subjectId: string,
    projectId: string,
    tenantId: string,
    pausedCount: number,
  ): Promise<void>
  enforceActiveSpendCaps(
    pauseTenantSandboxes: (subjectId: string, projectId: string, tenantId: string) => Promise<number>,
    nowMs?: number,
  ): Promise<Array<{ subjectId: string; projectId: string; tenantId: string; pausedCount: number }>>
}

export interface HostedRecoveryDecision {
  allowed: boolean
  /** Terminal status to record when recovery is disallowed ('retired' for planned/policy stop, 'failed' for crash). */
  status?: 'retired' | 'failed'
  /** Human-readable reason stored on the release when recovery is disallowed. */
  reason?: string
}

export interface ResourcePolicyHooks {
  readonly enabled: boolean
  readonly enforcesEntitlements?: boolean
  readonly recorder: ResourceUsageRecorder
  /** The workspace/billing subject for a caller: the organization when present, else `sub`. */
  subjectOf(user: AuthActor): string
  /** The API key id the request authenticated with, when it did. */
  credentialKeyOf(user: AuthActor): string | undefined
  /** Attribution metadata stamped onto upstream MicroVMs and storage resources. */
  attributionMetadata(user: AuthActor, projectId?: string): Record<string, string>
  /** Refuses a sandbox create before any upstream call is made. */
  assertCanCreateSandbox(subjectId: string, options?: SandboxEntitlementCheck): Promise<void>
  /** Refuses pausing another sandbox when the subject is at its paused-workspace ceiling. */
  assertCanPauseSandbox?(subjectId: string, pausedSandboxes: number): Promise<void>
  /** Live concurrency limits and hourly unit rates for quota/burn-rate headers and group rollups. */
  getLiveQuotaAndRates?(subjectId: string): Promise<LiveQuotaAndRates | null>
  /** Refuses storage creation or restarted compute for an inactive/capped account. */
  assertCanAccrue(subjectId: string): Promise<void>
  /** Refuses persistent volume creation when policy disallows it. */
  assertCanCreateVolume?(subjectId: string): Promise<void>
  /** Refuses persistent snapshot creation when policy disallows it. */
  assertCanCreateSnapshot?(subjectId: string): Promise<void>
  /** Refuses custom template capture when policy disallows it (defaults to assertCanCreateSnapshot). */
  assertCanCreateTemplateCapture?(subjectId: string): Promise<void>
  /** Refuses managed AI calls when policy disallows it. */
  assertCanUseAi?(subjectId: string): Promise<void>
  /** Returns effective Managed PostgreSQL limits/defaults for the subject (null = unrestricted OSS defaults). */
  getDatabasePolicy?(subjectId: string): Promise<DatabasePolicy | null>
  /** Refuses creating or branching a managed database before provisioning compute. */
  assertCanCreateDatabase?(subjectId: string, check: DatabaseEntitlementCheck): Promise<void>
  /** Refuses resuming/waking a paused or archived managed database (e.g. spend-cap or depleted wallet). */
  assertCanResumeDatabase?(subjectId: string, databaseId: string): Promise<void>
  /** Hard max VM lifetime (seconds) for the subject's effective policy, or null if unlimited. */
  hardMaxLifetimeSecondsFor?(subjectId: string): Promise<number | null>
  /** Refuses a requested VM lifetime (e.g. `-1` unlimited or above tier ceiling) before provisioning or updating timeout. */
  assertSandboxTimeoutAllowed?(subjectId: string, timeoutSeconds: number): Promise<void>
  /** Default/ceiling inactivity auto-pause threshold (seconds) enforced by policy (e.g. aggressive Free Trial idle cleanup). */
  defaultIdleTimeoutSecondsFor?(subjectId: string): Promise<number | undefined>
  /** Default/ceiling paused-sandbox reclaim TTL (seconds) enforced by policy (e.g. aggressive Free Trial paused cleanup). */
  defaultPausedTtlSecondsFor?(subjectId: string): Promise<number | undefined>
  /**
   * Decides whether a hosted release whose runtime vanished may enqueue an
   * automatic recovery deployment. Disallows recovery after hard lifetime
   * deadlines, quota/credit exhaustion, or runtime enforcement stops.
   */
  canRecoverHostedRelease?(
    subjectId: string,
    sandboxId: string,
    options?: { hasDeadline?: boolean },
  ): Promise<HostedRecoveryDecision>
  /** Returns 'paid' or 'free' admission priority class for the subject. */
  startClassFor?(subjectId: string): Promise<'free' | 'paid'>
  /**
   * Returns the App Hosting edge traffic tier (`'paid'` vs `'free'`) for a
   * workspace. OSS deployments default to `'paid'` with zero billing tables;
   * Enterprise deployments may override this based on workspace tier.
   */
  hostingEdgeTierFor?(workspaceId: string): Promise<'free' | 'paid'>
  /** Returns the subject's active GitHub source-build entitlement policy. */
  getBuildEntitlements?(subjectId: string): Promise<BuildEntitlementsPolicy | null>
  /**
   * Optional deployment-specific error formatter when a GitHub source build
   * exceeds its configured attempt ceiling (e.g., Cloud Free Trial / Billing copy).
   */
  formatBuildQuotaError?(info: {
    policy: BuildEntitlementsPolicy
    used: number
    limit: number
  }): AppError
  /**
   * Optional deployment-specific build attempt cap assertion.
   */
  assertCanStartBuild?(
    actor: Pick<AuthActor, 'sub' | 'organizationId'>,
    policy: BuildEntitlementsPolicy | null | undefined,
    options?: { tx?: Queryable; alreadyCounted?: boolean },
  ): Promise<void>
  /** Refuses a create when the project's month-to-date spend has reached its cap. */
  assertProjectSpend(
    subjectId: string,
    projectId: string,
    capMicros: number | null,
  ): Promise<void>
  /** An upstream record's allocation, with configured fallbacks applied. */
  allocationOf(info: { cpuCount?: number; memoryMB?: number }): SandboxAllocation
  /** Optional per-tenant (`metadata.tenant_id`) concurrency & spend-cap policy. */
  readonly tenantPolicy?: TenantPolicyHooks
}

/**
 * Default policy hooks when billing/entitlements are disabled (OSS & isolated tests).
 *
 * `subjectOf` and `attributionMetadata` remain active because owner/project
 * stamps are core control-plane ownership mechanics, not billing features.
 */
export const noopResourcePolicyHooks: ResourcePolicyHooks = {
  enabled: false,
  enforcesEntitlements: false,
  recorder: noopResourceUsageRecorder,
  subjectOf: (user) => user.scopeId ?? user.organizationId ?? user.sub,
  credentialKeyOf: (user) => user.apiKeyId,
  attributionMetadata: (user, projectId) => ({
    [OWNER_METADATA_KEY]: user.sub,
    [SUBJECT_METADATA_KEY]: user.scopeId ?? user.organizationId ?? user.sub,
    ...(projectId !== undefined ? { [PROJECT_METADATA_KEY]: projectId } : {}),
  }),
  assertCanCreateSandbox: async () => {},
  assertCanPauseSandbox: async () => {},
  getLiveQuotaAndRates: async () => null,
  assertCanAccrue: async () => {},
  assertCanCreateVolume: async () => {},
  assertCanCreateSnapshot: async () => {},
  assertCanUseAi: async () => {},
  getDatabasePolicy: async () => null,
  assertCanCreateDatabase: async () => {},
  assertCanResumeDatabase: async () => {},
  hardMaxLifetimeSecondsFor: async () => null,
  defaultIdleTimeoutSecondsFor: async () => undefined,
  defaultPausedTtlSecondsFor: async () => undefined,
  canRecoverHostedRelease: async () => ({ allowed: true }),
  startClassFor: async () => 'paid',
  hostingEdgeTierFor: async () => 'paid',
  getBuildEntitlements: async () => null,
  assertCanStartBuild: async () => {},
  assertProjectSpend: async () => {},
  allocationOf: () => ({}),
}

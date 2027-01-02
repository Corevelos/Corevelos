import { MemoryStorageResourceStore, type StorageResourceStore, type VolumeRecord, type SnapshotRecord } from '../storage/store.js'
import { hostedBuildActor, hostedCatalogVolume, hostedReleaseActor, hostedSandboxStart, type HostedSandboxStart } from '../hosting/releases.js'
import { managedDatabaseActor, velosRuntimeActor } from './internalActors.js'
import { MemoryTemplateStore, type TemplateStore, type TemplateRecord } from '../templates/store.js'
/**
 * Sandbox lifecycle and execution orchestration.
 *
 * This is the only layer that knows both halves of the Cube integration: the
 * E2B-compatible SDK for execution/files/commands, and native CubeAPI for the
 * Tencent hardware primitives (snapshot, rollback, pause, resume). It also owns
 * ownership isolation: a sandbox belongs to the authenticated `sub` that created it, and
 * nothing else can name it.
 */
import type { FastifyBaseLogger } from 'fastify'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import {
  templateCpuMilli,
  templateDiskMib,
  templateMaxCpuMilli,
  templateMaxMemoryMib,
  templateMemoryMib,
  type SandboxStartAdmission,
  type SandboxStartClass,
} from './sandboxStartAdmission.js'
import type { TemplateCapture } from './templateCapture.js'
import { TemplateBuildQueue } from './templateBuildQueue.js'
import type { OciGuestAgentInjector } from './ociGuestAgentInjector.js'
import { prepareDockerTemplate, getDockerTemplatePreparation } from './dockerTemplate.js'
import type { TenantPolicyHooks, TenantLiveCounts } from '../ports/policy.js'
import type { IdleSweepResult } from './idleLifecycleReaper.js'
import { mintPreviewToken, mintSandboxScopedToken } from './sandboxScopedTokens.js'
import { generateSshEd25519KeyPair, parseSshPublicKey, type SshEd25519KeyPair } from '../ssh/keys.js'
import { MemorySshAccessStore, type SshAccessRecord, type SshAccessStore } from '../ssh/store.js'
import type { SshAccessServiceConfig, SshGrantKind } from '../ssh/types.js'
import type {
  BulkKillSandboxesBody,
  BulkKillSandboxesResponse,
  BulkSandboxActionBody,
  BulkSandboxActionResponse,
  CreatePreviewTokenBody,
  CreatePreviewTokenResponse,
  CreateSshKeyBody,
  CreateSshKeyResponse,
  CreateSshTokenBody,
  CreateSshTokenResponse,
  CreateSandboxTokenBody,
  CreateSandboxTokenResponse,
  CreateTemplateFromSandboxBody,
  HostedRuntimeTemplateBounds,
  ListSshKeysResponse,
  ListSshTokensResponse,
  ListSandboxGroupsQuery,
  ListSandboxGroupsResponse,
  PrepareDockerTemplateBody,
  RevokeAllSshGrantsResponse,
  RevokeSshGrantResponse,
  SshAccessAudit,
  SshAccessEndpoint,
  SshKeySummary,
  SshTokenSummary,
  SandboxGroupSummary,
  SandboxQuotaSummaryResponse,
  SandboxStateDto,
} from '@corevelos/contract'

import {
  DEFAULT_LIMITS,
  DEFAULT_LOG_LIMIT,
  MAX_VOLUME_MOUNTS_PER_SANDBOX,
  StorageBackendSchema,
  parseRootfsSizeMib,
  type StorageBackend,
} from '@corevelos/contract'

import { HARD_MAX_LIFETIME_METADATA_KEY, OWNER_METADATA_KEY, SUBJECT_METADATA_KEY, PROJECT_METADATA_KEY, noopResourcePolicyHooks, type ResourcePolicyHooks } from '../ports/policy.js'
import { AppError, badRequest, conflict, forbidden, notFound, quotaExceeded, sandboxNotFound, upstreamUnavailable } from '../errors.js'
import { noopProjectResolver, type ProjectResolver } from '../projects/service.js'
import { noopOnboardingTracker, type OnboardingTracker } from '../onboarding/service.js'

import { MemorySandboxTokenStore, type SandboxTokenStore, type SandboxExposureRecord, type SandboxConfiguration } from '../sandboxTokens/store.js'
import { noopAudit, type AuditRecorder } from '../audit/service.js'
import { noopLifecycleEvents, type LifecycleEventPublisher } from '../webhooks/events.js'
import { registerSandboxTrafficToken, unregisterSandboxTrafficToken } from '../sandboxEnvdAuth.js'
import type {
  AttachSandboxVolumeBody,
  CreateSandboxBody,
  CreateSandboxResponse,
  CreateSnapshotBody,
  PreviewUrlsResponse,
  ForkSandboxBody,
  ForkSandboxResponse,
  DeleteSnapshotResponse,
  FileEntry,
  FileExistsResponse,
  CreateSnapshotResponse,
  ListFilesQuery,
  ListFilesResponse,
  ListSandboxesQuery,
  ListSandboxesResponse,
  SandboxActivity,
  SandboxActivityCounts,
  ListProcessesResponse,
  ListSnapshotsQuery,
  ListSnapshotsResponse,
  LogLevel,
  LogsQuery,
  ListTemplatesQuery,
  ListTemplatesResponse,
  MakeDirBody,
  MakeDirResponse,
  MoveFileBody,
  MoveFileResponse,
  KillProcessResponse,
  PauseResponse,
  ProcessOutputResponse,
  ReadFileResponse,
  RefreshBody,
  RemoveFileResponse,
  ResumeBody,
  ResumeResponse,
  RollbackBody,
  RollbackResponse,
  RunCodeBody,
  RunCodeResponse,
  RunCommandBody,
  RunCommandResponse,
  SandboxDetailDto,
  SandboxDto,
  SandboxLogEntry,
  SandboxLogsResponse,
  SandboxRefreshResponse,
  SandboxMetrics,
  SandboxNetworkPolicy,
  SandboxNetworkPolicyView,
  SandboxNetworkState,
  SendStdinBody,
  SendStdinResponse,
  StartCommandResponse,
  TemplateBuildJob,
  TemplateBuildDiagnostics,
  TemplateBuildLogEvent,
  TemplateBuildLogs,
  TemplateBuildLogsQuery,
  TemplateBuildState,
  TemplateBuildStatus,
  TemplateDetail,
  TemplateSummary,
  CreateTemplateBody,
  DeleteTemplateResponse,
  CreateVolumeBody,
  DeleteVolumeResponse,
  ListVolumesResponse,
  Volume,
  VolumeDetail,
  VolumeMountInput,
  WriteFileBody,
  WriteFileResponse,
} from '../schemas.js'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { AuthActor } from '../ports/auth.js'
import type {
  CreateTemplateRequest,
  CubeApiClient,
  CubeMeteringSandboxView,
  CubeSandboxDetail,
  CubeSandboxLogEntry,
  CubeTemplateBuildJob,
  CubeTemplateDetail,
  CubeTemplateSummary,
  TemplateDeleteConflictKind,
} from './cubeApiClient.js'
import { classifyTemplateDeleteConflict } from './cubeApiClient.js'
import type {
  DriverPtyOptions,
  DriverPtySession,
  DriverSandboxInfo,
  SandboxDriver,
} from './sandboxDriver.js'
import {
  probeVerdict,
  withDeadline,
  witnessGuestContact,
  type OrphanSweepResult,
} from './orphanReaper.js'
import {
  MeteringCpuRateTracker,
  buildSandboxMetrics,
  extractMeteringComputeSample,
  meteringEffectiveCpuCores,
  type MeteringMetricsSource,
} from './meteringMetrics.js'
import {
  ANTI_MINING_DENY_TARGETS,
  containsDirectMiningCommand,
  mergeAntiMiningDenyOut,
  SustainedCpuAbuseTracker,
} from './miningGuard.js'
import {
  collectPolicySecrets,
  isEmptyPolicy,
  toPolicyView,
  toUpstreamNetworkRequest,
} from './networkPolicy.js'
import {
  SandboxWarmPool,
  WARM_POOL_EPOCH_METADATA_KEY,
  WARM_POOL_METADATA_KEY,
  WARM_POOL_SYSTEM_METADATA_KEY,
  WARM_POOL_SYSTEM_METADATA_VALUE,
} from './sandboxWarmPool.js'

/**
 * Resolve the default OCI storage backend from `CUBE_DEFAULT_STORAGE_BACKEND`.
 *
 * CubeS3lvol (`backend=s3`) was removed in CubeSandbox v0.9.1, so a stale
 * environment value must fail closed with migration guidance instead of being
 * silently discarded (which would hide the broken setting).
 */
export function defaultStorageBackendFromEnvironment(
  raw: string | undefined,
  explicit?: StorageBackend,
): StorageBackend | undefined {
  const configured = raw?.trim()
  if (!configured) return explicit
  const parsed = StorageBackendSchema.safeParse(configured)
  if (!parsed.success) {
    throw new Error(
      `CUBE_DEFAULT_STORAGE_BACKEND="${configured}" is not supported: CubeS3lvol (backend=s3) ` +
        'was removed in CubeSandbox v0.9.1. Remove the old value; delete legacy s3 templates/snapshots ' +
        'and recreate them on cubestor or jfs.',
    )
  }
  return explicit ?? parsed.data
}

/**
 * Upstream's deprecated `POST /sandboxes/:id/resume` returns 409 `already
 * running` when a concurrent `/connect` (or resume) already won the race. That
 * one conflict is an idempotent success for a caller that asked for a running
 * sandbox; pause-lock/freeze conflicts and 503s must remain errors.
 */
export function isAlreadyRunningResumeConflict(error: unknown): boolean {
  return error instanceof AppError && error.statusCode === 409 && /already running/i.test(error.message)
}

/**
 * Every requested pair must be present and equal. An absent filter matches all.
 *
 * Subset, not equality: a sandbox tagged `{env: ci, run: 42}` matches `?metadata=env=ci`,
 * which is what makes the filter useful for finding a fleet rather than one row.
 */
function matchesMetadata(
  metadata: Record<string, string>,
  filter: Record<string, string> | undefined,
): boolean {
  if (filter === undefined) return true
  for (const [key, value] of Object.entries(filter)) {
    if (metadata[key] !== value) return false
  }
  return true
}

/**
 * The upstream text that identifies a CubeAPI conflict.
 *
 * The client puts the raw upstream message in `details.upstreamMessage` and also
 * in its own error prose; both are included so a predicate still works when it
 * only receives one of them. The raw message is appended first so a
 * client-generated phrase can never shadow it.
 */
function upstreamErrorText(error: unknown): string {
  const parts: string[] = []
  if (error instanceof AppError) {
    const detail = error.details
    if (detail !== null && typeof detail === 'object' && 'upstreamMessage' in detail) {
      const upstream = (detail as { upstreamMessage?: unknown }).upstreamMessage
      if (typeof upstream === 'string' && upstream.length > 0) parts.push(upstream)
    }
  }
  if (error instanceof Error) parts.push(error.message)
  return parts.join(' ')
}

/**
 * Which kind of template/snapshot conflict upstream reported.
 *
 * CubeMaster wraps more than one failure in 409 and the HTTP status alone cannot
 * tell them apart: a live sandbox still booting from the copy-on-write base, a
 * snapshot operation already deleting/creating, or a name that matches multiple
 * snapshots (or both a template alias and a snapshot name). They need different
 * remedies, so the upstream message — the only discriminator CubeAPI provides —
 * is classified once and reused by both delete paths.
 */
function templateDeleteConflictKind(error: unknown): TemplateDeleteConflictKind {
  return classifyTemplateDeleteConflict(upstreamErrorText(error))
}

/**
 * Did upstream refuse a delete because a live sandbox still boots from the
 * template/snapshot?
 *
 * The old fabric answered `130409: template ... still has 1 active runtime ref(s)`.
 * `130409` alone is not matched any more: it is CubeMaster's generic
 * attempt-in-progress code, so a snapshot that is "already deleting" also
 * carries it and must not be reported as a running-sandbox conflict.
 */
function isSnapshotInUse(error: unknown): boolean {
  return templateDeleteConflictKind(error) === 'in-use'
}

/** The client already extracted `Retry-After`; keep it when rewriting a 409. */
function retryAfterOption(error: unknown): { retryAfterSeconds?: number } {
  const retryAfterSeconds = error instanceof AppError ? error.retryAfterSeconds : undefined
  return retryAfterSeconds === undefined ? {} : { retryAfterSeconds }
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

/** Narrow whatever upstream sent for `diagnostics` into the contract's shape. */
function toBuildDiagnostics(raw: unknown): TemplateBuildDiagnostics | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const diagnostics: TemplateBuildDiagnostics = {}
  let seen = false
  if (typeof value.cause === 'string') {
    diagnostics.cause = value.cause
    seen = true
  }
  if (typeof value.phase === 'string') {
    diagnostics.phase = value.phase
    seen = true
  }
  if (typeof value.lastCompletedStep === 'string') {
    diagnostics.lastCompletedStep = value.lastCompletedStep
    seen = true
  }
  if (typeof value.failingStep === 'string') {
    diagnostics.failingStep = value.failingStep
    seen = true
  }
  if (typeof value.budgetMs === 'number' && Number.isInteger(value.budgetMs) && value.budgetMs >= 0) {
    diagnostics.budgetMs = value.budgetMs
    seen = true
  }
  const errors = asStringArray(value.errors)
  if (errors !== undefined) {
    diagnostics.errors = errors
    seen = true
  }
  const stderr = asStringArray(value.stderr)
  if (stderr !== undefined) {
    diagnostics.stderr = stderr
    seen = true
  }
  if (typeof value.hint === 'string') {
    diagnostics.hint = value.hint
    seen = true
  }
  if (typeof value.availability === 'string') {
    diagnostics.availability = value.availability
    seen = true
  }
  return seen ? diagnostics : undefined
}

function toBuildLogEvent(raw: unknown): TemplateBuildLogEvent | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.message !== 'string') return undefined
  const event: TemplateBuildLogEvent = { message: value.message }
  if (typeof value.cursor === 'number' && Number.isInteger(value.cursor) && value.cursor >= 0) {
    event.cursor = value.cursor
  }
  if (typeof value.ts === 'string') event.ts = value.ts
  if (typeof value.component === 'string') event.component = value.component
  if (typeof value.phase === 'string') event.phase = value.phase
  if (typeof value.level === 'string') event.level = value.level
  if (typeof value.nodeID === 'string') event.nodeID = value.nodeID
  if (typeof value.nodeIP === 'string') event.nodeIP = value.nodeIP
  if (typeof value.stream === 'string') event.stream = value.stream
  return event
}

function toBuildLogEvents(raw: unknown): TemplateBuildLogEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw
    .map(toBuildLogEvent)
    .filter((event): event is TemplateBuildLogEvent => event !== undefined)
}

/** The four levels upstream documents. Anything else is not relabelled — see below. */
const LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error'])

/**
 * The guest-agent ports every template this service builds must expose.
 *
 * Measured on the host, not guessed: the deployment's own base template carries
 * `com.exposed_ports = "49983:49999"`, and that colon is a list separator rather
 * than a range — a build asking for the seventeen ports in between came back
 * annotated `49983:49984:…:49999`. So these two are the set, and a template built
 * without them reaches `READY`, boots a sandbox, and then fails every command and
 * file call at the transport because nothing routes to envd.
 */
const ENVD_PORTS = [49983, 49999] as const

/** Stable catalog key for the template whose PTY has had a cold-start race. */
const PI_AGENT_TEMPLATE_ALIAS = 'corevelos-pi-agent'
const PI_AGENT_PTY_READY_MARKER = 'COREVELOS_PI_PTY_READY'
// Octal escapes keep the marker out of the echoed command. Seeing it therefore
// proves the shell received and executed keyboard input, rather than just echoing it.
const PI_AGENT_PTY_PROBE = "printf '\\103\\117\\122\\105\\126\\105\\114\\117\\123\\137\\120\\111\\137\\120\\124\\131\\137\\122\\105\\101\\104\\131\\n'\n"

function retryableSandboxStartupError(error: unknown): boolean {
  return error instanceof AppError && [408, 429, 500, 502, 503, 504].includes(error.statusCode)
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One upstream log line, narrowed to what the wire promises.
 *
 * `level` survives only if it is one of the four documented values. An unrecognised
 * severity is dropped rather than mapped to `info`, because these lines are read when
 * something has already gone wrong and a mislabelled error is worse than an unlabelled
 * one. Empty `fields` is omitted: `{}` and "nothing attached" are the same fact, and
 * one of the two spellings costs the caller a branch.
 */
function redactDiagnosticText(text: string, maxChars: number): string {
  const cleaned = text
    .replaceAll('\0', '')
    .replace(/(?:authorization\s*:\s*(?:(?:bearer|basic|token)\s+)?|(?:bearer|basic)\s+)[^\s"'`;,]+/gi, '[redacted]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/((?:token|password|passwd|secret|api[_-]?key|access[_-]?key)\s*[:=]\s*)[^\s"'`;,&]+/gi, '$1[redacted]')
  return cleaned.length > maxChars ? cleaned.slice(-maxChars) : cleaned
}

function toLogEntry(entry: CubeSandboxLogEntry): SandboxLogEntry {
  const level = entry.level as LogLevel | null | undefined
  const fields = entry.fields ?? undefined
  return {
    timestamp: entry.timestamp,
    message: entry.message,
    ...(level != null && LOG_LEVELS.has(level) ? { level } : {}),
    ...(fields !== undefined && Object.keys(fields).length > 0 ? { fields } : {}),
  }
}

/** Newest first, with the id as a tie-break so equal timestamps still order stably. */
function byNewest(a: SandboxDto, b: SandboxDto): number {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? 1 : -1
  return a.sandboxId < b.sandboxId ? 1 : -1
}

function encodeCursor(last: SandboxDto): string {
  return Buffer.from(`${last.startedAt}|${last.sandboxId}`, 'utf8').toString('base64url')
}

/**
 * Keyset pagination over the caller's own sandboxes, applied here rather than
 * forwarded upstream.
 *
 * Upstream pages over *every* tenant's sandboxes, and this service then
 * intersects that page with its ownership registry — so an upstream page of ten
 * can contain zero rows the caller may see. Cursoring the filtered set is the
 * only spelling where `limit` means what a client assumes it means.
 *
 * Keyset rather than offset because the underlying list mutates constantly:
 * an offset would silently skip a sandbox whenever one above it timed out
 * mid-walk, while a `(startedAt, sandboxId)` cursor cannot.
 */
function paginate(
  all: SandboxDto[],
  limit: number,
  cursor: string | undefined,
): ListSandboxesResponse {
  const sorted = [...all].sort(byNewest)

  let start = 0
  if (cursor !== undefined) {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
    const separator = decoded.lastIndexOf('|')
    if (separator <= 0) {
      throw new AppError(400, 'validation_failed', 'nextToken is not a cursor this service issued.')
    }
    const after: Pick<SandboxDto, 'startedAt' | 'sandboxId'> = {
      startedAt: decoded.slice(0, separator),
      sandboxId: decoded.slice(separator + 1),
    }
    // `findIndex` on the sort key, not on the id: the sandbox the cursor names may
    // itself have been reclaimed since the previous page, and the walk must still
    // resume at the right place instead of restarting from the top.
    start = sorted.findIndex((dto) => byNewest(dto, after as SandboxDto) > 0)
    if (start === -1) return { sandboxes: [] }
  }

  const page = sorted.slice(start, start + limit)
  const response: ListSandboxesResponse = { sandboxes: page }
  if (start + limit < sorted.length && page.length > 0) {
    response.nextToken = encodeCursor(page[page.length - 1]!)
  }
  return response
}

/**
 * The egress policy this process last installed on a sandbox, already redacted.
 *
 * Only the view is kept. The credentials in the submitted policy live as long as
 * the request that carried them and no longer — there is nothing to be gained by
 * holding them, and a registry that did would be a credential store nobody asked
 * for.
 */
interface AppliedNetworkPolicy {
  policy: SandboxNetworkPolicyView
  /** ISO-8601, this process's clock. */
  appliedAt: string
}

/** What we remember about a sandbox between requests. */
interface SandboxRecord {
  sandboxId: string
  ownerSub: string
  /**
   * The creating session's organization, when it had one. Read by exactly one
   * gate — `assertSandboxVisible`, for preview URLs — because a preview
   * credential is a team's, not a person's. `null` is recorded for org-less
   * sessions so an absent field can only mean pre-feature, never "maybe".
   */
  organizationId: string | null
  /**
   * The project this sandbox belongs to. `null` is a pre-feature or foreign
   * sandbox, which every resource gate resolves to its workspace's Default
   * project. Also stamped into Cube metadata (`PROJECT_METADATA_KEY`) so the
   * reconciler can re-attribute it after a restart, when this registry is gone.
   */
  projectId: string | null
  template: string
  createdAt: string
  /** Temporary GitHub source-build VM — excluded from regular active-machine count. */
  isBuilder?: boolean
  /** Temporary customer template-build VM (`corevelos.templateBuild=true`) — serialized by TemplateBuildQueue. */
  isTemplateBuilder?: boolean
  /** Internal Velos Agent runtime VM — counted in the dedicated Velos Agent slot. */
  isVelos?: boolean
  /** Internal Managed PostgreSQL runtime VM — governed by DatabasePolicy rather than sandbox hard TTL. */
  isManagedDatabase?: boolean
  /** True when this sandbox was claimed from the virgin pre-warmed pool (attribution is durable in `sandbox_exposure`). */
  claimedFromWarmPool?: boolean
  /** Policy-enforced hard wall-clock lifetime (seconds) from creation, when bounded. */
  hardMaxLifetimeSeconds?: number
  /** Absent until a policy is applied through this process. See `getNetwork`. */
  network?: AppliedNetworkPolicy
  /**
   * What the create (or the last resume) asked the idle timeout to do.
   *
   * Recorded because CubeAPI reports no lifecycle on any read, so this is the only
   * place the answer exists. Absent means the caller expressed no preference and
   * the deployment's own default applied — which this process did not observe and
   * therefore does not claim to know.
   */
  autoPause?: boolean
  autoResume?: boolean
  /**
   * Port exposure, as the create asked for.
   *
   * Recorded for the same reason as `autoPause` — upstream echoes no exposure on
   * any read — with one difference: the durable token store is the *authoritative*
   * copy (it survives a restart), and this field is the in-process view. Absent
   * means pre-feature or foreign, which the store resolves as public by
   * construction; the registry alone must never be read as an exposure answer
   * after a restart.
   */
  exposure?: 'public' | 'restricted'
  /**
   * When a guest call to this sandbox first succeeded, and when one last did.
   *
   * The distinction the orphan reaper turns on: `firstGuestContactAt` being absent is
   * the only state in which its meters may be voided, because it is the only state in
   * which the customer provably never got anything. Both are stamped by the witness
   * around the driver, so every guest method is covered without any of them saying so.
   */
  firstGuestContactAt?: string
  lastGuestContactAt?: string
  /**
   * The lifetime, in seconds, this sandbox was last given.
   *
   * Upstream reports `endAt` — the projected *instant* — on every read, and the
   * configured duration on none of them (`timeout` appears only on request bodies:
   * `NewSandbox`, `ResumedSandbox`, `SetTimeoutRequest`). So this is the only place
   * the answer to "how long was it asked for?" exists, which is what lets a bare
   * refresh reset the clock without the caller having to remember its own TTL.
   *
   * Kept current by create, resume, `setSandboxTimeout` and refresh, so it means
   * *last applied* rather than *chosen at create*.
   */
  timeoutSeconds?: number
  /** Last known lifecycle state (used to separate active running slots from paused workspaces). */
  state?: SandboxStateDto
  /** User-supplied neutral key-value metadata (e.g. run_id, tenant_id). */
  metadata?: Record<string, string>
  /** ISO timestamp when this sandbox transitioned to paused (for Phase 2 idle TTL reclaim). */
  pausedAt?: string
  /** Optional inactivity auto-pause threshold in seconds. */
  idleTimeoutSeconds?: number
  /** Optional idle auto-delete TTL in seconds once paused. */
  pausedTtlSeconds?: number
  /** ISO timestamp of the last recorded exec/PTY/files/preview activity. */
  lastActivityAt?: string
  /** Measured wake latency in ms of the most recent transparent auto-wake/resume. */
  lastWakeLatencyMs?: number
}

const BUILDER_METADATA_KEY = 'corevelos.builder'

const RESERVED_INTERNAL_METADATA_KEYS = new Set([
  OWNER_METADATA_KEY,
  SUBJECT_METADATA_KEY,
  PROJECT_METADATA_KEY,
  HARD_MAX_LIFETIME_METADATA_KEY,
  BUILDER_METADATA_KEY,
  'corevelos.canary',
  'corevelos.internal',
  'corevelos.system',
  'corevelos.probe',
  'host-mount',
  'plugin-volume-mounts',
  'plugin-volume-sources',
  'cube.template.build',
  'corevelosHostedRelease',
  'corevelosHostedReplacement',
  'velos.conversation',
  'X-Caller',
])

const ALLOWED_CUSTOMER_COREVELOS_METADATA_KEYS = new Set(['corevelos.templateBuild'])

function assertNoReservedMetadata(metadata: Record<string, string> | undefined): void {
  if (!metadata) return
  for (const key of Object.keys(metadata)) {
    if (
      RESERVED_INTERNAL_METADATA_KEYS.has(key) ||
      ((key.startsWith('corevelos.') || key.startsWith('corevelos_') || key.startsWith('cube.')) &&
        !ALLOWED_CUSTOMER_COREVELOS_METADATA_KEYS.has(key))
    ) {
      throw badRequest(`Metadata key "${key}" is reserved by the platform.`)
    }
  }
}

function parseHardMaxFromMetadata(metadata: Record<string, string> | undefined): number | undefined {
  const raw = metadata?.[HARD_MAX_LIFETIME_METADATA_KEY]
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

function formatPolicyLifetime(seconds: number): string {
  if (seconds % 3_600 === 0) {
    const hours = seconds / 3_600
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  }
  return `${seconds}s`
}

const TEMPLATE_SPEC_CACHE_TTL_MS = 30_000
const BULK_KILL_CONCURRENCY = 25
/** Pause/resume/delete batches stay smaller: each item is a heavier lifecycle op. */
const BULK_ACTION_CONCURRENCY = 10

function isInternalMetadataKey(key: string): boolean {
  return (
    key.startsWith('corevelos.') ||
    key.startsWith('cube.') ||
    key === 'host-mount' ||
    key === 'plugin-volume-mounts' ||
    key === 'plugin-volume-sources' ||
    key === 'X-Caller' ||
    key === 'corevelosHostedRelease' ||
    key === 'corevelosHostedReplacement' ||
    key === 'velos.conversation'
  )
}

function extractUserMetadata(metadata: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!metadata) return undefined
  const out: Record<string, string> = {}
  let hasAny = false
  for (const [k, v] of Object.entries(metadata)) {
    if (isInternalMetadataKey(k)) continue
    out[k] = v
    hasAny = true
  }
  return hasAny ? out : undefined
}

/** Sandboxes settled per sweep. Keeps one pass bounded on a large broken fleet. */
const ORPHAN_SWEEP_BATCH = 25

/** Ceiling on each upstream or guest call a sweep makes. */
const PROBE_TIMEOUT_MS = 15_000
/**
 * Grace after a finite sandbox deadline before the idle sweeper enforces it.
 * Cubelet normally reports the idle candidate and CubeMaster pauses/kills the
 * VM. This fallback only fires when that lifecycle path failed (for example a
 * pause snapshot that hit ENOSPC and left a terminal FAILED binding), which
 * otherwise leaves the VM running indefinitely.
 */
const TIMEOUT_ENFORCEMENT_GRACE_MS = 15 * 60_000
/** Max lifetime (seconds) for bounded temporary template-build VMs (matches hosted source builds: 20 min). */
const TEMPLATE_BUILD_MAX_SECONDS = 20 * 60
/** Build disk headroom (MiB) passed to StartAdmission for template-build VMs (matches hosted source builds: 10 GiB). */
const TEMPLATE_BUILD_STORAGE_MIB = 10 * 1024

/** Optional low-cardinality SSH access metrics sink (OTel in production). Telemetry faults are swallowed. */
export interface SshAccessMetricsRecorder {
  increment(name: string, by?: number, attributes?: Record<string, string | number | boolean>): void
  gauge?(name: string, value: number, attributes?: Record<string, string | number | boolean>): void
}

export interface CubeSandboxServiceOptions {
  captureTemplate?: TemplateCapture
  /** Max concurrent disposable template-build VMs across the node (default 1, matching hosted source builds). */
  templateMaxConcurrentBuilds?: number
  /** Max time (ms) a template-build VM create waits in the build queue before returning 429 (default 15_000). */
  templateBuildQueueWaitMs?: number
  /** Automatic guest-agent (envd) injector for standard public Docker/OCI images (e.g. SWE-bench). */
  ociGuestAgentInjector?: OciGuestAgentInjector
  /** Optional lightweight per-tenant (`metadata.tenant_id`) quota & attribution policy. */
  tenantQuotas?: TenantPolicyHooks
  /** Default auto-delete TTL in seconds for abandoned paused sandboxes (0 disables). */
  defaultPausedTtlSeconds?: number
  /** Operator-only unmetered native builds. Never enabled for funded customer APIs. */
  nativeTemplateBuilds?: boolean
  driver: SandboxDriver
  cubeApi: CubeApiClient
  logger: FastifyBaseLogger
  defaultTemplate?: string
  defaultVolumeDriver?: string
  allowedVolumeDrivers?: readonly string[]
  /**
   * Optional default CoW storage backend applied to new OCI template builds when
   * the caller omits `backend` (e.g. `cubestor` for local-SSD + object-storage
   * overlay, or `jfs` for direct JuiceFS). Falls back to
   * `CUBE_DEFAULT_STORAGE_BACKEND` env var when unset.
   */
  defaultStorageBackend?: StorageBackend
  storageStore?: StorageResourceStore
  catalogVolumeService?: (volumeId: string) => Promise<string | undefined>
  templateStore?: TemplateStore
  templateReadiness?: (detail: CubeTemplateDetail) => Promise<boolean>
  startAdmission?: SandboxStartAdmission
  warmPool?: SandboxWarmPool
  miningPoolBlockEnabled?: boolean
  internalTemplate?: string
  defaultSandboxTimeoutSeconds?: number
  /** Disposition applied when a create says none — pause, by platform default. */
  defaultAutoPause?: boolean
  maxSandboxTimeoutSeconds?: number
  maxSandboxesPerUser?: number
  maxFileReadBytes?: number
  /** Ceiling for a binary download, distinct from the text read ceiling above. */
  maxDownloadBytes?: number
  killOnShutdown?: boolean
  /** How long a sandbox may go without a successful guest call before it is probed. */
  orphanGraceSeconds?: number
  /** Resource policy & metering hooks. Omitted means noop (OSS / isolated tests). */
  billing?: ResourcePolicyHooks
  /**
   * The project a create attributes to. Omitted means the noop resolver, which
   * resolves every create to `null` (pre-feature attribution) — how an isolated
   * construction with no project catalog wired stays constructible. Production
   * passes the single `ProjectService`, so a create lands in the caller's Default
   * project (or the one they named) and the id is stamped into Cube metadata.
   */
  projectResolver?: ProjectResolver
  /**
   * Durable exposure/token records. Defaults to an in-memory store so an
   * isolated construction (tests, one-shot scripts) never touches the
   * deployment's database; the production wiring passes the single
   * `PgSandboxTokenStore` the services plugin built — the same instance whose
   * boot-time `all()` hydrated the envd-lane registry. A different instance
   * would mean tokens persisted here but never injected there.
   */
  tokenStore?: SandboxTokenStore
  /**
   * Lifecycle-event publishing (webhooks). Omitted means no publisher, which is
   * the same constructible-without posture `billing` takes: every emission site
   * is fire-and-forget and the default no-ops.
   */
  events?: LifecycleEventPublisher
  /**
   * The audit log. Recording is post-success and never-throwing by the port's
   * contract — same posture as `events`: an audit fault degrades the trail,
   * never a sandbox operation.
   */
  audit?: AuditRecorder
  /**
   * Per-user Quickstart onboarding activation latch. Fire-and-forget and
   * never-throwing, like `audit`: creating or forking a non-builder VM
   * permanently graduates the user out of automatic Quickstart.
   */
  onboarding?: OnboardingTracker
  /** Fallback preview domain when live sandbox info omits it (defaults to `localhost:3000`). */
  e2bDomain?: string
  /** HMAC signing secret for `cvp_...` preview tokens and `cvs_...` scoped browser tokens. */
  apiKeyPepper?: string
  /** Optional public API URL base for minted preview URLs. */
  publicApiUrl?: string
  /** Optional dedicated preview origin URL (overrides `publicApiUrl` for minted preview URLs). */
  previewPublicUrl?: string
  /**
   * Durable SSH token/key grants. Defaults to an in-memory store so isolated
   * constructions stay self-contained; production passes a Postgres store.
   */
  sshAccessStore?: SshAccessStore
  /** Direct SSH-over-WebSocket endpoint configuration (the only SSH access path). */
  sshAccess?: SshAccessServiceConfig
  /** Optional metrics recorder for SSH grant/session/auth lifecycle counts and gauges. */
  sshMetrics?: SshAccessMetricsRecorder
}

function sshShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** Authorized_keys comment marker tying one direct SSH grant to its key line. */
function sshAccessMarker(grantId: string): string {
  return `corevelos-ssh:${grantId}`
}

/**
 * Guest home for the configured SSH login account. `root` keeps `/root`; any
 * other account is created with `useradd -m` under `/home/<username>`.
 */
function sshGuestHome(username: string): string {
  return username === 'root' ? '/root' : `/home/${username}`
}

/** Ownership lines for non-root guest SSH files; empty for root (preserves root commands verbatim). */
function sshGuestOwnership(username: string, home: string): string[] {
  if (username === 'root') return []
  return [`chown ${username}:${username} ${home}/.ssh ${home}/.ssh/authorized_keys`]
}

/** OpenSSH `expiry-time` option timestamp: UTC `YYYYMMDDHHMMSS`. */
function sshAuthorizedKeysExpiry(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
}

/** Canonical OpenSSH public key (`type base64`) for a generated keypair. */
function sshCanonicalPublicKey(keyPair: SshEd25519KeyPair): string {
  return `ssh-ed25519 ${keyPair.publicKeyBlob.toString('base64')}`
}

/** One authorized_keys line: optional expiry option, canonical key, grant marker. */
function sshAuthorizedKeyLine(publicKey: string, grantId: string, expiresAt: number | null): string {
  const expiry = expiresAt === null ? '' : `expiry-time="${sshAuthorizedKeysExpiry(expiresAt)}" `
  return `${expiry}${publicKey} ${sshAccessMarker(grantId)}`
}

/**
 * Idempotently authorize one key line in the login account's authorized_keys.
 *
 * Any prior line carrying the same grant marker is dropped first, so a retry
 * never leaves a stale duplicate; unrelated lines are preserved. `grep` exit
 * code 1 means "no line matched" and is not an error; any higher status aborts
 * the shell before the file is rewritten.
 */
function sshAuthorizedKeysAddCommand(line: string, marker: string, username = 'root'): string {
  const quotedLine = sshShellQuote(line)
  const quotedMarker = sshShellQuote(marker)
  const home = sshGuestHome(username)
  return [
    'set -e',
    'umask 077',
    `mkdir -p ${home}/.ssh`,
    `chmod 700 ${home}/.ssh`,
    `touch ${home}/.ssh/authorized_keys`,
    `chmod 600 ${home}/.ssh/authorized_keys`,
    ...sshGuestOwnership(username, home),
    `status=0; grep -vF -e ${quotedMarker} ${home}/.ssh/authorized_keys > ${home}/.ssh/authorized_keys.tmp || status=$?`,
    `if [ "$status" -gt 1 ]; then rm -f ${home}/.ssh/authorized_keys.tmp; exit "$status"; fi`,
    `cat ${home}/.ssh/authorized_keys.tmp > ${home}/.ssh/authorized_keys`,
    `rm -f ${home}/.ssh/authorized_keys.tmp`,
    `printf '%s\\n' ${quotedLine} >> ${home}/.ssh/authorized_keys`,
  ].join('\n')
}

/** Remove every authorized_keys line matching one of `markers`, preserving unrelated lines. */
function sshAuthorizedKeysRemoveMarkersCommand(markers: readonly string[], username = 'root'): string {
  const patterns = markers.map((marker) => `-e ${sshShellQuote(marker)}`).join(' ')
  const home = sshGuestHome(username)
  return [
    'set -e',
    'umask 077',
    `if [ -f ${home}/.ssh/authorized_keys ]; then`,
    '  status=0',
    `  grep -vF ${patterns} ${home}/.ssh/authorized_keys > ${home}/.ssh/authorized_keys.tmp || status=$?`,
    `  if [ "$status" -gt 1 ]; then rm -f ${home}/.ssh/authorized_keys.tmp; exit "$status"; fi`,
    `  cat ${home}/.ssh/authorized_keys.tmp > ${home}/.ssh/authorized_keys`,
    `  rm -f ${home}/.ssh/authorized_keys.tmp`,
    ...sshGuestOwnership(username, home).map((line) => `  ${line}`),
    'fi',
  ].join('\n')
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  )
}

/**
 * Terminates active SSH sessions inside the guest while leaving the listener
 * sshd running. Authenticated session processes carry `sshd: user@tty` or
 * `sshd: user@notty`; each connection also has a privilege-separated monitor
 * (`sshd: user [priv]`) and the listener carries `[listener]` on its cmdline.
 * All session, monitor and descendant processes are signalled, but the reported
 * count is authenticated session processes only (one per connection), so the
 * session-termination metric/audit count is not inflated by monitors or shells.
 */
export function sshTerminateActiveSessionsCommand(procRoot = '/proc'): string {
  return [
    '# corevelos-ssh-terminate',
    'list=""',
    'sessions=0',
    `for p in ${procRoot}/[0-9]*; do`,
    `  pid=\${p#${procRoot}/}`,
    '  cmd=$(tr "\\000" " " < "$p/cmdline" 2>/dev/null || true)',
    '  case "$cmd" in',
    '    "sshd: "*"[listener]"*) ;;',
    '    "sshd: "*"@"*) sessions=$((sessions+1)); list="$list $pid" ;;',
    '    "sshd: "*) list="$list $pid" ;;',
    '  esac',
    'done',
    'changed=1',
    'while [ "$changed" = "1" ]; do',
    '  changed=0',
    `  for p in ${procRoot}/[0-9]*; do`,
    `    pid=\${p#${procRoot}/}`,
    '    case " $list " in *" $pid "*) continue ;; esac',
    '    stat=$(cat "$p/stat" 2>/dev/null || true)',
    '    rest=${stat##*) }',
    '    set -- $rest',
    '    ppid=${2:-0}',
    '    case " $list " in',
    '      *" $ppid "*) list="$list $pid"; changed=1 ;;',
    '    esac',
    '  done',
    'done',
    'for pid in $list; do',
    '  kill "$pid" 2>/dev/null || true',
    'done',
    '# Give managed processes a short grace period, then force-kill any session',
    '# that ignored SIGTERM so revocation cannot be defeated by trapping TERM.',
    'sleep 0.2',
    'for pid in $list; do',
    '  kill -9 "$pid" 2>/dev/null || true',
    'done',
    `printf 'COREVELOS_SSH_TERMINATED=%s\\n' "$sessions"`,
  ].join('\n')
}

/**
 * Removes SSH trust material from a build sandbox before its rootfs is
 * committed as a template: authorized_keys for root and managed home
 * accounts, sandbox-bound host-key/non-root markers, the non-root sudoers
 * grant and hardening snippet, and the previously rotated host keys (fresh
 * build-time keys are generated when OpenSSH is present). Active sessions are
 * terminated separately. Templates captured with this scrub cannot carry a
 * source sandbox's authorized keys, sudoers, markers, or rotated host identity
 * into clones. Non-SSH images are left valid and still capture cleanly.
 */
export function sshTemplateScrubCommand(): string {
  return [
    '# corevelos-ssh-template-scrub',
    'set -eu',
    'rm -f /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys',
    'rm -f /etc/ssh/.corevelos-hostkey-v1 /etc/ssh/.corevelos-nonroot-user-v1',
    'rm -f /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
    'rm -f /etc/sudoers.d/90-corevelos',
    '# Remove the explicit Include line added for images whose sshd_config had no',
    '# sshd_config.d Include, so a dangling Include cannot break sshd after scrub.',
    'if [ -f /etc/ssh/sshd_config ]; then',
    '  grep -vE "^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/99-corevelos-nonroot\\.conf[[:space:]]*$" /etc/ssh/sshd_config > /etc/ssh/sshd_config.tmp || true',
    '  cat /etc/ssh/sshd_config.tmp > /etc/ssh/sshd_config',
    '  rm -f /etc/ssh/sshd_config.tmp',
    'fi',
    'rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub',
    'if [ -x /usr/bin/ssh-keygen ]; then /usr/bin/ssh-keygen -A >/dev/null; fi',
    'if [ -x /usr/sbin/sshd ]; then /usr/sbin/sshd -t; fi',
    'echo COREVELOS_SSH_TEMPLATE_SCRUBBED=1',
  ].join('\n')
}

/**
 * Rotate the template's shared host key once per sandbox and print the new
 * ed25519 public key. The marker lives in the sandbox rootfs, so sandboxes
 * cloned from the same template start without it and each get a unique host
 * key on their first SSH grant; pause/resume keeps the marker and the key.
 * The marker records the sandbox id: a marker copied from another sandbox
 * (for example by a template capture) does not match and forces rotation.
 * The old sshd is only replaced after new keys validate, and the command waits
 * for loopback:22 to listen again before returning the public key.
 */
export function sshHostKeyEnsureCommand(sandboxId: string): string {
  return [
    '# corevelos-ssh-hostkey',
    'set -e',
    'umask 077',
    'MARK=/etc/ssh/.corevelos-hostkey-v1',
    `SANDBOX_ID=${sshShellQuote(sandboxId)}`,
    'rotated=0',
    'if [ ! -f "$MARK" ] || [ "$(cat "$MARK" 2>/dev/null || true)" != "$SANDBOX_ID" ]; then',
    '  rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub',
    '  /usr/bin/ssh-keygen -A >/dev/null',
    '  /usr/sbin/sshd -t',
    '  for p in /proc/[0-9]*; do',
    '    pid=${p#/proc/}',
    '    [ "$pid" = "$$" ] && continue',
    '    [ "$(cat "$p/comm" 2>/dev/null || true)" = "sshd" ] || continue',
    '    kill "$pid" 2>/dev/null || true',
    '  done',
    '  i=0',
    '  while [ "$i" -lt 30 ] && grep -qiE ":0016 [0-9A-F]+:[0-9A-F]+ 0A " /proc/net/tcp /proc/net/tcp6 2>/dev/null; do sleep 0.1; i=$((i+1)); done',
    '  setsid /usr/sbin/sshd -D -e >/var/log/corevelos-sshd.log 2>&1 </dev/null &',
    '  i=0; ok=0',
    '  while [ "$i" -lt 50 ]; do',
    '    if grep -qiE ":0016 [0-9A-F]+:[0-9A-F]+ 0A " /proc/net/tcp /proc/net/tcp6 2>/dev/null; then ok=1; break; fi',
    '    sleep 0.1; i=$((i+1))',
    '  done',
    '  [ "$ok" = "1" ]',
    `  printf '%s\\n' "$SANDBOX_ID" > "$MARK"`,
    '  rotated=1',
    'fi',
    `printf 'COREVELOS_SSH_HOSTKEY_ROTATED=%s\\n' "$rotated"`,
    'cat /etc/ssh/ssh_host_ed25519_key.pub',
  ].join('\n')
}

/**
 * Provision the non-root login account once per sandbox on its first direct
 * SSH grant, without rebuilding templates:
 * - creates `<username>` with `useradd -m`, installs `sudo` through the
 *   template's package manager when missing (Base images ship without sudo),
 *   unlocks the account with a `*` (no valid password, not `!`-locked, so
 *   OpenSSH with `UsePAM no` does not reject publickey logins as "account is
 *   locked"), and grants passwordless sudo (`/etc/sudoers.d/90-corevelos`);
 * - creates `/home/<username>/.ssh/authorized_keys` and migrates any existing
 *   `/root/.ssh/authorized_keys` lines (pre-rollout root grants keep working
 *   under the new account);
 * - rewrites active `PermitRootLogin` settings to `no`, applies conservative
 *   auth-failure hardening (`MaxAuthTries 3`, `LoginGraceTime 20`,
 *   `MaxStartups 10:30:60`) where unset, validates with `sshd -t`, and
 *   restarts the listener with the validated config (existing sessions are
 *   not killed here; fresh sandboxes are restarted again by host-key rotation).
 * Prints `COREVELOS_SSH_USER=1` when provisioning ran, `=0` when the marker
 * and account were already present.
 */
export function sshNonRootUserEnsureCommand(username: string, sandboxId: string): string {
  const home = sshGuestHome(username)
  return [
    '# corevelos-ssh-user-ensure',
    'set -eu',
    'umask 022',
    `USER=${sshShellQuote(username)}`,
    `HOME_DIR=${sshShellQuote(home)}`,
    'MARK=/etc/ssh/.corevelos-nonroot-user-v1',
    `SANDBOX_ID=${sshShellQuote(sandboxId)}`,
    'MARK_VALUE="$USER:$SANDBOX_ID"',
    'OLD_MARK="$(cat "$MARK" 2>/dev/null || true)"',
    '# OpenSSH with UsePAM no rejects a `!`-locked shadow account even for',
    '# publickey auth; `*` means no valid password and lets publickey proceed.',
    'unlock_ssh_user() {',
    '  if command -v usermod >/dev/null 2>&1; then',
    `    usermod -p '*' "$USER" >/dev/null 2>&1 || sed -i -E "s/^$USER:[^:]*:/$USER:*:/" /etc/shadow`,
    '  else',
    `    sed -i -E "s/^$USER:[^:]*:/$USER:*:/" /etc/shadow`,
    '  fi',
    '}',
    'if [ -f "$MARK" ] && [ "$(cat "$MARK" 2>/dev/null || true)" = "$MARK_VALUE" ] && id -u "$USER" >/dev/null 2>&1; then',
    '  unlock_ssh_user',
    '  echo COREVELOS_SSH_USER=0',
    '  exit 0',
    'fi',
    'if ! id -u "$USER" >/dev/null 2>&1; then',
    '  if command -v useradd >/dev/null 2>&1; then',
    '    useradd -m -U -d "$HOME_DIR" -s /bin/bash "$USER" >/dev/null 2>&1 || useradd -m -d "$HOME_DIR" -s /bin/bash "$USER"',
    '  else',
    '    echo "corevelos: useradd is unavailable; cannot provision the SSH user" >&2',
    '    exit 1',
    '  fi',
    'fi',
    'unlock_ssh_user',
    'if ! command -v sudo >/dev/null 2>&1; then',
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    DEBIAN_FRONTEND=noninteractive apt-get update -qq',
    '    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo',
    '  elif command -v apt >/dev/null 2>&1; then',
    '    DEBIAN_FRONTEND=noninteractive apt update -qq',
    '    DEBIAN_FRONTEND=noninteractive apt install -y -qq --no-install-recommends sudo',
    '  else',
    '    echo "corevelos: sudo is missing and apt is unavailable" >&2',
    '    exit 1',
    '  fi',
    'fi',
    'mkdir -p /etc/sudoers.d',
    `printf '%s ALL=(ALL) NOPASSWD:ALL\\n' "$USER" > /etc/sudoers.d/90-corevelos`,
    'chmod 440 /etc/sudoers.d/90-corevelos',
    'if command -v visudo >/dev/null 2>&1; then visudo -cf /etc/sudoers.d/90-corevelos >/dev/null; fi',
    `install -d -m 700 -o "$USER" -g "$USER" ${home}/.ssh`,
    `AK=${home}/.ssh/authorized_keys`,
    'touch "$AK"',
    'chmod 600 "$AK"',
    'chown "$USER:$USER" "$AK"',
    '# Migrate existing root grants so pre-rollout keys keep working as the new account.',
    'if [ -f /root/.ssh/authorized_keys ]; then',
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    [ -n "$line" ] || continue',
    `    grep -qxF "$line" "$AK" || printf '%s\\n' "$line" >> "$AK"`,
    '  done < /root/.ssh/authorized_keys',
    '  chown "$USER:$USER" "$AK"',
    `  grep -vF 'corevelos-ssh:' /root/.ssh/authorized_keys > /root/.ssh/authorized_keys.tmp || true`,
    '  cat /root/.ssh/authorized_keys.tmp > /root/.ssh/authorized_keys',
    '  rm -f /root/.ssh/authorized_keys.tmp',
    'fi',
    '# Disable root login for new SSH sessions; first-value-wins means active lines are rewritten in place.',
    'found=0',
    'for f in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; do',
    '  [ -f "$f" ] || continue',
    `  if grep -qE '^[[:space:]]*PermitRootLogin[[:space:]]' "$f"; then`,
    `    sed -i -E 's/^[[:space:]]*PermitRootLogin[[:space:]].*/PermitRootLogin no/' "$f"`,
    '    found=1',
    '  fi',
    'done',
    'mkdir -p /etc/ssh/sshd_config.d',
    'if [ "$found" = "0" ]; then',
    `  printf 'PermitRootLogin no\\n' >> /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf`,
    'fi',
    '# Conservative auth-failure hardening (rate limits) where the image sets no explicit value.',
    'replace_setting() {',
    '  key="$1"; val="$2"; replaced=0',
    '  for f in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; do',
    '    [ -f "$f" ] || continue',
    `    if grep -qE "^[[:space:]]*\${key}[[:space:]]" "$f"; then`,
    `      sed -i -E "s/^[[:space:]]*\${key}[[:space:]].*/\${key} \${val}/" "$f"`,
    '      replaced=1',
    '    fi',
    '  done',
    `  if [ "$replaced" = "0" ]; then printf '%s %s\\n' "$key" "$val" >> /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf; fi`,
    '}',
    'replace_setting MaxAuthTries 3',
    'replace_setting LoginGraceTime 20',
    'replace_setting MaxStartups 10:30:60',
    '# Some committed/external templates ship a standalone sshd_config without an',
    '# Include for sshd_config.d; appended 99-* settings would be ignored and the',
    '# effective-config assertion below would fail. Prepend an explicit Include of',
    '# our snippet (first-value-wins) so hardening actually applies; template scrub',
    '# removes this line together with the snippet.',
    'touch /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
    `if ! grep -qE '^[[:space:]]*Include[[:space:]]+.*sshd_config\\.d' /etc/ssh/sshd_config; then`,
    '  tmp=$(mktemp)',
    '  { printf "Include /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf\\n"; cat /etc/ssh/sshd_config; } > "$tmp"',
    '  cat "$tmp" > /etc/ssh/sshd_config',
    '  rm -f "$tmp"',
    'fi',
    '/usr/sbin/sshd -t',
    '# Assert the effective configuration actually applied; images without an Include for',
    '# sshd_config.d (or with conflicting earlier values) must not report hardened success.',
    'effective=$(/usr/sbin/sshd -T 2>/dev/null || true)',
    'printf "%s\\n" "$effective" | grep -qx "permitrootlogin no"',
    'printf "%s\\n" "$effective" | grep -qx "maxauthtries 3"',
    'printf "%s\\n" "$effective" | grep -qx "logingracetime 20"',
    'printf "%s\\n" "$effective" | grep -qx "maxstartups 10:30:60"',
    '# Restart only the listener; existing authenticated sessions survive until revoked.',
    'for p in /proc/[0-9]*; do',
    '  pid=${p#/proc/}',
    '  [ "$pid" = "$$" ] && continue',
    '  cmd=$(tr "\\000" " " < "$p/cmdline" 2>/dev/null || true)',
    '  case "$cmd" in',
    '    *"[listener]"*) kill "$pid" 2>/dev/null || true ;;',
    '  esac',
    'done',
    'i=0',
    'while [ "$i" -lt 30 ] && grep -qiE ":0016 [0-9A-F]+:[0-9A-F]+ 0A " /proc/net/tcp /proc/net/tcp6 2>/dev/null; do sleep 0.1; i=$((i+1)); done',
    'setsid /usr/sbin/sshd -D -e >>/var/log/corevelos-sshd.log 2>&1 </dev/null &',
    'i=0; ok=0',
    'while [ "$i" -lt 50 ]; do',
    '  if grep -qiE ":0016 [0-9A-F]+:[0-9A-F]+ 0A " /proc/net/tcp /proc/net/tcp6 2>/dev/null; then ok=1; break; fi',
    '  sleep 0.1; i=$((i+1))',
    'done',
    '[ "$ok" = "1" ]',
    '# Retire a previously managed /home account when SSH_ACCESS_USERNAME changed:',
    '# remove its platform key lines, lock it, and report the retired account.',
    'OLD_USER="${OLD_MARK%%:*}"',
    'if [ -n "$OLD_USER" ] && [ "$OLD_USER" != "$USER" ] && [ "$OLD_USER" != "root" ] && printf "%s" "$OLD_USER" | grep -qE "^[a-z_][a-z0-9_-]{0,31}$" && id -u "$OLD_USER" >/dev/null 2>&1; then',
    '  OLD_HOME=$(getent passwd "$OLD_USER" 2>/dev/null | cut -d: -f6 || true)',
    '  [ -n "$OLD_HOME" ] || OLD_HOME="/home/$OLD_USER"',
    '  case "$OLD_HOME" in',
    '    /home/*)',
    '      if [ -f "$OLD_HOME/.ssh/authorized_keys" ]; then',
    `        grep -vF 'corevelos-ssh:' "$OLD_HOME/.ssh/authorized_keys" > "$OLD_HOME/.ssh/authorized_keys.tmp" || true`,
    '        cat "$OLD_HOME/.ssh/authorized_keys.tmp" > "$OLD_HOME/.ssh/authorized_keys"',
    '        rm -f "$OLD_HOME/.ssh/authorized_keys.tmp"',
    '        chown "$OLD_USER:$OLD_USER" "$OLD_HOME/.ssh/authorized_keys" 2>/dev/null || true',
    '        chmod 600 "$OLD_HOME/.ssh/authorized_keys" 2>/dev/null || true',
    '      fi',
    '      usermod -L "$OLD_USER" >/dev/null 2>&1 || true',
    '      echo "COREVELOS_SSH_RETIRED_USER=$OLD_USER"',
    '      ;;',
    '  esac',
    'fi',
    `printf '%s\\n' "$MARK_VALUE" > "$MARK"`,
    'echo COREVELOS_SSH_USER=1',
  ].join('\n')
}

/**
 * Read-only guest SSH audit snapshot: active authenticated-session count from
 * `/proc` and the tail of the guest sshd auth log (`-e` output). A live
 * connection has both a privilege-separated monitor (`sshd: user [priv]`) and
 * an authenticated session process (`sshd: user@tty`/`user@notty`); only the
 * latter is counted, so one connection reports one active session. No secrets
 * are read; the log contains usernames, key fingerprints and the sshd-observed
 * source address (loopback in the default direct-WSS topology).
 */
export function sshAuditCommand(nonce: string, procRoot = '/proc'): string {
  return [
    '# corevelos-ssh-audit',
    'set -eu',
    'active=0',
    `for p in ${procRoot}/[0-9]*; do`,
    `  pid=\${p#${procRoot}/}`,
    '  [ "$pid" = "$$" ] && continue',
    '  cmd=$(tr "\\000" " " < "$p/cmdline" 2>/dev/null || true)',
    '  case "$cmd" in',
    '    "sshd: "*"[listener]"*) ;;',
    '    "sshd: "*"@"*) active=$((active+1)) ;;',
    '  esac',
    'done',
    `printf 'COREVELOS_SSH_ACTIVE=%s\\n' "$active"`,
    'for f in /var/log/corevelos-sshd.log /var/log/sshd.log; do',
    '  if [ -f "$f" ]; then',
    `    printf 'COREVELOS_SSH_LOG=1\\n'`,
    `    printf 'COREVELOS_SSH_LOG_BEGIN=${nonce}\\n'`,
    '    tail -n 300 "$f"',
    `    printf '\\nCOREVELOS_SSH_LOG_END=${nonce}\\n'`,
    '    exit 0',
    '  fi',
    'done',
    `echo 'COREVELOS_SSH_LOG=0'`,
  ].join('\n')
}

/** One parsed SSH authentication event from the guest sshd log. */
export interface SshAuthEvent {
  event: 'accepted' | 'failed'
  user: string | null
  fingerprint: string | null
  source: string | null
  reason: string | null
}

export interface SshAccessAuditSnapshot {
  activeSessions: number
  logAvailable: boolean
  accepted: number
  failed: number
  recent: SshAuthEvent[]
}

const SSH_AUDIT_RECENT_LIMIT = 20
const SSH_AUDIT_FIELD_LIMITS = { user: 128, fingerprint: 128, source: 64, reason: 64 } as const

/** Strip control characters and bound untrusted guest-log fields before returning them. */
function cleanSshAuditField(value: string | undefined, max: number): string | null {
  const cleaned = (value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').slice(0, max)
  return cleaned.length === 0 ? null : cleaned
}

/** Parse `sshAuditCommand` output. `Invalid user` lines are folded into the matching `Failed ...` attempt. */
export function parseSshAccessAudit(stdout: string, nonce?: string): SshAccessAuditSnapshot {
  const active = /^COREVELOS_SSH_ACTIVE=(\d+)$/m.exec(stdout)
  const activeSessions = active === null ? 0 : Number(active[1])
  const rawLines = stdout.split(/\r?\n/)
  let lines: string[]
  let logAvailable: boolean
  if (nonce === undefined) {
    const marker = rawLines.indexOf('COREVELOS_SSH_LOG=1')
    logAvailable = marker >= 0
    lines = logAvailable ? rawLines.slice(marker + 1) : []
  } else {
    const begin = rawLines.indexOf(`COREVELOS_SSH_LOG_BEGIN=${nonce}`)
    const end = begin >= 0 ? rawLines.indexOf(`COREVELOS_SSH_LOG_END=${nonce}`, begin + 1) : -1
    logAvailable = begin >= 0 && end > begin
    lines = logAvailable ? rawLines.slice(begin + 1, end) : []
  }
  if (!logAvailable) return { activeSessions, logAvailable, accepted: 0, failed: 0, recent: [] }
  const endMarker = nonce === undefined ? 'COREVELOS_SSH_LOG_END' : `COREVELOS_SSH_LOG_END=${nonce}`
  let accepted = 0
  let failed = 0
  const events: SshAuthEvent[] = []
  const pendingInvalid = new Map<string, SshAuthEvent>()
  const keyOf = (user: string, source: string, port: string): string => `${user}\u0000${source}\u0000${port}`
  const pushEvent = (event: SshAuthEvent): void => {
    events.push(event)
    if (events.length > SSH_AUDIT_RECENT_LIMIT) events.shift()
  }
  for (const raw of lines) {
    const line = raw.trim()
    if (line === endMarker) break
    if (line.length === 0) continue
    let match = /^Accepted publickey for (\S+) from (\S+) port (\d+) ssh2: (\S+) (SHA256:\S+)/.exec(line)
    if (match !== null) {
      accepted += 1
      pushEvent({
        event: 'accepted',
        user: cleanSshAuditField(match[1], SSH_AUDIT_FIELD_LIMITS.user),
        fingerprint: cleanSshAuditField(match[5], SSH_AUDIT_FIELD_LIMITS.fingerprint),
        source: cleanSshAuditField(match[2], SSH_AUDIT_FIELD_LIMITS.source),
        reason: 'publickey',
      })
      continue
    }
    match = /^Failed publickey for (invalid user )?(\S+) from (\S+) port (\d+) ssh2: (\S+) (SHA256:\S+)/.exec(line)
    if (match !== null) {
      failed += 1
      const invalid = match[1] !== undefined
      if (invalid) pendingInvalid.delete(keyOf(match[2] ?? '', match[3] ?? '', match[4] ?? ''))
      pushEvent({
        event: 'failed',
        user: cleanSshAuditField(match[2], SSH_AUDIT_FIELD_LIMITS.user),
        fingerprint: cleanSshAuditField(match[6], SSH_AUDIT_FIELD_LIMITS.fingerprint),
        source: cleanSshAuditField(match[3], SSH_AUDIT_FIELD_LIMITS.source),
        reason: invalid ? 'invalid-user-publickey' : 'publickey',
      })
      continue
    }
    match = /^Failed (?:password|keyboard-interactive\/pam|none|hostbased) for (invalid user )?(\S+) from (\S+) port (\d+)/.exec(line)
    if (match !== null) {
      failed += 1
      const invalid = match[1] !== undefined
      if (invalid) pendingInvalid.delete(keyOf(match[2] ?? '', match[3] ?? '', match[4] ?? ''))
      pushEvent({
        event: 'failed',
        user: cleanSshAuditField(match[2], SSH_AUDIT_FIELD_LIMITS.user),
        fingerprint: null,
        source: cleanSshAuditField(match[3], SSH_AUDIT_FIELD_LIMITS.source),
        reason: invalid ? 'invalid-user' : 'password',
      })
      continue
    }
    match = /^Invalid user (\S+) from (\S+) port (\d+)/.exec(line)
    if (match !== null) {
      pendingInvalid.set(keyOf(match[1] ?? '', match[2] ?? '', match[3] ?? ''), {
        event: 'failed',
        user: cleanSshAuditField(match[1], SSH_AUDIT_FIELD_LIMITS.user),
        fingerprint: null,
        source: cleanSshAuditField(match[2], SSH_AUDIT_FIELD_LIMITS.source),
        reason: 'invalid-user',
      })
    }
  }
  // Invalid-user connections with no accompanying Failed line still count once.
  for (const event of pendingInvalid.values()) {
    failed += 1
    pushEvent(event)
  }
  return { activeSessions, logAvailable, accepted, failed, recent: events }
}

/** Extract the canonical `type base64` SSH host key from guest stdout. */
function parseSshGuestHostKey(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+)\s+([A-Za-z0-9+/=]+)(?:\s+.*)?$/.exec(line.trim())
    if (match !== null) return `${match[1]} ${match[2]}`
  }
  return undefined
}

/** WebSocket SSH host for direct access: `<wsPort>-<sandboxId>.<domain>`. */
function sshAccessHost(sandboxId: string, config: SshAccessServiceConfig): string {
  return `${config.wsPort}-${sandboxId}.${config.domain}`
}

/** Client ProxyCommand for direct WebSocket SSH access to one sandbox. */
function sshProxyCommand(sandboxId: string): string {
  return `corevelos sandbox ssh-proxy ${sandboxId}`
}

function sshAccessEndpoint(sandboxId: string, config: SshAccessServiceConfig): SshAccessEndpoint {
  return {
    domain: config.domain,
    wsPort: config.wsPort,
    publicPort: config.publicPort,
    username: config.username,
    proxyCommand: sshProxyCommand(sandboxId),
  }
}

/** Example ssh invocation for a customer-owned key grant. */
function sshKeyConnectCommand(username: string, sandboxId: string): string {
  return `ssh -i <your-private-key> -o ProxyCommand='${sshProxyCommand(sandboxId)}' ${username}@${sandboxId}`
}

const SSH_PROVISIONING_FAILURE = {
  code: 'ssh_provisioning_failed',
  message:
    'The sandbox could not authorize SSH access. Confirm it is running an SSH-ready template with OpenSSH, then try again.',
} as const

const SSH_REVOCATION_FAILURE = {
  code: 'ssh_revocation_failed',
  message:
    'The sandbox could not remove SSH access. The grant is still active; confirm the sandbox is running and try again.',
} as const

function sshIsoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}

function sshIsActive(record: SshAccessRecord, now: number): boolean {
  return record.revokedAt === null && (record.expiresAt === null || record.expiresAt > now)
}

function toSshTokenSummary(record: SshAccessRecord, now: number): SshTokenSummary {
  return {
    id: record.id,
    sandboxId: record.sandboxId,
    label: record.label,
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: sshIsoOrNull(record.expiresAt),
    revokedAt: sshIsoOrNull(record.revokedAt),
    lastUsedAt: sshIsoOrNull(record.lastUsedAt),
    active: sshIsActive(record, now),
  }
}

function toSshKeySummary(record: SshAccessRecord, now: number): SshKeySummary {
  return {
    ...toSshTokenSummary(record, now),
    fingerprint: record.fingerprint ?? '',
  }
}

function sshEndpointAddress(
  endpoint: {
    mode: string
    endpoint: string
    containerPort: number
    hostIP?: string
    hostPort?: number
    sandboxIP?: string
  },
): { host: string; port: number } | null {
  if (endpoint.mode === 'host_port' && endpoint.hostIP && endpoint.hostPort) {
    return { host: endpoint.hostIP, port: endpoint.hostPort }
  }
  if (endpoint.mode === 'tap_ip' && endpoint.sandboxIP) {
    return { host: endpoint.sandboxIP, port: endpoint.containerPort }
  }
  const address = endpoint.endpoint.trim()
  const bracketed = /^\[([^\]]+)]:(\d+)$/.exec(address)
  if (bracketed !== null) return { host: bracketed[1]!, port: Number(bracketed[2]) }
  const colon = address.lastIndexOf(':')
  if (colon <= 0 || colon === address.length - 1) return null
  const port = Number(address.slice(colon + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return { host: address.slice(0, colon), port }
}

/** One decimal place; the fidelity a percentage or a MiB figure is worth here. */
function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** Clamp to a valid percentage so a slightly-off ratio degrades, never fails the schema. */
function clampPercent(value: number): number {
  return round1(Math.min(100, Math.max(0, value)))
}

export class CubeSandboxService {
  private readonly driver: SandboxDriver
  private readonly startAdmission: SandboxStartAdmission | undefined
  private readonly cubeApi: CubeApiClient
  private readonly log: FastifyBaseLogger
  /** Per-sandbox CPU-counter baselines for runtime metering rates. In-memory and ephemeral. */
  private readonly cpuRate = new MeteringCpuRateTracker()
  private readonly cpuAbuse = new SustainedCpuAbuseTracker()
  private readonly cpuReviewLoggedAt = new Map<string, number>()
  private defaultTemplate: string
  private readonly defaultVolumeDriver: string | undefined
  private readonly defaultStorageBackend: StorageBackend | undefined
  private readonly allowedVolumeDrivers: ReadonlySet<string> | undefined
  private readonly defaultSandboxTimeoutSeconds: number
  /**
   * The disposition a create gets when its caller says nothing: pause, not
   * reclaim. Kept explicit — sent to upstream and stamped on the record even
   * when it is the default — because upstream reads an omitted `autoPause` as
   * `false`, and this platform's default is no longer that.
   */
  private readonly defaultAutoPause: boolean
  /** Ceiling on any lifetime this service will ask upstream for. Upstream has none. */
  private readonly maxSandboxTimeoutSeconds: number
  private readonly maxSandboxesPerUser: number
  private readonly maxFileReadBytes: number
  private readonly maxDownloadBytes: number
  private readonly killOnShutdown: boolean
  private readonly orphanGraceMs: number
  private readonly e2bDomain: string
  private readonly apiKeyPepper: string
  private readonly publicApiUrl: string
  private readonly previewPublicUrl: string
  /**
   * Metering. Every call into it is fire-and-forget by contract: the recorder
   * never throws, so a ledger fault degrades billing accuracy and never a sandbox
   * operation. The reconciler repairs what a lost write missed.
   */
  private readonly billing: ResourcePolicyHooks
  /**
   * Resolves the project a create attributes to. Defaults to the noop resolver
   * (`null` for every create — pre-feature), so a construction with no project
   * catalog wired stays valid; production passes the real `ProjectService`.
   */
  private readonly projectResolver: ProjectResolver
  /**
   * Exposure and traffic tokens, outliving the in-memory registry. The one
   * registry-style state that must survive a restart: upstream never serves a
   * token again, so this file is the only copy that exists anywhere.
   */
  private readonly tokenStore: SandboxTokenStore
  /** Per-sandbox SSH token/key grants (Postgres in production, memory in tests). */
  private readonly sshAccessStore: SshAccessStore
  /** Direct SSH-over-WebSocket endpoint configuration, when enabled. */
  private readonly sshAccess: SshAccessServiceConfig | undefined
  /** Optional SSH lifecycle metrics sink; undefined keeps telemetry a no-op. */
  private readonly sshMetrics: SshAccessMetricsRecorder | undefined
  /**
   * Lifecycle events. Fire-and-forget by the port's contract: a webhook fault
   * degrades delivery, never a sandbox operation.
   */
  private readonly events: LifecycleEventPublisher
  /**
   * The audit log. Fire-and-forget by the port's contract: every record call
   * is post-success and swallowed on failure, so a full audit store degrades
   * the trail and never the operation it was recording.
   */
  private readonly audit: AuditRecorder
  private readonly onboarding: OnboardingTracker

  /**
   * Ownership registry. It is deliberately in-memory: a restart therefore
   * forgets who owns a live MicroVM, and those sandboxes become unaddressable
   * through this API rather than becoming addressable by the wrong tenant.
   * Persisting this map is the documented next step for a clustered deployment.
   */
  private readonly rawDriver: SandboxDriver
  private readonly warmPool?: SandboxWarmPool
  private readonly sandboxes = new Map<string, SandboxRecord>()
  private readonly activeCode = new Set<string>()
  private readonly storageStore: StorageResourceStore
  private readonly catalogVolumeService: CubeSandboxServiceOptions['catalogVolumeService']
  private readonly templateStore: TemplateStore
  private readonly nativeTemplateBuilds: boolean
  private readonly miningPoolBlockEnabled: boolean
  private readonly captureTemplate?: TemplateCapture
  private readonly templateMaxConcurrentBuilds: number
  private readonly templateBuildQueue: TemplateBuildQueue
  private readonly ociGuestAgentInjector?: OciGuestAgentInjector
  private readonly tenantQuotas?: TenantPolicyHooks
  private readonly defaultPausedTtlSeconds: number
  private readonly wakeInFlight = new Map<string, Promise<{ woken: boolean; wakeLatencyMs?: number }>>()
  private readonly lastUpstreamIdleRefreshAt = new Map<string, number>()
  private readonly tenantPending = new Map<string, number>()
  private readonly subjectPendingPauses = new Map<string, number>()
  private readonly tenantPendingPauses = new Map<string, number>()
  private orphanSweepCursor = 0
  private readonly templateReadiness: (detail: CubeTemplateDetail) => Promise<boolean>
  private readonly internalTemplate: string | undefined
  /** Creates that are in flight, so the quota cannot be raced past. */
  private readonly pendingCreates = new Map<string, number>()
  /** In-flight creates keyed by billing subject (org or personal) for exact tier enforcement. */
  private readonly subjectPending = new Map<string, number>()
  /** In-flight internal Velos runtime creates keyed by billing subject. */
  private readonly subjectVelosPending = new Map<string, number>()
  /** Short-lived template detail cache so 50-250+ parallel creates don't hammer GET /templates/:id. */
  private readonly templateSpecCache = new Map<string, { detail: CubeTemplateDetail; expiresAt: number }>()
  /** Short-lived published platform template lookup cache (15s TTL; cleared on catalog mutations). */
  private readonly platformTemplateCache = new Map<string, { record: TemplateRecord; expiresAt: number }>()
  /** Single-flight guard for boot-time recovery. */
  private recoveryPromise?: Promise<void>
  /**
   * The same in-flight count, keyed by project id, so a per-project concurrency
   * cap cannot be raced past either — two simultaneous creates in a 1-slot
   * project must not both see zero open. Keyed only while a project cap is being
   * enforced (a resolved, non-null project id).
   */
  private readonly projectPending = new Map<string, number>()
  /** One API process is the supported topology. Serialize only overlapping
   * user/project admissions, including every await and compensation. Separate
   * projects owned by different callers can still provision concurrently. */
  private readonly operationTails = new Map<string, Promise<void>>()

  private admissionKeys(owner: string, projectId: string | null, subject?: string): string[] {
    const keys = [`user:${owner}`]
    if (subject !== undefined && subject !== owner) keys.push(`subject:${subject}`)
    if (projectId !== null) keys.push(`project:${projectId}`)
    return keys
  }

  private async withAdmission<T>(
    owner: string,
    projectId: string | null,
    operation: () => Promise<T>,
    subject?: string,
  ): Promise<T> {
    return this.withResourceLocks(this.admissionKeys(owner, projectId, subject), operation)
  }

  private async withResourceLocks<T>(requested: string[], operation: () => Promise<T>): Promise<T> {
    const keys = [...new Set(requested)].sort()
    const acquire = async (index: number): Promise<T> => {
      const key = keys[index]
      if (key === undefined) return operation()
      const previous = this.operationTails.get(key) ?? Promise.resolve()
      let release!: () => void
      const tail = new Promise<void>(resolve => { release = resolve })
      this.operationTails.set(key, tail)
      await previous
      try { return await acquire(index + 1) }
      finally {
        release()
        if (this.operationTails.get(key) === tail) this.operationTails.delete(key)
      }
    }
    return acquire(0)
  }

  private recoveryComplete = false

  constructor(options: CubeSandboxServiceOptions) {
    this.startAdmission = options.startAdmission
    if (options.warmPool !== undefined) this.warmPool = options.warmPool
    this.miningPoolBlockEnabled = options.miningPoolBlockEnabled ?? false
    this.rawDriver = options.driver
    // Wrapped once, here, so no guest method has to remember to report itself. The
    // reaper's own probe goes through the same wrapper, which is why a sandbox that
    // answers a probe needs no separate bookkeeping to be marked reachable.
    this.driver = witnessGuestContact(options.driver, (sandboxId) =>
      this.noteGuestContact(sandboxId),
    )
    this.cubeApi = options.cubeApi
    this.log = options.logger
    this.defaultTemplate = options.defaultTemplate ?? 'base'
    this.defaultVolumeDriver = options.defaultVolumeDriver
    this.defaultStorageBackend = defaultStorageBackendFromEnvironment(
      process.env.CUBE_DEFAULT_STORAGE_BACKEND,
      options.defaultStorageBackend,
    )
    const allowedVolumeDrivers = options.allowedVolumeDrivers
    this.allowedVolumeDrivers = allowedVolumeDrivers === undefined ? undefined : new Set(allowedVolumeDrivers)
    this.storageStore = options.storageStore ?? new MemoryStorageResourceStore()
    this.catalogVolumeService = options.catalogVolumeService
    this.templateStore = options.templateStore ?? new MemoryTemplateStore()
    this.nativeTemplateBuilds = options.nativeTemplateBuilds ?? false
    this.captureTemplate = options.captureTemplate
    this.templateMaxConcurrentBuilds = Math.max(1, Math.floor(options.templateMaxConcurrentBuilds ?? 1))
    this.templateBuildQueue = new TemplateBuildQueue({
      maxConcurrentGlobal: this.templateMaxConcurrentBuilds,
      waitMs: options.templateBuildQueueWaitMs ?? 15_000,
      countActive: (subject) => this.activeTemplateBuildCount(subject),
      reconcile: () => this.reconcileActiveTemplateBuilds(),
    })
    this.ociGuestAgentInjector = options.ociGuestAgentInjector
    this.billing = options.billing ?? noopResourcePolicyHooks
    this.tenantQuotas = options.tenantQuotas ?? this.billing.tenantPolicy
    this.defaultPausedTtlSeconds = options.defaultPausedTtlSeconds ?? 7 * 86_400
    this.templateReadiness = options.templateReadiness ?? (async () => false)
    this.internalTemplate = options.internalTemplate
    this.defaultSandboxTimeoutSeconds =
      options.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds
    this.defaultAutoPause = options.defaultAutoPause ?? true
    this.maxSandboxTimeoutSeconds =
      options.maxSandboxTimeoutSeconds ?? DEFAULT_LIMITS.maxSandboxTimeoutSeconds
    this.maxSandboxesPerUser = options.maxSandboxesPerUser ?? 10_000
    this.maxFileReadBytes = options.maxFileReadBytes ?? 4 * 1024 * 1024
    this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_LIMITS.maxDownloadBytes
    this.killOnShutdown = options.killOnShutdown ?? false
    this.projectResolver = options.projectResolver ?? noopProjectResolver
    this.tokenStore = options.tokenStore ?? new MemorySandboxTokenStore()
    this.sshAccessStore = options.sshAccessStore ?? new MemorySshAccessStore()
    this.sshAccess = options.sshAccess
    this.sshMetrics = options.sshMetrics
    this.events = options.events ?? noopLifecycleEvents
    this.audit = options.audit ?? noopAudit
    this.onboarding = options.onboarding ?? noopOnboardingTracker
    this.orphanGraceMs = (options.orphanGraceSeconds ?? 300) * 1_000
    this.e2bDomain = options.e2bDomain ?? 'localhost:3000'
    this.apiKeyPepper = options.apiKeyPepper ?? 'dev-insecure-pepper-change-in-production'
    this.publicApiUrl = options.publicApiUrl ?? ''
    this.previewPublicUrl = options.previewPublicUrl ?? ''
  }

  /**
   * Drops every trace of a sandbox's exposure state: the durable row and the
   * in-memory token. Called wherever the registry entry goes, because the token's
   * guard is void the moment the sandbox is — leaving a row behind would hand
   * `/preview-urls` a dead credential, and leaving the in-memory entry would pin
   * memory for the process's life. Idempotent, so the driver's own unregister at
   * kill is harmless overlap rather than a race.
   */
  private forgetExposure(sandboxId: string): void {
    // Best-effort cleanup off the hot path. The store delete is async now (one
    // Postgres statement); a failure here must never break the kill/destroy it
    // rides on, so the promise is fired and its rejection only logged. The
    // in-memory registry entry is dropped synchronously and is what the envd
    // resolver actually reads, so a lagging row is harmless.
    this.tokenStore
      .delete(sandboxId)
      .catch((error: unknown) => this.log.warn({ err: error, sandboxId }, 'exposure row cleanup failed'))
    unregisterSandboxTrafficToken(sandboxId)
  }

  /**
   * Records that the guest path to a sandbox worked.
   *
   * Untracked ids are ignored rather than remembered: the canary drives the same
   * driver, and its throwaway sandbox is not a tenant's and must never appear in a
   * quota, a sweep or a ledger.
   */
  private noteGuestContact(sandboxId: string): void {
    const record = this.sandboxes.get(sandboxId)
    if (record === undefined) return
    const at = new Date().toISOString()
    record.firstGuestContactAt ??= at
    record.lastGuestContactAt = at
    this.touchActivity(sandboxId)
  }

  /**
   * Records real exec/PTY/files/preview activity so `idleTimeoutSeconds` resets
   * accurately. When `idleTimeoutSeconds` is explicitly configured, throttles
   * upstream keepalive refreshes to at most once every 30s.
   */
  touchActivity(sandboxId: string): void {
    const record = this.sandboxes.get(sandboxId)
    if (record === undefined) return
    const now = Date.now()
    record.lastActivityAt = new Date(now).toISOString()
    if (
      record.idleTimeoutSeconds !== undefined &&
      record.state === 'running' &&
      record.timeoutSeconds !== -1
    ) {
      const last = this.lastUpstreamIdleRefreshAt.get(sandboxId) ?? 0
      if (now - last >= 30_000) {
        let refreshFor = Math.min(
          Math.max(record.timeoutSeconds ?? this.defaultSandboxTimeoutSeconds, record.idleTimeoutSeconds),
          this.maxSandboxTimeoutSeconds,
        )
        if (record.hardMaxLifetimeSeconds !== undefined && record.hardMaxLifetimeSeconds > 0) {
          const maxRemaining = this.remainingHardLifetimeSeconds(record.createdAt, record.hardMaxLifetimeSeconds, now)
          if (maxRemaining <= 0) return
          refreshFor = Math.min(refreshFor, maxRemaining)
        }
        this.lastUpstreamIdleRefreshAt.set(sandboxId, now)
        void this.cubeApi.refreshSandbox(sandboxId, refreshFor).catch(() => {})
      }
    }
  }

  private tenantKey(subject: string, projectId: string, tenantId: string): string {
    return `${subject}\0${projectId}\0${tenantId}`
  }

  private releaseTenantPending(key: string | null): void {
    if (key === null) return
    const pending = (this.tenantPending.get(key) ?? 1) - 1
    if (pending > 0) this.tenantPending.set(key, pending)
    else this.tenantPending.delete(key)
  }

  private tenantRunningCount(subject: string, projectId: string, tenantId: string): number {
    let running = 0
    for (const record of this.sandboxes.values()) {
      if (
        !record.isBuilder &&
        record.state !== 'paused' &&
        (record.organizationId ?? record.ownerSub) === subject &&
        record.projectId === projectId &&
        record.metadata?.tenant_id === tenantId
      ) {
        running += 1
      }
    }
    return running + (this.tenantPending.get(this.tenantKey(subject, projectId, tenantId)) ?? 0)
  }

  private tenantPausedCount(subject: string, projectId: string, tenantId: string): number {
    let paused = 0
    for (const record of this.sandboxes.values()) {
      if (
        !record.isBuilder &&
        record.state === 'paused' &&
        (record.organizationId ?? record.ownerSub) === subject &&
        record.projectId === projectId &&
        record.metadata?.tenant_id === tenantId
      ) {
        paused += 1
      }
    }
    return paused + (this.tenantPendingPauses.get(this.tenantKey(subject, projectId, tenantId)) ?? 0)
  }

  private syncObservedState(record: SandboxRecord, state: SandboxStateDto, nowMs = Date.now()): void {
    record.state = state
    if (state === 'paused') {
      if (record.pausedAt === undefined) {
        record.pausedAt = new Date(nowMs).toISOString()
        void this.tokenStore.setConfiguration(record.sandboxId, this.durableConfiguration(record)).catch(() => {})
      }
    } else if (state === 'running') {
      delete record.pausedAt
    }
  }

  private evictLocalRecord(record: SandboxRecord): void {
    this.sandboxes.delete(record.sandboxId)
    this.lastUpstreamIdleRefreshAt.delete(record.sandboxId)
    this.cpuAbuse.forget(record.sandboxId)
    this.driver.forget(record.sandboxId)
    this.forgetExposure(record.sandboxId)
    if (record.isTemplateBuilder) this.templateBuildQueue.notify()
  }

  /** Number of sandboxes counted against a tenant's quota, in-flight included. */
  private usage(ownerSub: string): number {
    let owned = 0
    for (const record of this.sandboxes.values()) {
      if (record.ownerSub === ownerSub) owned += 1
    }
    return owned + (this.pendingCreates.get(ownerSub) ?? 0)
  }

  /**
   * Sandboxes attributed to one project, across every owner in it plus the
   * creates in flight against it — the per-project analogue of {@link usage}.
   * Counts the whole workspace's slice of the project, not just the caller's, so
   * an org project's ceiling bounds the org's total concurrency and not each
   * member's separately.
   */
  private projectUsage(projectId: string): number {
    let open = 0
    for (const record of this.sandboxes.values()) {
      if (record.projectId === projectId) open += 1
    }
    return open + (this.projectPending.get(projectId) ?? 0)
  }

  /** Drops one in-flight create from a project's pending count, deleting the key at zero. */
  private releaseProjectPending(projectId: string | null): void {
    if (projectId === null) return
    const pending = (this.projectPending.get(projectId) ?? 1) - 1
    if (pending > 0) this.projectPending.set(projectId, pending)
    else this.projectPending.delete(projectId)
  }

  /**
   * The per-project ceilings, checked before a create or fork reserves its slot.
   * Concurrency is counted from this process's registry (the same source the
   * per-user quota uses); spend is delegated to the billing guard, which rates
   * the project's month-to-date usage against its cap. A `null` project id (no
   * project system wired) or absent limits make this a no-op — the account-level
   * guard remains the only gate, exactly as before the feature.
   */
  private async assertProjectCapacity(
    subject: string,
    projectId: string | null,
    verb: 'creating' | 'forking',
  ): Promise<void> {
    if (projectId === null) return
    const limits = await this.projectResolver.projectLimits(projectId)
    if (limits === null) return
    if (
      limits.maxConcurrentSandboxes !== null &&
      this.projectUsage(projectId) >= limits.maxConcurrentSandboxes
    ) {
      throw quotaExceeded(
        `This project already holds ${limits.maxConcurrentSandboxes} sandboxes. Kill one before ${verb} another.`,
        { limit: limits.maxConcurrentSandboxes, reason: 'project_concurrency', projectId },
        5,
      )
    }
    await this.billing.assertProjectSpend(subject, projectId, limits.monthlySpendCapMicros)
  }

  /** Drops one in-flight create from a subject's pending count, deleting the key at zero. */
  private releaseSubjectPending(subject: string): void {
    const pending = (this.subjectPending.get(subject) ?? 1) - 1
    if (pending > 0) this.subjectPending.set(subject, pending)
    else this.subjectPending.delete(subject)
  }

  /** Drops one in-flight internal Velos create from a subject's pending count. */
  private releaseSubjectVelosPending(subject: string): void {
    const pending = (this.subjectVelosPending.get(subject) ?? 1) - 1
    if (pending > 0) this.subjectVelosPending.set(subject, pending)
    else this.subjectVelosPending.delete(subject)
  }

  /** Cached template detail lookup (30s fresh, 5m stale-while-revalidate) to eliminate redundant blocking GETs. */
  private async getCachedTemplateDetail(templateId: string): Promise<CubeTemplateDetail | undefined> {
    const now = Date.now()
    const cached = this.templateSpecCache.get(templateId)
    if (cached) {
      if (cached.expiresAt > now) return cached.detail
      if (now - cached.expiresAt < 5 * 60_000) {
        // Refresh asynchronously in the background so hot creates never stall on GET /templates/:id.
        void this.refreshTemplateSpec(templateId)
        return cached.detail
      }
    }
    return this.refreshTemplateSpec(templateId)
  }

  private async refreshTemplateSpec(templateId: string): Promise<CubeTemplateDetail | undefined> {
    const detail = await this.cubeApi.getTemplate(templateId, 1_000).catch(() => undefined)
    if (detail) {
      this.templateSpecCache.set(templateId, { detail, expiresAt: Date.now() + TEMPLATE_SPEC_CACHE_TTL_MS })
      if (this.templateSpecCache.size > 256) {
        const oldest = this.templateSpecCache.keys().next().value
        if (oldest !== undefined) this.templateSpecCache.delete(oldest)
      }
    }
    return detail
  }

  /**
   * Resolves a template's baseline and v0.9 dynamic hotplug CPU/memory bounds
   * from CubeMaster (cached 30s). Returns `undefined` when unavailable.
   */
  async getTemplateBounds(templateId: string): Promise<HostedRuntimeTemplateBounds | undefined> {
    const detail = await this.getCachedTemplateDetail(templateId)
    if (!detail?.createRequest) return undefined
    const cpu = templateCpuMilli(detail.createRequest)
    const memory = templateMemoryMib(detail.createRequest)
    const maxCpu = templateMaxCpuMilli(detail.createRequest)
    const maxMemory = templateMaxMemoryMib(detail.createRequest)
    const diskMib = templateDiskMib(detail.createRequest)
    if (
      cpu === undefined &&
      memory === undefined &&
      maxCpu === undefined &&
      maxMemory === undefined &&
      diskMib === undefined
    ) {
      return undefined
    }
    return {
      ...(cpu === undefined ? {} : { cpu }),
      ...(memory === undefined ? {} : { memory }),
      ...(maxCpu === undefined ? {} : { maxCpu }),
      ...(maxMemory === undefined ? {} : { maxMemory }),
      ...(diskMib === undefined ? {} : { diskMib }),
    }
  }

  /**
   * Synchronously validates a hosted release's requested CPU/memory against
   * template hotplug bounds and workspace billing/tier entitlements BEFORE
   * enqueueing a build or deployment.
   */
  async validateHostedCompute(
    user: AuthenticatedUser,
    options: {
      template?: string
      cpu?: number
      memory?: number
      rootfsSize?: string
      isReplacement?: boolean
    },
  ): Promise<void> {
    const requestedRootfsSizeMib =
      options.rootfsSize !== undefined ? parseRootfsSizeMib(options.rootfsSize) : undefined
    const bounds = options.template ? await this.getTemplateBounds(options.template) : undefined
    if (bounds && (options.cpu !== undefined || options.memory !== undefined || requestedRootfsSizeMib !== undefined)) {
      const baseCpu = bounds.cpu
      const baseMem = bounds.memory
      const bootCpuCeil = baseCpu === undefined ? undefined : Math.ceil(baseCpu / 1_000) * 1_000
      const effectiveMaxCpu =
        bounds.maxCpu !== undefined && bootCpuCeil !== undefined
          ? Math.max(bounds.maxCpu, bootCpuCeil)
          : bounds.maxCpu ?? baseCpu
      const effectiveMaxMem =
        bounds.maxMemory !== undefined && baseMem !== undefined
          ? Math.max(bounds.maxMemory, baseMem)
          : bounds.maxMemory ?? baseMem

      if (options.cpu !== undefined) {
        if (baseCpu !== undefined && options.cpu < baseCpu) {
          throw badRequest(
            `Requested CPU (${options.cpu / 1000} vCPU) is below the runtime template baseline (${baseCpu / 1000} vCPU).`,
          )
        }
        if (effectiveMaxCpu !== undefined && options.cpu > effectiveMaxCpu) {
          throw badRequest(
            `Requested CPU (${options.cpu / 1000} vCPU) exceeds the runtime template limit (${effectiveMaxCpu / 1000} vCPU).`,
          )
        }
      }
      if (options.memory !== undefined) {
        if (baseMem !== undefined && options.memory < baseMem) {
          throw badRequest(
            `Requested memory (${options.memory} MiB) is below the runtime template baseline (${baseMem} MiB).`,
          )
        }
        if (effectiveMaxMem !== undefined && options.memory > effectiveMaxMem) {
          throw badRequest(
            `Requested memory (${options.memory} MiB) exceeds the runtime template limit (${effectiveMaxMem} MiB).`,
          )
        }
        if (baseMem !== undefined && options.memory !== baseMem && (options.memory - baseMem) % 128 !== 0) {
          throw badRequest(
            `Requested memory growth from ${baseMem} MiB must be a 128 MiB multiple.`,
          )
        }
      }
      if (
        requestedRootfsSizeMib !== undefined &&
        bounds.diskMib !== undefined &&
        requestedRootfsSizeMib < bounds.diskMib
      ) {
        const reqLabel = requestedRootfsSizeMib % 1024 === 0 ? `${requestedRootfsSizeMib / 1024} GiB` : `${requestedRootfsSizeMib} MiB`
        const baseLabel = bounds.diskMib % 1024 === 0 ? `${bounds.diskMib / 1024} GiB` : `${bounds.diskMib} MiB`
        throw badRequest(
          `Requested disk size (${reqLabel}) is below the runtime template baseline (${baseLabel}). Root disk resize is scale-up only.`,
        )
      }
    }

    if (this.billing.enforcesEntitlements) {
      const subject = this.billing.subjectOf(user)
      const requestedCpuMilli = options.cpu ?? bounds?.cpu
      const requestedMemoryMib = options.memory ?? bounds?.memory
      await this.assertCreateEntitlements(subject, user, {
        isReplacement: options.isReplacement ?? true,
        ...(requestedCpuMilli !== undefined ? { requestedCpuMilli } : {}),
        ...(requestedMemoryMib !== undefined ? { requestedMemoryMib } : {}),
        ...(requestedRootfsSizeMib !== undefined ? { requestedRootfsSizeMib } : {}),
      })
    }
  }

  /** Live active (non-paused, non-builder, non-template-builder, non-Velos, non-managed-DB) sandboxes attributed to a billing subject, in-flight included. */
  private subjectUsage(subject: string, _callerSub?: string): number {
    let open = 0
    for (const record of this.sandboxes.values()) {
      if (
        !record.isBuilder &&
        !record.isTemplateBuilder &&
        !record.isVelos &&
        !record.isManagedDatabase &&
        record.state !== 'paused' &&
        (record.organizationId ?? record.ownerSub) === subject
      ) {
        open += 1
      }
    }
    return open + (this.subjectPending.get(subject) ?? 0)
  }

  /** Live running disposable template-build VMs tracked globally or for a billing subject. */
  private activeTemplateBuildCount(subject?: string): number {
    let active = 0
    for (const record of this.sandboxes.values()) {
      if (record.isTemplateBuilder && record.state !== 'paused') {
        if (subject === undefined || (record.organizationId ?? record.ownerSub) === subject) {
          active += 1
        }
      }
    }
    return active
  }

  /** Reconciles tracked template-build VMs against live upstream state so vanished VMs never stall the build queue. */
  private async reconcileActiveTemplateBuilds(): Promise<void> {
    const live = await this.driver.list().catch(() => null)
    if (live === null) return
    const liveById = new Map(live.map((s) => [s.sandboxId, s] as const))
    for (const [id, record] of this.sandboxes) {
      if (!record.isTemplateBuilder) continue
      const found = liveById.get(id)
      if (!found) {
        this.evictLocalRecord(record)
      } else {
        this.syncObservedState(record, found.state)
      }
    }
  }

  /** Live active internal Velos Agent sandboxes attributed to a billing subject, in-flight included. */
  private subjectVelosUsage(subject: string): number {
    let open = 0
    for (const record of this.sandboxes.values()) {
      if (record.isVelos && record.state !== 'paused' && (record.organizationId ?? record.ownerSub) === subject) {
        open += 1
      }
    }
    return open + (this.subjectVelosPending.get(subject) ?? 0)
  }

  /** Paused sandboxes attributed to a billing subject (counted separately against maxPausedMachines). */
  private subjectPausedUsage(subject: string): number {
    let paused = 0
    for (const record of this.sandboxes.values()) {
      if (!record.isBuilder && record.state === 'paused' && (record.organizationId ?? record.ownerSub) === subject) {
        paused += 1
      }
    }
    return paused + (this.subjectPendingPauses.get(subject) ?? 0)
  }

  private releaseSubjectPendingPause(subject: string): void {
    const pending = (this.subjectPendingPauses.get(subject) ?? 1) - 1
    if (pending > 0) this.subjectPendingPauses.set(subject, pending)
    else this.subjectPendingPauses.delete(subject)
  }

  private releaseTenantPendingPause(key: string | null): void {
    if (key === null) return
    const pending = (this.tenantPendingPauses.get(key) ?? 1) - 1
    if (pending > 0) this.tenantPendingPauses.set(key, pending)
    else this.tenantPendingPauses.delete(key)
  }

  private remainingHardLifetimeSeconds(createdAt: string, hardMaxSeconds: number, nowMs = Date.now()): number {
    const createdMs = Date.parse(createdAt)
    if (!Number.isFinite(createdMs)) return hardMaxSeconds
    return Math.floor((createdMs + hardMaxSeconds * 1000 - nowMs) / 1000)
  }

  private hardMaxLifetimeConflict(): AppError {
    return new AppError(409, 'conflict', 'This machine has reached its maximum runtime deadline.', {
      details: { reason: 'hard_max_lifetime_exceeded' },
    })
  }

  private async assertTimeoutPolicyAllowed(
    subject: string,
    timeoutSeconds: number,
    hardMax: number | null | undefined,
  ): Promise<void> {
    if (!this.billing.enforcesEntitlements) return
    if (this.billing.assertSandboxTimeoutAllowed) {
      await this.billing.assertSandboxTimeoutAllowed(subject, timeoutSeconds)
    }
    if (hardMax !== null && hardMax !== undefined && hardMax > 0) {
      if (timeoutSeconds === -1) {
        throw new AppError(
          402,
          'payment_required',
          `Unlimited VM lifetime is not enabled on this workspace (maximum ${formatPolicyLifetime(hardMax)} per machine).`,
          {
            details: {
              entitlement: 'hardMaxLifetimeSeconds',
              requestedTimeoutSeconds: timeoutSeconds,
              hardMaxLifetimeSeconds: hardMax,
            },
          },
        )
      }
      if (!this.billing.assertSandboxTimeoutAllowed && timeoutSeconds > hardMax) {
        throw new AppError(
          402,
          'payment_required',
          `Requested VM lifetime (${formatPolicyLifetime(timeoutSeconds)}) exceeds the workspace maximum (${formatPolicyLifetime(hardMax)}).`,
          {
            details: {
              entitlement: 'hardMaxLifetimeSeconds',
              requestedTimeoutSeconds: timeoutSeconds,
              hardMaxLifetimeSeconds: hardMax,
            },
          },
        )
      }
    }
  }

  /**
   * Resolves caller-scoped VM lifetime policy for `GET /api/v1/limits` so UIs,
   * SDKs, CLI, and MCP know whether unlimited (`-1`) lifetimes are allowed and
   * what effective maximum timeout applies before sending a create/update call.
   */
  async resolveLifetimeLimitsFor(user: AuthenticatedUser): Promise<{
    maxSandboxTimeoutSeconds: number
    allowUnlimitedSandboxTimeout: boolean
    hardMaxSandboxLifetimeSeconds: number | null
  }> {
    if (!this.billing.enforcesEntitlements) {
      return {
        maxSandboxTimeoutSeconds: this.maxSandboxTimeoutSeconds,
        allowUnlimitedSandboxTimeout: true,
        hardMaxSandboxLifetimeSeconds: null,
      }
    }
    const subject = this.billing.subjectOf(user)
    const hardMax = await this.billing.hardMaxLifetimeSecondsFor?.(subject)
    if (hardMax !== null && hardMax !== undefined && hardMax > 0) {
      return {
        maxSandboxTimeoutSeconds: Math.max(1, Math.min(this.maxSandboxTimeoutSeconds, hardMax)),
        allowUnlimitedSandboxTimeout: false,
        hardMaxSandboxLifetimeSeconds: hardMax,
      }
    }
    return {
      maxSandboxTimeoutSeconds: this.maxSandboxTimeoutSeconds,
      allowUnlimitedSandboxTimeout: true,
      hardMaxSandboxLifetimeSeconds: null,
    }
  }

  /** Validates a scheduled sandbox's requested lifetime against the subject's effective policy. */
  async assertScheduleSandboxLifetimeAllowed(
    subjectId: string,
    timeoutSeconds: number | undefined,
  ): Promise<void> {
    if (!this.billing.enforcesEntitlements || timeoutSeconds === undefined) return
    const hardMax = await this.billing.hardMaxLifetimeSecondsFor?.(subjectId)
    await this.assertTimeoutPolicyAllowed(subjectId, timeoutSeconds, hardMax)
  }

  /**
   * Checks billing & tier entitlements before creating/forking a sandbox.
   * If `maxActiveMachines` trips against the in-memory cache, reconciles once
   * against live upstream sandboxes so a VM reclaimed out-of-band (e.g. trial
   * hard lifetime) can never falsely block the user from starting a new one.
   */
  private async assertCreateEntitlements(
    subject: string,
    user: AuthenticatedUser,
    options: {
      isBuilder?: boolean
      isTemplateBuilder?: boolean
      isVelos?: boolean
      isManagedDatabase?: boolean
      isReplacement?: boolean
      requestedCpuMilli?: number
      requestedMemoryMib?: number
      requestedRootfsSizeMib?: number
      requestedTimeoutSeconds?: number
    } = {},
  ): Promise<void> {
    try {
      await this.billing.assertCanCreateSandbox(subject, {
        ...options,
        activeSandboxes: this.subjectUsage(subject, user.sub),
        activeVelosSandboxes: this.subjectVelosUsage(subject),
      })
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        error.statusCode !== 429 ||
        !['maxActiveMachines', 'velosMaxActiveMachines'].includes(
          String((error.details as { entitlement?: unknown } | undefined)?.entitlement ?? ''),
        )
      ) {
        throw error
      }
      const live = await this.driver.list().catch(() => null)
      if (live !== null) {
        const liveById = new Map(live.map(s => [s.sandboxId, s] as const))
        for (const [id, record] of this.sandboxes) {
          if ((record.organizationId ?? record.ownerSub) !== subject) continue
          const found = liveById.get(id)
          if (!found) this.evictLocalRecord(record)
          else this.syncObservedState(record, found.state)
        }
      }
      await this.billing.assertCanCreateSandbox(subject, {
        ...options,
        activeSandboxes: this.subjectUsage(subject, user.sub),
        activeVelosSandboxes: this.subjectVelosUsage(subject),
      })
    }
  }

  /**
   * Live count of every sandbox this process tracks — the OTel active gauge's
   * source. Public because the instrumentation wrapper (src/otel/) is a
   * cross-cutting reader, the same way the audit recorder is a writer.
   */
  trackedSandboxCount(): number {
    return this.sandboxes.size
  }

  /**
   * How many sandboxes the fabric reports running, cluster-wide. Unlike
   * `trackedSandboxCount` (this process's own map, one replica's worth), this
   * asks CubeAPI — the cluster gateway — so it spans every node and every
   * tenant. The operator dashboard's honest running count; a tenant never sees
   * it, only the platform-staff summary route does.
   */
  async clusterSandboxCount(): Promise<number> {
    return (await this.driver.list()).length
  }

  /**
   * Size of the template catalog CubeAPI serves, cluster-wide, with the READY
   * subset that can actually back a create. No ownership filtering — this is the
   * operator's count of the whole registry, not a tenant's visible slice.
   */
  async templateCatalogCount(): Promise<{ total: number; ready: number }> {
    const items = await this.cubeApi.listTemplates()
    const ready = items.filter((item) => item.status.toUpperCase() === 'READY').length
    return { total: items.length, ready }
  }

  /**
   * Ownership gate for every sandbox-scoped operation.
   *
   * A sandbox owned by somebody else reports 404, not 403: a distinguishable
   * "exists but forbidden" answer would let one tenant enumerate another's
   * sandbox ids.
   */
  private durableConfiguration(record: SandboxRecord): SandboxConfiguration {
    const {
      ownerSub, organizationId, projectId, template, createdAt,
      timeoutSeconds, hardMaxLifetimeSeconds, idleTimeoutSeconds, pausedTtlSeconds, pausedAt,
      autoPause, autoResume, isBuilder, isTemplateBuilder, isVelos, isManagedDatabase, metadata, network,
    } = record
    return {
      ownerSub, organizationId, projectId, template, createdAt,
      ...(network === undefined ? {} : { network }),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      ...(hardMaxLifetimeSeconds === undefined ? {} : { hardMaxLifetimeSeconds }),
      ...(idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds }),
      ...(pausedTtlSeconds === undefined ? {} : { pausedTtlSeconds }),
      ...(pausedAt === undefined ? {} : { pausedAt }),
      ...(autoPause === undefined ? {} : { autoPause }),
      ...(autoResume === undefined ? {} : { autoResume }),
      ...(isBuilder === true ? { isBuilder: true } : {}),
      ...(isTemplateBuilder === true ? { isTemplateBuilder: true } : {}),
      ...(isVelos === true ? { isVelos: true } : {}),
      ...(isManagedDatabase === true ? { isManagedDatabase: true } : {}),
      ...(record.claimedFromWarmPool === true ? { claimedFromWarmPool: true } : {}),
      ...(metadata === undefined ? {} : { metadata }),
    }
  }

  /** Both the persisted platform row and trusted host attribution must agree.
   * No foreign native guest becomes customer-owned merely by naming its ID.
   */
  private recoverRecord(info: DriverSandboxInfo, stored: SandboxExposureRecord): SandboxRecord | undefined {
    const isClaimedWarmPool =
      info.metadata[WARM_POOL_METADATA_KEY] === 'true' &&
      stored.configuration?.claimedFromWarmPool === true
    const owner = isClaimedWarmPool ? stored.configuration!.ownerSub : info.metadata[OWNER_METADATA_KEY]
    const subject = isClaimedWarmPool
      ? (stored.configuration!.organizationId ?? stored.configuration!.ownerSub)
      : info.metadata[SUBJECT_METADATA_KEY]
    if (!owner || !subject) return undefined
    const configuration = stored.configuration ?? {
      ownerSub: owner, organizationId: subject === owner ? null : subject,
      projectId: info.metadata[PROJECT_METADATA_KEY] ?? null,
      template: info.templateId, createdAt: info.startedAt,
      ...(info.autoPause === undefined ? {} : { autoPause: info.autoPause }),
      ...(info.autoResume === undefined ? {} : { autoResume: info.autoResume }),
      ...(info.metadata[BUILDER_METADATA_KEY] === 'true' ? { isBuilder: true } : {}),
      ...(typeof info.metadata['velos.conversation'] === 'string' && info.metadata['velos.conversation'].length > 0 ? { isVelos: true } : {}),
    }
    if (
      !isClaimedWarmPool &&
      (configuration.ownerSub !== owner || (configuration.organizationId ?? owner) !== subject ||
        (configuration.projectId ?? undefined) !== info.metadata[PROJECT_METADATA_KEY])
    ) return undefined
    const recoveredMeta = configuration.metadata ?? extractUserMetadata(info.metadata)
    const recoveredBuilder = configuration.isBuilder === true || info.metadata[BUILDER_METADATA_KEY] === 'true'
    const recoveredTemplateBuilder =
      configuration.isTemplateBuilder === true ||
      (!recoveredBuilder &&
        info.metadata['corevelos.templateBuild'] === 'true' &&
        stored.exposure === 'restricted' &&
        (configuration.autoPause === false || info.autoPause === false))
    const recoveredVelos = configuration.isVelos === true || (typeof info.metadata['velos.conversation'] === 'string' && info.metadata['velos.conversation'].length > 0)
    const recoveredManagedDatabase =
      configuration.isManagedDatabase === true ||
      (info.metadata.corevelos_managed_service === 'postgres' &&
        typeof info.metadata.corevelos_managed_database_id === 'string' &&
        info.metadata.corevelos_managed_database_id.length > 0)
    const recoveredHardMax = configuration.hardMaxLifetimeSeconds ?? parseHardMaxFromMetadata(info.metadata)
    const record: SandboxRecord = {
      ...configuration,
      sandboxId: info.sandboxId,
      exposure: stored.exposure,
      state: info.state,
      ...(info.state === 'paused' ? { pausedAt: configuration.pausedAt ?? new Date().toISOString() } : {}),
      ...(recoveredBuilder ? { isBuilder: true } : {}),
      ...(recoveredTemplateBuilder ? { isTemplateBuilder: true } : {}),
      ...(recoveredVelos ? { isVelos: true } : {}),
      ...(recoveredManagedDatabase ? { isManagedDatabase: true } : {}),
      ...(recoveredHardMax !== undefined ? { hardMaxLifetimeSeconds: recoveredHardMax } : {}),
      ...(recoveredMeta === undefined ? {} : { metadata: recoveredMeta }),
      // A restart must never void previously delivered customer usage.
      firstGuestContactAt: info.startedAt, lastGuestContactAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    }
    // A different, already-running replica may not have seen this token at boot.
    // Native ownership metadata has been verified above before re-arming the lane.
    if (stored.trafficToken !== null) registerSandboxTrafficToken(info.sandboxId, stored.trafficToken)
    this.sandboxes.set(info.sandboxId, record)
    return record
  }

  private async recoverOne(sandboxId: string): Promise<SandboxRecord | undefined> {
    const stored = await this.tokenStore.get(sandboxId)
    if (!stored) return undefined
    try { return this.recoverRecord(await this.driver.getInfo(sandboxId), stored) }
    catch (error) { if (error instanceof AppError && error.statusCode === 404) return undefined; throw error }
  }

  /** Refresh durable attribution against this inventory, including later creates
   * from another replica. Never adopt a native guest without a matching row.
   */
  private async recoverInventory(inventory: DriverSandboxInfo[]): Promise<void> {
    const persisted = new Map((await this.tokenStore.all()).map((row) => [row.sandboxId, row]))
    for (const info of inventory) {
      const stored = persisted.get(info.sandboxId)
      if (stored && !this.sandboxes.has(info.sandboxId)) this.recoverRecord(info, stored)
    }
  }

  /** Restore once before admission/list so a restart cannot reset host/project quotas (single-flight). */
  private async recoverSandboxes(): Promise<void> {
    if (this.recoveryComplete) return
    this.recoveryPromise ??= (async () => {
      const persisted = new Map((await this.tokenStore.all()).map((row) => [row.sandboxId, row]))
      if (persisted.size) for (const info of await this.driver.list()) {
        const stored = persisted.get(info.sandboxId)
        if (stored && !this.sandboxes.has(info.sandboxId)) this.recoverRecord(info, stored)
      }
      this.recoveryComplete = true
    })().finally(() => {
      this.recoveryPromise = undefined
    })
    await this.recoveryPromise
  }

  private async assertOwnedSandbox(
    user: AuthenticatedUser,
    sandboxId: string,
    opts?: { allowExternalVelosRead?: boolean },
  ): Promise<SandboxRecord> {
    const record = this.sandboxes.get(sandboxId) ?? await this.recoverOne(sandboxId)
    if (!record) throw sandboxNotFound(sandboxId)
    if (record.isBuilder) {
      if (!(hostedReleaseActor in user)) throw sandboxNotFound(sandboxId)
      if ((record.organizationId ?? record.ownerSub) !== this.billing.subjectOf(user)) throw sandboxNotFound(sandboxId)
      return record
    }
    const isInternalDb = managedDatabaseActor in user
    const isInternalVelos = velosRuntimeActor in user
    if (record.isManagedDatabase) {
      if (!isInternalDb) throw sandboxNotFound(sandboxId)
      const recordSubject = record.organizationId ?? record.ownerSub
      const actorSubject = this.billing.subjectOf(user)
      if (recordSubject !== actorSubject) throw sandboxNotFound(sandboxId)
      return record
    }
    if (record.isVelos) {
      if (isInternalVelos) {
        const recordSubject = record.organizationId ?? record.ownerSub
        const actorSubject = this.billing.subjectOf(user)
        if (recordSubject !== actorSubject) throw sandboxNotFound(sandboxId)
        return record
      }
      if (!opts?.allowExternalVelosRead) throw sandboxNotFound(sandboxId)
    }
    if (!(await this.projectResolver.canAccessResource(user, record))) {
      throw sandboxNotFound(sandboxId)
    }
    return record
  }

  private async catalogRecords(reference?: string, user?: AuthenticatedUser): Promise<TemplateRecord[]> {
    const records = reference !== undefined && user && this.templateStore.lookup
      ? await this.templateStore.lookup(reference,user.organizationId?'org:'+user.organizationId:'user:'+user.sub)
      : await this.templateStore.all()
    // The configured default is the only implicit platform grant. Everything
    // else requires explicit publication in the durable registry.
    if (!records.some(r => r.templateId === this.defaultTemplate)) records.push({
      templateId: this.defaultTemplate, source: 'platform', ownerSub: '',
      organizationId: null, projectId: null, createdAt: '', image: '', buildId: '',
      alias: null, published: true, name: 'Base',
    })
    if (this.internalTemplate && this.internalTemplate !== this.defaultTemplate && !records.some(r => r.templateId === this.internalTemplate)) records.push({
      templateId: this.internalTemplate, source: 'platform', ownerSub: '', organizationId: null, projectId: null,
      createdAt: '', image: '', buildId: '', alias: null, published: false, name: 'Velos Agent runtime',
    })
    return records
  }

  private async ownTemplate(user: AuthenticatedUser, reference: string): Promise<TemplateRecord> {
    const cached = this.platformTemplateCache.get(reference)
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return cached.record
    }
    const records = await this.catalogRecords(reference,user)
    const direct = records.find(r => r.templateId === reference)
    const platform = records.find(r => r.source === 'platform' && r.published && r.alias === reference)
    const privateAlias = records.find(r => r.source === 'user' && r.alias === reference &&
      (user.organizationId ? r.organizationId === user.organizationId : r.organizationId === null && r.ownerSub === user.sub))
    const record = direct ?? platform ?? privateAlias
    if (!record || (record.source === 'platform' ? !record.published : !(await this.projectResolver.canAccessResource(user, record)))) {
      throw notFound(`Template ${reference} was not found.`)
    }
    if (record.source === 'platform' && record.published) {
      const expiresAt = Date.now() + 15_000
      this.platformTemplateCache.set(reference, { record, expiresAt })
      this.platformTemplateCache.set(record.templateId, { record, expiresAt })
      if (record.alias) this.platformTemplateCache.set(record.alias, { record, expiresAt })
    }
    return record
  }

  private async assertOwnedTemplate(user: AuthenticatedUser, reference: string): Promise<TemplateRecord> {
    const record = await this.ownTemplate(user, reference)
    if (record.source !== 'user') throw notFound(`Template ${reference} was not built through this API, so it cannot be changed here.`)
    return record
  }

  private async assertBootableTemplate(user: AuthenticatedUser, reference: string): Promise<string> {
    if (this.templateKind(reference) === 'snapshot') {
      await this.assertOwnedSnapshot(user, reference)
      return reference
    }
    return (await this.ownTemplate(user, reference)).templateId
  }

  private async registerSnapshot(record: SnapshotRecord): Promise<void> {
    try { await this.storageStore.insert('snapshot', record.snapshotId, record) }
    catch (error) {
      try { await this.cubeApi.deleteTemplate(record.snapshotId) }
      catch (cleanupError) { this.log.error({ err: cleanupError, snapshotId: record.snapshotId }, 'unregistered snapshot cleanup requires reconciliation') }
      throw error
    }
  }

  private async registerVolume(record: VolumeRecord): Promise<void> {
    try { await this.storageStore.insert('volume', record.volumeId, record) }
    catch (error) {
      try { await this.cubeApi.deleteVolume(record.volumeId) }
      catch (cleanupError) { this.log.error({ err: cleanupError, volumeId: record.volumeId }, 'unregistered volume cleanup requires reconciliation') }
      throw error
    }
  }

  private async assertOwnedSnapshot(
    user: AuthenticatedUser,
    snapshotId: string,
  ): Promise<SnapshotRecord> {
    const record = await this.storageStore.get('snapshot', snapshotId)
    if (!record || !(await this.projectResolver.canAccessResource(user, record))) {
      throw notFound(`Snapshot ${snapshotId} was not found.`)
    }
    return record
  }

  /**
   * Ownership gate for every volume-scoped operation.
   *
   * 404 rather than 403, for the same reason as sandboxes — but here it matters
   * more. Volume names are chosen by the caller, so `data` or `models` is a
   * plausible guess at another tenant's volume; a distinguishable "exists but
   * forbidden" would confirm the guess.
   */
  private async assertOwnedVolume(user: AuthenticatedUser, volumeId: string): Promise<VolumeRecord> {
    const record = await this.storageStore.get('volume', volumeId)
    if (!record || !(await this.projectResolver.canAccessResource(user, record))) {
      throw notFound(`Volume ${volumeId} was not found.`)
    }
    return record
  }

  private volumeToDto(record: VolumeRecord): Volume {
    return {
      volumeId: record.volumeId,
      name: record.name,
      createdAt: record.createdAt,
      ...(record.driver === undefined ? {} : { driver: record.driver }),
    }
  }

  /**
   * @param record the caller's registry entry, when there is one. Only the
   * lifecycle fields are read from it, and only where upstream said nothing —
   * CubeAPI echoes no lifecycle on any read, so without this every sandbox would
   * report an unknown disposition even the one this process just set.
   */
  private toDto(info: DriverSandboxInfo, record?: SandboxRecord): SandboxDto {
    let effectiveMeta = info.metadata
    if (record?.claimedFromWarmPool === true) {
      effectiveMeta = {}
      for (const [k, v] of Object.entries(info.metadata)) {
        if (
          k === WARM_POOL_METADATA_KEY ||
          k === WARM_POOL_EPOCH_METADATA_KEY ||
          (k === WARM_POOL_SYSTEM_METADATA_KEY && v === WARM_POOL_SYSTEM_METADATA_VALUE)
        ) {
          continue
        }
        effectiveMeta[k] = v
      }
      if (record.metadata) Object.assign(effectiveMeta, record.metadata)
    }
    const dto: SandboxDto = {
      sandboxId: info.sandboxId,
      template: info.templateId,
      state: info.state,
      metadata: effectiveMeta,
      startedAt: record?.claimedFromWarmPool === true ? record.createdAt : info.startedAt,
    }
    if (info.endAt) dto.endAt = info.endAt
    if (record?.timeoutSeconds !== undefined) dto.timeoutSeconds = record.timeoutSeconds
    if (this.billing.enforcesEntitlements && !record?.isManagedDatabase) {
      const hardMax = record?.hardMaxLifetimeSeconds ?? parseHardMaxFromMetadata(info.metadata)
      if (hardMax !== undefined && hardMax > 0) {
        const startedMs = Date.parse(info.startedAt || record?.createdAt || '')
        if (Number.isFinite(startedMs)) {
          const hardEndMs = startedMs + hardMax * 1000
          const existingEndMs = dto.endAt ? Date.parse(dto.endAt) : Number.NaN
          if (!Number.isFinite(existingEndMs) || existingEndMs > hardEndMs) {
            dto.endAt = new Date(hardEndMs).toISOString()
          }
        }
        if (dto.timeoutSeconds === -1 || (dto.timeoutSeconds !== undefined && dto.timeoutSeconds > hardMax)) {
          dto.timeoutSeconds = hardMax
        }
      }
    }
    if (info.envdVersion) dto.envdVersion = info.envdVersion
    if (info.cpuCount !== undefined) dto.cpuCount = info.cpuCount
    if (info.memoryMB !== undefined) dto.memoryMB = info.memoryMB
    if (info.alias) dto.alias = info.alias
    if (info.restartStatus !== undefined) dto.restartStatus = info.restartStatus
    if (info.allowInternetAccess !== undefined) dto.allowInternetAccess = info.allowInternetAccess
    // Upstream first, this process's record second: if a deployment ever does start
    // reporting a lifecycle, what it says about a live MicroVM beats what we asked
    // for at boot.
    const autoPause = info.autoPause ?? record?.autoPause
    const autoResume = info.autoResume ?? record?.autoResume
    if (autoPause !== undefined) dto.autoPause = autoPause
    if (autoResume !== undefined) dto.autoResume = autoResume
    // Registry view only, same honesty rule as the lifecycle fields: absent means
    // this process cannot tell (pre-restart, foreign). The authoritative answer is
    // the durable store, which `GET /preview-urls` reads.
    if (record?.exposure !== undefined) dto.exposure = record.exposure
    if (record?.projectId != null) dto.projectId = record.projectId
    if (info.domain) dto.domain = info.domain
    if (info.volumeMounts && info.volumeMounts.length > 0) dto.volumeMounts = info.volumeMounts
    return dto
  }

  /** Registry-backed view, used when a live read is unnecessary or impossible. */
  private recordToDto(record: SandboxRecord, state: SandboxDto['state']): SandboxDto {
    return {
      sandboxId: record.sandboxId,
      template: record.template,
      state,
      metadata: {},
      startedAt: record.createdAt,
      ...(record.timeoutSeconds === undefined ? {} : { timeoutSeconds: record.timeoutSeconds }),
      ...(record.exposure === undefined ? {} : { exposure: record.exposure }),
      ...(record.projectId == null ? {} : { projectId: record.projectId }),
      ...(record.autoPause === undefined ? {} : { autoPause: record.autoPause }),
      ...(record.autoResume === undefined ? {} : { autoResume: record.autoResume }),
    }
  }

  /**
   * The driver this service talks to, exposed for one purpose: a probe that has to
   * exercise the *same* transport the request path uses. A canary that built its own
   * client would prove something about the canary.
   *
   * Read-only, and named for that purpose rather than `driver`, so it does not read
   * as an invitation for a route to reach around the service.
   */
  get probeDriver(): SandboxDriver {
    return this.driver
  }

  async resolveBillingProject(user: AuthenticatedUser, requested?: string, resourceId?: string): Promise<string | null> {
    return resourceId ? (await this.assertOwnedSandbox(user, resourceId)).projectId : this.projectResolver.resolveForCreate(user, requested)
  }

  private async assertProjectBudget(subject: string, projectId: string | null): Promise<void> {
    if (projectId === null) return
    const limits = await this.projectResolver.projectLimits(projectId)
    if (limits) await this.billing.assertProjectSpend(subject, projectId, limits.monthlySpendCapMicros)
  }

  /**
   * Verifies ownership and enforces the owning project's monthly spend cap
   * before allowing billable guest execution, mutations, or deadline extensions.
   */
  private async assertOwnedSandboxBudget(
    user: AuthenticatedUser,
    sandboxId: string,
    opts?: { allowExternalVelosRead?: boolean },
  ): Promise<SandboxRecord> {
    const record = await this.assertOwnedSandbox(user, sandboxId, opts)
    await this.assertProjectBudget(record.organizationId ?? record.ownerSub, record.projectId)
    return record
  }

  /**
   * Pop a warm-pool VM only after confirming Cube still reports it running.
   * A pool entry can be killed behind this process's back (e.g. an overlapping
   * instance reaped prior-boot VMs, or an operator/manual kill) while it remains
   * in the local ready bucket. Handing such an entry to a caller produces a
   * sandbox id that 502s on the very first envd request, so discard dead
   * candidates and fall through to the next warm entry or a cold boot.
   */
  private async claimLiveWarmSandbox(
    template: string,
    autoPause: boolean,
    resources?: { cpuMilli?: number; memoryMib?: number },
  ): Promise<DriverSandboxInfo | undefined> {
    if (this.warmPool === undefined) return undefined
    const maxAttempts = Math.max(1, this.warmPool.stats().targetSize)
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidate = this.warmPool.claim(template, autoPause, resources)
      if (candidate === undefined) return undefined
      try {
        const live = await this.driver.getInfo(candidate.sandboxId)
        if (live.state === 'running') return candidate
        this.log.warn(
          { sandboxId: candidate.sandboxId, state: live.state },
          'discarding warm-pool sandbox that is not running',
        )
      } catch (err) {
        this.log.warn(
          { sandboxId: candidate.sandboxId, err },
          'discarding warm-pool sandbox that is no longer reachable',
        )
      }
      await this.driver.kill(candidate.sandboxId).catch(() => undefined)
      this.driver.forget(candidate.sandboxId)
    }
    return undefined
  }

  async createSandbox(user: AuthenticatedUser, body: CreateSandboxBody, internal = false, startClass: SandboxStartClass = 'free'): Promise<CreateSandboxResponse> {
    if (!internal && !(hostedReleaseActor in user)) {
      assertNoReservedMetadata(body.metadata)
    }
    if (this.miningPoolBlockEnabled && ANTI_MINING_DENY_TARGETS.length > 0) {
      body = { ...body, network: mergeAntiMiningDenyOut(body.network) }
    }
    const projectIdPromise = this.projectResolver.resolveForCreate(user, body.projectId)
    const volumeLocks = (body.volumeMounts ?? []).map(mount => `volume:${mount.name}`)
    if (volumeLocks.length > 0) {
      const projectId = await projectIdPromise
      return this.withResourceLocks(
        volumeLocks,
        () => this.createSandboxAdmitted(user, body, internal, projectId, startClass),
      )
    }
    // No global per-user/per-project lock around MicroVM boot: only the fast
    // quota reservation step inside `createSandboxAdmitted` synchronizes slots,
    // allowing 50-250+ parallel sandbox creates to boot concurrently.
    return this.createSandboxAdmitted(user, body, internal, projectIdPromise, startClass)
  }

  private async bootSandbox(tier: SandboxStartClass, options: Parameters<SandboxDriver['create']>[0], memoryMib?: number,
    hosted?: HostedSandboxStart, storageMibOverride?: number): Promise<DriverSandboxInfo> {
    const boot = async () => {
      if (!hosted) return this.driver.create(options)
      await hosted.beforeBoot?.()
      const remainingMs = Math.floor((hosted.notAfter - Date.now()) / 1000) * 1000
      if (remainingMs <= 0) throw conflict('The sandbox deadline has expired.')
      return this.driver.create({ ...options, timeoutMs: Math.min(options.timeoutMs, remainingMs) })
    }
    if (!this.startAdmission) return boot()
    if (memoryMib === undefined) {
      const template = await this.getCachedTemplateDetail(options.template)
      memoryMib = templateMemoryMib(template?.createRequest)
    }
    return this.startAdmission.start(tier, boot, { memoryMib, storageMib: hosted?.storageMib ?? storageMibOverride })
  }

  private async wakeSandbox(
    sandboxId: string,
    options: Parameters<CubeApiClient['resumeSandbox']>[1],
    startClass: SandboxStartClass,
  ): ReturnType<CubeApiClient['resumeSandbox']> {
    const wake = () => this.cubeApi.resumeSandbox(sandboxId, options)
    if (!this.startAdmission) return wake()
    const info = await this.driver.getInfo(sandboxId)
    // Use the existing resume-noop branch to renew a running guest without
    // sending a native wake that could race with its automatic pause.
    if (info.state === 'running') throw badRequest('The sandbox is already running.')
    if (info.state === 'pausing') throw conflict('Wait for the sandbox to finish pausing.')
    const memoryMib = info.memoryMB
    if (info.state !== 'paused' || memoryMib === undefined || !Number.isFinite(memoryMib) || memoryMib <= 0) {
      throw upstreamUnavailable('Sandbox memory requirements are temporarily unavailable. Retry shortly.', 5)
    }
    return this.startAdmission.start(startClass, wake, { memoryMib, resume: true })
  }

  /**
   * Pi's guest image can return from native create just before CubeProxy/envd is
   * ready to accept a PTY write. Prove the same input/output path the user will
   * use before reporting a successful create, retrying only transient startup
   * failures and keeping the whole gate bounded.
   */
  private async ensurePiAgentTerminalReady(sandboxId: string): Promise<void> {
    // Pi's first envd/PTy route can lag the Cube create response while the
    // sandbox proxy registers its per-sandbox route. Production testing saw the
    // route recover after ~15 seconds, so leave a 30-second bounded window.
    const deadline = Date.now() + 30_000
    let attempt = 0
    let lastError: unknown

    while (Date.now() < deadline) {
      let session: Awaited<ReturnType<SandboxDriver['openPty']>> | undefined
      let timeout: NodeJS.Timeout | undefined
      let resolveOutput!: () => void
      let output = ''
      let markerSeen = false
      const outputReady = new Promise<void>((resolve) => { resolveOutput = resolve })

      try {
        const remaining = deadline - Date.now()
        session = await this.driver.openPty(sandboxId, {
          cols: 80,
          rows: 24,
          timeoutMs: Math.min(4_000, remaining),
          cwd: '/workspace',
          onData: (chunk) => {
            output = (output + Buffer.from(chunk).toString('utf8')).slice(-1024)
            if (!markerSeen && output.includes(PI_AGENT_PTY_READY_MARKER)) {
              markerSeen = true
              resolveOutput()
            }
          },
        })
        await session.sendInput(Buffer.from(PI_AGENT_PTY_PROBE, 'utf8'))

        if (!markerSeen) {
          const waitMs = Math.max(1, Math.min(2_000, deadline - Date.now()))
          await Promise.race([
            outputReady,
            new Promise<void>((_resolve, reject) => {
              timeout = setTimeout(() => reject(new AppError(504, 'sandbox_timeout', 'Pi Agent terminal readiness probe timed out.')), waitMs)
            }),
          ])
        }
        return
      } catch (error) {
        lastError = error
        if (!retryableSandboxStartupError(error)) throw error
      } finally {
        if (timeout) clearTimeout(timeout)
        if (session) {
          await session.kill().catch(() => false)
          session.dispose()
        }
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      this.log.warn({ sandboxId, attempt: attempt + 1, err: lastError }, 'Pi Agent terminal is still starting; retrying PTY probe')
      await delay(Math.min(150 * 2 ** attempt, 750, remaining))
      attempt += 1
    }

    throw new AppError(503, 'upstream_unavailable',
      'Pi Agent started, but its terminal did not become ready. The incomplete sandbox was reclaimed; retry shortly.',
      { cause: lastError, retryAfterSeconds: 5 })
  }

  private async createSandboxAdmitted(user: AuthenticatedUser, body: CreateSandboxBody, internal: boolean, projectIdOrPromise: string | null | Promise<string | null>, startClass: SandboxStartClass): Promise<CreateSandboxResponse> {
    const projectIdPromise = Promise.resolve(projectIdOrPromise)
    projectIdPromise.catch(() => {})
    await this.recoverSandboxes()

    const subject = this.billing.subjectOf(user)
    const exposure = body.exposure ?? 'restricted'
    const autoPause = body.autoPause ?? this.defaultAutoPause
    if (body.idleTimeoutSeconds !== undefined && autoPause === false) {
      await projectIdPromise
      throw badRequest('idleTimeoutSeconds requires autoPause to be enabled.')
    }
    const isBuilder =
      hostedReleaseActor in user &&
      hostedBuildActor in user &&
      exposure === 'restricted' &&
      autoPause === false
    // Only trusted internal creates from VelosService can claim a dedicated Velos slot.
    const isVelos =
      internal &&
      !isBuilder &&
      typeof body.metadata?.['velos.conversation'] === 'string' &&
      body.metadata['velos.conversation'].length > 0
    // Only trusted internal creates from ManagedDatabaseService can boot the
    // dedicated Managed PostgreSQL runtime image without publishing it as a
    // generic customer sandbox template.
    const isManagedDatabase =
      internal &&
      !isBuilder &&
      body.metadata?.corevelos_managed_service === 'postgres' &&
      typeof body.metadata?.corevelos_managed_database_id === 'string' &&
      body.metadata.corevelos_managed_database_id.length > 0
    const isReplacement =
      hostedReleaseActor in user &&
      !isBuilder &&
      body.metadata?.corevelosHostedReplacement === 'true'
    const isHostedRuntime = hostedReleaseActor in user && !isBuilder

    const reference = body.template ?? this.defaultTemplate
    // Before anything else, and before the quota slot below: a template belonging
    // to another tenant — or a snapshot of their disk — is reported absent rather
    // than booted. See `assertBootableTemplate`.
    // Resolve project access, template access, and start-class policy concurrently
    // to eliminate serial DB RTTs while preserving project-first error precedence.
    const startClassPromise: Promise<SandboxStartClass> = startClass === 'paid'
      ? Promise.resolve('paid')
      : Promise.resolve(this.billing.startClassFor?.(subject)).then((c) => c ?? 'free')
    startClassPromise.catch(() => {})
    const templateResolvePromise: Promise<{ template: string; piAgentTemplate: boolean }> = (async () => {
      if (internal && reference === this.internalTemplate) {
        return { template: reference, piAgentTemplate: false }
      }
      if (isManagedDatabase && this.templateKind(reference) !== 'snapshot') {
        try {
          const templateRecord = await this.ownTemplate(user, reference)
          return { template: templateRecord.templateId, piAgentTemplate: false }
        } catch {
          return { template: reference, piAgentTemplate: false }
        }
      }
      if (this.templateKind(reference) === 'snapshot') {
        return { template: await this.assertBootableTemplate(user, reference), piAgentTemplate: false }
      }
      const templateRecord = await this.ownTemplate(user, reference)
      return {
        template: templateRecord.templateId,
        piAgentTemplate: templateRecord.source === 'platform' && templateRecord.alias === PI_AGENT_TEMPLATE_ALIAS,
      }
    })()
    templateResolvePromise.catch(() => {})

    const projectId = await projectIdPromise
    const tenantId = !isBuilder && projectId !== null && typeof body.metadata?.tenant_id === 'string' && body.metadata.tenant_id.length > 0
      ? body.metadata.tenant_id
      : null
    const claimedTenantKey = tenantId !== null && projectId !== null ? this.tenantKey(subject, projectId, tenantId) : null
    const { template, piAgentTemplate } = await templateResolvePromise
    let requestedCpuMilli: number | undefined = body.cpu
    let requestedMemoryMib: number | undefined = body.memory
    let baseDiskMib: number | undefined
    let cachedTemplateDetail: CubeTemplateDetail | undefined
    const requestedRootfsSizeMib = body.rootfsSize !== undefined ? parseRootfsSizeMib(body.rootfsSize) : undefined
    if (
      this.billing.enforcesEntitlements ||
      this.startAdmission ||
      this.warmPool?.targetResources !== undefined ||
      body.cpu !== undefined ||
      body.memory !== undefined ||
      body.rootfsSize !== undefined ||
      body.network !== undefined
    ) {
      const tplDetail = await this.getCachedTemplateDetail(template)
      cachedTemplateDetail = tplDetail
      const baseCpu = templateCpuMilli(tplDetail?.createRequest)
      const baseMem = templateMemoryMib(tplDetail?.createRequest)
      const maxCpu = templateMaxCpuMilli(tplDetail?.createRequest)
      const maxMem = templateMaxMemoryMib(tplDetail?.createRequest)
      requestedCpuMilli = body.cpu ?? baseCpu
      requestedMemoryMib = body.memory ?? baseMem
      baseDiskMib = templateDiskMib(tplDetail?.createRequest)
      if (tplDetail && (body.cpu !== undefined || body.memory !== undefined)) {
        const bootCpuCeil = baseCpu === undefined ? undefined : Math.ceil(baseCpu / 1_000) * 1_000
        const effectiveMaxCpu = maxCpu !== undefined && bootCpuCeil !== undefined
          ? Math.max(maxCpu, bootCpuCeil)
          : maxCpu ?? baseCpu
        const effectiveMaxMem = maxMem !== undefined && baseMem !== undefined
          ? Math.max(maxMem, baseMem)
          : maxMem ?? baseMem
        if (body.cpu !== undefined) {
          if (baseCpu !== undefined && body.cpu < baseCpu) {
            throw badRequest(`Requested CPU (${body.cpu / 1000} vCPU) is below the template baseline (${baseCpu / 1000} vCPU).`)
          }
          if (effectiveMaxCpu !== undefined && body.cpu > effectiveMaxCpu) {
            throw badRequest(`Requested CPU (${body.cpu / 1000} vCPU) exceeds the template limit (${effectiveMaxCpu / 1000} vCPU).`)
          }
        }
        if (body.memory !== undefined) {
          if (baseMem !== undefined && body.memory < baseMem) {
            throw badRequest(`Requested memory (${body.memory} MiB) is below the template baseline (${baseMem} MiB).`)
          }
          if (effectiveMaxMem !== undefined && body.memory > effectiveMaxMem) {
            throw badRequest(`Requested memory (${body.memory} MiB) exceeds the template limit (${effectiveMaxMem} MiB).`)
          }
          if (baseMem !== undefined && body.memory !== baseMem && (body.memory - baseMem) % 128 !== 0) {
            throw badRequest(`Requested memory growth from ${baseMem} MiB must be a 128 MiB multiple.`)
          }
        }
      }
    }
    if (
      baseDiskMib !== undefined &&
      requestedRootfsSizeMib !== undefined &&
      requestedRootfsSizeMib < baseDiskMib
    ) {
      const reqLabel = requestedRootfsSizeMib % 1024 === 0 ? `${requestedRootfsSizeMib / 1024} GiB` : `${requestedRootfsSizeMib} MiB`
      const baseLabel = baseDiskMib % 1024 === 0 ? `${baseDiskMib / 1024} GiB` : `${baseDiskMib} MiB`
      throw badRequest(
        `Requested disk size (${reqLabel}) is below the template baseline (${baseLabel}). Root disk resize is scale-up only.`,
      )
    }
    const upstreamRootfsSize =
      body.rootfsSize !== undefined &&
      (baseDiskMib === undefined || requestedRootfsSizeMib === undefined || requestedRootfsSizeMib > baseDiskMib)
        ? body.rootfsSize
        : undefined
    const timeoutSeconds = body.timeoutSeconds ?? this.defaultSandboxTimeoutSeconds
    const isTemplateBuilder =
      !isBuilder &&
      !isVelos &&
      body.metadata?.['corevelos.templateBuild'] === 'true' &&
      exposure === 'restricted' &&
      autoPause === false &&
      body.autoResume !== true &&
      (body.volumeMounts?.length ?? 0) === 0 &&
      timeoutSeconds > 0 &&
      timeoutSeconds <= TEMPLATE_BUILD_MAX_SECONDS

    // Mounts are resolved before claiming a quota slot so a mistyped volume name
    // fails fast without touching slot counters.
    const [mounts, effectiveStartClass] = await Promise.all([
      this.resolveVolumeMounts(user, body.volumeMounts),
      startClassPromise,
    ])
    let releaseTemplateBuildSlot: (() => void) | undefined
    if (isTemplateBuilder) {
      await this.assertCreateEntitlements(subject, user, {
        isTemplateBuilder: true,
        ...(requestedCpuMilli !== undefined ? { requestedCpuMilli } : {}),
        ...(requestedMemoryMib !== undefined ? { requestedMemoryMib } : {}),
        ...(requestedRootfsSizeMib !== undefined ? { requestedRootfsSizeMib } : {}),
      })
      const buildPolicy = await this.billing.getBuildEntitlements?.(subject).catch(() => null)
      const maxPerWorkspace = buildPolicy?.maxConcurrentBuilds ?? this.templateMaxConcurrentBuilds
      releaseTemplateBuildSlot = await this.templateBuildQueue.acquire({
        subject,
        startClass: effectiveStartClass,
        maxPerWorkspace,
      })
    }

    let info: DriverSandboxInfo
    let record: SandboxRecord
    let userMetadata: Record<string, string> | undefined
    try {
      // Short critical section: ONLY check quotas/entitlements and atomically claim
      // in-flight slots under `withAdmission`, then release immediately so the
      // upstream MicroVM boot runs in true parallel across 50-250+ burst creates.
      await this.withAdmission(user.sub, projectId, async () => {
        if (this.usage(user.sub) >= this.maxSandboxesPerUser) {
          throw quotaExceeded(
            `You already hold ${this.maxSandboxesPerUser} sandboxes. Kill one before creating another.`,
            { limit: this.maxSandboxesPerUser },
            5,
          )
        }
        const capacityPromise = this.assertProjectCapacity(subject, projectId, 'creating')
        capacityPromise.catch(() => {})
        if (isTemplateBuilder) {
          // Re-verify template-build entitlements after acquiring the serialized
          // build queue slot so concurrent callers at the attempt cap cannot race past it.
          await this.assertCreateEntitlements(subject, user, {
            isTemplateBuilder: true,
            ...(requestedCpuMilli !== undefined ? { requestedCpuMilli } : {}),
            ...(requestedMemoryMib !== undefined ? { requestedMemoryMib } : {}),
            ...(requestedRootfsSizeMib !== undefined ? { requestedRootfsSizeMib } : {}),
          })
        } else {
          await this.assertCreateEntitlements(subject, user, {
            isBuilder,
            isVelos,
            isManagedDatabase,
            isReplacement,
            ...(requestedCpuMilli !== undefined ? { requestedCpuMilli } : {}),
            ...(requestedMemoryMib !== undefined ? { requestedMemoryMib } : {}),
            ...(requestedRootfsSizeMib !== undefined ? { requestedRootfsSizeMib } : {}),
            ...(!isBuilder && !isManagedDatabase && body.timeoutSeconds !== undefined && (!isHostedRuntime || body.timeoutSeconds === -1)
              ? { requestedTimeoutSeconds: body.timeoutSeconds }
              : {}),
          })
        }
        await capacityPromise
        if (tenantId !== null && projectId !== null && this.tenantQuotas) {
          await this.tenantQuotas.assertTenantCanStart(
            subject,
            projectId,
            tenantId,
            this.tenantRunningCount(subject, projectId, tenantId),
            async () => {
              await this.pauseTenantSandboxes(subject, projectId, tenantId)
            },
          )
        }
        this.pendingCreates.set(user.sub, (this.pendingCreates.get(user.sub) ?? 0) + 1)
        if (isVelos) this.subjectVelosPending.set(subject, (this.subjectVelosPending.get(subject) ?? 0) + 1)
        else if (!isBuilder && !isTemplateBuilder && !isManagedDatabase) this.subjectPending.set(subject, (this.subjectPending.get(subject) ?? 0) + 1)
        if (projectId !== null) this.projectPending.set(projectId, (this.projectPending.get(projectId) ?? 0) + 1)
        if (claimedTenantKey !== null) this.tenantPending.set(claimedTenantKey, (this.tenantPending.get(claimedTenantKey) ?? 0) + 1)
      }, subject)

      const hosted = hostedReleaseActor in user && hostedSandboxStart in user ? user[hostedSandboxStart] as HostedSandboxStart : undefined
      const enforcePolicyLifecycle = !isBuilder && !isTemplateBuilder && !isManagedDatabase && !(hostedReleaseActor in user)
      let policyIdleTimeout: number | undefined
      let policyPausedTtl: number | undefined
      let effectiveHardMaxLifetime: number | null | undefined
      let effectiveTimeoutSeconds = timeoutSeconds
      let createdSandboxId: string | undefined
      try {
        const [hardMaxLifetime, resolvedIdleTimeout, resolvedPausedTtl] = await Promise.all([
          isManagedDatabase ? null : this.billing.hardMaxLifetimeSecondsFor?.(subject),
          enforcePolicyLifecycle && autoPause ? this.billing.defaultIdleTimeoutSecondsFor?.(subject) : undefined,
          enforcePolicyLifecycle ? this.billing.defaultPausedTtlSecondsFor?.(subject) : undefined,
        ])
        policyIdleTimeout = resolvedIdleTimeout
        policyPausedTtl = resolvedPausedTtl
        effectiveHardMaxLifetime = isManagedDatabase
          ? null
          : isTemplateBuilder
            ? (hardMaxLifetime !== null && hardMaxLifetime !== undefined && hardMaxLifetime > 0
                ? Math.min(hardMaxLifetime, TEMPLATE_BUILD_MAX_SECONDS)
                : TEMPLATE_BUILD_MAX_SECONDS)
            : hardMaxLifetime
        if (!isManagedDatabase && !isBuilder && !isTemplateBuilder && body.timeoutSeconds !== undefined && (!isHostedRuntime || body.timeoutSeconds === -1)) {
          await this.assertTimeoutPolicyAllowed(subject, body.timeoutSeconds, effectiveHardMaxLifetime)
        }
        if (
          this.billing.enforcesEntitlements &&
          !isManagedDatabase &&
          effectiveHardMaxLifetime !== null &&
          effectiveHardMaxLifetime !== undefined &&
          effectiveHardMaxLifetime > 0
        ) {
          effectiveTimeoutSeconds =
            timeoutSeconds === -1
              ? effectiveHardMaxLifetime
              : Math.min(timeoutSeconds, effectiveHardMaxLifetime)
        }
        const canUseWarmPool =
          this.warmPool !== undefined &&
          !internal &&
          !isBuilder &&
          !isTemplateBuilder &&
          !isVelos &&
          !isManagedDatabase &&
          !isHostedRuntime &&
          !piAgentTemplate &&
          exposure === 'restricted' &&
          effectiveTimeoutSeconds > 0 &&
          (this.warmPool.targetResources !== undefined ||
            (body.cpu === undefined && body.memory === undefined)) &&
          body.rootfsSize === undefined &&
          body.backend === undefined &&
          body.envs === undefined &&
          mounts.length === 0 &&
          (body.network === undefined || isEmptyPolicy(body.network)) &&
          body.restartPolicy === undefined &&
          body.restartBackoff === undefined &&
          body.livenessProbe === undefined &&
          body.autoPauseMemory === undefined &&
          body.autoResume !== true

        const claimedWarm = canUseWarmPool
          ? await this.claimLiveWarmSandbox(template, autoPause, {
              ...(requestedCpuMilli === undefined ? {} : { cpuMilli: requestedCpuMilli }),
              ...(requestedMemoryMib === undefined ? {} : { memoryMib: requestedMemoryMib }),
            })
          : undefined
        const claimedFromWarmPool = claimedWarm !== undefined
        if (claimedWarm !== undefined) {
          const claimedIso = new Date().toISOString()
          const claimedEndIso = new Date(Date.now() + effectiveTimeoutSeconds * 1000).toISOString()
          info = {
            ...claimedWarm,
            startedAt: claimedIso,
            endAt: claimedEndIso,
          }
          // Apply the caller's exact deadline upstream without blocking the 201 hot path.
          void this.driver
            .setTimeout(info.sandboxId, effectiveTimeoutSeconds * 1000)
            .catch((err) =>
              this.log.warn(
                { sandboxId: info.sandboxId, timeoutSeconds: effectiveTimeoutSeconds, err },
                'failed to sync upstream timeout on claimed warm-pool sandbox',
              ),
            )
        } else {
          info = await this.bootSandbox(effectiveStartClass, {
            template,
            ...(body.cpu === undefined ? {} : { cpu: body.cpu }),
            ...(body.memory === undefined ? {} : { memory: body.memory }),
            ...(upstreamRootfsSize === undefined ? {} : { rootfsSize: upstreamRootfsSize }),
            timeoutMs: effectiveTimeoutSeconds * 1000,
            // Stamp the owner and the billed subject upstream too, so an operator
            // reading CubeAPI directly can attribute a MicroVM without this process's
            // registry - and so a reconciler sweep after a restart can bill it. The
            // project stamp is what lets that sweep re-attribute to the right project.
            metadata: {
              ...(body.metadata ?? {}),
              ...this.billing.attributionMetadata(user, projectId ?? undefined),
              ...(isBuilder ? { [BUILDER_METADATA_KEY]: 'true' } : {}),
              ...(effectiveHardMaxLifetime !== null && effectiveHardMaxLifetime !== undefined
                ? { [HARD_MAX_LIFETIME_METADATA_KEY]: String(effectiveHardMaxLifetime) }
                : {}),
            },
            ...(body.envs === undefined ? {} : { envs: body.envs }),
            ...(mounts.length === 0 ? {} : { volumeMounts: mounts }),
            autoPause,
            ...(body.backend === undefined ? {} : { backend: body.backend }),
            ...(body.restartPolicy === undefined ? {} : { restartPolicy: body.restartPolicy }),
            ...(body.restartBackoff === undefined ? {} : { restartBackoff: body.restartBackoff }),
            ...(body.livenessProbe === undefined ? {} : { livenessProbe: body.livenessProbe }),
            ...(body.autoPauseMemory === undefined ? {} : { autoPauseMemory: body.autoPauseMemory }),
            ...(body.autoResume === undefined ? {} : { autoResume: body.autoResume }),
            exposure,
            ...(body.network === undefined || isEmptyPolicy(body.network) ? {} : { network: body.network }),
            ...(cachedTemplateDetail === undefined ? {} : { cachedTemplateDetail }),
          }, requestedMemoryMib, hosted, isTemplateBuilder ? TEMPLATE_BUILD_STORAGE_MIB : undefined)
        }
        createdSandboxId = info.sandboxId
        if (piAgentTemplate) await this.ensurePiAgentTerminalReady(info.sandboxId)
        userMetadata = extractUserMetadata(body.metadata)
        const effectiveIdleTimeoutSeconds =
          policyIdleTimeout !== undefined && policyIdleTimeout > 0
            ? body.idleTimeoutSeconds !== undefined
              ? Math.min(body.idleTimeoutSeconds, policyIdleTimeout)
              : policyIdleTimeout
            : body.idleTimeoutSeconds
        const effectivePausedTtlSeconds =
          policyPausedTtl !== undefined && policyPausedTtl > 0
            ? body.pausedTtlSeconds !== undefined && body.pausedTtlSeconds > 0
              ? Math.min(body.pausedTtlSeconds, policyPausedTtl)
              : policyPausedTtl
            : (body.pausedTtlSeconds ?? this.defaultPausedTtlSeconds)
        record = {
          sandboxId: info.sandboxId,
          ownerSub: user.sub,
          organizationId: user.organizationId ?? null,
          projectId,
          template: info.templateId || template,
          createdAt: info.startedAt,
          timeoutSeconds: effectiveTimeoutSeconds,
          ...(effectiveHardMaxLifetime !== null && effectiveHardMaxLifetime !== undefined && effectiveHardMaxLifetime > 0
            ? { hardMaxLifetimeSeconds: effectiveHardMaxLifetime }
            : {}),
          exposure,
          autoPause,
          state: info.state ?? 'running',
          lastActivityAt: info.startedAt,
          ...(effectiveIdleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds: effectiveIdleTimeoutSeconds }),
          pausedTtlSeconds: effectivePausedTtlSeconds,
          ...(userMetadata === undefined ? {} : { metadata: userMetadata }),
          ...(isBuilder ? { isBuilder: true } : {}),
          ...(isTemplateBuilder ? { isTemplateBuilder: true } : {}),
          ...(isVelos ? { isVelos: true } : {}),
          ...(isManagedDatabase ? { isManagedDatabase: true } : {}),
          ...(claimedFromWarmPool ? { claimedFromWarmPool: true } : {}),
          ...(body.network === undefined || isEmptyPolicy(body.network) ? {} : { network: { policy: toPolicyView(body.network), appliedAt: new Date().toISOString() } }),
          ...(body.autoResume === undefined ? {} : { autoResume: body.autoResume }),
        }
        const usage = {
          subjectId: subject,
          sandboxId: info.sandboxId,
          allocation: this.billing.allocationOf(info),
          attributes: {
            template: record.template,
            source: claimedFromWarmPool ? 'warm_pool' : 'create',
            ...(isVelos ? { velos: 'true' } : {}),
            ...(isManagedDatabase ? { managedDatabase: 'true' } : {}),
            ...(isTemplateBuilder ? { templateBuild: 'true' } : {}),
            ...(userMetadata === undefined ? {} : { metadata: JSON.stringify(userMetadata) }),
            ...(userMetadata?.run_id ? { run_id: userMetadata.run_id } : {}),
            ...(userMetadata?.tenant_id ? { tenant_id: userMetadata.tenant_id } : {}),
          },
          openedByKeyId: this.billing.credentialKeyOf(user),
          projectId: projectId ?? undefined,
        }
        await Promise.all([
          this.tokenStore.upsert({
            sandboxId: info.sandboxId,
            exposure,
            trafficToken: info.trafficAccessToken ?? null,
            createdAt: Date.now(),
            configuration: this.durableConfiguration(record),
          }),
          this.billing.recorder.sandboxStarted(usage),
          this.events.publish({
            type: 'sandbox.created', subjectId: subject,
            ...(projectId == null ? {} : { projectId }),
            sandboxId: info.sandboxId, extra: { template: record.template },
          }),
        ])
        this.sandboxes.set(info.sandboxId, record)
      } catch (error) {
        const shouldAuditFailure = !(error instanceof AppError) || error.statusCode >= 500 ||
          error.code === 'upstream_unavailable' || error.code === 'request_timeout'
        let lifecycleLogs: string | undefined
        if (shouldAuditFailure && createdSandboxId) {
          lifecycleLogs = await this.getSandboxLifecycleLogsTail(createdSandboxId)
        }
        if (shouldAuditFailure) {
          const rawMsg = error instanceof Error ? error.message : String(error)
          const cleanMsg = redactDiagnosticText(rawMsg, 512)
          this.audit.record(user, {
            action: 'sandbox.create_failed',
            resourceType: 'sandbox',
            resourceId: createdSandboxId ?? `pending:${projectId ?? 'default'}`,
            details: {
              template,
              projectId,
              exposure,
              failure: cleanMsg,
              ...(error instanceof AppError ? { errorCode: error.code, statusCode: error.statusCode } : {}),
              ...(lifecycleLogs ? { lifecycleLogs } : {}),
            },
          })
        }
        if (createdSandboxId) {
          this.sandboxes.delete(createdSandboxId)
          try {
            await this.driver.kill(createdSandboxId)
            await this.tokenStore.delete(createdSandboxId).catch(() => undefined)
            await this.billing.recorder.sandboxVoided({ sandboxId: createdSandboxId }).catch(() => undefined)
            await hosted?.discarded?.(createdSandboxId)
          } catch (cleanupError) {
            this.log.error({ sandboxId: createdSandboxId, err: cleanupError }, 'failed to reclaim sandbox after post-boot initialization failure')
          } finally {
            this.driver.forget(createdSandboxId)
          }
        }
        throw error
      } finally {
        const pending = (this.pendingCreates.get(user.sub) ?? 1) - 1
        if (pending > 0) this.pendingCreates.set(user.sub, pending)
        else this.pendingCreates.delete(user.sub)
        if (isVelos) this.releaseSubjectVelosPending(subject)
        else if (!isBuilder && !isTemplateBuilder && !isManagedDatabase) this.releaseSubjectPending(subject)
        this.releaseProjectPending(projectId)
        this.releaseTenantPending(claimedTenantKey)
      }
    } finally {
      releaseTemplateBuildSlot?.()
    }
    if (record.idleTimeoutSeconds !== undefined) {
      this.lastUpstreamIdleRefreshAt.set(info.sandboxId, Date.now())
    }
    this.audit.record(user, {
      action: 'sandbox.create', resourceType: 'sandbox', resourceId: info.sandboxId,
      details: { template: record.template, exposure },
    })
    if (!isBuilder) this.onboarding.markVmCreated(user.sub)
    this.log.info(
      { sandboxId: info.sandboxId, template, ownerSub: user.sub, timeoutSeconds: record.timeoutSeconds },
      'sandbox created',
    )

    // Native creation programs the requested policy before starting guest CPUs.

    // With the record, so the 201 reports the lifecycle it was just asked for.
    // Upstream echoes none, and a create that answered `autoPause: undefined` to a
    // caller who set `autoPause: true` would read as "ignored".
    const dto: CreateSandboxResponse = this.toDto(info, record)
    // The token rides the create response exactly once — the same single-delivery
    // design upstream itself uses, and the reason the store above matters.
    if (info.trafficAccessToken !== undefined) dto.trafficAccessToken = info.trafficAccessToken
    return dto
  }

  /**
   * Copy a running sandbox into a new one.
   *
   * Two upstream calls with the service holding the pieces together, because
   * CubeAPI has no fork: a dirty-page snapshot of the parent, then a create whose
   * `templateID` is that snapshot's id. What comes out is a **full VM restore** —
   * measured against a real host, the child had the parent's tmpfs contents, the
   * parent's background `sleep` still running under the same pid, and an uptime that
   * continued from the parent's rather than starting at zero.
   *
   * The parent is left running and answering commands; the snapshot does not pause
   * it. The snapshot itself is not a temporary and is **not** cleaned up here: it is
   * the child's copy-on-write base, and upstream refuses to delete it while the
   * child holds a runtime ref, so it is reported back for the caller to remove once
   * the child is gone. The one case it *is* deleted is a create that fails, where
   * nothing references it and leaving it behind would be storage the caller never
   * asked for.
   */
  async forkSandbox(
    user: AuthenticatedUser,
    sandboxId: string,
    body: ForkSandboxBody,
    startClass: SandboxStartClass = 'free',
  ): Promise<ForkSandboxResponse> {
    assertNoReservedMetadata(body.metadata)
    const parent = await this.assertOwnedSandbox(user, sandboxId)
    const subject = parent.organizationId ?? parent.ownerSub
    return this.withResourceLocks(
      [...this.admissionKeys(user.sub, parent.projectId, subject), `sandbox-op:${sandboxId}`],
      () => this.forkSandboxAdmitted(user, sandboxId, body, startClass),
    )
  }

  private async forkSandboxAdmitted(user: AuthenticatedUser, sandboxId: string, body: ForkSandboxBody, startClass: SandboxStartClass): Promise<ForkSandboxResponse> {
    const parent = await this.assertOwnedSandbox(user, sandboxId)
    if (this.usage(user.sub) >= this.maxSandboxesPerUser) {
      throw quotaExceeded(
        `You already hold ${this.maxSandboxesPerUser} sandboxes. Kill one before forking another.`,
        { limit: this.maxSandboxesPerUser },
      )
    }

    // Read parent sizing and runtime preconditions before taking a snapshot or
    // checking policy limits, so an ineligible fork costs nothing and enforces
    // the parent's CPU/memory footprint against the subject's policy ceiling.
    const parentInfo = await this.driver.getInfo(sandboxId)
    if (parentInfo.metadata.corevelosHostedRelease) throw conflict('Managed release runtimes cannot be forked.')
    if (parentInfo.state !== 'running') {
      throw new AppError(
        409,
        'conflict',
        `Sandbox ${sandboxId} is ${parentInfo.state}. A fork captures a running MicroVM's memory, so resume it first.`,
      )
    }
    if ((parentInfo.volumeMounts ?? []).length > 0) {
      // The child inherits the parent's mount table along with its memory, so there
      // is no third option here: sharing the volume would put two independent
      // kernels on one non-cluster filesystem, and dropping the mount would hand the
      // child a mount point pointing at nothing it can reach.
      throw new AppError(
        409,
        'conflict',
        `Sandbox ${sandboxId} has volumes attached, and a fork cannot carry them: the child would inherit the same mounts, which means either two MicroVMs writing one filesystem or a mount point with nothing behind it. Fork a sandbox without volumes, or create a new one with the same mounts.`,
      )
    }

    const subject = parent.organizationId ?? parent.ownerSub
    const isManagedDatabase = parent.isManagedDatabase === true
    const parentCpuMilli = parentInfo.cpuCount !== undefined ? Math.round(parentInfo.cpuCount * 1000) : undefined
    await this.assertCreateEntitlements(subject, user, {
      isManagedDatabase,
      ...(parentCpuMilli !== undefined ? { requestedCpuMilli: parentCpuMilli } : {}),
      ...(parentInfo.memoryMB !== undefined ? { requestedMemoryMib: parentInfo.memoryMB } : {}),
      ...(!isManagedDatabase ? { requestedTimeoutSeconds: body.timeoutSeconds } : {}),
    })
    const hardMaxLifetime = isManagedDatabase ? null : await this.billing.hardMaxLifetimeSecondsFor?.(subject)
    if (!isManagedDatabase) {
      await this.assertTimeoutPolicyAllowed(subject, body.timeoutSeconds, hardMaxLifetime)
    }
    if (this.billing.assertCanCreateSnapshot) {
      await this.billing.assertCanCreateSnapshot(subject)
    }

    // The child inherits the parent's project, so the parent's project ceilings
    // bound the fork too — checked here, before the snapshot below is taken and
    // billed, so an over-cap fork costs nothing.
    await this.assertProjectCapacity(subject, parent.projectId, 'forking')
    const forkUserMetadata = extractUserMetadata(body.metadata ?? parent.metadata)
    const forkTenantId = parent.projectId !== null ? forkUserMetadata?.tenant_id : undefined
    const claimedTenantKey = forkTenantId && parent.projectId !== null
      ? this.tenantKey(subject, parent.projectId, forkTenantId)
      : null
    if (forkTenantId && parent.projectId !== null && this.tenantQuotas) {
      await this.tenantQuotas.assertTenantCanStart(
        subject,
        parent.projectId,
        forkTenantId,
        this.tenantRunningCount(subject, parent.projectId, forkTenantId),
        async () => {
          await this.pauseTenantSandboxes(subject, parent.projectId!, forkTenantId)
        },
      )
    }

    const inheritedPolicy = parent.network?.policy
    if (body.network === undefined && inheritedPolicy?.rules?.some(rule => rule.action.inject?.length)) {
      throw conflict('Forking a sandbox with injected credentials requires an explicit network policy containing fresh credentials.')
    }
    const requestedNetwork = body.network ?? (inheritedPolicy as SandboxNetworkPolicy | undefined)
    // A parent with no recorded policy was created on the deployment default, not
    // deliberately air-gapped. Omitting the policy keeps that default for the
    // child; synthesizing a deny-all fallback turned every ordinary fork offline.
    const miningBlocks = this.miningPoolBlockEnabled && ANTI_MINING_DENY_TARGETS.length > 0
    const forkNetwork = requestedNetwork === undefined
      ? (miningBlocks ? mergeAntiMiningDenyOut() : undefined)
      : (miningBlocks ? mergeAntiMiningDenyOut(requestedNetwork) : requestedNetwork)
    const timeoutSeconds = body.timeoutSeconds
    // Resolve durable exposure & start class BEFORE snapshotting or claiming pending slots so a
    // transient lookup error never leaks a billed snapshot or permanent concurrency slots, and a
    // missing token row never silently downgrades a restricted parent to public.
    const parentExposure = (await this.tokenStore.get(sandboxId))?.exposure ?? parent.exposure ?? 'restricted'
    const effectiveForkTimeoutSeconds =
      this.billing.enforcesEntitlements &&
      !isManagedDatabase &&
      hardMaxLifetime !== null &&
      hardMaxLifetime !== undefined &&
      hardMaxLifetime > 0
        ? (timeoutSeconds === -1 ? hardMaxLifetime : Math.min(timeoutSeconds, hardMaxLifetime))
        : timeoutSeconds
    const effectiveStartClass: SandboxStartClass = startClass === 'paid'
      ? 'paid'
      : (await this.billing.startClassFor?.(subject)) ?? 'free'

    const snapshotName = body.snapshotName ?? `fork-${sandboxId.slice(0, 8)}-${Date.now()}`
    const snapshot = await this.cubeApi.createSnapshot(sandboxId, { name: snapshotName, ...(body.snapshotMode === undefined ? {} : { mode: body.snapshotMode }) })
    const createdAt = new Date().toISOString()
    await this.registerSnapshot({
      snapshotId: snapshot.snapshotID,
      ownerSub: user.sub,
      organizationId: parent.organizationId,
      projectId: parent.projectId,
      sandboxId,
      createdAt,
    })
    // The fork's snapshot is billed like any other: it is the child's
    // copy-on-write base, it outlives this call, and it occupies real storage until
    // someone removes it. If the create below fails the snapshot is deleted and the
    // interval is closed with it, so a failed fork costs nothing.
    await this.billing.recorder.snapshotCreated({
      subjectId: subject,
      resourceId: snapshot.snapshotID,
      attributes: { sandboxId, source: 'fork' },
      at: createdAt,
      openedByKeyId: this.billing.credentialKeyOf(user),
      projectId: parent.projectId ?? undefined,
    })

    // Internal platform labels are stripped and re-derived cleanly below so
    // reserved annotations never leak across forks.
    const inherited = Object.fromEntries(
      Object.entries(parentInfo.metadata ?? {}).filter(([key]) => !isInternalMetadataKey(key)),
    )

    this.pendingCreates.set(user.sub, (this.pendingCreates.get(user.sub) ?? 0) + 1)
    this.subjectPending.set(subject, (this.subjectPending.get(subject) ?? 0) + 1)
    if (parent.projectId !== null) {
      this.projectPending.set(parent.projectId, (this.projectPending.get(parent.projectId) ?? 0) + 1)
    }
    if (claimedTenantKey !== null) {
      this.tenantPending.set(claimedTenantKey, (this.tenantPending.get(claimedTenantKey) ?? 0) + 1)
    }
    let info: DriverSandboxInfo
    let record: SandboxRecord
    let createdSandboxId: string | undefined
    try {
      info = await this.bootSandbox(effectiveStartClass, {
        template: snapshot.snapshotID,
        timeoutMs: effectiveForkTimeoutSeconds * 1000,
        metadata: {
          ...(body.metadata ?? inherited),
          ...this.billing.attributionMetadata(user, parent.projectId ?? undefined),
          ...(hardMaxLifetime !== null && hardMaxLifetime !== undefined
            ? { [HARD_MAX_LIFETIME_METADATA_KEY]: String(hardMaxLifetime) }
            : {}),
        },
        // Inherited only where this process actually knows the parent's disposition.
        // Upstream reports none, so an unknown one is left to the deployment default
        // rather than asserted as `kill`.
        ...(parent.autoPause === undefined ? {} : { autoPause: parent.autoPause }),
        ...(parent.autoResume === undefined ? {} : { autoResume: parent.autoResume }),
        exposure: parentExposure,
        ...(forkNetwork === undefined ? {} : { network: forkNetwork }),
      }, parentInfo.memoryMB)
      createdSandboxId = info.sandboxId

      record = {
        sandboxId: info.sandboxId,
        ownerSub: user.sub,
        organizationId: user.organizationId ?? null,
        projectId: parent.projectId,
        template: info.templateId || snapshot.snapshotID,
        createdAt: info.startedAt,
        timeoutSeconds: effectiveForkTimeoutSeconds,
        ...(hardMaxLifetime !== null && hardMaxLifetime !== undefined && hardMaxLifetime > 0
          ? { hardMaxLifetimeSeconds: hardMaxLifetime }
          : {}),
        ...(isManagedDatabase ? { isManagedDatabase: true } : {}),
        exposure: parentExposure,
        state: info.state ?? 'running',
        lastActivityAt: info.startedAt,
        ...(parent.idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds: parent.idleTimeoutSeconds }),
        ...(parent.pausedTtlSeconds === undefined ? {} : { pausedTtlSeconds: parent.pausedTtlSeconds }),
        ...(forkUserMetadata === undefined ? {} : { metadata: forkUserMetadata }),
        ...(forkNetwork === undefined ? {} : { network: { policy: toPolicyView(forkNetwork), appliedAt: new Date().toISOString() } }),
        ...(parent.autoPause === undefined ? {} : { autoPause: parent.autoPause }),
        ...(parent.autoResume === undefined ? {} : { autoResume: parent.autoResume }),
      }
      // The child's own token is a different secret from the parent's, and arrives
      // here exactly once — persist BEFORE admitting the sandbox so a DB failure reclaims the VM & snapshot.
      await this.tokenStore.upsert({
        sandboxId: info.sandboxId,
        exposure: parentExposure,
        trafficToken: info.trafficAccessToken ?? null,
        createdAt: Date.now(),
        configuration: this.durableConfiguration(record),
      })
      this.sandboxes.set(info.sandboxId, record)
    } catch (error) {
      if (createdSandboxId) {
        this.sandboxes.delete(createdSandboxId)
        try {
          await this.driver.kill(createdSandboxId)
          await this.billing.recorder.sandboxVoided({ sandboxId: createdSandboxId }).catch(() => undefined)
        } catch (killError) {
          this.log.error({ sandboxId: createdSandboxId, err: killError }, 'failed to reclaim forked sandbox after persistence failure')
        } finally {
          this.driver.forget(createdSandboxId)
        }
      }
      // Nothing references the snapshot anymore, so remove it best-effort.
      try {
        await this.cubeApi.deleteTemplate(snapshot.snapshotID)
        await this.storageStore.delete('snapshot', snapshot.snapshotID)
        await this.billing.recorder.snapshotDeleted({ resourceId: snapshot.snapshotID })
      } catch (cleanupError) {
        this.log.warn(
          { sandboxId, snapshotId: snapshot.snapshotID, err: cleanupError },
          'fork failed and its snapshot could not be removed',
        )
      }
      throw error
    } finally {
      const pending = (this.pendingCreates.get(user.sub) ?? 1) - 1
      if (pending > 0) this.pendingCreates.set(user.sub, pending)
      else this.pendingCreates.delete(user.sub)
      this.releaseSubjectPending(subject)
      this.releaseProjectPending(parent.projectId)
      this.releaseTenantPending(claimedTenantKey)
    }
    await this.billing.recorder.sandboxStarted({
      subjectId: subject,
      sandboxId: info.sandboxId,
      allocation: this.billing.allocationOf(info),
      attributes: {
        template: record.template,
        source: 'fork',
        parentSandboxId: sandboxId,
        ...(forkUserMetadata?.run_id ? { run_id: forkUserMetadata.run_id } : {}),
        ...(forkUserMetadata?.tenant_id ? { tenant_id: forkUserMetadata.tenant_id } : {}),
      },
      openedByKeyId: this.billing.credentialKeyOf(user),
      projectId: parent.projectId ?? undefined,
    })
    this.log.info(
      {
        sandboxId: info.sandboxId,
        parentSandboxId: sandboxId,
        snapshotId: snapshot.snapshotID,
        ownerSub: user.sub,
        timeoutSeconds,
      },
      'sandbox forked',
    )
    // A fork is a create; the event says so, with the parent for attribution.
    await this.events.publish({
      type: 'sandbox.created',
      subjectId: subject,
      ...(record.projectId === null ? {} : { projectId: record.projectId }),
      sandboxId: info.sandboxId,
      extra: { template: record.template, forkedFrom: sandboxId },
    })
    // The audit row is its own action: an operator asking "who copied this
    // machine" wants the fork, not a create whose details happen to name a parent.
    this.audit.record(user, {
      action: 'sandbox.fork',
      resourceType: 'sandbox',
      resourceId: info.sandboxId,
      details: { parentSandboxId: sandboxId, snapshotId: snapshot.snapshotID },
    })
    this.onboarding.markVmCreated(user.sub)

    return {
      ...this.toDto(info, record),
      ...(info.trafficAccessToken === undefined
        ? {}
        : { trafficAccessToken: info.trafficAccessToken }),
      forkedFrom: {
        sandboxId,
        snapshotId: snapshot.snapshotID,
        ...(snapshot.names === undefined ? {} : { snapshotNames: snapshot.names }),
        createdAt,
      },
    }
  }

  /**
   * Install a policy upstream and remember its redacted form.
   *
   * The credential values are collected before the call and handed to the client
   * purely so it can scrub them out of an error body: CubeMaster's 400s can quote
   * the request that caused them, and `httpError` copies that text into a message
   * the caller reads and the logger writes.
   */
  private async applyNetworkPolicy(
    record: SandboxRecord,
    policy: SandboxNetworkPolicy,
  ): Promise<AppliedNetworkPolicy> {
    if (this.miningPoolBlockEnabled && ANTI_MINING_DENY_TARGETS.length > 0) policy = mergeAntiMiningDenyOut(policy)
    // Cube can change the dataplane before synchronizing its L7 proxy. A failed
    // replacement therefore cannot leave the previous cached policy "known".
    delete record.network
    await this.tokenStore.setConfiguration(record.sandboxId, this.durableConfiguration(record))
    try {
      await this.cubeApi.updateSandboxNetwork(
        record.sandboxId,
        toUpstreamNetworkRequest(policy),
        collectPolicySecrets(policy),
      )
    } catch (error) {
      if (error instanceof AppError && error.statusCode >= 500) {
        throw new AppError(503, 'network_policy_unconfirmed', 'The network policy dependency could not confirm the update; applied state is unknown.', { cause: error })
      }
      throw error
    }
    const applied: AppliedNetworkPolicy = {
      policy: toPolicyView(policy),
      appliedAt: new Date().toISOString(),
    }
    record.network = applied
    await this.tokenStore.setConfiguration(record.sandboxId, this.durableConfiguration(record))
    this.log.info(
      {
        sandboxId: record.sandboxId,
        ownerSub: record.ownerSub,
        ruleCount: policy.rules?.length ?? 0,
        // Which headers a credential is injected into, never the credential. A
        // header name is the part an operator needs to debug a 401 from a
        // third-party API.
        injectedHeaders: (policy.rules ?? []).flatMap((rule) =>
          (rule.action.inject ?? []).map((entry) => entry.header),
        ),
        allowInternetAccess: policy.allowInternetAccess,
      },
      'egress policy applied',
    )
    return applied
  }

  /**
   * Replace a sandbox's egress policy, returning the redacted result.
   *
   * Full replacement: anything the body leaves out is cleared upstream. That is
   * CubeAPI's semantics, and it is reflected rather than softened — a merge would
   * mean this process's cache, which survives neither a restart nor a second
   * control-plane instance, silently decided what a policy contains.
   */
  async updateNetwork(
    user: AuthenticatedUser,
    sandboxId: string,
    policy: SandboxNetworkPolicy,
  ): Promise<SandboxNetworkState> {
    return this.withResourceLocks([`sandbox-op:${sandboxId}`], async () => {
      const record = await this.assertOwnedSandbox(user, sandboxId)
      const applied = await this.applyNetworkPolicy(record, policy)
      // Replacing the egress policy is a security-boundary change — an operator
      // asking "who opened this machine to the internet" is asking the audit
      // log. Rule counts and the default, never rule bodies: a credential can
      // hide in those, and this row is the most-copied file in the deployment.
      this.audit.record(user, {
        action: 'sandbox.network_policy',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: {
          ruleCount: policy.rules?.length ?? 0,
          allowInternetAccess: policy.allowInternetAccess,
        },
      })
      return {
        sandboxId,
        known: true,
        appliedAt: applied.appliedAt,
        policy: applied.policy,
      }
    })
  }

  /**
   * What this process can say about a sandbox's egress policy.
   *
   * CubeAPI exposes no read route — `PUT` is the only method on
   * `/sandboxes/{id}/network`, and no sandbox response carries the policy — so
   * this is a cache, and it says so. `known: false` also covers an unconfirmed
   * replacement; it does not mean "the sandbox is unrestricted":
   * a policy set before a restart, or by another instance, is still in force
   * upstream and invisible here.
   */
  async getNetwork(user: AuthenticatedUser, sandboxId: string): Promise<SandboxNetworkState> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    if (!record.network) return { sandboxId, known: false }
    return {
      sandboxId,
      known: true,
      appliedAt: record.network.appliedAt,
      policy: record.network.policy,
    }
  }

  // ── Volumes ─────────────────────────────────────────────────────────────

  /**
   * Turn requested mounts into driver mounts, refusing anything not the caller's.
   *
   * Registry-only on purpose: the check must be against who owns the volume, and
   * CubeAPI cannot answer that — its list has no owner field, so an upstream
   * existence check would happily confirm another tenant's volume.
   */
  get catalogStorageAvailable() {
    return this.defaultVolumeDriver === 'juicefs' && this.catalogVolumeService !== undefined
  }

  async withCatalogVolume<T>(user: AuthenticatedUser, volumeId: string, projectId: string,
    operation: (assertUnmounted: () => Promise<void>) => Promise<T>): Promise<T> {
    return this.withResourceLocks([`volume:${volumeId}`], async () => {
      const volume = await this.assertOwnedVolume(user, volumeId)
      if (volume.projectId !== projectId) throw notFound('Volume was not found in the selected project.')
      if (volume.driver !== 'juicefs') throw conflict('Catalog apps require a JuiceFS volume.')
      await this.cubeApi.getVolume(volumeId)
      return operation(() => this.assertCatalogVolumeUnmounted(volumeId))
    })
  }

  private async assertCatalogVolumeUnmounted(volumeId: string) {
    if ((await this.driver.list()).some(info => info.volumeMounts?.some(mount => mount.name === volumeId))) {
      throw conflict('The app volume is still mounted by another machine. Wait for that machine to stop.')
    }
  }

  private async resolveVolumeMounts(
    user: AuthenticatedUser,
    requested: VolumeMountInput[] | undefined,
  ): Promise<{ name: string; path: string; readOnly?: boolean }[]> {
    if (!requested || requested.length === 0) return []
    return Promise.all(
      requested.map(async (mount) => {
        await this.assertOwnedVolume(user, mount.name)
        const catalogService = await this.catalogVolumeService?.(mount.name)
        const catalogActor = hostedReleaseActor in user && hostedCatalogVolume in user ? user[hostedCatalogVolume] : undefined
        if (catalogService !== catalogActor) throw conflict('This volume is reserved for a catalog app.')
        if (catalogService) await this.assertCatalogVolumeUnmounted(mount.name)
        return {
          name: mount.name,
          path: mount.path,
          ...(mount.readOnly === undefined ? {} : { readOnly: mount.readOnly }),
        }
      }),
    )
  }

  /**
   * The caller's volumes.
   *
   * Intersected with upstream rather than served from the registry alone, so a
   * volume an operator removed behind this service's back stops being listed.
   * Registry order is preserved — upstream returns creation order, but that is
   * not documented, and a list whose order depends on an undocumented upstream
   * detail is a list the console cannot render stably.
   */
  async listVolumes(user: AuthenticatedUser): Promise<ListVolumesResponse> {
    const accessible = await this.projectResolver.filterAccessible(user, await this.storageStore.all('volume'))
    if (accessible.length === 0) return { volumes: [] }

    const upstream = await this.cubeApi.listVolumes()
    const live = new Set(upstream.map((volume) => volume.volumeID))
    return { volumes: accessible.filter((r) => live.has(r.volumeId)).map((r) => this.volumeToDto(r)) }
  }

  /**
   * Provision a volume for the caller.
   *
   * Registered *after* the upstream call succeeds, so a failed create leaves no
   * entry claiming a volume that does not exist. The reverse order would be worse
   * in a specific way: a later create of the same name would 409 upstream while
   * this service insisted the caller already owned it.
   */
  async createVolume(user: AuthenticatedUser, body: CreateVolumeBody): Promise<VolumeDetail> {
    // Reserve generated names too. Lifecycle mutations and boots using a volume
    // must not cross each other's ownership checks or compensation paths.
    const name = body.name ?? randomUUID()
    const driver = body.driver ?? this.defaultVolumeDriver
    if (this.allowedVolumeDrivers && (driver === undefined || !this.allowedVolumeDrivers.has(driver))) {
      throw new AppError(400, 'validation_failed', 'The requested volume driver is not enabled for new volumes.')
    }
    return this.withResourceLocks([`volume:${name}`], () => this.createVolumeAdmitted(user,
      { ...body, name, ...(driver === undefined ? {} : { driver }) }))
  }

  private async createVolumeAdmitted(user: AuthenticatedUser, body: CreateVolumeBody): Promise<VolumeDetail> {
    const subject = this.billing.subjectOf(user)
    if (this.billing.assertCanCreateVolume) await this.billing.assertCanCreateVolume(subject)
    else await this.billing.assertCanAccrue(subject)
    // Resolved before the upstream create for the same reason a sandbox's is: an
    // inaccessible or archived project must refuse the volume, not leave one
    // provisioned and billing against a project the caller cannot reach.
    const projectId = await this.projectResolver.resolveForCreate(user, body.projectId)
    await this.assertProjectBudget(subject, projectId)
    // An operator may have removed the native object while its durable owner
    // still exists. Reusing that ID would provision storage under another
    // tenant's old claim. Its owner must reconcile/delete the claim first.
    if (body.name !== undefined && await this.storageStore.get('volume', body.name)) {
      throw conflict('This volume name is already registered. Delete the existing volume before reusing its name.')
    }
    const created = await this.cubeApi.createVolume({
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.driver === undefined ? {} : { driver: body.driver }),
      ...(body.privateData === undefined ? {} : { private_data: body.privateData }),
    })
    const record: VolumeRecord = {
      volumeId: created.volumeID,
      name: created.name,
      ownerSub: user.sub,
      organizationId: user.organizationId ?? null,
      projectId,
      createdAt: new Date().toISOString(),
      ...(body.driver === undefined ? {} : { driver: body.driver }),
    }
    await this.registerVolume(record)
    // Volumes carry no size upstream at all, so this is an operator declaration
    // too. A volume is the one resource that bills while nothing is running, which
    // is exactly why it must be metered from creation rather than from first mount.
    await this.billing.recorder.volumeCreated({
      subjectId: subject,
      resourceId: record.volumeId,
      attributes: { name: record.name, ...(body.driver === undefined ? {} : { driver: body.driver }) },
      at: record.createdAt,
      openedByKeyId: this.billing.credentialKeyOf(user),
      projectId: projectId ?? undefined,
    })
    this.log.info(
      { volumeId: record.volumeId, ownerSub: user.sub, driver: body.driver },
      'volume created',
    )
    return {
      ...this.volumeToDto(record),
      // The token is read here and goes no further. See `VolumeDetailSchema`.
      hasToken: typeof created.token === 'string' && created.token.length > 0,
      mountedBy: [],
    }
  }

  /**
   * One volume of the caller's, with the sandboxes currently holding it.
   *
   * `mountedBy` is what makes a `409` on delete explicable — upstream says only
   * how *many* nodes hold the volume, which is not something a caller can act on.
   * Only holders the caller can access are returned. Project collaborators and
   * paused sandboxes count too; inaccessible holders remain private.
   */
  async getVolume(user: AuthenticatedUser, volumeId: string): Promise<VolumeDetail> {
    const record = await this.assertOwnedVolume(user, volumeId)
    const upstream = await this.cubeApi.getVolume(volumeId)
    const holders = (await this.driver.list()).filter(
      info => (info.volumeMounts ?? []).some(mount => mount.name === volumeId),
    )
    await this.recoverInventory(holders)
    const accessible = await this.projectResolver.filterAccessible(user, holders.flatMap(info => {
      const holder = this.sandboxes.get(info.sandboxId)
      return holder ? [holder] : []
    }))
    const mountedBy = [...new Set(accessible.map(holder => holder.sandboxId))]
    return {
      ...this.volumeToDto(record),
      hasToken: typeof upstream.token === 'string' && upstream.token.length > 0,
      mountedBy,
    }
  }

  /**
   * Release a volume and everything on it.
   *
   * Upstream refuses while a live sandbox holds the volume — `in use by N
   * node(s)` — which arrives as a `conflict`. That is left as it is rather than
   * killing the holders first: the sandboxes may be doing work, and deleting a
   * volume is not licence to destroy them.
   *
   * The registry entry is dropped only after upstream confirms, so a `409` leaves
   * the volume owned and re-deletable.
   */
  async deleteVolume(user: AuthenticatedUser, volumeId: string): Promise<DeleteVolumeResponse> {
    return this.withResourceLocks([`volume:${volumeId}`], () => this.deleteVolumeAdmitted(user, volumeId))
  }

  private async deleteVolumeAdmitted(user: AuthenticatedUser, volumeId: string): Promise<DeleteVolumeResponse> {
    await this.assertOwnedVolume(user, volumeId)
    if (await this.catalogVolumeService?.(volumeId)) throw conflict('Delete the catalog app before deleting its volume.')
    // Cube v0.7.3 releases a paused guest's node attachment and permits native
    // deletion even though the guest still declares the volume. Resume would
    // then reference destroyed data. Check the complete inventory, including
    // paused/pausing and inaccessible holders; never filter this safety gate by
    // the caller's scope. Inventory failure must leave storage intact.
    if ((await this.driver.list()).some(info => info.volumeMounts?.some(mount => mount.name === volumeId))) {
      throw conflict('This volume is in use by a sandbox, including paused sandboxes. Delete its holders before deleting the volume.')
    }
    try { await this.cubeApi.deleteVolume(volumeId) } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 404)) throw error
    }
    await this.storageStore.delete('volume', volumeId)
    await this.billing.recorder.volumeDeleted({ resourceId: volumeId })
    this.log.info({ volumeId, ownerSub: user.sub }, 'volume deleted')
    return { status: 'deleted', volumeId }
  }

  /**
   * Lists the sandboxes the caller can see. The upstream list is authoritative
   * for state, but it spans every tenant, so it is intersected with the set of
   * registry records the caller may access — their own, plus every sandbox in a
   * project they share (org owner/admin see all their org's projects). An
   * optional `projectId` narrows the result to one project the caller can reach.
   */
  async listSandboxes(
    user: AuthenticatedUser,
    query: ListSandboxesQuery,
  ): Promise<ListSandboxesResponse> {
    const upstream = await this.driver.list()
    // Other API replicas may have created resources since this process booted.
    await this.recoverInventory(upstream)
    this.recoveryComplete = true
    const accessible = new Map(
      (await this.projectResolver.filterAccessible(user, [...this.sandboxes.values()]))
        .filter((r) => !r.isManagedDatabase && !r.isVelos && !r.isBuilder)
        .map((r) => [r.sandboxId, r] as const),
    )
    // Counts use the same live inventory as the rows, but a different scope:
    // a project member can see colleagues' rows without those becoming "mine".
    // Org managers get an aggregate, never another person's personal workspace.
    const activity: SandboxActivity = {
      workspace: user.keyProjectId !== undefined
        ? { kind: 'project', id: user.keyProjectId }
        : { kind: user.organizationId === undefined ? 'personal' : 'organization', id: user.organizationId ?? user.sub },
      observedAt: new Date().toISOString(),
      mine: { running: 0, paused: 0, pausing: 0 },
      ...(user.organizationId !== undefined && !user.viaApiKey && (user.role === 'owner' || user.role === 'admin')
        ? { organization: { running: 0, paused: 0, pausing: 0 } }
        : {}),
    }
    const counted = new Set<string>()
    for (const info of upstream) {
      if (counted.has(info.sandboxId)) continue
      counted.add(info.sandboxId)
      const record = this.sandboxes.get(info.sandboxId)
      if (record === undefined || record.isManagedDatabase || record.isVelos || record.isBuilder) continue
      this.syncObservedState(record, info.state)
      if (user.keyProjectId !== undefined && record.projectId !== user.keyProjectId) continue
      if ((record.organizationId ?? undefined) !== user.organizationId) continue
      const state: keyof SandboxActivityCounts = info.state
      if (record.ownerSub === user.sub) activity.mine[state] = (activity.mine[state] ?? 0) + 1
      if (activity.organization !== undefined) activity.organization[state] = (activity.organization[state] ?? 0) + 1
    }

    const seen = new Set<string>()
    const matched: SandboxDto[] = []
    for (const info of upstream) {
      const record = accessible.get(info.sandboxId)
      if (record === undefined) continue
      seen.add(info.sandboxId)
      if (query.projectId !== undefined && record.projectId !== query.projectId) continue
      const dto = this.toDto(info, record)
      if (query.state !== undefined && dto.state !== query.state) continue
      if (!matchesMetadata(dto.metadata, query.metadata)) continue
      matched.push(dto)
    }

    // A tracked sandbox missing upstream has been reclaimed behind our back;
    // drop it so the quota does not leak. Scoped to the caller's own records —
    // a member viewing a shared project should not prune another owner's entry
    // from a list read.
    for (const [sandboxId, record] of accessible) {
      if (!seen.has(sandboxId) && record.ownerSub === user.sub) {
        this.evictLocalRecord(record)
      }
    }

    return { ...paginate(matched, query.limit, query.nextToken), activity }
  }
  /**
   * Live workspace concurrency quota and hourly compute/storage burn rate.
   * Neutral across OSS (defaults to MAX_SANDBOXES_PER_USER, 0 burn rate) and
   * Cloud (reads effective tier limits and active rate card).
   */
  async getQuotaSummary(user: AuthenticatedUser): Promise<SandboxQuotaSummaryResponse> {
    const upstream = await this.driver.list()
    await this.recoverInventory(upstream)
    this.recoveryComplete = true
    const subject = this.billing.subjectOf(user)
    const rates = await this.billing.getLiveQuotaAndRates?.(subject) ?? null

    let running = 0
    let paused = 0
    let pausing = 0
    let allocatedCpuMilli = 0
    let allocatedMemoryMib = 0
    let burnRateMicrosPerHour = 0

    const counted = new Set<string>()
    for (const info of upstream) {
      if (counted.has(info.sandboxId)) continue
      counted.add(info.sandboxId)
      const record = this.sandboxes.get(info.sandboxId)
      if (record === undefined || record.isManagedDatabase || record.isVelos) continue
      this.syncObservedState(record, info.state)
      if ((record.organizationId ?? record.ownerSub) !== subject) continue
      if (user.keyProjectId !== undefined && record.projectId !== user.keyProjectId) continue
      if (record.isBuilder) continue

      const alloc = this.billing.allocationOf(info)
      const cpuMilli = Math.round(alloc.cpuMilli ?? (info.cpuCount ?? 1) * 1000)
      const memMib = Math.round(alloc.memoryMib ?? info.memoryMB ?? 512)
      const storageGib = (alloc.diskUsageMib ?? alloc.diskMib ?? 1024) / 1024

      if (info.state === 'paused') {
        paused += 1
        if (rates) burnRateMicrosPerHour += storageGib * rates.storageMicrosPerGibHour
      } else if (info.state === 'pausing') {
        pausing += 1
        allocatedCpuMilli += cpuMilli
        allocatedMemoryMib += memMib
        if (rates) {
          burnRateMicrosPerHour +=
            (cpuMilli / 1000) * rates.vcpuMicrosPerVcpuHour +
            (memMib / 1024) * rates.memoryMicrosPerGibHour +
            storageGib * rates.storageMicrosPerGibHour
        }
      } else {
        running += 1
        allocatedCpuMilli += cpuMilli
        allocatedMemoryMib += memMib
        if (rates) {
          burnRateMicrosPerHour +=
            (cpuMilli / 1000) * rates.vcpuMicrosPerVcpuHour +
            (memMib / 1024) * rates.memoryMicrosPerGibHour +
            storageGib * rates.storageMicrosPerGibHour
        }
      }
    }

    return {
      observedAt: new Date().toISOString(),
      running,
      paused,
      pausing,
      maxActiveMachines: rates?.maxActiveMachines ?? this.maxSandboxesPerUser,
      ...(rates?.maxPausedMachines !== undefined ? { maxPausedMachines: rates.maxPausedMachines } : {}),
      allocatedCpuMilli,
      allocatedMemoryMib,
      burnRateMicrosPerHour: Math.round(burnRateMicrosPerHour),
      ...(rates?.tierId !== undefined ? { tierId: rates.tierId } : {}),
      currency: rates?.currency ?? 'USD',
    }
  }

  /**
   * Groups accessible sandboxes by any neutral metadata key (default `run_id`,
   * e.g. `tenant_id`, `eval_suite`) with live counts, elapsed runtime, burn
   * rate, and provisional cost so far.
   */
  async listSandboxGroups(
    user: AuthenticatedUser,
    query: ListSandboxGroupsQuery,
  ): Promise<ListSandboxGroupsResponse> {
    const upstream = await this.driver.list()
    await this.recoverInventory(upstream)
    this.recoveryComplete = true
    const accessible = new Map(
      (await this.projectResolver.filterAccessible(user, [...this.sandboxes.values()]))
        .filter((r) => !r.isManagedDatabase && !r.isVelos && !r.isBuilder)
        .map((r) => [r.sandboxId, r] as const),
    )
    const subject = this.billing.subjectOf(user)
    const rates = await this.billing.getLiveQuotaAndRates?.(subject) ?? null
    const nowMs = Date.now()
    const keyCounts = new Map<string, number>()

    interface Acc {
      groupValue: string
      running: number
      paused: number
      pausing: number
      total: number
      earliestMs: number
      earliestIso: string
      estimatedCostMicros: number
      burnRateMicrosPerHour: number
      projectIds: Set<string>
    }
    const groups = new Map<string, Acc>()
    let totalSandboxes = 0

    for (const info of upstream) {
      const record = accessible.get(info.sandboxId)
      if (record === undefined) continue
      this.syncObservedState(record, info.state)
      if (query.projectId !== undefined && record.projectId !== query.projectId) continue
      if (query.state !== undefined && info.state !== query.state) continue
      totalSandboxes += 1

      const meta = { ...(record.metadata ?? {}), ...(info.metadata ?? {}) }
      for (const key of Object.keys(meta)) {
        if (isInternalMetadataKey(key)) continue
        keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1)
      }

      const rawValue = meta[query.groupBy]
      if (rawValue === undefined || rawValue === '') continue

      const startedMs = Date.parse(info.startedAt) || nowMs
      const elapsedHours = Math.max(0, (nowMs - startedMs) / 3_600_000)
      const alloc = this.billing.allocationOf(info)
      const vcpu = (alloc.cpuMilli ?? (info.cpuCount ?? 1) * 1000) / 1000
      const memGib = (alloc.memoryMib ?? info.memoryMB ?? 512) / 1024
      const storageGib = (alloc.diskUsageMib ?? alloc.diskMib ?? 1024) / 1024
      const activeRate = rates
        ? vcpu * rates.vcpuMicrosPerVcpuHour + memGib * rates.memoryMicrosPerGibHour + storageGib * rates.storageMicrosPerGibHour
        : 0
      const pausedRate = rates ? storageGib * rates.storageMicrosPerGibHour : 0
      const currentRate = info.state === 'paused' ? pausedRate : activeRate
      const estMicros = currentRate * elapsedHours

      let acc = groups.get(rawValue)
      if (!acc) {
        acc = {
          groupValue: rawValue,
          running: 0,
          paused: 0,
          pausing: 0,
          total: 0,
          earliestMs: startedMs,
          earliestIso: info.startedAt,
          estimatedCostMicros: 0,
          burnRateMicrosPerHour: 0,
          projectIds: new Set(),
        }
        groups.set(rawValue, acc)
      }
      acc.total += 1
      if (info.state === 'paused') acc.paused += 1
      else if (info.state === 'pausing') acc.pausing += 1
      else acc.running += 1
      if (startedMs < acc.earliestMs) {
        acc.earliestMs = startedMs
        acc.earliestIso = info.startedAt
      }
      acc.estimatedCostMicros += estMicros
      acc.burnRateMicrosPerHour += currentRate
      if (record.projectId) acc.projectIds.add(record.projectId)
    }

    const availableKeys = [...keyCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k]) => k)

    const items: SandboxGroupSummary[] = [...groups.values()]
      .sort((a, b) => b.running - a.running || b.earliestMs - a.earliestMs)
      .slice(0, query.limit)
      .map((acc) => ({
        groupKey: query.groupBy,
        groupValue: acc.groupValue,
        running: acc.running,
        paused: acc.paused,
        pausing: acc.pausing,
        total: acc.total,
        earliestStartedAt: acc.earliestIso,
        elapsedSeconds: Math.max(0, Math.floor((nowMs - acc.earliestMs) / 1000)),
        estimatedCostMicros: Math.round(acc.estimatedCostMicros),
        burnRateMicrosPerHour: Math.round(acc.burnRateMicrosPerHour),
        projectIds: [...acc.projectIds],
      }))

    return {
      groupBy: query.groupBy,
      observedAt: new Date().toISOString(),
      availableKeys,
      groups: items,
      totalSandboxes,
    }
  }

  /**
   * Terminates all accessible non-hosted sandboxes matching ALL provided metadata
   * key-value pairs in bounded parallel batches. Supports `dryRun: true`.
   */
  async bulkKillSandboxes(
    user: AuthenticatedUser,
    body: BulkKillSandboxesBody,
  ): Promise<BulkKillSandboxesResponse> {
    const upstream = await this.driver.list()
    await this.recoverInventory(upstream)
    this.recoveryComplete = true
    const accessible = new Map(
      (await this.projectResolver.filterAccessible(user, [...this.sandboxes.values()]))
        .filter((r) => !r.isManagedDatabase && !r.isVelos && !r.isBuilder)
        .map((r) => [r.sandboxId, r] as const),
    )

    const targets: SandboxRecord[] = []
    for (const info of upstream) {
      const record = accessible.get(info.sandboxId)
      if (record === undefined) continue
      if (record.isManagedDatabase || record.isVelos || record.isBuilder || info.metadata.corevelosHostedRelease) continue
      if (body.projectId !== undefined && record.projectId !== body.projectId) continue
      if (body.state !== undefined && info.state !== body.state) continue
      const combinedMeta = { ...(record.metadata ?? {}), ...(info.metadata ?? {}) }
      if (!matchesMetadata(combinedMeta, body.metadata)) continue
      targets.push(record)
      if (targets.length >= body.limit) break
    }

    const sandboxIds = targets.map((t) => t.sandboxId)
    if (body.dryRun || targets.length === 0) {
      return {
        matched: targets.length,
        killed: 0,
        sandboxIds,
        failed: [],
        dryRun: body.dryRun,
      }
    }

    const subject = this.billing.subjectOf(user)
    const killedIds: string[] = []
    const failed: BulkKillSandboxesResponse['failed'] = []

    for (let i = 0; i < targets.length; i += BULK_KILL_CONCURRENCY) {
      const batch = targets.slice(i, i + BULK_KILL_CONCURRENCY)
      const settled = await Promise.allSettled(
        batch.map(async (record) => {
          await this.killOwnedRecord(record, subject)
          return record.sandboxId
        }),
      )
      for (let j = 0; j < settled.length; j += 1) {
        const result = settled[j]!
        const target = batch[j]!
        if (result.status === 'fulfilled') {
          killedIds.push(result.value)
        } else {
          const err = result.reason
          failed.push({
            sandboxId: target.sandboxId,
            code: err instanceof AppError ? err.code : 'kill_failed',
            message: err instanceof Error ? err.message : 'Failed to kill sandbox.',
          })
        }
      }
    }

    this.audit.record(user, {
      action: 'sandbox.bulk_kill',
      resourceType: 'sandbox',
      resourceId: killedIds[0] ?? 'bulk',
      details: {
        metadata: body.metadata,
        matched: targets.length,
        killed: killedIds.length,
        failed: failed.length,
      },
    })

    return {
      matched: targets.length,
      killed: killedIds.length,
      sandboxIds: killedIds,
      failed,
      dryRun: false,
    }
  }

  /**
   * Applies one lifecycle action to an explicit selection of sandboxes.
   *
   * Eligibility and ownership are resolved up front against the same accessible
   * inventory `listSandboxes` serves, so an inaccessible or unknown ID is
   * reported per-row as `sandbox_not_found` rather than leaking existence or
   * failing the whole selection. Each surviving target then runs through the
   * same service primitive as the single-sandbox route (pause admission and
   * quotas, resume entitlements, kill cleanup), in bounded parallel batches.
   * Every requested ID ends up in exactly one of `succeededIds` or `failed`.
   */
  async bulkActionSandboxes(
    user: AuthenticatedUser,
    body: BulkSandboxActionBody,
  ): Promise<BulkSandboxActionResponse> {
    const upstream = await this.driver.list()
    await this.recoverInventory(upstream)
    this.recoveryComplete = true
    const upstreamById = new Map(upstream.map((info) => [info.sandboxId, info] as const))
    const accessible = new Map(
      (await this.projectResolver.filterAccessible(user, [...this.sandboxes.values()]))
        .filter((r) => !r.isManagedDatabase && !r.isVelos && !r.isBuilder)
        .map((r) => [r.sandboxId, r] as const),
    )

    const targets: SandboxRecord[] = []
    const failed: BulkSandboxActionResponse['failed'] = []
    for (const sandboxId of body.sandboxIds) {
      const record = accessible.get(sandboxId)
      if (record === undefined || (body.projectId !== undefined && record.projectId !== body.projectId)) {
        const error = sandboxNotFound(sandboxId)
        failed.push({ sandboxId, code: error.code, message: error.message })
        continue
      }
      targets.push(record)
    }

    const succeededIds: string[] = []
    for (let i = 0; i < targets.length; i += BULK_ACTION_CONCURRENCY) {
      const batch = targets.slice(i, i + BULK_ACTION_CONCURRENCY)
      const settled = await Promise.allSettled(
        batch.map(async (record) => {
          switch (body.action) {
            case 'pause': {
              if (record.isTemplateBuilder) throw conflict('Disposable template build VMs cannot be paused.')
              if (upstreamById.get(record.sandboxId)?.metadata.corevelosHostedRelease) {
                throw conflict('Managed release runtimes cannot be paused.')
              }
              await this.pauseRecordInternal(record, 'manual', user)
              break
            }
            case 'resume':
              await this.resume(user, record.sandboxId, {})
              break
            case 'delete':
              await this.killSandbox(user, record.sandboxId)
              break
          }
          return record.sandboxId
        }),
      )
      for (let j = 0; j < settled.length; j += 1) {
        const result = settled[j]!
        const target = batch[j]!
        if (result.status === 'fulfilled') {
          succeededIds.push(result.value)
        } else {
          const error = result.reason
          failed.push({
            sandboxId: target.sandboxId,
            code: error instanceof AppError ? error.code : `${body.action}_failed`,
            message: error instanceof Error ? error.message : `Failed to ${body.action} sandbox.`,
          })
        }
      }
    }

    this.audit.record(user, {
      action: body.action === 'delete' ? 'sandbox.bulk_delete' : `sandbox.bulk_${body.action}`,
      resourceType: 'sandbox',
      resourceId: succeededIds[0] ?? 'bulk',
      details: {
        action: body.action,
        requested: body.sandboxIds.length,
        matched: targets.length,
        succeeded: succeededIds.length,
        failed: failed.length,
      },
    })

    return {
      action: body.action,
      requested: body.sandboxIds.length,
      matched: targets.length,
      succeeded: succeededIds.length,
      succeededIds,
      failed,
    }
  }

  /** Reuse the driver's native detail. Drivers with SDK-only info may enrich it separately. */
  async getSandbox(user: AuthenticatedUser, sandboxId: string): Promise<SandboxDetailDto> {
    const record = await this.assertOwnedSandbox(user, sandboxId, { allowExternalVelosRead: true })
    const info = await this.driver.getInfo(sandboxId)
    this.syncObservedState(record, info.state)
    const dto: SandboxDetailDto = {
      ...this.toDto(info, record),
      ...(record.idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds: record.idleTimeoutSeconds }),
      ...(record.pausedTtlSeconds === undefined ? {} : { pausedTtlSeconds: record.pausedTtlSeconds }),
      ...(record.pausedAt === undefined ? {} : { pausedAt: record.pausedAt }),
      ...(record.lastActivityAt === undefined ? {} : { lastActivityAt: record.lastActivityAt }),
      ...(record.lastWakeLatencyMs === undefined ? {} : { lastWakeLatencyMs: record.lastWakeLatencyMs }),
    }
    if (info.nativeResources !== undefined) return { ...dto, ...info.nativeResources }

    let detail: CubeSandboxDetail | undefined
    try {
      detail = await this.cubeApi.getSandboxDetail(sandboxId)
    } catch (error) {
      this.log.warn(
        { sandboxId, err: error },
        'native sandbox detail read failed; responding without resource fields',
      )
    }
    if (detail === undefined) return dto

    if (detail.clientID) dto.clientId = detail.clientID
    if (detail.configuredQos) dto.configuredQos = detail.configuredQos
    if (typeof detail.cpuMilli === 'number') dto.cpuMilli = detail.cpuMilli
    if (typeof detail.diskSizeMB === 'number') dto.diskSizeMB = detail.diskSizeMB
    if (detail.errorReason) dto.errorReason = detail.errorReason
    return dto
  }

  /**
   * Hot-attach an existing persistent volume into a running sandbox (Cube v0.9.0+).
   * Enforces sandbox ownership, volume ownership, project budget, and catalog-volume
   * isolation, and locks the volume to prevent races against concurrent deletion.
   */
  async attachVolume(
    user: AuthenticatedUser,
    sandboxId: string,
    body: AttachSandboxVolumeBody,
  ): Promise<void> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    if (record.isTemplateBuilder) {
      throw conflict('Build sandboxes must not mount persistent customer volumes.')
    }
    const volume = await this.assertOwnedVolume(user, body.volumeId)
    const catalogService = await this.catalogVolumeService?.(volume.volumeId)
    const catalogActor = hostedReleaseActor in user && hostedCatalogVolume in user ? user[hostedCatalogVolume] : undefined
    if (catalogService !== catalogActor) {
      throw conflict('This volume is reserved for a catalog app.')
    }
    await this.withResourceLocks([`sandbox-op:${sandboxId}`, `volume:${volume.volumeId}`], async () => {
      const current = await this.assertOwnedSandboxBudget(user, sandboxId)
      if (current.isTemplateBuilder) {
        throw conflict('Build sandboxes must not mount persistent customer volumes.')
      }
      const liveInfo = await this.driver.getInfo(sandboxId)
      if (liveInfo.metadata.corevelosHostedRelease && catalogActor === undefined) {
        throw conflict('Managed release runtimes do not accept ad-hoc volume mounts.')
      }
      const existingMounts = liveInfo.volumeMounts ?? []
      if (existingMounts.length >= MAX_VOLUME_MOUNTS_PER_SANDBOX) {
        throw badRequest(`A sandbox may mount at most ${MAX_VOLUME_MOUNTS_PER_SANDBOX} persistent volumes.`)
      }
      if (existingMounts.some((m) => m.name === volume.volumeId)) {
        throw conflict(`Volume "${volume.volumeId}" is already mounted on sandbox ${sandboxId}.`)
      }
      if (existingMounts.some((m) => m.path === body.path)) {
        throw conflict(`Mount path "${body.path}" is already in use on sandbox ${sandboxId}.`)
      }
      await this.assertOwnedVolume(user, volume.volumeId)
      await this.cubeApi.attachSandboxVolume(sandboxId, {
        volumeID: volume.volumeId,
        path: body.path,
        readOnly: body.readOnly,
      })
    })
    this.audit.record(user, {
      action: 'sandbox.volume.attach',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: { volumeId: volume.volumeId, path: body.path, readOnly: body.readOnly },
    })
  }

  /**
   * Everything a caller needs to build and reach this sandbox's preview URLs.
   *
   * Ownership here is org-scoped, unlike every other sandbox route: a preview
   * URL is a thing a team shares, and the token is the *org's* credential — its
   * member who reads it is the threat model the token itself already accepts,
   * since any member can boot the same sandbox and read the token at create.
   * A sandbox created outside any organization stays owner-only.
   *
   * Exposure is answered from the durable store, never the in-memory record:
   * the store is the authoritative copy by design, and a row's absence is a
   * *meaningful* public — the sandbox predates the feature or was created by
   * something that never sent the restricted flag, and both of those are
   * public by upstream's own default.
   */
  async getExposedPort(user: AuthenticatedUser, sandboxId: string, port: number) {
    if (port === 49983 || port === 49999) {
      throw forbidden('Internal sandbox agent ports (49983, 49999) are not accessible.')
    }
    const record = await this.assertOwnedSandbox(user, sandboxId)
    if (record.exposure !== 'public') throw badRequest('Direct TCP port mappings require public exposure. Restricted sandboxes use authenticated preview URLs.')
    const value = await this.cubeApi.getExposedPort(sandboxId, port)
    return { sandboxId: value.sandboxID, containerPort: value.containerPort, mode: value.mode, endpoint: value.endpoint,
      ...(value.hostIP === undefined ? {} : { hostIP: value.hostIP }),
      ...(value.hostPort === undefined ? {} : { hostPort: value.hostPort }),
      ...(value.sandboxIP === undefined ? {} : { sandboxIP: value.sandboxIP }) }
  }

  async getPreviewUrls(user: AuthenticatedUser, sandboxId: string): Promise<PreviewUrlsResponse> {
    await this.assertSandboxVisible(user, sandboxId)
    const stored = await this.tokenStore.get(sandboxId)
    // Upstream reports the domain per sandbox, so preview URLs are correct
    // whatever the deployment's CUBE_API_SANDBOX_DOMAIN says; the configured
    // domain is the fallback for a read that fails or reports none.
    let domain = this.e2bDomain
    try {
      domain = (await this.driver.getInfo(sandboxId)).domain ?? domain
    } catch (error) {
      this.log.warn(
        { sandboxId, err: error },
        'live sandbox read failed while building preview URLs; falling back to the configured domain',
      )
    }
    return {
      sandboxId,
      domain,
      exposure: stored?.exposure ?? 'public',
      ...(stored?.trafficToken === undefined || stored?.trafficToken === null
        ? {}
        : { trafficAccessToken: stored.trafficToken }),
    }
  }

  /**
   * Reads preview exposure & traffic-token metadata WITHOUT waking a paused sandbox.
   * Used by `previewProxy` to enforce Auth-Before-Wake.
   */
  async getPreviewProxyAccess(sandboxId: string): Promise<{
    exposure: 'public' | 'restricted'
    domain: string
    trafficToken: string | null
  }> {
    const stored = await this.tokenStore.get(sandboxId)
    const record = this.sandboxes.get(sandboxId) ?? (stored ? await this.recoverOne(sandboxId) : undefined)
    if (!record && !stored) throw sandboxNotFound(sandboxId)
    if (record?.isManagedDatabase || record?.isVelos || record?.isBuilder) throw sandboxNotFound(sandboxId)
    return {
      exposure: stored?.exposure ?? record?.exposure ?? 'restricted',
      domain: this.e2bDomain,
      trafficToken: stored?.trafficToken ?? null,
    }
  }

  /**
   * Single-flight transparent auto-wake for paused sandboxes with `autoResume: true`.
   * Measures real wake latency, checks billing/project/tenant caps before waking,
   * reopens compute billing meters, and stamps `lastActivityAt` + `lastWakeLatencyMs`.
   */
  private async ensureRunningForTraffic(
    record: SandboxRecord,
  ): Promise<{ woken: boolean; wakeLatencyMs?: number }> {
    if (record.state !== 'paused') return { woken: false }
    if (record.autoResume !== true) {
      throw conflict(
        `Sandbox ${record.sandboxId} is paused and autoResume is not enabled. Call POST /api/v1/sandboxes/${record.sandboxId}/resume first.`,
      )
    }
    const existing = this.wakeInFlight.get(record.sandboxId)
    if (existing) return existing

    const task = (async (): Promise<{ woken: boolean; wakeLatencyMs?: number }> => {
      if (record.state !== 'paused') return { woken: false }
      const subject = record.organizationId ?? record.ownerSub
      const tenantId = record.metadata?.tenant_id
      const claimedTenantKey = tenantId && record.projectId !== null
        ? this.tenantKey(subject, record.projectId, tenantId)
        : null
      const syntheticOwner: AuthenticatedUser = {
        sub: record.ownerSub,
        ...(record.organizationId ? { organizationId: record.organizationId } : {}),
        claims: { sub: record.ownerSub },
      }
      const preWakeInfo = await this.driver.getInfo(record.sandboxId).catch(() => undefined)
      const requestedCpuMilli = preWakeInfo?.cpuCount !== undefined ? Math.round(preWakeInfo.cpuCount * 1000) : undefined
      const requestedMemoryMib = preWakeInfo?.memoryMB

      let claimed = false
      await this.withResourceLocks(
        [...this.admissionKeys(record.ownerSub, record.projectId, subject), `sandbox-op:${record.sandboxId}`],
        async () => {
          if (!this.sandboxes.has(record.sandboxId)) throw sandboxNotFound(record.sandboxId)
          if (record.state !== 'paused') return
          if (record.isTemplateBuilder) {
            throw conflict('Disposable template build VMs cannot be auto-resumed.')
          }
          await this.assertCreateEntitlements(subject, syntheticOwner, {
            isBuilder: record.isBuilder === true,
            isVelos: record.isVelos === true,
            ...(requestedCpuMilli !== undefined ? { requestedCpuMilli } : {}),
            ...(requestedMemoryMib !== undefined ? { requestedMemoryMib } : {}),
          })
          if (record.projectId !== null) {
            const limits = await this.projectResolver.projectLimits(record.projectId)
            if (limits?.maxConcurrentSandboxes != null && this.projectUsage(record.projectId) > limits.maxConcurrentSandboxes) {
              throw quotaExceeded('This project exceeds its sandbox ceiling. Remove a sandbox before resuming.', { reason: 'project_concurrency', projectId: record.projectId, limit: limits.maxConcurrentSandboxes })
            }
            if (limits) await this.billing.assertProjectSpend(subject, record.projectId, limits.monthlySpendCapMicros)
          }
          if (tenantId && record.projectId !== null && this.tenantQuotas) {
            await this.tenantQuotas.assertTenantCanStart(
              subject,
              record.projectId,
              tenantId,
              this.tenantRunningCount(subject, record.projectId, tenantId),
              async () => {
                await this.pauseTenantSandboxes(subject, record.projectId!, tenantId)
              },
            )
          }
          if (record.isVelos) this.subjectVelosPending.set(subject, (this.subjectVelosPending.get(subject) ?? 0) + 1)
          else if (!record.isBuilder) this.subjectPending.set(subject, (this.subjectPending.get(subject) ?? 0) + 1)
          if (claimedTenantKey !== null) this.tenantPending.set(claimedTenantKey, (this.tenantPending.get(claimedTenantKey) ?? 0) + 1)
          claimed = true
        },
      )
      if (!claimed) return { woken: false }

      const started = performance.now()
      try {
        return await this.withResourceLocks([`sandbox-op:${record.sandboxId}`], async () => {
          if (!this.sandboxes.has(record.sandboxId)) throw sandboxNotFound(record.sandboxId)
          if (record.state !== 'paused') return { woken: false }
          const baseTimeoutSeconds = record.timeoutSeconds ?? this.defaultSandboxTimeoutSeconds
          let timeoutSeconds = baseTimeoutSeconds
          if (this.billing.enforcesEntitlements && !record.isManagedDatabase) {
            const hardMax = this.billing.hardMaxLifetimeSecondsFor
              ? await this.billing.hardMaxLifetimeSecondsFor(subject)
              : (record.hardMaxLifetimeSeconds ?? null)
            if (hardMax === null) {
              delete record.hardMaxLifetimeSeconds
            } else if (hardMax > 0) {
              const maxRemaining = this.remainingHardLifetimeSeconds(record.createdAt, hardMax)
              if (maxRemaining <= 0) {
                throw this.hardMaxLifetimeConflict()
              }
              const finiteBase = baseTimeoutSeconds > 0 ? baseTimeoutSeconds : this.defaultSandboxTimeoutSeconds
              timeoutSeconds = Math.min(finiteBase, maxRemaining)
              record.hardMaxLifetimeSeconds = hardMax
            }
          }
          const startClass: SandboxStartClass = (await this.billing.startClassFor?.(subject)) ?? 'free'
          try {
            await this.wakeSandbox(
              record.sandboxId,
              {
                timeout: timeoutSeconds,
                ...(record.autoPause === undefined ? {} : { autoPause: record.autoPause }),
              },
              startClass,
            )
          } catch (error) {
            if (!(error instanceof AppError) || error.statusCode !== 400) throw error
            const info = await this.driver.getInfo(record.sandboxId).catch(() => undefined)
            if (info?.state !== 'running') throw error
          }
          if (!this.sandboxes.has(record.sandboxId)) throw sandboxNotFound(record.sandboxId)
          const wakeLatencyMs = Math.max(0, Math.round(performance.now() - started))
          this.driver.forget(record.sandboxId)
          record.state = 'running'
          record.timeoutSeconds = timeoutSeconds
          delete record.pausedAt
          record.lastWakeLatencyMs = wakeLatencyMs
          record.lastActivityAt = new Date().toISOString()
          this.lastUpstreamIdleRefreshAt.set(record.sandboxId, Date.now())
          await this.tokenStore.setConfiguration(record.sandboxId, this.durableConfiguration(record)).catch(() => {})

          const resumedInfo = await this.driver.getInfo(record.sandboxId).catch(() => undefined)
          await this.billing.recorder.sandboxResumed({
            subjectId: subject,
            sandboxId: record.sandboxId,
            allocation: this.billing.allocationOf(resumedInfo ?? {}),
            attributes: {
              template: resumedInfo?.templateId || record.template,
              source: 'auto_wake',
              ...(record.isVelos ? { velos: 'true' } : {}),
              ...(record.isManagedDatabase ? { managedDatabase: 'true' } : {}),
              ...(record.metadata?.run_id ? { run_id: record.metadata.run_id } : {}),
              ...(record.metadata?.tenant_id ? { tenant_id: record.metadata.tenant_id } : {}),
            },
            projectId: record.projectId ?? undefined,
          })
          await this.events.publish({
            type: 'sandbox.resumed',
            subjectId: subject,
            ...(record.projectId === null ? {} : { projectId: record.projectId }),
            sandboxId: record.sandboxId,
          })
          this.log.info({ sandboxId: record.sandboxId, wakeLatencyMs }, 'sandbox auto-woken on traffic')
          return { woken: true, wakeLatencyMs }
        })
      } finally {
        if (record.isVelos) this.releaseSubjectVelosPending(subject)
        else if (!record.isBuilder) this.releaseSubjectPending(subject)
        this.releaseTenantPending(claimedTenantKey)
      }
    })().finally(() => {
      this.wakeInFlight.delete(record.sandboxId)
    })

    this.wakeInFlight.set(record.sandboxId, task)
    return task
  }

  private async autoWakeIfPaused(record: SandboxRecord): Promise<void> {
    if (record.state === 'paused' && record.autoResume === true) {
      await this.ensureRunningForTraffic(record)
    }
  }

  /**
   * Called by `previewProxy` AFTER token/exposure authorization succeeds.
   * Transparently wakes a paused sandbox (if `autoResume: true`), stamps activity,
   * and returns the upstream domain + server-side traffic token.
   */
  async prepareForPreviewTraffic(sandboxId: string): Promise<{
    domain: string
    trafficToken: string | null
    woken: boolean
    wakeLatencyMs?: number
  }> {
    const record = this.sandboxes.get(sandboxId) ?? await this.recoverOne(sandboxId)
    if (!record) throw sandboxNotFound(sandboxId)
    let domain = this.e2bDomain
    // Sync live state before assuming running so a Cube-auto-paused VM triggers transparent wake
    // and enforces resume entitlements/quotas instead of hitting a paused backend or bypassing policy.
    try {
      const liveInfo = await this.driver.getInfo(sandboxId)
      if (liveInfo.domain) domain = liveInfo.domain
      this.syncObservedState(record, liveInfo.state)
    } catch {
      // Fall back to cached record state when live info read fails.
    }
    const wake = await this.ensureRunningForTraffic(record)
    this.touchActivity(sandboxId)
    const stored = await this.tokenStore.get(sandboxId)
    if (wake.woken) {
      try {
        domain = (await this.driver.getInfo(sandboxId)).domain ?? domain
      } catch {
        // Fallback to previously resolved domain.
      }
    }
    return {
      domain,
      trafficToken: stored?.trafficToken ?? null,
      woken: wake.woken,
      ...(wake.wakeLatencyMs === undefined ? {} : { wakeLatencyMs: wake.wakeLatencyMs }),
    }
  }

  /** Mints a short-lived HMAC-SHA256 preview token bound strictly to `(sandboxId, port)`. */
  async mintPreviewToken(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreatePreviewTokenBody,
    requestOrigin: string,
  ): Promise<CreatePreviewTokenResponse> {
    await this.assertSandboxVisible(user, sandboxId)
    if (this.sshAccess !== undefined && body.port === this.sshAccess.wsPort) {
      throw new AppError(
        403,
        'forbidden',
        `Port ${body.port} is reserved for the sandbox SSH WebSocket bridge and cannot be exposed through preview URLs.`,
      )
    }
    if (
      user.sandboxTokenScope?.allowedPorts &&
      user.sandboxTokenScope.allowedPorts.length > 0 &&
      !user.sandboxTokenScope.allowedPorts.includes(body.port)
    ) {
      throw new AppError(403, 'scope_denied', `Port ${body.port} is not in this token's allowedPorts.`, {
        details: { requestedPort: body.port, allowedPorts: user.sandboxTokenScope.allowedPorts },
      })
    }
    const stored = await this.tokenStore.get(sandboxId)
    const exposure = stored?.exposure ?? 'restricted'
    const { token, expiresAt } = mintPreviewToken(this.apiKeyPepper, {
      sandboxId,
      sub: user.sub,
      port: body.port,
      ttlSeconds: body.ttlSeconds,
    })
    const configuredBase = this.previewPublicUrl.trim() || this.publicApiUrl.trim()
    const base = (configuredBase && configuredBase.length > 0 ? configuredBase : requestOrigin).replace(/\/$/, '')
    const url = `${base}/api/v1/preview/${encodeURIComponent(sandboxId)}/${body.port}/?cv_token=${encodeURIComponent(token)}`
    this.audit.record(user, {
      action: 'sandbox.preview_token.minted',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: { port: body.port, ttlSeconds: body.ttlSeconds, expiresAt, exposure },
    })
    return { sandboxId, port: body.port, token, url, expiresAt, exposure }
  }

  /** Mints a short-lived single-sandbox scoped browser token (`cvs_...`). Never callable by a scoped token itself. */
  async mintBrowserToken(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreateSandboxTokenBody,
  ): Promise<CreateSandboxTokenResponse> {
    if (user.sandboxTokenScope !== undefined) {
      throw new AppError(403, 'scope_denied', 'Scoped sandbox browser tokens cannot mint new tokens.')
    }
    const record = await this.assertOwnedSandbox(user, sandboxId)
    const uniqueScopes = [...new Set(body.scopes)]
    const uniquePorts = body.allowedPorts ? [...new Set(body.allowedPorts)] : undefined
    if (
      this.sshAccess !== undefined &&
      uniquePorts !== undefined &&
      uniquePorts.includes(this.sshAccess.wsPort)
    ) {
      throw new AppError(
        403,
        'forbidden',
        `Port ${this.sshAccess.wsPort} is reserved for the sandbox SSH WebSocket bridge and cannot be exposed through preview URLs.`,
      )
    }
    const { token, expiresAt } = mintSandboxScopedToken(this.apiKeyPepper, {
      sandboxId,
      sub: user.sub,
      ...(record.organizationId ? { organizationId: record.organizationId } : {}),
      ...(record.projectId ? { projectId: record.projectId } : {}),
      scopes: uniqueScopes,
      ...(uniquePorts ? { allowedPorts: uniquePorts } : {}),
      ttlSeconds: body.ttlSeconds,
    })
    this.audit.record(user, {
      action: 'sandbox.token.minted',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: { scopes: uniqueScopes, ...(uniquePorts ? { allowedPorts: uniquePorts } : {}), ttlSeconds: body.ttlSeconds, expiresAt },
    })
    return {
      sandboxId,
      token,
      scopes: uniqueScopes,
      ...(uniquePorts ? { allowedPorts: uniquePorts } : {}),
      expiresAt,
    }
  }

  private requireSshAccessConfig(): SshAccessServiceConfig {
    if (this.sshAccess === undefined) {
      throw new AppError(503, 'ssh_access_unavailable', 'SSH access is not enabled for this deployment.')
    }
    return this.sshAccess
  }

  /** Mints a short-lived per-sandbox SSH token (direct WebSocket SSH). */
  async createSshToken(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreateSshTokenBody,
  ): Promise<CreateSshTokenResponse> {
    if (user.sandboxTokenScope !== undefined) {
      throw new AppError(403, 'scope_denied', 'Scoped sandbox browser tokens cannot mint SSH tokens.')
    }
    return this.createSshTokenDirect(user, sandboxId, body)
  }

  async listSshTokens(user: AuthenticatedUser, sandboxId: string): Promise<ListSshTokensResponse> {
    return this.listSshTokensDirect(user, sandboxId)
  }

  async revokeSshToken(
    user: AuthenticatedUser,
    sandboxId: string,
    tokenId: string,
  ): Promise<RevokeSshGrantResponse> {
    return this.revokeSshGrantDirect(user, sandboxId, tokenId, 'token')
  }

  async revokeAllSshTokens(user: AuthenticatedUser, sandboxId: string): Promise<RevokeAllSshGrantsResponse> {
    return this.revokeAllSshGrantsDirect(user, sandboxId, 'token')
  }

  /** Authorizes a customer's OpenSSH public key for direct WebSocket SSH. */
  async createSshKey(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreateSshKeyBody,
  ): Promise<CreateSshKeyResponse> {
    if (user.sandboxTokenScope !== undefined) {
      throw new AppError(403, 'scope_denied', 'Scoped sandbox browser tokens cannot authorize SSH keys.')
    }
    return this.createSshKeyDirect(user, sandboxId, body)
  }

  async listSshKeys(user: AuthenticatedUser, sandboxId: string): Promise<ListSshKeysResponse> {
    return this.listSshKeysDirect(user, sandboxId)
  }

  async revokeSshKey(
    user: AuthenticatedUser,
    sandboxId: string,
    keyId: string,
  ): Promise<RevokeSshGrantResponse> {
    return this.revokeSshGrantDirect(user, sandboxId, keyId, 'key')
  }

  async revokeAllSshKeys(user: AuthenticatedUser, sandboxId: string): Promise<RevokeAllSshGrantsResponse> {
    return this.revokeAllSshGrantsDirect(user, sandboxId, 'key')
  }

  // ── Direct SSH over WebSocket (guest authorized_keys provisioning) ──────

  /**
   * Read-only SSH audit snapshot for one sandbox: the active guest sshd
   * session count and per-login accepted/failed auth events parsed from the
   * guest sshd log tail. Failed events at or above the configured threshold
   * log an alert warning and set `alert.triggered`. Records an audit event and
   * updates low-cardinality OTel gauges/counters. Requires direct SSH access.
   */
  async getSshAccessAudit(user: AuthenticatedUser, sandboxId: string): Promise<SshAccessAudit> {
    const config = this.requireSshAccessConfig()
    const record = await this.assertOwnedSandbox(user, sandboxId)
    const state = await this.resolveSshAccessSandboxState(record)
    if (state === 'paused') {
      throw new AppError(409, 'sandbox_paused', 'Resume the sandbox before reading its SSH audit.')
    }
    if (state === 'gone') throw sandboxNotFound(sandboxId)
    const nonce = randomBytes(16).toString('hex')
    const stdout = await this.runSshAccessGuestCommand(
      sandboxId,
      sshAuditCommand(nonce),
      SSH_PROVISIONING_FAILURE,
      'SSH audit collection failed',
      30_000,
    )
    const snapshot = parseSshAccessAudit(stdout, nonce)
    const threshold = config.authFailureAlertThreshold ?? 5
    const triggered = snapshot.failed >= threshold
    if (triggered) {
      this.log.warn(
        { sandboxId, failed: snapshot.failed, threshold, activeSessions: snapshot.activeSessions },
        'SSH authentication failures reached the alert threshold',
      )
      this.recordSshMetric('corevelos.ssh.auth.alerts', 1, { threshold: String(threshold) })
    }
    this.recordSshMetric('corevelos.ssh.active_sessions', snapshot.activeSessions, undefined, true)
    this.recordSshMetric('corevelos.ssh.auth_failed_recent', snapshot.failed, undefined, true)
    this.audit.record(user, {
      action: 'sandbox.ssh_audit.read',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: {
        username: config.username,
        activeSessions: snapshot.activeSessions,
        accepted: snapshot.accepted,
        failed: snapshot.failed,
        logAvailable: snapshot.logAvailable,
        alertTriggered: triggered,
        threshold,
      },
    })
    return {
      sandboxId,
      username: config.username,
      activeSessions: snapshot.activeSessions,
      accepted: snapshot.accepted,
      failed: snapshot.failed,
      logAvailable: snapshot.logAvailable,
      recent: snapshot.recent,
      alert: { threshold, triggered },
      checkedAt: new Date().toISOString(),
    }
  }

  /**
   * Direct SSH provisioning targets a running guest. A paused sandbox is
   * woken only when its policy allows inbound traffic to auto-resume it;
   * otherwise (or in any other non-running state) the caller must resume it
   * before access can be created.
   */
  private async ensureSshAccessGuestReady(record: SandboxRecord): Promise<void> {
    try {
      const live = await this.driver.getInfo(record.sandboxId)
      this.syncObservedState(record, live.state)
    } catch {
      // Fall back to the tracked state when a live read is unavailable.
    }
    if (record.state === 'paused') {
      if (record.autoResume === true) await this.ensureRunningForTraffic(record)
      else throw new AppError(409, 'sandbox_not_running', 'Resume the sandbox before creating SSH access.')
    }
    if (record.state !== 'running') {
      throw new AppError(409, 'sandbox_not_running', 'Resume the sandbox before creating SSH access.')
    }
  }

  /** Telemetry is best-effort: an exporter/sink fault never fails an SSH operation. */
  private recordSshMetric(
    name: string,
    value: number,
    attributes?: Record<string, string | number | boolean>,
    gauge = false,
  ): void {
    try {
      if (this.sshMetrics === undefined) return
      if (gauge) this.sshMetrics.gauge?.(name, value, attributes)
      else this.sshMetrics.increment(name, value, attributes)
    } catch {
      // Ignored by contract: telemetry faults never fail SSH access operations.
    }
  }

  /** Runs one guest shell command for SSH access, mapping any failure to a 502. */
  private async runSshAccessGuestCommand(
    sandboxId: string,
    command: string,
    failure: {
      code: 'ssh_provisioning_failed' | 'ssh_revocation_failed'
      message: string
    },
    logMessage: string,
    timeoutMs = 15_000,
  ): Promise<string> {
    let exitCode: number
    let stdout = ''
    try {
      const result = await this.driver.runCommand(sandboxId, { command, timeoutMs })
      exitCode = result.exitCode
      stdout = result.stdout ?? ''
    } catch (error) {
      // Never log the command: a guest error may echo it and it embeds grant
      // key material (public key + marker).
      this.log.warn(
        { sandboxId, errorName: error instanceof Error ? error.name : typeof error },
        logMessage,
      )
      this.recordSshMetric('corevelos.ssh.provision.failures', 1, { code: failure.code })
      throw new AppError(502, failure.code, failure.message)
    }
    if (exitCode !== 0) {
      this.log.warn({ sandboxId, exitCode }, logMessage)
      this.recordSshMetric('corevelos.ssh.provision.failures', 1, { code: failure.code })
      throw new AppError(502, failure.code, failure.message)
    }
    return stdout
  }

  /**
   * Provision the non-root login account in the guest on its first direct SSH
   * grant (see `sshNonRootUserEnsureCommand`). Root keeps the template's
   * `/root` account and runs no provisioning command.
   */
  private async ensureSshNonRootUser(
    user: AuthenticatedUser,
    sandboxId: string,
    username: string,
  ): Promise<void> {
    if (username === 'root') return
    const stdout = await this.runSshAccessGuestCommand(
      sandboxId,
      sshNonRootUserEnsureCommand(username, sandboxId),
      SSH_PROVISIONING_FAILURE,
      'SSH non-root user provisioning failed',
      90_000,
    )
    if (/^COREVELOS_SSH_USER=1$/m.test(stdout)) {
      this.recordSshMetric('corevelos.ssh.users.provisioned', 1)
      this.audit.record(user, {
        action: 'sandbox.ssh_user.provision',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: { username },
      })
    }
    const retired = /^COREVELOS_SSH_RETIRED_USER=([a-z_][a-z0-9_-]{0,31})$/m.exec(stdout)
    if (retired !== null) {
      const retiredUsername = retired[1]!
      this.log.warn({ sandboxId, retiredUsername, username }, 'Retired previous managed SSH account after username change')
      this.recordSshMetric('corevelos.ssh.users.retired', 1)
      this.audit.record(user, {
        action: 'sandbox.ssh_user.retire',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: { retiredUsername, username },
      })
      await this.terminateSshAccessSessionsBestEffort(sandboxId, user, 'username_switch')
    }
  }

  /**
   * Ensures this sandbox has a host key unique to it (not the template
   * snapshot's shared key) and returns its public key. Best effort: if the
   * guest cannot rotate keys (for example an older template or a restricted
   * test double), SSH access still works and the response omits `hostKey`.
   */
  private async ensureSshHostKey(sandboxId: string, user: AuthenticatedUser): Promise<string | undefined> {
    try {
      const stdout = await this.runSshAccessGuestCommand(
        sandboxId,
        sshHostKeyEnsureCommand(sandboxId),
        SSH_PROVISIONING_FAILURE,
        'SSH host-key rotation failed',
      )
      if (/^COREVELOS_SSH_HOSTKEY_ROTATED=1$/m.test(stdout)) {
        this.recordSshMetric('corevelos.ssh.host_keys.rotated', 1)
        this.audit.record(user, {
          action: 'sandbox.ssh_host_key.rotate',
          resourceType: 'sandbox',
          resourceId: sandboxId,
          details: { algorithm: 'ssh-ed25519' },
        })
      }
      const hostKey = parseSshGuestHostKey(stdout)
      if (hostKey === undefined) {
        this.log.warn({ sandboxId }, 'SSH host-key rotation produced no parseable public key')
        return undefined
      }
      return hostKey
    } catch (error) {
      this.log.warn(
        { sandboxId, errorName: error instanceof Error ? error.name : typeof error },
        'SSH host-key rotation failed; continuing with template host key',
      )
      return undefined
    }
  }

  /**
   * Best-effort termination of already-open SSH sessions after their grants
   * were removed. Runs after the `authorized_keys` marker removal: if the
   * guest cannot run the command, the grant is still revoked and new logins
   * stay blocked; the warning is logged for operators.
   */
  private async terminateSshAccessSessionsBestEffort(
    sandboxId: string,
    user: AuthenticatedUser,
    trigger: string,
  ): Promise<number | undefined> {
    try {
      const stdout = await this.runSshAccessGuestCommand(
        sandboxId,
        sshTerminateActiveSessionsCommand(),
        SSH_REVOCATION_FAILURE,
        'SSH active-session termination failed',
      )
      const match = /^COREVELOS_SSH_TERMINATED=(\d+)$/m.exec(stdout)
      const terminated = match === null ? 0 : Number(match[1])
      this.recordSshMetric('corevelos.ssh.sessions.terminated', terminated, { trigger })
      this.audit.record(user, {
        action: 'sandbox.ssh_session.terminate',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: { terminated, trigger },
      })
      return terminated
    } catch (error) {
      this.log.warn(
        { sandboxId, errorName: error instanceof Error ? error.name : typeof error },
        'SSH active-session termination failed after grant removal',
      )
      return undefined
    }
  }

  /**
   * Scrubs SSH trust state from a build sandbox immediately before template
   * capture and revokes its SSH grants, so cloned sandboxes cannot inherit a
   * source authorized key, sudoers grant, provisioning/rotation marker, or the
   * source sandbox's rotated host key. Fail-closed: capture is refused if the
   * scrub command cannot run.
   */
  private async scrubSshTrustForTemplateCapture(
    user: AuthenticatedUser,
    sandboxId: string,
  ): Promise<void> {
    await this.sshAccessStore.withSandboxLock(sandboxId, () =>
      this.scrubSshTrustForTemplateCaptureLocked(user, sandboxId),
    )
  }

  private async scrubSshTrustForTemplateCaptureLocked(
    user: AuthenticatedUser,
    sandboxId: string,
  ): Promise<void> {
    await this.terminateSshAccessSessionsBestEffort(sandboxId, user, 'template_capture')
    let exitCode: number
    try {
      const result = await this.driver.runCommand(sandboxId, {
        command: sshTemplateScrubCommand(),
        timeoutMs: 30_000,
      })
      exitCode = result.exitCode
    } catch (error) {
      this.log.warn(
        { sandboxId, errorName: error instanceof Error ? error.name : typeof error },
        'SSH template scrub failed before capture',
      )
      throw new AppError(409, 'template_source_invalid', 'Could not remove SSH trust state from the build sandbox before capture. Inspect the sandbox and retry.')
    }
    if (exitCode !== 0) {
      this.log.warn({ sandboxId, exitCode }, 'SSH template scrub failed before capture')
      throw new AppError(409, 'template_source_invalid', 'Could not remove SSH trust state from the build sandbox before capture. Inspect the sandbox and retry.')
    }
    const now = Date.now()
    const tokensRevoked = await this.sshAccessStore.revokeAll(sandboxId, 'token', now)
    const keysRevoked = await this.sshAccessStore.revokeAll(sandboxId, 'key', now)
    if (tokensRevoked + keysRevoked > 0) {
      this.recordSshMetric('corevelos.ssh.grants.revoked', tokensRevoked + keysRevoked, { trigger: 'template_capture' })
    }
    this.audit.record(user, {
      action: 'sandbox.ssh_template.scrub',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: { tokensRevoked, keysRevoked },
    })
  }

  /** Best-effort removal of guest markers after a DB insert failure. */
  private async cleanupSshAccessGuestMarkersBestEffort(
    sandboxId: string,
    grantIds: readonly string[],
    username = 'root',
  ): Promise<void> {
    if (grantIds.length === 0) return
    try {
      const result = await this.driver.runCommand(sandboxId, {
        command: sshAuthorizedKeysRemoveMarkersCommand(grantIds.map(sshAccessMarker), username),
        timeoutMs: 15_000,
      })
      if (result.exitCode !== 0) {
        this.log.warn(
          { sandboxId, exitCode: result.exitCode },
          'best-effort SSH grant cleanup failed after DB insert error',
        )
      }
    } catch (error) {
      this.log.warn(
        { sandboxId, errorName: error instanceof Error ? error.name : typeof error },
        'best-effort SSH grant cleanup failed after DB insert error',
      )
    }
  }

  /**
   * Classifies a sandbox for direct SSH grant revocation.
   *
   * A definitively gone sandbox (a live `sandbox_not_found`, or Cube's
   * collapsed `unknown` state) needs no guest cleanup. Paused and pausing
   * sandboxes retain their snapshot's `authorized_keys`, so revocation is
   * refused until the sandbox is resumed. When the live read fails for another
   * reason, fall back to the tracked state and try the guest rather than
   * claiming the sandbox is gone.
   */
  private async resolveSshAccessSandboxState(
    record: SandboxRecord,
  ): Promise<'running' | 'paused' | 'gone'> {
    let liveKnown = false
    try {
      const live = await this.driver.getInfo(record.sandboxId)
      this.syncObservedState(record, live.state)
      liveKnown = true
    } catch (error) {
      if (error instanceof AppError && error.code === 'sandbox_not_found') return 'gone'
    }
    if (record.state === 'running') return 'running'
    if (record.state === 'paused' || record.state === 'pausing') return 'paused'
    return liveKnown ? 'gone' : 'running'
  }

  /**
   * Resolves the grant row and, when the sandbox registry still knows the
   * sandbox, verifies ownership through the normal sandbox gate. When the
   * sandbox is gone, access is checked from the grant's durable attribution so
   * a caller can still clean up a stale grant (and never learns whether
   * another tenant's grant exists).
   */
  private async resolveSshRevocationTarget(
    user: AuthenticatedUser,
    sandboxId: string,
    grantId: string,
    kind: SshGrantKind,
    notFoundMessage: string,
  ): Promise<{ row: SshAccessRecord; record?: SandboxRecord }> {
    const existing = this.sandboxes.get(sandboxId) ?? await this.recoverOne(sandboxId)
    if (existing === undefined) {
      const row = await this.sshAccessStore.getById(grantId)
      if (row === null || row.sandboxId !== sandboxId || row.kind !== kind) {
        throw sandboxNotFound(sandboxId)
      }
      const allowed = await this.projectResolver.canAccessResource(user, {
        ownerSub: row.ownerSub,
        organizationId: row.organizationId,
        projectId: row.projectId,
      })
      if (!allowed) throw sandboxNotFound(sandboxId)
      return { row }
    }
    await this.assertOwnedSandbox(user, sandboxId)
    const row = await this.sshAccessStore.getById(grantId)
    if (row === null || row.sandboxId !== sandboxId || row.kind !== kind) {
      throw notFound(notFoundMessage)
    }
    return { row, record: existing }
  }

  private auditSshGrantRevocation(
    user: AuthenticatedUser,
    kind: SshGrantKind,
    sandboxId: string,
    grantId: string,
  ): void {
    this.audit.record(user, {
      action: kind === 'token' ? 'sandbox.ssh_token.revoke' : 'sandbox.ssh_key.revoke',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: kind === 'token' ? { tokenId: grantId } : { keyId: grantId },
    })
  }

  private async revokeAllSshGrantsInStore(
    user: AuthenticatedUser,
    sandboxId: string,
    kind: SshGrantKind,
  ): Promise<RevokeAllSshGrantsResponse> {
    const revoked = await this.sshAccessStore.revokeAll(sandboxId, kind, Date.now())
    if (revoked > 0) {
      this.recordSshMetric('corevelos.ssh.grants.revoked', revoked, { kind, scope: 'all' })
      this.audit.record(user, {
        action: kind === 'token' ? 'sandbox.ssh_token.revoke_all' : 'sandbox.ssh_key.revoke_all',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: { revoked },
      })
    }
    return { revoked }
  }

  /**
   * Mints a direct SSH token: a fresh random OpenSSH keypair whose private key
   * is returned exactly once. The guest's `authorized_keys` receives the
   * public key with an `expiry-time` option and grant marker; only a SHA-256
   * hash of the private key is persisted.
   */
  private async createSshTokenDirect(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreateSshTokenBody,
  ): Promise<CreateSshTokenResponse> {
    const config = this.requireSshAccessConfig()
    return this.sshAccessStore.withSandboxLock(sandboxId, async () => {
      const record = await this.assertOwnedSandbox(user, sandboxId)
      await this.ensureSshAccessGuestReady(record)
      await this.ensureSshNonRootUser(user, sandboxId, config.username)
      const hostKey = await this.ensureSshHostKey(sandboxId, user)
      const now = Date.now()
      const ttlSeconds = body.ttlSeconds ?? 3600
      const expiresAt = now + ttlSeconds * 1000
      const keyPair = generateSshEd25519KeyPair()
      const publicKey = sshCanonicalPublicKey(keyPair)
      const id = `sshtok_${randomUUID()}`
      await this.runSshAccessGuestCommand(
        sandboxId,
        sshAuthorizedKeysAddCommand(sshAuthorizedKeyLine(publicKey, id, expiresAt), sshAccessMarker(id), config.username),
        SSH_PROVISIONING_FAILURE,
        'SSH token guest key provisioning failed',
      )
      const grant: SshAccessRecord = {
        id,
        sandboxId,
        ownerSub: user.sub,
        organizationId: record.organizationId,
        projectId: record.projectId,
        kind: 'token',
        tokenHash: createHash('sha256').update(keyPair.privateKey).digest('hex'),
        publicKey,
        fingerprint: keyPair.fingerprint,
        label: body.label ?? null,
        username: config.username,
        createdAt: now,
        expiresAt,
        revokedAt: null,
        lastUsedAt: null,
      }
      try {
        await this.sshAccessStore.insert(grant)
      } catch (error) {
        // The guest now trusts a key the database has no record of; remove it
        // best-effort before surfacing the storage failure.
        await this.cleanupSshAccessGuestMarkersBestEffort(sandboxId, [id], config.username)
        throw error
      }
      this.touchActivity(sandboxId)
      this.recordSshMetric('corevelos.ssh.grants.created', 1, { kind: 'token' })
      this.audit.record(user, {
        action: 'sandbox.ssh_token.create',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: {
          tokenId: id,
          label: grant.label,
          fingerprint: keyPair.fingerprint,
          ttlSeconds,
          expiresAt: new Date(expiresAt).toISOString(),
        },
      })
      return {
        record: toSshTokenSummary(grant, now),
        privateKey: keyPair.privateKey,
        host: sshAccessHost(sandboxId, config),
        port: config.publicPort,
        username: config.username,
        ...(hostKey === undefined ? {} : { hostKey }),
        proxyCommand: sshProxyCommand(sandboxId),
        command: `corevelos sandbox ssh ${sandboxId}`,
      }
    })
  }

  private async listSshTokensDirect(
    user: AuthenticatedUser,
    sandboxId: string,
  ): Promise<ListSshTokensResponse> {
    const config = this.requireSshAccessConfig()
    await this.assertOwnedSandbox(user, sandboxId)
    const now = Date.now()
    const rows = await this.sshAccessStore.listForSandbox(sandboxId)
    return {
      items: rows.filter((row) => row.kind === 'token').map((row) => toSshTokenSummary(row, now)),
      sshAccess: sshAccessEndpoint(sandboxId, config),
    }
  }

  /**
   * Revokes one direct SSH grant. A paused sandbox refuses (its snapshot still
   * contains the key); a running sandbox has the marker removed from the guest
   * first; a definitively gone sandbox is marked revoked without a guest call.
   */
  private async revokeSshGrantDirect(
    user: AuthenticatedUser,
    sandboxId: string,
    grantId: string,
    kind: SshGrantKind,
  ): Promise<RevokeSshGrantResponse> {
    const config = this.requireSshAccessConfig()
    const notFoundMessage = kind === 'token' ? 'SSH token not found.' : 'SSH public key not found.'
    return this.sshAccessStore.withSandboxLock(sandboxId, async () => {
      const { row, record } = await this.resolveSshRevocationTarget(
        user,
        sandboxId,
        grantId,
        kind,
        notFoundMessage,
      )
      if (row.revokedAt !== null) return { revoked: true }
      if (record !== undefined) {
        const state = await this.resolveSshAccessSandboxState(record)
        if (state === 'paused') {
          throw new AppError(409, 'sandbox_paused', 'Resume the sandbox before revoking SSH access.')
        }
        if (state === 'running') {
          await this.runSshAccessGuestCommand(
            sandboxId,
            sshAuthorizedKeysRemoveMarkersCommand([sshAccessMarker(row.id)], row.username ?? config.username),
            SSH_REVOCATION_FAILURE,
            'SSH grant removal from guest failed',
          )
          await this.terminateSshAccessSessionsBestEffort(
            sandboxId,
            user,
            kind === 'token' ? 'token_revoke' : 'key_revoke',
          )
        }
      }
      const revokedNow = await this.sshAccessStore.revoke(row.id, sandboxId, Date.now())
      if (revokedNow) {
        this.recordSshMetric('corevelos.ssh.grants.revoked', 1, { kind, scope: 'one' })
        this.auditSshGrantRevocation(user, kind, sandboxId, row.id)
      }
      return { revoked: true }
    })
  }

  /**
   * Revokes every unrevoked direct SSH grant of one kind. Active guests have
   * all markers removed in a single command; paused sandboxes refuse; gone
   * sandboxes are marked revoked without a guest call.
   */
  private async revokeAllSshGrantsDirect(
    user: AuthenticatedUser,
    sandboxId: string,
    kind: SshGrantKind,
  ): Promise<RevokeAllSshGrantsResponse> {
    const config = this.requireSshAccessConfig()
    return this.sshAccessStore.withSandboxLock(sandboxId, async () => {
      const existing = this.sandboxes.get(sandboxId) ?? await this.recoverOne(sandboxId)
      if (existing === undefined) {
        const rows = await this.sshAccessStore.listForSandbox(sandboxId)
        const attribution = rows.find((row) => row.kind === kind) ?? rows[0]
        if (attribution === undefined) throw sandboxNotFound(sandboxId)
        const allowed = await this.projectResolver.canAccessResource(user, {
          ownerSub: attribution.ownerSub,
          organizationId: attribution.organizationId,
          projectId: attribution.projectId,
        })
        if (!allowed) throw sandboxNotFound(sandboxId)
        const pending = rows.filter((row) => row.kind === kind && row.revokedAt === null)
        if (pending.length === 0) return { revoked: 0 }
        return this.revokeAllSshGrantsInStore(user, sandboxId, kind)
      }
      await this.assertOwnedSandbox(user, sandboxId)
      const rows = await this.sshAccessStore.listForSandbox(sandboxId)
      const activeRows = rows.filter((row) => row.kind === kind && row.revokedAt === null)
      if (activeRows.length === 0) return { revoked: 0 }
      const state = await this.resolveSshAccessSandboxState(existing)
      if (state === 'paused') {
        throw new AppError(409, 'sandbox_paused', 'Resume the sandbox before revoking SSH access.')
      }
      if (state === 'running') {
        const byUsername = new Map<string, string[]>()
        for (const row of activeRows) {
          const grantUsername = row.username ?? config.username
          byUsername.set(grantUsername, [...(byUsername.get(grantUsername) ?? []), row.id])
        }
        for (const [grantUsername, ids] of byUsername) {
          await this.runSshAccessGuestCommand(
            sandboxId,
            sshAuthorizedKeysRemoveMarkersCommand(ids.map(sshAccessMarker), grantUsername),
            SSH_REVOCATION_FAILURE,
            'SSH grants removal from guest failed',
          )
        }
        await this.terminateSshAccessSessionsBestEffort(
          sandboxId,
          user,
          kind === 'token' ? 'token_revoke_all' : 'key_revoke_all',
        )
      }
      return this.revokeAllSshGrantsInStore(user, sandboxId, kind)
    })
  }

  /**
   * Authorizes a customer's OpenSSH public key directly in the guest's
   * `authorized_keys`. The grant marker ties the line to its revocable record.
   */
  private async createSshKeyDirect(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreateSshKeyBody,
  ): Promise<CreateSshKeyResponse> {
    const config = this.requireSshAccessConfig()
    return this.sshAccessStore.withSandboxLock(sandboxId, async () => {
      const record = await this.assertOwnedSandbox(user, sandboxId)
      const parsed = parseSshPublicKey(body.publicKey)
      if (parsed === null) throw badRequest('publicKey must be a valid OpenSSH public key, not a private key.')
      const duplicateNow = Date.now()
      if ((await this.sshAccessStore.findActiveKey(sandboxId, parsed.fingerprint, duplicateNow)) !== null) {
        throw conflict('This SSH public key is already authorized for the sandbox.')
      }
      await this.ensureSshAccessGuestReady(record)
      await this.ensureSshNonRootUser(user, sandboxId, config.username)
      const hostKey = await this.ensureSshHostKey(sandboxId, user)
      // Expired-but-unrevoked rows would occupy the active-key unique index
      // slot for this fingerprint; revoke them and clean their markers best
      // effort before authorizing the same key again.
      const expired = await this.sshAccessStore.revokeExpiredKeyGrants(
        sandboxId,
        parsed.fingerprint,
        duplicateNow,
      )
      if (expired.length > 0) {
        const expiredByUser = new Map<string, string[]>()
        for (const row of expired) {
          const grantUsername = row.username ?? config.username
          expiredByUser.set(grantUsername, [...(expiredByUser.get(grantUsername) ?? []), row.id])
        }
        for (const [grantUsername, ids] of expiredByUser) {
          try {
            await this.runSshAccessGuestCommand(
              sandboxId,
              sshAuthorizedKeysRemoveMarkersCommand(ids.map(sshAccessMarker), grantUsername),
              SSH_REVOCATION_FAILURE,
              'SSH expired key grant cleanup failed',
            )
          } catch (error) {
            this.log.warn(
              {
                sandboxId,
                username: grantUsername,
                errorName: error instanceof Error ? error.name : typeof error,
              },
              'Could not remove expired SSH key marker from guest; continuing with replacement',
            )
          }
        }
      }
      const createdAt = Date.now()
      const expiresAt = body.ttlSeconds === undefined ? null : createdAt + body.ttlSeconds * 1000
      const id = `sshkey_${randomUUID()}`
      await this.runSshAccessGuestCommand(
        sandboxId,
        sshAuthorizedKeysAddCommand(sshAuthorizedKeyLine(parsed.publicKey, id, expiresAt), sshAccessMarker(id), config.username),
        SSH_PROVISIONING_FAILURE,
        'SSH public key guest provisioning failed',
      )
      const grant: SshAccessRecord = {
        id,
        sandboxId,
        ownerSub: user.sub,
        organizationId: record.organizationId,
        projectId: record.projectId,
        kind: 'key',
        tokenHash: null,
        publicKey: parsed.publicKey,
        fingerprint: parsed.fingerprint,
        label: body.label ?? null,
        username: config.username,
        createdAt,
        expiresAt,
        revokedAt: null,
        lastUsedAt: null,
      }
      try {
        await this.sshAccessStore.insert(grant)
      } catch (error) {
        await this.cleanupSshAccessGuestMarkersBestEffort(sandboxId, [id], config.username)
        if (isUniqueViolation(error)) {
          throw conflict('This SSH public key is already authorized for the sandbox.')
        }
        throw error
      }
      this.touchActivity(sandboxId)
      this.recordSshMetric('corevelos.ssh.grants.created', 1, { kind: 'key' })
      this.audit.record(user, {
        action: 'sandbox.ssh_key.create',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: {
          keyId: id,
          label: grant.label,
          fingerprint: parsed.fingerprint,
          expiresAt: sshIsoOrNull(expiresAt),
        },
      })
      return {
        record: toSshKeySummary(grant, createdAt),
        host: sshAccessHost(sandboxId, config),
        port: config.publicPort,
        username: config.username,
        ...(hostKey === undefined ? {} : { hostKey }),
        proxyCommand: sshProxyCommand(sandboxId),
        command: sshKeyConnectCommand(config.username, sandboxId),
      }
    })
  }

  private async listSshKeysDirect(
    user: AuthenticatedUser,
    sandboxId: string,
  ): Promise<ListSshKeysResponse> {
    const config = this.requireSshAccessConfig()
    await this.assertOwnedSandbox(user, sandboxId)
    const now = Date.now()
    const rows = await this.sshAccessStore.listForSandbox(sandboxId)
    return {
      items: rows.filter((row) => row.kind === 'key').map((row) => toSshKeySummary(row, now)),
      sshAccess: sshAccessEndpoint(sandboxId, config),
    }
  }

  /** Live per-`tenant_id` running/paused sandbox counts inside one project. */
  async getTenantLiveCountsForProject(
    user: AuthenticatedUser,
    projectId: string,
  ): Promise<Map<string, TenantLiveCounts>> {
    const upstream = await this.driver.list()
    await this.recoverInventory(upstream)
    this.recoveryComplete = true
    const accessible = new Map(
      (await this.projectResolver.filterAccessible(user, [...this.sandboxes.values()]))
        .filter((r) => !r.isManagedDatabase && !r.isVelos && !r.isBuilder)
        .map((r) => [r.sandboxId, r] as const),
    )
    const counts = new Map<string, TenantLiveCounts>()
    for (const info of upstream) {
      const record = accessible.get(info.sandboxId)
      if (!record || record.isBuilder || record.projectId !== projectId) continue
      record.state = info.state
      const tenantId = record.metadata?.tenant_id ?? info.metadata?.tenant_id
      if (!tenantId) continue
      const entry = counts.get(tenantId) ?? { running: 0, paused: 0 }
      if (info.state === 'paused') entry.paused += 1
      else entry.running += 1
      counts.set(tenantId, entry)
    }
    return counts
  }

  /**
   * Pauses ONLY running sandboxes belonging to one `(subjectId, projectId, tenantId)`,
   * leaving sibling tenants and the customer's parent project untouched.
   */
  async pauseTenantSandboxes(subjectId: string, projectId: string, tenantId: string): Promise<number> {
    const targets = [...this.sandboxes.values()].filter(
      (record) =>
        !record.isBuilder &&
        record.state !== 'paused' &&
        (record.organizationId ?? record.ownerSub) === subjectId &&
        record.projectId === projectId &&
        record.metadata?.tenant_id === tenantId,
    )
    let pausedCount = 0
    for (const record of targets) {
      try {
        const info = await this.driver.getInfo(record.sandboxId).catch(() => undefined)
        if (info?.metadata.corevelosHostedRelease) continue
        if (info?.state === 'paused') {
          record.state = 'paused'
          record.pausedAt ??= new Date().toISOString()
          continue
        }
        await this.pauseRecordInternal(record, 'tenant_spend_cap')
        pausedCount += 1
      } catch (error) {
        this.log.warn({ sandboxId: record.sandboxId, tenantId, err: error }, 'failed to pause tenant sandbox for spend cap')
      }
    }
    return pausedCount
  }

  /**
   * One pass of the idle lifecycle sweeper:
   * 1. Auto-pause running sandboxes whose real activity exceeded `idleTimeoutSeconds`.
   * 2. Auto-delete/reclaim paused sandboxes whose pause duration exceeded `pausedTtlSeconds`.
   * 3. Enforce per-tenant hard spend caps without freezing sibling tenants or the parent project.
   */
  async sweepIdleLifecycle(nowMs = Date.now()): Promise<IdleSweepResult> {
    const result: IdleSweepResult = { paused: [], reclaimed: [], errors: 0 }
    await this.recoverSandboxes().catch(() => {})

    // Reconcile live states once per sweep so sandboxes auto-paused natively by Cube
    // receive `pausedAt` and become eligible for `pausedTtlSeconds` reclamation.
    const liveList = await this.driver.list().catch(() => null)
    const liveById = liveList === null
      ? null
      : new Map(liveList.map((info) => [info.sandboxId, info] as const))
    if (liveById !== null) {
      for (const record of [...this.sandboxes.values()]) {
        if (record.isBuilder) continue
        const found = liveById.get(record.sandboxId)
        if (found) {
          this.syncObservedState(record, found.state, nowMs)
        }
      }
    }

    for (const record of [...this.sandboxes.values()]) {
      if (record.isBuilder) continue

      // 1. Inactivity auto-pause for running sandboxes
      if (
        record.state === 'running' &&
        record.autoPause === true &&
        record.idleTimeoutSeconds !== undefined &&
        record.idleTimeoutSeconds > 0
      ) {
        const lastActiveMs = Date.parse(record.lastActivityAt ?? record.lastGuestContactAt ?? record.createdAt)
        if (Number.isFinite(lastActiveMs) && nowMs - lastActiveMs >= record.idleTimeoutSeconds * 1000) {
          try {
            const info = await this.driver.getInfo(record.sandboxId).catch(() => undefined)
            if (info?.metadata.corevelosHostedRelease) continue
            if (info && info.state !== 'running') {
              record.state = info.state
              if (info.state === 'paused') record.pausedAt ??= new Date(nowMs).toISOString()
              continue
            }
            await this.pauseRecordInternal(record, 'idle_timeout')
            result.paused.push(record.sandboxId)
          } catch (error) {
            if (error instanceof AppError && error.statusCode === 429) {
              // Paused-sandbox ceiling is full: terminate the expired idle sandbox
              // cleanly rather than leaving it running indefinitely.
              try {
                await this.killOwnedRecord(record)
                this.audit.record(
                  {
                    sub: record.ownerSub,
                    ...(record.organizationId ? { organizationId: record.organizationId } : {}),
                    claims: { sub: record.ownerSub },
                  },
                  {
                    action: 'sandbox.reclaimed_idle',
                    resourceType: 'sandbox',
                    resourceId: record.sandboxId,
                    details: { reason: 'paused_quota_full', idleTimeoutSeconds: record.idleTimeoutSeconds },
                  },
                )
                result.reclaimed.push(record.sandboxId)
                continue
              } catch (killError) {
                result.errors += 1
                this.log.warn({ sandboxId: record.sandboxId, err: killError }, 'idle auto-pause fallback reclaim failed')
                continue
              }
            }
            result.errors += 1
            this.log.warn({ sandboxId: record.sandboxId, err: error }, 'idle auto-pause failed')
          }
          continue
        }
      }

      // 2. Abandoned paused sandbox auto-delete/reclaim TTL
      if (
        !record.isManagedDatabase &&
        record.state === 'paused' &&
        record.pausedTtlSeconds !== undefined &&
        record.pausedTtlSeconds > 0 &&
        record.pausedAt !== undefined
      ) {
        const pausedMs = Date.parse(record.pausedAt)
        if (Number.isFinite(pausedMs) && nowMs - pausedMs >= record.pausedTtlSeconds * 1000) {
          try {
            const info = await this.driver.getInfo(record.sandboxId).catch(() => undefined)
            if (info?.metadata.corevelosHostedRelease) continue
            if (info && info.state === 'running') {
              record.state = 'running'
              delete record.pausedAt
              continue
            }
            await this.killOwnedRecord(record)
            this.audit.record(
              {
                sub: record.ownerSub,
                ...(record.organizationId ? { organizationId: record.organizationId } : {}),
                claims: { sub: record.ownerSub },
              },
              {
                action: 'sandbox.reclaimed_idle',
                resourceType: 'sandbox',
                resourceId: record.sandboxId,
                details: { pausedAt: record.pausedAt, pausedTtlSeconds: record.pausedTtlSeconds },
              },
            )
            result.reclaimed.push(record.sandboxId)
          } catch (error) {
            result.errors += 1
            this.log.warn({ sandboxId: record.sandboxId, err: error }, 'idle paused TTL reclaim failed')
          }
        }
      }
    }

    // 3. Per-tenant active spend-cap enforcement
    if (this.tenantQuotas) {
      try {
        const enforced = await this.tenantQuotas.enforceActiveSpendCaps(
          (sub, pid, tid) => this.pauseTenantSandboxes(sub, pid, tid),
          nowMs,
        )
        for (const item of enforced) {
          this.log.info(item, 'enforced per-tenant spend cap')
        }
      } catch (error) {
        result.errors += 1
        this.log.warn({ err: error }, 'per-tenant spend-cap sweep failed')
      }
    }

    // 4. Background sustained CPU-abuse supervision (anti-mining guard)
    if (this.miningPoolBlockEnabled) {
      await this.sweepSustainedCpuAbuse(nowMs, result)
    }

    // 5. Fail-safe enforcement of an expired finite deadline. Upstream owns
    // timeout pause/kill, but a failed auto-pause (e.g. snapshot ENOSPC) can
    // leave a terminal failed binding and the VM running forever. Runs last so
    // the normal idle/CPU pause paths above still take precedence, and only
    // after the upstream deadline plus a grace window. Paused records are
    // skipped; `liveById` is the upstream snapshot from the start of this sweep.
    if (liveById !== null) {
      for (const record of [...this.sandboxes.values()]) {
        if (
          record.isBuilder ||
          record.isTemplateBuilder ||
          record.isManagedDatabase ||
          record.isVelos ||
          record.state === 'paused' ||
          record.state === 'pausing'
        ) continue
        const live = liveById.get(record.sandboxId)
        if (live === undefined || live.state === 'paused' || live.state === 'pausing' || live.endAt === undefined) continue
        const expiresAtMs = Date.parse(live.endAt)
        if (!Number.isFinite(expiresAtMs) || nowMs - expiresAtMs < TIMEOUT_ENFORCEMENT_GRACE_MS) continue
        let pauseFailed: unknown
        if (record.autoPause === true) {
          try {
            await this.pauseRecordInternal(record, 'idle_timeout')
            result.paused.push(record.sandboxId)
            continue
          } catch (error) {
            pauseFailed = error
            this.log.warn(
              { sandboxId: record.sandboxId, err: error },
              'expired sandbox fallback pause failed; reclaiming instead of leaving it running',
            )
          }
        }
        try {
          await this.killOwnedRecord(record)
          this.audit.record(
            {
              sub: record.ownerSub,
              ...(record.organizationId ? { organizationId: record.organizationId } : {}),
              claims: { sub: record.ownerSub },
            },
            {
              action: 'sandbox.reclaimed_idle',
              resourceType: 'sandbox',
              resourceId: record.sandboxId,
              details: {
                reason: record.autoPause === true ? 'timeout_pause_failed' : 'timeout_expired',
                endAt: live.endAt,
                timeoutSeconds: record.timeoutSeconds ?? null,
                ...(pauseFailed instanceof Error ? { pauseError: pauseFailed.message.slice(0, 240) } : {}),
              },
            },
          )
          result.reclaimed.push(record.sandboxId)
        } catch (error) {
          result.errors += 1
          this.log.warn({ sandboxId: record.sandboxId, err: error }, 'expired sandbox fallback reclaim failed')
        }
      }
    }

    return result
  }

  /**
   * Checks running non-builder sandboxes against runtime metering CPU/network
   * counters once per sweep tick.
   *
   * - Free-tier sandboxes sustaining >=90% CPU with negligible ingress for >=5m
   *   are automatically paused (preserving disk state) so crypto-miners cannot
   *   starve small compute nodes.
   * - Paid sandboxes are never auto-paused; they emit a rate-limited operator
   *   review warning instead.
   *
   * Uses the same `/v1/metering/fleet` API as billing metering; no node-local
   * Cubelet scrape is needed and the sweep works across every metered node.
   */
  private async sweepSustainedCpuAbuse(nowMs: number, result: IdleSweepResult): Promise<void> {
    const running = [...this.sandboxes.values()].filter(
      (record) => record.state === 'running' && !record.isBuilder && !record.isManagedDatabase,
    )
    if (running.length === 0) return

    const views = new Map<string, CubeMeteringSandboxView>()
    try {
      let cursor: string | undefined
      for (let page = 0; page < 100; page += 1) {
        const fleet = await this.cubeApi.getMeteringFleet({
          state: 'running',
          limit: 1_000,
          ...(cursor === undefined ? {} : { cursor }),
        })
        for (const view of fleet.sandboxes) views.set(view.sandbox_id, view)
        if (!fleet.has_more) break
        if (fleet.next_cursor === undefined || fleet.next_cursor === cursor) {
          this.log.warn({ page }, 'runtime metering fleet pagination did not advance')
          break
        }
        cursor = fleet.next_cursor
      }
    } catch (error) {
      this.log.warn({ err: error }, 'runtime metering fleet request failed for CPU abuse sweep')
      return
    }

    for (const record of running) {
      const view = views.get(record.sandboxId)
      if (
        !view ||
        view.state !== 'running' ||
        view.metadata?.corevelosHostedRelease ||
        record.metadata?.corevelosHostedRelease
      ) {
        continue
      }
      const sample = extractMeteringComputeSample(view, 'guest-workload')
      if (
        !sample ||
        sample.availability !== 'available' ||
        !sample.cumulativeAvailable ||
        sample.cpuUsageTotalNs === undefined
      ) {
        continue
      }
      const effectiveCpuLimit = meteringEffectiveCpuCores(view, 'guest-workload', sample)
      if (effectiveCpuLimit === undefined || effectiveCpuLimit <= 0) continue
      const ingressBytes =
        view.network?.unattributed === true ? undefined : view.network?.ingress_bytes
      const network =
        typeof ingressBytes === 'number' && Number.isFinite(ingressBytes) && ingressBytes >= 0
          ? { ingressBytes }
          : undefined
      const verdict = this.cpuAbuse.record({
        sample: { sandboxId: record.sandboxId, cpuUsageSeconds: sample.cpuUsageTotalNs / 1e9 },
        allocatedCores: effectiveCpuLimit,
        ...(network === undefined ? {} : { network }),
        nowMs,
      })
      if (!verdict.flagged) continue

      const subject = record.organizationId ?? record.ownerSub
      const startClass = (await this.billing.startClassFor?.(subject)) ?? 'paid'
      if (startClass === 'free') {
        try {
          await this.pauseRecordInternal(record, 'sustained_cpu_abuse')
          this.cpuAbuse.forget(record.sandboxId)
          result.paused.push(record.sandboxId)
          this.audit.record(
            {
              sub: record.ownerSub,
              ...(record.organizationId ? { organizationId: record.organizationId } : {}),
              claims: { sub: record.ownerSub },
            },
            {
              action: 'sandbox.paused_cpu_abuse',
              resourceType: 'sandbox',
              resourceId: record.sandboxId,
              details: {
                reason: verdict.reason,
                utilization: verdict.utilization,
                sustainedMs: verdict.sustainedMs,
              },
            },
          )
          this.log.warn(
            {
              sandboxId: record.sandboxId,
              subject,
              utilization: verdict.utilization,
              sustainedMs: verdict.sustainedMs,
            },
            'auto-paused free-tier sandbox after sustained high CPU with low ingress',
          )
        } catch (error) {
          result.errors += 1
          this.log.warn(
            { sandboxId: record.sandboxId, err: error },
            'failed to auto-pause sandbox flagged for sustained CPU abuse',
          )
        }
      } else if (nowMs - (this.cpuReviewLoggedAt.get(record.sandboxId) ?? 0) > 600_000) {
        if (this.cpuReviewLoggedAt.size >= 4096) {
          const oldest = this.cpuReviewLoggedAt.keys().next().value
          if (oldest !== undefined) this.cpuReviewLoggedAt.delete(oldest)
        }
        this.cpuReviewLoggedAt.set(record.sandboxId, nowMs)
        this.log.warn(
          {
            sandboxId: record.sandboxId,
            subject,
            utilization: verdict.utilization,
            sustainedMs: verdict.sustainedMs,
          },
          'Sustained workload CPU with low ingress on paid sandbox requires operator review',
        )
      }
    }
  }

  /**
   * The preview-urls visibility gate. In v1 read and manage are one grant, so
   * this is exactly {@link ProjectResolver.canAccessResource} — the owner, any
   * member of the sandbox's project, and org owner/admin over an org project.
   * Kept as a named method because preview-urls is a read where the other routes
   * that share `assertOwnedSandbox` are writes, and a future split of read from
   * manage would land here.
   */
  private async assertSandboxVisible(
    user: AuthenticatedUser,
    sandboxId: string,
  ): Promise<SandboxRecord> {
    const record = this.sandboxes.get(sandboxId) ?? await this.recoverOne(sandboxId)
    if (record === undefined) throw sandboxNotFound(sandboxId)
    if (record.isBuilder) {
      if (!(hostedReleaseActor in user)) throw sandboxNotFound(sandboxId)
      if ((record.organizationId ?? record.ownerSub) !== this.billing.subjectOf(user)) throw sandboxNotFound(sandboxId)
      return record
    }
    if (record.isManagedDatabase) {
      if (!(managedDatabaseActor in user)) throw sandboxNotFound(sandboxId)
      if ((record.organizationId ?? record.ownerSub) !== this.billing.subjectOf(user)) throw sandboxNotFound(sandboxId)
      return record
    }
    if (record.isVelos) {
      if (!(velosRuntimeActor in user)) throw sandboxNotFound(sandboxId)
      if ((record.organizationId ?? record.ownerSub) !== this.billing.subjectOf(user)) throw sandboxNotFound(sandboxId)
      return record
    }
    if (!(await this.projectResolver.canAccessResource(user, record))) {
      throw sandboxNotFound(sandboxId)
    }
    return record
  }

  /** Discard the connection handle on every attempt, but retain ownership and
   * traffic credentials until native teardown is confirmed so cleanup can retry. */
  async killSandbox(user: AuthenticatedUser, sandboxId: string): Promise<void> {
    const killed = await this.assertOwnedSandbox(user, sandboxId)
    await this.killOwnedRecord(killed, this.billing.subjectOf(user))
    this.audit.record(user, { action: 'sandbox.kill', resourceType: 'sandbox', resourceId: sandboxId })
  }

  async terminateHostedReleaseSandbox(sandboxId: string, releaseId: string, projectId: string, ownerSub: string) {
    const record = this.sandboxes.get(sandboxId) ?? await this.recoverOne(sandboxId)
    if (record?.projectId !== projectId || record.ownerSub !== ownerSub) throw sandboxNotFound(sandboxId)
    const info = await this.driver.getInfo(sandboxId)
    if (info.metadata.corevelosHostedRelease !== releaseId) throw sandboxNotFound(sandboxId)
    await this.killOwnedRecord(record)
  }

  private async killOwnedRecord(record: SandboxRecord, subjectId = record.organizationId ?? record.ownerSub): Promise<void> {
    const { sandboxId, ownerSub } = record
    const projectId = record.projectId ?? undefined
    await this.withResourceLocks([`sandbox-op:${sandboxId}`], async () => {
      try {
        await this.driver.kill(sandboxId)
        await this.billing.recorder.sandboxTerminated({ sandboxId })
      } finally {
        this.driver.forget(sandboxId)
      }
      this.evictLocalRecord(record)
    })
    this.log.info({ sandboxId, ownerSub }, 'sandbox killed')
    await this.events.publish({
      type: 'sandbox.killed', subjectId,
      ...(projectId === undefined ? {} : { projectId }), sandboxId,
    })
  }

  /**
   * Kill every sandbox one member holds that bills to a given organization —
   * the `terminate` arm of a member removal (gap #3). Enumerated from this
   * process's registry by `(ownerSub, organizationId)`, so it targets exactly
   * the org-billed sandboxes that member still owns and never their personal
   * ones. Best-effort per sandbox: a kill that throws forgets the sandbox here
   * anyway (the sweep closes its meters at its last sighting) and the loop moves
   * on, so one wedged MicroVM cannot block a departure. Returns the ids it
   * killed, for the caller's audit row. The remover is the audit actor.
   */
  async terminateMemberSandboxes(
    actor: AuthenticatedUser,
    organizationId: string,
    memberSub: string,
  ): Promise<string[]> {
    const targets = [...this.sandboxes.values()].filter(
      (record) => record.ownerSub === memberSub && record.organizationId === organizationId,
    )
    const killed: string[] = []
    for (const record of targets) {
      const sandboxId = record.sandboxId
      try {
        await this.driver.kill(sandboxId)
        await this.billing.recorder.sandboxTerminated({ sandboxId })
        killed.push(sandboxId)
      } catch (error) {
        this.log.warn(
          { sandboxId, memberSub, organizationId, err: error },
          'failed to terminate a removed member sandbox; forgetting it anyway',
        )
      } finally {
        this.sandboxes.delete(sandboxId)
        this.lastUpstreamIdleRefreshAt.delete(sandboxId)
        this.driver.forget(sandboxId)
        this.forgetExposure(sandboxId)
      }
      await this.events.publish({
        type: 'sandbox.killed',
        subjectId: organizationId,
        ...(record.projectId === null ? {} : { projectId: record.projectId }),
        sandboxId,
      })
      this.audit.record(actor, {
        action: 'sandbox.kill',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: { reason: 'member_removed', memberSub },
      })
    }
    this.log.info(
      { organizationId, memberSub, killed: killed.length, targeted: targets.length },
      'terminated removed member sandboxes',
    )
    return killed
  }

  async runCommand(
    user: AuthenticatedUser,
    sandboxId: string,
    body: RunCommandBody,
    signal?: AbortSignal,
  ): Promise<RunCommandResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    if (this.miningPoolBlockEnabled && !record.isBuilder && containsDirectMiningCommand(body.command)) {
      const startClass = (await this.billing.startClassFor?.(record.organizationId ?? record.ownerSub)) ?? 'paid'
      if (startClass === 'free') {
        throw forbidden('This command references a restricted mining pool endpoint and is not permitted by this deployment policy.')
      }
    }
    await this.autoWakeIfPaused(record)
    const startedAt = Date.now()
    const result = await this.driver.runCommand(sandboxId, {
      ...(signal === undefined ? {} : { signal }),
      command: body.command,
      timeoutMs: body.timeoutMs,
      ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
      ...(body.envs === undefined ? {} : { envs: body.envs }),
    })
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      ...(result.error === undefined ? {} : { error: result.error }),
      durationMs: Date.now() - startedAt,
    }
  }

  async getCodeLanguages(user: AuthenticatedUser, sandboxId: string) {
    await this.assertOwnedSandbox(user, sandboxId)
    const info = await this.driver.getInfo(sandboxId)
    if (info.state !== 'running') throw conflict('Resume the sandbox before checking its code languages')
    return this.driver.getCodeLanguages(sandboxId)
  }

  async runCode(
    user: AuthenticatedUser,
    sandboxId: string,
    body: RunCodeBody,
    controls: { signal?: AbortSignal; onEvent?: import('./sandboxDriver.js').DriverRunCodeOptions['onEvent']; onReady?: () => void } = {},
  ): Promise<RunCodeResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    controls.signal?.throwIfAborted()
    if (this.activeCode.has(sandboxId)) throw conflict('A kernel execution is already active in this sandbox; wait for it or use another sandbox')
    this.activeCode.add(sandboxId)
    const startedAt = Date.now()
    try {
      controls.onReady?.()
      const execution = await this.driver.runCode(sandboxId, {
        code: body.code,
        language: body.language,
        timeoutMs: body.timeoutMs,
        ...(body.envs === undefined ? {} : { envs: body.envs }),
        ...(controls.signal === undefined ? {} : { signal: controls.signal }),
        ...(controls.onEvent === undefined ? {} : { onEvent: controls.onEvent }),
      })
      return {
        ...(execution.text === undefined ? {} : { text: execution.text }),
        results: execution.results,
        logs: execution.logs,
        ...(execution.error === undefined ? {} : { error: execution.error }),
        ...(execution.executionCount === undefined
          ? {}
          : { executionCount: execution.executionCount }),
        durationMs: Date.now() - startedAt,
      }
    } finally { this.activeCode.delete(sandboxId) }
  }

  /** Batch upload: ownership and project budget checked once at ingress. */
  async writeFiles(user: AuthenticatedUser, sandboxId: string, files: readonly { path: string; content: string }[]): Promise<void> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    await this.driver.writeFiles(sandboxId, files)
  }

  async writeFile(
    user: AuthenticatedUser,
    sandboxId: string,
    body: WriteFileBody,
  ): Promise<WriteFileResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    const result = await this.driver.writeFile(sandboxId, body.path, body.content)
    return { path: result.path, name: result.name, bytesWritten: result.bytesWritten }
  }

  async readFile(
    user: AuthenticatedUser,
    sandboxId: string,
    path: string,
  ): Promise<ReadFileResponse> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    await this.autoWakeIfPaused(record)
    const content = await this.driver.readFile(sandboxId, path, this.maxFileReadBytes)
    return { path, content, bytes: Buffer.byteLength(content, 'utf8') }
  }

  /**
   * Binary upload (stage S4 item 6).
   *
   * The bytes are already in memory by the time this runs — Fastify buffered them
   * against the route's `bodyLimit` — so there is no second ceiling to enforce
   * here, and inventing one would reject a body the transport already accepted.
   *
   * An empty body is a legitimate upload: `touch` is a real operation, and a
   * zero-byte file the operator asked for is not an error to be helpful about.
   */
  async uploadFile(
    user: AuthenticatedUser,
    sandboxId: string,
    path: string,
    content: Uint8Array,
  ): Promise<WriteFileResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    const result = await this.driver.writeFileBytes(sandboxId, path, content)
    return { path: result.path, name: result.name, bytesWritten: result.bytesWritten }
  }

  /**
   * Binary download (stage S4 item 6).
   *
   * `name` is derived here rather than in the route because the guest's basename
   * is what a `Content-Disposition` must carry, and a route that recomputed it
   * from its own query string would drift from the file that was actually read
   * the moment the driver resolves a path differently.
   */
  async downloadFile(
    user: AuthenticatedUser,
    sandboxId: string,
    path: string,
  ): Promise<{ path: string; name: string; content: Uint8Array }> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    await this.autoWakeIfPaused(record)
    const content = await this.driver.readFileBytes(sandboxId, path, this.maxDownloadBytes)
    return { path, name: path.slice(path.lastIndexOf('/') + 1), content }
  }

  // ── Filesystem inspection (stage S3 item 5) ─────────────────────────────
  //
  // Thin by design: envd already enforces guest permissions, and the contract's
  // `GuestPathSchema` has already rejected relative paths, NUL bytes and `..`
  // segments before a handler runs. The only thing left for this layer is the
  // ownership check every other sandbox operation performs.

  async listFiles(
    user: AuthenticatedUser,
    sandboxId: string,
    query: ListFilesQuery,
  ): Promise<ListFilesResponse> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    await this.autoWakeIfPaused(record)
    const entries = await this.driver.listFiles(sandboxId, query.path, query.depth)
    return { path: query.path, entries }
  }

  /**
   * Passive directory listing for background `/files/watch` pollers: checks ownership
   * without auto-waking paused sandboxes or stamping user activity so idle auto-pause still fires.
   */
  async listFilesPassive(
    user: AuthenticatedUser,
    sandboxId: string,
    query: ListFilesQuery,
  ): Promise<ListFilesResponse> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    if (record.state === 'paused') {
      throw conflict(`Sandbox ${sandboxId} is paused. Resume it to watch files.`)
    }
    const entries = await this.rawDriver.listFiles(sandboxId, query.path, query.depth)
    return { path: query.path, entries }
  }

  async statFile(user: AuthenticatedUser, sandboxId: string, path: string): Promise<FileEntry> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    await this.autoWakeIfPaused(record)
    return this.driver.statFile(sandboxId, path)
  }

  async fileExists(
    user: AuthenticatedUser,
    sandboxId: string,
    path: string,
  ): Promise<FileExistsResponse> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    await this.autoWakeIfPaused(record)
    return { path, exists: await this.driver.fileExists(sandboxId, path) }
  }

  async makeDir(
    user: AuthenticatedUser,
    sandboxId: string,
    body: MakeDirBody,
  ): Promise<MakeDirResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    return { path: body.path, created: await this.driver.makeDir(sandboxId, body.path) }
  }

  async moveFile(
    user: AuthenticatedUser,
    sandboxId: string,
    body: MoveFileBody,
  ): Promise<MoveFileResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    return { from: body.from, entry: await this.driver.moveFile(sandboxId, body.from, body.to) }
  }

  async removeFile(
    user: AuthenticatedUser,
    sandboxId: string,
    path: string,
  ): Promise<RemoveFileResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    await this.driver.removeFile(sandboxId, path)
    return { path, status: 'removed' }
  }

  // ── Interactive terminals (stage S3 item 7) ─────────────────────────────

  /**
   * The ownership check alone, for a caller that needs the answer before it commits
   * to anything.
   *
   * The terminal gateway runs this in a `preHandler`, i.e. before the handshake, so
   * an unowned sandbox is a 404 on the upgrade request — a status code, in the same
   * envelope as every other route — instead of a close frame on a socket that
   * should never have been opened. Deliberately not a lookup through `getSandbox`:
   * that asks the guest for its state, and this question is answerable from the
   * registry alone.
   */
  async assertOwnership(
    user: AuthenticatedUser,
    sandboxId: string,
    opts?: { allowExternalVelosRead?: boolean },
  ): Promise<void> {
    await this.assertOwnedSandbox(user, sandboxId, opts)
  }

  /**
   * Opens a tty for the caller's own sandbox, or attaches to one already running.
   *
   * Returns the live handle rather than a DTO: there is no response body to build
   * here, because the answer to this request is a stream. What this layer adds is
   * the ownership check — without it, a pid guessed from another tenant's sandbox
   * would hand over an interactive shell, which is the worst version of the
   * cross-tenant leak the registry exists to prevent.
   *
   * Takes resolved driver options rather than the query: deciding what an absent
   * geometry means is the gateway's business, because only the gateway knows what it
   * is going to claim in the `ready` frame.
   */
  async openPty(
    user: AuthenticatedUser,
    sandboxId: string,
    options: DriverPtyOptions,
  ): Promise<DriverPtySession> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.autoWakeIfPaused(record)
    return this.driver.openPty(sandboxId, options)
  }

  // ── Background commands and process control (stage S3 item 6) ───────────

  /**
   * Starts a command and returns its pid rather than its output.
   *
   * The same request body as `runCommand`, chosen by `background: true`, because a
   * caller deciding "wait for this" or "let this run" should not have to rewrite
   * the command, the cwd and the environment into a second shape.
   */
  async startCommand(
    user: AuthenticatedUser,
    sandboxId: string,
    body: RunCommandBody,
  ): Promise<StartCommandResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    if (this.miningPoolBlockEnabled && !record.isBuilder && containsDirectMiningCommand(body.command)) {
      const startClass = (await this.billing.startClassFor?.(record.organizationId ?? record.ownerSub)) ?? 'paid'
      if (startClass === 'free') {
        throw forbidden('This command references a restricted mining pool endpoint and is not permitted by this deployment policy.')
      }
    }
    await this.autoWakeIfPaused(record)
    const started = await this.driver.startCommand(sandboxId, {
      command: body.command,
      timeoutMs: body.timeoutMs,
      ...(body.stdin ? { stdin: true } : {}),
      ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
      ...(body.envs === undefined ? {} : { envs: body.envs }),
    })
    return {
      pid: started.pid,
      command: body.command,
      startedAt: new Date().toISOString(),
      stdinOpen: started.stdinOpen,
      captured: started.captured,
    }
  }

  /**
   * Everything envd has running, not only what this API started.
   *
   * A template's own start command and any PTY session are processes too, and
   * hiding them would make the list disagree with the guest. `captured` marks the
   * rows whose output this control plane can still hand back.
   */
  async listProcesses(user: AuthenticatedUser, sandboxId: string): Promise<ListProcessesResponse> {
    await this.assertOwnedSandbox(user, sandboxId)
    const processes = await this.driver.listProcesses(sandboxId)
    if (velosRuntimeActor in user || managedDatabaseActor in user) {
      return { processes }
    }
    const sensitiveEnvRe = /(?:^OPENCODE_SERVER_PASSWORD$|^COREVELOS_(?:AI|MCP)_TOKEN$|SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY)/i
    return {
      processes: processes.map((proc) => ({
        ...proc,
        envs: Object.fromEntries(
          Object.entries(proc.envs).map(([k, v]) => [k, sensitiveEnvRe.test(k) ? '[REDACTED]' : v]),
        ),
      })),
    }
  }

  /** Local process metadata only: no guest I/O or execution, so startup monitoring
   * stays free of billing lookups on every health poll. */
  async commandStatus(user: AuthenticatedUser, sandboxId: string, pid: number): Promise<{ running: boolean; exitCode?: number } | null> {
    await this.assertOwnedSandbox(user, sandboxId)
    const output = await this.driver.processOutput(sandboxId, pid)
    return output === undefined ? null : { running: output.running, ...(output.exitCode === undefined ? {} : { exitCode: output.exitCode }) }
  }

  async processOutput(
    user: AuthenticatedUser,
    sandboxId: string,
    pid: number,
  ): Promise<ProcessOutputResponse> {
    await this.assertOwnedSandbox(user, sandboxId)
    const output = await this.driver.processOutput(sandboxId, pid)
    if (output === undefined) {
      // Not a lie about the process — a statement about the output. envd streams a
      // command's output once, to whoever started it; if that was not this process
      // then there is nothing here to return, and inventing an empty body would
      // read as "the command printed nothing".
      throw notFound(
        `No retained output for process ${pid} in sandbox ${sandboxId}. Output is kept only for commands this control plane started with background: true, and only until the sandbox is paused, resumed or rolled back.`,
      )
    }
    return {
      pid: output.pid,
      running: output.running,
      stdout: output.stdout,
      stderr: output.stderr,
      ...(output.exitCode === undefined ? {} : { exitCode: output.exitCode }),
      ...(output.error === undefined ? {} : { error: output.error }),
      truncated: output.droppedChars > 0,
      droppedChars: output.droppedChars,
    }
  }

  async killProcess(
    user: AuthenticatedUser,
    sandboxId: string,
    pid: number,
  ): Promise<KillProcessResponse> {
    await this.assertOwnedSandboxBudget(user, sandboxId)
    return { pid, killed: await this.driver.killProcess(sandboxId, pid) }
  }

  async sendStdin(
    user: AuthenticatedUser,
    sandboxId: string,
    pid: number,
    body: SendStdinBody,
  ): Promise<SendStdinResponse> {
    await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.driver.sendStdin(sandboxId, pid, body.data, body.eof)
    return { pid, bytesSent: Buffer.byteLength(body.data, 'utf8'), stdinClosed: body.eof }
  }

  // ── Metrics ─────────────────────────────────────────────────────────────

  /**
   * One resource-usage sample, read from Corevelos-runtime's metering API
   * (`GET /v1/metering/sandboxes/{id}`) — the same source billing metering uses.
   *
   * `host` (default) reads the host-sandbox cgroup counters; `guest-workload` reads
   * the guest workload container cgroup counters. Both are collected outside the
   * guest, cost no guest compute and never wake a paused sandbox. CPU is cumulative
   * nanoseconds and becomes a percentage only once two distinct runtime collection
   * samples have landed, so the first reading carries no `cpu.usedPct`. Memory is
   * point-in-time from the selected cgroup. Measurements the runtime cannot provide
   * are named in `unavailable`, never reported as zero.
   */
  async getMetrics(
    user: AuthenticatedUser,
    sandboxId: string,
    source: MeteringMetricsSource = 'host',
  ): Promise<SandboxMetrics> {
    const startedAt = Date.now()
    await this.assertOwnedSandbox(user, sandboxId)
    let view: CubeMeteringSandboxView | undefined
    try {
      view = await this.cubeApi.getMeteringSandbox(sandboxId)
    } catch (error) {
      this.log.warn({ sandboxId, source, err: error }, 'runtime metering request failed for sandbox metrics')
      throw error
    }
    if (view === undefined) {
      throw upstreamUnavailable('The runtime has no metering record for this sandbox yet.', 5)
    }
    const nowMs = Date.now()
    const metrics = buildSandboxMetrics({
      sandboxId,
      source,
      view,
      cpuRates: this.cpuRate,
      startedAtMs: startedAt,
      nowMs,
    })
    if (this.miningPoolBlockEnabled && source === 'guest-workload' && view.state === 'running') {
      const sample = extractMeteringComputeSample(view, source)
      if (
        sample &&
        sample.availability === 'available' &&
        sample.cumulativeAvailable &&
        sample.cpuUsageTotalNs !== undefined
      ) {
        const effectiveCpuLimit = meteringEffectiveCpuCores(view, source, sample)
        if (effectiveCpuLimit !== undefined && effectiveCpuLimit > 0) {
          const ingressBytes =
            view.network?.unattributed === true ? undefined : view.network?.ingress_bytes
          const network =
            typeof ingressBytes === 'number' && Number.isFinite(ingressBytes) && ingressBytes >= 0
              ? { ingressBytes }
              : undefined
          const verdict = this.cpuAbuse.record({
            sample: { sandboxId, cpuUsageSeconds: sample.cpuUsageTotalNs / 1e9 },
            allocatedCores: effectiveCpuLimit,
            ...(network === undefined ? {} : { network }),
            nowMs,
          })
          if (verdict.flagged && nowMs - (this.cpuReviewLoggedAt.get(sandboxId) ?? 0) > 600_000) {
            if (this.cpuReviewLoggedAt.size >= 4096) {
              const oldest = this.cpuReviewLoggedAt.keys().next().value
              if (oldest !== undefined) this.cpuReviewLoggedAt.delete(oldest)
            }
            this.cpuReviewLoggedAt.set(sandboxId, nowMs)
            this.log.warn(
              { sandboxId, utilization: verdict.utilization, sustainedMs: verdict.sustainedMs },
              'Sustained workload CPU with low ingress requires operator review; no automatic suspension',
            )
          }
        }
      }
    }
    return metrics
  }

  /**
   * Dirty-page CoW snapshot via native CubeAPI. The snapshot is registered to
   * the caller so only they can roll it back or see it in the catalog.
   */
  async createSnapshot(
    user: AuthenticatedUser,
    sandboxId: string,
    body: CreateSnapshotBody,
  ): Promise<CreateSnapshotResponse> {
    const sandbox = await this.assertOwnedSandbox(user, sandboxId)
    if ((await this.driver.getInfo(sandboxId)).metadata.corevelosHostedRelease) throw conflict('Managed release runtimes cannot be snapshotted.')
    // A resource keeps its original billing tenant even if the same person later
    // selects another organization. Otherwise switching org context immediately
    // before this call moves storage spend to an unrelated account.
    const subject = sandbox.organizationId ?? sandbox.ownerSub
    const isInternalManagedDbBranch = sandbox.isManagedDatabase === true && managedDatabaseActor in user
    if (!isInternalManagedDbBranch) {
      await (this.billing.assertCanCreateSnapshot ?? this.billing.assertCanAccrue).call(this.billing, subject)
      await this.assertProjectBudget(subject, sandbox.projectId)
    }
    const info = await this.cubeApi.createSnapshot(sandboxId, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.mode === undefined ? {} : { mode: body.mode }),
      ...(body.backend === undefined ? {} : { backend: body.backend }),
      ...(body.ttlSeconds === undefined ? {} : { ttlSeconds: body.ttlSeconds }),
    })
    const snapshotCreatedAt = new Date().toISOString()
    await this.registerSnapshot({
      snapshotId: info.snapshotID,
      ownerSub: user.sub,
      organizationId: sandbox.organizationId,
      projectId: sandbox.projectId,
      sandboxId,
      createdAt: snapshotCreatedAt,
    })
    // Snapshots are storage and upstream reports no size for them, so the size is
    // the operator's declared figure. Metered from now until it is reclaimed.
    // Internal short-lived Managed PostgreSQL CoW branch snapshots are excluded from
    // customer snapshot billing to avoid double-billing hidden branch intermediates.
    if (!isInternalManagedDbBranch) {
      await this.billing.recorder.snapshotCreated({
        subjectId: subject,
        resourceId: info.snapshotID,
        attributes: { sandboxId, source: 'snapshot' },
        at: snapshotCreatedAt,
        openedByKeyId: this.billing.credentialKeyOf(user),
        projectId: sandbox.projectId ?? undefined,
      })
    }
    this.log.info({ sandboxId, snapshotId: info.snapshotID, ownerSub: user.sub }, 'snapshot created')
    await this.events.publish({
      type: 'snapshot.created',
      subjectId: subject,
      ...(sandbox.projectId === null ? {} : { projectId: sandbox.projectId }),
      sandboxId,
      snapshotId: info.snapshotID,
    })
    this.audit.record(user, {
      action: 'sandbox.snapshot',
      resourceType: 'snapshot',
      resourceId: info.snapshotID,
      details: { sandboxId },
    })
    return {
      snapshotId: info.snapshotID,
      ...(info.mode === undefined ? {} : { mode: info.mode }),
      ...(info.names === undefined ? {} : { names: info.names }),
      ...(info.backend === undefined ? {} : { backend: info.backend }),
      ...(info.remoteStatus === undefined ? {} : { remoteStatus: info.remoteStatus }),
      ...(info.expiresAt === undefined ? {} : { expiresAt: info.expiresAt }),
    }
  }

  /**
   * In-place rollback via native CubeAPI. Both the sandbox and the snapshot
   * must belong to the caller — otherwise one tenant could overwrite another's
   * disk with a snapshot they happen to know the id of.
   */
  async rollback(
    user: AuthenticatedUser,
    sandboxId: string,
    body: RollbackBody,
  ): Promise<RollbackResponse> {
    return this.withResourceLocks([`sandbox-op:${sandboxId}`], async () => {
      await this.assertOwnedSandboxBudget(user, sandboxId)
      const snapshot = await this.assertOwnedSnapshot(user, body.snapshotId)
      if (snapshot.sandboxId !== sandboxId) {
        throw notFound(`Snapshot ${body.snapshotId} does not belong to sandbox ${sandboxId}.`)
      }

      const result = await this.cubeApi.rollbackSandbox(sandboxId, {
        snapshotID: body.snapshotId,
        ...(body.backend === undefined ? {} : { backend: body.backend }),
      })
      // The guest disk moved under envd; the cached session is no longer valid.
      this.driver.forget(sandboxId)
      this.log.info({ sandboxId, snapshotId: body.snapshotId, ownerSub: user.sub }, 'sandbox rolled back')
      // A rollback is a destructive, whole-machine change — exactly the kind of
      // action an audit trail exists for, and one webhooks do not carry.
      this.audit.record(user, {
        action: 'sandbox.rollback',
        resourceType: 'sandbox',
        resourceId: sandboxId,
        details: { snapshotId: body.snapshotId },
      })
      return {
        status: 'restored',
        sandboxId: result.sandboxID || sandboxId,
        snapshotId: result.snapshotID || body.snapshotId,
        ...(result.operationID ? { operationId: result.operationID } : {}),
        ...(result.status ? { upstreamStatus: result.status } : {}),
      }
    })
  }

  private async pauseRecordInternal(
    paused: SandboxRecord,
    reason: 'manual' | 'idle_timeout' | 'tenant_spend_cap' | 'sustained_cpu_abuse',
    actor?: AuthenticatedUser,
  ): Promise<void> {
    const sandboxId = paused.sandboxId
    const subject = paused.organizationId ?? paused.ownerSub
    const tenantId = paused.metadata?.tenant_id
    const tenantPauseKey = tenantId && paused.projectId !== null ? this.tenantKey(subject, paused.projectId, tenantId) : null
    const needsPauseAdmission = reason !== 'tenant_spend_cap' && reason !== 'sustained_cpu_abuse'

    let reservedPause = false
    if (needsPauseAdmission) {
      await this.withResourceLocks([`pause-admission:${subject}`, `sandbox-op:${sandboxId}`], async () => {
        if (!this.sandboxes.has(sandboxId)) throw sandboxNotFound(sandboxId)
        if (paused.state === 'paused') return
        await this.billing.assertCanPauseSandbox?.(subject, this.subjectPausedUsage(subject))
        if (tenantId && paused.projectId !== null && this.tenantQuotas) {
          await this.tenantQuotas.assertTenantCanPause(
            subject,
            paused.projectId,
            tenantId,
            this.tenantPausedCount(subject, paused.projectId, tenantId),
          )
        }
        this.subjectPendingPauses.set(subject, (this.subjectPendingPauses.get(subject) ?? 0) + 1)
        if (tenantPauseKey !== null) {
          this.tenantPendingPauses.set(tenantPauseKey, (this.tenantPendingPauses.get(tenantPauseKey) ?? 0) + 1)
        }
        reservedPause = true
      })
    }

    const executePause = async (): Promise<void> => {
      if (!this.sandboxes.has(sandboxId)) throw sandboxNotFound(sandboxId)
      await this.cubeApi.pauseSandbox(sandboxId)
      if (!this.sandboxes.has(sandboxId)) return
      paused.state = 'paused'
      paused.pausedAt = new Date().toISOString()
      await this.tokenStore.setConfiguration(sandboxId, this.durableConfiguration(paused)).catch(() => {})
      // vCPU and RAM stop; the disk does not. The ledger closes the compute meters
      // and leaves storage accruing, which is what a paused sandbox actually costs.
      await this.billing.recorder.sandboxPaused({ sandboxId })
      // envd is frozen with the VM; a later resume brings up a new session.
      this.driver.forget(sandboxId)
      this.cpuAbuse.forget(sandboxId)
      this.log.info({ sandboxId, ownerSub: paused.ownerSub, reason }, 'sandbox paused')
      await this.events.publish({
        type: 'sandbox.paused',
        subjectId: actor ? this.billing.subjectOf(actor) : subject,
        ...(paused.projectId === null ? {} : { projectId: paused.projectId }),
        sandboxId,
      })
      if (actor) {
        this.audit.record(actor, {
          action: 'sandbox.pause',
          resourceType: 'sandbox',
          resourceId: sandboxId,
        })
      }
    }

    try {
      if (reason === 'tenant_spend_cap') {
        await executePause()
      } else {
        await this.withResourceLocks([`sandbox-op:${sandboxId}`], executePause)
      }
    } finally {
      if (reservedPause) {
        this.releaseSubjectPendingPause(subject)
        this.releaseTenantPendingPause(tenantPauseKey)
      }
    }
  }

  /** Freeze the MicroVM (native CubeAPI, 204 with no body). */
  async pause(user: AuthenticatedUser, sandboxId: string): Promise<PauseResponse> {
    const paused = await this.assertOwnedSandbox(user, sandboxId)
    if (paused.isTemplateBuilder) {
      throw conflict('Disposable template build VMs cannot be paused.')
    }
    const info = await this.driver.getInfo(sandboxId)
    if (info.metadata.corevelosHostedRelease) throw conflict('Managed release runtimes cannot be paused.')
    await this.pauseRecordInternal(paused, 'manual', user)
    return { status: 'paused', sandboxId }
  }

  /**
   * Scale up a running sandbox's CPU and memory in place (native CubeAPI).
   *
   * Owned customer sandboxes only. Billing/entitlement integration for the new
   * allocation is deliberately not applied here; that is owned separately.
   * The runtime enforces scale-up-only, template ceilings and node capacity.
   */
  async resizeSandbox(
    user: AuthenticatedUser,
    sandboxId: string,
    body: { cpu?: number; memory?: number },
  ): Promise<{ sandboxId: string; cpuCount: number; memoryMB: number }> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    if (record.isTemplateBuilder) {
      throw conflict('Disposable template build VMs cannot be resized.')
    }
    if (record.isManagedDatabase || record.isVelos || record.isBuilder) {
      throw conflict('Managed databases, Velos agents, and internal build sandboxes cannot be resized through the sandbox API.')
    }
    const info = await this.driver.getInfo(sandboxId)
    if (info.metadata.corevelosHostedRelease) {
      throw conflict('Managed release runtimes cannot be resized through the sandbox API; resize the hosted service instead.')
    }
    return this.withResourceLocks([`sandbox-op:${sandboxId}`], async () => {
      const result = await this.cubeApi.resizeSandbox(sandboxId, body)
      return {
        sandboxId: result.sandboxID || sandboxId,
        cpuCount: result.cpuCount,
        memoryMB: result.memoryMB,
      }
    })
  }

  /**
   * Thaw a paused MicroVM (native CubeAPI, 201 with a `Sandbox` body). The
   * request body is mandatory upstream, so the client always sends one.
   */
  async resume(
    user: AuthenticatedUser,
    sandboxId: string,
    body: ResumeBody,
    startClass: SandboxStartClass = 'free',
  ): Promise<ResumeResponse> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    // Join any in-flight auto-wake before entering resume admission so we never double-wake.
    const inFlightWake = this.wakeInFlight.get(sandboxId)
    if (inFlightWake) {
      await inFlightWake.catch(() => undefined)
    }
    const subject = record.organizationId ?? record.ownerSub
    return this.withResourceLocks(
      [...this.admissionKeys(user.sub, record.projectId, subject), `sandbox-op:${sandboxId}`],
      () => this.resumeAdmitted(user, sandboxId, body, startClass),
    )
  }

  private async resumeAdmitted(user: AuthenticatedUser, sandboxId: string, body: ResumeBody, startClass: SandboxStartClass): Promise<ResumeResponse> {
    const record = await this.assertOwnedSandbox(user, sandboxId)
    if (record.isTemplateBuilder) {
      throw conflict('Disposable template build VMs cannot be resumed. Create a new build VM instead.')
    }
    const subject = record.organizationId ?? record.ownerSub
    const preResumeInfo = await this.driver.getInfo(sandboxId).catch(() => undefined)
    const isPaused = (preResumeInfo?.state ?? record.state) === 'paused'
    if (isPaused) {
      const requestedCpuMilli = preResumeInfo?.cpuCount !== undefined ? Math.round(preResumeInfo.cpuCount * 1000) : undefined
      await this.assertCreateEntitlements(subject, user, {
        isBuilder: record.isBuilder === true,
        isVelos: record.isVelos === true,
        isManagedDatabase: record.isManagedDatabase === true,
        ...(requestedCpuMilli !== undefined ? { requestedCpuMilli } : {}),
        ...(preResumeInfo?.memoryMB !== undefined ? { requestedMemoryMib: preResumeInfo.memoryMB } : {}),
      })
    } else {
      await this.billing.assertCanAccrue(subject)
    }
    if (record.projectId !== null) {
      const limits = await this.projectResolver.projectLimits(record.projectId)
      if (limits?.maxConcurrentSandboxes != null && this.projectUsage(record.projectId) > limits.maxConcurrentSandboxes) {
        throw quotaExceeded('This project exceeds its sandbox ceiling. Remove a sandbox before resuming.', { reason: 'project_concurrency', projectId: record.projectId, limit: limits.maxConcurrentSandboxes })
      }
      if (limits) await this.billing.assertProjectSpend(subject, record.projectId, limits.monthlySpendCapMicros)
      const tenantId = record.metadata?.tenant_id
      if (tenantId && this.tenantQuotas) {
        await this.tenantQuotas.assertTenantCanStart(
          subject,
          record.projectId,
          tenantId,
          this.tenantRunningCount(subject, record.projectId, tenantId),
          async () => {
            await this.pauseTenantSandboxes(subject, record.projectId!, tenantId)
          },
        )
      }
    }
    let timeoutSeconds = body.timeoutSeconds ?? (record.timeoutSeconds === -1 ? -1 : this.defaultSandboxTimeoutSeconds)
    if (this.billing.enforcesEntitlements && !record.isManagedDatabase) {
      const hardMax = this.billing.hardMaxLifetimeSecondsFor
        ? await this.billing.hardMaxLifetimeSecondsFor(subject)
        : (record.hardMaxLifetimeSeconds ?? null)
      if (body.timeoutSeconds !== undefined) {
        await this.assertTimeoutPolicyAllowed(subject, body.timeoutSeconds, hardMax)
      }
      if (hardMax === null) {
        delete record.hardMaxLifetimeSeconds
      } else if (hardMax > 0) {
        const maxRemaining = this.remainingHardLifetimeSeconds(record.createdAt, hardMax)
        if (maxRemaining <= 0) {
          throw this.hardMaxLifetimeConflict()
        }
        const finiteRequested = timeoutSeconds > 0 ? timeoutSeconds : this.defaultSandboxTimeoutSeconds
        timeoutSeconds = Math.min(finiteRequested, maxRemaining)
        record.hardMaxLifetimeSeconds = hardMax
      }
    }
    const wakeStarted = performance.now()
    // Resume is the one call besides create that carries the idle-timeout
    // disposition, and upstream treats an omitted `autoPause` as `false`. So a
    // sandbox created to auto-pause would silently become kill-on-idle the first
    // time it was resumed unless the recorded value is re-asserted here.
    //
    // There is no `autoResume` on upstream's resume body, so that half cannot be
    // re-asserted at all. The record keeps it for reporting; whether a resumed
    // sandbox still wakes on traffic is the deployment's business, not ours to
    // claim.
    const autoPause = body.autoPause ?? record.autoPause
    const effectiveStartClass: SandboxStartClass = startClass === 'paid'
      ? 'paid'
      : (await this.billing.startClassFor?.(subject)) ?? 'free'
    let resumed: Awaited<ReturnType<CubeApiClient['resumeSandbox']>>
    try {
      resumed = await this.wakeSandbox(sandboxId, {
        timeout: timeoutSeconds,
        ...(autoPause === undefined ? {} : { autoPause }),
      }, effectiveStartClass)
    } catch (error) {
      // Cube thaws a paused guest on demand: any exec against it resumes it and
      // consumes the pause snapshot, after which CubeAPI refuses an explicit
      // resume with `no pause snapshot`. The caller asked for a running sandbox
      // and has one, so resume is idempotent rather than an error.
      //
      // Upstream's deprecated `/resume` also returns 409 `already running` when a
      // concurrent `/connect` (or resume) already won the race. Only that
      // already-running conflict is idempotent; pause-lock/freeze 409s and 503s
      // must stay errors (the `info.state` check below also rethrows if the VM
      // is not in fact running).
      const alreadyRunningRace = isAlreadyRunningResumeConflict(error)
      if (
        !(error instanceof AppError) ||
        (error.statusCode !== 400 && !alreadyRunningRace)
      ) {
        throw error
      }
      const info = await this.driver.getInfo(sandboxId).catch(() => undefined)
      if (info?.state !== 'running') throw error
      this.log.info({ sandboxId, ownerSub: user.sub }, 'resume was a no-op: already running')
      record.state = 'running'
      delete record.pausedAt
      record.lastActivityAt = new Date().toISOString()
      this.lastUpstreamIdleRefreshAt.set(sandboxId, Date.now())
      // Metering still reopens. The sandbox is running whether or not this call is
      // what started it, and an exec-thawed guest the ledger still thinks is paused
      // is compute being given away until the next sweep notices.
      await this.billing.recorder.sandboxResumed({
        subjectId: subject,
        sandboxId,
        allocation: this.billing.allocationOf(info),
        attributes: {
          template: info.templateId || record.template,
          source: 'resume-noop',
          ...(record.isVelos ? { velos: 'true' } : {}),
          ...(record.isManagedDatabase ? { managedDatabase: 'true' } : {}),
          ...(record.metadata?.run_id ? { run_id: record.metadata.run_id } : {}),
          ...(record.metadata?.tenant_id ? { tenant_id: record.metadata.tenant_id } : {}),
        },
        openedByKeyId: this.billing.credentialKeyOf(user),
        projectId: record.projectId ?? undefined,
      })
      // The resume was a no-op; the *lifetime* the caller asked for still is not,
      // and a sandbox thawed by an exec kept whatever deadline it had before.
      const endAt = await this.applyResumeLifetime(record, timeoutSeconds)
      return {
        status: 'running',
        sandboxId,
        template: info.templateId || record.template,
        ...(info.envdVersion ? { envdVersion: info.envdVersion } : {}),
        timeoutSeconds,
        ...(endAt === undefined ? {} : { endAt }),
      }
    }
    this.driver.forget(sandboxId)
    // Upstream's resume body carries no CPU or memory figure, so the allocation is
    // read back rather than assumed. A failed read falls through to the configured
    // defaults and the next sweep corrects the magnitude by splitting the interval,
    // which bounds the error at one sweep rather than at the sandbox's lifetime.
    const resumedInfo = await this.driver.getInfo(sandboxId).catch(() => undefined)
    await this.billing.recorder.sandboxResumed({
      subjectId: subject,
      sandboxId,
      allocation: this.billing.allocationOf(resumedInfo ?? {}),
      attributes: {
        template: resumed.templateID || record.template,
        source: 'resume',
        ...(record.isVelos ? { velos: 'true' } : {}),
        ...(record.isManagedDatabase ? { managedDatabase: 'true' } : {}),
        ...(record.metadata?.run_id ? { run_id: record.metadata.run_id } : {}),
        ...(record.metadata?.tenant_id ? { tenant_id: record.metadata.tenant_id } : {}),
      },
      openedByKeyId: this.billing.credentialKeyOf(user),
      projectId: record.projectId ?? undefined,
    })
    if (body.autoPause !== undefined) record.autoPause = body.autoPause
    record.state = 'running'
    delete record.pausedAt
    record.lastWakeLatencyMs = Math.max(0, Math.round(performance.now() - wakeStarted))
    record.lastActivityAt = new Date().toISOString()
    this.lastUpstreamIdleRefreshAt.set(sandboxId, Date.now())
    const endAt = await this.applyResumeLifetime(record, timeoutSeconds)
    this.log.info({ sandboxId, ownerSub: user.sub, timeoutSeconds, autoPause }, 'sandbox resumed')
    await this.events.publish({
      type: 'sandbox.resumed',
      subjectId: subject,
      ...(record.projectId === null ? {} : { projectId: record.projectId }),
      sandboxId,
    })
    this.audit.record(user, {
      action: 'sandbox.resume',
      resourceType: 'sandbox',
      resourceId: sandboxId,
      details: { timeoutSeconds, autoPause },
    })
    return {
      status: 'running',
      sandboxId: resumed.sandboxID || sandboxId,
      template: resumed.templateID || record.template,
      ...(resumed.envdVersion ? { envdVersion: resumed.envdVersion } : {}),
      timeoutSeconds,
      ...(endAt === undefined ? {} : { endAt }),
    }
  }

  /**
   * Give a resumed sandbox the lifetime the caller asked for, and report the
   * deadline that resulted.
   *
   * Cube v0.7.0 discarded the `timeout` on upstream's resume body — on a real
   * host the deadline after a resume was whatever it was before the pause —
   * so the lifetime had to be applied here with the one primitive that does
   * move the deadline. v0.7.1 (#862) fixes upstream to honor its own field,
   * which makes this re-assert redundant on the normal path but still wanted:
   * it is what applies the requested lifetime on the exec-thawed no-op path
   * (where upstream's resume never ran), it re-asserts the *same* `now +
   * timeout` deadline rather than adding to one (so double application is
   * idempotent), and it is the belt-and-braces if the upstream fix regresses.
   *
   * Best effort on purpose. The sandbox is already running, which is what was asked
   * for; failing the whole call over the follow-up would tell a caller its resume
   * did not happen when it did. So a failure is logged, the record is left showing
   * the lifetime still actually in force, and `endAt` is omitted rather than guessed.
   */
  private async applyResumeLifetime(
    record: SandboxRecord,
    timeoutSeconds: number,
  ): Promise<string | undefined> {
    const { sandboxId } = record
    try {
      if (timeoutSeconds === -1) await this.cubeApi.setSandboxTimeout(sandboxId, -1)
      else await this.cubeApi.refreshSandbox(sandboxId, timeoutSeconds)
      record.timeoutSeconds = timeoutSeconds
      await this.tokenStore.setConfiguration(sandboxId, this.durableConfiguration(record))
    } catch (error) {
      this.log.warn(
        { sandboxId, err: error, timeoutSeconds },
        'sandbox resumed but its requested lifetime could not be applied',
      )
      return undefined
    }
    try {
      return (await this.driver.getInfo(sandboxId)).endAt
    } catch (error) {
      this.log.warn({ sandboxId, err: error }, 'lifetime applied but the deadline could not be re-read')
      return undefined
    }
  }

  /**
   * Push the reclamation deadline out, as a keepalive means it.
   *
   * Every primitive upstream exposes *replaces* the deadline with `now + duration` —
   * `POST /refreshes` and `POST /timeout` are the same operation under two names, and
   * neither can add to what is left. A client wanting "five more minutes" therefore
   * has to read the deadline, do the arithmetic and race itself between the two
   * calls. This does that arithmetic on the short side of the round trip:
   *
   * - `extendBySeconds` adds to the lifetime still remaining, read from upstream
   *   rather than from the request, so the answer does not depend on the caller's
   *   clock agreeing with the host's.
   * - an empty body resets the clock to the lifetime this sandbox was last given,
   *   which is the whole point of a keepalive loop: it should not have to remember
   *   the TTL it asked for at create, and it should not have to guess the
   *   deployment's default either.
   *
   * The service ceiling applies to the result, and `clamped` says so out loud. A
   * keepalive that asks for an hour, silently gets the maximum, and then sleeps for
   * the hour it thinks it bought is exactly how a sandbox dies mid-job.
   *
   * Works on a paused sandbox and leaves it paused: this is a host-side write and a
   * read, so it never runs a command in the guest to find out.
   */
  async refreshSandbox(
    user: AuthenticatedUser,
    sandboxId: string,
    body: RefreshBody,
  ): Promise<SandboxRefreshResponse> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.billing.assertCanAccrue(record.organizationId ?? record.ownerSub)
    const previousEndAt = await this.readDeadline(sandboxId)

    let requested: number
    if (body.extendBySeconds === undefined) {
      requested = record.timeoutSeconds ?? this.defaultSandboxTimeoutSeconds
    } else {
      if (previousEndAt === undefined) {
        // No deadline to extend, and inventing one from the default would hand back
        // a lifetime nobody asked for. Upstream omits `endAt` for a never-timeout
        // sandbox, so this is also the honest answer for one that has none.
        throw new AppError(
          409,
          'conflict',
          `Sandbox ${sandboxId} has no reclamation deadline to extend. Send an empty body to set one, or POST /timeout to choose it outright.`,
        )
      }
      // Floored at zero: an already-expired deadline extends from now, not from a
      // moment in the past that would hand back less than was asked for. Nothing on
      // this host reaps an expired sandbox, so a negative remainder is reachable.
      const remaining = Math.max(0, Math.ceil((Date.parse(previousEndAt) - Date.now()) / 1000))
      requested = remaining + body.extendBySeconds
    }

    let appliedSeconds = Math.min(requested, this.maxSandboxTimeoutSeconds)
    if (record.isTemplateBuilder) {
      const createdMs = Date.parse(record.createdAt)
      const maxRemaining = Number.isFinite(createdMs)
        ? Math.floor((createdMs + TEMPLATE_BUILD_MAX_SECONDS * 1000 - Date.now()) / 1000)
        : TEMPLATE_BUILD_MAX_SECONDS
      if (maxRemaining <= 0) {
        throw conflict('The template build VM lifetime deadline (20 minutes) has expired.')
      }
      appliedSeconds = appliedSeconds === -1 ? maxRemaining : Math.min(appliedSeconds, maxRemaining)
    }
    if (this.billing.enforcesEntitlements && !record.isManagedDatabase) {
      const subject = record.organizationId ?? record.ownerSub
      const hardMax = this.billing.hardMaxLifetimeSecondsFor
        ? await this.billing.hardMaxLifetimeSecondsFor(subject)
        : (record.hardMaxLifetimeSeconds ?? null)
      if (hardMax === null) {
        delete record.hardMaxLifetimeSeconds
      } else if (hardMax > 0) {
        const maxRemaining = this.remainingHardLifetimeSeconds(record.createdAt, hardMax)
        if (maxRemaining <= 0) {
          throw this.hardMaxLifetimeConflict()
        }
        appliedSeconds = appliedSeconds === -1 ? maxRemaining : Math.min(appliedSeconds, maxRemaining)
        record.hardMaxLifetimeSeconds = hardMax
      }
    }
    if (appliedSeconds === -1) await this.cubeApi.setSandboxTimeout(sandboxId, -1)
    else await this.cubeApi.refreshSandbox(sandboxId, appliedSeconds)
    record.timeoutSeconds = appliedSeconds
    await this.tokenStore.setConfiguration(sandboxId, this.durableConfiguration(record))
    this.log.info(
      { sandboxId, ownerSub: user.sub, requested, appliedSeconds },
      'sandbox lifetime refreshed',
    )

    const endAt = await this.readDeadline(sandboxId)
    return {
      sandboxId,
      appliedSeconds,
      clamped: (requested === -1 && appliedSeconds !== -1) || requested > appliedSeconds,
      ...(previousEndAt === undefined ? {} : { previousEndAt }),
      ...(endAt === undefined
        ? {}
        : { endAt, remainingSeconds: Math.round((Date.parse(endAt) - Date.now()) / 1000) }),
    }
  }

  /**
   * The reclamation instant upstream projects, or `undefined` if it will not say.
   *
   * Absent covers three different things and deliberately does not distinguish them
   * on the wire: a never-timeout sandbox (upstream omits `endAt` rather than
   * misreporting it as `startedAt`), a read that failed, and a timestamp that came
   * back unparseable. In all three the truthful answer is "this process does not
   * know the deadline", and a refresh reports the write it made instead of a
   * deadline it computed for itself.
   */
  private async readDeadline(sandboxId: string): Promise<string | undefined> {
    let endAt: string | undefined
    try {
      endAt = (await this.driver.getInfo(sandboxId)).endAt
    } catch (error) {
      this.log.warn({ sandboxId, err: error }, 'could not read the sandbox deadline')
      return undefined
    }
    if (endAt === undefined || Number.isNaN(Date.parse(endAt))) return undefined
    return endAt
  }

  /** Extends (or shortens) the remaining lifetime of a running sandbox. */
  async setSandboxTimeout(
    user: AuthenticatedUser,
    sandboxId: string,
    timeoutSeconds: number,
    notAfter?: number,
  ): Promise<SandboxDto> {
    const record = await this.assertOwnedSandboxBudget(user, sandboxId)
    const subject = record.organizationId ?? record.ownerSub
    if (timeoutSeconds === -1 || record.timeoutSeconds === undefined || timeoutSeconds > record.timeoutSeconds) {
      await this.billing.assertCanAccrue(subject)
    }
    if (record.isTemplateBuilder) {
      if (timeoutSeconds === -1) {
        throw badRequest('Disposable template build VMs cannot use unlimited lifetime (maximum 20 minutes).')
      }
      const createdMs = Date.parse(record.createdAt)
      const maxRemaining = Number.isFinite(createdMs)
        ? Math.floor((createdMs + TEMPLATE_BUILD_MAX_SECONDS * 1000 - Date.now()) / 1000)
        : TEMPLATE_BUILD_MAX_SECONDS
      if (maxRemaining <= 0) throw conflict('The template build VM lifetime deadline (20 minutes) has expired.')
      timeoutSeconds = Math.min(timeoutSeconds, maxRemaining)
    }
    if (this.billing.enforcesEntitlements && !record.isManagedDatabase) {
      const hardMax = this.billing.hardMaxLifetimeSecondsFor
        ? await this.billing.hardMaxLifetimeSecondsFor(subject)
        : (record.hardMaxLifetimeSeconds ?? null)
      await this.assertTimeoutPolicyAllowed(subject, timeoutSeconds, hardMax)
      if (hardMax === null) {
        delete record.hardMaxLifetimeSeconds
      } else if (hardMax > 0) {
        const maxRemaining = this.remainingHardLifetimeSeconds(record.createdAt, hardMax)
        if (maxRemaining <= 0) throw this.hardMaxLifetimeConflict()
        timeoutSeconds = Math.min(timeoutSeconds, maxRemaining)
        record.hardMaxLifetimeSeconds = hardMax
      }
    }
    if (notAfter !== undefined) {
      timeoutSeconds = Math.min(timeoutSeconds, Math.floor((notAfter - Date.now()) / 1000))
      if (!Number.isSafeInteger(notAfter) || timeoutSeconds <= 0) throw conflict('The runtime deadline has expired.')
    }
    await this.driver.setTimeout(sandboxId, timeoutSeconds * 1000)
    // The record tracks the lifetime last applied, not the one chosen at create, so
    // a later bare refresh resets to what this caller just asked for.
    record.timeoutSeconds = timeoutSeconds
    await this.tokenStore.setConfiguration(sandboxId, this.durableConfiguration(record))
    try {
      return this.toDto(await this.driver.getInfo(sandboxId), record)
    } catch (error) {
      // The timeout did land; only the read-back failed. Report what we know
      // rather than turning a successful mutation into an error.
      this.log.warn({ sandboxId, err: error }, 'timeout updated but read-back failed')
      return this.recordToDto(record, 'running')
    }
  }

  /**
   * The sandbox's own lifecycle log, windowed to the most recent `limit` lines.
   *
   * The window is applied here, not upstream, and that is the whole design decision:
   * CubeAPI ignores `cursor` and `direction` outright and its `limit` counts from the
   * *oldest* line, so `limit=20` upstream returns the start of the boot sequence to a
   * caller who asked for the last twenty lines. Reading the whole record and slicing
   * the tail is the only way to answer the question that was actually asked. It is
   * affordable because these are lifecycle events — a few dozen per sandbox — not
   * guest output; `total` and `truncated` report what was left out.
   */
  async getSandboxLogs(
    user: AuthenticatedUser,
    sandboxId: string,
    query: LogsQuery,
  ): Promise<SandboxLogsResponse> {
    await this.assertOwnedSandbox(user, sandboxId)
    const limit = query.limit ?? DEFAULT_LOG_LIMIT
    const { logs } = await this.cubeApi.getSandboxLogs(sandboxId)
    const total = logs.length
    const window = total > limit ? logs.slice(total - limit) : logs
    return {
      sandboxId,
      logs: window.map(toLogEntry),
      total,
      truncated: window.length < total,
    }
  }

  /**
   * Best-effort tail of CubeAPI lifecycle logs for post-mortem diagnostics
   * before teardown or after loss. Never throws and caps size for audit storage.
   */
  async getSandboxLifecycleLogsTail(sandboxId: string, maxEntries = 20): Promise<string | undefined> {
    try {
      const { logs } = await withDeadline(this.cubeApi.getSandboxLogs(sandboxId), 3_000, 'lifecycle logs')
      if (!logs.length) return undefined
      const tail = logs.slice(-maxEntries).map(entry =>
        `${entry.timestamp ?? ''} [${entry.level ?? 'info'}] ${String(entry.message ?? '').replaceAll('\0', '')}`.trim(),
      ).join('\n')
      return redactDiagnosticText(tail, 4096) || undefined
    } catch {
      return undefined
    }
  }

  /**
   * Snapshot catalog, filtered to the caller. CubeAPI's `/snapshots` is
   * global, so the result is intersected with snapshots this service issued to
   * this tenant; snapshots taken out-of-band are intentionally invisible.
   */
  async listSnapshots(
    user: AuthenticatedUser,
    query: ListSnapshotsQuery,
  ): Promise<ListSnapshotsResponse> {
    // A snapshot outlives the sandbox it was taken from. If the caller already
    // owns accessible snapshot records for `query.sandboxId`, allow filtering
    // even after the origin sandbox is deleted; otherwise enforce live sandbox
    // ownership so a caller cannot probe another tenant's sandboxId.
    const allOwned = await this.storageStore.all('snapshot')
    const accessibleRecords = await this.projectResolver.filterAccessible(user, allOwned)
    const filteredRecords = query.sandboxId === undefined
      ? accessibleRecords
      : accessibleRecords.filter((record) => record.sandboxId === query.sandboxId)
    if (query.sandboxId !== undefined && filteredRecords.length === 0) {
      await this.assertOwnedSandbox(user, query.sandboxId)
    }
    const visible = new Set(filteredRecords.map((r) => r.snapshotId))

    const page = await this.cubeApi.listSnapshots({
      ...(query.sandboxId === undefined ? {} : { sandboxID: query.sandboxId }),
      ...(query.name === undefined ? {} : { name: query.name }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.nextToken === undefined ? {} : { nextToken: query.nextToken }),
      ...(query.backend === undefined ? {} : { backend: query.backend }),
    })

    const snapshots = page.items
      .filter((item) => visible.has(item.snapshotID))
      .map((item) => ({
        snapshotId: item.snapshotID,
        ...(item.mode === undefined ? {} : { mode: item.mode }),
        names: item.names ?? [],
        status: item.status ?? 'unknown',
        ...(item.originSandboxID ? { originSandboxId: item.originSandboxID } : {}),
        ...(item.createdAt ? { createdAt: item.createdAt } : {}),
        ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        ...(item.backend ? { backend: item.backend } : {}),
        ...(item.remoteStatus ? { remoteStatus: item.remoteStatus } : {}),
        ...(item.expiresAt === undefined ? {} : { expiresAt: item.expiresAt }),
      }))

    return { snapshots, ...(page.nextToken ? { nextToken: page.nextToken } : {}) }
  }

  // ── Template registry ───────────────────────────────────────────────────

  /** Native snapshots share the registry; publication and ownership are separate gates. */
  private templateKind(templateId: string): 'template' | 'snapshot' {
    return templateId.startsWith('snap-') ? 'snapshot' : 'template'
  }

  private toTemplateSummary(item: CubeTemplateSummary): TemplateSummary {
    const summary: TemplateSummary = {
      templateId: item.templateID,
      status: item.status ?? 'unknown',
      public: item.public ?? false,
      aliases: item.aliases ?? [],
      kind: this.templateKind(item.templateID),
    }
    if (item.instanceType) summary.instanceType = item.instanceType
    if (item.version) summary.version = item.version
    if (item.imageInfo) summary.image = item.imageInfo
    if (item.createdAt) summary.createdAt = item.createdAt
    const changedAt = item.updatedAt || item.createdAt
    if (changedAt) summary.updatedAt = changedAt
    if (item.lastError) summary.lastError = item.lastError
    if (item.jobID) summary.jobId = item.jobID
    return summary
  }

  /**
   * Upstream's `status` in a form a client can switch on.
   *
   * The three vocabularies CubeAPI uses do not agree — create answers `PENDING`,
   * the status endpoint answers lowercase `building` | `ready` | `error`, and the
   * template list answers `READY` | `BUILDING` | `FAILED` — so they are folded
   * here, case-insensitively, and anything unrecognised becomes `unknown` rather
   * than being rounded to the nearest familiar word.
   */
  private toBuildState(status: string | null | undefined): TemplateBuildState {
    switch ((status ?? '').toLowerCase()) {
      case 'pending':
      case 'queued':
      case 'accepted':
        return 'queued'
      case 'building':
      case 'running':
        return 'building'
      case 'ready':
      case 'succeeded':
      case 'success':
        return 'ready'
      case 'error':
      case 'failed':
        return 'failed'
      default:
        return 'unknown'
    }
  }

  private toBuildJob(job: CubeTemplateBuildJob): TemplateBuildJob {
    const mapped: TemplateBuildJob = {
      templateId: job.templateID,
      buildId: job.jobID,
      status: job.status,
      state: this.toBuildState(job.status),
      progress: job.progress ?? 0,
    }
    if (job.phase) mapped.phase = job.phase
    return mapped
  }

  /**
   * Build a template from a container image.
   *
   * Returns as soon as CubeMaster has accepted the job, because a build takes
   * minutes and holding the request open for it would time out somewhere in the
   * middle with nothing to show. The caller polls `getTemplateBuildStatus` with the
   * `buildId` this returns.
   *
   * Two things are worth knowing before calling it. `GET /templates/{id}` **404s
   * until the build finishes** — the id in this response is real, but the template
   * behind it does not exist yet — so status is the only endpoint that will answer
   * during a build. And a build that reaches `READY` does not promise a bootable
   * sandbox: CubeMaster wraps the image, it does not add to it, so an image with no
   * long-lived PID 1 (a bare `alpine`, say) produces a template that builds
   * perfectly and then fails at `POST /sandboxes`. Build from an image that runs
   * envd if the sandbox is meant to accept commands or files.
   */
  async createTemplate(
    user: AuthenticatedUser,
    body: CreateTemplateBody,
  ): Promise<TemplateBuildJob> {
    const wantsGuestAgentInjection = body.injectGuestAgent === true
    if (wantsGuestAgentInjection) {
      if (!this.ociGuestAgentInjector) {
        throw new AppError(
          503,
          'template_oci_unavailable',
          'Automatic guest-agent (envd) injection is not enabled on this deployment. Configure CUBE_MASTER_URL and CUBE_ENVD_BINARY_PATH, or build via /templates/docker + /templates/from-sandbox.',
        )
      }
    } else if (!this.nativeTemplateBuilds) {
      throw new AppError(
        503,
        'template_oci_unavailable',
        'Customer OCI builds are unavailable because the native builder cannot enforce funded resource limits. Set injectGuestAgent: true (when enabled) or capture a funded disposable build sandbox with /templates/from-sandbox.',
      )
    }
    // Attribute builds to the requested project, or the workspace Default.
    // The resolver also enforces project-bound keys before the native build.
    const projectId = await this.projectResolver.resolveForCreate(user, body.projectId)
    const subject = this.billing.subjectOf(user)
    await this.assertProjectBudget(subject, projectId)
    await (this.billing.assertCanCreateSnapshot ?? this.billing.assertCanAccrue).call(this.billing, subject)
    await this.assertCreateEntitlements(subject, user, {
      ...(body.cpu !== undefined ? { requestedCpuMilli: body.cpu } : {}),
      ...(body.memory !== undefined ? { requestedMemoryMib: body.memory } : {}),
    })
    const request: CreateTemplateRequest = {
      image: body.image,
      writableLayerSize: body.writableLayerSize,
    }
    if (body.name !== undefined) request.name = body.name
    const effectiveBackend = body.backend ?? this.defaultStorageBackend
    if (effectiveBackend !== undefined) request.backend = effectiveBackend
    if (body.user !== undefined) request.user = body.user
    if (body.qos !== undefined) request.qos = body.qos
    if (body.lifecycle !== undefined) request.lifecycle = body.lifecycle
    if (body.cpu !== undefined) request.cpu = body.cpu
    if (body.memory !== undefined) request.memory = body.memory
    if (body.maxCpu !== undefined) request.maxCpu = body.maxCpu
    if (body.maxMemory !== undefined) request.maxMemory = body.maxMemory
    // Upstream takes environment as KEY=VALUE strings, not a map.
    if (body.env !== undefined) {
      request.env = Object.entries(body.env).map(([key, value]) => `${key}=${value}`)
    }
    if (body.command !== undefined) request.command = body.command
    if (body.args !== undefined) request.args = body.args
    // The guest agent's ports are always exposed, whatever the caller asked for.
    // Measured: a template built without them boots and then refuses every command
    // and file call with a transport-level failure, because nothing routes to envd
    // — the installer's own base template exposes exactly these two. A caller's
    // `exposedPorts` are about their application, so the two sets are merged rather
    // than one overriding the other.
    const exposedPorts = [...new Set([...ENVD_PORTS, ...(body.exposedPorts ?? [])])].sort(
      (left, right) => left - right,
    )
    request.exposedPorts = exposedPorts
    if (body.probePort !== undefined) request.probePort = body.probePort
    if (body.probePath !== undefined) request.probePath = body.probePath
    if (body.allowInternetAccess !== undefined) {
      request.allowInternetAccess = body.allowInternetAccess
    }
    if (body.allowOut !== undefined) request.allowOut = body.allowOut
    if (body.denyOut !== undefined) request.denyOut = body.denyOut
    if (body.dns !== undefined) request.dns = body.dns
    if (body.registryUsername !== undefined) request.registryUsername = body.registryUsername
    if (body.registryPassword !== undefined) request.registryPassword = body.registryPassword
    if (body.instanceType !== undefined) request.instanceType = body.instanceType

    const job = wantsGuestAgentInjection
      ? await this.ociGuestAgentInjector!.createTemplateWithEnvd(request)
      : await this.cubeApi.createTemplate(request)
    try { await this.templateStore.insert({
      source: 'user', alias: null, published: false,
      templateId: job.templateID,
      ownerSub: user.sub,
      organizationId: user.organizationId ?? null,
      projectId,
      createdAt: new Date().toISOString(),
      image: body.image,
      buildId: job.jobID,
      ...(body.name === undefined ? {} : { name: body.name }),
    }, user.apiKeyId) } catch (error) {
      // A failed ownership write must never return a publicly usable build.
      await this.cubeApi.deleteTemplate(job.templateID).catch(cleanup => this.log.error({ templateId: job.templateID, err: cleanup }, 'unregistered build requires operator cleanup'))
      throw error
    }
    await this.billing.recorder.snapshotCreated({
      subjectId: subject,
      resourceId: job.templateID,
      attributes: { source: 'template_oci', image: body.image },
      openedByKeyId: this.billing.credentialKeyOf(user),
      projectId: projectId ?? undefined,
    })
    // Registry credentials are never logged, here or anywhere: they are the one
    // field in the request that is a secret rather than a setting.
    this.log.info(
      { templateId: job.templateID, buildId: job.jobID, ownerSub: user.sub, image: body.image },
      'template build accepted',
    )
    this.audit.record(user, { action: 'template.build', resourceType: 'template', resourceId: job.templateID })
    return this.toBuildJob(job)
  }

  /** Capture only a clean, dedicated build VM; native operator authority stays here. */
  private async assertDockerBuildSource(user: AuthenticatedUser, sandboxId: string): Promise<void> {
    const source = await this.assertOwnedSandbox(user, sandboxId)
    const info = await this.driver.getInfo(sandboxId)
    if (source.template === this.internalTemplate || info.metadata['velos.conversation'] || info.metadata['corevelos.templateBuild'] !== 'true' || info.state !== 'running' || info.volumeMounts?.length) {
      throw new AppError(409, 'template_source_invalid', 'Use a running disposable build sandbox with corevelos.templateBuild=true and no customer volume mounts or live Velos state.')
    }
    if (!this.captureTemplate) throw new AppError(503, 'template_capture_unavailable', 'Template capture must be enabled before preparing an image build.')
  }

  async prepareDockerTemplate(user: AuthenticatedUser, sandboxId: string, buildId: string, body: PrepareDockerTemplateBody) {
    await this.assertOwnedSandboxBudget(user, sandboxId)
    await this.assertDockerBuildSource(user, sandboxId)
    return prepareDockerTemplate(this.driver, sandboxId, buildId, body)
  }

  async getDockerTemplatePreparation(user: AuthenticatedUser, sandboxId: string, buildId: string) {
    await this.assertDockerBuildSource(user, sandboxId)
    return getDockerTemplatePreparation(this.driver, sandboxId, buildId)
  }

  templateBuildCapabilities(): {
    sandboxCapture: boolean
    ociImport: boolean
    ociGuestAgentInjection: boolean
    capturePreservesMemory: true
  } {
    return {
      sandboxCapture: this.captureTemplate !== undefined,
      ociImport: this.nativeTemplateBuilds,
      ociGuestAgentInjection: this.ociGuestAgentInjector !== undefined,
      capturePreservesMemory: true,
    }
  }

  async createTemplateFromSandbox(user: AuthenticatedUser, body: CreateTemplateFromSandboxBody): Promise<TemplateBuildJob> {
    return this.withResourceLocks([`sandbox-op:${body.sandboxId}`], async () => {
      const source = await this.assertOwnedSandboxBudget(user, body.sandboxId, { allowExternalVelosRead: true })
      const subject = source.organizationId ?? source.ownerSub
      await (this.billing.assertCanCreateTemplateCapture ?? this.billing.assertCanCreateSnapshot ?? this.billing.assertCanAccrue).call(this.billing, subject)
      if (!this.captureTemplate) throw new AppError(503, 'template_capture_unavailable', 'Sandbox template capture is disabled on this deployment. Enable CUBE_TEMPLATE_CAPTURE_MODE=api (recommended), master, or cli. Published templates remain available.')
      const info = await this.driver.getInfo(body.sandboxId)
      if (info.metadata.corevelosHostedRelease) throw conflict('Managed release runtimes cannot be exported as templates.')
      if (source.template === this.internalTemplate || info.metadata['velos.conversation']) throw new AppError(409, 'template_source_invalid', 'The live Velos agent workspace cannot be captured. Create a separate clean build sandbox.')
      if (info.metadata['corevelos.templateBuild'] !== 'true') throw new AppError(409, 'template_source_invalid', 'Use a disposable sandbox created with metadata corevelos.templateBuild=true.')
      if (info.state !== 'running') throw new AppError(409, 'template_source_invalid', 'The build sandbox must be running before capture.')
      if (info.volumeMounts?.length) throw new AppError(409, 'template_source_invalid', 'Build sandboxes must not mount persistent customer volumes.')
      if (body.dockerBuildId) {
        try {
          const prepared = await getDockerTemplatePreparation(this.driver, body.sandboxId, body.dockerBuildId)
          if (prepared.state !== 'ready' || !prepared.imageId) throw new Error('not ready')
          const binding = `python3 -c 'import json; p=json.load(open("/var/lib/corevelos-image/image.json")); assert p["buildId"] == "${body.dockerBuildId}" and p["imageId"] == "${prepared.imageId}"'`
          const stopped = await this.driver.runCommand(body.sandboxId, { command: `${binding} && flock -n /var/lib/corevelos-image/build.lock corevelos-image stop && sync`, timeoutMs: 30_000 })
          if (stopped.exitCode !== 0) throw new Error('not stopped')
        } catch {
          // This refusal is definitive: the native adapter has NOT been called.
          // A guest read/stop timeout must not become an unknown native capture.
          throw new AppError(409, 'template_source_invalid', 'Could not confirm a ready Docker preparation and clean daemon stop. Inspect this build sandbox and retry capture with the same key after resolving it.')
        }
      }
      await this.scrubSshTrustForTemplateCapture(user, body.sandboxId)
      const job = await this.captureTemplate(body.sandboxId)
      try {
        await this.templateStore.insert({
          source: 'user', alias: null, published: false, templateId: job.templateID,
          ownerSub: user.sub, organizationId: source.organizationId, projectId: source.projectId,
          createdAt: new Date().toISOString(), buildId: job.jobID, image: '', captureSandboxId: body.sandboxId,
          ...(body.name === undefined ? {} : { name: body.name }),
        }, user.apiKeyId)
      } catch (error) {
        await this.cubeApi.deleteTemplate(job.templateID).catch(() => this.log.error({ templateId: job.templateID }, 'unregistered capture requires operator cleanup'))
        throw error
      }
      await this.billing.recorder.snapshotCreated({ subjectId: source.organizationId ?? source.ownerSub,
        resourceId: job.templateID, attributes: { sandboxId: body.sandboxId, source: 'template_capture' },
        openedByKeyId: this.billing.credentialKeyOf(user), projectId: source.projectId ?? undefined })
      this.audit.record(user, { action: 'template.build', resourceType: 'template', resourceId: job.templateID, details: { sourceSandboxId: body.sandboxId } })
      return this.toBuildJob(job)
    })
  }

  /**
   * Rebuild a template from the spec it already has.
   *
   * Useful for one thing: picking up a moved tag, or a host whose guest components
   * have been upgraded since the template was built. It does not re-pull — the
   * phase reported is `SNAPSHOTTING` — and it cannot change the spec, so the
   * request body is empty by contract.
   */
  async rebuildTemplate(user: AuthenticatedUser, templateId: string): Promise<TemplateBuildJob> {
    const record = await this.assertOwnedTemplate(user, templateId)
    if (!this.nativeTemplateBuilds) throw new AppError(503, 'template_oci_unavailable', 'Customer native rebuilds are unavailable. Prepare and capture a new funded build sandbox instead.')
    const subject = record.organizationId ?? record.ownerSub
    await this.assertProjectBudget(subject, record.projectId)
    await (this.billing.assertCanCreateSnapshot ?? this.billing.assertCanAccrue).call(this.billing, subject)
    await this.assertCreateEntitlements(subject, user)
    const job = await this.cubeApi.rebuildTemplate(record.templateId)
    await this.templateStore.update(record.templateId, { buildId: job.jobID })
    this.log.info(
      { templateId, buildId: job.jobID, ownerSub: user.sub },
      'template rebuild accepted',
    )
    return this.toBuildJob(job)
  }

  async getTemplateBuildStatus(
    user: AuthenticatedUser,
    templateId: string,
    buildId: string,
  ): Promise<TemplateBuildStatus> {
    const record = await this.assertOwnedTemplate(user, templateId)
    if (record.buildId !== buildId) throw notFound('Template build was not found.')
    const status = await this.cubeApi.getTemplateBuildStatus(record.templateId, buildId)
    const mapped: TemplateBuildStatus = {
      templateId: status.templateID || templateId,
      buildId: status.buildID || buildId,
      status: status.status,
      state: this.toBuildState(status.status),
      progress: status.progress ?? 0,
    }
    if (status.message) mapped.message = status.message
    const diagnostics = toBuildDiagnostics(status.diagnostics)
    if (diagnostics) mapped.diagnostics = diagnostics
    return mapped
  }

  /**
   * What upstream has to say about a build.
   *
   * On CubeSandbox v0.9.1+ this is a real, cursor-paginated build transcript:
   * `lines` is formatted events, `events`/`live` keep their timestamp, component,
   * phase, level, node and stream metadata, and `phase`/`nextCursor`/`hasMore`/
   * `availability` describe the page. Older runtimes return only one or two phase
   * lines; the mapping keeps those responses working by filling the metadata only
   * when upstream sends it. `query` is forwarded as pagination/filter parameters
   * (`offset`, `limit`, `since`, `level`, `component`, `node`, `follow`).
   */
  async getTemplateBuildLogs(
    user: AuthenticatedUser,
    templateId: string,
    buildId: string,
    query: TemplateBuildLogsQuery = {},
  ): Promise<TemplateBuildLogs> {
    const record = await this.assertOwnedTemplate(user, templateId)
    if (record.buildId !== buildId) throw notFound('Template build was not found.')
    const logs = await this.cubeApi.getTemplateBuildLogs(record.templateId, buildId, query)
    const mapped: TemplateBuildLogs = {
      templateId,
      buildId: logs.buildID || buildId,
      status: logs.status ?? 'unknown',
      state: this.toBuildState(logs.status),
      progress: logs.progress ?? 0,
      lines: (logs.lines ?? []).filter((line): line is string => typeof line === 'string'),
    }
    if (typeof logs.phase === 'string') mapped.phase = logs.phase
    const events = toBuildLogEvents(logs.events)
    if (events !== undefined) mapped.events = events
    const live = toBuildLogEvents(logs.live)
    if (live !== undefined && live.length > 0) mapped.live = live
    if (typeof logs.nextCursor === 'number' && Number.isInteger(logs.nextCursor) && logs.nextCursor >= 0) {
      mapped.nextCursor = logs.nextCursor
    }
    if (typeof logs.hasMore === 'boolean') mapped.hasMore = logs.hasMore
    if (typeof logs.availability === 'string') mapped.availability = logs.availability
    return mapped
  }

  private toTemplateDetail(detail: CubeTemplateDetail): TemplateDetail {
    const mapped: TemplateDetail = this.toTemplateSummary(detail)
    if (detail.networkType) mapped.networkType = detail.networkType
    if (detail.storageBackend) mapped.storageBackend = detail.storageBackend
    if (detail.configuredQos) mapped.configuredQos = detail.configuredQos
    if (typeof detail.allowInternetAccess === 'boolean') {
      mapped.allowInternetAccess = detail.allowInternetAccess
    }
    if (Array.isArray(detail.replicas)) mapped.replicaCount = detail.replicas.length
    const cpu = templateCpuMilli(detail.createRequest)
    const memory = templateMemoryMib(detail.createRequest)
    const maxCpu = templateMaxCpuMilli(detail.createRequest)
    const maxMemory = templateMaxMemoryMib(detail.createRequest)
    const diskMib = templateDiskMib(detail.createRequest)
    if (cpu !== undefined) mapped.cpu = cpu
    if (memory !== undefined) mapped.memory = memory
    if (maxCpu !== undefined) mapped.maxCpu = maxCpu
    if (maxMemory !== undefined) mapped.maxMemory = maxMemory
    if (diskMib !== undefined) mapped.diskMib = diskMib
    const annotations = detail.createRequest?.annotations
    if (annotations && Object.keys(annotations).length > 0) mapped.annotations = annotations
    return mapped
  }

  private catalogSummary(item: CubeTemplateSummary, record?: TemplateRecord): TemplateSummary {
    const summary = this.toTemplateSummary(item)
    if (summary.templateId === this.defaultTemplate) summary.isDefault = true
    summary.source = record?.source ?? 'snapshot'
    summary.canManage = record?.source === 'user'
    // Native public flags/aliases do not confer platform authorization.
    summary.public = record?.source === 'platform' && record.published
    if (record) {
      summary.aliases = record.alias ? [record.alias] : []
      if (record.name) summary.name = record.name
      if (record.source === 'user') summary.createdBy = record.createdBy ?? 'user'
      if (record.source === 'user' && record.projectId) summary.projectId = record.projectId
      if (record.buildId) summary.jobId = record.buildId
      const updatedAt = [record.updatedAt, summary.updatedAt, summary.createdAt, record.createdAt]
        .filter((value): value is string => value !== undefined && Number.isFinite(Date.parse(value)))
        .sort((left, right) => Date.parse(right) - Date.parse(left))[0]
      if (updatedAt) summary.updatedAt = updatedAt
    }
    return summary
  }

  getDefaultTemplate(): string {
    return this.defaultTemplate
  }

  /** Allows single-tenant self-hosted deployments to update the resolved default after host template sync. */
  setDefaultTemplate(templateId: string): void {
    const trimmed = templateId.trim()
    if (trimmed.length > 0) this.defaultTemplate = trimmed
  }

  async listTemplates(user: AuthenticatedUser, query: ListTemplatesQuery): Promise<ListTemplatesResponse> {
    const [items, records] = await Promise.all([this.cubeApi.listTemplates(query.instanceType), this.catalogRecords()])
    const visible = new Map((await this.projectResolver.filterAccessible(user, records.filter(r => r.source === 'user'))).map(r => [r.templateId,r]))
    for (const r of records) if (r.source === 'platform' && r.published) visible.set(r.templateId,r)
    const snapshots = new Set((await this.projectResolver.filterAccessible(user, await this.storageStore.all('snapshot'))).map(r => r.snapshotId))
    const templates: TemplateSummary[] = []
    for (const item of items) {
      const kind = this.templateKind(item.templateID)
      if (query.kind !== 'all' && query.kind !== kind) continue
      const record = visible.get(item.templateID)
      if (kind === 'snapshot' ? !snapshots.has(item.templateID) : !record) continue
      if (query.source && query.source !== 'all' && record?.source !== query.source) continue
      templates.push(this.catalogSummary(item,record))
    }
    if (query.offset === undefined && query.limit === undefined) return { templates }

    templates.sort((left, right) => left.templateId.localeCompare(right.templateId))
    const offset = query.offset ?? 0
    const end = offset + (query.limit ?? 50)
    return {
      templates: templates.slice(offset, end),
      ...(end < templates.length ? { nextOffset: end } : {}),
    }
  }

  async getTemplate(user: AuthenticatedUser, reference: string): Promise<TemplateDetail> {
    let record: TemplateRecord | undefined
    if (this.templateKind(reference) === 'snapshot') await this.assertOwnedSnapshot(user, reference)
    else record = await this.ownTemplate(user, reference)
    const detail = await this.cubeApi.getTemplate(record?.templateId ?? reference)
    return { ...this.toTemplateDetail(detail), ...this.catalogSummary(detail,record) }
  }

  /** Admin inventory includes quarantined native entries, but never promotes them. */
  async adminTemplateCatalog(): Promise<{ templates: Array<TemplateSummary & { registered: boolean; published: boolean }> }> {
    const [items,records] = await Promise.all([this.cubeApi.listTemplates(),this.catalogRecords()])
    const byId = new Map(records.map(r => [r.templateId,r]))
    return { templates: items.filter(i => this.templateKind(i.templateID) === 'template').map(i => {
      const r = byId.get(i.templateID)
      return { ...this.toTemplateSummary(i), ...(r ? this.catalogSummary(i,r) : {}), registered: !!r, published: r?.published ?? false, canManage: false }
    }) }
  }

  async publishPlatformTemplate(templateId: string, name: string, alias: string | null, published: boolean): Promise<TemplateDetail> {
    if (!published) alias = null
    if (alias && !/^corevelos-[a-z0-9][a-z0-9-]{0,53}$/.test(alias)) throw conflict('Platform aliases must start with corevelos-')
    if (published && templateId === this.internalTemplate && templateId !== this.defaultTemplate) throw conflict('The Velos Agent runtime must remain private')
    const existing = await this.templateStore.get(templateId)
    if (existing?.source === 'user') throw conflict('A workspace template cannot be promoted through platform publication')
    const detail = await this.cubeApi.getTemplate(templateId)
    if (detail.templateID !== templateId || this.templateKind(templateId) !== 'template') throw notFound('Use the canonical template ID')
    if (published && (detail.status !== 'READY' || !(await this.templateReadiness(detail)))) {
      throw conflict('Publication requires a READY replica on a healthy, schedulable node')
    }
    if (templateId === this.defaultTemplate && !published) throw conflict('The configured default template must remain published')
    await this.templateStore.publishPlatform({ templateId, source: 'platform', ownerSub: '', organizationId: null, projectId: null,
      createdAt: existing?.createdAt ?? detail.createdAt ?? new Date().toISOString(), image: detail.imageInfo ?? '',
      buildId: detail.jobID ?? '', name, alias, published }, this.defaultTemplate)
    this.platformTemplateCache.clear()
    const record = await this.templateStore.get(templateId)
    return { ...this.toTemplateDetail(detail), ...this.catalogSummary(detail,record) }
  }

  /** Workspace aliases live in Postgres, never Cube's global namespace.
   * Resolve and authorize the canonical ID before touching the native image.
   * A native detail must exist before aliasing a build that has not finished.
   */
  async setTemplateAlias(
    user: AuthenticatedUser,
    templateId: string,
    alias: string | null,
  ): Promise<TemplateDetail> {
    const record = await this.assertOwnedTemplate(user, templateId)
    const normalised = alias === null || alias === '' ? null : alias
    if (normalised && (normalised.startsWith('corevelos-') || normalised.startsWith('tpl-') || normalised.startsWith('snap-') ||
      (await this.catalogRecords()).some(r => r.source === 'platform' && r.alias === normalised))) {
      throw conflict('That alias is reserved for the platform catalog')
    }
    const detail = await this.cubeApi.getTemplate(record.templateId)
    await this.templateStore.update(record.templateId, { alias: normalised })
    this.platformTemplateCache.clear()
    this.audit.record(user, { action: 'template.alias', resourceType: 'template', resourceId: record.templateId, details: { alias: normalised } })
    this.log.info({ templateId: record.templateId, ownerSub: user.sub, alias: normalised }, 'workspace template alias set')
    const updated = await this.templateStore.get(record.templateId)
    return { ...this.toTemplateDetail(detail), ...this.catalogSummary(detail, updated ?? record) }
  }

  /**
   * Reclaim a template built through this API.
   *
   * Only those: an id this service did not issue is the operator's, and reclaiming
   * the deployment's base image on a caller's request would take every other
   * tenant's sandboxes with it. A **failed** build is deletable for the same reason
   * it is listable — it holds an artifact and a registry row, and leaving it as the
   * only trace of a mistyped image would make the catalog grow forever.
   *
   * `sync=true` again, so a 200 means the extents are gone rather than queued.
   * CubeAPI can answer 409 for several distinct reasons (a child sandbox still
   * booting from the template, a build/snapshot operation in progress, or an
   * ambiguous name) and those are remapped into different conflict messages below;
   * a 400 invalid deletion request or a retryable 503 passes through unchanged.
   * Ownership is only dropped once upstream confirms deletion (or 404).
   */
  async deleteTemplate(
    user: AuthenticatedUser,
    templateId: string,
  ): Promise<DeleteTemplateResponse> {
    const record = await this.assertOwnedTemplate(user, templateId)
    templateId = record.templateId
    try {
      await this.cubeApi.deleteTemplate(templateId)
    } catch (error) {
      const conflictKind = templateDeleteConflictKind(error)
      if (conflictKind === 'in-use') {
        throw new AppError(
          409,
          'conflict',
          `Template ${templateId} is still the copy-on-write base of a running sandbox. Kill the sandboxes booted from it first, then reclaim the template.`,
          { cause: error, details: { templateId } },
        )
      }
      if (conflictKind === 'ambiguous') {
        throw new AppError(
          409,
          'conflict',
          `Template ${templateId} cannot be deleted because the name is ambiguous — it matches multiple snapshots or both a template alias and a snapshot name. Use its canonical template ID instead.`,
          { cause: error, details: { templateId }, ...retryAfterOption(error) },
        )
      }
      if (conflictKind === 'in-progress') {
        throw new AppError(
          409,
          'conflict',
          `Template ${templateId} cannot be deleted while a build or snapshot operation is already in progress. Wait for it to finish, then retry the delete.`,
          { cause: error, details: { templateId }, ...retryAfterOption(error) },
        )
      }
      // Retain durable ownership on ambiguous/transient upstream failure.
      if (!(error instanceof AppError && error.statusCode === 404)) throw error
    }
    await this.templateStore.delete(templateId)
    this.platformTemplateCache.clear()
    await this.billing.recorder.snapshotDeleted({ resourceId: templateId })
    this.audit.record(user, { action: 'template.delete', resourceType: 'template', resourceId: templateId })
    this.log.info({ templateId, ownerSub: user.sub }, 'template deleted')
    return { status: 'deleted', templateId }
  }

  /**
   * Reclaim a snapshot's storage.
   *
   * CubeAPI has no `DELETE /snapshots/{id}`; snapshots are registry entries whose
   * ids carry a `snap-` prefix, so the delete goes through the template route.
   * Before this existed the catalog could only grow — a snapshot taken by this
   * service was reclaimable only with `cubemastercli` on the host.
   *
   * The registry entry is dropped once the upstream delete has been attempted, for
   * the same reason `kill` does it: if that delete failed, this process must not
   * keep advertising a snapshot it can no longer roll back to.
   *
   * One failure is the exception, and `fork` is what makes it common: a snapshot a
   * running sandbox booted from is that sandbox's copy-on-write base, and upstream
   * refuses to reclaim it while the reference is held. That snapshot is not lost —
   * it is in use — so forgetting it would strand storage the caller owns with no
   * way left to reclaim it. The entry survives, and the caller is told to kill the
   * sandbox first rather than being handed an upstream error code.
   */
  async deleteSnapshot(
    user: AuthenticatedUser,
    snapshotId: string,
  ): Promise<DeleteSnapshotResponse> {
    if (!snapshotId.startsWith('snap-')) {
      const matching = new Set<string>()
      let nextToken: string | undefined
      const seen = new Set<string>()
      for (let page = 0; page < 50; page++) {
        const result = await this.listSnapshots(user, { name: snapshotId, limit: 100, ...(nextToken ? { nextToken } : {}) })
        for (const row of result.snapshots) if (row.names.includes(snapshotId)) matching.add(row.snapshotId)
        if (matching.size > 1) throw conflict('More than one accessible snapshot has that name. Delete using its snapshot ID.')
        if (!result.nextToken) break
        if (seen.has(result.nextToken) || page === 49) throw new AppError(503, 'upstream_error', 'Snapshot name lookup did not finish.')
        seen.add(result.nextToken)
        nextToken = result.nextToken
      }
      const resolved = [...matching][0]
      if (!resolved) throw notFound(`Snapshot ${snapshotId} was not found.`)
      snapshotId = resolved
    }
    await this.assertOwnedSnapshot(user, snapshotId)
    try {
      await this.cubeApi.deleteTemplate(snapshotId)
    } catch (error) {
      const conflictKind = templateDeleteConflictKind(error)
      if (conflictKind === 'in-use') {
        this.log.info(
          { snapshotId, ownerSub: user.sub },
          'snapshot reclaim refused: still the boot base of a running sandbox',
        )
        // Cube v0.7.1 (#1620) made referenced-snapshot deletes succeed — the
        // row goes immediately, storage is reclaimed after the last reference
        // releases — so this 409 should no longer fire on a current fabric.
        // It stays for a fabric that still refuses (or a rollback): mapping
        // the refusal to a conflict with the remedy in it beats passing an
        // opaque upstream 500 through.
        throw new AppError(
          409,
          'conflict',
          `Snapshot ${snapshotId} is still the copy-on-write base of a running sandbox — most likely one forked from it. Kill that sandbox first, then reclaim the snapshot.`,
          { cause: error, details: { snapshotId } },
        )
      }
      if (conflictKind === 'ambiguous') {
        throw new AppError(
          409,
          'conflict',
          `Snapshot ${snapshotId} cannot be deleted because the name is ambiguous — it matches multiple snapshots or both a template alias and a snapshot name. Delete using its snapshot ID instead.`,
          { cause: error, details: { snapshotId }, ...retryAfterOption(error) },
        )
      }
      if (conflictKind === 'in-progress') {
        throw new AppError(
          409,
          'conflict',
          `A snapshot operation for ${snapshotId} is already in progress. Wait for it to finish, then retry the delete.`,
          { cause: error, details: { snapshotId }, ...retryAfterOption(error) },
        )
      }
      if (!(error instanceof AppError && error.statusCode === 404)) throw error
    }
    await this.storageStore.delete('snapshot', snapshotId)
    await this.billing.recorder.snapshotDeleted({ resourceId: snapshotId })
    this.log.info({ snapshotId, ownerSub: user.sub }, 'snapshot deleted')
    return { status: 'deleted', snapshotId }
  }

  /** Reachability of the CubeAPI gateway, for `GET /health`. */
  async checkCubeHealth(): Promise<{ reachable: boolean; latencyMs?: number; error?: string }> {
    const startedAt = Date.now()
    try {
      await this.cubeApi.health()
      return { reachable: true, latencyMs: Date.now() - startedAt }
    } catch (error) {
      const message = error instanceof AppError ? error.message : String(error)
      return { reachable: false, latencyMs: Date.now() - startedAt, error: message }
    }
  }

  async checkCubeReadiness(): Promise<void> {
    await this.cubeApi.checkInventoryReadiness()
  }

  /**
   * One pass of the never-billed-if-never-reachable rule.
   *
   * Public so a test can drive it deterministically and an operator endpoint could later
   * force one, exactly like the canary's `probeOnce`. Never throws: the caller is a
   * timer, and a sweep that throws would stop protecting every later sandbox.
   *
   * The order of the three checks is the safety argument. Cheapest and most certain
   * first (has anything ever reached it), then upstream state (is this even an outage
   * rather than an ordinary expiry), and only then a live probe. Nothing is killed on
   * the strength of silence alone, and nothing is voided unless the kill was confirmed —
   * an unconfirmed kill leaves a MicroVM that may still be burning hardware, and
   * discarding usage for hardware still in use is the one error this file must not make.
   */
  async sweepOrphans(): Promise<OrphanSweepResult> {
    const result: OrphanSweepResult = {
      examined: 0,
      reachable: 0,
      reaped: 0,
      skipped: 0,
      undecided: 0,
    }
    const cutoff = Date.now() - this.orphanGraceMs
    const eligible = [...this.sandboxes.values()].filter(
      (record) =>
        record.state !== 'paused' &&
        record.firstGuestContactAt === undefined &&
        Date.parse(record.createdAt) <= cutoff,
    )
    // Rotate across eligible candidates so skipped/undecided entries at the front
    // of the map cannot permanently starve newer broken sandboxes behind them.
    const start = eligible.length > 0 ? this.orphanSweepCursor % eligible.length : 0
    const rotated = start > 0 ? [...eligible.slice(start), ...eligible.slice(0, start)] : eligible
    const candidates = rotated.slice(0, ORPHAN_SWEEP_BATCH)
    if (eligible.length > 0) {
      this.orphanSweepCursor = (start + candidates.length) % eligible.length
    }

    for (const record of candidates) {
      result.examined += 1
      const sandboxId = record.sandboxId

      let state: DriverSandboxInfo['state'] | undefined
      try {
        state = (await withDeadline(this.driver.getInfo(sandboxId), PROBE_TIMEOUT_MS, 'getInfo'))
          .state
      } catch (error) {
        // Could not tell. Upstream unreachable is not evidence about the guest path,
        // and this is the branch where guessing costs a customer their sandbox.
        this.log.warn({ sandboxId, err: error }, 'orphan sweep: upstream did not answer')
        result.undecided += 1
        continue
      }
      this.syncObservedState(record, state)
      if (state !== 'running') {
        result.skipped += 1
        continue
      }

      let probeError: unknown
      try {
        // Any answer at all proves the path works; the witness stamps contact, so a
        // pre-warmed sandbox that is merely idle is never examined again.
        await withDeadline(this.driver.listFiles(sandboxId, '/', 1), PROBE_TIMEOUT_MS, 'probe')
        result.reachable += 1
        continue
      } catch (error) {
        probeError = error
      }

      const verdict = probeVerdict(probeError)
      if (verdict !== 'unreachable') {
        // Spared, and counted for what it was. Note that a spared-by-error sandbox is
        // *not* stamped as contacted — only a probe that actually resolved is — so it
        // is examined again next sweep. That costs one probe and keeps the exemption
        // meaning exactly what it says.
        if (verdict === 'answered') result.reachable += 1
        else if (verdict === 'gone') result.skipped += 1
        else {
          this.log.warn(
            { sandboxId, err: probeError },
            'orphan sweep: the probe settled nothing — leaving the sandbox alone',
          )
          result.undecided += 1
        }
        continue
      }

      // Last look before doing anything irreversible. A probe is not instantaneous,
      // and in that window the owner may have used the sandbox successfully (which
      // disproves the whole finding) or killed it themselves (in which case its meters
      // are already closed on the ordinary path and re-closing them as voided would
      // erase usage that really happened).
      const current = this.sandboxes.get(sandboxId)
      if (current === undefined) {
        result.skipped += 1
        continue
      }
      if (current.firstGuestContactAt !== undefined) {
        result.reachable += 1
        continue
      }

      // Running upstream, unreachable from outside, never once used: the outage
      // signature. Capture lifecycle logs first, then kill — confirmation is what
      // licenses the void below.
      const lifecycleLogs = await this.getSandboxLifecycleLogsTail(sandboxId)
      try {
        await this.driver.kill(sandboxId)
      } catch (killError) {
        this.log.error(
          { sandboxId, err: killError },
          'orphan sweep: could not kill an unreachable sandbox — it stays billed until it expires',
        )
        result.undecided += 1
        continue
      }
      this.evictLocalRecord(record)
      await this.billing.recorder.sandboxVoided({ sandboxId })
      result.reaped += 1
      this.audit.record(
        {
          sub: record.ownerSub,
          ...(record.organizationId ? { organizationId: record.organizationId } : {}),
          claims: { sub: record.ownerSub },
        },
        {
          action: 'sandbox.reaped_orphan',
          resourceType: 'sandbox',
          resourceId: sandboxId,
          details: {
            template: record.template,
            createdAt: record.createdAt,
            failure: redactDiagnosticText(probeError instanceof Error ? probeError.message : String(probeError), 512),
            ...(probeError instanceof AppError ? { errorCode: probeError.code, statusCode: probeError.statusCode } : {}),
            ...(lifecycleLogs ? { lifecycleLogs } : {}),
          },
        },
      )
      // Alertable. One of these is a customer who could not use what they asked for;
      // a run of them is the platform being broken for everybody.
      this.log.error(
        {
          sandboxId,
          ownerSub: record.ownerSub,
          template: record.template,
          createdAt: record.createdAt,
          err: probeError,
        },
        'reaped an unreachable sandbox and voided its metering — the guest path is broken',
      )
    }
    return result
  }

  /** Sandboxes this process is currently responsible for. Used by shutdown. */
  trackedSandboxIds(): string[] {
    return [...this.sandboxes.keys()]
  }

  /**
   * Graceful shutdown. Every tracked MicroVM is killed so its loopback storage
   * extents are released instead of waiting for the idle timeout — the registry
   * is in-memory, so a restart could never reclaim them itself. Kills run
   * concurrently and failures are logged, never thrown: shutdown must complete.
   */
  async shutdown(): Promise<void> {
    this.templateBuildQueue.close()
    await this.warmPool?.stop()
    const tracked = this.trackedSandboxIds()
    if (!this.killOnShutdown) {
      if (tracked.length > 0) {
        this.log.warn(
          { count: tracked.length },
          'leaving sandboxes running (KILL_TRACKED_SANDBOXES_ON_SHUTDOWN=false)',
        )
      }
      this.driver.forgetAll()
      return
    }

    if (tracked.length > 0) {
      this.log.info({ count: tracked.length }, 'killing tracked sandboxes before shutdown')
    }
    await Promise.all(
      tracked.map(async (sandboxId) => {
        try {
          await this.driver.kill(sandboxId)
          await this.billing.recorder.sandboxTerminated({ sandboxId })
        } catch (error) {
          this.log.error({ sandboxId, err: error }, 'failed to kill sandbox during shutdown')
        } finally {
          this.sandboxes.delete(sandboxId)
          this.lastUpstreamIdleRefreshAt.delete(sandboxId)
          this.forgetExposure(sandboxId)
        }
      }),
    )
    this.lastUpstreamIdleRefreshAt.clear()
    // Durable storage outlives API processes and sandbox shutdown.
    this.driver.forgetAll()
  }
}

import { SnapshotModeSchema, RestartStatusSchema, TemplateQosSchema } from './runtime.js'
/**
 * Response bodies for the public REST API.
 *
 * These carry no operator-tunable bounds, so they are plain constants. Optional
 * string fields are optional on purpose: envd sends a fully populated Jupyter
 * display dict with `null` for every format it did not produce, and the driver
 * drops those keys rather than forwarding a null into a string field.
 */
import { z } from 'zod'

import { SandboxStateSchema } from './primitives.js'
import { SandboxExposureSchema } from './primitives.js'
import { RunCodeLanguageSchema } from './primitives.js'
import { BulkSandboxActionSchema } from './requests.js'

/** A volume attached to a sandbox at a guest path. */
export const VolumeMountSchema = z.object({
  name: z.string(),
  path: z.string(),
  readOnly: z.boolean().optional(),
})

/**
 * Everything a list row can say about a sandbox.
 *
 * Deliberately a subset of what upstream knows: filling in `diskSizeMB` and
 * friends for a list would cost one extra upstream read per row, so those live on
 * the detail shape below and a list stays a single call.
 */
export const SandboxSchema = z.object({
  sandboxId: z.string(),
  template: z.string(),
  state: SandboxStateSchema,
  restartStatus: RestartStatusSchema.optional(),
  metadata: z
    .record(z.string(), z.string())
    .describe(
      "The labels the sandbox was created with, as CubeMaster reports them — which means its own annotations are mixed in alongside: `cube.*` keys (instance type, numa node, the snapshot the runtime was restored from) and an `X-Caller` key it stamps itself. They are passed through rather than filtered so an operator sees what the host sees; a client showing user labels should skip keys prefixed `cube.` and the `X-Caller` key. Only the keys a caller supplied, plus `corevelos.owner`, are this service's.",
    ),
  startedAt: z.string().describe('ISO-8601 creation timestamp.'),
  timeoutSeconds: z.number().int().refine((value) => value === -1 || value > 0).optional()
    .describe('Last requested lifetime; -1 explicitly means unlimited. Absent when unavailable.'),
  endAt: z
    .string()
    .optional()
    .describe('ISO-8601 runtime deadline re-read from upstream. Absent for never-timeout sandboxes or when the deadline is unavailable.'),
  envdVersion: z.string().optional(),
  cpuCount: z.number().int().optional(),
  memoryMB: z.number().int().optional(),
  alias: z.string().optional().describe('Template name this sandbox was booted from.'),
  allowInternetAccess: z
    .boolean()
    .optional()
    .describe('Whether egress to the public internet is permitted. Absent means inherited.'),
  /**
   * CubeAPI accepts a lifecycle on create but does not report one back on any read,
   * so these two are answered from what this control plane recorded when it created
   * the sandbox. **Absent means unknown, not `false`** — a sandbox created before a
   * restart, or by something other than this process, cannot be described here, and
   * saying `false` would be inventing an answer.
   */
  autoPause: z
    .boolean()
    .optional()
    .describe(
      'True when the idle timeout pauses the MicroVM instead of killing it. Absent when this control plane cannot tell.',
    ),
  autoResume: z
    .boolean()
    .optional()
    .describe(
      'True when a request to a paused sandbox wakes it automatically. Absent when this control plane cannot tell.',
    ),
  domain: z
    .string()
    .optional()
    .describe('Host the sandbox is reachable on, when the deployment exposes ports.'),
  /**
   * Port exposure, as this sandbox was created with.
   *
   * Same honesty rule as `autoPause`: answered from what this control plane
   * recorded, so **absent means unknown, not `restricted`** — a sandbox this
   * process did not create (or that predates the exposure record) cannot be
   * described here. `GET /sandboxes/{id}/preview-urls` resolves the same
   * question from the durable record and never reports `unknown`.
   */
  exposure: z
    .enum(['public', 'restricted'])
    .optional()
    .describe(
      'Whether ports are public or token-gated. Absent when this control plane cannot tell.',
    ),
  /**
   * The project this sandbox belongs to.
   *
   * Same honesty rule as `autoPause`: answered from what this control plane
   * recorded, so **absent means unknown** — a sandbox this process did not create,
   * or that predates the projects feature, has no project on its in-memory record.
   * A reconciler sweep re-attributes it from Cube metadata after a restart.
   */
  projectId: z
    .string()
    .optional()
    .describe('Project the sandbox is attributed to. Absent when this control plane cannot tell.'),
  volumeMounts: z.array(VolumeMountSchema).optional(),
})

/**
 * A single sandbox read, enriched from native CubeAPI.
 *
 * These three fields are the ones the SDK's own model drops, so they cost one
 * extra upstream call. `GET /api/v1/sandboxes/{id}` pays it; a list row does not,
 * because the alternative is a list whose cost grows with its length. Everything
 * obtainable from the SDK in the same breath lives on `SandboxSchema` instead.
 *
 * `envdAccessToken` is deliberately not here. Upstream returns it on the same
 * document; it is a guest credential, and forwarding it would hand every reader a
 * direct channel to the MicroVM behind the control plane's back.
 */
export const SandboxDetailSchema = SandboxSchema.extend({
  configuredQos: TemplateQosSchema.optional().describe('Recorded template ceilings; this describes configuration, not measured limiter effectiveness.'),
  cpuMilli: z
    .number()
    .int()
    .optional()
    .describe('CPU allocation in millicores, when CubeMaster reports it.'),
  diskSizeMB: z.number().int().optional().describe('Provisioned writable layer size in MiB.'),
  errorReason: z
    .string()
    .optional()
    .describe('Primary container exit/failure reason reported by runtime (e.g. OOMKilled, SandboxCrashed, PauseFailed, Completed, Error).'),
  idleTimeoutSeconds: z.number().int().positive().optional().describe('Configured inactivity auto-pause threshold in seconds.'),
  pausedTtlSeconds: z.number().int().nonnegative().optional().describe('Configured abandoned-paused auto-delete TTL in seconds (0 = disabled).'),
  pausedAt: z.string().optional().describe('ISO timestamp when this sandbox transitioned to paused.'),
  lastActivityAt: z.string().optional().describe('ISO timestamp of the last recorded exec/PTY/files/preview activity.'),
  lastWakeLatencyMs: z.number().int().nonnegative().optional().describe('Measured wake latency in milliseconds for the most recent transparent auto-wake.'),
  clientId: z
    .string()
    .optional()
    .describe(
      'The Cube node the sandbox was placed on — upstream calls it the client id; on this fabric it is the node\'s address, so it is also the join key for a fleet read. Operator-only: absent for tenant sessions and API keys, whose owners have no legitimate use for a node address.',
    ),
})

/**
 * The create response is the one moment the traffic token is delivered alongside
 * the sandbox — mirroring upstream's own single-delivery design, where the token
 * is minted at create and never re-read by any later call.
 *
 * Present iff the sandbox was created `restricted`. Treat it as a credential:
 * anyone holding it can reach every port of this sandbox until it is reclaimed.
 */
export const CreateSandboxResponseSchema = SandboxSchema.extend({
  trafficAccessToken: z
    .string()
    .optional()
    .describe(
      'Bearer token for reaching a restricted sandbox. Present iff exposure is restricted; delivered here once.',
    ),
})

/**
 * `GET /sandboxes/{id}/preview-urls` — everything needed to build and reach a
 * preview URL.
 *
 * URLs are not enumerated because the proxy routes *any* port: the builder rule
 * is `https://{port}-{sandboxId}.{domain}/{path}` (also served as plain HTTP,
 * and as `http://{proxy}/sandbox/{sandboxId}/{port}/{path}` where a wildcard
 * DNS record or certificate is not available). Any port the guest listens on is
 * reachable, so the token (when restricted) guards all of them at once.
 */
export const PreviewUrlsResponseSchema = z.object({
  sandboxId: z.string(),
  domain: z.string().describe('Host suffix every preview URL is built on.'),
  exposure: SandboxExposureSchema.describe('Whether ports are public or token-gated.'),
  trafficAccessToken: z
    .string()
    .optional()
    .describe(
      'Bearer token every request must carry (header `e2b-traffic-access-token`) while exposure is restricted. Absent for public sandboxes and for sandboxes this control plane has no exposure record of.',
    ),
})

export const SandboxActivityCountsSchema = z.object({
  unknown: z.number().int().nonnegative().optional(),
  running: z.number().int().nonnegative(),
  paused: z.number().int().nonnegative(),
  pausing: z.number().int().nonnegative(),
})

export const SandboxActivitySchema = z.object({
  workspace: z.object({ kind: z.enum(['personal', 'organization', 'project']), id: z.string().min(1) }),
  observedAt: z.string().datetime(),
  mine: SandboxActivityCountsSchema.describe('Sandboxes created by the caller in this workspace, before list filters or pagination.'),
  organization: SandboxActivityCountsSchema.optional().describe('Whole active organization, including mine. Only returned to organization owner/admin sessions.'),
})

export const ListSandboxesResponseSchema = z.object({
  sandboxes: z.array(SandboxSchema),
  activity: SandboxActivitySchema.optional().describe('Live Cube inventory counts independent of table filters and pagination. Optional for compatibility with older servers.'),
  nextToken: z
    .string()
    .optional()
    .describe('Pass back as ?nextToken for the next page. Absent on the last page.'),
})

export const BulkKillFailureSchema = z.object({
  sandboxId: z.string(),
  code: z.string(),
  message: z.string(),
})

export const BulkKillSandboxesResponseSchema = z.object({
  matched: z.number().int().nonnegative(),
  killed: z.number().int().nonnegative(),
  sandboxIds: z.array(z.string()),
  failed: z.array(BulkKillFailureSchema),
  dryRun: z.boolean(),
})

export const BulkSandboxActionFailureSchema = z.object({
  sandboxId: z.string(),
  code: z.string(),
  message: z.string(),
})

/**
 * Per-ID outcome of a selection-based bulk lifecycle action.
 *
 * Every requested ID ends up in exactly one of `succeededIds` or `failed`, so a
 * client can keep the failed rows selected for retry without guessing which ones
 * the server actually touched.
 */
export const BulkSandboxActionResponseSchema = z.object({
  action: BulkSandboxActionSchema,
  /** Unique IDs sent by the caller. */
  requested: z.number().int().nonnegative(),
  /** Requested IDs that resolved to an accessible sandbox. */
  matched: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  succeededIds: z.array(z.string()),
  failed: z.array(BulkSandboxActionFailureSchema),
})

export const SandboxQuotaSummaryResponseSchema = z.object({
  observedAt: z.string().datetime(),
  running: z.number().int().nonnegative(),
  paused: z.number().int().nonnegative(),
  pausing: z.number().int().nonnegative(),
  maxActiveMachines: z.number().int().positive(),
  maxPausedMachines: z.number().int().positive().optional(),
  allocatedCpuMilli: z.number().int().nonnegative(),
  allocatedMemoryMib: z.number().int().nonnegative(),
  burnRateMicrosPerHour: z.number().int().nonnegative(),
  tierId: z.string().optional(),
  currency: z.string().default('USD'),
})

export const SandboxGroupSummarySchema = z.object({
  groupKey: z.string(),
  groupValue: z.string(),
  running: z.number().int().nonnegative(),
  paused: z.number().int().nonnegative(),
  pausing: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  earliestStartedAt: z.string(),
  elapsedSeconds: z.number().int().nonnegative(),
  estimatedCostMicros: z.number().int().nonnegative(),
  burnRateMicrosPerHour: z.number().int().nonnegative(),
  projectIds: z.array(z.string()),
})

export const ListSandboxGroupsResponseSchema = z.object({
  groupBy: z.string(),
  observedAt: z.string().datetime(),
  availableKeys: z.array(z.string()),
  groups: z.array(SandboxGroupSummarySchema),
  totalSandboxes: z.number().int().nonnegative(),
})

export const CreatePreviewTokenResponseSchema = z.object({
  sandboxId: z.string(),
  port: z.number().int().min(1).max(65535),
  token: z.string(),
  url: z.string().url(),
  expiresAt: z.string().datetime(),
  exposure: SandboxExposureSchema,
})

export const CreateSandboxTokenResponseSchema = z.object({
  sandboxId: z.string(),
  token: z.string(),
  scopes: z.array(z.enum(['exec', 'pty', 'files', 'ports'])),
  allowedPorts: z.array(z.number().int().min(1).max(65535)).optional(),
  expiresAt: z.string().datetime(),
})

export const FileWatchEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    path: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('change'),
    event: z.enum(['create', 'write', 'remove', 'rename']),
    path: z.string(),
    entryType: z.enum(['file', 'dir', 'other']).optional(),
    size: z.number().int().nonnegative().optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('heartbeat'),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal('error'),
    message: z.string(),
    timestamp: z.string().datetime(),
  }),
])

export const RunCommandResponseSchema = z.object({
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().int(),
  error: z.string().optional().describe('Present when the command exited non-zero.'),
  durationMs: z.number().int().nonnegative(),
})

/** One Jupyter display payload. Binary formats are base64 as sent by envd. */
export const ExecutionResultSchema = z.object({
  isMainResult: z.boolean(),
  formats: z.array(z.string()),
  text: z.string().optional(),
  html: z.string().optional(),
  markdown: z.string().optional(),
  svg: z.string().optional(),
  png: z.string().optional(),
  jpeg: z.string().optional(),
  pdf: z.string().optional(),
  latex: z.string().optional(),
  json: z.string().optional(),
  javascript: z.string().optional(),
  chart: z.unknown().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
})

export const CodeLanguagesResponseSchema = z.object({
  languages: z.array(RunCodeLanguageSchema.removeDefault()).max(6)
    .describe('Languages available to this sandbox’s code interpreter. Shell binaries alone do not qualify.'),
})

export const RunCodeResponseSchema = z.object({
  text: z.string().optional().describe('Text form of the main result, if any.'),
  results: z.array(ExecutionResultSchema),
  logs: z.object({ stdout: z.array(z.string()), stderr: z.array(z.string()) }),
  error: z
    .object({ name: z.string(), value: z.string(), traceback: z.string() })
    .optional()
    .describe('Set when the kernel raised. The HTTP status is still 200.'),
  executionCount: z.number().int().optional(),
  durationMs: z.number().int().nonnegative(),
})

export const WriteFileResponseSchema = z.object({
  path: z.string(),
  name: z.string(),
  bytesWritten: z.number().int().nonnegative(),
})

export const ReadFileResponseSchema = z.object({
  path: z.string(),
  content: z.string(),
  bytes: z.number().int().nonnegative(),
})

export const CreateSnapshotResponseSchema = z.object({
  snapshotId: z.string(),
  mode: SnapshotModeSchema.optional(),
  names: z.array(z.string()).optional(),
  backend: z.string().optional(),
  remoteStatus: z.string().optional(),
  expiresAt: z.string().nullable().optional().describe('ISO-8601 automatic expiration timestamp when ttlSeconds was set.'),
})

/** Guide §4.5 fixes `status: "restored"`; upstream detail is carried alongside. */
export const RollbackResponseSchema = z.object({
  status: z.literal('restored'),
  sandboxId: z.string(),
  snapshotId: z.string(),
  operationId: z.string().optional(),
  upstreamStatus: z.string().optional().describe('Raw status string reported by Cubelet.'),
})

export const PauseResponseSchema = z.object({
  status: z.literal('paused'),
  sandboxId: z.string(),
})

export const ResumeResponseSchema = z.object({
  status: z.literal('running'),
  sandboxId: z.string(),
  template: z.string().optional(),
  envdVersion: z.string().optional(),
  timeoutSeconds: z.number().int().refine((value) => value === -1 || value > 0).optional(),
  /**
   * The requested lifetime deadline after resume, re-read from upstream after
   * applying the requested lifetime; absent if that read-back failed.
   */
  endAt: z.string().optional(),
})

/** Effective resources after a live CPU/memory resize. */
export const ResizeSandboxResponseSchema = z.object({
  sandboxId: z.string(),
  cpuCount: z.number().int().positive().describe('Effective CPU allocation in whole vCPUs after resize.'),
  memoryMB: z.number().int().positive().describe('Effective memory allocation in MiB after resize.'),
})

/**
 * What a refresh actually achieved.
 *
 * `endAt` is upstream's projection re-read after the write. Both deadline fields
 * are absent when that read-back failed. `remainingSeconds` may be negative for
 * an upstream deadline already passed.
 */
export const SandboxRefreshResponseSchema = z.object({
  sandboxId: z.string(),
  /** Customer lifetime applied, in seconds, after this service's ceiling. */
  appliedSeconds: z.number().int().refine((value) => value === -1 || value > 0)
    .describe('Applied customer lifetime; -1 means unlimited, with no endAt or remainingSeconds.'),
  /**
   * True when the ceiling reduced what was asked for.
   *
   * Said out loud because the whole point of a keepalive is not to be surprised: a
   * loop that asks for an hour, silently gets the deployment's maximum, and sleeps
   * for the hour it thinks it bought is a sandbox that dies mid-job.
   */
  clamped: z.boolean(),
  /** The customer deadline before this call, when known. */
  previousEndAt: z.string().optional(),
  /** The customer deadline now, confirmed by the authoritative runtime store. */
  endAt: z.string().optional(),
  /** Seconds between now and `endAt`. */
  remainingSeconds: z.number().int().optional(),
})

/**
 * What a fork produced: the child, described exactly as a create describes one,
 * plus where it came from.
 *
 * The child's fields are at the top level rather than nested under `sandbox` so a
 * client that already renders a sandbox document needs no second shape for this
 * one. `template` on a fork is the snapshot id, which is the honest answer — that
 * *is* what the child booted from.
 */
export const ForkSandboxResponseSchema = SandboxSchema.extend({
  forkedFrom: z
    .object({
      sandboxId: z.string().describe('The parent, which is left running and untouched.'),
      /**
       * The child's copy-on-write base, and the caller's to clean up.
       *
       * Reported because it outlives this call and cannot be removed while the child
       * runs: upstream answers a delete with `snapshot … still has 1 active runtime
       * ref(s)`. So the order is kill the child, then delete this — and a caller that
       * never reads this field has no way to know it exists.
       */
      snapshotId: z.string(),
      snapshotNames: z.array(z.string()).optional(),
      createdAt: z.string().describe('ISO-8601 instant the snapshot captured the parent.'),
    })
    .describe('Provenance of this sandbox. Present only on a fork.'),
  /**
   * The child's own traffic token, minted fresh — not the parent's.
   *
   * A fork inherits the parent's exposure, so forking a restricted sandbox yields a
   * restricted child with its own token, delivered here under the same
   * single-delivery rule as a create. Also retrievable from
   * `GET /sandboxes/{id}/preview-urls`.
   */
  trafficAccessToken: z
    .string()
    .optional()
    .describe(
      'Bearer token for reaching the restricted child. Present iff exposure is restricted; delivered here once.',
    ),
})

export const SnapshotListItemSchema = z.object({
  snapshotId: z.string(),
  mode: SnapshotModeSchema.optional(),
  names: z.array(z.string()),
  status: z.string(),
  originSandboxId: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  backend: z.string().optional(),
  remoteStatus: z.string().optional(),
  expiresAt: z.string().nullable().optional(),
})

export const ListSnapshotsResponseSchema = z.object({
  snapshots: z.array(SnapshotListItemSchema),
  nextToken: z.string().optional().describe('Pass back as ?nextToken to fetch the next page.'),
})

// ── Health & errors ───────────────────────────────────────────────────────

/**
 * One outcome of the synthetic end-to-end probe: create a sandbox, run a
 * command in it, write and read back a file, kill it.
 *
 * This is the shape that distinguishes "the control plane is up" from "the
 * product works". `cube.reachable` can be true while every sandbox on the host
 * is unusable — that has happened — so a consumer deciding whether to page
 * should read `state`, and `stage` says which leg broke. The public `/health`
 * route reduces this to an aggregate status; the full snapshot is returned by
 * the operator force-probe route and admin health endpoint.
 *
 * `throttled` is deliberately distinct from `failing`: a CubeAPI 429 (rate
 * limit) rejects the probe's create before it can run, so it proves *nothing*
 * about whether sandboxes work — treating it as a fabric failure manufactures a
 * false "customers cannot use sandboxes" alarm and (because the probe re-fires)
 * feeds the very limiter that is throttling it. It is surfaced honestly rather
 * than hidden, but it does not drive `/health` to `degraded`; a sustained
 * throttle is a request-budget/ops signal, not a broken sandbox path.
 */
export const CanarySnapshotSchema = z.object({
  state: z.enum(['ok', 'failing', 'throttled', 'unknown']),
  consecutiveFailures: z.number().int().nonnegative(),
  checkedAt: z.string().optional(),
  lastSuccessAt: z.string().optional(),
  lastFailureAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  stage: z.enum(['create', 'exec', 'egress', 'write', 'read', 'kill']).optional(),
  error: z.string().optional(),
})

/** Public liveness payload: aggregate status only, no hosts, versions, or diagnostics. */
export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
})

export const ErrorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
})

/** Non-secret diagnostic category for a failing `/ready` dependency check. */
export const CubeReadinessFailureReasonSchema = z.enum([
  'unauthorized',
  'unreachable',
  'rate_limited',
  'error',
])
export type CubeReadinessFailureReason = z.infer<typeof CubeReadinessFailureReasonSchema>

/** Dependency readiness for load balancers; no tenant or secret information. */
export const ReadinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({ rateLimit: z.boolean().optional(), database: z.boolean(), cube: z.boolean(), canary: z.boolean(), egress: z.boolean().optional() }),
  reasons: z.object({ cube: CubeReadinessFailureReasonSchema.optional() }).optional(),
})

/** Direct TCP mappings require explicit public exposure and application authentication. */
export const ExposedPortEndpointSchema = z.object({
  sandboxId: z.string(), containerPort: z.number().int(), mode: z.string(), endpoint: z.string(),
  hostIP: z.string().optional(), hostPort: z.number().int().optional(), sandboxIP: z.string().optional(),
})

import { stripTrailingSlashes } from '../text-normalize.js'
import type { RestartPolicy, RestartBackoff, LivenessProbe, RestartStatus, StorageBackend, TemplateLifecycle, TemplateQos } from '@corevelos/contract'
/**
 * Native CubeAPI REST client (native HTTP `fetch` against
 * `http://127.0.0.1:3000/sandboxes/...` for Tencent-specific hardware
 * primitives"). Field names and status codes below mirror the upstream Rust
 * models exactly — CubeAPI serialises `sandboxID`/`snapshotID`/`templateID`
 * with that capitalisation, so the wire types keep it and the service layer
 * does the renaming to camelCase.
 */
import { AppError, clusterAtCapacity, isCapacityRefusal } from '../errors.js'
import type { UpstreamNetworkRequest } from './networkPolicy.js'
import { USER_AGENT } from '../version.js'
import { UpstreamThrottle } from './upstreamThrottle.js'
import { parseRetryAfterMs } from '@corevelos/contract'

export interface CubeApiClientOptions {
  baseUrl: string
  apiKey: string
  /** Ordinary calls. Upstream default route lane is 30 s. */
  requestTimeoutMs: number
  /** Pause/resume. Upstream lane is 120 s. */
  lifecycleTimeoutMs: number
  /** Snapshot create / rollback. Upstream lane is 240 s. */
  snapshotTimeoutMs: number
}

export type CubeSandboxState = 'running' | 'paused' | 'pausing' | 'unknown'

/** `models::Sandbox` — returned by create and resume. */
export interface CubeSandboxRecord {
  templateID: string
  sandboxID: string
  clientID: string
  envdVersion: string
  alias?: string
  envdAccessToken?: string
  trafficAccessToken?: string
  domain?: string
}

/**
 * `models::SandboxDetail` — 200 body of `GET /sandboxes/{id}`.
 *
 * Keep the native state and alias spelling. The driver selects the fields
 * Corevelos needs, leaving guest credentials in the Cube response.
 */
export interface CubeNativeSandboxInfo {
  sandboxID: string
  templateID: string
  state: CubeSandboxState
  metadata?: Record<string, string>
  startedAt: string
  endAt?: string | null
  envdVersion?: string
  cpuCount?: number
  cpuMilli?: number
  memoryMB?: number
  diskSizeMB?: number
  alias?: string
  domain?: string
  restartStatus?: RestartStatus
  volumeMounts?: { name: string; path: string; readOnly?: boolean }[]
}

export interface CubeSandboxDetail extends Partial<CubeNativeSandboxInfo> {
  configuredQos?: TemplateQos
  sandboxID: string
  /** Needed by host enforcement when a retained pause has no live Cubelet box. */
  state?: CubeSandboxState
  clientID?: string
  cpuMilli?: number
  diskSizeMB?: number
  errorReason?: string
}


/**
 * Corevelos-runtime metering API (`GET /v1/metering/sandboxes/{id}`), proxied by
 * CubeAPI from CubeMaster. This is the same durable metering surface billing
 * reads; the control plane uses its `compute` and `network` views for resource
 * metrics instead of scraping Cubelet directly.
 */
export interface CubeMeteringHostSandboxMetrics {
  availability: string
  collected_at: string
  cpu_usage_total_ns: number
  cpu_user_total_ns?: number
  cpu_system_total_ns?: number
  cpu_throttled_total_ns?: number
  cpu_limit_millicores?: number
  memory_current_bytes: number
  memory_limit_bytes?: number
  memory_limit_unlimited?: boolean
  memory_failures_total?: number
}

export interface CubeMeteringGuestWorkloadMetrics {
  container_id?: string
  availability: string
  cumulative_available?: boolean
  collected_at: string
  epoch_generation?: number
  epoch_started_at?: string
  cpu_usage_total_ns: number
  cpu_user_total_ns?: number
  cpu_system_total_ns?: number
  cpu_throttled_total_ns?: number
  cpu_limit_millicores?: number
  memory_current_bytes: number
  memory_peak_bytes?: number
  memory_limit_bytes?: number
  memory_limit_unlimited?: boolean
  memory_failures_total?: number
}

export interface CubeMeteringCompute {
  sandbox_id: string
  state?: string
  labels?: Record<string, string>
  host_sandbox?: CubeMeteringHostSandboxMetrics
  guest_workload?: CubeMeteringGuestWorkloadMetrics
}

export interface CubeMeteringNetwork {
  sandbox_id?: string
  sandbox_ip?: string
  unattributed?: boolean
  ingress_bytes?: number
  egress_bytes?: number
  ingress_packets?: number
  egress_packets?: number
  ingress_drop_bytes?: number
  egress_drop_bytes?: number
  ingress_drop_packets?: number
  egress_drop_packets?: number
  snat_alloc_failures?: number
}

export interface CubeMeteringStorage {
  basis?: string
  allocated_bytes?: number
  measured_rootfs_bytes?: number
  measured_exclusive_bytes?: number
  measured_shared_bytes?: number
  total_billable_bytes?: number
}

/** One sandbox's runtime metering view. Unknown fields are ignored. */
export interface CubeMeteringSandboxView {
  sandbox_id: string
  subject?: string
  tenant_id?: string
  project_id?: string
  unattributed?: boolean
  template_id?: string
  instance_type?: string
  node_id?: string
  node_ip?: string
  state?: string
  allocated_cpu_milli?: number
  allocated_memory_mb?: number
  declared_disk_size_mb?: number
  metadata?: Record<string, string>
  compute?: CubeMeteringCompute
  network?: CubeMeteringNetwork
  storage?: CubeMeteringStorage
}

export interface CubeMeteringFleetResponse {
  summary?: Record<string, number>
  sandboxes: CubeMeteringSandboxView[]
  next_cursor?: string
  has_more: boolean
  blind_nodes?: string[]
}

export interface CubeMeteringFleetQuery {
  cursor?: string
  limit?: number
  state?: string
  tenantId?: string
  projectId?: string
  subject?: string
  includeTerminated?: boolean
}

/** `models::SnapshotInfo` — 201 body of `POST /sandboxes/{id}/snapshots`. */
export interface CubeSnapshotInfo {
  mode?: 'full' | 'fs-only'
  snapshotID: string
  names: string[]
  backend?: string
  remoteStatus?: string
  expiresAt?: string | null
}

/** `models::RollbackResponse` — 200 body of `POST /sandboxes/{id}/rollback`. */
export interface CubeRollbackResult {
  sandboxID: string
  snapshotID: string
  operationID: string
  status: string
}

/** `models::SnapshotListItem` — one entry from `GET /snapshots`. */
export interface CubeSnapshotListItem {
  mode?: 'full' | 'fs-only'
  snapshotID: string
  names: string[]
  status: string
  originSandboxID?: string
  createdAt?: string
  updatedAt?: string
  backend?: string
  remoteStatus?: string
  expiresAt?: string | null
}

export interface CubeSnapshotPage {
  items: CubeSnapshotListItem[]
  nextToken?: string
}

/**
 * `models::TemplateSummary` — one entry from `GET /templates`.
 *
 * Snapshots live in this registry too, with a `snap-` prefixed id, which is why
 * there is no separate snapshot-detail route to call.
 */
/**
 * The subset of `NewSandbox` this client sends. Field names are upstream's, not
 * this API's — `allow_internet_access` really is the snake_case outlier.
 */
export interface UpstreamCreateSandboxRequest {
  backend?: StorageBackend
  cpu?: number
  memory?: number
  rootfsSize?: string
  restartPolicy?: RestartPolicy
  restartBackoff?: RestartBackoff
  livenessProbe?: LivenessProbe
  autoPauseMemory?: true
  templateID: string
  timeout?: number
  metadata?: Record<string, string>
  envVars?: Record<string, string>
  volumeMounts?: { name: string; path: string; readOnly?: boolean }[]
  /**
   * Upstream's nested spelling of the idle-timeout disposition.
   *
   * CubeAPI accepts both this and the flattened `autoPause`/`autoResume` pair the
   * E2B SDK sends, and documents that `lifecycle` wins when both arrive. Sending
   * the nested form means never depending on which of the two the deployment
   * prefers.
   */
  lifecycle?: { onTimeout: 'kill' | 'pause'; autoResume?: boolean }
  /**
   * Native pre-boot policy: the internet flag is top-level; all other policy
   * fields are nested. Exposure also determines token issuance at creation.
   */
  allow_internet_access?: boolean
  network?: Omit<UpstreamNetworkRequest, 'allowInternetAccess'>
}

/**
 * A volume as CubeAPI's list rows describe it. Upstream uses one namespace for
 * the two fields: creating `{name: "data"}` yields `volumeID === name === "data"`.
 */
export interface CubeVolume {
  volumeID: string
  name: string
}

/**
 * Create and get-single add the storage plugin's auth token.
 *
 * Documented upstream as "empty string when not applicable", and empty is what
 * the default driver returns. It is a credential either way, so nothing above
 * this client is given the value — see `toVolumeDetail`.
 */
export interface CubeVolumeAndToken extends CubeVolume {
  token?: string
}

/**
 * One line from `GET /v2/sandboxes/{id}/logs`.
 *
 * `level` and `fields` are required upstream, but a client that trusted that would
 * break the day a deployment ships a thinner shape, and these are diagnostics — the
 * one thing that must not fail while something is already going wrong.
 */
export interface CubeSandboxLogEntry {
  timestamp: string
  message: string
  level?: string | null
  fields?: Record<string, string> | null
}

export interface CubeSandboxLogs {
  logs: CubeSandboxLogEntry[]
}

export interface CubeTemplateSummary {
  templateID: string
  status: string
  public: boolean
  aliases: string[]
  instanceType?: string | null
  version?: string | null
  imageInfo?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  lastError?: string | null
  jobID?: string | null
}

/** `models::TemplateDetail` — body of `GET /templates/{templateID}`. */
export interface CubeTemplateDetail extends CubeTemplateSummary {
  storageBackend?: StorageBackend
  configuredQos?: TemplateQos
  networkType?: string | null
  allowInternetAccess?: boolean | null
  replicas?: unknown[]
  /** Free-form build provenance. Only `annotations` is read. */
  createRequest?: { annotations?: Record<string, string>; [key: string]: unknown } | null
}

/**
 * `models::CreateTemplateRequest` — body of `POST /templates`.
 *
 * Wire spelling, and it is not uniform: `env` is an array of `KEY=VALUE` strings
 * while everything else is structured, and `with_cube_ca` is snake_case where its
 * neighbours are camel. Both are upstream's, reproduced rather than tidied.
 */
export interface CreateTemplateRequest {
  backend?: StorageBackend
  user?: string
  qos?: TemplateQos
  lifecycle?: TemplateLifecycle
  image: string
  name?: string
  cpu?: number
  memory?: number
  maxCpu?: number
  maxMemory?: number
  writableLayerSize?: string
  env?: string[]
  command?: string[]
  args?: string[]
  exposedPorts?: number[]
  probePort?: number
  probePath?: string
  allowInternetAccess?: boolean
  allowOut?: string[]
  denyOut?: string[]
  dns?: string[]
  registryUsername?: string
  registryPassword?: string
  instanceType?: string
}

/** `models::TemplateBuildJob` — the 202 envelope from create and rebuild. */
export interface CubeTemplateBuildJob {
  jobID: string
  templateID: string
  status: string
  phase?: string | null
  progress: number
  errorMessage?: string | null
}

/** Failure diagnosis attached to a build status (CubeSandbox v0.9.1+). */
export interface CubeBuildDiagnostics {
  cause?: string
  phase?: string
  lastCompletedStep?: string
  failingStep?: string
  budgetMs?: number
  errors?: string[]
  stderr?: string[]
  hint?: string
  availability?: string
}

/** `models::TemplateBuildStatus` — `GET /templates/{id}/builds/{buildID}/status`. */
export interface CubeTemplateBuildStatus {
  buildID: string
  templateID: string
  status: string
  progress: number
  message?: string | null
  /** Present on CubeSandbox v0.9.1+; `null`/absent on older runtimes. */
  diagnostics?: CubeBuildDiagnostics | null
}

/**
 * One structured event from `GET /templates/{id}/builds/{buildID}/logs` (v0.9.1+).
 *
 * Field names are CubeMaster's JSON tags: `cursor`, `ts`, `component`, `phase`,
 * `level`, `nodeID`, `nodeIP`, `stream`, `message`. Older runtimes omit
 * `events` entirely and report only `lines`.
 */
export interface CubeBuildLogEvent {
  cursor?: number
  ts?: string
  component?: string
  phase?: string
  level?: string
  nodeID?: string
  nodeIP?: string
  stream?: string
  message?: string
}

/**
 * `GET /templates/{id}/builds/{buildID}/logs` — a `BuildLogPage` on v0.9.1+.
 *
 * Older runtimes returned only `{buildID, status, progress, lines}` with a line
 * or two describing the current phase; those fields stay accepted so a mixed
 * fleet keeps working.
 */
export interface CubeTemplateBuildLogs {
  templateID?: string | null
  buildID?: string | null
  status?: string | null
  phase?: string | null
  progress?: number | null
  lines?: string[] | null
  events?: CubeBuildLogEvent[] | null
  live?: CubeBuildLogEvent[] | null
  nextCursor?: number | null
  hasMore?: boolean | null
  availability?: string | null
}

/**
 * Query parameters CubeAPI v0.9.1 accepts on the build logs route.
 *
 * `follow=1` asks upstream for an SSE stream; this client parses JSON, so the
 * public route rejects it and callers must leave it unset.
 */
export interface CubeTemplateBuildLogsQuery {
  offset?: number
  limit?: number
  since?: number
  level?: string
  component?: string
  node?: string
  follow?: number
}

/** Which kind of conflict CubeAPI reported on a template/snapshot path. */
export type TemplateDeleteConflictKind = 'in-use' | 'ambiguous' | 'in-progress' | 'other'

/**
 * Classify a CubeAPI 409 on a `/templates/...` path from the upstream message.
 *
 * A 409 here is not one thing: the template/snapshot may still be the
 * copy-on-write base of a running sandbox, a snapshot operation may already be
 * running (delete/create/rollback), or a name may resolve ambiguously to
 * several snapshots or to both a template alias and a snapshot name. CubeAPI
 * gives no machine-readable subtype, so the message is the only discriminator
 * — classified once here for both this client's error prose and
 * `CubeSandboxService`'s delete-specific conflicts.
 */
export function classifyTemplateDeleteConflict(upstream: string): TemplateDeleteConflictKind {
  if (/active runtime ref|still (?:has|holds) \d+ runtime ref|runtime references?\b|copy-on-write base of a running sandbox/i.test(upstream)) {
    return 'in-use'
  }
  if (/ambiguous|matches multiple|matches more than one snapshot|matches both a template alias and a snapshot name/i.test(upstream)) {
    return 'ambiguous'
  }
  if (
    /already deleting|still creating|already has an active snapshot operation|active snapshot operation|snapshot operation in progress|operation is already in progress|deletion is blocked while|definition creation is still active|template attempt is already in progress/i.test(
      upstream,
    )
  ) {
    return 'in-progress'
  }
  return 'other'
}

function templateConflictMessage(where: string, upstream: string): string {
  switch (classifyTemplateDeleteConflict(upstream)) {
    case 'in-use':
      return `CubeAPI refused ${where} as a conflict because the template or snapshot is still the copy-on-write base of a running sandbox: ${upstream}`
    case 'ambiguous':
      return `CubeAPI refused ${where} as a conflict because the name is ambiguous — it matches multiple snapshots or both a template alias and a snapshot name: ${upstream}`
    case 'in-progress':
      return `CubeAPI refused ${where} as a conflict because a snapshot or template operation is already in progress: ${upstream}`
    default:
      return `CubeAPI refused ${where} as a conflict: ${upstream}`
  }
}

export interface ResumeSandboxRequest {
  /** Idle TTL in seconds. */
  timeout?: number
  autoPause?: boolean
}

export interface CreateSnapshotRequest {
  mode?: 'full' | 'fs-only'
  name?: string
  backend?: string
  ttlSeconds?: number
}

export interface AttachSandboxVolumeRequest {
  volumeID: string
  path: string
  readOnly?: boolean
}

export interface RollbackRequest {
  snapshotID: string
  backend?: string
}

export interface ListSnapshotsQuery {
  name?: string
  sandboxID?: string
  limit?: number
  nextToken?: string
  backend?: string
}

interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  /** `undefined` sends no body at all; `{}` sends an empty JSON object. */
  body?: unknown
  timeoutMs: number
  /** Status codes treated as success. Anything else becomes an `AppError`. */
  expect: number[]
  query?: Record<string, string | number | undefined>
  /**
   * Literal secrets to remove from upstream errors before building an AppError.
   * CubeAPI can quote a rejected policy or plugin input in its error message.
   */
  redact?: readonly string[]
}

interface RawResponse {
  status: number
  headers: Headers
  text: string
}

/** CubeAPI's error envelope: `{ code, message }`. */
interface CubeErrorBody {
  code?: number
  message?: string
}

/**
 * Replace each needle with a fixed marker.
 *
 * `split`/`join` rather than a regular expression: a credential can contain any
 * of `.`, `$`, `+`, `(`, `[`, and one built into a pattern would either throw or
 * — worse — match nothing and leave the value in place. Callers pass needles
 * longest-first so a value containing another is scrubbed before its substring.
 */
function redactSubstrings(text: string, needles: readonly string[]): string {
  let out = text
  for (const needle of needles) {
    if (needle.length === 0) continue
    out = out.split(needle).join('[redacted]')
  }
  return out
}

export class CubeApiClient {
  readonly throttle = new UpstreamThrottle()
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly requestTimeoutMs: number
  private readonly lifecycleTimeoutMs: number
  private readonly snapshotTimeoutMs: number

  constructor(options: CubeApiClientOptions) {
    // Strip a trailing slash so path joins never produce `//sandboxes`.
    this.baseUrl = stripTrailingSlashes(options.baseUrl)
    this.apiKey = options.apiKey
    this.requestTimeoutMs = options.requestTimeoutMs
    this.lifecycleTimeoutMs = options.lifecycleTimeoutMs
    this.snapshotTimeoutMs = options.snapshotTimeoutMs
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const url = new URL(`${this.baseUrl}${path}`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    return url.toString()
  }

  private async send(options: RequestOptions): Promise<RawResponse> {
    // Reads back off together; safety writes remain attemptable during a throttle.
    if (options.method === 'GET') return this.throttle.read(() => this.sendUnchecked(options))
    try { return await this.sendUnchecked(options) }
    catch (error) { this.throttle.observe(error); throw error }
  }

  private async sendUnchecked(options: RequestOptions): Promise<RawResponse> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      // v0.7.2 governor only reads X-API-Key. Bearer falls into "anonymous".
      'X-API-Key': this.apiKey,
      // Undici would otherwise send a bare `node`; this makes CubeAPI's access
      // log say which service opened the MicroVM.
      'user-agent': USER_AGENT,
    }
    if (options.body !== undefined) headers['content-type'] = 'application/json'

    let response: Response
    let text: string
    try {
      response = await fetch(this.buildUrl(options.path, options.query), {
        method: options.method,
        headers,
        redirect: 'error',
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(options.timeoutMs),
      })
      text = await response.text()
    } catch (error) {
      throw this.transportError(error, options)
    }

    if (!options.expect.includes(response.status)) {
      throw this.httpError(response, text, options)
    }
    return { status: response.status, headers: response.headers, text }
  }

  /** A request or response body that could not complete at the transport layer. */
  private transportError(error: unknown, options: RequestOptions): AppError {
    const where = `${options.method} ${options.path}`
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return new AppError(
        504,
        'request_timeout',
        `CubeAPI did not answer ${where} within ${options.timeoutMs} ms.`,
        { cause: error },
      )
    }
    return new AppError(
      503,
      'upstream_unavailable',
      `Cannot reach CubeAPI at ${this.baseUrl} (${where}) — is the Cube Sandbox daemon running?`,
      { cause: error, retryAfterSeconds: 5 },
    )
  }

  /** An HTTP response with an unexpected status. */
  private httpError(response: Response, text: string, options: RequestOptions): AppError {
    let parsed: CubeErrorBody = {}
    try {
      const candidate: unknown = text.length > 0 ? JSON.parse(text) : {}
      if (candidate && typeof candidate === 'object') parsed = candidate as CubeErrorBody
    } catch {
      // Non-JSON error body (proxy HTML, empty 502…). Fall back to the raw text.
    }
    const needles = options.redact ?? []
    // Decode a JSON message before scrubbing it so escaped quotes, backslashes
    // and Unicode cannot hide a credential. For other bodies scrub both forms.
    const upstream = typeof parsed.message === 'string'
      ? redactSubstrings(parsed.message, needles)
      : redactSubstrings(text, needles.flatMap(needle => [needle, JSON.stringify(needle).slice(1, -1)]))
        .slice(0, 512) || `HTTP ${response.status}`
    const where = `${options.method} ${options.path}`
    const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
    const retry = retryAfter !== undefined && retryAfter > 0 ? Math.ceil(retryAfter / 1000) : undefined

    const detail = { upstreamStatus: response.status, upstreamMessage: upstream }
    // Templates, volumes and sandboxes share this mapper but not their 409 failure
    // modes: on a sandbox path a conflict means a lifecycle operation is already
    // in flight; on a volume path the name is taken or the volume is still
    // mounted; on a template/snapshot path it can be a running child, an
    // in-progress snapshot operation, or an ambiguous name. One message cannot
    // describe all of them without pointing the caller at the wrong thing.
    const isVolume = options.path.startsWith('/volumes') || options.path.startsWith('/v2/volumes')
    const isTemplate = options.path.startsWith('/templates')
    // CubeMaster refuses a create no node can fit with scheduler code 130597
    // and the string "no more resource", and CubeAPI passes master failures
    // through as an opaque internal 500 — matched here (and in `mapSdkError`,
    // which owns the SDK create path) so the caller learns what actually
    // happened instead of a generic upstream failure. See `errors.ts` for the
    // strings' provenance.
    if (response.status >= 500 && isCapacityRefusal(upstream)) {
      return clusterAtCapacity(`CubeAPI refused ${where}`, { details: detail })
    }
    switch (response.status) {
      case 400:
        return new AppError(400, 'bad_request', `CubeAPI rejected ${where}: ${upstream}`, {
          details: detail,
        })
      case 401:
      case 403:
        return new AppError(
          502,
          'upstream_unauthorized',
          `CubeAPI rejected the gateway credentials on ${where} — check E2B_API_KEY.`,
          { details: detail },
        )
      case 404: {
        // Only operations addressed to a specific sandbox resource mean that a
        // sandbox has vanished; a 404 on `POST /sandboxes`, `/templates`, or
        // `/volumes` refers to a missing template or storage resource instead.
        const isSandboxTarget = /^\/(?:v2\/)?sandboxes\/[^/]+/.test(options.path)
        return new AppError(
          404,
          isSandboxTarget ? 'sandbox_not_found' : 'not_found',
          isSandboxTarget
            ? `CubeAPI reports not found on ${where}.`
            : `CubeAPI reports not found on ${where}: ${upstream}`,
          { details: detail },
        )
      }
      case 408:
        return new AppError(504, 'sandbox_timeout', `CubeAPI timed out on ${where}: ${upstream}`, {
          details: detail,
        })
      case 409:
        return new AppError(
          409,
          'conflict',
          isTemplate
            ? templateConflictMessage(where, upstream)
            : isVolume
              ? `CubeAPI refused ${where} as a conflict: ${upstream}`
              : `The sandbox is busy with another lifecycle operation (${where}): ${upstream}`,
          { details: detail, ...(retry === undefined ? {} : { retryAfterSeconds: retry }) },
        )
      case 429:
        return new AppError(503, 'upstream_rate_limited', `The sandbox gateway is temporarily throttled (${where}). Your workspace quota was not exceeded.`, {
          details: { ...detail, source: 'cube', scope: 'platform' },
          retryAfterSeconds: retry ?? 10,
        })
      case 503:
        return new AppError(
          503,
          'upstream_unavailable',
          `CubeAPI is temporarily unavailable (${where}): ${upstream}`,
          { details: detail, retryAfterSeconds: retry ?? 5 },
        )
      default:
        return new AppError(502, 'upstream_error', `CubeAPI failed ${where}: ${upstream}`, {
          details: detail,
        })
    }
  }

  private parse<T>(raw: RawResponse, where: string): T {
    if (raw.text.length === 0) {
      throw new AppError(502, 'upstream_error', `CubeAPI returned an empty body for ${where}.`)
    }
    try {
      return JSON.parse(raw.text) as T
    } catch {
      throw new AppError(502, 'upstream_error', `CubeAPI returned malformed JSON for ${where}.`)
    }
  }

  /** Liveness probe for the CubeAPI gateway. Used by `GET /health`. */
  async health(): Promise<void> {
    await this.send({
      method: 'GET',
      path: '/health',
      timeoutMs: Math.min(this.requestTimeoutMs, 5_000),
      expect: [200, 204],
    })
  }

  /** Authenticated control-plane check. The gateway's /health is process-only. */
  async checkInventoryReadiness(): Promise<void> {
    const raw = await this.send({
      method: 'GET',
      path: '/v2/sandboxes',
      query: { limit: 1 },
      timeoutMs: Math.min(this.requestTimeoutMs, 5_000),
      expect: [200],
    })
    if (!Array.isArray(this.parse<unknown>(raw, 'GET /v2/sandboxes'))) {
      throw new AppError(502, 'upstream_error', 'CubeAPI returned a non-array sandbox inventory.')
    }
  }

  /**
   * Freeze the MicroVM. Upstream answers `204` and accepts **no** request body.
   */
  /**
   * `POST /sandboxes/{id}/refreshes` — set the idle deadline to `now + duration`.
   *
   * Named for a keepalive, but it is not an *extension*: measured against a real
   * host, this and `POST /sandboxes/{id}/timeout` are the same operation under two
   * names — both replace the deadline outright, neither adds to what is left. The
   * arithmetic that turns "five more minutes" into an absolute lifetime therefore
   * belongs to the caller of this method.
   *
   * `duration` is mandatory in practice whatever the OpenAPI export says: omitting
   * it, or sending `null`, `0` or a negative, is a 400 (`duration must be positive
   * (seconds)`). Upstream applies no ceiling of its own — 30 days is accepted — so
   * the ceiling is this service's to enforce.
   *
   * Works on a paused sandbox and does **not** wake it, which is what makes it
   * usable as the follow-up that gives `resume` its requested lifetime.
   */
  async refreshSandbox(sandboxId: string, durationSeconds: number): Promise<void> {
    await this.send({
      method: 'POST',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/refreshes`,
      body: { duration: durationSeconds },
      timeoutMs: this.requestTimeoutMs,
      expect: [204, 200],
    })
  }

  /** Host-only lifetime write. Unlike /refreshes, /timeout accepts -1. */
  async setSandboxTimeout(sandboxId: string, timeoutSeconds: number): Promise<void> {
    await this.send({
      method: 'POST', path: `/sandboxes/${encodeURIComponent(sandboxId)}/timeout`,
      body: { timeout: timeoutSeconds }, timeoutMs: this.requestTimeoutMs, expect: [204, 200],
    })
  }

  async pauseSandbox(sandboxId: string): Promise<void> {
    const sandbox = await this.getSandboxDetail(sandboxId)
    if (sandbox?.metadata?.corevelosHostedRelease) {
      throw new AppError(409, 'conflict', 'Managed release runtimes cannot be paused or captured.')
    }
    await this.send({
      method: 'POST',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/pause`,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [204, 200],
    })
  }

  /**
   * Scale up a running sandbox's CPU and memory in place.
   *
   * A 404 from this route is ambiguous on older runtimes: the sandbox may be
   * missing, or the runtime may predate the resize endpoint. Probe the detail
   * route so an existing sandbox gets an explicit unsupported-runtime 503
   * instead of a false "sandbox not found".
   */
  async resizeSandbox(
    sandboxId: string,
    body: { cpu?: number; memory?: number },
  ): Promise<{ sandboxID: string; cpuCount: number; memoryMB: number }> {
    try {
      const raw = await this.send({
        method: 'POST',
        path: `/sandboxes/${encodeURIComponent(sandboxId)}/resize`,
        body,
        timeoutMs: this.lifecycleTimeoutMs,
        expect: [200],
      })
      return this.parse<{ sandboxID: string; cpuCount: number; memoryMB: number }>(
        raw,
        'POST /sandboxes/{id}/resize',
      )
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) {
        const existing = await this.getSandboxDetail(sandboxId).catch(() => undefined)
        if (existing !== undefined) {
          throw new AppError(
            503,
            'upstream_unavailable',
            'Live CPU/memory resize is not supported by this CubeAPI runtime. Upgrade the runtime to a release with POST /sandboxes/{sandboxID}/resize.',
          )
        }
      }
      throw error
    }
  }

  /**
   * Thaw a paused MicroVM. Upstream answers `201` with a `Sandbox` body.
   *
   * The axum handler uses a `Json<ResumedSandbox>` extractor, so the request
   * body is **mandatory** — omitting it is a 415/422, not a defaulted call.
   * We therefore always serialise at least `{}`.
   */
  async resumeSandbox(
    sandboxId: string,
    body: ResumeSandboxRequest = {},
  ): Promise<CubeSandboxRecord> {
    const raw = await this.send({
      method: 'POST',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/resume`,
      body,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [201, 200],
    })
    return this.parse<CubeSandboxRecord>(raw, 'POST /sandboxes/{id}/resume')
  }

  /**
   * Take a dirty-page CoW snapshot. Upstream answers `201` with
   * `{snapshotID, names[], backend?, remoteStatus?}` on the 240 s lane.
   */
  async createSnapshot(
    sandboxId: string,
    body: CreateSnapshotRequest = {},
  ): Promise<CubeSnapshotInfo> {
    const raw = await this.send({
      method: 'POST',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`,
      body,
      timeoutMs: this.snapshotTimeoutMs,
      expect: [201, 200],
    })
    return this.parse<CubeSnapshotInfo>(raw, 'POST /sandboxes/{id}/snapshots')
  }

  /**
   * Hot-attach an existing plugin volume into a running sandbox (Cube v0.9.0+).
   * Runs on the lifecycle lane (120 s) and answers 204 No Content.
   */
  async attachSandboxVolume(
    sandboxId: string,
    body: AttachSandboxVolumeRequest,
  ): Promise<void> {
    await this.send({
      method: 'POST',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/volumes`,
      body,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [204, 200],
    })
  }

  /** Restore a snapshot in place. Upstream answers `200` once Cubelet is done. */
  async rollbackSandbox(sandboxId: string, body: RollbackRequest): Promise<CubeRollbackResult> {
    const raw = await this.send({
      method: 'POST',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/rollback`,
      body,
      timeoutMs: this.snapshotTimeoutMs,
      expect: [200, 201],
    })
    return this.parse<CubeRollbackResult>(raw, 'POST /sandboxes/{id}/rollback')
  }

  /** Native detail, including deployment-specific resources. A 404 means absence. */
  async getSandboxDetail(sandboxId: string): Promise<CubeSandboxDetail | undefined> {
    const raw = await this.send({
      method: 'GET',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}`,
      timeoutMs: this.requestTimeoutMs,
      expect: [200, 404],
    })
    if (raw.status === 404) return undefined
    return this.parse<CubeSandboxDetail>(raw, `GET /sandboxes/${sandboxId}`)
  }

  /** Preserve native pausing/unknown and restart status instead of SDK normalization. */
  async getExposedPort(sandboxId: string, port: number): Promise<{ sandboxID: string; containerPort: number; mode: string; endpoint: string; hostIP?: string; hostPort?: number; sandboxIP?: string }> {
    const raw = await this.send({ method: 'GET', path: `/sandboxes/${encodeURIComponent(sandboxId)}/exposed-ports/${port}`,
      timeoutMs: this.requestTimeoutMs, expect: [200] })
    return this.parse(raw, 'GET /sandboxes/{id}/exposed-ports/{port}')
  }

  /**
   * One sandbox's runtime metering view. A 404 means the runtime has no state
   * row for the id; an authenticated/transport failure propagates as an AppError.
   */
  async getMeteringSandbox(sandboxId: string): Promise<CubeMeteringSandboxView | undefined> {
    const raw = await this.send({
      method: 'GET',
      path: `/v1/metering/sandboxes/${encodeURIComponent(sandboxId)}`,
      timeoutMs: this.requestTimeoutMs,
      expect: [200, 404],
    })
    if (raw.status === 404) return undefined
    const view = this.parse<CubeMeteringSandboxView>(raw, `GET /v1/metering/sandboxes/${sandboxId}`)
    if (!view || typeof view !== 'object' || typeof view.sandbox_id !== 'string') {
      throw new AppError(502, 'upstream_error', 'CubeAPI returned a malformed metering sandbox view.')
    }
    return view
  }

  /** One page of the runtime fleet metering view. */
  async getMeteringFleet(query: CubeMeteringFleetQuery = {}): Promise<CubeMeteringFleetResponse> {
    const raw = await this.send({
      method: 'GET',
      path: '/v1/metering/fleet',
      query: {
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(query.state === undefined ? {} : { state: query.state }),
        ...(query.tenantId === undefined ? {} : { tenant_id: query.tenantId }),
        ...(query.projectId === undefined ? {} : { project_id: query.projectId }),
        ...(query.subject === undefined ? {} : { subject: query.subject }),
        ...(query.includeTerminated === undefined ? {} : { include_terminated: String(query.includeTerminated) }),
      },
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    const page = this.parse<Partial<CubeMeteringFleetResponse>>(raw, 'GET /v1/metering/fleet')
    if (!page || !Array.isArray(page.sandboxes)) {
      throw new AppError(502, 'upstream_error', 'CubeAPI returned a malformed metering fleet response.')
    }
    return {
      ...page,
      sandboxes: page.sandboxes,
      has_more: page.has_more === true,
    }
  }

  async listSandboxInventory(): Promise<CubeNativeSandboxInfo[]> {
    const all: CubeNativeSandboxInfo[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 50; page++) {
      const raw = await this.send({ method: 'GET', path: '/v2/sandboxes',
        query: { state: 'running,paused,pausing,unknown', limit: 1000, nextToken: cursor },
        timeoutMs: this.requestTimeoutMs, expect: [200] })
      const rows = this.parse<CubeNativeSandboxInfo[]>(raw, 'GET /v2/sandboxes')
      if (!Array.isArray(rows)) throw new AppError(502, 'upstream_error', 'CubeAPI returned a non-array sandbox inventory.')
      all.push(...rows)
      const next = raw.headers.get('x-next-token')
      if (!next) return all
      if (seen.has(next)) throw new AppError(503, 'upstream_error', 'CubeAPI repeated its inventory cursor.')
      seen.add(next)
      cursor = next
    }
    throw new AppError(503, 'upstream_error', 'Sandbox inventory pagination did not finish.')
  }

  // ── Template registry ───────────────────────────────────────────────────

  /** Templates and snapshots share the same upstream array. */
  async listTemplates(instanceType?: string): Promise<CubeTemplateSummary[]> {
    // v0.8.0 reserves instance_type in the public schema. Its handler ignores
    // it, and limit/offset from #1899 belong to CubeMaster's operator API.
    const raw = await this.send({
      method: 'GET',
      path: '/templates',
      query: { instance_type: instanceType },
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    const items = this.parse<CubeTemplateSummary[]>(raw, 'GET /templates')
    if (!Array.isArray(items)) {
      throw new AppError(502, 'upstream_error', 'CubeAPI returned a non-array template list.')
    }
    return instanceType === undefined ? items : items.filter(item => item.instanceType === instanceType)
  }

  /** One template or snapshot. The path parameter also accepts a stable alias. */
  async getTemplate(templateId: string, timeoutMs = this.requestTimeoutMs): Promise<CubeTemplateDetail> {
    const raw = await this.send({
      method: 'GET',
      path: `/templates/${encodeURIComponent(templateId)}`,
      timeoutMs,
      expect: [200],
    })
    return this.parse<CubeTemplateDetail>(raw, 'GET /templates/{templateID}')
  }

  /**
   * Start a build. Upstream answers 202 with a job envelope, never a template —
   * `GET /templates/{id}` 404s until the build finishes, which is why the build
   * status endpoint exists at all.
   *
   * The request itself returns as soon as CubeMaster has queued the job, so this
   * uses the ordinary request timeout: the minutes of pulling and unpacking happen
   * after the response, and are followed with `getTemplateBuildStatus`.
   */
  async createTemplate(body: CreateTemplateRequest): Promise<CubeTemplateBuildJob> {
    const raw = await this.send({
      method: 'POST',
      path: '/templates',
      body,
      timeoutMs: this.requestTimeoutMs,
      expect: [202, 200, 201],
    })
    return this.parse<CubeTemplateBuildJob>(raw, 'POST /templates')
  }

  /**
   * Commit a running sandbox into a reusable template via CubeAPI's
   * `POST /sandboxes/{sandboxID}/commit` endpoint (Corevelos-runtime v0.9.0+).
   *
   * Returns 202 with a job envelope; progress is polled via the normal
   * `GET /templates/{templateID}/builds/{buildID}/status` route.
   */
  async commitSandbox(sandboxId: string): Promise<CubeTemplateBuildJob> {
    const path = `/sandboxes/${encodeURIComponent(sandboxId)}/commit`
    const raw = await this.send({
      method: 'POST',
      path,
      timeoutMs: this.requestTimeoutMs,
      expect: [202, 200, 404, 405, 501],
    })
    if (raw.status === 405 || raw.status === 501 || (raw.status === 404 && raw.text.trim().length === 0)) {
      throw new AppError(
        503,
        'template_capture_unavailable',
        'The compute node CubeAPI does not expose POST /sandboxes/{id}/commit yet. Upgrade Corevelos-runtime CubeAPI or configure CUBE_TEMPLATE_CAPTURE_MODE=master.',
      )
    }
    if (raw.status === 404) {
      throw new AppError(404, 'sandbox_not_found', `Sandbox ${sandboxId} was not found on the runtime node.`)
    }
    return this.parse<CubeTemplateBuildJob>(raw, 'POST /sandboxes/{id}/commit')
  }

  /**
   * Re-materialise an existing template from the spec it already has.
   *
   * The body is `{}` on purpose. Upstream accepts an arbitrary object and ignores
   * it — a rebuild asking for more memory came back with the original — so sending
   * anything else would only invite the belief that it did something.
   */
  async rebuildTemplate(templateId: string): Promise<CubeTemplateBuildJob> {
    const raw = await this.send({
      method: 'POST',
      path: `/templates/${encodeURIComponent(templateId)}`,
      body: {},
      timeoutMs: this.requestTimeoutMs,
      expect: [202, 200],
    })
    return this.parse<CubeTemplateBuildJob>(raw, 'POST /templates/{templateID}')
  }

  async getTemplateBuildStatus(
    templateId: string,
    buildId: string,
  ): Promise<CubeTemplateBuildStatus> {
    const raw = await this.send({
      method: 'GET',
      path: `/templates/${encodeURIComponent(templateId)}/builds/${encodeURIComponent(buildId)}/status`,
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    return this.parse<CubeTemplateBuildStatus>(raw, 'GET /templates/{id}/builds/{buildID}/status')
  }

  async getTemplateBuildLogs(
    templateId: string,
    buildId: string,
    query: CubeTemplateBuildLogsQuery = {},
  ): Promise<CubeTemplateBuildLogs> {
    const raw = await this.send({
      method: 'GET',
      path: `/templates/${encodeURIComponent(templateId)}/builds/${encodeURIComponent(buildId)}/logs`,
      query: {
        offset: query.offset,
        limit: query.limit,
        since: query.since,
        level: query.level,
        component: query.component,
        node: query.node,
        follow: query.follow,
      },
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    return this.parse<CubeTemplateBuildLogs>(raw, 'GET /templates/{id}/builds/{buildID}/logs')
  }

  /**
   * Set or clear the stable name a template answers to.
   *
   * `null` clears it. CubeMaster owns the validation and returns the whole template
   * document on success, so the caller sees the alias list it ended up with rather
   * than the one it asked for.
   */
  async setTemplateAlias(templateId: string, alias: string | null): Promise<CubeTemplateDetail> {
    const raw = await this.send({
      method: 'PUT',
      path: `/templates/${encodeURIComponent(templateId)}/alias`,
      body: { alias },
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    return this.parse<CubeTemplateDetail>(raw, 'PUT /templates/{templateID}/alias')
  }

  /**
   * Remove a template or snapshot from the registry. `sync=true` makes CubeAPI
   * wait for the storage reclaim, so a caller that gets 204 knows the extents
   * are actually gone rather than merely scheduled — which is the whole point of
   * offering deletion, so it is not optional here.
   *
   * Upstream answers 204 with no body.
   */
  async deleteTemplate(templateId: string): Promise<void> {
    await this.send({
      method: 'DELETE',
      path: `/templates/${encodeURIComponent(templateId)}`,
      query: { sync: 'true' },
      // Reclaiming a CoW layer is storage work, not a metadata edit.
      timeoutMs: this.snapshotTimeoutMs,
      expect: [204, 200],
    })
  }

  /** Page through the snapshot catalog. The cursor arrives as `x-next-token`. */
  async listSnapshots(query: ListSnapshotsQuery = {}): Promise<CubeSnapshotPage> {
    const raw = await this.send({
      method: 'GET',
      path: '/snapshots',
      query: {
        sandboxID: query.sandboxID,
        name: query.name,
        limit: query.limit,
        nextToken: query.nextToken,
        backend: query.backend,
      },
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    const items = this.parse<CubeSnapshotListItem[]>(raw, 'GET /snapshots')
    if (!Array.isArray(items)) {
      throw new AppError(502, 'upstream_error', 'CubeAPI returned a non-array snapshot list.')
    }
    const nextToken = raw.headers.get('x-next-token')
    return { items, ...(nextToken ? { nextToken } : {}) }
  }

  /**
   * Replace a sandbox's Layer-7 egress policy.
   *
   * `PUT` is the only method upstream exposes on this path — there is no `GET`, so
   * an applied policy cannot be read back from CubeAPI at all.
   *
   * Full replacement, not a patch: an omitted field clears that dimension. The
   * body is therefore built key by key from a validated policy (see
   * `toUpstreamNetworkRequest`) and never spread from caller input.
   *
   * `409` upstream means the sandbox is not running, which is a real state for a
   * paused sandbox and is mapped through `httpError` to a `conflict`.
   *
   * @param redact credential values to scrub from an error body. Pass the output
   * of `collectPolicySecrets(policy)`; a CubeMaster 400 can echo the request.
   */
  async updateSandboxNetwork(
    sandboxId: string,
    body: UpstreamNetworkRequest,
    redact: readonly string[] = [],
  ): Promise<void> {
    await this.send({
      method: 'PUT',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/network`,
      body,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [204, 200],
      redact,
    })
  }

  /**
   * Boot with Cube-specific options such as read-only mounts, pre-boot egress
   * policy or restart configuration. The v2 response is the same Sandbox
   * document used by the legacy create route.
   */
  async createSandbox(body: UpstreamCreateSandboxRequest, redact: readonly string[] = []): Promise<CubeSandboxRecord> {
    const path = '/v2/sandboxes'
    const raw = await this.send({
      method: 'POST',
      path,
      body,
      redact,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [201, 200],
    })
    return this.parse<CubeSandboxRecord>(raw, `POST ${path}`)
  }

  /**
   * Reclaim a sandbox natively. Counterpart to `createSandbox`, used on its
   * failure path where no SDK handle exists yet.
   *
   * `404` counts as success: the only caller is cleaning up, and a sandbox that
   * is already gone is the outcome it wanted.
   */
  async killSandbox(sandboxId: string): Promise<void> {
    await this.send({
      method: 'DELETE',
      path: `/sandboxes/${encodeURIComponent(sandboxId)}`,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [204, 200, 404],
    })
  }

  // ── Volumes ─────────────────────────────────────────────────────────────
  // Upstream has no notion of an owner on any of these: `GET /volumes` returns
  // every volume in the deployment, and `DELETE` accepts any id. Tenant
  // isolation is entirely the control plane's job, exactly as it is for
  // snapshots — see `CubeSandboxService`'s volume registry.

  /** Every volume in the deployment. Upstream answers `200` with a bare array. */
  async listVolumes(): Promise<CubeVolume[]> {
    const raw = await this.send({
      method: 'GET',
      path: '/volumes',
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    const items = this.parse<CubeVolume[]>(raw, 'GET /volumes')
    if (!Array.isArray(items)) {
      throw new AppError(502, 'upstream_error', 'CubeAPI returned a non-array volume list.')
    }
    return items
  }

  /**
   * Provision a volume. Upstream answers `201`.
   *
   * The handler uses a JSON extractor, so a body is mandatory — `{}` is the
   * "generate everything" call, and omitting it entirely is a 415. A name already
   * in use is a `409`, and an unrecognised driver a `400`; both are surfaced.
   */
  async createVolume(body: { name?: string; driver?: string; private_data?: string } = {}): Promise<CubeVolumeAndToken> {
    const path = body.private_data === undefined ? '/volumes' : '/v2/volumes'
    const raw = await this.send({
      method: 'POST',
      path,
      body,
      redact: body.private_data === undefined ? [] : [body.private_data],
      timeoutMs: this.snapshotTimeoutMs,
      expect: path === '/v2/volumes' ? [201, 200, 404, 405, 501] : [201, 200],
    })
    if (raw.status === 404 || raw.status === 405 || raw.status === 501) {
      throw new AppError(503, 'upstream_unavailable',
        'Private volume input requires CubeAPI, every CubeMaster, and Cubelet to support the v0.8.0 volume API.',
        { details: { upstreamStatus: raw.status } })
    }
    return this.parse<CubeVolumeAndToken>(raw, `POST ${path}`)
  }

  /** One volume, including the plugin token this service does not pass on. */
  async getVolume(volumeId: string): Promise<CubeVolumeAndToken> {
    const raw = await this.send({
      method: 'GET',
      path: `/volumes/${encodeURIComponent(volumeId)}`,
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    return this.parse<CubeVolumeAndToken>(raw, 'GET /volumes/{id}')
  }

  /**
   * Every system log line a sandbox has, oldest first.
   *
   * Deliberately unpaginated. Upstream's `cursor` and `direction` are accepted and
   * ignored, and its `limit` truncates from the *oldest* end — so a caller asking for
   * the last 20 lines would get the first 20 instead. The whole record is read here
   * and windowed by the service. That is affordable because these are lifecycle
   * events, a few dozen per sandbox, not guest output.
   *
   * The v2 route is used rather than the legacy one because it carries `level`; the
   * legacy shape returns the same lines twice, as `logs` and again as `logEntries`.
   */
  async getSandboxLogs(sandboxId: string): Promise<CubeSandboxLogs> {
    const raw = await this.send({
      method: 'GET',
      path: `/v2/sandboxes/${encodeURIComponent(sandboxId)}/logs`,
      timeoutMs: this.requestTimeoutMs,
      expect: [200],
    })
    return this.parse<CubeSandboxLogs>(raw, 'GET /v2/sandboxes/{id}/logs')
  }

  /**
   * Release a volume's storage. Upstream answers `204`.
   *
   * A volume mounted by a live sandbox is a `409` — "in use by N node(s); destroy
   * the sandboxes using it before deleting" — which maps to a `conflict` and is
   * the honest answer: the data is still attached to something running.
   */
  async deleteVolume(volumeId: string): Promise<void> {
    await this.send({
      method: 'DELETE',
      path: `/volumes/${encodeURIComponent(volumeId)}`,
      timeoutMs: this.lifecycleTimeoutMs,
      expect: [204, 200],
    })
  }
}

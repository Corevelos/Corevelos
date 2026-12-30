/**
 * Production `SandboxDriver`: the `@e2b/code-interpreter` SDK pointed at the
 * local CubeAPI gateway (using `@e2b/code-interpreter`
 * npm package for execution, files, and commands").
 *
 * `src/config.ts` has already written the validated `E2B_API_URL` / `E2B_API_KEY`
 * back into `process.env`, which is where the SDK resolves its connection from,
 * so no per-call credentials are threaded through here.
 */
import { Sandbox } from '@e2b/code-interpreter'
import { CodeLanguagesResponseSchema, type CodeLanguagesResponse } from '@corevelos/contract'
import type { Context, Execution, Result } from '@e2b/code-interpreter'
import {
  CommandExitError,
  TimeoutError,
  type CommandHandle,
  type CommandResult,
  type EntryInfo,
  type ProcessInfo,
  type SandboxInfo,
} from 'e2b'

import { assertSafeTemplateNetworkMerge, collectPolicySecrets, toUpstreamNetworkRequest } from './networkPolicy.js'
import { MAX_COMMAND_OUTPUT_BYTES } from './guestResponseBudget.js'
export { MAX_COMMAND_OUTPUT_BYTES } from './guestResponseBudget.js'
import { measureProvisioning } from '../requestContext.js'
import { AppError, badRequest, isTransientGuestCommandStartError, mapSdkError, payloadTooLarge, sandboxBootError } from '../errors.js'
import {
  installSandboxTrafficAuth,
  registerSandboxTrafficToken,
  unregisterSandboxTrafficToken,
  withSandboxExecutionSignal,
} from '../sandboxEnvdAuth.js'
import type { CubeApiClient, CubeNativeSandboxInfo } from './cubeApiClient.js'
import { UpstreamThrottle } from './upstreamThrottle.js'
import { CODE_LANGUAGES_PROBE } from './codeLanguages.js'
import type {
  DriverCommandResult,
  DriverCreateOptions,
  DriverExecution,
  DriverExecutionResult,
  DriverFileEntry,
  DriverProcessInfo,
  DriverProcessOutput,
  DriverPtyExit,
  DriverPtyOptions,
  DriverPtySession,
  DriverRunCodeOptions,
  DriverRunCommandOptions,
  DriverSandboxInfo,
  DriverSandboxState,
  DriverStartCommandOptions,
  DriverStartedProcess,
  DriverWriteResult,
  SandboxDriver,
} from './sandboxDriver.js'

/** Safety valve so a misbehaving pagination cursor cannot spin forever. */
const MAX_LIST_PAGES = 50
// Reserve peak buffers, decoded strings and the final copy before reading.
// Tests rely on the tight 128 MiB bound; production scales with GUEST_BUFFER_BUDGET_MIB.
let maxBufferedGuestBytes = (process.env.NODE_ENV === 'test' ? 128 : 1024) * 1024 * 1024
export function configureGuestBufferBudget(capacityBytes: number): void {
  maxBufferedGuestBytes = capacityBytes
}
let bufferedGuestBytes = 0
function reserveGuestBytes(bytes: number): () => void {
  const reservation = bytes * 4
  if (reservation > maxBufferedGuestBytes) throw payloadTooLarge('This read exceeds the per-operation guest response memory budget.')
  if (bufferedGuestBytes + reservation > maxBufferedGuestBytes) {
    throw new AppError(429, 'quota_exceeded', 'Guest response memory capacity is busy. Retry after another read or command completes.', { retryAfterSeconds: 2 })
  }
  bufferedGuestBytes += reservation
  return () => { bufferedGuestBytes -= reservation }
}

/** Cube guests expose an owner-controlled VM. Use one explicit identity for
 * shell, file and PTY operations: prepared upstream images (notably SWE-bench)
 * need not contain E2B's legacy default account named `user`.
 */
const GUEST_USER = 'root' as const

/**
 * How much of each stream a backgrounded command's tail keeps, per stream.
 *
 * Not a product knob: it is a bound on *this* process's heap. A background `npm
 * install` will emit megabytes, and buffering all of it for a reader who may never
 * arrive is how a control plane dies. Counted in characters because the SDK hands
 * over decoded text — see `droppedChars` on the wire.
 */
const PROCESS_TAIL_CHARS = 64 * 1024

/**
 * How many backgrounded commands one sandbox may have output retained for.
 *
 * Past this, a command still starts — it is simply not tracked, and the response
 * says `captured: false`. Refusing to start it would be inventing a limit the
 * guest does not have.
 */
const MAX_TRACKED_PROCESSES = 32
export const MAX_BACKGROUND_CAPTURE_BYTES = 256 * 1024
const MAX_BACKGROUND_TRANSPORT_BYTES = 512 * 1024
const COMMAND_START_MAX_ATTEMPTS = 3
const COMMAND_START_RETRY_DELAY_MS = 100

function waitForRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Command start aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Command start aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * A background command and its bounded retained output.
 *
 * The handle is released on completion or capture detachment. Sustained output
 * belongs in guest files; detaching the output stream does not kill the process.
 */
interface TrackedProcess {
  pid: number
  handle?: CommandHandle
  detached: boolean
  disposeCapture(): void
  stdinOpen: boolean
  running: boolean
  exitCode?: number
  error?: string
  stdout: string
  stderr: string
  droppedChars: number
  droppedStdoutChars: number
  droppedStderrChars: number
}

/** Appends to a bounded tail, dropping from the front. Newest output always survives. */
function appendTail(current: string, chunk: string): { text: string; dropped: number } {
  const combined = current + chunk
  if (combined.length <= PROCESS_TAIL_CHARS) return { text: combined, dropped: 0 }
  const dropped = combined.length - PROCESS_TAIL_CHARS
  return { text: combined.slice(dropped), dropped }
}

function mapProcess(info: ProcessInfo, captured: boolean): DriverProcessInfo {
  const mapped: DriverProcessInfo = {
    pid: info.pid,
    cmd: info.cmd,
    args: info.args ?? [],
    envs: info.envs ?? {},
    captured,
  }
  if (info.cwd) mapped.cwd = info.cwd
  if (info.tag) mapped.tag = info.tag
  return mapped
}

/** CubeAPI can report a transient `pausing`; the SDK's own union omits it. */
function toState(state: string): DriverSandboxState {
  return state === 'running' || state === 'paused' || state === 'pausing' ? state : 'unknown'
}

/**
 * `endAt` is typed as a required `Date`, but CubeAPI omits it for
 * never-timeout sandboxes — so the value can genuinely be absent at runtime.
 */
function toIso(value: Date | undefined): string | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined
  return value.toISOString()
}

/** Upstream's nested lifecycle block, which the SDK also accepts verbatim. */
export type UpstreamLifecycle = { onTimeout: 'kill' | 'pause'; autoResume?: boolean }

/**
 * The idle-timeout disposition in the one shape both create paths take.
 *
 * `undefined` when the caller expressed no preference, so neither path sends a
 * lifecycle at all and the deployment's default stands. An explicit
 * `autoPause: false` is *not* the same thing: it asserts `kill`, which is what a
 * caller overriding a deployment whose default might change is asking for.
 */
export function toLifecycle(options: DriverCreateOptions): UpstreamLifecycle | undefined {
  if (options.autoPause === undefined && options.autoResume === undefined) return undefined
  const onTimeout = options.autoPause === true ? 'pause' : 'kill'
  return {
    onTimeout,
    ...(options.autoResume === undefined ? {} : { autoResume: options.autoResume }),
  }
}

function mapNativeInfo(info: CubeNativeSandboxInfo): DriverSandboxInfo {
  return {
    sandboxId: info.sandboxID, templateId: info.templateID, state: toState(info.state),
    metadata: info.metadata ?? {}, startedAt: info.startedAt,
    ...(info.endAt == null ? {} : { endAt: info.endAt }),
    ...(info.envdVersion === undefined ? {} : { envdVersion: info.envdVersion }),
    ...(info.cpuCount === undefined ? {} : { cpuCount: info.cpuCount }),
    ...(info.cpuMilli === undefined ? {} : { cpuMilli: info.cpuMilli }),
    ...(info.memoryMB === undefined ? {} : { memoryMB: info.memoryMB }),
    ...(info.diskSizeMB === undefined ? {} : { diskSizeMB: info.diskSizeMB }),
    ...(info.alias === undefined ? {} : { alias: info.alias }),
    ...(info.domain === undefined ? {} : { domain: info.domain }),
    ...(info.restartStatus === undefined ? {} : { restartStatus: info.restartStatus }),
    ...(info.volumeMounts === undefined ? {} : { volumeMounts: info.volumeMounts }),
  }
}

function mapInfo(info: SandboxInfo): DriverSandboxInfo {
  const startedAt = toIso(info.startedAt) ?? new Date().toISOString()
  const endAt = toIso(info.endAt)
  const mapped: DriverSandboxInfo = {
    sandboxId: info.sandboxId,
    templateId: info.templateId,
    state: toState(info.state),
    metadata: info.metadata ?? {},
    startedAt,
  }
  if (endAt) mapped.endAt = endAt
  if (info.envdVersion) mapped.envdVersion = info.envdVersion
  if (typeof info.cpuCount === 'number') mapped.cpuCount = info.cpuCount
  if (typeof info.memoryMB === 'number') mapped.memoryMB = info.memoryMB
  if (info.name) mapped.alias = info.name
  if (typeof info.allowInternetAccess === 'boolean') {
    mapped.allowInternetAccess = info.allowInternetAccess
  }
  // `onTimeout` is the upstream spelling; `autoPause` is what an operator calls it
  // and what the create request already takes, so translate once, here.
  if (info.lifecycle) {
    mapped.autoPause = info.lifecycle.onTimeout === 'pause'
    mapped.autoResume = info.lifecycle.autoResume
  }
  if (info.sandboxDomain) mapped.domain = info.sandboxDomain
  if (info.volumeMounts && info.volumeMounts.length > 0) {
    // `readOnly` is a CubeSandbox field the SDK's generated type does not carry, so
    // it is read off the raw row. Dropping it would make a read-only mount look
    // writable in every list and detail response.
    mapped.volumeMounts = info.volumeMounts.map((mount) => {
      const readOnly = (mount as { readOnly?: unknown }).readOnly
      return {
        name: mount.name,
        path: mount.path,
        ...(typeof readOnly === 'boolean' ? { readOnly } : {}),
      }
    })
  }
  return mapped
}

/**
 * Narrows envd's entry to the driver shape: `Date` becomes ISO, and every
 * optional stays optional rather than being defaulted to a plausible-looking
 * value. An absent `modifiedTime` is information; a fabricated one is not.
 */
function mapEntry(entry: EntryInfo): DriverFileEntry {
  const mapped: DriverFileEntry = {
    name: entry.name,
    path: entry.path,
    size: entry.size,
    mode: entry.mode,
    permissions: entry.permissions,
    owner: entry.owner,
    group: entry.group,
  }
  if (entry.type) mapped.type = entry.type
  const modifiedTime = toIso(entry.modifiedTime)
  if (modifiedTime) mapped.modifiedTime = modifiedTime
  if (entry.symlinkTarget) mapped.symlinkTarget = entry.symlinkTarget
  return mapped
}

/**
 * Projects a Jupyter `Result` onto the wire shape, dropping empty formats.
 *
 * Cube's envd sends a *fully populated* display dict — every format key is
 * present with an explicit `null` when that representation was not produced — so
 * a `!== undefined` guard would copy `html: null` into the response and the
 * schema, which declares these optional strings, would refuse to serialise it.
 * Absent and null are therefore treated alike: the field is simply omitted.
 */
/** Exported for `test/driverMapping.test.ts`; nothing else should call it. */
export function mapResult(result: Result): DriverExecutionResult {
  const mapped: DriverExecutionResult = {
    isMainResult: result.isMainResult,
    formats: result.formats(),
  }
  const texts = {
    text: result.text,
    html: result.html,
    markdown: result.markdown,
    svg: result.svg,
    png: result.png,
    jpeg: result.jpeg,
    pdf: result.pdf,
    latex: result.latex,
    json: result.json,
    javascript: result.javascript,
  } as const
  for (const [key, value] of Object.entries(texts)) {
    if (typeof value === 'string') mapped[key as keyof typeof texts] = value
  }
  if (result.chart !== undefined && result.chart !== null) mapped.chart = result.chart
  if (result.data !== undefined && result.data !== null) mapped.data = result.data
  return mapped
}

/** Exported for `test/driverMapping.test.ts`; nothing else should call it. */
export function mapExecution(execution: Execution): DriverExecution {
  const mapped: DriverExecution = {
    results: execution.results.map(mapResult),
    logs: { stdout: execution.logs.stdout, stderr: execution.logs.stderr },
  }
  if (typeof execution.text === 'string') mapped.text = execution.text
  if (typeof execution.executionCount === 'number') mapped.executionCount = execution.executionCount
  if (execution.error) {
    mapped.error = {
      name: execution.error.name,
      value: execution.error.value,
      traceback: execution.error.traceback,
    }
  }
  return mapped
}

let guestTransportGuardInstalled = false

/** Ensure direct driver use (outside the HTTP app bootstrap) also patches the
 * SDK transports so guest responses cannot redirect control-plane requests. */
function ensureGuestTransportGuard(): void {
  if (guestTransportGuardInstalled) return
  guestTransportGuardInstalled = true
  try {
    installSandboxTrafficAuth(() => undefined, process.env.E2B_DOMAIN ?? 'e2b.app')
  } catch {
    // The app bootstrap installs the same guard before serving requests; a
    // failed optional patch must not prevent constructing the driver here.
  }
}

export class E2bSandboxDriver implements SandboxDriver {
  /** Native CubeAPI supplies Cube-specific creation fields, inventory and resource details. */
  private readonly cubeApi?: CubeApiClient
  private readonly throttle: UpstreamThrottle
  private listing?: Promise<DriverSandboxInfo[]>

  private readonly requestTimeoutMs: number

  constructor(options: { cubeApi?: CubeApiClient; requestTimeoutMs?: number; maxBufferedGuestBytes?: number } = {}) {
    ensureGuestTransportGuard()
    if (options.cubeApi) this.cubeApi = options.cubeApi
    this.throttle = options.cubeApi?.throttle ?? new UpstreamThrottle()
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000
    if (options.maxBufferedGuestBytes !== undefined) {
      maxBufferedGuestBytes = options.maxBufferedGuestBytes
    }
  }

  /**
   * Live connection handles, keyed by sandbox id (Guide §4.4). Reconnecting on
   * every request would re-run envd's TLS handshake and health probe, so the
   * handle is reused until a lifecycle operation invalidates it.
   */
  private readonly handles = new Map<string, Sandbox>()

  /**
   * Background commands whose output this process is retaining, keyed by
   * `sandboxId` then pid.
   *
   * This is deliberately local, not shared: it is a convenience over a stream
   * that has no other reader, and a second replica genuinely cannot answer for a
   * command it never started. The wire says so with `captured`.
   */
  private readonly tracked = new Map<string, Map<number, TrackedProcess>>()

  /**
   * An envd call must be allowed to outlive the work it is waiting for, or the
   * transport aborts a command that was about to succeed.
   */
  private envelope(workTimeoutMs: number): number {
    return Math.max(this.requestTimeoutMs, workTimeoutMs + 30_000)
  }

  /** Cached handle, else a fresh `Sandbox.connect`. */
  private async resolve(sandboxId: string): Promise<Sandbox> {
    const cached = this.handles.get(sandboxId)
    if (cached) return cached
    try {
      const sandbox = await Sandbox.connect(sandboxId, {
        requestTimeoutMs: this.requestTimeoutMs,
      })
      this.handles.set(sandboxId, sandbox)
      return sandbox
    } catch (error) {
      throw mapSdkError(error, `connect to sandbox ${sandboxId}`)
    }
  }

  async create(options: DriverCreateOptions): Promise<DriverSandboxInfo> {
    const mounts = options.volumeMounts ?? []
    // Both create paths need this, so it is built before the branch. Omitted
    // entirely when the caller said nothing, which leaves the deployment default
    // (`kill`) rather than asserting it.
    const lifecycle = toLifecycle(options)
    // The SDK's create maps its volume mounts to `{name, path}` and has no field
    // for `readOnly`, so asking it for a read-only mount would quietly produce a
    // writable one. Native CubeAPI takes the flag, so that case goes there.
    const needsNativeCreate = options.cpu !== undefined || options.memory !== undefined || options.rootfsSize !== undefined || options.backend !== undefined || options.restartPolicy !== undefined || options.restartBackoff !== undefined || options.livenessProbe !== undefined || options.autoPauseMemory !== undefined || options.network !== undefined || mounts.some((mount) => mount.readOnly === true)
    if (needsNativeCreate) return this.createNative(options, mounts, lifecycle)

    let sandbox: Sandbox
    try {
      sandbox = await measureProvisioning('vm_boot', () =>
        Sandbox.create(options.template, {
          timeoutMs: options.timeoutMs,
          // The previous SDK sent this default implicitly. Preserve it on the
          // SDK path while custom policy continues to use native pre-boot rules.
          allowInternetAccess: true,
          metadata: options.metadata,
          ...(options.envs === undefined ? {} : { envs: options.envs }),
          ...(mounts.length === 0
            ? {}
            : {
                // Keyed by mount path, which is why two volumes on one path are
                // rejected in the contract: here the second would simply win.
                volumeMounts: Object.fromEntries(mounts.map((mount) => [mount.path, mount.name] as const)),
              }),
          ...(lifecycle === undefined ? {} : { lifecycle }),
          // Exposure rides the create call itself — the proxy writes its access
          // metadata at creation only, so this is the one moment it can be set.
          // The SDK forwards `allowPublicTraffic` inside its network block; every
          // other field of that block is left to the post-create policy call.
          ...(options.exposure === undefined
            ? {}
            : { network: { allowPublicTraffic: options.exposure === 'public' } }),
          requestTimeoutMs: this.envelope(0),
        }),
      )
    } catch (error) {
      throw sandboxBootError(mapSdkError(error, `create sandbox from template ${options.template}`))
    }

    this.handles.set(sandbox.sandboxId, sandbox)
    // The token exists only in this response. Upstream never serves it again —
    // not on a read, not on connect — so the driver hands it to the in-memory
    // registry for its own envd lane before anything else can fail. The service
    // layer persists the durable copy; this is the one this process is about to
    // use for commands, files and PTY.
    if (sandbox.trafficAccessToken !== undefined) {
      registerSandboxTrafficToken(sandbox.sandboxId, sandbox.trafficAccessToken)
    }
    try {
      const info = this.cubeApi ? await this.getInfo(sandbox.sandboxId) : mapInfo(
        await measureProvisioning('vm_describe', () =>
          sandbox.getInfo({ requestTimeoutMs: this.requestTimeoutMs }),
        ),
      )
      if (options.exposure !== undefined) info.exposure = options.exposure
      if (sandbox.trafficAccessToken !== undefined) info.trafficAccessToken = sandbox.trafficAccessToken
      return info
    } catch (error) {
      // The MicroVM exists but we cannot describe it, so the caller will never
      // learn its id. Reclaim the loopback extents instead of leaking them.
      await sandbox.kill({ requestTimeoutMs: this.requestTimeoutMs }).catch(() => undefined)
      this.handles.delete(sandbox.sandboxId)
      unregisterSandboxTrafficToken(sandbox.sandboxId)
      throw mapSdkError(error, `read back sandbox ${sandbox.sandboxId} after create`)
    }
  }

  /**
   * Boot through native CubeAPI, then adopt the result into the SDK.
   *
   * Cube-specific fields go through the native v2 request. The SDK connects
   * afterward using the same envd handle used for command, file and PTY traffic.
   */
  private async createNative(
    options: DriverCreateOptions,
    mounts: NonNullable<DriverCreateOptions['volumeMounts']>,
    lifecycle: UpstreamLifecycle | undefined,
  ): Promise<DriverSandboxInfo> {
    if (!this.cubeApi) {
      throw new AppError(
        500,
        'internal_error',
        'The requested sandbox configuration requires native CubeAPI access.',
      )
    }
    if (options.network !== undefined) {
      const template = options.cachedTemplateDetail ?? await this.cubeApi.getTemplate(options.template)
      assertSafeTemplateNetworkMerge(template.createRequest, options.network)
    }
    const { allowInternetAccess, ...network } = toUpstreamNetworkRequest(options.network ?? {})
    const created = await measureProvisioning('vm_boot', () =>
      this.cubeApi!.createSandbox(
        {
          templateID: options.template,
          ...(options.cpu === undefined ? {} : { cpu: options.cpu }),
          ...(options.memory === undefined ? {} : { memory: options.memory }),
          ...(options.rootfsSize === undefined ? {} : { rootfsSize: options.rootfsSize }),
          ...(options.backend === undefined ? {} : { backend: options.backend }),
          ...(options.restartPolicy === undefined ? {} : { restartPolicy: options.restartPolicy }),
          ...(options.restartBackoff === undefined ? {} : { restartBackoff: options.restartBackoff }),
          ...(options.livenessProbe === undefined ? {} : { livenessProbe: options.livenessProbe }),
          ...(options.autoPauseMemory === undefined ? {} : { autoPauseMemory: options.autoPauseMemory }),
          timeout: options.timeoutMs === -1000 ? -1 : Math.max(1, Math.round(options.timeoutMs / 1000)),
          metadata: options.metadata,
          ...(options.envs === undefined ? {} : { envVars: options.envs }),
          volumeMounts: mounts.map((mount) => ({
            name: mount.name,
            path: mount.path,
            ...(mount.readOnly === undefined ? {} : { readOnly: mount.readOnly }),
          })),
          // Forwarded here too: a sandbox does not stop wanting to auto-pause because
          // one of its volumes is read-only.
          ...(lifecycle === undefined ? {} : { lifecycle }),
          ...(allowInternetAccess === undefined ? {} : { allow_internet_access: allowInternetAccess }),
          network: {
            ...network,
            ...(options.exposure === undefined ? {} : { allowPublicTraffic: options.exposure === 'public' }),
          },
        },
        collectPolicySecrets(options.network ?? {}),
      ),
    ).catch((error: unknown) => { throw sandboxBootError(error) })
    const sandboxId = created.sandboxID
    if (created.trafficAccessToken !== undefined) {
      registerSandboxTrafficToken(sandboxId, created.trafficAccessToken)
    }
    try {
      // POST /v2/sandboxes already returns the exact fields `Sandbox.connect` fetches
      // (`sandboxID`, `domain`, `envdVersion`, `envdAccessToken`, `trafficAccessToken`).
      // Hydrate the SDK handle locally to save an entire upstream HTTP round-trip,
      // falling back to `Sandbox.connect` only when `envdVersion` is absent.
      const sandbox = created.envdVersion
        ? new Sandbox({
            sandboxId,
            envdVersion: created.envdVersion,
            requestTimeoutMs: this.requestTimeoutMs,
            ...(created.domain === undefined ? {} : { sandboxDomain: created.domain }),
            ...(created.envdAccessToken === undefined ? {} : { envdAccessToken: created.envdAccessToken }),
            ...(created.trafficAccessToken === undefined ? {} : { trafficAccessToken: created.trafficAccessToken }),
          })
        : await measureProvisioning('vm_connect', () =>
            Sandbox.connect(sandboxId, { requestTimeoutMs: this.requestTimeoutMs }),
          )
      this.handles.set(sandboxId, sandbox)
      const info = await measureProvisioning('vm_describe', () => this.getInfo(sandboxId))
      if (options.exposure !== undefined) info.exposure = options.exposure
      if (created.trafficAccessToken !== undefined) info.trafficAccessToken = created.trafficAccessToken
      return info
    } catch (error) {
      // Same reasoning as the SDK path: an undescribable sandbox is one the caller
      // can never address, so release its extents rather than leak them.
      await this.cubeApi.killSandbox(sandboxId).catch(() => undefined)
      this.handles.delete(sandboxId)
      unregisterSandboxTrafficToken(sandboxId)
      throw mapSdkError(error, `adopt natively created sandbox ${sandboxId}`)
    }
  }
  async getInfo(sandboxId: string): Promise<DriverSandboxInfo> {
    let nativeResources: DriverSandboxInfo['nativeResources']
    if (this.cubeApi) {
      const native = await this.cubeApi.getSandboxDetail(sandboxId)
      if (native === undefined) throw new AppError(404, 'sandbox_not_found', `Sandbox ${sandboxId} was not found.`)
      nativeResources = {
        ...(native.clientID ? { clientId: native.clientID } : {}),
        ...(typeof native.cpuMilli !== 'number' ? {} : { cpuMilli: native.cpuMilli }),
        ...(typeof native.diskSizeMB !== 'number' ? {} : { diskSizeMB: native.diskSizeMB }),
        ...(native.configuredQos ? { configuredQos: native.configuredQos } : {}),
        ...(native.errorReason ? { errorReason: native.errorReason } : {}),
      }
      if (native.templateID && native.startedAt && native.state) {
        return { ...mapNativeInfo(native as CubeNativeSandboxInfo), nativeResources }
      }
    }
    return this.throttle.read(async () => {
      try {
        const info = mapInfo(await Sandbox.getInfo(sandboxId, { requestTimeoutMs: this.requestTimeoutMs }))
        return nativeResources === undefined ? info : { ...info, nativeResources }
      } catch (error) {
        throw mapSdkError(error, `get info for sandbox ${sandboxId}`)
      }
    })
  }

  async list(): Promise<DriverSandboxInfo[]> {
    // Share only the in-flight native inventory. Each service still filters its
    // own caller's ownership, and each caller receives an independent copy.
    // CubeApiClient already admits each native page through this same throttle.
    // Taking the recovery slot twice would reject the request's own first page.
    const pending = this.listing ??= this.cubeApi
      ? this.fetchInventory()
      : this.throttle.read(() => this.fetchInventory())
    try {
      return (await pending).map(info => ({ ...info, metadata: { ...info.metadata } }))
    } finally {
      if (this.listing === pending) this.listing = undefined
    }
  }

  private async fetchInventory(): Promise<DriverSandboxInfo[]> {
    if (this.cubeApi) return (await this.cubeApi.listSandboxInventory()).map(mapNativeInfo)
    try {
      const paginator = Sandbox.list({ requestTimeoutMs: this.requestTimeoutMs })
      const collected: DriverSandboxInfo[] = []
      for (let page = 0; paginator.hasNext && page < MAX_LIST_PAGES; page += 1) {
        const items = await paginator.nextItems()
        for (const item of items) collected.push(mapInfo(item))
      }
      // A partial inventory would undercount activity and could make the service
      // prune live ownership records as if the remaining guests had disappeared.
      if (paginator.hasNext) throw new AppError(503, 'upstream_error', 'Sandbox inventory pagination did not finish. Retry the request.')
      return collected
    } catch (error) {
      throw mapSdkError(error, 'list sandboxes')
    }
  }

  async kill(sandboxId: string): Promise<boolean> {
    try {
      return await Sandbox.kill(sandboxId, { requestTimeoutMs: this.requestTimeoutMs })
    } catch (error) {
      throw mapSdkError(error, `kill sandbox ${sandboxId}`)
    } finally {
      // Guide §5: the handle must go even if the kill failed, so a retry
      // reconnects instead of reusing a dead session.
      this.handles.delete(sandboxId)
      // The token's guard is void the moment the sandbox is, so the in-memory
      // entry goes too — `forget` deliberately does not do this, because
      // pause/resume/rollback invalidate the session without ending the
      // sandbox, and a live restricted sandbox must keep its envd lane.
      unregisterSandboxTrafficToken(sandboxId)
    }
  }

  async setTimeout(sandboxId: string, timeoutMs: number): Promise<void> {
    try {
      // A timeout is control-plane metadata. Connecting first would resume a
      // paused VM, especially after the cached handle was deliberately forgotten.
      await Sandbox.setTimeout(sandboxId, timeoutMs, { requestTimeoutMs: this.requestTimeoutMs })
    } catch (error) {
      throw mapSdkError(error, `set timeout for sandbox ${sandboxId}`)
    }
  }

  async runCommand(
    sandboxId: string,
    options: DriverRunCommandOptions,
  ): Promise<DriverCommandResult> {
    const release = reserveGuestBytes(MAX_COMMAND_OUTPUT_BYTES)
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(this.envelope(options.timeoutMs)), ...(options.signal ? [options.signal] : [])])
    let handle: CommandHandle | undefined
    let failure: AppError | undefined
    let bytes = 0
    const overLimit = () => failure ??= payloadTooLarge('Command output exceeds the 8 MiB response limit.')
    const count = (chunk: string) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_COMMAND_OUTPUT_BYTES) {
        const error = overLimit()
        abort.abort(error)
        throw error
      }
    }
    try {
      const sandbox = await this.resolve(sandboxId)
      signal.throwIfAborted()
      return await withSandboxExecutionSignal(sandboxId, signal, async () => {
        const startCommand = async (): Promise<CommandHandle> => {
          let lastError: unknown
          for (let attempt = 1; attempt <= COMMAND_START_MAX_ATTEMPTS; attempt += 1) {
            try {
              return await sandbox.commands.run(options.command, {
                background: true, user: GUEST_USER, signal,
                timeoutMs: options.timeoutMs, requestTimeoutMs: this.envelope(options.timeoutMs),
                onStdout: count, onStderr: count,
                ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
                ...(options.envs === undefined ? {} : { envs: options.envs }),
              })
            } catch (error) {
              lastError = error
              if (
                signal.aborted ||
                attempt >= COMMAND_START_MAX_ATTEMPTS ||
                !isTransientGuestCommandStartError(error)
              ) throw error
              // The start RPC failed before envd acknowledged a process. Retrying
              // only this pre-acknowledgement phase cannot duplicate a command.
              await waitForRetry(signal, attempt * COMMAND_START_RETRY_DELAY_MS)
            }
          }
          throw lastError
        }
        handle = await startCommand()
        const result = await handle.wait()
        // Defense in depth for SDK revisions and final decoder flushes.
        if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > MAX_COMMAND_OUTPUT_BYTES) throw overLimit()
        return result
      }, { maxBytes: MAX_COMMAND_OUTPUT_BYTES * 2, limitError: overLimit, pathPrefixes: ['/process.Process/Start'] })
    } catch (error) {
      if (failure || signal.aborted) {
        abort.abort(failure ?? error)
        if (handle) {
          await handle.kill().catch(() => false)
          await handle.disconnect().catch(() => {})
        }
        throw failure ?? new AppError(408, 'request_timeout', 'Command execution was cancelled or exceeded its deadline.')
      }
      if (
        error instanceof Error &&
        error.name === 'TimeoutError' &&
        !isTransientGuestCommandStartError(error)
      ) {
        if (handle) {
          await handle.kill().catch(() => false)
          await handle.disconnect().catch(() => {})
        }
        throw new AppError(408, 'request_timeout', `Command execution exceeded its ${options.timeoutMs}ms timeout.`, { cause: error })
      }
      if (error instanceof CommandExitError) {
        if (Buffer.byteLength(error.stdout) + Buffer.byteLength(error.stderr) > MAX_COMMAND_OUTPUT_BYTES) throw overLimit()
        return { stdout: error.stdout, stderr: error.stderr, exitCode: error.exitCode,
          ...(error.error === undefined ? {} : { error: error.error }) }
      }
      if (error instanceof AppError) throw error
      throw mapSdkError(error, `run command in sandbox ${sandboxId}`)
    } finally { release() }
  }

  async getCodeLanguages(sandboxId: string): Promise<CodeLanguagesResponse> {
    try {
      const result = await this.runCommand(sandboxId, { command: CODE_LANGUAGES_PROBE, timeoutMs: 10_000 })
      const parsed = CodeLanguagesResponseSchema.safeParse(JSON.parse(result.stdout))
      if (!parsed.success) throw new Error('Invalid interpreter inventory')
      return parsed.data
    } catch (error) {
      // Unknown must remain unknown: never fall back to advertising all SDK languages.
      throw new AppError(503, 'upstream_unavailable',
        'Could not detect this sandbox’s code languages. Check that its code interpreter is running, then retry.',
        { cause: error })
    }
  }

  async runCode(sandboxId: string, options: DriverRunCodeOptions): Promise<DriverExecution> {
    const sandbox = await this.resolve(sandboxId)
    const abort = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal
    let outputBytes = 0
    const emit: NonNullable<DriverRunCodeOptions['onEvent']> = async event => {
      outputBytes += Buffer.byteLength(JSON.stringify(event), 'utf8')
      if (outputBytes > 8 * 1024 * 1024) {
        abort.abort()
        throw payloadTooLarge('Code output exceeded 8 MiB; write large results to files and download them instead')
      }
      await options.onEvent?.(event)
    }
    let context: Context | undefined
    let executionStarted = false
    try {
      signal.throwIfAborted()
      if (options.language === 'python') {
        // Cube's default Python context is first in its ordered context list.
        // Select it explicitly so cancellation targets the exact same kernel,
        // including after API reconnect, without restarting or losing state.
        context = (await sandbox.listCodeContexts()).find(item => item.language === 'python')
        if (!context) throw badRequest('This sandbox has no Python execution context')
      }
      signal.throwIfAborted()
      executionStarted = true
      const execution = await withSandboxExecutionSignal(sandboxId, signal, () => sandbox.runCode(options.code, {
        ...(context ? { context } : { language: options.language }),
        timeoutMs: options.timeoutMs,
        requestTimeoutMs: this.envelope(options.timeoutMs),
        ...(options.envs === undefined ? {} : { envs: options.envs }),
        onStdout: output => emit({ type: 'stdout', line: output.line, timestamp: Math.floor(output.timestamp / 1000) }),
        onStderr: output => emit({ type: 'stderr', line: output.line, timestamp: Math.floor(output.timestamp / 1000) }),
        onResult: result => emit({ type: 'result', result: mapResult(result) }),
        onError: error => emit({ type: 'execution_error', error: { name: error.name, value: error.value, traceback: error.traceback } }),
      }), { maxBytes: 8 * 1024 * 1024,
        limitError: () => payloadTooLarge('Code output exceeded 8 MiB; save large results as files instead') })
      const mapped = mapExecution(execution)
      if (Buffer.byteLength(JSON.stringify(mapped)) > 8 * 1024 * 1024)
        throw payloadTooLarge('Code results exceeded 8 MiB; save large results as files instead')
      return mapped
    } catch (error) {
      if (context && executionStarted && (signal.aborted ||
          (error instanceof Error && error.name === 'TimeoutError') ||
          (error instanceof AppError && error.statusCode === 413))) {
        // The bundled Cube interpreter closes its iterator on disconnect but
        // does not interrupt the Python kernel. Interrupt through the existing
        // authenticated envd channel, and wait for idle before releasing the
        // API's execution guard. Never retry the customer's code.
        await this.interruptPython(sandbox, context.id)
      }
      if (error instanceof AppError) throw error
      if (options.signal?.aborted) throw new AppError(408, 'request_timeout', 'Code execution was cancelled or its client disconnected')
      if (
        error instanceof Error &&
        error.name === 'TimeoutError' &&
        !isTransientGuestCommandStartError(error)
      ) {
        throw new AppError(408, 'request_timeout', `Code execution exceeded its ${options.timeoutMs}ms timeout.`, { cause: error })
      }
      // envd answers 400 when it has no kernel for the requested language. That
      // is the caller's request being unsatisfiable, not a gateway fault, so it
      // must not be laundered into a 502 the caller cannot act on.
      const message = error instanceof Error ? error.message : String(error)
      if (/^400\b/.test(message)) {
        throw new AppError(
          400,
          'bad_request',
          `run ${options.language} code in sandbox ${sandboxId}: the guest rejected it ` +
            `(${message}) — the image may ship no ${options.language} kernel`,
          { cause: error },
        )
      }
      throw mapSdkError(error, `run ${options.language} code in sandbox ${sandboxId}`)
    }
  }

  private async interruptPython(sandbox: Sandbox, contextId: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(contextId)) throw new AppError(502, 'upstream_error', 'Guest returned an invalid Python context identifier')
    const script = `import json,time,urllib.request
base='http://127.0.0.1:8888/api/kernels/${contextId}'
urllib.request.urlopen(urllib.request.Request(base+'/interrupt',method='POST'),timeout=2).close()
deadline=time.monotonic()+3
while time.monotonic()<deadline:
 with urllib.request.urlopen(base,timeout=2) as response:
  if json.load(response).get('execution_state')=='idle': break
 time.sleep(.05)
else: raise RuntimeError('Kernel did not become idle after interruption')
print('COREVELOS_KERNEL_INTERRUPTED')`
    const quoted = "'" + script.replaceAll("'", "'\\''") + "'"
    try {
      const result = await sandbox.commands.run(`/usr/local/bin/python3.12 -c ${quoted}`, {
        user: GUEST_USER, timeoutMs: 8_000, requestTimeoutMs: 10_000,
      })
      if (!result.stdout.includes('COREVELOS_KERNEL_INTERRUPTED')) throw new Error('Missing interruption acknowledgement')
    } catch (cause) {
      throw new AppError(503, 'upstream_unavailable', 'Python interruption could not be confirmed; inspect or replace this sandbox before running more code', { cause })
    }
  }

  async writeFiles(sandboxId: string, files: readonly { path: string; content: string }[]): Promise<void> {
    const sandbox = await this.resolve(sandboxId)
    try {
      await sandbox.files.write(files.map(file => ({ path: file.path, data: file.content })), {
        user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs,
      })
    } catch (error) { throw mapSdkError(error, `write agent configuration in sandbox ${sandboxId}`) }
  }

  async writeFile(sandboxId: string, path: string, content: string): Promise<DriverWriteResult> {
    const sandbox = await this.resolve(sandboxId)
    try {
      const info = await sandbox.files.write(path, content, {
        user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs,
      })
      return {
        path: info.path,
        name: info.name,
        bytesWritten: Buffer.byteLength(content, 'utf8'),
      }
    } catch (error) {
      throw mapSdkError(error, `write ${path} in sandbox ${sandboxId}`)
    }
  }

  /**
   * The binary write (stage S4 item 6).
   *
   * A `Blob` rather than the `Buffer` itself because that is what the SDK's
   * declared union accepts (`string | ArrayBuffer | Blob | ReadableStream`) and
   * what it converts to internally regardless — so handing it one costs the same
   * single copy the `Buffer` path would, with the types actually checked.
   *
   * `bytesWritten` is measured, not echoed from upstream: envd's `WriteInfo`
   * reports a path and a name, and a caller comparing what it sent against what
   * landed needs the number this end counted.
   */
  async writeFileBytes(
    sandboxId: string,
    path: string,
    content: Uint8Array,
  ): Promise<DriverWriteResult> {
    const sandbox = await this.resolve(sandboxId)
    try {
      // `BlobPart` is narrowed to `Uint8Array<ArrayBuffer>` in this lib, while a
      // body Fastify buffered is `Uint8Array<ArrayBufferLike>` — the difference
      // being a `SharedArrayBuffer` backing that an HTTP body cannot have. Copying
      // through `new Uint8Array(content)` would satisfy the checker at the cost of
      // duplicating up to `MAX_UPLOAD_BYTES` per request; the assertion states the
      // invariant instead of paying for it.
      const part = content as Uint8Array<ArrayBuffer>
      const info = await sandbox.files.write(path, new Blob([part]), {
        user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs,
      })
      return { path: info.path, name: info.name, bytesWritten: content.byteLength }
    } catch (error) {
      throw mapSdkError(error, `write ${String(content.byteLength)} bytes to ${path} in sandbox ${sandboxId}`)
    }
  }

  /** The binary read. Stat-first for the same reason `readFile` is — see below. */
  async readFileBytes(sandboxId: string, path: string, maxBytes: number): Promise<Uint8Array> {
    const release = reserveGuestBytes(maxBytes)
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(this.requestTimeoutMs)])
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const sandbox = await this.resolve(sandboxId)
      const stat = await sandbox.files.getInfo(path, { user: GUEST_USER, signal, requestTimeoutMs: this.requestTimeoutMs })
      if (typeof stat.size === 'number' && stat.size > maxBytes) {
        throw payloadTooLarge(`${path} exceeds the ${maxBytes}-byte read limit.`, { path, size: stat.size, maxBytes })
      }
      const stream = await sandbox.files.read(path, { format: 'stream', user: GUEST_USER, signal,
        requestTimeoutMs: this.requestTimeoutMs, streamIdleTimeoutMs: this.requestTimeoutMs })
      reader = stream.getReader()
      const chunks: Uint8Array[] = []
      let bytes = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > maxBytes) throw payloadTooLarge(`${path} exceeds the ${maxBytes}-byte read limit.`, { path, maxBytes })
        chunks.push(value)
      }
      const result = new Uint8Array(bytes)
      let offset = 0
      for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength }
      return result
    } catch (error) {
      if (error instanceof AppError) throw error
      throw mapSdkError(error, `read ${path} from sandbox ${sandboxId}`)
    } finally {
      abort.abort()
      await reader?.cancel().catch(() => {})
      reader?.releaseLock()
      release()
    }
  }

  async readFile(sandboxId: string, path: string, maxBytes: number): Promise<string> {
    return new TextDecoder().decode(await this.readFileBytes(sandboxId, path, maxBytes))
  }

  async listFiles(sandboxId: string, path: string, depth: number): Promise<DriverFileEntry[]> {
    const sandbox = await this.resolve(sandboxId)
    try {
      const entries = await sandbox.files.list(path, {
        depth,
        user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs,
      })
      return entries.map(mapEntry)
    } catch (error) {
      throw mapSdkError(error, `list ${path} in sandbox ${sandboxId}`)
    }
  }

  async statFile(sandboxId: string, path: string): Promise<DriverFileEntry> {
    const sandbox = await this.resolve(sandboxId)
    try {
      return mapEntry(await sandbox.files.getInfo(path, { user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs }))
    } catch (error) {
      throw mapSdkError(error, `stat ${path} in sandbox ${sandboxId}`)
    }
  }

  async fileExists(sandboxId: string, path: string): Promise<boolean> {
    const sandbox = await this.resolve(sandboxId)
    try {
      return await sandbox.files.exists(path, { user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs })
    } catch (error) {
      throw mapSdkError(error, `test for ${path} in sandbox ${sandboxId}`)
    }
  }

  async makeDir(sandboxId: string, path: string): Promise<boolean> {
    const sandbox = await this.resolve(sandboxId)
    try {
      return await sandbox.files.makeDir(path, { user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs })
    } catch (error) {
      throw mapSdkError(error, `create directory ${path} in sandbox ${sandboxId}`)
    }
  }

  async moveFile(sandboxId: string, from: string, to: string): Promise<DriverFileEntry> {
    const sandbox = await this.resolve(sandboxId)
    try {
      return mapEntry(
        await sandbox.files.rename(from, to, { user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs }),
      )
    } catch (error) {
      throw mapSdkError(error, `move ${from} to ${to} in sandbox ${sandboxId}`)
    }
  }

  async removeFile(sandboxId: string, path: string): Promise<void> {
    const sandbox = await this.resolve(sandboxId)
    try {
      await sandbox.files.remove(path, { user: GUEST_USER, requestTimeoutMs: this.requestTimeoutMs })
    } catch (error) {
      throw mapSdkError(error, `remove ${path} from sandbox ${sandboxId}`)
    }
  }

  // ── Background commands and process control (stage S3 item 6) ───────────

  /** The tracked map for one sandbox, created on demand. */
  private trackedFor(sandboxId: string): Map<number, TrackedProcess> {
    const existing = this.tracked.get(sandboxId)
    if (existing) return existing
    const fresh = new Map<number, TrackedProcess>()
    this.tracked.set(sandboxId, fresh)
    return fresh
  }

  /**
   * Makes room for one more tracked command, evicting finished ones oldest-first.
   *
   * Only finished entries are evicted. A running command's tail is the one thing a
   * caller cannot reconstruct, so it is never thrown away to make space; the new
   * command goes untracked instead.
   */
  private makeRoom(entries: Map<number, TrackedProcess>): boolean {
    if (entries.size < MAX_TRACKED_PROCESSES) return true
    for (const [pid, entry] of entries) {
      if (entry.running) continue
      entries.delete(pid)
      if (entries.size < MAX_TRACKED_PROCESSES) return true
    }
    return entries.size < MAX_TRACKED_PROCESSES
  }

  async startCommand(
    sandboxId: string,
    options: DriverStartCommandOptions,
  ): Promise<DriverStartedProcess> {
    const sandbox = await this.resolve(sandboxId)
    const entries = this.trackedFor(sandboxId)
    const capture = this.makeRoom(entries)
    // Even an uncaptured start must bound the SDK's initial stream until its
    // PID is acknowledged and we can disconnect it.
    const release = reserveGuestBytes(MAX_BACKGROUND_TRANSPORT_BYTES)
    const abort = new AbortController()
    let bytes = 0

    // Built before `run` because envd can deliver output while the start RPC is
    // still in flight, and those first bytes are usually the interesting ones.
    const record: TrackedProcess = {
      pid: 0,
      detached: false,
      disposeCapture: () => {
        record.detached = true
        abort.abort()
        const previous = record.handle
        delete record.handle
        if (previous) void previous.disconnect().catch(() => {})
      },
      stdinOpen: options.stdin === true,
      running: true,
      stdout: '',
      stderr: '',
      droppedChars: 0,
      droppedStdoutChars: 0,
      droppedStderrChars: 0,
    }
    const stopCapture = () => {
      if (!record.detached) {
        record.error = 'Live output capture stopped at its memory limit; the process continues. Write sustained logs to guest files.'
        record.droppedChars++
        record.disposeCapture()
      }
      return payloadTooLarge('Background output capture exceeded its memory limit.')
    }
    const consume = (stream: 'stdout' | 'stderr', data: string) => {
      if (!capture || record.detached) return
      const remaining = Math.max(0, MAX_BACKGROUND_CAPTURE_BYTES - bytes)
      bytes += Buffer.byteLength(data)
      // SDK buffers before invoking callbacks. The transport ceiling bounds
      // that hidden copy, and detaching releases it without killing the guest.
      const accepted = Buffer.from(data).subarray(0, remaining).toString('utf8')
      const { text, dropped } = appendTail(record[stream], accepted)
      record[stream] = text
      record.droppedChars += dropped
      if (stream === 'stdout') record.droppedStdoutChars += dropped
      else record.droppedStderrChars += dropped
      if (bytes >= MAX_BACKGROUND_CAPTURE_BYTES) stopCapture()
    }

    let handle: CommandHandle
    try {
      handle = await withSandboxExecutionSignal(sandboxId, abort.signal, () => sandbox.commands.run(options.command, {
        user: GUEST_USER,
        background: true,
        signal: abort.signal,
        // Guide §5 still applies: an explicit positive timeout, every time. For a
        // background command it bounds the process inside the guest rather than a
        // gateway lane, and the sandbox's own lifetime is the outer bound.
        timeoutMs: options.timeoutMs,
        requestTimeoutMs: this.envelope(options.timeoutMs),
        ...(options.stdin === true ? { stdin: true } : {}),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.envs === undefined ? {} : { envs: options.envs }),
        onStdout: (data: string) => consume('stdout', data),
        onStderr: (data: string) => consume('stderr', data),
      }), { maxBytes: MAX_BACKGROUND_TRANSPORT_BYTES, limitError: stopCapture, pathPrefixes: ['/process.Process/Start'] })
    } catch (error) {
      release()
      throw mapSdkError(error, `start background command in sandbox ${sandboxId}`)
    }

    record.pid = handle.pid
    record.handle = handle
    if (record.detached) record.disposeCapture()

    // The handle starts iterating its event stream in its own constructor, so that
    // promise must be settled by someone or Node reports an unhandled rejection
    // when the command exits non-zero. Settling it here is also how the exit code
    // reaches the tail.
    void handle.wait().then(
      (result) => {
        if (record.detached) return
        record.running = false
        record.exitCode = result.exitCode
        if (result.error !== undefined) record.error = result.error
      },
      (error: unknown) => {
        if (record.detached) return
        record.running = false
        if (error instanceof CommandExitError) {
          record.exitCode = error.exitCode
          if (error.error !== undefined) record.error = error.error
          return
        }
        record.error = error instanceof Error ? error.message : String(error)
      },
    ).finally(() => { delete record.handle; release() })

    if (capture) {
      entries.set(handle.pid, record)
    } else {
      // Untracked: stop listening so the stream is not held open for output
      // nobody can read. The process itself keeps running — `disconnect` is not
      // `kill`.
      record.disposeCapture()
    }

    return { pid: handle.pid, stdinOpen: record.stdinOpen, captured: capture }
  }

  async listProcesses(sandboxId: string): Promise<DriverProcessInfo[]> {
    const sandbox = await this.resolve(sandboxId)
    const entries = this.trackedFor(sandboxId)
    try {
      const processes = await sandbox.commands.list({ requestTimeoutMs: this.requestTimeoutMs })
      const live = new Set(processes.map(info => info.pid))
      for (const entry of entries.values()) if (entry.detached) entry.running = live.has(entry.pid)
      return processes.map((info) => mapProcess(info, entries.has(info.pid)))
    } catch (error) {
      throw mapSdkError(error, `list processes in sandbox ${sandboxId}`)
    }
  }

  async processOutput(sandboxId: string, pid: number): Promise<DriverProcessOutput | undefined> {
    const record = this.tracked.get(sandboxId)?.get(pid)
    if (record === undefined) return undefined
    if (record.detached) await this.listProcesses(sandboxId)
    return {
      pid: record.pid,
      running: record.running,
      stdout: record.stdout,
      stderr: record.stderr,
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      ...(record.error === undefined ? {} : { error: record.error }),
      droppedChars: record.droppedChars,
      droppedStdoutChars: record.droppedStdoutChars,
      droppedStderrChars: record.droppedStderrChars,
    }
  }

  async killProcess(sandboxId: string, pid: number): Promise<boolean> {
    const sandbox = await this.resolve(sandboxId)
    try {
      const killed = await sandbox.commands.kill(pid, { requestTimeoutMs: this.requestTimeoutMs })
      // The tail is kept: a caller who just killed a build still wants to read why.
      const record = this.tracked.get(sandboxId)?.get(pid)
      if (record) record.running = false
      return killed
    } catch (error) {
      throw mapSdkError(error, `kill process ${pid} in sandbox ${sandboxId}`)
    }
  }

  async sendStdin(sandboxId: string, pid: number, data: string, eof: boolean): Promise<void> {
    const sandbox = await this.resolve(sandboxId)
    const record = this.tracked.get(sandboxId)?.get(pid)
    // Writing to a command that was started without `stdin: true` is the caller's
    // mistake, but envd reports it as a generic internal write failure, which
    // `mapSdkError` can only render as a 502 — telling an operator to go and check a
    // daemon that is working perfectly. Answered here, while the intent behind the
    // start is still known. A pid this process did not start stays unknowable, and
    // falls through to the upstream error rather than to a guess.
    if (record !== undefined && !record.stdinOpen) {
      throw badRequest(
        `Process ${pid} was not started with an open stdin. Start the command with stdin: true to write to it.`,
      )
    }
    try {
      if (data.length > 0) {
        await sandbox.commands.sendStdin(pid, data, { requestTimeoutMs: this.requestTimeoutMs })
      }
      if (eof) {
        await sandbox.commands.closeStdin(pid, { requestTimeoutMs: this.requestTimeoutMs })
        const record = this.tracked.get(sandboxId)?.get(pid)
        if (record) record.stdinOpen = false
      }
    } catch (error) {
      throw mapSdkError(error, `write to stdin of process ${pid} in sandbox ${sandboxId}`)
    }
  }

  /** Stops listening to every tracked command for one sandbox and forgets its tails. */
  // ── Interactive terminals (stage S3 item 7) ─────────────────────────────

  /**
   * Opens a tty, or attaches to one.
   *
   * Nothing is tracked here, unlike background commands. The handle *is* the
   * session, and the WebSocket route that asked for it owns it — see
   * `DriverPtySession`. That also means a paused sandbox needs no cleanup pass:
   * the stream dies with the envd session and the socket sees the exit.
   */
  async openPty(sandboxId: string, options: DriverPtyOptions): Promise<DriverPtySession> {
    const sandbox = await this.resolve(sandboxId)
    const reattached = options.pid !== undefined

    let handle: CommandHandle
    try {
      handle =
        options.pid === undefined
          ? await sandbox.pty.create({
              user: GUEST_USER,
              cols: options.cols,
              rows: options.rows,
              // Guide §5 in its PTY form. Unlike a command's envelope, this one is
              // the deadline on the *whole* streaming RPC, not on its opening
              // handshake, so it is the tty's lifetime. `requestTimeoutMs` bounds
              // only the wait for the first pid and is cleared once it arrives,
              // which is why it stays at the ordinary SDK value.
              timeoutMs: options.timeoutMs,
              requestTimeoutMs: this.requestTimeoutMs,
              onData: options.onData,
              ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            })
          : await sandbox.pty.connect(options.pid, {
              timeoutMs: options.timeoutMs,
              requestTimeoutMs: this.requestTimeoutMs,
              onData: options.onData,
            })
    } catch (error) {
      throw mapSdkError(
        error,
        reattached
          ? `attach to pty ${String(options.pid)} in sandbox ${sandboxId}`
          : `open a pty in sandbox ${sandboxId}`,
      )
    }

    const pid = handle.pid

    /**
     * Settled once, here, for the same reason background commands are: the handle
     * begins iterating its event stream inside its own constructor, so an
     * unawaited rejection would surface as an unhandled rejection when the shell
     * exits non-zero — which for a terminal is routine, not exceptional.
     *
     * A shell exiting is a normal end to a session, so this resolves either way
     * and the caller reads the reason off the value.
     */
    const exit: Promise<DriverPtyExit> = handle.wait().then(
      (result: CommandResult): DriverPtyExit =>
        result.error === undefined
          ? { exitCode: result.exitCode }
          : { exitCode: result.exitCode, error: result.error },
      (error: unknown): DriverPtyExit => {
        if (error instanceof CommandExitError) {
          return error.error === undefined
            ? { exitCode: error.exitCode }
            : { exitCode: error.exitCode, error: error.error }
        }
        // A deadline reached, or envd going away. No exit status exists, and
        // inventing one would put a fabricated number on the wire.
        return { error: error instanceof Error ? error.message : String(error) }
      },
    )

    return {
      pid,
      reattached,
      exit,
      sendInput: async (data: Uint8Array) => {
        try {
          await sandbox.pty.sendInput(pid, data, { requestTimeoutMs: this.requestTimeoutMs })
        } catch (error) {
          throw mapSdkError(error, `write to pty ${pid} in sandbox ${sandboxId}`)
        }
      },
      resize: async (cols: number, rows: number) => {
        try {
          await sandbox.pty.resize(pid, { cols, rows })
        } catch (error) {
          throw mapSdkError(error, `resize pty ${pid} in sandbox ${sandboxId}`)
        }
      },
      kill: async () => {
        try {
          return await sandbox.pty.kill(pid)
        } catch (error) {
          throw mapSdkError(error, `kill pty ${pid} in sandbox ${sandboxId}`)
        }
      },
      // Detach without signalling the guest, so `?pid=` can pick this tty up
      // again. Failures are swallowed: this runs while a socket is closing, and
      // there is no longer anyone to report to.
      dispose: () => {
        void handle.disconnect().catch(() => undefined)
      },
    }
  }

  private dropTracked(sandboxId: string): void {
    const entries = this.tracked.get(sandboxId)
    if (entries === undefined) return
    for (const entry of entries.values()) {
      entry.disposeCapture()
    }
    this.tracked.delete(sandboxId)
  }

  forget(sandboxId: string): void {
    this.handles.delete(sandboxId)
    // Pause, resume and rollback all invalidate the envd session, so these
    // streams are already dead — holding their tails would only misreport a
    // running command that no longer exists.
    this.dropTracked(sandboxId)
  }

  forgetAll(): void {
    this.handles.clear()
    for (const sandboxId of [...this.tracked.keys()]) this.dropTracked(sandboxId)
  }
}

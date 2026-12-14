import type { RestartPolicy, RestartBackoff, LivenessProbe, RestartStatus, StorageBackend, TemplateQos } from '@corevelos/contract'
/**
 * The seam between the HTTP surface and the sandbox runtime.
 *
 * Everything that reaches envd (commands, code, files) goes through this
 * interface. Production wires it to `E2bSandboxDriver`, which speaks the E2B
 * wire protocol to CubeAPI; the test suite substitutes an in-memory driver so
 * routes, auth, validation, ownership and error mapping can be exercised
 * end-to-end without a MicroVM. The native CubeAPI primitives are deliberately
 * *not* behind this seam — those are tested against a real HTTP double.
 */

import type { SandboxNetworkPolicy } from '@corevelos/contract'
import type { CubeTemplateDetail } from './cubeApiClient.js'

/** Lifecycle states CubeAPI reports. `pausing` is transient. */
export type DriverSandboxState = 'running' | 'paused' | 'pausing' | 'unknown'

export interface DriverCreateOptions {
  template: string
  cpu?: number
  memory?: number
  rootfsSize?: string
  backend?: StorageBackend
  restartPolicy?: RestartPolicy
  restartBackoff?: RestartBackoff
  livenessProbe?: LivenessProbe
  autoPauseMemory?: true
  timeoutMs: number
  metadata: Record<string, string>
  envs?: Record<string, string>
  /**
   * Volumes to attach at boot. Additional persistent volumes can also be
   * hot-attached to a running sandbox via `POST /sandboxes/{id}/volumes`.
   *
   * A `readOnly` mount cannot go through the E2B SDK, which drops the flag, so
   * the production driver switches to native CubeAPI when it sees one.
   */
  volumeMounts?: { name: string; path: string; readOnly?: boolean }[]
  /**
   * What the idle timeout does. `true` pauses the MicroVM, `false` deletes it,
   * omitted leaves the deployment's own default (`kill`) in effect.
   *
   * Also fixed at boot: CubeAPI takes a lifecycle on create and exposes no route to
   * change one afterwards. The one place it can be re-asserted is a resume, whose
   * body carries `autoPause` again.
   */
  autoPause?: boolean
  /** Wake a paused sandbox on inbound traffic. Only meaningful with `autoPause`. */
  autoResume?: boolean
  /**
   * Who can reach this sandbox's ports from outside the guest.
   *
   * Like the lifecycle fields, fixed at boot — the proxy writes its
   * routing-and-access metadata at create only. Omitted means upstream's own
   * default, which is public; the service layer always sends one, so an
   * omitted value here is a driver invoked outside the service path.
   */
  exposure?: 'public' | 'restricted'
  /** Installed by native CubeAPI before guest execution. */
  network?: SandboxNetworkPolicy
  /** Pre-fetched template detail from the control-plane 30s cache to avoid a duplicate GET /templates/{id}. */
  cachedTemplateDetail?: CubeTemplateDetail
}

export interface DriverSandboxInfo {
  sandboxId: string
  templateId: string
  restartStatus?: RestartStatus
  state: DriverSandboxState
  metadata: Record<string, string>
  /** ISO-8601. */
  startedAt: string
  /** ISO-8601. Absent for never-timeout sandboxes. */
  endAt?: string
  envdVersion?: string
  cpuCount?: number
  cpuMilli?: number
  memoryMB?: number
  diskSizeMB?: number
  /** Present when the driver has already fetched the native detail document. */
  nativeResources?: { clientId?: string; cpuMilli?: number; diskSizeMB?: number; configuredQos?: TemplateQos; errorReason?: string }
  /** Template *name* the sandbox booted from, when the template carries one. */
  alias?: string
  allowInternetAccess?: boolean
  /**
   * Derived from the upstream lifecycle block: `onTimeout === 'pause'`.
   *
   * In practice CubeAPI reports no lifecycle on any read, so these arrive undefined
   * and the service answers from its own record of the create instead. Absent means
   * unknown either way — never `false`.
   */
  autoPause?: boolean
  autoResume?: boolean
  domain?: string
  /**
   * Port exposure, echoed back from the create options. Only the create result
   * carries it — every later read answers from the service's record.
   */
  exposure?: 'public' | 'restricted'
  /**
   * The traffic token, present only on the create result of a restricted
   * sandbox. Upstream never serves it again on any read or connect, so the
   * caller of `create` is the one who must persist it — see the token store.
   */
  trafficAccessToken?: string
  volumeMounts?: { name: string; path: string; readOnly?: boolean }[]
}

/** Mirrors envd's `Stat`/`ListDir` entry, with `Date` already narrowed to ISO. */
export interface DriverFileEntry {
  name: string
  path: string
  type?: 'file' | 'dir' | 'symlink'
  size: number
  mode: number
  permissions: string
  owner: string
  group: string
  modifiedTime?: string
  symlinkTarget?: string
}

export interface DriverRunCommandOptions {
  signal?: AbortSignal
  command: string
  /** Always set. Guide §5: a command must never be sent without a timeout. */
  timeoutMs: number
  cwd?: string
  envs?: Record<string, string>
}

export interface DriverStartCommandOptions extends DriverRunCommandOptions {
  /** Keep stdin open so `sendStdin` has somewhere to write. */
  stdin?: boolean
}

/**
 * One entry from envd's process table — commands, PTY sessions and the
 * template's own start command alike.
 *
 * `captured` is this process's answer, not envd's: it says whether the driver
 * holds a live handle for that pid and is retaining its output.
 */
export interface DriverProcessInfo {
  pid: number
  cmd: string
  args: string[]
  envs: Record<string, string>
  cwd?: string
  tag?: string
  captured: boolean
}

export interface DriverStartedProcess {
  pid: number
  stdinOpen: boolean
  /**
   * False when the driver started the command but is not retaining its output —
   * it is already tracking as many background commands for this sandbox as it
   * will hold. The process runs regardless; only the tail is unavailable.
   */
  captured: boolean
}

export interface DriverProcessOutput {
  pid: number
  running: boolean
  stdout: string
  stderr: string
  exitCode?: number
  error?: string
  droppedChars: number
  droppedStdoutChars?: number
  droppedStderrChars?: number
}

/** A non-zero `exitCode` is a successful call, not an error. */
export interface DriverCommandResult {
  stdout: string
  stderr: string
  exitCode: number
  error?: string
}

export interface DriverRunCodeOptions {
  code: string
  language: string
  timeoutMs: number
  envs?: Record<string, string>
  signal?: AbortSignal
  onEvent?: (event: DriverCodeEvent) => void | Promise<void>
}

export type DriverCodeEvent =
  | { type: 'stdout' | 'stderr'; line: string; timestamp: number }
  | { type: 'result'; result: DriverExecutionResult }
  | { type: 'execution_error'; error: { name: string; value: string; traceback: string } }

/** One Jupyter display payload, already flattened for the wire. */
export interface DriverExecutionResult {
  isMainResult: boolean
  formats: string[]
  text?: string
  html?: string
  markdown?: string
  svg?: string
  png?: string
  jpeg?: string
  pdf?: string
  latex?: string
  json?: string
  javascript?: string
  chart?: unknown
  data?: Record<string, unknown>
}

export interface DriverExecution {
  text?: string
  results: DriverExecutionResult[]
  logs: { stdout: string[]; stderr: string[] }
  /** A kernel exception. The HTTP response is still 200. */
  error?: { name: string; value: string; traceback: string }
  executionCount?: number
}

export interface DriverWriteResult {
  path: string
  name: string
  bytesWritten: number
}

/**
 * Opening an interactive terminal. Geometry is required because envd needs a size
 * before the shell starts — a tty that begins at 0×0 makes every full-screen
 * program draw into nothing.
 */
export interface DriverPtyOptions {
  cols: number
  rows: number
  /** Guest-side lifetime of the tty. Bounds the streaming RPC, not just its start. */
  timeoutMs: number
  cwd?: string
  /** Attach to this existing tty instead of starting one. */
  pid?: number
  /**
   * Raw tty bytes as the guest produced them. Not a string: a multi-byte character
   * can straddle two chunks, and a tty can emit bytes that are not text at all.
   */
  onData: (data: Uint8Array) => void
}

export interface DriverPtyExit {
  exitCode?: number
  error?: string
}

/**
 * A live terminal, handed back as a handle rather than addressed by pid the way
 * background processes are.
 *
 * The difference is lifetime. A background command outlives the request that
 * started it, so it needs a name a later request can look up. A tty lives exactly
 * as long as the socket attached to it, so the socket can just hold the object —
 * no registry, no eviction policy, and nothing to leak if the process dies.
 */
export interface DriverPtySession {
  readonly pid: number
  /** True when this attached to a tty that was already running. */
  readonly reattached: boolean
  sendInput(data: Uint8Array): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  /** `false` when the tty was already gone. */
  kill(): Promise<boolean>
  /** Resolves when the tty exits. Never rejects: a shell exiting is not an error. */
  readonly exit: Promise<DriverPtyExit>
  /** Stop consuming the stream, leaving the tty running for a later reattach. */
  dispose(): void
}

export interface SandboxDriver {
  getCodeLanguages(sandboxId: string): Promise<import('@corevelos/contract').CodeLanguagesResponse>
  create(options: DriverCreateOptions): Promise<DriverSandboxInfo>
  getInfo(sandboxId: string): Promise<DriverSandboxInfo>
  list(): Promise<DriverSandboxInfo[]>
  /** Returns `false` when the sandbox was already gone. */
  kill(sandboxId: string): Promise<boolean>
  setTimeout(sandboxId: string, timeoutMs: number): Promise<void>
  runCommand(sandboxId: string, options: DriverRunCommandOptions): Promise<DriverCommandResult>
  runCode(sandboxId: string, options: DriverRunCodeOptions): Promise<DriverExecution>
  writeFile(sandboxId: string, path: string, content: string): Promise<DriverWriteResult>
  writeFiles(sandboxId: string, files: readonly { path: string; content: string }[]): Promise<void>
  /** Rejects with a 413 `AppError` when the file exceeds `maxBytes`. */
  readFile(sandboxId: string, path: string, maxBytes: number): Promise<string>
  /**
   * Writes exact bytes, with no transcoding anywhere on the path.
   *
   * A separate method rather than a widened `writeFile`, because the difference
   * is not a detail of the argument: text goes through a UTF-8 round trip that
   * replaces every byte a decoder cannot make sense of, so pushing a tarball or
   * a PNG through the string path corrupts it silently and the caller learns
   * about it from an unreadable archive, not from an error.
   */
  writeFileBytes(sandboxId: string, path: string, content: Uint8Array): Promise<DriverWriteResult>
  /**
   * Reads exact bytes. Rejects with a 413 `AppError` when the file exceeds
   * `maxBytes`, measured by a stat before anything is buffered.
   */
  readFileBytes(sandboxId: string, path: string, maxBytes: number): Promise<Uint8Array>
  /** `depth` is 1 for a single directory. Rejects 404 when `path` is not a directory. */
  listFiles(sandboxId: string, path: string, depth: number): Promise<DriverFileEntry[]>
  /** Rejects 404 when nothing is at `path`. Does not follow symlinks. */
  statFile(sandboxId: string, path: string): Promise<DriverFileEntry>
  /** `false` when nothing is at `path` — absence is an answer here, not an error. */
  fileExists(sandboxId: string, path: string): Promise<boolean>
  /** `false` when the directory already existed; the call still succeeded. */
  makeDir(sandboxId: string, path: string): Promise<boolean>
  moveFile(sandboxId: string, from: string, to: string): Promise<DriverFileEntry>
  removeFile(sandboxId: string, path: string): Promise<void>
  /** Starts a command and returns once envd has a pid for it, not once it exits. */
  startCommand(sandboxId: string, options: DriverStartCommandOptions): Promise<DriverStartedProcess>
  listProcesses(sandboxId: string): Promise<DriverProcessInfo[]>
  /**
   * The retained tail for a background command this driver started.
   * `undefined` when nothing was captured for that pid — the process may still be
   * real, but its output went somewhere this driver cannot reach.
   */
  processOutput(sandboxId: string, pid: number): Promise<DriverProcessOutput | undefined>
  /** `false` when the process was already gone. The call still succeeded. */
  killProcess(sandboxId: string, pid: number): Promise<boolean>
  /** `eof` closes stdin after the write; the command must have been started with `stdin`. */
  sendStdin(sandboxId: string, pid: number, data: string, eof: boolean): Promise<void>
  /**
   * Starts an interactive tty, or attaches to one when `options.pid` is set.
   * The returned handle is owned by the caller and must be killed or disposed.
   */
  openPty(sandboxId: string, options: DriverPtyOptions): Promise<DriverPtySession>
  /**
   * Drop any cached connection handle for this sandbox. Called after pause,
   * resume and rollback, where the previous envd session is no longer valid.
   */
  forget(sandboxId: string): void
  /** Release all cached handles. Called on shutdown. */
  forgetAll(): void
}

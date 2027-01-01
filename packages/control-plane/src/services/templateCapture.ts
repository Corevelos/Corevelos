import { stripTrailingSlashes } from '../text-normalize.js'
/**
 * Sandbox-to-template capture adapters.
 *
 * Supports three operator-configured transports so capture works identically on
 * remote multi-host deployments and single-node self-hosted installs:
 *
 * 1. `api` (recommended for production / remote backend VPS): calls CubeAPI's
 *    authenticated `POST /sandboxes/{id}/commit` over the existing `E2B_API_URL`.
 * 2. `master`: calls CubeMaster's `POST /cube/sandbox/commit` directly over HTTP
 *    using `CUBE_MASTER_URL` (no host-local CLI binary required).
 * 3. `cli`: legacy single-host adapter invoking the fixed `cubemastercli` binary.
 *
 * Never pass caller-supplied flags, paths, or a shell. Never expose raw operator
 * credentials or stderr diagnostics on ambiguous transport failures.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import { AppError } from '../errors.js'
import type { CubeApiClient, CubeTemplateBuildJob } from './cubeApiClient.js'

export type TemplateCapture = (sandboxId: string) => Promise<CubeTemplateBuildJob>
export type TemplateCaptureMode = 'off' | 'api' | 'master' | 'cli'

const execute = promisify(execFile)
const SANDBOX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const TEMPLATE_ID_RE = /^tpl-[a-zA-Z0-9_-]+$/
const BUILD_ID_RE = /^[a-zA-Z0-9_-]+$/

const acceptedCli = z.object({
  template_id: z.string().regex(TEMPLATE_ID_RE),
  build_id: z.string().regex(BUILD_ID_RE),
})

const acceptedApiJob = z.object({
  templateID: z.string().regex(TEMPLATE_ID_RE),
  jobID: z.string().regex(BUILD_ID_RE),
  status: z.string().optional(),
  phase: z.string().nullable().optional(),
  progress: z.number().int().min(0).max(100).optional(),
})

const masterCommitEnvelope = z.object({
  ret: z.object({
    ret_code: z.number().int(),
    ret_msg: z.string().optional(),
  }),
  template_id: z.string().optional(),
  build_id: z.string().optional(),
})

const UNCONFIRMED_MESSAGE =
  'Template capture did not return a confirmed job. Do not retry blindly; ask the operator to reconcile the native build before another capture.'

function assertValidSandboxId(sandboxId: string): void {
  if (!SANDBOX_ID_RE.test(sandboxId)) {
    throw new AppError(400, 'validation_failed', 'Invalid build sandbox ID.')
  }
}

/** Remote-safe capture over CubeAPI (`POST /sandboxes/{id}/commit`). */
export function templateCaptureApi(
  cubeApi: Pick<CubeApiClient, 'commitSandbox'>,
): TemplateCapture {
  return async (sandboxId) => {
    assertValidSandboxId(sandboxId)
    try {
      const raw = await cubeApi.commitSandbox(sandboxId)
      const job = acceptedApiJob.parse(raw)
      return {
        templateID: job.templateID,
        jobID: job.jobID,
        status: job.status || 'PENDING',
        phase: job.phase ?? 'SNAPSHOTTING',
        progress: job.progress ?? 0,
      }
    } catch (error) {
      if (
        error instanceof AppError &&
        (error.statusCode === 400 ||
          error.statusCode === 404 ||
          error.statusCode === 409 ||
          error.code === 'template_capture_unavailable')
      ) {
        throw error
      }
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }
  }
}

export interface TemplateCaptureMasterOptions {
  /** CubeMaster base URL, e.g. `http://127.0.0.1:8080` or `https://cube-master.internal`. */
  cubeMasterUrl: string
  /** Optional bearer token when CubeMaster sits behind an authenticated proxy. */
  token?: string
  /** Request timeout in milliseconds (default 30s). */
  timeoutMs?: number
  /** Injectable fetch for unit tests. */
  fetchFn?: typeof fetch
}

/** Direct HTTP capture over CubeMaster (`POST /cube/sandbox/commit`). */
export function templateCaptureMaster(options: TemplateCaptureMasterOptions): TemplateCapture {
  const baseUrl = stripTrailingSlashes(options.cubeMasterUrl)
  const token = options.token?.trim() || undefined
  const timeoutMs = options.timeoutMs ?? 30_000
  const fetchFn = options.fetchFn ?? fetch

  return async (sandboxId) => {
    assertValidSandboxId(sandboxId)
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
    }
    if (token) headers.authorization = `Bearer ${token}`

    let response: Response
    let rawText: string
    try {
      response = await fetchFn(`${baseUrl}/cube/sandbox/commit`, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: JSON.stringify({
          requestID: randomUUID(),
          sandbox_id: sandboxId,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      rawText = await response.text()
    } catch {
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawText)
    } catch {
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }

    const envelope = masterCommitEnvelope.safeParse(parsedJson)
    if (!envelope.success) {
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }

    const { ret_code } = envelope.data.ret
    if (ret_code === 130404) {
      throw new AppError(404, 'sandbox_not_found', `Sandbox ${sandboxId} was not found on the runtime node.`)
    }
    if (ret_code === 130400) {
      throw new AppError(400, 'bad_request', 'The build sandbox request was rejected before capture began.')
    }
    if (ret_code === 130409) {
      throw new AppError(409, 'conflict', 'The build sandbox is busy with another operation. Wait and retry.')
    }
    if (ret_code !== 200 && ret_code !== 0) {
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }

    const job = acceptedCli.safeParse({
      template_id: envelope.data.template_id,
      build_id: envelope.data.build_id,
    })
    if (!job.success) {
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }

    return {
      templateID: job.data.template_id,
      jobID: job.data.build_id,
      status: 'PENDING',
      phase: 'SNAPSHOTTING',
      progress: 0,
    }
  }
}

/** Legacy fixed operator CLI adapter. Never pass caller-supplied flags, paths, or a shell. */
export function templateCaptureCli(binary: string): TemplateCapture {
  return async (sandboxId) => {
    assertValidSandboxId(sandboxId)
    try {
      const { stdout } = await execute(binary, ['tpl', 'commit', '--sandbox-id', sandboxId, '--detach', '--json'], {
        timeout: 30_000,
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
      })
      const job = acceptedCli.parse(JSON.parse(stdout))
      return { templateID: job.template_id, jobID: job.build_id, status: 'PENDING', phase: 'SNAPSHOTTING', progress: 0 }
    } catch {
      // CLI errors may contain operator configuration or credentials. A timeout
      // can follow admission: never automatically submit another capture here.
      throw new AppError(502, 'template_capture_unconfirmed', UNCONFIRMED_MESSAGE)
    }
  }
}

export interface ResolveTemplateCaptureOptions {
  mode: TemplateCaptureMode
  cubeApi?: Pick<CubeApiClient, 'commitSandbox'>
  cubeMasterUrl?: string
  cubeMasterToken?: string
  cliPath?: string
  timeoutMs?: number
}

/** Resolve the configured capture adapter, preserving legacy `CUBE_TEMPLATE_COMMIT_CLI` setups. */
export function resolveTemplateCapture(
  options: ResolveTemplateCaptureOptions,
): TemplateCapture | undefined {
  if (options.mode === 'api') {
    return options.cubeApi ? templateCaptureApi(options.cubeApi) : undefined
  }
  if (options.mode === 'master') {
    return options.cubeMasterUrl?.trim()
      ? templateCaptureMaster({
          cubeMasterUrl: options.cubeMasterUrl.trim(),
          token: options.cubeMasterToken,
          timeoutMs: options.timeoutMs,
        })
      : undefined
  }
  if (options.mode === 'cli') {
    return options.cliPath?.trim() ? templateCaptureCli(options.cliPath.trim()) : undefined
  }
  // Legacy backwards-compatibility: explicit CUBE_TEMPLATE_COMMIT_CLI without mode set.
  if (options.cliPath?.trim()) {
    return templateCaptureCli(options.cliPath.trim())
  }
  return undefined
}

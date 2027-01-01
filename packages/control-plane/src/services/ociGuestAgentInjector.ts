import { stripTrailingSlashes } from '../text-normalize.js'
/**
 * Automatic Guest-Agent (`envd`) Injection for Standard Public Docker/OCI Images
 * (e.g., SWE-bench, Python/Node/Rust toolchains).
 *
 * Bridges Corevelos's control plane to Corevelos-runtime CubeMaster's native
 * multipart `POST /cube/template/from-image` endpoint (`cube.master.inject_envd=true`),
 * injecting the verified Linux ELF `envd` binary directly into `<rootfs>/usr/local/bin/envd`
 * during ext4 creation so commands, files, code, and PTY execute natively inside
 * the container's real root filesystem with zero nested Docker overhead.
 *
 * Also exports `generateEnvdOverlayDockerfile()` for BuildKit-based pipelines
 * when direct CubeMaster multipart injection is not enabled.
 */
import { readFile } from 'node:fs/promises'
import { AppError, badRequest, upstreamError, upstreamUnavailable } from '../errors.js'
import type { CubeTemplateBuildJob, CreateTemplateRequest } from './cubeApiClient.js'

const MAX_ENVD_BYTES = 16 * 1024 * 1024
const ENVD_PORTS = [49983, 49999] as const

export interface OciGuestAgentInjector {
  createTemplateWithEnvd(request: CreateTemplateRequest): Promise<CubeTemplateBuildJob>
}

export interface CubeMasterEnvdInjectorOptions {
  /** CubeMaster base URL, e.g. `http://127.0.0.1:8080`. */
  cubeMasterUrl: string
  /** Path to the static Linux `cube-envd` ELF binary on disk (<= 16 MiB). */
  envdBinaryPath: string
  /** Optional bearer token if CubeMaster sits behind an internal auth proxy. */
  token?: string
  /** Request timeout in ms (default 60s). */
  timeoutMs?: number
  /** Injectable fetch for unit tests. */
  fetchFn?: typeof fetch
}

function assertValidElf(data: Uint8Array, source: string): void {
  if (data.byteLength < 4 || data.byteLength > MAX_ENVD_BYTES) {
    throw new AppError(
      503,
      'template_oci_unavailable',
      `Configured guest-agent binary (${source}) is empty or exceeds 16 MiB.`,
    )
  }
  if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) {
    throw new AppError(
      503,
      'template_oci_unavailable',
      `Configured guest-agent binary (${source}) is not a valid Linux ELF executable.`,
    )
  }
}

/**
 * Generates a minimal 3-line BuildKit overlay Dockerfile that injects `envd`
 * into any standard public Docker/OCI image (e.g. SWE-bench) while preserving
 * its original rootfs, ENV, WORKDIR, and CMD. Requires `/bin/sh` in the base image.
 */
export function generateEnvdOverlayDockerfile(
  baseImage: string,
  envdSourceImage = 'ghcr.io/corevelos/envd:latest',
): string {
  const safeBase = baseImage.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(safeBase)) {
    throw badRequest('Invalid OCI image reference for guest-agent overlay.')
  }
  return [
    `FROM ${envdSourceImage} AS corevelos-envd`,
    `FROM ${safeBase}`,
    'COPY --from=corevelos-envd /usr/local/bin/envd /usr/local/bin/envd',
    'EXPOSE 49983 49999',
    'ENTRYPOINT ["/bin/sh", "-c", "/usr/local/bin/envd -isnotfc >/var/log/envd.log 2>&1 & if [ $# -gt 0 ]; then exec \"$@\"; else exec sleep infinity; fi", "--"]',
    '',
  ].join('\n')
}

/**
 * Native CubeMaster multipart injector (`POST /cube/template/from-image`).
 * Caches the validated `envd` ELF bytes in memory after the first read.
 */
export class CubeMasterEnvdInjector implements OciGuestAgentInjector {
  private readonly baseUrl: string
  private readonly envdBinaryPath: string
  private readonly token?: string
  private readonly timeoutMs: number
  private readonly fetchFn: typeof fetch
  private cachedEnvd?: Uint8Array

  constructor(options: CubeMasterEnvdInjectorOptions) {
    this.baseUrl = stripTrailingSlashes(options.cubeMasterUrl)
    this.envdBinaryPath = options.envdBinaryPath
    this.token = options.token || undefined
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.fetchFn = options.fetchFn ?? fetch
  }

  private async loadEnvd(): Promise<Uint8Array> {
    if (this.cachedEnvd) return this.cachedEnvd
    let raw: Buffer
    try {
      raw = await readFile(this.envdBinaryPath)
    } catch (error) {
      throw new AppError(
        503,
        'template_oci_unavailable',
        `Guest-agent binary could not be read from CUBE_ENVD_BINARY_PATH (${this.envdBinaryPath}).`,
        { cause: error },
      )
    }
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    assertValidElf(bytes, this.envdBinaryPath)
    this.cachedEnvd = bytes
    return bytes
  }

  async createTemplateWithEnvd(request: CreateTemplateRequest): Promise<CubeTemplateBuildJob> {
    const envdBytes = await this.loadEnvd()
    const exposedPorts = [...new Set([...ENVD_PORTS, ...(request.exposedPorts ?? [])])].sort((a, b) => a - b)

    const envs = request.env?.map((entry) => {
      const idx = entry.indexOf('=')
      return idx === -1 ? { key: entry, value: '' } : { key: entry.slice(0, idx), value: entry.slice(idx + 1) }
    })

    const resources =
      request.cpu !== undefined || request.memory !== undefined
        ? {
            ...(request.cpu === undefined ? {} : { cpu: `${request.cpu}m` }),
            ...(request.memory === undefined ? {} : { mem: `${request.memory}Mi` }),
          }
        : undefined

    const masterReq: Record<string, unknown> = {
      source_image_ref: request.image,
      writable_layer_size: request.writableLayerSize,
      instance_type: request.instanceType ?? 'cubebox',
      exposed_ports: exposedPorts,
      ...(request.backend ? { backend: request.backend } : {}),
      ...(request.registryUsername ? { registry_username: request.registryUsername } : {}),
      ...(request.registryPassword ? { registry_password: request.registryPassword } : {}),
      ...(request.maxCpu !== undefined ? { max_cpu: `${request.maxCpu}m` } : {}),
      ...(request.maxMemory !== undefined ? { max_memory: `${request.maxMemory}Mi` } : {}),
      ...(request.qos ? { qos: request.qos } : {}),
      ...(request.lifecycle ? { lifecycle: request.lifecycle } : {}),
      container_overrides: {
        annotations: {
          'cube.master.inject_envd': 'true',
        },
        ...(request.command ? { command: request.command } : {}),
        ...(request.args ? { args: request.args } : {}),
        ...(envs && envs.length > 0 ? { envs } : {}),
        ...(resources ? { resources } : {}),
      },
    }

    const form = new FormData()
    form.append('request', JSON.stringify(masterReq))
    const envdCopy = new Uint8Array(envdBytes.byteLength)
    envdCopy.set(envdBytes)
    form.append('envd', new Blob([envdCopy], { type: 'application/octet-stream' }), 'envd')

    const headers: Record<string, string> = {}
    if (this.token) headers.authorization = `Bearer ${this.token}`

    let response: Response
    try {
      response = await this.fetchFn(`${this.baseUrl}/cube/template/from-image`, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw upstreamUnavailable('CubeMaster guest-agent template injection endpoint is unreachable.', 5)
    }

    const rawText = await response.text()
    let parsed: {
      ret?: { retCode?: number; retMsg?: string }
      job?: { template_id?: string; job_id?: string; status?: string }
    }
    try {
      parsed = JSON.parse(rawText) as typeof parsed
    } catch {
      throw upstreamError(`CubeMaster returned non-JSON response (HTTP ${response.status}).`)
    }

    if (!response.ok || (parsed.ret?.retCode !== undefined && parsed.ret.retCode !== 0)) {
      const msg = parsed.ret?.retMsg || `HTTP ${response.status}`
      throw upstreamError(`CubeMaster guest-agent template build failed: ${msg}`)
    }

    const templateID = parsed.job?.template_id
    const jobID = parsed.job?.job_id
    if (!templateID || !jobID) {
      throw upstreamError('CubeMaster did not return template_id and job_id for envd-injected build.')
    }

    return {
      templateID,
      jobID,
      status: parsed.job?.status ?? 'building',
      progress: 0,
    }
  }
}

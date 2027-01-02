import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { notFound, sandboxNotFound } from '@corevelos/control-plane/errors.js'
import { CubeApiClient, type CubeMeteringSandboxView, type CubeTemplateDetail, type CubeTemplateSummary } from '@corevelos/control-plane/services/cubeApiClient.js'
import type {
  DriverCommandResult,
  DriverCreateOptions,
  DriverExecution,
  DriverFileEntry,
  DriverProcessInfo,
  DriverProcessOutput,
  DriverPtyOptions,
  DriverPtySession,
  DriverRunCodeOptions,
  DriverRunCommandOptions,
  DriverSandboxInfo,
  DriverStartCommandOptions,
  DriverStartedProcess,
  DriverWriteResult,
  SandboxDriver,
} from '@corevelos/control-plane/services/sandboxDriver.js'

interface MemSandbox {
  info: DriverSandboxInfo
  files: Map<string, Buffer>
}

export class InMemorySandboxDriver implements SandboxDriver {
  readonly sandboxes = new Map<string, MemSandbox>()
  /** Driver-level create options in call order, including network policy. */
  readonly createOptions: DriverCreateOptions[] = []
  private seq = 0

  async getCodeLanguages(sandboxId: string) {
    this.require(sandboxId)
    return { languages: ['python' as const] }
  }

  async create(options: DriverCreateOptions): Promise<DriverSandboxInfo> {
    this.createOptions.push({
      ...options,
      ...(options.network === undefined ? {} : { network: structuredClone(options.network) }),
    })
    this.seq += 1
    const sandboxId = `sbx_oss_${this.seq}`
    const now = Date.now()
    const info: DriverSandboxInfo = {
      sandboxId,
      templateId: options.template,
      state: 'running',
      metadata: { ...options.metadata },
      startedAt: new Date(now).toISOString(),
      endAt: new Date(now + options.timeoutMs).toISOString(),
      cpuCount: options.cpu === undefined ? 2 : Math.max(1, Math.round(options.cpu / 1000)),
      ...(options.cpu === undefined ? {} : { cpuMilli: options.cpu }),
      memoryMB: options.memory ?? 1024,
      autoPause: options.autoPause,
      autoResume: options.autoResume,
      exposure: options.exposure ?? 'public',
      ...(options.exposure === 'restricted' ? { trafficAccessToken: `tt_oss_${this.seq}` } : {}),
    }
    this.sandboxes.set(sandboxId, { info, files: new Map() })
    return { ...info, metadata: { ...info.metadata } }
  }

  async getInfo(sandboxId: string): Promise<DriverSandboxInfo> {
    const entry = this.require(sandboxId)
    return { ...entry.info, metadata: { ...entry.info.metadata } }
  }

  async list(): Promise<DriverSandboxInfo[]> {
    return [...this.sandboxes.values()].map((s) => ({ ...s.info, metadata: { ...s.info.metadata } }))
  }

  async kill(sandboxId: string): Promise<boolean> {
    return this.sandboxes.delete(sandboxId)
  }

  async setTimeout(sandboxId: string, timeoutMs: number): Promise<void> {
    const entry = this.require(sandboxId)
    entry.info.endAt = new Date(Date.now() + timeoutMs).toISOString()
  }

  async runCommand(sandboxId: string, options: DriverRunCommandOptions): Promise<DriverCommandResult> {
    this.require(sandboxId)
    const stdout = options.command.startsWith('echo ') ? `${options.command.slice(5)}\n` : `ok:${options.command}\n`
    return { exitCode: 0, stdout, stderr: '' }
  }

  async runCode(sandboxId: string, options: DriverRunCodeOptions): Promise<DriverExecution> {
    this.require(sandboxId)
    return {
      text: `ran:${options.code.slice(0, 32)}`,
      logs: { stdout: ['ok\n'], stderr: [] },
      results: [],
    }
  }

  async writeFile(sandboxId: string, path: string, content: string): Promise<DriverWriteResult> {
    const entry = this.require(sandboxId)
    const buf = Buffer.from(content, 'utf8')
    entry.files.set(path, buf)
    const name = path.split('/').pop() || path
    return { path, name, bytesWritten: buf.byteLength }
  }

  async writeFiles(sandboxId: string, files: readonly { path: string; content: string }[]): Promise<void> {
    for (const f of files) await this.writeFile(sandboxId, f.path, f.content)
  }

  async readFile(sandboxId: string, path: string): Promise<string> {
    const entry = this.require(sandboxId)
    const buf = entry.files.get(path)
    if (!buf) throw notFound(`File not found: ${path}`)
    return buf.toString('utf8')
  }

  async writeFileBytes(sandboxId: string, path: string, content: Uint8Array): Promise<DriverWriteResult> {
    const entry = this.require(sandboxId)
    const buf = Buffer.from(content)
    entry.files.set(path, buf)
    const name = path.split('/').pop() || path
    return { path, name, bytesWritten: buf.byteLength }
  }

  async readFileBytes(sandboxId: string, path: string): Promise<Uint8Array> {
    const entry = this.require(sandboxId)
    const buf = entry.files.get(path)
    if (!buf) throw notFound(`File not found: ${path}`)
    return new Uint8Array(buf)
  }

  async listFiles(sandboxId: string, path: string): Promise<DriverFileEntry[]> {
    const entry = this.require(sandboxId)
    const prefix = path.endsWith('/') ? path : `${path}/`
    const out: DriverFileEntry[] = []
    for (const [filePath, buf] of entry.files.entries()) {
      if (!filePath.startsWith(prefix)) continue
      const name = filePath.slice(prefix.length)
      if (!name || name.includes('/')) continue
      out.push({
        name,
        path: filePath,
        type: 'file',
        size: buf.byteLength,
        mode: 0o644,
        permissions: '-rw-r--r--',
        owner: 'root',
        group: 'root',
        modifiedTime: '2026-01-01T00:00:00.000Z',
      })
    }
    return out
  }

  async statFile(sandboxId: string, path: string): Promise<DriverFileEntry> {
    const entry = this.require(sandboxId)
    const buf = entry.files.get(path)
    if (!buf) throw notFound(`File not found: ${path}`)
    return {
      name: path.split('/').pop() || path,
      path,
      type: 'file',
      size: buf.byteLength,
      mode: 0o644,
      permissions: '-rw-r--r--',
      owner: 'root',
      group: 'root',
      modifiedTime: '2026-01-01T00:00:00.000Z',
    }
  }

  async fileExists(sandboxId: string, path: string): Promise<boolean> {
    return this.require(sandboxId).files.has(path)
  }

  async makeDir(sandboxId: string): Promise<boolean> {
    this.require(sandboxId)
    return true
  }

  async moveFile(sandboxId: string, from: string, to: string): Promise<DriverFileEntry> {
    const entry = this.require(sandboxId)
    const buf = entry.files.get(from)
    if (!buf) throw notFound(`File not found: ${from}`)
    entry.files.delete(from)
    entry.files.set(to, buf)
    return this.statFile(sandboxId, to)
  }

  async removeFile(sandboxId: string, path: string): Promise<void> {
    this.require(sandboxId).files.delete(path)
  }

  async startCommand(sandboxId: string, _options: DriverStartCommandOptions): Promise<DriverStartedProcess> {
    this.require(sandboxId)
    return { pid: 101, stdinOpen: false, captured: false }
  }

  async listProcesses(sandboxId: string): Promise<DriverProcessInfo[]> {
    this.require(sandboxId)
    return []
  }

  async processOutput(sandboxId: string): Promise<DriverProcessOutput | undefined> {
    this.require(sandboxId)
    return undefined
  }

  async killProcess(sandboxId: string): Promise<boolean> {
    this.require(sandboxId)
    return true
  }

  async sendStdin(sandboxId: string): Promise<void> {
    this.require(sandboxId)
  }

  async openPty(sandboxId: string, _options: DriverPtyOptions): Promise<DriverPtySession> {
    this.require(sandboxId)
    return {
      pid: 201,
      reattached: false,
      sendInput: async () => {},
      resize: async () => {},
      kill: async () => true,
      exit: Promise.resolve({ exitCode: 0 }),
      dispose: () => {},
    }
  }

  forget(): void {}
  forgetAll(): void {}

  private require(sandboxId: string): MemSandbox {
    const entry = this.sandboxes.get(sandboxId)
    if (!entry) throw sandboxNotFound(sandboxId)
    return entry
  }
}

export interface InMemoryCubeDouble {
  baseUrl: string
  client: CubeApiClient
  templates: CubeTemplateSummary[]
  templateDetails: Map<string, CubeTemplateDetail>
  /** Mutable build records, keyed by build/job id. Tests may replace or extend them. */
  builds: Map<string, InMemoryBuildRecord>
  /** Query strings each `GET .../logs` call forwarded, in call order. */
  buildLogQueries: Array<Record<string, string>>
  /** Canned failures a test can attach to `DELETE /templates/{id}` by id. */
  deleteTemplateResponses: Map<string, InMemoryDeleteResponse>
  /** Every `DELETE /templates/{id}` call with its query, in call order. */
  templateDeleteCalls: Array<{ templateId: string; query: Record<string, string> }>
  pauseCalls: string[]
  resumeCalls: string[]
  resizeCalls: Array<{ sandboxId: string; cpu?: number; memory?: number }>
  /** Runtime metering views served by `GET /v1/metering/sandboxes/{id}` and `/fleet`. */
  metering: Map<string, CubeMeteringSandboxView>
  close: () => Promise<void>
}

/** A simulated template build job (v0.9.1 shape plus a legacy-mode escape hatch). */
export interface InMemoryBuildRecord {
  templateID: string
  buildID: string
  status: string
  progress: number
  message: string
  phase?: string
  diagnostics?: Record<string, unknown>
  lines?: string[]
  events?: unknown[]
  live?: unknown[]
  nextCursor?: number
  hasMore?: boolean
  availability?: string
  /** Answer the pre-v0.9.1 minimal logs shape (only buildID/status/progress/lines). */
  legacyLogs?: boolean
}

/** A canned `DELETE /templates/{id}` failure: status + CubeAPI `{code,message}` body. */
export interface InMemoryDeleteResponse {
  status: number
  code?: number
  message?: string
  /** Emitted as a `Retry-After` response header when set. */
  retryAfter?: number
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

export async function startInMemoryCubeDouble(
  driver: InMemorySandboxDriver,
  initialTemplates: CubeTemplateSummary[] = [],
  options: {
    requiredApiKey?: string
    clientApiKey?: string
    builds?: InMemoryBuildRecord[]
    deleteTemplateResponses?: Record<string, InMemoryDeleteResponse>
  } = {},
): Promise<InMemoryCubeDouble> {
  const templates: CubeTemplateSummary[] = [...initialTemplates]
  const templateDetails = new Map<string, CubeTemplateDetail>()
  const pauseCalls: string[] = []
  const resumeCalls: string[] = []
  const resizeCalls: Array<{ sandboxId: string; cpu?: number; memory?: number }> = []
  const metering = new Map<string, CubeMeteringSandboxView>()
  const snapshots = new Map<string, { snapshotID: string; sandboxID: string; createdAt: string }>()
  const volumes = new Map<string, { volumeID: string; name: string; driver: string; createdAt: string }>()
  const builds = new Map<string, InMemoryBuildRecord>()
  for (const record of options.builds ?? []) builds.set(record.buildID, record)
  const buildLogQueries: Array<Record<string, string>> = []
  const deleteTemplateResponses = new Map<string, InMemoryDeleteResponse>(
    Object.entries(options.deleteTemplateResponses ?? {}),
  )
  const templateDeleteCalls: Array<{ templateId: string; query: Record<string, string> }> = []
  let snapSeq = 0
  let volSeq = 0
  let tplSeq = 0

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    // Health (unauthenticated process-only probe, matching real CubeAPI)
    if (method === 'GET' && path === '/health') {
      return sendJson(res, 200, { status: 'ok' })
    }

    if (options.requiredApiKey !== undefined) {
      const provided =
        (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined) ??
        (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
          ? req.headers.authorization.slice('Bearer '.length)
          : undefined)
      if (provided !== options.requiredApiKey) {
        return sendJson(res, 401, { code: 401, message: 'Invalid API key or token' })
      }
    }

    // Runtime metering API (GET /v1/metering/sandboxes/:id and /fleet)
    const meteringMatch = /^\/v1\/metering\/sandboxes\/([^/]+)$/.exec(path)
    if (method === 'GET' && meteringMatch) {
      const id = decodeURIComponent(meteringMatch[1]!)
      const view = metering.get(id)
      if (view === undefined) return sendJson(res, 404, { error: 'metering sandbox not found' })
      return sendJson(res, 200, view)
    }
    if (method === 'GET' && path === '/v1/metering/fleet') {
      const state = url.searchParams.get('state')
      const limit = Number.parseInt(url.searchParams.get('limit') ?? '200', 10)
      const all = [...metering.values()]
      const filtered = state ? all.filter((view) => view.state === state) : all
      const page = filtered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 200)
      return sendJson(res, 200, {
        summary: { total: filtered.length, running: filtered.filter(v => v.state === 'running').length },
        sandboxes: page,
        has_more: page.length < filtered.length,
      })
    }

    // Inventory list (authenticated readiness probe + sandbox listing)
    if (method === 'GET' && (path === '/sandboxes' || path === '/v2/sandboxes')) {
      const items = [...driver.sandboxes.values()].map(({ info }) => ({
        sandboxID: info.sandboxId,
        templateID: info.templateId,
        state: info.state,
        metadata: info.metadata,
        startedAt: info.startedAt,
        endAt: info.endAt,
      }))
      return sendJson(res, 200, items)
    }

    // Pause / Resume sandbox
    const pauseMatch = /^\/sandboxes\/([^/]+)\/pause$/.exec(path)
    if (method === 'POST' && pauseMatch) {
      const id = decodeURIComponent(pauseMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      entry.info.state = 'paused'
      pauseCalls.push(id)
      res.writeHead(204)
      return res.end()
    }

    const resumeMatch = /^\/sandboxes\/([^/]+)\/resume$/.exec(path)
    if (method === 'POST' && resumeMatch) {
      const id = decodeURIComponent(resumeMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      const body = await readJsonBody(req)
      if (typeof body.timeout === 'number') {
        if (body.timeout === -1) delete entry.info.endAt
        else entry.info.endAt = new Date(Date.now() + body.timeout * 1000).toISOString()
      }
      entry.info.state = 'running'
      resumeCalls.push(id)
      return sendJson(res, 200, {
        sandboxID: id,
        templateID: entry.info.templateId,
        clientID: 'oss-client',
        startedAt: entry.info.startedAt,
        endAt: entry.info.endAt,
      })
    }

    const resizeMatch = /^\/sandboxes\/([^/]+)\/resize$/.exec(path)
    if (method === 'POST' && resizeMatch) {
      const id = decodeURIComponent(resizeMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      if (entry.info.state !== 'running') return sendJson(res, 409, { message: 'sandbox is paused' })
      const body = await readJsonBody(req)
      const cpu = typeof body.cpu === 'number' && body.cpu > 0 ? body.cpu : undefined
      const memory = typeof body.memory === 'number' && body.memory > 0 ? body.memory : undefined
      if (cpu === undefined && memory === undefined) {
        return sendJson(res, 400, { message: 'cpu or memory is required to resize a sandbox' })
      }
      if (cpu !== undefined) entry.info.cpuCount = Math.ceil(cpu / 1000)
      if (memory !== undefined) entry.info.memoryMB = memory
      resizeCalls.push({
        sandboxId: id,
        ...(cpu === undefined ? {} : { cpu }),
        ...(memory === undefined ? {} : { memory }),
      })
      return sendJson(res, 200, {
        sandboxID: id,
        cpuCount: entry.info.cpuCount ?? 1,
        memoryMB: entry.info.memoryMB ?? 1024,
      })
    }

    const refreshMatch = /^\/sandboxes\/([^/]+)\/refreshes$/.exec(path)
    if (method === 'POST' && refreshMatch) {
      const id = decodeURIComponent(refreshMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      const body = await readJsonBody(req)
      const duration = typeof body.duration === 'number' ? body.duration : 600
      entry.info.endAt = new Date(Date.now() + duration * 1000).toISOString()
      res.writeHead(204)
      return res.end()
    }

    const timeoutMatch = /^\/sandboxes\/([^/]+)\/timeout$/.exec(path)
    if (method === 'POST' && timeoutMatch) {
      const id = decodeURIComponent(timeoutMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      const body = await readJsonBody(req)
      const timeout = typeof body.timeout === 'number' ? body.timeout : 600
      if (timeout === -1) delete entry.info.endAt
      else entry.info.endAt = new Date(Date.now() + timeout * 1000).toISOString()
      res.writeHead(204)
      return res.end()
    }

    const networkMatch = /^\/sandboxes\/([^/]+)\/network$/.exec(path)
    if (method === 'PUT' && networkMatch) {
      const id = decodeURIComponent(networkMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      if (entry.info.state !== 'running') {
        return sendJson(res, 409, { message: 'sandbox is not running' })
      }
      await readJsonBody(req)
      res.writeHead(204)
      return res.end()
    }

    // Commit sandbox -> template (Corevelos-runtime CubeAPI v0.9.0+)
    const commitMatch = /^\/sandboxes\/([^/]+)\/commit$/.exec(path)
    if (method === 'POST' && commitMatch) {
      const id = decodeURIComponent(commitMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { code: 404, message: 'sandbox not found' })
      tplSeq += 1
      const templateID = `tpl-oss-commit-${tplSeq}`
      const jobID = `job-oss-commit-${tplSeq}`
      const now = new Date().toISOString()
      templates.push({
        templateID,
        status: 'READY',
        public: false,
        aliases: [],
        createdAt: now,
        updatedAt: now,
        jobID,
      })
      builds.set(jobID, { templateID, buildID: jobID, status: 'ready', progress: 100, message: 'READY' })
      return sendJson(res, 202, {
        jobID,
        templateID,
        status: 'PENDING',
        phase: 'SNAPSHOTTING',
        progress: 0,
      })
    }

    // Snapshots
    const createSnapMatch = /^\/sandboxes\/([^/]+)\/snapshots$/.exec(path)
    if (method === 'POST' && createSnapMatch) {
      const sandboxID = decodeURIComponent(createSnapMatch[1]!)
      snapSeq += 1
      const snapshotID = `snap-oss-${snapSeq}`
      const rec = { snapshotID, sandboxID, createdAt: new Date().toISOString() }
      snapshots.set(snapshotID, rec)
      return sendJson(res, 201, rec)
    }
    if (method === 'GET' && path === '/snapshots') {
      return sendJson(res, 200, [...snapshots.values()])
    }
    const delSnapMatch = /^\/snapshots\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && delSnapMatch) {
      snapshots.delete(decodeURIComponent(delSnapMatch[1]!))
      res.writeHead(204)
      return res.end()
    }

    // Volumes
    if (method === 'POST' && path === '/volumes') {
      const body = await readJsonBody(req)
      volSeq += 1
      const volumeID = `vol_oss_${volSeq}`
      const rec = {
        volumeID,
        name: typeof body.name === 'string' ? body.name : `vol-${volSeq}`,
        driver: typeof body.driver === 'string' ? body.driver : 'local',
        createdAt: new Date().toISOString(),
      }
      volumes.set(volumeID, rec)
      return sendJson(res, 201, rec)
    }
    if (method === 'GET' && path === '/volumes') {
      return sendJson(res, 200, [...volumes.values()])
    }
    const delVolMatch = /^\/volumes\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && delVolMatch) {
      volumes.delete(decodeURIComponent(delVolMatch[1]!))
      res.writeHead(204)
      return res.end()
    }

    // Templates
    const buildStatusMatch = /^\/templates\/([^/]+)\/builds\/([^/]+)\/status$/.exec(path)
    if (method === 'GET' && buildStatusMatch) {
      const buildID = decodeURIComponent(buildStatusMatch[2]!)
      const job = builds.get(buildID)
      if (!job) return sendJson(res, 404, { message: 'build not found' })
      return sendJson(res, 200, {
        buildID: job.buildID,
        templateID: job.templateID,
        status: job.status,
        progress: job.progress,
        message: job.message,
        ...(job.diagnostics === undefined ? {} : { diagnostics: job.diagnostics }),
      })
    }
    const buildLogsMatch = /^\/templates\/([^/]+)\/builds\/([^/]+)\/logs$/.exec(path)
    if (method === 'GET' && buildLogsMatch) {
      const buildID = decodeURIComponent(buildLogsMatch[2]!)
      const job = builds.get(buildID)
      if (!job) return sendJson(res, 404, { message: 'build not found' })
      const query: Record<string, string> = {}
      for (const [key, value] of url.searchParams) query[key] = value
      buildLogQueries.push(query)
      if (job.legacyLogs) {
        return sendJson(res, 200, {
          buildID: job.buildID,
          status: job.status,
          progress: job.progress,
          lines: job.lines ?? [`[${job.status}] ${job.message}`],
        })
      }
      return sendJson(res, 200, {
        templateID: job.templateID,
        buildID: job.buildID,
        status: job.status,
        phase: job.phase ?? 'READY',
        progress: job.progress,
        lines: job.lines ?? [`[${job.status}] ${job.message}`],
        events: job.events ?? [],
        nextCursor: job.nextCursor ?? 0,
        hasMore: job.hasMore ?? false,
        availability: job.availability ?? 'available',
        ...(job.live === undefined ? {} : { live: job.live }),
      })
    }
    if (method === 'GET' && path === '/templates') {
      return sendJson(res, 200, templates)
    }
    const templateDetailMatch = /^\/templates\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && templateDetailMatch) {
      const id = decodeURIComponent(templateDetailMatch[1]!)
      const query: Record<string, string> = {}
      for (const [key, value] of url.searchParams) query[key] = value
      templateDeleteCalls.push({ templateId: id, query })
      const rejection = deleteTemplateResponses.get(id)
      if (rejection) {
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (rejection.retryAfter !== undefined) headers['retry-after'] = String(rejection.retryAfter)
        res.writeHead(rejection.status, headers)
        res.end(
          JSON.stringify({
            code: rejection.code ?? rejection.status,
            message: rejection.message ?? 'conflict',
          }),
        )
        return
      }
      const idx = templates.findIndex((t) => t.templateID === id)
      if (idx >= 0) templates.splice(idx, 1)
      templateDetails.delete(id)
      snapshots.delete(id)
      res.writeHead(204)
      return res.end()
    }
    if (method === 'GET' && templateDetailMatch) {
      const id = decodeURIComponent(templateDetailMatch[1]!)
      const detail = templateDetails.get(id)
      if (detail) return sendJson(res, 200, detail)
      const summary = templates.find((t) => t.templateID === id || t.aliases.includes(id))
      if (!summary) return sendJson(res, 404, { message: `template ${id} not found` })
      return sendJson(res, 200, summary)
    }

    // Native sandbox create (used to test 404 template-not-found mapping)
    if (method === 'POST' && (path === '/sandboxes' || path === '/v2/sandboxes')) {
      const body = await readJsonBody(req)
      const requestedTemplate = typeof body.templateID === 'string' ? body.templateID : ''
      const match = templates.find(
        (t) => t.templateID === requestedTemplate || t.aliases.includes(requestedTemplate),
      )
      if (!match) {
        return sendJson(res, 404, {
          message: `template ${requestedTemplate} not found: failed to resolve template identifier "${requestedTemplate}": template not found`,
        })
      }
      const created = await driver.create({
        template: match.templateID,
        timeoutMs: typeof body.timeout === 'number' ? body.timeout * 1000 : 300_000,
        metadata: (body.metadata as Record<string, string>) ?? {},
        autoPause: false,
      })
      return sendJson(res, 201, {
        sandboxID: created.sandboxId,
        templateID: created.templateId,
        clientID: 'oss-client',
        startedAt: created.startedAt,
        endAt: created.endAt,
      })
    }

    const sandboxDetailMatch = /^\/(?:v2\/)?sandboxes\/([^/]+)$/.exec(path)
    if (method === 'GET' && sandboxDetailMatch) {
      const id = decodeURIComponent(sandboxDetailMatch[1]!)
      const entry = driver.sandboxes.get(id)
      if (!entry) return sendJson(res, 404, { message: 'sandbox not found' })
      return sendJson(res, 200, {
        sandboxID: id,
        templateID: entry.info.templateId,
        clientID: 'oss-client',
        startedAt: entry.info.startedAt,
        endAt: entry.info.endAt,
      })
    }

    return sendJson(res, 404, { message: `Unhandled cube double route: ${method} ${path}` })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  const client = new CubeApiClient({
    baseUrl,
    apiKey: options.clientApiKey ?? options.requiredApiKey ?? 'oss-test-cube-key',
    requestTimeoutMs: 5_000,
    lifecycleTimeoutMs: 5_000,
    snapshotTimeoutMs: 5_000,
  })

  return {
    baseUrl,
    client,
    templates,
    templateDetails,
    builds,
    buildLogQueries,
    deleteTemplateResponses,
    templateDeleteCalls,
    pauseCalls,
    resumeCalls,
    resizeCalls,
    metering,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

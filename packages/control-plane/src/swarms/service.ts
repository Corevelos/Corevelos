/**
 * SwarmService — durable fan-out of coding-agent tasks across sandboxes.
 *
 * One `POST /api/v1/swarms` persists the swarm and its task rows, then returns
 * immediately. A background runner (one tick per second, single-flight per
 * process) provisions worker sandboxes (fresh from a template, or forked from
 * a running source sandbox for the "prepare once, fork N copies" recipe),
 * prompts each worker's in-sandbox Agent Runtime through `AgentService`, polls
 * the runtime's normalized events into the durable swarm event log, settles
 * every task, optionally collects each worker's git patch, applies those
 * patches to an integration sandbox, runs a verify command, and exposes a
 * preview port.
 *
 * Crash semantics: all state is in Postgres. A process death mid-provisioning
 * leaves `provisioning` rows that the next process re-queues (killing the
 * half-built sandbox first); a task already `running` keeps polling the same
 * sandbox + conversation, because the Agent Runtime persists conversations on
 * disk inside the sandbox.
 */
import { randomBytes } from 'node:crypto'

import type { FastifyBaseLogger } from 'fastify'

import {
  SWARM_TERMINAL_STATUSES,
  SWARM_TASK_TERMINAL_STATUSES,
  SwarmEventTypeSchema,
  type AgentEvent,
  type AgentEventsQuery,
  type AgentEventsResponse,
  type AgentHarness,
  type AgentInterruptBody,
  type AgentInterruptResponse,
  type AgentPrompt,
  type AgentPromptBody,
  type AgentPromptStatus,
  type AgentSteerBody,
  type AgentSteerResponse,
  type CreateSwarmBody,
  type ListSwarmsQuery,
  type ListSwarmsResponse,
  type Swarm,
  type SwarmCancelBody,
  type SwarmDetail,
  type SwarmEvent,
  type SwarmEventType,
  type SwarmEventsQuery,
  type SwarmEventsResponse,
  type SwarmIntegrationConfig,
  type SwarmIntegrationResult,
  type SwarmStatus,
  type SwarmTask,
  type SwarmTaskPatch,
  type SwarmTaskStatus,
  type SwarmTaskSteerBody,
  type SwarmTaskSteerResponse,
} from '@corevelos/contract'

import type { AuthActor } from '../ports/auth.js'
import type { ProjectResolver } from '../projects/service.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { AppError, badRequest, conflict, notFound } from '../errors.js'
import type { SwarmRecord, SwarmStore, SwarmTaskRecord } from './store.js'

const MAX_START_ATTEMPTS = 3
const EVENT_POLL_PAGE_LIMIT = 200
const EVENT_POLL_MAX_PAGES_PER_TICK = 10
const DEFAULT_TICK_INTERVAL_MS = 1_000
const DEFAULT_PATCH_MAX_BYTES = 2_000_000
const DEFAULT_PREVIEW_BASE_PATH = '/api/v1/preview'
const DEFAULT_TEMPLATE_FALLBACK = 'base'

/** The subset of AgentService the swarm runner depends on (easy to fake in tests). */
export interface SwarmAgentGateway {
  prompt(user: AuthActor, sandboxId: string, body: AgentPromptBody, signal?: AbortSignal): Promise<AgentPrompt>
  getPrompt(user: AuthActor, sandboxId: string, promptId: string, signal?: AbortSignal): Promise<AgentPrompt>
  events(
    user: AuthActor,
    sandboxId: string,
    query: AgentEventsQuery,
    signal?: AbortSignal,
  ): Promise<AgentEventsResponse>
  steer(user: AuthActor, sandboxId: string, body: AgentSteerBody, signal?: AbortSignal): Promise<AgentSteerResponse>
  interrupt(
    user: AuthActor,
    sandboxId: string,
    body: AgentInterruptBody,
    signal?: AbortSignal,
  ): Promise<AgentInterruptResponse>
}

export interface SwarmServiceOptions {
  store: SwarmStore
  sandboxes: CubeSandboxService
  agents: SwarmAgentGateway
  logger: FastifyBaseLogger
  /** Template used by template-mode swarms that omit `template`. */
  defaultTemplate?: string
  tickIntervalMs?: number
  patchMaxBytes?: number
  previewBasePath?: string
  now?: () => number
  /** Project catalogue gate (resolve create target + per-resource visibility). */
  projects?: Pick<ProjectResolver, 'resolveForCreate' | 'canAccessResource' | 'filterAccessible'>
}

function randomId(prefix: string): string {
  return `${prefix}${randomBytes(12).toString('hex')}`
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isTerminalPromptStatus(status: AgentPromptStatus | undefined): status is AgentPromptStatus {
  return status === 'completed' || status === 'failed' || status === 'interrupted' || status === 'cancelled'
}

function isTerminalSwarmStatus(status: SwarmStatus): boolean {
  return (SWARM_TERMINAL_STATUSES as readonly string[]).includes(status)
}

function isTerminalTaskStatus(status: SwarmTaskStatus): boolean {
  return (SWARM_TASK_TERMINAL_STATUSES as readonly string[]).includes(status)
}

function isActiveTaskStatus(status: SwarmTaskStatus): boolean {
  return status === 'provisioning' || status === 'running'
}

function isTransientStartError(error: unknown): boolean {
  return error instanceof AppError && [409, 429, 502, 503, 504].includes(error.statusCode)
}

function subjectOf(user: AuthActor): string {
  return user.organizationId ?? user.sub
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** Rebuild the synthetic actor the swarm's owner acted as, mirroring schedules. */
function actorFor(swarm: SwarmRecord): AuthActor {
  return {
    sub: swarm.ownerSub,
    ...(swarm.organizationId === null ? {} : { organizationId: swarm.organizationId }),
    ...(swarm.apiKeyId === null ? {} : { viaApiKey: true as const, apiKeyId: swarm.apiKeyId }),
    ...(swarm.keyProjectId === null ? {} : { keyProjectId: swarm.keyProjectId }),
    claims: {},
  }
}

function normalizeIntegration(config: SwarmIntegrationConfig | null): SwarmIntegrationConfig | null {
  if (config === null) return null
  return {
    ...config,
    enabled: config.enabled !== false,
    collectPatches: config.collectPatches !== false,
    applyPatches: config.applyPatches !== false,
    keepBase: config.keepBase !== false,
  }
}

function toTaskDto(task: SwarmTaskRecord): SwarmTask {
  return {
    id: task.id,
    swarmId: task.swarmId,
    index: task.index,
    title: task.title,
    prompt: task.prompt,
    status: task.status,
    harness: task.harness,
    model: task.model,
    cwd: task.cwd,
    sandboxId: task.sandboxId,
    agentPromptId: task.agentPromptId,
    conversationId: task.conversationId,
    summary: task.summary,
    error: task.error,
    exitCode: task.exitCode,
    diffStat: task.diffStat,
    patchBytes: Buffer.byteLength(task.patch ?? '', 'utf8'),
    patchTruncated: task.patchTruncated,
    metadata: task.metadata,
    createdAt: iso(task.createdAt),
    updatedAt: iso(task.updatedAt),
    startedAt: task.startedAt === null ? null : iso(task.startedAt),
    finishedAt: task.finishedAt === null ? null : iso(task.finishedAt),
  }
}

function toSwarmDto(swarm: SwarmRecord, tasks: SwarmTaskRecord[]): Swarm {
  const completedCount = tasks.filter((task) => task.status === 'completed').length
  const failedCount = tasks.filter((task) => task.status === 'failed').length
  const runningCount = tasks.filter((task) => isActiveTaskStatus(task.status)).length
  return {
    id: swarm.id,
    name: swarm.name,
    status: swarm.status,
    mode: swarm.mode,
    template: swarm.template,
    sourceSandboxId: swarm.sourceSandboxId,
    harness: swarm.config.harness,
    model: swarm.config.model,
    cwd: swarm.config.cwd,
    concurrency: swarm.config.concurrency,
    timeoutSeconds: swarm.config.timeoutSeconds,
    promptTimeoutSeconds: swarm.config.promptTimeoutSeconds,
    taskCount: swarm.taskCount,
    completedCount,
    failedCount,
    runningCount,
    integrationEnabled: swarm.config.integration !== null && swarm.config.integration.enabled !== false,
    integrationResult: swarm.integrationResult,
    autoCleanup: swarm.autoCleanup,
    metadata: swarm.config.metadata,
    error: swarm.error,
    createdAt: iso(swarm.createdAt),
    updatedAt: iso(swarm.updatedAt),
    startedAt: swarm.startedAt === null ? null : iso(swarm.startedAt),
    finishedAt: swarm.finishedAt === null ? null : iso(swarm.finishedAt),
  }
}

function toEventDto(event: {
  cursor: number
  swarmId: string
  taskId: string | null
  type: SwarmEventType
  at: number
  data: Record<string, unknown>
}): SwarmEvent {
  return {
    cursor: event.cursor,
    swarmId: event.swarmId,
    taskId: event.taskId,
    type: event.type,
    at: iso(event.at),
    data: event.data,
  }
}

function parseEventTypes(raw: string | undefined): SwarmEventType[] | undefined {
  if (raw === undefined) return undefined
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length === 0) return undefined
  const out: SwarmEventType[] = []
  for (const part of parts) {
    const parsed = SwarmEventTypeSchema.safeParse(part)
    if (!parsed.success) {
      throw badRequest(`Unknown swarm event type "${part}". Use one of: swarm, task, agent, integration, error.`)
    }
    if (!out.includes(parsed.data)) out.push(parsed.data)
  }
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface CreateSwarmResult {
  detail: SwarmDetail
  created: boolean
}

export class SwarmService {
  private readonly store: SwarmStore
  private readonly sandboxes: CubeSandboxService
  private readonly agents: SwarmAgentGateway
  private readonly log: FastifyBaseLogger
  private readonly defaultTemplate: string
  private readonly tickIntervalMs: number
  private readonly patchMaxBytes: number
  private readonly previewBasePath: string
  private readonly now: () => number
  private readonly projects:
    | Pick<ProjectResolver, 'resolveForCreate' | 'canAccessResource' | 'filterAccessible'>
    | undefined

  private timer: NodeJS.Timeout | null = null
  private closed = false
  private ticking = false
  /** Task ids with a startTask in flight in this process. */
  private readonly activeStarts = new Set<string>()
  /** Task ids with a poll in flight in this process. */
  private readonly inFlightPolls = new Set<string>()
  /** Swarm ids whose integration step is running in this process. */
  private readonly integrationInFlight = new Set<string>()
  private readonly pendingStarts = new Set<Promise<void>>()
  private readonly pendingPolls = new Set<Promise<void>>()
  private readonly attempts = new Map<string, number>()
  private readonly retryAt = new Map<string, number>()

  constructor(options: SwarmServiceOptions) {
    this.store = options.store
    this.sandboxes = options.sandboxes
    this.agents = options.agents
    this.log = options.logger
    this.defaultTemplate = options.defaultTemplate ?? DEFAULT_TEMPLATE_FALLBACK
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    this.patchMaxBytes = options.patchMaxBytes ?? DEFAULT_PATCH_MAX_BYTES
    this.previewBasePath = options.previewBasePath ?? DEFAULT_PREVIEW_BASE_PATH
    this.now = options.now ?? (() => Date.now())
    this.projects = options.projects
  }

  // ── Runner lifecycle ─────────────────────────────────────────────────────

  start(): void {
    if (this.timer !== null || this.closed) return
    this.timer = setInterval(() => {
      void this.runTick()
    }, this.tickIntervalMs)
    this.timer.unref?.()
    void this.runTick()
  }

  close(): void {
    this.closed = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Wait for every in-flight worker start/poll launched by this process to settle. */
  async settle(): Promise<void> {
    while (this.pendingStarts.size > 0 || this.pendingPolls.size > 0) {
      await Promise.allSettled([...this.pendingStarts, ...this.pendingPolls])
    }
  }

  /** One runner sweep: recover, start up to concurrency, poll, settle, integrate. */
  async runTick(): Promise<void> {
    if (this.ticking || this.closed) return
    this.ticking = true
    try {
      const active = await this.store.listActiveSwarms()
      for (const swarm of active) {
        if (this.closed) break
        try {
          await this.processSwarm(swarm)
        } catch (error) {
          this.log.error({ err: error, swarmId: swarm.id }, 'swarm runner failed to process swarm')
        }
      }
    } catch (error) {
      this.log.error({ err: error }, 'swarm runner tick failed')
    } finally {
      this.ticking = false
    }
  }

  // ── Public API ───────────────────────────────────────────────────────────

  async create(user: AuthActor, body: CreateSwarmBody): Promise<CreateSwarmResult> {
    const subjectId = subjectOf(user)
    if (body.idempotencyKey !== undefined) {
      const existing = await this.store.getSwarmByIdempotencyKey(subjectId, body.idempotencyKey)
      if (existing !== null) return { detail: await this.detailFor(existing), created: false }
    }

    const mode: 'template' | 'fork' = body.sourceSandboxId !== undefined ? 'fork' : 'template'
    let template: string | null = null
    let sourceSandboxId: string | null = null
    if (mode === 'fork') {
      sourceSandboxId = body.sourceSandboxId ?? null
      if (sourceSandboxId === null) throw badRequest('sourceSandboxId is required for fork mode.')
      const source = await this.sandboxes.getSandbox(user, sourceSandboxId)
      if (source.state === 'paused') {
        await this.sandboxes.resume(user, sourceSandboxId, {})
      } else if (source.state === 'pausing') {
        throw conflict('The source sandbox is being paused; wait for it to settle and retry.')
      }
    } else {
      template = body.template ?? this.defaultTemplate
    }

    if (
      user.keyProjectId !== undefined &&
      body.projectId !== undefined &&
      body.projectId !== user.keyProjectId
    ) {
      throw conflict(
        'This API key is bound to a different project and cannot create a swarm in the requested one.',
      )
    }
    const projectId =
      this.projects === undefined
        ? (body.projectId ?? user.keyProjectId ?? null)
        : await this.projects.resolveForCreate(user, body.projectId)

    const now = this.now()
    const swarmId = randomId('swm_')
    const config = {
      harness: body.harness ?? null,
      model: body.model ?? null,
      credentialProfile: body.credentialProfile ?? null,
      cwd: body.cwd,
      promptPrefix: body.promptPrefix ?? null,
      setupCommand: body.setupCommand ?? null,
      concurrency: body.concurrency,
      timeoutSeconds: body.timeoutSeconds,
      promptTimeoutSeconds: body.promptTimeoutSeconds,
      integration: normalizeIntegration(body.integration ?? null),
      metadata: body.metadata ?? {},
    }
    const swarm: SwarmRecord = {
      id: swarmId,
      subjectId,
      ownerSub: user.sub,
      organizationId: user.organizationId ?? null,
      apiKeyId: user.apiKeyId ?? null,
      keyProjectId: user.keyProjectId ?? null,
      projectId,
      name: body.name ?? defaultSwarmName(body.tasks.length),
      status: 'queued',
      mode,
      template,
      sourceSandboxId,
      config,
      env: body.env ?? {},
      integrationResult: null,
      taskCount: body.tasks.length,
      autoCleanup: body.autoCleanup,
      idempotencyKey: body.idempotencyKey ?? null,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    }
    const tasks: SwarmTaskRecord[] = body.tasks.map((task, index) => ({
      id: randomId('swt_'),
      swarmId,
      index,
      title: task.title ?? `Task ${index + 1}`,
      prompt: task.prompt,
      status: 'queued',
      harness: task.harness ?? null,
      model: task.model ?? null,
      cwd: task.cwd ?? body.cwd,
      timeoutSeconds: task.timeoutSeconds ?? null,
      env: task.env ?? {},
      sandboxId: null,
      forkSnapshotId: null,
      agentPromptId: null,
      conversationId: null,
      summary: null,
      error: null,
      exitCode: null,
      diffStat: null,
      patch: null,
      patchTruncated: false,
      retireAfterTerminal: body.integration === undefined ? true : body.integration.keepBase === false,
      metadata: task.metadata ?? {},
      eventCursor: -1,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    }))

    try {
      await this.store.insertSwarm(swarm, tasks)
    } catch (error) {
      // A concurrent create with the same idempotency key wins the unique index.
      if (body.idempotencyKey !== undefined) {
        const existing = await this.store.getSwarmByIdempotencyKey(subjectId, body.idempotencyKey)
        if (existing !== null) return { detail: await this.detailFor(existing), created: false }
      }
      throw error
    }
    await this.emit(swarmId, 'swarm', null, { status: 'queued', taskCount: tasks.length, mode }, now)
    return { detail: { swarm: toSwarmDto(swarm, tasks), tasks: tasks.map(toTaskDto) }, created: true }
  }

  async list(user: AuthActor, query: ListSwarmsQuery): Promise<ListSwarmsResponse> {
    const records = await this.store.listSwarms(subjectOf(user), {
      limit: query.limit,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.beforeCreatedAt === undefined ? {} : { beforeCreatedAt: query.beforeCreatedAt }),
    })
    const hasMore = records.length > query.limit
    const page = hasMore ? records.slice(0, query.limit) : records
    const visible =
      this.projects === undefined ? page : await this.projects.filterAccessible(user, page)
    const swarms: Swarm[] = []
    for (const record of visible) {
      const tasks = await this.store.listTasks(record.id)
      swarms.push(toSwarmDto(record, tasks))
    }
    const last = page[page.length - 1]
    return { swarms, nextCursor: hasMore && last !== undefined ? last.createdAt : null }
  }

  async get(user: AuthActor, swarmId: string): Promise<SwarmDetail> {
    const swarm = await this.requireSwarm(user, swarmId)
    return this.detailFor(swarm)
  }

  async getTask(user: AuthActor, swarmId: string, taskId: string): Promise<SwarmTask> {
    const swarm = await this.requireSwarm(user, swarmId)
    return toTaskDto(await this.requireTask(swarm, taskId))
  }

  async getTaskPatch(user: AuthActor, swarmId: string, taskId: string): Promise<SwarmTaskPatch> {
    const swarm = await this.requireSwarm(user, swarmId)
    const task = await this.requireTask(swarm, taskId)
    return {
      taskId: task.id,
      status: task.status,
      diffStat: task.diffStat,
      patch: task.patch,
      patchTruncated: task.patchTruncated,
      bytes: Buffer.byteLength(task.patch ?? '', 'utf8'),
    }
  }

  async events(user: AuthActor, swarmId: string, query: SwarmEventsQuery): Promise<SwarmEventsResponse> {
    const swarm = await this.requireSwarm(user, swarmId)
    const types = parseEventTypes(query.types)
    const deadline = this.now() + query.waitMs
    let result: Awaited<ReturnType<SwarmStore['listEvents']>>
    for (;;) {
      result = await this.store.listEvents(swarm.id, {
        after: query.after,
        limit: query.limit,
        ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
        ...(types === undefined ? {} : { types }),
      })
      if (result.events.length > 0 || query.waitMs === 0 || this.now() >= deadline || this.closed) break
      await sleep(Math.min(250, Math.max(10, deadline - this.now())))
    }
    const events = result.events.map(toEventDto)
    const last = events[events.length - 1]
    return {
      events,
      nextCursor: last === undefined ? query.after : last.cursor,
      hasMore: result.hasMore,
    }
  }

  async steerTask(
    user: AuthActor,
    swarmId: string,
    taskId: string,
    body: SwarmTaskSteerBody,
  ): Promise<SwarmTaskSteerResponse> {
    const swarm = await this.requireSwarm(user, swarmId)
    const task = await this.requireTask(swarm, taskId)
    if (task.status !== 'running') {
      throw conflict(`Task ${taskId} is ${task.status}; only a running task can be steered.`)
    }
    if (task.sandboxId === null || task.conversationId === null) {
      throw conflict(`Task ${taskId} has no running worker to steer.`)
    }
    const steered = await this.agents.steer(actorFor(swarm), task.sandboxId, {
      conversationId: task.conversationId,
      prompt: body.prompt,
      ...(swarm.config.credentialProfile === null ? {} : { credentialProfile: swarm.config.credentialProfile }),
    })
    const now = this.now()
    await this.store.updateTask(swarm.id, task.id, {
      agentPromptId: steered.prompt.id,
      status: 'running',
      error: null,
      exitCode: null,
      summary: null,
      finishedAt: null,
      updatedAt: now,
    })
    await this.emit(
      swarm.id,
      'task',
      task.id,
      {
        status: 'running',
        steered: true,
        promptId: steered.prompt.id,
        interruptedPromptId: steered.interruptedPromptId,
      },
      now,
    )
    return {
      taskId: task.id,
      interruptedPromptId: steered.interruptedPromptId,
      prompt: {
        id: steered.prompt.id,
        conversationId: steered.prompt.conversationId,
        status: steered.prompt.status,
      },
    }
  }

  async interruptTask(
    user: AuthActor,
    swarmId: string,
    taskId: string,
  ): Promise<AgentInterruptResponse> {
    const swarm = await this.requireSwarm(user, swarmId)
    const task = await this.requireTask(swarm, taskId)
    if (task.sandboxId === null || task.conversationId === null || !isActiveTaskStatus(task.status)) {
      throw conflict(`Task ${taskId} has no active worker to interrupt.`)
    }
    const result = await this.agents.interrupt(actorFor(swarm), task.sandboxId, {
      conversationId: task.conversationId,
    })
    await this.emit(
      swarm.id,
      'task',
      task.id,
      { status: 'interrupting', conversationId: task.conversationId, interrupted: result.interrupted },
      this.now(),
    )
    return result
  }

  /**
   * Collect patches for completed tasks (already collected patches are kept)
   * and, when integration is enabled, merge into the base sandbox and verify.
   */
  async collect(user: AuthActor, swarmId: string): Promise<SwarmDetail> {
    const swarm = await this.requireSwarm(user, swarmId)
    const actor = actorFor(swarm)
    let tasks = await this.store.listTasks(swarm.id)
    for (const task of tasks) {
      if (task.status !== 'completed' || task.sandboxId === null) continue
      if (task.patch !== null && !task.patchTruncated) continue
      const collected = await this.collectTaskPatch(actor, task)
      if (collected.diffStat === null && collected.patch === null) continue
      const now = this.now()
      await this.store.updateTask(swarm.id, task.id, { ...collected, updatedAt: now })
      await this.emit(
        swarm.id,
        'task',
        task.id,
        {
          patchCollected: true,
          diffStat: collected.diffStat,
          patchBytes: Buffer.byteLength(collected.patch ?? '', 'utf8'),
          patchTruncated: collected.patchTruncated,
        },
        now,
      )
    }
    tasks = await this.store.listTasks(swarm.id)
    const integration = normalizeIntegration(swarm.config.integration)
    if (
      integration !== null &&
      integration.enabled &&
      swarm.status !== 'cancelled' &&
      swarm.status !== 'integrating' &&
      swarm.integrationResult === null &&
      tasks.every((task) => isTerminalTaskStatus(task.status)) &&
      !this.closed
    ) {
      await this.runIntegration(swarm, tasks, integration)
      const refreshed = await this.store.getSwarm(swarm.id)
      if (refreshed !== null) return this.detailFor(refreshed)
    }
    return this.detailFor(swarm)
  }

  async cancel(user: AuthActor, swarmId: string, body: SwarmCancelBody): Promise<SwarmDetail> {
    const swarm = await this.requireSwarm(user, swarmId)
    if (isTerminalSwarmStatus(swarm.status)) {
      if (body.killSandboxes) await this.killSwarmSandboxes(swarm)
      const refreshed = await this.store.getSwarm(swarm.id)
      return this.detailFor(refreshed ?? swarm)
    }
    const actor = actorFor(swarm)
    const tasks = await this.store.listTasks(swarm.id)
    const now = this.now()
    for (const task of tasks) {
      if (!isTerminalTaskStatus(task.status)) {
        if (isActiveTaskStatus(task.status) && task.sandboxId !== null && task.conversationId !== null) {
          try {
            await this.agents.interrupt(actor, task.sandboxId, { conversationId: task.conversationId })
          } catch (error) {
            this.log.debug({ err: error, taskId: task.id }, 'swarm cancel: interrupt failed')
          }
        }
        await this.store.updateTask(swarm.id, task.id, {
          status: 'cancelled',
          error: 'Swarm cancelled.',
          finishedAt: now,
          updatedAt: now,
        })
        await this.emit(swarm.id, 'task', task.id, { status: 'cancelled' }, now)
      }
      if (body.killSandboxes && task.sandboxId !== null) {
        await this.cleanupSandbox(actor, task.sandboxId, task.forkSnapshotId)
      }
    }
    const updated = await this.store.updateSwarm(swarm.id, {
      status: 'cancelled',
      error: 'Swarm cancelled.',
      finishedAt: now,
      updatedAt: now,
    })
    await this.emit(swarm.id, 'swarm', null, { status: 'cancelled' }, now)
    return this.detailFor(updated ?? swarm)
  }

  /** Cancel (killing workers) and delete the swarm row and its event log. */
  async purge(user: AuthActor, swarmId: string): Promise<void> {
    const swarm = await this.requireSwarm(user, swarmId)
    if (!isTerminalSwarmStatus(swarm.status)) {
      await this.cancel(user, swarmId, { killSandboxes: true })
    } else {
      await this.killSwarmSandboxes(swarm)
    }
    await this.store.deleteSwarm(swarm.id)
  }

  // ── Runner internals ─────────────────────────────────────────────────────

  private async requireSwarm(user: AuthActor, swarmId: string): Promise<SwarmRecord> {
    const swarm = await this.store.getSwarmForSubject(subjectOf(user), swarmId)
    if (swarm === null) throw notFound(`Swarm ${swarmId} was not found.`)
    if (this.projects !== undefined && !(await this.projects.canAccessResource(user, swarm))) {
      throw notFound(`Swarm ${swarmId} was not found.`)
    }
    return swarm
  }

  private async requireTask(swarm: SwarmRecord, taskId: string): Promise<SwarmTaskRecord> {
    const task = await this.store.getTask(swarm.id, taskId)
    if (task === null) throw notFound(`Task ${taskId} was not found in swarm ${swarm.id}.`)
    return task
  }

  private async detailFor(swarm: SwarmRecord): Promise<SwarmDetail> {
    const tasks = await this.store.listTasks(swarm.id)
    return { swarm: toSwarmDto(swarm, tasks), tasks: tasks.map(toTaskDto) }
  }

  private async emit(
    swarmId: string,
    type: SwarmEventType,
    taskId: string | null,
    data: Record<string, unknown>,
    at = this.now(),
  ): Promise<void> {
    try {
      await this.store.appendEvent({ swarmId, taskId, type, at, data })
    } catch (error) {
      this.log.warn({ err: error, swarmId, type }, 'failed to append swarm event')
    }
  }

  private async killSwarmSandboxes(swarm: SwarmRecord): Promise<void> {
    const actor = actorFor(swarm)
    const tasks = await this.store.listTasks(swarm.id)
    for (const task of tasks) {
      if (task.sandboxId !== null) await this.cleanupSandbox(actor, task.sandboxId, task.forkSnapshotId)
    }
  }

  private async cleanupSandbox(
    actor: AuthActor,
    sandboxId: string,
    forkSnapshotId: string | null,
  ): Promise<void> {
    try {
      await this.sandboxes.killSandbox(actor, sandboxId)
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 404)) {
        this.log.warn({ err: error, sandboxId }, 'failed to kill swarm worker sandbox')
      }
    }
    if (forkSnapshotId !== null) {
      try {
        await this.sandboxes.deleteSnapshot(actor, forkSnapshotId)
      } catch (error) {
        this.log.warn({ err: error, snapshotId: forkSnapshotId }, 'failed to delete swarm fork snapshot')
      }
    }
  }

  private async processSwarm(swarm: SwarmRecord): Promise<void> {
    if (swarm.status === 'cancelled') return
    if (swarm.status === 'integrating') {
      // Either an integration step is already running in this process, or a
      // previous process died mid-integration. Tasks are all terminal at this
      // point; re-run the integration step (patch application is idempotent).
      if (this.integrationInFlight.has(swarm.id)) return
      const existing = await this.store.listTasks(swarm.id)
      if (!existing.every((task) => isTerminalTaskStatus(task.status))) return
      const integration = normalizeIntegration(swarm.config.integration)
      if (integration === null || !integration.enabled) {
        await this.finalize(swarm, existing)
      } else if (swarm.integrationResult === null) {
        await this.runIntegration(swarm, existing, integration)
      }
      return
    }
    if (isTerminalSwarmStatus(swarm.status)) return
    const actor = actorFor(swarm)
    let tasks = await this.store.listTasks(swarm.id)

    // Recover workers that were mid-provisioning when a previous process died.
    for (const task of tasks) {
      if (task.status === 'provisioning' && !this.activeStarts.has(task.id)) {
        if (task.sandboxId !== null) await this.cleanupSandbox(actor, task.sandboxId, task.forkSnapshotId)
        const now = this.now()
        await this.store.updateTask(swarm.id, task.id, {
          status: 'queued',
          sandboxId: null,
          forkSnapshotId: null,
          startedAt: null,
          updatedAt: now,
        })
        await this.emit(swarm.id, 'task', task.id, { status: 'queued', recovered: true }, now)
      }
    }
    tasks = await this.store.listTasks(swarm.id)

    // A running worker missing its sandbox/prompt/conversation can never progress.
    for (const task of tasks) {
      if (
        task.status === 'running' &&
        (task.sandboxId === null || task.conversationId === null || task.agentPromptId === null)
      ) {
        const now = this.now()
        const message = 'Worker state was lost before the prompt started.'
        await this.store.updateTask(swarm.id, task.id, {
          status: 'failed',
          error: message,
          finishedAt: now,
          updatedAt: now,
        })
        await this.emit(swarm.id, 'task', task.id, { status: 'failed', error: message }, now)
        await this.emit(swarm.id, 'error', task.id, { stage: 'recover', message }, now)
      }
    }
    tasks = await this.store.listTasks(swarm.id)

    // Start queued tasks up to the concurrency limit.
    const activeIds = new Set<string>()
    for (const task of tasks) if (isActiveTaskStatus(task.status)) activeIds.add(task.id)
    for (const id of this.activeStarts) activeIds.add(id)
    let slots = Math.max(0, swarm.config.concurrency - activeIds.size)
    if (slots > 0) {
      const now = this.now()
      for (const task of tasks) {
        if (slots <= 0 || this.closed) break
        if (task.status !== 'queued') continue
        if (this.activeStarts.has(task.id)) continue
        if ((this.retryAt.get(task.id) ?? 0) > now) continue
        this.activeStarts.add(task.id)
        slots -= 1
        const running = this.startTask(swarm, task)
        this.pendingStarts.add(running)
        void running
          .catch((error) => {
            this.log.error({ err: error, swarmId: swarm.id, taskId: task.id }, 'swarm task start crashed')
          })
          .finally(() => {
            this.activeStarts.delete(task.id)
            this.pendingStarts.delete(running)
          })
      }
    }

    // Poll running workers.
    for (const task of tasks) {
      if (task.status !== 'running') continue
      if (this.inFlightPolls.has(task.id) || this.closed) continue
      this.inFlightPolls.add(task.id)
      const polling = this.pollTask(swarm, task)
      this.pendingPolls.add(polling)
      void polling
        .catch((error) => {
          this.log.warn({ err: error, swarmId: swarm.id, taskId: task.id }, 'swarm task poll failed')
        })
        .finally(() => {
          this.inFlightPolls.delete(task.id)
          this.pendingPolls.delete(polling)
        })
    }

    // Refresh task state and advance the swarm status.
    tasks = await this.store.listTasks(swarm.id)
    let current = (await this.store.getSwarm(swarm.id)) ?? swarm
    if (current.status === 'cancelled' || current.status === 'integrating') return
    const now = this.now()
    const anyProvisioning = tasks.some((task) => task.status === 'provisioning') || this.activeStarts.size > 0
    const anyRunning = tasks.some((task) => task.status === 'running')
    let nextStatus: SwarmStatus | null = null
    if (current.status === 'queued' && (anyProvisioning || anyRunning)) {
      nextStatus = anyRunning ? 'running' : 'provisioning'
    } else if (current.status === 'provisioning' && anyRunning) {
      nextStatus = 'running'
    }
    if (nextStatus !== null) {
      const updated = await this.store.updateSwarm(current.id, {
        status: nextStatus,
        ...(current.startedAt === null ? { startedAt: now } : {}),
        updatedAt: now,
      })
      if (updated !== null) current = updated
      await this.emit(current.id, 'swarm', null, { status: nextStatus }, now)
    }

    if (!tasks.every((task) => isTerminalTaskStatus(task.status))) return
    const integration = normalizeIntegration(current.config.integration)
    if (integration !== null && integration.enabled && current.integrationResult === null) {
      await this.runIntegration(current, tasks, integration)
    } else {
      await this.finalize(current, tasks)
    }
  }

  private async startTask(swarm: SwarmRecord, initial: SwarmTaskRecord): Promise<void> {
    const actor = actorFor(swarm)
    let task = initial
    const startedAt = this.now()
    try {
      const provisioning = await this.store.updateTask(swarm.id, task.id, {
        status: 'provisioning',
        startedAt,
        error: null,
        updatedAt: startedAt,
      })
      if (provisioning !== null) task = provisioning
      await this.emit(swarm.id, 'task', task.id, { status: 'provisioning' }, startedAt)

      const before = await this.store.getSwarm(swarm.id)
      if (before === null || before.status === 'cancelled') {
        await this.markTaskCancelled(swarm, task)
        return
      }

      let sandboxId = task.sandboxId
      let forkSnapshotId = task.forkSnapshotId
      if (sandboxId === null) {
        const metadata: Record<string, string> = {
          ...swarm.config.metadata,
          agent_swarm_id: swarm.id,
          agent_swarm_task: task.id,
          agent_swarm_task_index: String(task.index),
        }
        if (swarm.mode === 'fork') {
          if (swarm.sourceSandboxId === null) throw new Error('Swarm is missing its source sandbox.')
          // A source sandbox with autoPause can fall asleep between tasks; a fork
          // requires a running MicroVM, so wake it before snapshotting.
          const source = await this.sandboxes.getSandbox(actor, swarm.sourceSandboxId)
          if (source.state === 'paused') {
            await this.sandboxes.resume(actor, swarm.sourceSandboxId, {})
          } else if (source.state === 'pausing') {
            throw conflict('The source sandbox is being paused; retry shortly.')
          }
          const forked = await this.sandboxes.forkSandbox(actor, swarm.sourceSandboxId, {
            timeoutSeconds: swarm.config.timeoutSeconds,
            metadata,
            snapshotName: `swarm-${swarm.id}-${task.id}`.slice(0, 128),
          })
          sandboxId = forked.sandboxId
          forkSnapshotId = forked.forkedFrom.snapshotId
        } else {
          if (swarm.template === null) throw new Error('Swarm is missing its template.')
          const created = await this.sandboxes.createSandbox(actor, {
            template: swarm.template,
            timeoutSeconds: swarm.config.timeoutSeconds,
            exposure: 'restricted',
            metadata,
            ...(swarm.projectId === null ? {} : { projectId: swarm.projectId }),
          })
          sandboxId = created.sandboxId
        }
        const assigned = await this.store.updateTask(swarm.id, task.id, {
          sandboxId,
          forkSnapshotId,
          updatedAt: this.now(),
        })
        if (assigned !== null) task = assigned
      }

      const afterProvision = await this.store.getSwarm(swarm.id)
      if (afterProvision === null || afterProvision.status === 'cancelled') {
        await this.markTaskCancelled(swarm, task)
        return
      }

      if (swarm.config.setupCommand !== null && swarm.config.setupCommand.trim().length > 0) {
        const setupTimeoutMs = Math.min(600_000, Math.max(60_000, swarm.config.timeoutSeconds * 1000))
        const setup = await this.sandboxes.runCommand(actor, sandboxId, {
          command: swarm.config.setupCommand,
          cwd: task.cwd,
          timeoutMs: setupTimeoutMs,
          background: false,
          stdin: false,
        })
        if (setup.exitCode !== 0) {
          const detail = tail((setup.stderr || setup.stdout || '').trim(), 1000)
          throw new Error(
            `Setup command exited ${setup.exitCode}${detail.length > 0 ? `: ${detail}` : ''}`,
          )
        }
      }

      const beforePrompt = await this.store.getSwarm(swarm.id)
      if (beforePrompt === null || beforePrompt.status === 'cancelled') {
        await this.markTaskCancelled(swarm, task)
        return
      }

      const harness: AgentHarness | undefined = task.harness ?? swarm.config.harness ?? undefined
      const model = task.model ?? swarm.config.model ?? undefined
      const timeoutSeconds = Math.min(
        task.timeoutSeconds ?? swarm.config.promptTimeoutSeconds,
        swarm.config.promptTimeoutSeconds,
      )
      const env: Record<string, string> = { ...swarm.env, ...task.env }
      const promptText =
        swarm.config.promptPrefix !== null && swarm.config.promptPrefix.length > 0
          ? `${swarm.config.promptPrefix}\n\n${task.prompt}`
          : task.prompt
      const promptBody: AgentPromptBody = {
        prompt: promptText,
        cwd: task.cwd,
        newConversation: true,
        timeoutSeconds,
        title: task.title,
        ...(harness === undefined ? {} : { harness }),
        ...(model === undefined ? {} : { model }),
        ...(Object.keys(env).length === 0 ? {} : { env }),
        ...(swarm.config.credentialProfile === null
          ? {}
          : { credentialProfile: swarm.config.credentialProfile }),
        idempotencyKey: `swarm-${task.id}`,
      }
      const prompt = await this.agents.prompt(actor, sandboxId, promptBody)
      const afterPrompt = await this.store.getSwarm(swarm.id)
      if (afterPrompt === null || afterPrompt.status === 'cancelled') {
        try {
          await this.agents.interrupt(actor, sandboxId, { conversationId: prompt.conversationId })
        } catch (error) {
          this.log.debug({ err: error, taskId: task.id }, 'swarm cancel: interrupt after prompt failed')
        }
        await this.markTaskCancelled(swarm, task)
        return
      }
      const now = this.now()
      await this.store.updateTask(swarm.id, task.id, {
        status: 'running',
        agentPromptId: prompt.id,
        conversationId: prompt.conversationId,
        harness: prompt.harness,
        model: prompt.model,
        error: null,
        updatedAt: now,
      })
      this.attempts.delete(task.id)
      this.retryAt.delete(task.id)
      await this.emit(
        swarm.id,
        'task',
        task.id,
        {
          status: 'running',
          promptId: prompt.id,
          conversationId: prompt.conversationId,
          harness: prompt.harness,
          sandboxId,
        },
        now,
      )
    } catch (error) {
      const message = errorMessage(error)
      const attempts = (this.attempts.get(task.id) ?? 0) + 1
      const transient = isTransientStartError(error)
      const latest = await this.store.getTask(swarm.id, task.id)
      const sandboxId = latest?.sandboxId ?? task.sandboxId
      const forkSnapshotId = latest?.forkSnapshotId ?? task.forkSnapshotId
      if (sandboxId !== null) await this.cleanupSandbox(actor, sandboxId, forkSnapshotId)
      const now = this.now()
      if (transient && attempts <= MAX_START_ATTEMPTS && !this.closed) {
        this.attempts.set(task.id, attempts)
        this.retryAt.set(task.id, now + attempts * 2_000)
        await this.store.updateTask(swarm.id, task.id, {
          status: 'queued',
          sandboxId: null,
          forkSnapshotId: null,
          error: message,
          startedAt: null,
          updatedAt: now,
        })
        await this.emit(swarm.id, 'task', task.id, { status: 'queued', retry: attempts, error: message }, now)
        return
      }
      await this.store.updateTask(swarm.id, task.id, {
        status: 'failed',
        error: message,
        sandboxId: null,
        forkSnapshotId: null,
        finishedAt: now,
        updatedAt: now,
      })
      await this.emit(swarm.id, 'task', task.id, { status: 'failed', error: message, sandboxId }, now)
      await this.emit(swarm.id, 'error', task.id, { stage: 'start', message }, now)
    }
  }

  private async markTaskCancelled(swarm: SwarmRecord, task: SwarmTaskRecord): Promise<void> {
    const latest = await this.store.getTask(swarm.id, task.id)
    const sandboxId = latest?.sandboxId ?? task.sandboxId
    const forkSnapshotId = latest?.forkSnapshotId ?? task.forkSnapshotId
    if (sandboxId !== null) await this.cleanupSandbox(actorFor(swarm), sandboxId, forkSnapshotId)
    const now = this.now()
    await this.store.updateTask(swarm.id, task.id, {
      status: 'cancelled',
      error: 'Swarm cancelled.',
      sandboxId: null,
      forkSnapshotId: null,
      finishedAt: now,
      updatedAt: now,
    })
    await this.emit(swarm.id, 'task', task.id, { status: 'cancelled' }, now)
  }

  private async pollTask(swarm: SwarmRecord, task: SwarmTaskRecord): Promise<void> {
    const actor = actorFor(swarm)
    const sandboxId = task.sandboxId
    const conversationId = task.conversationId
    const promptId = task.agentPromptId
    if (sandboxId === null || conversationId === null || promptId === null) return

    let cursor = task.eventCursor
    let terminalSeen = false
    try {
      for (let page = 0; page < EVENT_POLL_MAX_PAGES_PER_TICK; page += 1) {
        const response = await this.agents.events(actor, sandboxId, {
          conversationId,
          after: cursor,
          limit: EVENT_POLL_PAGE_LIMIT,
          waitMs: 0,
        })
        for (const event of response.events) {
          if (event.cursor > cursor) cursor = event.cursor
          await this.emit(swarm.id, 'agent', task.id, { ...event }, this.now())
          if (
            event.promptId === promptId &&
            (event.type === 'turn_end' ||
              (event.type === 'prompt' && isTerminalPromptStatus(event.status)))
          ) {
            terminalSeen = true
          }
        }
        if (!response.hasMore || terminalSeen) break
      }
    } catch (error) {
      if (error instanceof AppError && [400, 404, 409].includes(error.statusCode)) {
        await this.failRunningTask(swarm, task, `Worker is no longer available: ${error.message}`)
        return
      }
      throw error
    }

    if (cursor !== task.eventCursor) {
      const updated = await this.store.updateTask(swarm.id, task.id, {
        eventCursor: cursor,
        updatedAt: this.now(),
      })
      if (updated !== null) task = updated
    }
    if (!terminalSeen) return

    let prompt: AgentPrompt
    try {
      prompt = await this.agents.getPrompt(actor, sandboxId, promptId)
    } catch (error) {
      if (error instanceof AppError && [400, 404, 409].includes(error.statusCode)) {
        await this.failRunningTask(swarm, task, `Worker prompt is no longer available: ${error.message}`)
        return
      }
      throw error
    }
    if (!isTerminalPromptStatus(prompt.status)) return
    await this.settleTask(swarm, task, prompt)
  }

  private async settleTask(
    swarm: SwarmRecord,
    task: SwarmTaskRecord,
    prompt: AgentPrompt,
  ): Promise<void> {
    const actor = actorFor(swarm)
    const now = this.now()
    const status: SwarmTaskStatus =
      prompt.status === 'completed'
        ? 'completed'
        : prompt.status === 'failed'
          ? 'failed'
          : prompt.status === 'interrupted'
            ? 'interrupted'
            : 'cancelled'
    let patch: { diffStat: string | null; patch: string | null; patchTruncated: boolean } | null = null
    if (status === 'completed' && task.sandboxId !== null && this.shouldCollectPatches(swarm)) {
      patch = await this.collectTaskPatch(actor, task)
    }
    const summary = prompt.summary !== null && prompt.summary.length > 0 ? prompt.summary : null
    const error =
      prompt.error ?? (status === 'failed' ? `Agent turn exited with status ${prompt.status}.` : null)
    await this.store.updateTask(swarm.id, task.id, {
      status,
      summary,
      error,
      exitCode: prompt.exitCode,
      ...(patch === null ? {} : patch),
      finishedAt: now,
      updatedAt: now,
    })
    await this.emit(
      swarm.id,
      'task',
      task.id,
      {
        status,
        summary: summary === null ? null : tail(summary, 500),
        error,
        exitCode: prompt.exitCode,
        diffStat: patch?.diffStat ?? task.diffStat,
        patchBytes: Buffer.byteLength(patch?.patch ?? task.patch ?? '', 'utf8'),
        patchTruncated: patch?.patchTruncated ?? task.patchTruncated,
      },
      now,
    )
    if (status === 'failed') {
      await this.emit(swarm.id, 'error', task.id, { stage: 'agent', message: error ?? 'Agent turn failed.' }, now)
    }
    if (swarm.autoCleanup && task.sandboxId !== null) {
      await this.cleanupSandbox(actor, task.sandboxId, task.forkSnapshotId)
    }
  }

  private async failRunningTask(swarm: SwarmRecord, task: SwarmTaskRecord, message: string): Promise<void> {
    const actor = actorFor(swarm)
    if (task.sandboxId !== null) await this.cleanupSandbox(actor, task.sandboxId, task.forkSnapshotId)
    const now = this.now()
    await this.store.updateTask(swarm.id, task.id, {
      status: 'failed',
      error: message,
      finishedAt: now,
      updatedAt: now,
    })
    await this.emit(swarm.id, 'task', task.id, { status: 'failed', error: message }, now)
    await this.emit(swarm.id, 'error', task.id, { stage: 'poll', message }, now)
  }

  private shouldCollectPatches(swarm: SwarmRecord): boolean {
    const integration = normalizeIntegration(swarm.config.integration)
    if (integration === null) return true
    return integration.collectPatches
  }

  private async collectTaskPatch(
    actor: AuthActor,
    task: SwarmTaskRecord,
  ): Promise<{ diffStat: string | null; patch: string | null; patchTruncated: boolean }> {
    const empty = { diffStat: null, patch: null, patchTruncated: false }
    if (task.sandboxId === null) return empty
    const sandboxId = task.sandboxId
    const cwd = shellQuote(task.cwd)
    try {
      const probe = await this.sandboxes.runCommand(actor, sandboxId, {
        command: `git -C ${cwd} rev-parse --is-inside-work-tree`,
        timeoutMs: 15_000,
        background: false,
        stdin: false,
      })
      if (probe.exitCode !== 0) return empty
      const staged = await this.sandboxes.runCommand(actor, sandboxId, {
        command: `git -C ${cwd} add -A`,
        timeoutMs: 30_000,
        background: false,
        stdin: false,
      })
      if (staged.exitCode !== 0) return empty
      const stat = await this.sandboxes.runCommand(actor, sandboxId, {
        command: `git -C ${cwd} diff --cached --stat`,
        timeoutMs: 30_000,
        background: false,
        stdin: false,
      })
      const diffStat =
        stat.exitCode === 0 && stat.stdout.trim().length > 0 ? stat.stdout.trim().slice(0, 4000) : null
      const diff = await this.sandboxes.runCommand(actor, sandboxId, {
        command: `git -C ${cwd} diff --cached --binary`,
        timeoutMs: 60_000,
        background: false,
        stdin: false,
      })
      if (diff.exitCode !== 0 || diff.stdout.length === 0) {
        return { diffStat, patch: null, patchTruncated: false }
      }
      const bytes = Buffer.from(diff.stdout, 'utf8')
      if (bytes.byteLength > this.patchMaxBytes) {
        return {
          diffStat,
          patch: bytes.subarray(0, this.patchMaxBytes).toString('utf8'),
          patchTruncated: true,
        }
      }
      return { diffStat, patch: diff.stdout, patchTruncated: false }
    } catch (error) {
      this.log.warn({ err: error, taskId: task.id }, 'failed to collect swarm task patch')
      return empty
    }
  }

  private async finalize(swarm: SwarmRecord, tasks: SwarmTaskRecord[]): Promise<void> {
    if (swarm.status === 'cancelled') return
    const completed = tasks.filter((task) => task.status === 'completed').length
    const failed = tasks.filter((task) => task.status === 'failed').length
    const interrupted = tasks.filter((task) => task.status === 'interrupted').length
    const cancelled = tasks.filter((task) => task.status === 'cancelled').length
    const status: SwarmStatus = completed > 0 ? 'completed' : 'failed'
    const error = completed > 0 ? null : 'No swarm task completed successfully.'
    const now = this.now()
    await this.store.updateSwarm(swarm.id, {
      status,
      error,
      finishedAt: now,
      updatedAt: now,
    })
    await this.emit(
      swarm.id,
      'swarm',
      null,
      { status, completed, failed, interrupted, cancelled, taskCount: tasks.length },
      now,
    )
    if (error !== null) await this.emit(swarm.id, 'error', null, { stage: 'finalize', message: error }, now)
  }

  private async runIntegration(
    swarm: SwarmRecord,
    tasks: SwarmTaskRecord[],
    integration: SwarmIntegrationConfig,
  ): Promise<void> {
    if (this.integrationInFlight.has(swarm.id)) return
    this.integrationInFlight.add(swarm.id)
    try {
      await this.executeIntegration(swarm, tasks, integration)
    } finally {
      this.integrationInFlight.delete(swarm.id)
    }
  }

  private async executeIntegration(
    swarm: SwarmRecord,
    tasks: SwarmTaskRecord[],
    integration: SwarmIntegrationConfig,
  ): Promise<void> {
    const actor = actorFor(swarm)
    let startedAt = this.now()
    const integrating = await this.store.updateSwarm(swarm.id, {
      status: 'integrating',
      updatedAt: startedAt,
    })
    if (integrating !== null) {
      swarm = integrating
      startedAt = this.now()
    }
    await this.emit(swarm.id, 'swarm', null, { status: 'integrating' }, startedAt)
    let baseSandboxId: string | null = null
    let baseSource: 'provided' | 'source' | 'created' | null = null
    try {
      if (integration.baseSandboxId !== undefined) {
        const base = await this.sandboxes.getSandbox(actor, integration.baseSandboxId)
        if (base.state === 'paused') await this.sandboxes.resume(actor, integration.baseSandboxId, {})
        baseSandboxId = integration.baseSandboxId
        baseSource = 'provided'
      } else if (swarm.mode === 'fork' && swarm.sourceSandboxId !== null) {
        const base = await this.sandboxes.getSandbox(actor, swarm.sourceSandboxId)
        if (base.state === 'paused') await this.sandboxes.resume(actor, swarm.sourceSandboxId, {})
        baseSandboxId = swarm.sourceSandboxId
        baseSource = 'source'
      } else {
        const template = integration.template ?? swarm.template ?? this.defaultTemplate
        const created = await this.sandboxes.createSandbox(actor, {
          template,
          timeoutSeconds: swarm.config.timeoutSeconds,
          exposure: 'restricted',
          metadata: {
            ...swarm.config.metadata,
            agent_swarm_id: swarm.id,
            agent_swarm_role: 'integration',
          },
          ...(swarm.projectId === null ? {} : { projectId: swarm.projectId }),
        })
        baseSandboxId = created.sandboxId
        baseSource = 'created'
      }
      const cwd = integration.cwd ?? swarm.config.cwd
      const applied: SwarmIntegrationResult['applied'] = []
      const skipped: SwarmIntegrationResult['skipped'] = []
      for (const task of tasks) {
        if (task.status !== 'completed') {
          skipped.push({ taskId: task.id, reason: `task_${task.status}` })
          continue
        }
        if (!integration.applyPatches) {
          skipped.push({ taskId: task.id, reason: 'apply_disabled' })
          continue
        }
        if (task.patch === null || task.patch.length === 0) {
          skipped.push({ taskId: task.id, reason: task.patchTruncated ? 'patch_truncated' : 'no_changes' })
          continue
        }
        if (task.patchTruncated) {
          skipped.push({ taskId: task.id, reason: 'patch_truncated' })
          continue
        }
        const patchPath = `/tmp/corevelos-swarm-${task.id}.patch`
        let ok = false
        let error: string | null = null
        try {
          await this.sandboxes.writeFile(actor, baseSandboxId, { path: patchPath, content: task.patch })
          const quotedCwd = shellQuote(cwd)
          const quotedPatch = shellQuote(patchPath)
          const result = await this.sandboxes.runCommand(actor, baseSandboxId, {
            command: `git -C ${quotedCwd} apply --3way --whitespace=nowarn ${quotedPatch}`,
            timeoutMs: 120_000,
            background: false,
            stdin: false,
          })
          ok = result.exitCode === 0
          if (!ok) {
            // An integration retried after a crash may encounter patches that
            // were already merged in an earlier attempt; treat that as applied.
            const already = await this.sandboxes.runCommand(actor, baseSandboxId, {
              command: `git -C ${quotedCwd} apply --reverse --check ${quotedPatch}`,
              timeoutMs: 30_000,
              background: false,
              stdin: false,
            })
            if (already.exitCode === 0) {
              ok = true
            } else {
              error = tail(
                (result.stderr || result.stdout || `git apply exited ${result.exitCode}`).trim(),
                1000,
              )
            }
          }
        } catch (applyError) {
          error = errorMessage(applyError)
        }
        try {
          await this.sandboxes.runCommand(actor, baseSandboxId, {
            command: `rm -f ${shellQuote(patchPath)}`,
            timeoutMs: 10_000,
            background: false,
            stdin: false,
          })
        } catch {
          /* best effort cleanup */
        }
        applied.push({ taskId: task.id, ok, error })
        await this.emit(
          swarm.id,
          'integration',
          task.id,
          { action: 'apply_patch', taskId: task.id, ok, error },
          this.now(),
        )
      }

      let verify: SwarmIntegrationResult['verify'] = null
      if (integration.verifyCommand !== undefined && integration.verifyCommand.trim().length > 0) {
        const result = await this.sandboxes.runCommand(actor, baseSandboxId, {
          command: integration.verifyCommand,
          cwd,
          timeoutMs: 600_000,
          background: false,
          stdin: false,
        })
        verify = {
          ran: true,
          exitCode: result.exitCode,
          stdout: tail(result.stdout, 8000),
          stderr: tail(result.stderr, 8000),
        }
        await this.emit(
          swarm.id,
          'integration',
          null,
          {
            action: 'verify',
            exitCode: result.exitCode,
            stdout: verify.stdout,
            stderr: verify.stderr,
          },
          this.now(),
        )
      }

      const previewPort = integration.previewPort ?? null
      const previewPath =
        previewPort === null
          ? null
          : `${this.previewBasePath}/${encodeURIComponent(baseSandboxId)}/${previewPort}/`
      const finishedAt = this.now()
      const integrationResult: SwarmIntegrationResult = {
        sandboxId: baseSandboxId,
        baseSource,
        cwd,
        applied,
        skipped,
        verify,
        previewPort,
        previewPath,
        startedAt: iso(startedAt),
        finishedAt: iso(finishedAt),
      }
      if (baseSource === 'created' && !integration.keepBase) {
        await this.cleanupSandbox(actor, baseSandboxId, null)
      }
      const failedApplies = applied.filter((entry) => !entry.ok).length
      const verifyFailed = verify !== null && verify.exitCode !== 0
      const status: SwarmStatus = failedApplies === 0 && !verifyFailed ? 'completed' : 'failed'
      const error =
        status === 'failed'
          ? integrationFailureMessage(failedApplies, verifyFailed, verify)
          : null
      await this.store.updateSwarm(swarm.id, {
        status,
        integrationResult,
        error,
        finishedAt,
        updatedAt: finishedAt,
      })
      await this.emit(
        swarm.id,
        'integration',
        null,
        {
          action: 'complete',
          sandboxId: baseSandboxId,
          baseSource,
          applied: applied.length - failedApplies,
          failedApplies,
          skipped: skipped.length,
          verifyExitCode: verify?.exitCode ?? null,
          previewPath,
        },
        finishedAt,
      )
      await this.emit(
        swarm.id,
        'swarm',
        null,
        { status, ...(error === null ? {} : { error }) },
        finishedAt,
      )
    } catch (error) {
      const message = errorMessage(error)
      if (baseSource === 'created' && baseSandboxId !== null && !integration.keepBase) {
        await this.cleanupSandbox(actor, baseSandboxId, null)
      }
      const failedAt = this.now()
      const fullError = `Integration failed: ${message}`
      await this.store.updateSwarm(swarm.id, {
        status: 'failed',
        error: fullError,
        finishedAt: failedAt,
        updatedAt: failedAt,
      })
      await this.emit(swarm.id, 'error', null, { stage: 'integration', message }, failedAt)
      await this.emit(swarm.id, 'swarm', null, { status: 'failed', error: fullError }, failedAt)
    }
  }
}

function defaultSwarmName(taskCount: number): string {
  return `Swarm (${taskCount} ${taskCount === 1 ? 'task' : 'tasks'})`
}

function integrationFailureMessage(
  failedApplies: number,
  verifyFailed: boolean,
  verify: SwarmIntegrationResult['verify'],
): string {
  const parts: string[] = []
  if (failedApplies > 0) {
    parts.push(`${failedApplies} patch${failedApplies === 1 ? '' : 'es'} failed to apply`)
  }
  if (verifyFailed && verify !== null) {
    parts.push(`verify command exited ${verify.exitCode ?? 'unknown'}`)
  }
  return `Integration finished with errors: ${parts.join('; ')}.`
}

export { toTaskDto, toSwarmDto }

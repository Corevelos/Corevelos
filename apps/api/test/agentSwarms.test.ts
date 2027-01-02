/**
 * SwarmService orchestration tests against real PostgreSQL 17 with a fake
 * sandbox host and a fake AgentService gateway: template and fork fan-out,
 * concurrency limiting, patch collection, integration (apply/verify/preview),
 * autoCleanup, steering, interruption, cancellation, purge, idempotency and
 * failure handling.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { FastifyBaseLogger } from 'fastify'
import {
  CreateSwarmBodySchema,
  type AgentEventsQuery,
  type AgentEventsResponse,
  type AgentHarness,
  type AgentInterruptBody,
  type AgentInterruptResponse,
  type AgentPrompt,
  type AgentPromptBody,
  type AgentSteerBody,
  type AgentSteerResponse,
} from '@corevelos/contract'
import {
  AppError,
  PgSwarmStore,
  SwarmSecretCipher,
  SwarmService,
  type AuthActor,
  type CubeSandboxService,
  type SwarmAgentGateway,
} from '@corevelos/control-plane'

import { createOssSchemaDb } from '../src/migrate.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

const user: AuthActor = { sub: 'swarm-user', claims: {} }
const otherUser: AuthActor = { sub: 'swarm-other-user', claims: {} }

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  trace: () => {},
  child: () => silentLogger,
  level: 'silent',
  silent: () => {},
} as unknown as FastifyBaseLogger

interface FakeSandboxRecord {
  id: string
  kind: 'worker' | 'integration'
  template: string | null
  metadata: Record<string, string>
  forkSnapshotId: string | null
  alive: boolean
  files: Map<string, string>
  commands: string[]
}

class FakeSandboxHost {
  readonly sandboxes = new Map<string, FakeSandboxRecord>()
  readonly created: FakeSandboxRecord[] = []
  readonly resumeCalls: string[] = []
  readonly forkCalls: Array<{ sourceSandboxId: string; body: Record<string, any> }> = []
  readonly killedSandboxes: string[] = []
  readonly deletedSnapshots: string[] = []
  readonly writeCalls: Array<{ sandboxId: string; path: string; content: string }> = []
  readonly stateOverrides = new Map<string, 'running' | 'paused' | 'pausing'>()
  readonly failSetupTaskIndexes = new Set<string>()
  maxAliveWorkers = 0
  private sequence = 0

  private refreshMaxAlive(): void {
    let alive = 0
    for (const sandbox of this.sandboxes.values()) {
      if (sandbox.kind === 'worker' && sandbox.alive) alive += 1
    }
    if (alive > this.maxAliveWorkers) this.maxAliveWorkers = alive
  }

  getSandbox = async (_user: AuthActor, sandboxId: string) => {
    const state = this.stateOverrides.get(sandboxId) ?? 'running'
    return { sandboxId, state } as never
  }

  resume = async (_user: AuthActor, sandboxId: string) => {
    this.resumeCalls.push(sandboxId)
    this.stateOverrides.set(sandboxId, 'running')
    return { sandboxId, state: 'running' } as never
  }

  createSandbox = async (_user: AuthActor, body: Record<string, any>) => {
    const id = `sbx_${++this.sequence}`
    const kind = body.metadata?.agent_swarm_role === 'integration' ? 'integration' : 'worker'
    const record: FakeSandboxRecord = {
      id,
      kind,
      template: typeof body.template === 'string' ? body.template : null,
      metadata: (body.metadata ?? {}) as Record<string, string>,
      forkSnapshotId: null,
      alive: true,
      files: new Map(),
      commands: [],
    }
    this.sandboxes.set(id, record)
    this.created.push(record)
    if (kind === 'worker') this.refreshMaxAlive()
    return { sandboxId: id, state: 'running' } as never
  }

  forkSandbox = async (_user: AuthActor, sourceSandboxId: string, body: Record<string, any>) => {
    this.forkCalls.push({ sourceSandboxId, body })
    const id = `fork_${++this.sequence}`
    const snapshotId = `snap_${this.sequence}`
    const record: FakeSandboxRecord = {
      id,
      kind: 'worker',
      template: null,
      metadata: (body.metadata ?? {}) as Record<string, string>,
      forkSnapshotId: snapshotId,
      alive: true,
      files: new Map(),
      commands: [],
    }
    this.sandboxes.set(id, record)
    this.created.push(record)
    this.refreshMaxAlive()
    return {
      sandboxId: id,
      forkedFrom: { sandboxId: sourceSandboxId, snapshotId, createdAt: new Date().toISOString() },
    } as never
  }

  killSandbox = async (_user: AuthActor, sandboxId: string) => {
    this.killedSandboxes.push(sandboxId)
    const record = this.sandboxes.get(sandboxId)
    if (record !== undefined) record.alive = false
    this.refreshMaxAlive()
  }

  deleteSnapshot = async (_user: AuthActor, snapshotId: string) => {
    this.deletedSnapshots.push(snapshotId)
  }

  writeFile = async (_user: AuthActor, sandboxId: string, body: { path: string; content: string }) => {
    this.sandboxes.get(sandboxId)?.files.set(body.path, body.content)
    this.writeCalls.push({ sandboxId, path: body.path, content: body.content })
    return { path: body.path, name: 'patch', bytesWritten: Buffer.byteLength(body.content) } as never
  }

  runCommand = async (_user: AuthActor, sandboxId: string, body: { command: string; cwd?: string }) => {
    const record = this.sandboxes.get(sandboxId)
    const command = body.command
    record?.commands.push(command)
    const result = (stdout: string, stderr: string, exitCode: number) => ({
      stdout,
      stderr,
      exitCode,
      durationMs: 1,
    })
    if (command.includes('npm ci')) {
      const taskIndex = record?.metadata.agent_swarm_task_index
      if (taskIndex !== undefined && this.failSetupTaskIndexes.has(taskIndex)) {
        return result('', 'setup boom\n', 1) as never
      }
      return result('', '', 0) as never
    }
    if (command.includes('rev-parse --is-inside-work-tree')) return result('true\n', '', 0) as never
    if (command.includes('diff --cached --stat')) {
      return result(` file-${sandboxId}.ts | 2 ++\n`, '', 0) as never
    }
    if (command.includes('diff --cached --binary')) {
      return result(
        `diff --git a/${sandboxId}.ts b/${sandboxId}.ts\nnew file mode 100644\n--- /dev/null\n+++ b/${sandboxId}.ts\n@@ -0,0 +1,2 @@\n+change from ${sandboxId}\n`,
        '',
        0,
      ) as never
    }
    if (command.includes('git -C') && command.includes(' apply ')) return result('', '', 0) as never
    if (command === 'npm test') return result('all tests passed\n', '', 0) as never
    return result('', '', 0) as never
  }
}

interface FakePromptRecord {
  id: string
  conversationId: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted'
  harness: AgentHarness
  model: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  summary: string | null
  error: string | null
  exitCode: number | null
  promptText: string
  fail: boolean
}

interface FakeConversationRecord {
  id: string
  sandboxId: string
  harness: AgentHarness
  model: string | null
  activePromptId: string | null
  nextCursor: number
  events: Array<Record<string, unknown>>
}

class FakeAgentGateway {
  readonly promptCalls: Array<{ sandboxId: string; body: AgentPromptBody }> = []
  readonly steerCalls: Array<{ sandboxId: string; body: AgentSteerBody }> = []
  readonly interruptCalls: Array<{ sandboxId: string; body: AgentInterruptBody }> = []
  private readonly prompts = new Map<string, FakePromptRecord>()
  private readonly conversations = new Map<string, FakeConversationRecord>()
  private sequence = 0

  private nowIso(): string {
    return new Date().toISOString()
  }

  private dto(prompt: FakePromptRecord): AgentPrompt {
    return {
      id: prompt.id,
      conversationId: prompt.conversationId,
      status: prompt.status,
      harness: prompt.harness,
      model: prompt.model,
      createdAt: prompt.createdAt,
      startedAt: prompt.startedAt,
      finishedAt: prompt.finishedAt,
      summary: prompt.summary,
      error: prompt.error,
      exitCode: prompt.exitCode,
    }
  }

  private pushEvent(
    conversation: FakeConversationRecord,
    promptId: string,
    type: string,
    extra: Record<string, unknown>,
  ): void {
    conversation.events.push({
      cursor: conversation.nextCursor++,
      type,
      conversationId: conversation.id,
      promptId,
      at: this.nowIso(),
      ...extra,
    })
  }

  private createPrompt(
    conversation: FakeConversationRecord,
    promptText: string,
    harness: AgentHarness | undefined,
    model: string | undefined,
  ): FakePromptRecord {
    const id = `prm_${++this.sequence}`
    const prompt: FakePromptRecord = {
      id,
      conversationId: conversation.id,
      status: 'queued',
      harness: harness ?? conversation.harness,
      model: model ?? conversation.model,
      createdAt: this.nowIso(),
      startedAt: null,
      finishedAt: null,
      summary: null,
      error: null,
      exitCode: null,
      promptText,
      fail: promptText.includes('FAIL_ME'),
    }
    this.prompts.set(id, prompt)
    return prompt
  }

  private advance(conversation: FakeConversationRecord): void {
    if (conversation.activePromptId === null) return
    const prompt = this.prompts.get(conversation.activePromptId)
    if (prompt === undefined) return
    if (prompt.status === 'queued') {
      prompt.status = 'running'
      prompt.startedAt = this.nowIso()
      this.pushEvent(conversation, prompt.id, 'prompt', { status: 'running' })
      return
    }
    if (prompt.status !== 'running') return
    if (prompt.fail) {
      prompt.status = 'failed'
      prompt.error = 'agent failed'
      prompt.exitCode = 1
      prompt.finishedAt = this.nowIso()
      this.pushEvent(conversation, prompt.id, 'text', { text: 'partial output' })
      this.pushEvent(conversation, prompt.id, 'error', { error: 'agent failed' })
      this.pushEvent(conversation, prompt.id, 'prompt', { status: 'failed' })
      this.pushEvent(conversation, prompt.id, 'turn_end', {
        status: 'failed',
        error: 'agent failed',
        exitCode: 1,
      })
      return
    }
    prompt.status = 'completed'
    prompt.summary = `Done: ${prompt.promptText}`
    prompt.exitCode = 0
    prompt.finishedAt = this.nowIso()
    this.pushEvent(conversation, prompt.id, 'text', { text: prompt.summary })
    this.pushEvent(conversation, prompt.id, 'prompt', { status: 'completed' })
    this.pushEvent(conversation, prompt.id, 'turn_end', {
      status: 'completed',
      summary: prompt.summary,
      exitCode: 0,
    })
  }

  prompt = async (_user: AuthActor, sandboxId: string, body: AgentPromptBody): Promise<AgentPrompt> => {
    this.promptCalls.push({ sandboxId, body })
    let conversation =
      body.conversationId === undefined ? undefined : this.conversations.get(body.conversationId)
    if (conversation === undefined) {
      const id = `conv_${++this.sequence}`
      conversation = {
        id,
        sandboxId,
        harness: body.harness ?? 'claude',
        model: body.model ?? null,
        activePromptId: null,
        nextCursor: 0,
        events: [],
      }
      this.conversations.set(id, conversation)
    }
    const prompt = this.createPrompt(conversation, body.prompt, body.harness, body.model)
    conversation.activePromptId = prompt.id
    return this.dto(prompt)
  }

  events = async (
    _user: AuthActor,
    _sandboxId: string,
    query: AgentEventsQuery,
  ): Promise<AgentEventsResponse> => {
    const conversation =
      query.conversationId === undefined ? undefined : this.conversations.get(query.conversationId)
    if (conversation === undefined) {
      return { events: [], nextCursor: query.after, hasMore: false, active: null }
    }
    this.advance(conversation)
    const filtered = conversation.events.filter(
      (event) =>
        Number(event.cursor) > query.after &&
        (query.promptId === undefined || event.promptId === query.promptId),
    )
    const page = filtered.slice(0, query.limit)
    const activePrompt =
      conversation.activePromptId === null ? undefined : this.prompts.get(conversation.activePromptId)
    const active =
      activePrompt !== undefined && activePrompt.status === 'running'
        ? {
            promptId: activePrompt.id,
            conversationId: activePrompt.conversationId,
            status: activePrompt.status,
          }
        : null
    return {
      events: page as never,
      nextCursor: page.length > 0 ? Number(page[page.length - 1]?.cursor) : query.after,
      hasMore: filtered.length > query.limit,
      active,
    }
  }

  getPrompt = async (_user: AuthActor, _sandboxId: string, promptId: string): Promise<AgentPrompt> => {
    const prompt = this.prompts.get(promptId)
    if (prompt === undefined) throw new AppError(404, 'not_found', `prompt ${promptId} not found`)
    return this.dto(prompt)
  }

  steer = async (_user: AuthActor, sandboxId: string, body: AgentSteerBody): Promise<AgentSteerResponse> => {
    this.steerCalls.push({ sandboxId, body })
    const conversation = this.conversations.get(body.conversationId)
    if (conversation === undefined) throw new AppError(404, 'not_found', 'conversation not found')
    let interruptedPromptId: string | null = null
    if (conversation.activePromptId !== null) {
      const current = this.prompts.get(conversation.activePromptId)
      if (current !== undefined && (current.status === 'queued' || current.status === 'running')) {
        interruptedPromptId = current.id
        current.status = 'interrupted'
        current.finishedAt = this.nowIso()
        this.pushEvent(conversation, current.id, 'prompt', { status: 'interrupted' })
        this.pushEvent(conversation, current.id, 'turn_end', { status: 'interrupted' })
      }
    }
    const prompt = this.createPrompt(conversation, body.prompt, undefined, undefined)
    conversation.activePromptId = prompt.id
    return {
      conversationId: conversation.id,
      interruptedPromptId,
      prompt: this.dto(prompt),
    }
  }

  interrupt = async (
    _user: AuthActor,
    sandboxId: string,
    body: AgentInterruptBody,
  ): Promise<AgentInterruptResponse> => {
    this.interruptCalls.push({ sandboxId, body })
    const interrupted: string[] = []
    for (const conversation of this.conversations.values()) {
      if (conversation.sandboxId !== sandboxId) continue
      if (body.conversationId !== undefined && conversation.id !== body.conversationId) continue
      if (conversation.activePromptId === null) continue
      const current = this.prompts.get(conversation.activePromptId)
      if (current === undefined || (current.status !== 'queued' && current.status !== 'running')) continue
      current.status = 'interrupted'
      current.finishedAt = this.nowIso()
      interrupted.push(current.id)
      this.pushEvent(conversation, current.id, 'prompt', { status: 'interrupted' })
      this.pushEvent(conversation, current.id, 'turn_end', { status: 'interrupted' })
    }
    return { interrupted }
  }
}

function buildService(schema: Awaited<ReturnType<typeof createOssSchemaDb>>) {
  const host = new FakeSandboxHost()
  const gateway = new FakeAgentGateway()
  const store = new PgSwarmStore({ db: schema.db, sealer: new SwarmSecretCipher('swarm-test-master-key') })
  const service = new SwarmService({
    store,
    sandboxes: host as unknown as CubeSandboxService,
    agents: gateway as unknown as SwarmAgentGateway,
    logger: silentLogger,
    defaultTemplate: 'tpl-default',
  })
  return { host, gateway, service }
}

async function driveUntil(
  service: SwarmService,
  swarmId: string,
  predicate: (detail: Awaited<ReturnType<SwarmService['get']>>) => boolean,
  label: string,
  maxTicks = 160,
): Promise<Awaited<ReturnType<SwarmService['get']>>> {
  for (let tick = 0; tick < maxTicks; tick += 1) {
    await service.runTick()
    await service.settle()
    const detail = await service.get(user, swarmId)
    if (predicate(detail)) return detail
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  const detail = await service.get(user, swarmId)
  throw new Error(
    `swarm did not reach ${label}: status=${detail.swarm.status} tasks=${JSON.stringify(
      detail.tasks.map((task) => ({ status: task.status, error: task.error })),
    )}`,
  )
}

test('template-mode swarm fans out with bounded concurrency, collects patches, integrates, verifies and previews', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const { host, gateway, service } = buildService(schema)
    try {
      const body = CreateSwarmBodySchema.parse({
        name: 'template fanout',
        template: 'tpl-test',
        harness: 'claude',
        credentialProfile: 'none',
        promptPrefix: 'Repo rules.',
        cwd: '/workspace',
        concurrency: 2,
        timeoutSeconds: 600,
        promptTimeoutSeconds: 120,
        env: { SHARED_FLAG: '1' },
        autoCleanup: true,
        tasks: [
          { prompt: 'task one', title: 'One' },
          { prompt: 'task two' },
          { prompt: 'task three' },
          { prompt: 'FAIL_ME four' },
        ],
        integration: { verifyCommand: 'npm test', previewPort: 3000 },
        idempotencyKey: 'swarm-idem-000001',
      })

      const created = await service.create(user, body)
      assert.equal(created.created, true)
      assert.equal(created.detail.swarm.status, 'queued')
      assert.equal(created.detail.swarm.mode, 'template')
      assert.equal(created.detail.swarm.taskCount, 4)
      assert.equal(created.detail.swarm.integrationEnabled, true)
      assert.equal(created.detail.tasks.length, 4)
      assert.equal(created.detail.tasks[0]?.title, 'One')
      const swarmId = created.detail.swarm.id

      // Idempotent replay returns the existing swarm without creating a new one.
      const replay = await service.create(user, body)
      assert.equal(replay.created, false)
      assert.equal(replay.detail.swarm.id, swarmId)

      const final = await driveUntil(
        service,
        swarmId,
        (detail) => detail.swarm.status === 'completed' || detail.swarm.status === 'failed',
        'terminal swarm',
      )
      assert.equal(final.swarm.status, 'completed', `unexpected error: ${final.swarm.error ?? ''}`)
      assert.equal(final.swarm.completedCount, 3)
      assert.equal(final.swarm.failedCount, 1)
      assert.equal(final.swarm.runningCount, 0)
      assert.ok(final.swarm.startedAt !== null)
      assert.ok(final.swarm.finishedAt !== null)

      const failedTask = final.tasks.find((task) => task.status === 'failed')
      assert.ok(failedTask)
      assert.match(failedTask.error ?? '', /agent failed/)
      assert.equal(failedTask.exitCode, 1)
      assert.equal(failedTask.patchBytes, 0)
      const completedTasks = final.tasks.filter((task) => task.status === 'completed')
      assert.equal(completedTasks.length, 3)
      for (const task of completedTasks) {
        assert.ok(task.summary?.startsWith('Done: '))
        assert.match(task.diffStat ?? '', new RegExp(`file-${task.sandboxId}`))
        assert.ok(task.patchBytes > 0)
      }

      // Concurrency bound: at most 2 worker sandboxes alive at once.
      assert.equal(host.maxAliveWorkers, 2)

      // Four workers created from the template plus one integration sandbox.
      const workerSandboxes = host.created.filter((s) => s.kind === 'worker')
      assert.equal(workerSandboxes.length, 4)
      for (const worker of workerSandboxes) {
        assert.equal(worker.template, 'tpl-test')
        assert.equal(worker.metadata.agent_swarm_id, swarmId)
        assert.match(worker.metadata.agent_swarm_task ?? '', /^swt_/)
        assert.ok(Number(worker.metadata.agent_swarm_task_index) >= 0)
      }
      const integrationSandboxes = host.created.filter((s) => s.kind === 'integration')
      assert.equal(integrationSandboxes.length, 1)
      const integrationSandbox = integrationSandboxes[0]!
      assert.equal(integrationSandbox.metadata.agent_swarm_id, swarmId)
      assert.equal(integrationSandbox.metadata.agent_swarm_role, 'integration')

      // autoCleanup killed every worker sandbox but kept the integration sandbox alive.
      for (const worker of workerSandboxes) {
        assert.equal(worker.alive, false)
        assert.ok(host.killedSandboxes.includes(worker.id))
      }
      assert.equal(integrationSandbox.alive, true)

      // Prompt payloads carry prefix, env, profile, timeout and idempotency key.
      assert.equal(gateway.promptCalls.length, 4)
      for (const call of gateway.promptCalls) {
        assert.equal(call.body.newConversation, true)
        assert.equal(call.body.cwd, '/workspace')
        assert.equal(call.body.harness, 'claude')
        assert.equal(call.body.credentialProfile, 'none')
        assert.equal(call.body.timeoutSeconds, 120)
        assert.equal(call.body.env?.SHARED_FLAG, '1')
        assert.match(call.body.prompt, /^Repo rules\.\n\n/)
        assert.match(call.body.idempotencyKey ?? '', /^swarm-swt_/)
      }

      // Integration result: 3 patches applied, failed task skipped, verify passed, preview path set.
      const integration = final.swarm.integrationResult
      assert.ok(integration)
      assert.equal(integration.sandboxId, integrationSandbox.id)
      assert.equal(integration.baseSource, 'created')
      assert.equal(integration.applied.length, 3)
      assert.ok(integration.applied.every((entry) => entry.ok))
      assert.deepEqual(integration.skipped, [{ taskId: failedTask.id, reason: 'task_failed' }])
      assert.deepEqual(integration.verify, {
        ran: true,
        exitCode: 0,
        stdout: 'all tests passed\n',
        stderr: '',
      })
      assert.equal(integration.previewPort, 3000)
      assert.equal(integration.previewPath, `/api/v1/preview/${integrationSandbox.id}/3000/`)

      // Patch files were written into the integration sandbox and applied with git apply --3way.
      const integrationWrites = host.writeCalls.filter((call) => call.sandboxId === integrationSandbox.id)
      assert.equal(integrationWrites.length, 3)
      for (const write of integrationWrites) {
        assert.match(write.content, /^diff --git a\//)
        assert.ok(integrationSandbox.commands.some((cmd) => cmd.includes('git -C') && cmd.includes('apply --3way')))
      }
      assert.ok(integrationSandbox.commands.includes('npm test'))

      // Task patch endpoint returns the collected diff.
      const patch = await service.getTaskPatch(user, swarmId, completedTasks[0]!.id)
      assert.equal(patch.status, 'completed')
      assert.match(patch.patch ?? '', new RegExp(`change from ${completedTasks[0]!.sandboxId}`))
      assert.equal(patch.patchTruncated, false)
      assert.ok(patch.bytes > 0)
      const failedPatch = await service.getTaskPatch(user, swarmId, failedTask.id)
      assert.equal(failedPatch.patch, null)
      assert.equal(failedPatch.bytes, 0)

      // Durable events: all types present, filtered and paged.
      const allEvents = await service.events(user, swarmId, {
        after: -1,
        limit: 200,
        waitMs: 0,
      })
      assert.equal(allEvents.hasMore, false)
      assert.ok(allEvents.events.length > 0)
      const types = new Set(allEvents.events.map((event) => event.type))
      for (const type of ['swarm', 'task', 'agent', 'integration', 'error']) {
        assert.ok(types.has(type as never), `missing event type ${type}`)
      }
      const cursors = allEvents.events.map((event) => event.cursor)
      assert.deepEqual(cursors, [...cursors].sort((a, b) => a - b))
      assert.equal(new Set(cursors).size, cursors.length)
      const lastCursor = allEvents.nextCursor
      const afterAll = await service.events(user, swarmId, { after: lastCursor, limit: 200, waitMs: 0 })
      assert.equal(afterAll.events.length, 0)
      assert.equal(afterAll.nextCursor, lastCursor)
      const integrationOnly = await service.events(user, swarmId, {
        after: -1,
        limit: 200,
        waitMs: 0,
        types: 'integration',
      })
      assert.ok(integrationOnly.events.length >= 5)
      assert.ok(integrationOnly.events.every((event) => event.type === 'integration'))
      const failedTaskEvents = await service.events(user, swarmId, {
        after: -1,
        limit: 200,
        waitMs: 0,
        taskId: failedTask.id,
      })
      assert.ok(failedTaskEvents.events.length > 0)
      assert.ok(failedTaskEvents.events.every((event) => event.taskId === failedTask.id))
      assert.ok(failedTaskEvents.events.some((event) => event.type === 'error'))

      // Listing reflects counts and status filter.
      const listed = await service.list(user, { limit: 50 })
      assert.equal(listed.swarms.length, 1)
      assert.equal(listed.swarms[0]?.id, swarmId)
      assert.equal(listed.swarms[0]?.completedCount, 3)
      assert.equal(listed.swarms[0]?.failedCount, 1)
      assert.equal(listed.nextCursor, null)
      const filtered = await service.list(user, { limit: 50, status: 'failed' })
      assert.equal(filtered.swarms.length, 0)
      const one = await service.getTask(user, swarmId, completedTasks[0]!.id)
      assert.equal(one.id, completedTasks[0]!.id)

      // Another subject cannot read the swarm.
      await assert.rejects(
        service.get(otherUser, swarmId),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
      )
    } finally {
      service.close()
    }
  } finally {
    await schema.drop()
  }
})

test('fork-mode swarm resumes the source, forks per task with metadata, steers a task and deletes fork snapshots on cleanup', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const { host, gateway, service } = buildService(schema)
    try {
      host.stateOverrides.set('src_1', 'paused')
      const body = CreateSwarmBodySchema.parse({
        sourceSandboxId: 'src_1',
        harness: 'codex',
        concurrency: 1,
        timeoutSeconds: 600,
        promptTimeoutSeconds: 60,
        autoCleanup: false,
        tasks: [{ prompt: 'first fork task' }, { prompt: 'second fork task' }],
      })
      const created = await service.create(user, body)
      const swarmId = created.detail.swarm.id
      assert.equal(created.detail.swarm.mode, 'fork')
      assert.equal(created.detail.swarm.integrationEnabled, false)
      assert.deepEqual(host.resumeCalls, ['src_1'])

      const firstRunning = await driveUntil(
        service,
        swarmId,
        (detail) => detail.tasks[0]?.status === 'running',
        'first fork task running',
      )
      const firstTask = firstRunning.tasks[0]!
      assert.equal(host.forkCalls.length, 1)
      assert.equal(host.forkCalls[0]?.sourceSandboxId, 'src_1')
      assert.equal(host.forkCalls[0]?.body.metadata.agent_swarm_id, swarmId)
      assert.equal(host.forkCalls[0]?.body.metadata.agent_swarm_task, firstTask.id)
      assert.equal(host.forkCalls[0]?.body.snapshotName, `swarm-${swarmId}-${firstTask.id}`)
      assert.equal(firstTask.harness, 'codex')
      const firstSandboxId = firstTask.sandboxId!
      const firstSnapshotId = host.sandboxes.get(firstSandboxId)?.forkSnapshotId
      assert.ok(firstSnapshotId)

      // Steer: interrupts the current prompt and queues the new prompt in the same conversation.
      const oldPromptId = firstTask.agentPromptId
      const steered = await service.steerTask(user, swarmId, firstTask.id, {
        prompt: 'steered fork direction',
      })
      assert.equal(steered.taskId, firstTask.id)
      assert.equal(steered.interruptedPromptId, oldPromptId)
      assert.notEqual(steered.prompt.id, oldPromptId)
      assert.equal(steered.prompt.status, 'queued')
      assert.equal(gateway.steerCalls.length, 1)
      assert.equal(gateway.steerCalls[0]?.body.conversationId, firstTask.conversationId)
      assert.equal('credentialProfile' in (gateway.steerCalls[0]?.body ?? {}), false)
      const afterSteer = await service.getTask(user, swarmId, firstTask.id)
      assert.equal(afterSteer.agentPromptId, steered.prompt.id)

      // Finish both tasks (concurrency 1): first steered turn completes, then second fork starts.
      const final = await driveUntil(
        service,
        swarmId,
        (detail) => detail.swarm.status === 'completed' || detail.swarm.status === 'failed',
        'fork swarm terminal',
      )
      assert.equal(final.swarm.status, 'completed')
      assert.equal(final.swarm.completedCount, 2)
      assert.match(final.tasks[0]?.summary ?? '', /steered fork direction/)
      assert.equal(host.forkCalls.length, 2)
      assert.equal(host.forkCalls[1]?.sourceSandboxId, 'src_1')
      assert.equal(host.forkCalls[1]?.body.metadata.agent_swarm_task, final.tasks[1]!.id)
      for (const call of gateway.promptCalls) {
        assert.equal(call.body.harness, 'codex')
      }
      const secondSnapshotId = host.sandboxes.get(final.tasks[1]!.sandboxId ?? '')?.forkSnapshotId
      assert.ok(secondSnapshotId)
      // No integration sandbox in fork mode without integration configured.
      assert.equal(host.created.filter((s) => s.kind === 'integration').length, 0)
      // autoCleanup false left both workers alive.
      assert.equal(host.killedSandboxes.length, 0)

      // Cancelling a finished swarm with killSandboxes cleans worker sandboxes and fork snapshots.
      const cleaned = await service.cancel(user, swarmId, { killSandboxes: true })
      assert.equal(cleaned.swarm.status, 'completed')
      assert.ok(host.killedSandboxes.includes(firstSandboxId))
      assert.ok(host.killedSandboxes.includes(final.tasks[1]!.sandboxId ?? ''))
      assert.ok(host.deletedSnapshots.includes(firstSnapshotId))
      assert.ok(host.deletedSnapshots.includes(secondSnapshotId))
      assert.ok(!host.killedSandboxes.includes('src_1'))
    } finally {
      service.close()
    }
  } finally {
    await schema.drop()
  }
})

test('interrupting, cancelling mid-flight and purging a swarm mark tasks terminal, clean sandboxes, and delete state', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const { host, gateway, service } = buildService(schema)
    try {
      const body = CreateSwarmBodySchema.parse({
        template: 'tpl-test',
        concurrency: 1,
        timeoutSeconds: 600,
        promptTimeoutSeconds: 60,
        autoCleanup: false,
        tasks: [{ prompt: 'first task' }, { prompt: 'second task' }],
      })
      const created = await service.create(user, body)
      const swarmId = created.detail.swarm.id
      const firstRunning = await driveUntil(
        service,
        swarmId,
        (detail) => detail.tasks[0]?.status === 'running',
        'first task running',
      )
      const firstTask = firstRunning.tasks[0]!
      const interrupted = await service.interruptTask(user, swarmId, firstTask.id)
      assert.deepEqual(interrupted.interrupted, [firstTask.agentPromptId])
      assert.equal(gateway.interruptCalls.length, 1)
      assert.equal(gateway.interruptCalls[0]?.body.conversationId, firstTask.conversationId)

      // Poll settles task 0 as interrupted, then task 1 starts (concurrency 1).
      const secondRunning = await driveUntil(
        service,
        swarmId,
        (detail) => detail.tasks[0]?.status === 'interrupted' && detail.tasks[1]?.status === 'running',
        'first interrupted and second running',
      )
      const secondTask = secondRunning.tasks[1]!
      const cancelled = await service.cancel(user, swarmId, { killSandboxes: true })
      assert.equal(cancelled.swarm.status, 'cancelled')
      assert.match(cancelled.swarm.error ?? '', /cancelled/)
      assert.equal(cancelled.tasks[0]?.status, 'interrupted')
      assert.equal(cancelled.tasks[1]?.status, 'cancelled')
      assert.ok(host.killedSandboxes.includes(secondTask.sandboxId ?? ''))
      assert.ok(host.killedSandboxes.includes(firstTask.sandboxId ?? ''))
      assert.ok(gateway.interruptCalls.length >= 2)

      // Terminal cancel (killSandboxes false) is a no-op that still returns detail.
      const again = await service.cancel(user, swarmId, { killSandboxes: false })
      assert.equal(again.swarm.status, 'cancelled')

      // Purge deletes the swarm and its tasks/events.
      await service.purge(user, swarmId)
      await assert.rejects(
        service.get(user, swarmId),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
      )
    } finally {
      service.close()
    }
  } finally {
    await schema.drop()
  }
})

test('setup command failure fails only that task and integration still merges the successful worker', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  try {
    const { host, service } = buildService(schema)
    try {
      host.failSetupTaskIndexes.add('0')
      const body = CreateSwarmBodySchema.parse({
        template: 'tpl-test',
        concurrency: 2,
        timeoutSeconds: 600,
        promptTimeoutSeconds: 60,
        setupCommand: 'npm ci',
        autoCleanup: true,
        tasks: [{ prompt: 'setup fails here' }, { prompt: 'setup succeeds here' }],
        integration: { enabled: true, applyPatches: true, verifyCommand: 'npm test', keepBase: true },
      })
      const created = await service.create(user, body)
      const swarmId = created.detail.swarm.id
      const final = await driveUntil(
        service,
        swarmId,
        (detail) => detail.swarm.status === 'completed' || detail.swarm.status === 'failed',
        'terminal swarm after setup failure',
      )
      assert.equal(final.swarm.status, 'completed')
      const failedTask = final.tasks.find((task) => task.status === 'failed')
      assert.ok(failedTask)
      assert.match(failedTask.error ?? '', /Setup command exited 1: setup boom/)
      assert.equal(failedTask.sandboxId, null)
      const completed = final.tasks.find((task) => task.status === 'completed')
      assert.ok(completed)
      assert.ok(final.swarm.integrationResult)
      assert.equal(final.swarm.integrationResult.applied.length, 1)
      assert.equal(final.swarm.integrationResult.applied[0]?.taskId, completed.id)
      assert.deepEqual(final.swarm.integrationResult.skipped, [
        { taskId: failedTask.id, reason: 'task_failed' },
      ])
      // Failed task's sandbox was cleaned up on failure; completed worker via autoCleanup.
      const workerSandboxes = host.created.filter((s) => s.kind === 'worker')
      assert.equal(workerSandboxes.length, 2)
      assert.ok(workerSandboxes.every((s) => host.killedSandboxes.includes(s.id)))
    } finally {
      service.close()
    }
  } finally {
    await schema.drop()
  }
})

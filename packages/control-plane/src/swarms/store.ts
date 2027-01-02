/**
 * PostgreSQL persistence for agent swarms, their tasks, and the normalized
 * event log. Schema lives in
 * `migrations/20270102000000_core_agents_swarms.sql`.
 *
 * Secrets (harness env maps) are sealed with the deployment's secret sealer
 * before they touch a column and opened on read; API responses never include
 * them.
 */
import type {
  AgentHarness,
  SwarmEventType,
  SwarmIntegrationConfig,
  SwarmIntegrationResult,
  SwarmStatus,
  SwarmTaskStatus,
} from '@corevelos/contract'

import type { Db, Queryable } from '../db/pool.js'
import type { SecretSealer } from './secrets.js'

function str(value: unknown): string {
  return String(value)
}
function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}
function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}
function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}
function jsonObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      /* fall through */
    }
  }
  return {}
}

export interface SwarmConfigRecord {
  harness: AgentHarness | null
  model: string | null
  credentialProfile: string | null
  cwd: string
  promptPrefix: string | null
  setupCommand: string | null
  concurrency: number
  timeoutSeconds: number
  promptTimeoutSeconds: number
  integration: SwarmIntegrationConfig | null
  metadata: Record<string, string>
}

export interface SwarmRecord {
  id: string
  subjectId: string
  ownerSub: string
  organizationId: string | null
  apiKeyId: string | null
  keyProjectId: string | null
  projectId: string | null
  name: string
  status: SwarmStatus
  mode: 'template' | 'fork'
  template: string | null
  sourceSandboxId: string | null
  config: SwarmConfigRecord
  env: Record<string, string>
  integrationResult: SwarmIntegrationResult | null
  taskCount: number
  autoCleanup: boolean
  idempotencyKey: string | null
  error: string | null
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
}

export interface SwarmTaskRecord {
  id: string
  swarmId: string
  index: number
  title: string
  prompt: string
  status: SwarmTaskStatus
  harness: AgentHarness | null
  model: string | null
  cwd: string
  timeoutSeconds: number | null
  env: Record<string, string>
  sandboxId: string | null
  forkSnapshotId: string | null
  agentPromptId: string | null
  conversationId: string | null
  summary: string | null
  error: string | null
  exitCode: number | null
  diffStat: string | null
  patch: string | null
  patchTruncated: boolean
  retireAfterTerminal: boolean
  metadata: Record<string, string>
  eventCursor: number
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
}

export interface SwarmEventRecord {
  cursor: number
  swarmId: string
  taskId: string | null
  type: SwarmEventType
  at: number
  data: Record<string, unknown>
}

export interface SwarmPatch {
  name?: string
  status?: SwarmStatus
  template?: string | null
  sourceSandboxId?: string | null
  integrationResult?: SwarmIntegrationResult | null
  error?: string | null
  startedAt?: number | null
  finishedAt?: number | null
  updatedAt: number
}

export interface SwarmTaskPatch {
  title?: string
  prompt?: string
  status?: SwarmTaskStatus
  harness?: AgentHarness | null
  model?: string | null
  cwd?: string
  timeoutSeconds?: number | null
  env?: Record<string, string>
  sandboxId?: string | null
  forkSnapshotId?: string | null
  agentPromptId?: string | null
  conversationId?: string | null
  summary?: string | null
  error?: string | null
  exitCode?: number | null
  diffStat?: string | null
  patch?: string | null
  patchTruncated?: boolean
  retireAfterTerminal?: boolean
  eventCursor?: number
  startedAt?: number | null
  finishedAt?: number | null
  updatedAt: number
}

export interface ListSwarmsOptions {
  limit: number
  status?: SwarmStatus
  beforeCreatedAt?: number
}

export interface ListEventsOptions {
  after: number
  limit: number
  taskId?: string
  types?: SwarmEventType[]
}

export interface SwarmStore {
  insertSwarm(swarm: SwarmRecord, tasks: SwarmTaskRecord[]): Promise<void>
  getSwarm(id: string): Promise<SwarmRecord | null>
  getSwarmForSubject(subjectId: string, id: string): Promise<SwarmRecord | null>
  getSwarmByIdempotencyKey(subjectId: string, key: string): Promise<SwarmRecord | null>
  listSwarms(subjectId: string, options: ListSwarmsOptions): Promise<SwarmRecord[]>
  listActiveSwarms(): Promise<SwarmRecord[]>
  updateSwarm(id: string, patch: SwarmPatch): Promise<SwarmRecord | null>
  deleteSwarm(id: string): Promise<boolean>
  getTask(swarmId: string, taskId: string): Promise<SwarmTaskRecord | null>
  listTasks(swarmId: string): Promise<SwarmTaskRecord[]>
  updateTask(swarmId: string, taskId: string, patch: SwarmTaskPatch): Promise<SwarmTaskRecord | null>
  appendEvent(input: Omit<SwarmEventRecord, 'cursor'>): Promise<SwarmEventRecord>
  listEvents(swarmId: string, options: ListEventsOptions): Promise<{ events: SwarmEventRecord[]; hasMore: boolean }>
}

const CONFIG_KEYS: (keyof SwarmConfigRecord)[] = [
  'harness',
  'model',
  'credentialProfile',
  'cwd',
  'promptPrefix',
  'setupCommand',
  'concurrency',
  'timeoutSeconds',
  'promptTimeoutSeconds',
  'integration',
  'metadata',
]

function encryptEnv(sealer: SecretSealer, env: Record<string, string>): string | null {
  if (Object.keys(env).length === 0) return null
  return sealer.seal(JSON.stringify(env))
}

function decryptEnv(sealer: SecretSealer, envelope: string | null): Record<string, string> {
  if (envelope === null) return {}
  try {
    const parsed = JSON.parse(sealer.open(envelope)) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') out[key] = value
      }
      return out
    }
  } catch {
    /* A tampered or foreign envelope yields no env rather than crashing reads. */
  }
  return {}
}

function toSwarm(row: Record<string, unknown>, sealer: SecretSealer): SwarmRecord {
  const configRaw = jsonObject(row.config)
  const config = {
    harness: (configRaw.harness as AgentHarness | null | undefined) ?? null,
    model: (configRaw.model as string | null | undefined) ?? null,
    credentialProfile: (configRaw.credentialProfile as string | null | undefined) ?? null,
    cwd: str(configRaw.cwd ?? '/workspace'),
    promptPrefix: (configRaw.promptPrefix as string | null | undefined) ?? null,
    setupCommand: (configRaw.setupCommand as string | null | undefined) ?? null,
    concurrency: num(configRaw.concurrency ?? 1),
    timeoutSeconds: num(configRaw.timeoutSeconds ?? 3600),
    promptTimeoutSeconds: num(configRaw.promptTimeoutSeconds ?? 3600),
    integration: (configRaw.integration as SwarmIntegrationConfig | null | undefined) ?? null,
    metadata: jsonObject(configRaw.metadata) as Record<string, string>,
  } satisfies SwarmConfigRecord
  return {
    id: str(row.id),
    subjectId: str(row.subject_id),
    ownerSub: str(row.owner_sub),
    organizationId: nullableStr(row.organization_id),
    apiKeyId: nullableStr(row.api_key_id),
    keyProjectId: nullableStr(row.key_project_id),
    projectId: nullableStr(row.project_id),
    name: str(row.name),
    status: str(row.status) as SwarmStatus,
    mode: str(row.mode) as 'template' | 'fork',
    template: nullableStr(row.template),
    sourceSandboxId: nullableStr(row.source_sandbox_id),
    config,
    env: decryptEnv(sealer, nullableStr(row.env_envelope)),
    integrationResult: (row.integration_result as SwarmIntegrationResult | null | undefined) ?? null,
    taskCount: num(row.task_count),
    autoCleanup: row.auto_cleanup === true,
    idempotencyKey: nullableStr(row.idempotency_key),
    error: nullableStr(row.error),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    startedAt: nullableNum(row.started_at),
    finishedAt: nullableNum(row.finished_at),
  }
}

function toTask(row: Record<string, unknown>, sealer: SecretSealer): SwarmTaskRecord {
  return {
    id: str(row.id),
    swarmId: str(row.swarm_id),
    index: num(row.task_index),
    title: str(row.title),
    prompt: str(row.prompt),
    status: str(row.status) as SwarmTaskStatus,
    harness: (nullableStr(row.harness) as AgentHarness | null) ?? null,
    model: nullableStr(row.model),
    cwd: str(row.cwd),
    timeoutSeconds: nullableNum(row.timeout_seconds),
    env: decryptEnv(sealer, nullableStr(row.env_envelope)),
    sandboxId: nullableStr(row.sandbox_id),
    forkSnapshotId: nullableStr(row.fork_snapshot_id),
    agentPromptId: nullableStr(row.agent_prompt_id),
    conversationId: nullableStr(row.conversation_id),
    summary: nullableStr(row.summary),
    error: nullableStr(row.error),
    exitCode: nullableNum(row.exit_code),
    diffStat: nullableStr(row.diff_stat),
    patch: nullableStr(row.patch),
    patchTruncated: row.patch_truncated === true,
    retireAfterTerminal: row.retire_after_terminal === true,
    metadata: jsonObject(row.metadata) as Record<string, string>,
    eventCursor: num(row.event_cursor ?? -1),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    startedAt: nullableNum(row.started_at),
    finishedAt: nullableNum(row.finished_at),
  }
}

function toEvent(row: Record<string, unknown>): SwarmEventRecord {
  return {
    cursor: num(row.cursor),
    swarmId: str(row.swarm_id),
    taskId: nullableStr(row.task_id),
    type: str(row.type) as SwarmEventType,
    at: num(row.at),
    data: jsonObject(row.data),
  }
}

function buildSet(
  assignments: { column: string; value: unknown }[],
): { sql: string; values: unknown[] } {
  const sets: string[] = []
  const values: unknown[] = []
  for (const assignment of assignments) {
    values.push(assignment.value)
    sets.push(`${assignment.column} = $${values.length}`)
  }
  return { sql: sets.join(', '), values }
}

export class PgSwarmStore implements SwarmStore {
  private readonly db: Db
  private readonly sealer: SecretSealer

  constructor(options: { db: Db; sealer: SecretSealer }) {
    this.db = options.db
    this.sealer = options.sealer
  }

  async insertSwarm(swarm: SwarmRecord, tasks: SwarmTaskRecord[]): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO agent_swarms (
           id, subject_id, owner_sub, organization_id, api_key_id, key_project_id, project_id,
           name, status, mode, template, source_sandbox_id, config, env_envelope,
           integration_result, task_count, auto_cleanup, idempotency_key, error,
           created_at, updated_at, started_at, finished_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23)`,
        [
          swarm.id,
          swarm.subjectId,
          swarm.ownerSub,
          swarm.organizationId,
          swarm.apiKeyId,
          swarm.keyProjectId,
          swarm.projectId,
          swarm.name,
          swarm.status,
          swarm.mode,
          swarm.template,
          swarm.sourceSandboxId,
          JSON.stringify(swarm.config),
          encryptEnv(this.sealer, swarm.env),
          swarm.integrationResult === null ? null : JSON.stringify(swarm.integrationResult),
          swarm.taskCount,
          swarm.autoCleanup,
          swarm.idempotencyKey,
          swarm.error,
          swarm.createdAt,
          swarm.updatedAt,
          swarm.startedAt,
          swarm.finishedAt,
        ],
      )
      for (const task of tasks) {
        await this.insertTask(tx, task)
      }
    })
  }

  private async insertTask(tx: Queryable, task: SwarmTaskRecord): Promise<void> {
    await tx.query(
      `INSERT INTO agent_swarm_tasks (
         id, swarm_id, task_index, title, prompt, status, harness, model, cwd, timeout_seconds, env_envelope,
         sandbox_id, fork_snapshot_id, agent_prompt_id, conversation_id, summary, error, exit_code,
         diff_stat, patch, patch_truncated, retire_after_terminal, metadata, event_cursor,
         created_at, updated_at, started_at, finished_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb,$24,$25,$26,$27,$28)`,
      [
        task.id,
        task.swarmId,
        task.index,
        task.title,
        task.prompt,
        task.status,
        task.harness,
        task.model,
        task.cwd,
        task.timeoutSeconds,
        encryptEnv(this.sealer, task.env),
        task.sandboxId,
        task.forkSnapshotId,
        task.agentPromptId,
        task.conversationId,
        task.summary,
        task.error,
        task.exitCode,
        task.diffStat,
        task.patch,
        task.patchTruncated,
        task.retireAfterTerminal,
        JSON.stringify(task.metadata),
        task.eventCursor,
        task.createdAt,
        task.updatedAt,
        task.startedAt,
        task.finishedAt,
      ],
    )
  }

  async getSwarm(id: string): Promise<SwarmRecord | null> {
    const result = await this.db.query('SELECT * FROM agent_swarms WHERE id = $1', [id])
    const row = result.rows[0]
    return row === undefined ? null : toSwarm(row, this.sealer)
  }

  async getSwarmForSubject(subjectId: string, id: string): Promise<SwarmRecord | null> {
    const result = await this.db.query('SELECT * FROM agent_swarms WHERE id = $1 AND subject_id = $2', [
      id,
      subjectId,
    ])
    const row = result.rows[0]
    return row === undefined ? null : toSwarm(row, this.sealer)
  }

  async getSwarmByIdempotencyKey(subjectId: string, key: string): Promise<SwarmRecord | null> {
    const result = await this.db.query(
      'SELECT * FROM agent_swarms WHERE subject_id = $1 AND idempotency_key = $2',
      [subjectId, key],
    )
    const row = result.rows[0]
    return row === undefined ? null : toSwarm(row, this.sealer)
  }

  async listSwarms(subjectId: string, options: ListSwarmsOptions): Promise<SwarmRecord[]> {
    const conditions = ['subject_id = $1']
    const values: unknown[] = [subjectId]
    if (options.status !== undefined) {
      values.push(options.status)
      conditions.push(`status = $${values.length}`)
    }
    if (options.beforeCreatedAt !== undefined) {
      values.push(options.beforeCreatedAt)
      conditions.push(`created_at < $${values.length}`)
    }
    values.push(options.limit + 1)
    const result = await this.db.query(
      `SELECT * FROM agent_swarms WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`,
      values,
    )
    return result.rows.map((row) => toSwarm(row, this.sealer))
  }

  async listActiveSwarms(): Promise<SwarmRecord[]> {
    const result = await this.db.query(
      `SELECT * FROM agent_swarms WHERE status IN ('queued','provisioning','running','integrating') ORDER BY created_at ASC, id ASC`,
    )
    return result.rows.map((row) => toSwarm(row, this.sealer))
  }

  async updateSwarm(id: string, patch: SwarmPatch): Promise<SwarmRecord | null> {
    const assignments: { column: string; value: unknown }[] = []
    if (patch.name !== undefined) assignments.push({ column: 'name', value: patch.name })
    if (patch.status !== undefined) assignments.push({ column: 'status', value: patch.status })
    if (patch.template !== undefined) assignments.push({ column: 'template', value: patch.template })
    if (patch.sourceSandboxId !== undefined) assignments.push({ column: 'source_sandbox_id', value: patch.sourceSandboxId })
    if (patch.integrationResult !== undefined)
      assignments.push({
        column: 'integration_result',
        value: patch.integrationResult === null ? null : JSON.stringify(patch.integrationResult),
      })
    if (patch.error !== undefined) assignments.push({ column: 'error', value: patch.error })
    if (patch.startedAt !== undefined) assignments.push({ column: 'started_at', value: patch.startedAt })
    if (patch.finishedAt !== undefined) assignments.push({ column: 'finished_at', value: patch.finishedAt })
    assignments.push({ column: 'updated_at', value: patch.updatedAt })
    const built = buildSet(assignments)
    // integration_result is JSONB; cast its placeholder when present.
    const sql = built.sql.replace(
      /integration_result = \$(\d+)/,
      (_match, placeholder: string) => `integration_result = $${placeholder}::jsonb`,
    )
    const result = await this.db.query(
      `UPDATE agent_swarms SET ${sql} WHERE id = $${built.values.length + 1} RETURNING *`,
      [...built.values, id],
    )
    const row = result.rows[0]
    return row === undefined ? null : toSwarm(row, this.sealer)
  }

  async deleteSwarm(id: string): Promise<boolean> {
    const result = await this.db.query('DELETE FROM agent_swarms WHERE id = $1', [id])
    return (result.rowCount ?? 0) > 0
  }

  async getTask(swarmId: string, taskId: string): Promise<SwarmTaskRecord | null> {
    const result = await this.db.query('SELECT * FROM agent_swarm_tasks WHERE swarm_id = $1 AND id = $2', [
      swarmId,
      taskId,
    ])
    const row = result.rows[0]
    return row === undefined ? null : toTask(row, this.sealer)
  }

  async listTasks(swarmId: string): Promise<SwarmTaskRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM agent_swarm_tasks WHERE swarm_id = $1 ORDER BY task_index ASC, id ASC',
      [swarmId],
    )
    return result.rows.map((row) => toTask(row, this.sealer))
  }

  async updateTask(swarmId: string, taskId: string, patch: SwarmTaskPatch): Promise<SwarmTaskRecord | null> {
    const assignments: { column: string; value: unknown }[] = []
    const push = (column: string, value: unknown) => assignments.push({ column, value })
    if (patch.title !== undefined) push('title', patch.title)
    if (patch.prompt !== undefined) push('prompt', patch.prompt)
    if (patch.status !== undefined) push('status', patch.status)
    if (patch.harness !== undefined) push('harness', patch.harness)
    if (patch.model !== undefined) push('model', patch.model)
    if (patch.cwd !== undefined) push('cwd', patch.cwd)
    if (patch.timeoutSeconds !== undefined) push('timeout_seconds', patch.timeoutSeconds)
    if (patch.env !== undefined) push('env_envelope', encryptEnv(this.sealer, patch.env))
    if (patch.sandboxId !== undefined) push('sandbox_id', patch.sandboxId)
    if (patch.forkSnapshotId !== undefined) push('fork_snapshot_id', patch.forkSnapshotId)
    if (patch.agentPromptId !== undefined) push('agent_prompt_id', patch.agentPromptId)
    if (patch.conversationId !== undefined) push('conversation_id', patch.conversationId)
    if (patch.summary !== undefined) push('summary', patch.summary)
    if (patch.error !== undefined) push('error', patch.error)
    if (patch.exitCode !== undefined) push('exit_code', patch.exitCode)
    if (patch.diffStat !== undefined) push('diff_stat', patch.diffStat)
    if (patch.patch !== undefined) push('patch', patch.patch)
    if (patch.patchTruncated !== undefined) push('patch_truncated', patch.patchTruncated)
    if (patch.retireAfterTerminal !== undefined) push('retire_after_terminal', patch.retireAfterTerminal)
    if (patch.eventCursor !== undefined) push('event_cursor', patch.eventCursor)
    if (patch.startedAt !== undefined) push('started_at', patch.startedAt)
    if (patch.finishedAt !== undefined) push('finished_at', patch.finishedAt)
    push('updated_at', patch.updatedAt)
    const built = buildSet(assignments)
    const result = await this.db.query(
      `UPDATE agent_swarm_tasks SET ${built.sql} WHERE swarm_id = $${built.values.length + 1} AND id = $${built.values.length + 2} RETURNING *`,
      [...built.values, swarmId, taskId],
    )
    const row = result.rows[0]
    return row === undefined ? null : toTask(row, this.sealer)
  }

  async appendEvent(input: Omit<SwarmEventRecord, 'cursor'>): Promise<SwarmEventRecord> {
    return this.db.withTransaction(async (tx) => {
      // Serializes cursor allocation per swarm across concurrent callers/processes.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.swarmId])
      const next = await tx.query(
        'SELECT COALESCE(MAX(cursor), -1) + 1 AS next_cursor FROM agent_swarm_events WHERE swarm_id = $1',
        [input.swarmId],
      )
      const cursor = num(next.rows[0]?.next_cursor ?? 0)
      const inserted = await tx.query(
        `INSERT INTO agent_swarm_events (swarm_id, cursor, task_id, type, at, data)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
        [input.swarmId, cursor, input.taskId, input.type, input.at, JSON.stringify(input.data)],
      )
      return toEvent(inserted.rows[0]!)
    })
  }

  async listEvents(
    swarmId: string,
    options: ListEventsOptions,
  ): Promise<{ events: SwarmEventRecord[]; hasMore: boolean }> {
    const conditions = ['swarm_id = $1', 'cursor > $2']
    const values: unknown[] = [swarmId, options.after]
    if (options.taskId !== undefined) {
      values.push(options.taskId)
      conditions.push(`task_id = $${values.length}`)
    }
    if (options.types !== undefined && options.types.length > 0) {
      values.push(options.types)
      conditions.push(`type = ANY($${values.length}::text[])`)
    }
    values.push(options.limit + 1)
    const result = await this.db.query(
      `SELECT * FROM agent_swarm_events WHERE ${conditions.join(' AND ')} ORDER BY cursor ASC LIMIT $${values.length}`,
      values,
    )
    const rows = result.rows.map(toEvent)
    const hasMore = rows.length > options.limit
    return { events: hasMore ? rows.slice(0, options.limit) : rows, hasMore }
  }
}

export { CONFIG_KEYS }

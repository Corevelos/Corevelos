/**
 * `swarms.ts` — Corevelos Agent Swarm orchestration contract.
 *
 * A swarm is one request that fans out N tasks across N sandboxes (fresh from a
 * template or forked from a prepared source sandbox), drives the in-sandbox
 * Agent Runtime on each worker concurrently, persists every normalized agent
 * event here, and can collect each worker's git patch, apply those patches to
 * an integration sandbox, run a verify command, and expose a preview port.
 */
import { z } from 'zod'

import { IsoTimestampSchema } from './primitives.js'
import { AgentHarnessSchema } from './agents.js'

export const SwarmIdSchema = z.string().regex(/^swm_[A-Za-z0-9]+$/, 'must be a swarm id')
export const SwarmTaskIdSchema = z.string().regex(/^swt_[A-Za-z0-9]+$/, 'must be a swarm task id')

export const SwarmStatusSchema = z.enum([
  'queued',
  'provisioning',
  'running',
  'integrating',
  'completed',
  'failed',
  'cancelled',
])
export type SwarmStatus = z.infer<typeof SwarmStatusSchema>

export const SwarmTaskStatusSchema = z.enum([
  'queued',
  'provisioning',
  'running',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
])
export type SwarmTaskStatus = z.infer<typeof SwarmTaskStatusSchema>

export const SWARM_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const
export const SWARM_TASK_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'interrupted',
  'cancelled',
] as const

export const SwarmTaskInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().trim().min(1).max(200_000),
    harness: AgentHarnessSchema.optional(),
    model: z.string().min(1).max(200).optional(),
    cwd: z.string().min(1).max(1000).optional(),
    /** Per-task harness environment. Write-only: never returned or stored in events. */
    env: z.record(z.string().min(1).max(200), z.string().max(8192)).optional(),
    timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
    metadata: z.record(z.string().min(1).max(100), z.string().max(2000)).optional(),
  })
  .strict()
export type SwarmTaskInput = z.infer<typeof SwarmTaskInputSchema>

export const SwarmIntegrationConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Working directory (git repo root) used for patches; defaults to the swarm cwd. */
    cwd: z.string().min(1).max(1000).optional(),
    /**
     * Existing sandbox to merge into. Omit to merge into the source sandbox (fork
     * mode) or a freshly created sandbox from `template` (template mode). An
     * automatically created integration sandbox is kept so it can be inspected
     * or previewed; set `keepBase: false` to kill it after the integration step.
     */
    baseSandboxId: z.string().min(1).max(200).optional(),
    /** Template for an automatically created integration sandbox. */
    template: z.string().min(1).max(200).optional(),
    collectPatches: z.boolean().default(true),
    applyPatches: z.boolean().default(true),
    verifyCommand: z.string().max(20_000).optional(),
    previewPort: z.number().int().min(1).max(65535).optional(),
    keepBase: z.boolean().default(true),
  })
  .strict()
export type SwarmIntegrationConfig = z.infer<typeof SwarmIntegrationConfigSchema>

export const CreateSwarmBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    /** Create one fresh worker sandbox from this template per task. */
    template: z.string().min(1).max(200).optional(),
    /**
     * Fork one copy of this running source sandbox per task. Exactly one of
     * `template` or `sourceSandboxId` may be set; when neither is set the
     * deployment default template is used.
     */
    sourceSandboxId: z.string().min(1).max(200).optional(),
    harness: AgentHarnessSchema.optional(),
    model: z.string().min(1).max(200).optional(),
    /** Credential profile supplying provider keys/subscription logins (default: caller's default; "none" disables). */
    credentialProfile: z.string().min(1).max(100).optional(),
    cwd: z.string().min(1).max(1000).default('/workspace'),
    /** Prepended to every task prompt (repository context, shared rules). */
    promptPrefix: z.string().max(20_000).optional(),
    /** Run once per worker before the agent prompt (e.g. `npm ci`). */
    setupCommand: z.string().max(20_000).optional(),
    /** Common harness environment. Write-only. */
    env: z.record(z.string().min(1).max(200), z.string().max(8192)).optional(),
    concurrency: z.number().int().min(1).max(64).default(4),
    /** Worker sandbox lifetime in seconds (from creation). */
    timeoutSeconds: z.number().int().min(30).max(86_400).default(3_600),
    /** Per-task agent turn timeout in seconds. */
    promptTimeoutSeconds: z.number().int().min(1).max(86_400).default(3_600),
    tasks: z.array(SwarmTaskInputSchema).min(1).max(64),
    integration: SwarmIntegrationConfigSchema.optional(),
    /** Kill worker sandboxes (and fork snapshots) automatically when a task completes. */
    autoCleanup: z.boolean().default(false),
    metadata: z.record(z.string().min(1).max(100), z.string().max(2000)).optional(),
    projectId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(8).max(200).optional(),
  })
  .strict()
  .refine((body) => !(body.template !== undefined && body.sourceSandboxId !== undefined), {
    message: 'Set either template or sourceSandboxId, not both.',
    path: ['template'],
  })
export type CreateSwarmBody = z.infer<typeof CreateSwarmBodySchema>

export const SwarmTaskSchema = z.object({
  id: SwarmTaskIdSchema,
  swarmId: SwarmIdSchema,
  index: z.number().int().nonnegative(),
  title: z.string(),
  prompt: z.string(),
  status: SwarmTaskStatusSchema,
  harness: AgentHarnessSchema.nullable(),
  model: z.string().nullable(),
  cwd: z.string(),
  sandboxId: z.string().nullable(),
  agentPromptId: z.string().nullable(),
  conversationId: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  diffStat: z.string().nullable(),
  patchBytes: z.number().int().nonnegative(),
  patchTruncated: z.boolean(),
  metadata: z.record(z.string(), z.string()),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  startedAt: IsoTimestampSchema.nullable(),
  finishedAt: IsoTimestampSchema.nullable(),
})
export type SwarmTask = z.infer<typeof SwarmTaskSchema>

export const SwarmIntegrationResultSchema = z.object({
  sandboxId: z.string().nullable(),
  baseSource: z.enum(['provided', 'source', 'created']).nullable(),
  cwd: z.string(),
  applied: z.array(z.object({ taskId: SwarmTaskIdSchema, ok: z.boolean(), error: z.string().nullable() })),
  skipped: z.array(z.object({ taskId: SwarmTaskIdSchema, reason: z.string() })),
  verify: z
    .object({
      ran: z.boolean(),
      exitCode: z.number().int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
    })
    .nullable(),
  previewPort: z.number().int().nullable(),
  previewPath: z.string().nullable(),
  startedAt: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema,
})
export type SwarmIntegrationResult = z.infer<typeof SwarmIntegrationResultSchema>

export const SwarmSchema = z.object({
  id: SwarmIdSchema,
  name: z.string(),
  status: SwarmStatusSchema,
  /** `template` when workers are fresh sandboxes, `fork` when copied from a source. */
  mode: z.enum(['template', 'fork']),
  template: z.string().nullable(),
  sourceSandboxId: z.string().nullable(),
  harness: AgentHarnessSchema.nullable(),
  model: z.string().nullable(),
  cwd: z.string(),
  concurrency: z.number().int().positive(),
  timeoutSeconds: z.number().int().positive(),
  promptTimeoutSeconds: z.number().int().positive(),
  taskCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  integrationEnabled: z.boolean(),
  integrationResult: SwarmIntegrationResultSchema.nullable(),
  autoCleanup: z.boolean(),
  metadata: z.record(z.string(), z.string()),
  error: z.string().nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  startedAt: IsoTimestampSchema.nullable(),
  finishedAt: IsoTimestampSchema.nullable(),
})
export type Swarm = z.infer<typeof SwarmSchema>

export const SwarmDetailSchema = z.object({
  swarm: SwarmSchema,
  tasks: z.array(SwarmTaskSchema),
})
export type SwarmDetail = z.infer<typeof SwarmDetailSchema>

/** `GET /api/v1/swarms/{swarmId}/tasks/{taskId}/patch` — the worker's collected git diff. */
export const SwarmTaskPatchSchema = z.object({
  taskId: SwarmTaskIdSchema,
  status: SwarmTaskStatusSchema,
  diffStat: z.string().nullable(),
  patch: z.string().nullable(),
  patchTruncated: z.boolean(),
  bytes: z.number().int().nonnegative(),
})
export type SwarmTaskPatch = z.infer<typeof SwarmTaskPatchSchema>

export const ListSwarmsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    status: SwarmStatusSchema.optional(),
    beforeCreatedAt: z.coerce.number().int().positive().optional(),
  })
  .strict()
export type ListSwarmsQuery = z.infer<typeof ListSwarmsQuerySchema>

export const ListSwarmsResponseSchema = z.object({
  swarms: z.array(SwarmSchema),
  nextCursor: z.number().int().positive().nullable(),
})
export type ListSwarmsResponse = z.infer<typeof ListSwarmsResponseSchema>

export const SwarmIdParamsSchema = z.object({ swarmId: SwarmIdSchema })
export const SwarmTaskParamsSchema = z.object({
  swarmId: SwarmIdSchema,
  taskId: SwarmTaskIdSchema,
})

export const SwarmEventTypeSchema = z.enum(['swarm', 'task', 'agent', 'integration', 'error'])
export type SwarmEventType = z.infer<typeof SwarmEventTypeSchema>

export const SwarmEventSchema = z.object({
  cursor: z.number().int().nonnegative(),
  swarmId: SwarmIdSchema,
  taskId: SwarmTaskIdSchema.nullable(),
  type: SwarmEventTypeSchema,
  at: IsoTimestampSchema,
  data: z.record(z.string(), z.unknown()),
})
export type SwarmEvent = z.infer<typeof SwarmEventSchema>

export const SwarmEventsResponseSchema = z.object({
  events: z.array(SwarmEventSchema),
  nextCursor: z.number().int().min(-1),
  hasMore: z.boolean(),
})
export type SwarmEventsResponse = z.infer<typeof SwarmEventsResponseSchema>

export const SwarmEventsQuerySchema = z
  .object({
    after: z.coerce.number().int().min(-1).default(-1),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    waitMs: z.coerce.number().int().min(0).max(30_000).default(0),
    taskId: SwarmTaskIdSchema.optional(),
    types: z.string().max(200).optional(),
  })
  .strict()
export type SwarmEventsQuery = z.infer<typeof SwarmEventsQuerySchema>

export const SwarmTaskSteerBodySchema = z
  .object({
    prompt: z.string().trim().min(1).max(200_000),
  })
  .strict()
export type SwarmTaskSteerBody = z.infer<typeof SwarmTaskSteerBodySchema>

export const SwarmCancelBodySchema = z
  .object({
    killSandboxes: z.boolean().default(true),
  })
  .strict()
export type SwarmCancelBody = z.infer<typeof SwarmCancelBodySchema>

export const SwarmTaskSteerResponseSchema = z.object({
  taskId: SwarmTaskIdSchema,
  interruptedPromptId: z.string().nullable(),
  prompt: z.object({
    id: z.string(),
    conversationId: z.string(),
    status: z.string(),
  }),
})
export type SwarmTaskSteerResponse = z.infer<typeof SwarmTaskSteerResponseSchema>

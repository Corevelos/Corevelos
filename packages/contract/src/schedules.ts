/**
 * Scheduled sandboxes — cron-driven creates delivered as webhooks.
 *
 * A schedule is a stored create body plus a cron expression: when the
 * expression comes due, the control plane performs the same create the owner
 * would have (same quota gates, same billing attribution, same audit row) and
 * tells the owner's webhook endpoints about it. An optional job instead runs
 * one bounded shell command and releases the sandbox before reporting success.
 *
 * The cron dialect is deliberately small and documented here because both
 * sides of the wire need to agree on it: **five fields, UTC only, digits
 * only** — `minute hour day-of-month month day-of-week`. No month/day names,
 * no `@macros`, no seconds field, no timezone but UTC (a cron system that
 * silently follows a server-local clock is how customers get bills at the
 * wrong hour; UTC is a feature, not a limitation). Field syntax is `*`, `a`,
 * `a-b`, `a-b/n`, a stepped star, and comma-separated lists of those.
 *
 * This module validates the *structure* (so a browser can reject garbage
 * before a round trip); the range checks, the Vixie day-of-month/day-of-week
 * OR semantics, and the never-fires detection live in the engine
 * (`apps/api/src/schedules/cron.ts`), which is the only place that has to
 * agree with itself about what a field means.
 */
import { z } from 'zod'

import { IsoTimestampSchema } from './primitives.js'
import { ProjectIdSchema } from './projects.js'

// ── Cron structure ─────────────────────────────────────────────────────────

/**
 * One field's shape: `*`, `a`, `a-b`, each optionally stepped (`/n`), and
 * comma-separated lists of those. Digits only — two at most, since no cron
 * field's range reaches 100. This is deliberately *structural*: `61` parses
 * and the engine rejects it, so the two validators never disagree about
 * syntax, only about ranges.
 */
const CRON_FIELD_PATTERN = /^(\*|\d{1,2}(-\d{1,2})?)(\/\d{1,2})?(,(\*|\d{1,2}(-\d{1,2})?)(\/\d{1,2})?)*$/

/** `isCronStructure('…')` — exported for the console, which has the same reject-early job. */
export function isCronStructure(value: string): boolean {
  if (value.length > 200) return false
  const fields = value.trim().split(/\s+/)
  if (fields.length !== 5) return false
  return fields.every((field) => CRON_FIELD_PATTERN.test(field))
}

export const CronExpressionSchema = z
  .string()
  .trim()
  .refine(isCronStructure, {
    message:
      'cron must be five UTC fields — minute hour day-of-month month day-of-week — using *, a, a-b, a-b/n, */n or comma-separated lists (digits only, no names)',
  })
export type CronExpression = z.infer<typeof CronExpressionSchema>

// ── Ids ─────────────────────────────────────────────────────────────────────

/** Length of the schedule id segment — 10 base62 chars, same shape as a webhook id. */
export const SCHEDULE_ID_LENGTH = 10

export const ScheduleIdParamsSchema = z.object({
  scheduleId: z
    .string()
    .regex(new RegExp(`^[A-Za-z0-9]{${SCHEDULE_ID_LENGTH}}$`), 'schedule id is 10 base62 characters')
    .describe('The schedule id segment'),
})

// ── Responses ───────────────────────────────────────────────────────────────

/**
 * The outcome of the most recent fire. `firing` is visible only in the window
 * between the tick persisting its advance and the create settling — a row
 * left in it after a crash is the honest record that a run was in flight
 * when the process died, which is why it is served rather than hidden.
 */
export const ScheduleRunStatusSchema = z.enum(['firing', 'fired', 'failed'])
export type ScheduleRunStatus = z.infer<typeof ScheduleRunStatusSchema>

export const ScheduleJobSchema = z.object({
  command: z.string().trim().min(1).max(65_536),
  timeoutMs: z.number().int().min(1000).max(600_000),
}).strict()
export type ScheduleJob = z.infer<typeof ScheduleJobSchema>

/**
 * A schedule as it is read back. `sandbox` is the stored create body echoed
 * verbatim — the owner's own data round-tripped, not a second schema to
 * drift out of step with the create route.
 */
export const ScheduleSchema = z.object({
  scheduleId: z.string().describe('10 base62 characters — the handle every schedule route takes.'),
  name: z.string().nullable().describe('The human label, when one was set.'),
  projectId: ProjectIdSchema.nullable().describe(
    'The project this schedule fires into. Null only for a legacy schedule minted before project binding — those resolve their project from the create body at fire time.',
  ),
  cron: CronExpressionSchema,
  enabled: z.boolean().describe('A disabled schedule never fires; re-enabling schedules from that moment, not from the backlog.'),
  sandbox: z.record(z.string(), z.unknown()).describe('The create body this schedule fires, as stored.'),
  job: ScheduleJobSchema.nullish().describe('Optional scheduled command. A null or missing value means webhook-driven sandbox creation.'),
  nextRunAt: IsoTimestampSchema
    .nullable()
    .describe('When this schedule next fires. Null while disabled (re-enabling recomputes from that moment).'),
  lastRunAt: IsoTimestampSchema.nullable(),
  lastRunStatus: ScheduleRunStatusSchema
    .nullable()
    .describe('Outcome of the most recent fire: `firing` (in flight), `fired`, `failed`, or null before the first.'),
  lastRunError: z
    .string()
    .nullable()
    .describe('Why the most recent fire failed, when it failed. The create path’s own message — a quota refusal, an unknown template.'),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
})
export type Schedule = z.infer<typeof ScheduleSchema>

export const ListSchedulesResponseSchema = z.object({
  schedules: z.array(ScheduleSchema),
})
export const ScheduleJobRunSummarySchema = z.object({
  runAt: IsoTimestampSchema,
  scheduledFor: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema.nullable(),
  status: z.enum(['firing','fired','failed','interrupted']),
  sandboxId: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  failure: z.string().nullable(),
})
export const ScheduleJobRunSchema = ScheduleJobRunSummarySchema.extend({
  stdout: z.string().max(8192), stderr: z.string().max(8192),
})
export const ListScheduleJobRunsSchema = z.object({
  runs: z.array(ScheduleJobRunSummarySchema), nextCursor: IsoTimestampSchema.nullable(),
})
export type ScheduleJobRun = z.infer<typeof ScheduleJobRunSchema>
export type ListSchedulesResponse = z.infer<typeof ListSchedulesResponseSchema>

/** How many schedules one subject may hold. Each is a standing create with a billed outcome. */
export const MAX_SCHEDULES_PER_SUBJECT = 20

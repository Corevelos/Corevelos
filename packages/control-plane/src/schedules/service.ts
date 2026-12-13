/**
 * The scheduler — CRUD with the spec's refusals, and the tick that fires
 * due schedules by performing the same create the owner would.
 *
 * What a fire does: reconstruct the owner as a synthetic `AuthenticatedUser`
 * (`{sub, organizationId, viaApiKey?, apiKeyId?}` — exactly what the key-auth
 * plugin would have produced) and call the *real* `createSandbox`. Every
 * guarantee the request path has therefore holds unchanged for a scheduled
 * create: quota gate, spend gate, template-ownership check, billing
 * attribution (`openedByKeyId` = the bound key), the audit row, the
 * `sandbox.created` webhook, OTel spans. An optional command runs inside a
 * finite sandbox and is settled after cleanup. Other schedules hand the
 * running sandbox to the customer's webhook automation.
 *
 * Crash semantics — advance-then-fire, with an honest trail: the tick
 * persists `next_run_at = next occurrence` AND `last_run_status = 'firing'`
 * in one UPDATE before creating, then settles the outcome. A process death
 * mid-create therefore costs at most the run in flight (its row honestly
 * says `firing`), never a double-fire — which would be a *billed* sandbox the
 * customer did not ask for. There is no backlog catch-up: a schedule that
 * was due three times while the API was down fires once, then advances past
 * `now`. A cron system that replays missed runs into a host that just
 * restarted is a thundering herd with a support ticket attached.
 *
 * Dependency direction (the `LifecycleEventPublisher` rule, applied again):
 * schedules know about sandboxes and webhooks; neither learns about
 * schedules. The event sink is a two-method port — `endpointCount` for the
 * webhook-required gate, `publish` for outcomes — that `WebhookService`
 * satisfies without an adapter.
 */
import type { FastifyBaseLogger } from 'fastify'

import { DEFAULT_LIMITS, MAX_SCHEDULES_PER_SUBJECT, type CreateSandboxBody, type ScheduleJob, type ScheduleJobRun } from '@corevelos/contract'

import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { AppError, badRequest } from '../errors.js'
import type { LifecycleEvent, LifecycleEventPublisher } from '../webhooks/events.js'
import { randomBase62 } from '../webhooks/events.js'
import { nextRun, parseCron } from './cron.js'
import type { ScheduleRecord, ScheduleStore } from './store.js'

/** What the scheduler needs of the webhook machinery — a count and a pipe. */
export interface ScheduleEventSink {
  /** Endpoints registered for the subject — the webhook-required gate.
   *  Async because the webhook store is Postgres-backed. */
  endpointCount(subjectId: string): Promise<number>
  publish(event: LifecycleEvent): void
}

/** The same port with nothing behind it, for constructions without webhooks. */
export const noopEventSink: ScheduleEventSink = {
  endpointCount: () => Promise.resolve(0),
  publish: () => {},
}

export interface SchedulesServiceOptions {
  store: ScheduleStore
  logger: FastifyBaseLogger
  /** The real sandbox service — a fire calls its `createSandbox` verbatim. */
  sandboxes: CubeSandboxService
  events: ScheduleEventSink
  /** Injectable clock, epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
  /** Tick period for the fire loop. */
  pollMs?: number
  /** Schedules fired per tick. Creates are sequential: sandboxes are expensive. */
  batchSize?: number
  /** Overridable so the quota test does not have to mint twenty schedules. */
  maxPerSubject?: number
  /** Maximum command timeout bound for scheduled command jobs. */
  maxCommandTimeoutMs?: number
  /** Maximum sandbox lifetime bound for scheduled jobs. */
  maxSandboxTimeoutSeconds?: number
}

/** The subject has no webhook endpoint — the spec's first refusal. */
export class ScheduleWebhookRequiredError extends Error {
  constructor() {
    super(
      'A schedule requires at least one webhook endpoint for your organization: without one, a fire-and-forget cron that fails would fail silently. Register one at POST /api/v1/webhooks first.',
    )
    this.name = 'ScheduleWebhookRequiredError'
  }
}

export class ScheduleQuotaError extends Error {
  constructor(readonly max: number) {
    super(`At most ${max} schedules may be registered per organization.`)
    this.name = 'ScheduleQuotaError'
  }
}

/** Bad cron — either the engine refused the ranges, or no occurrence exists. */
export class ScheduleCronError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScheduleCronError'
  }
}

const iso = (epochMs: number | null): string | null => (epochMs === null ? null : new Date(epochMs).toISOString())
const JOB_LEASE_MS = 15 * 60_000
const JOB_MAX_IN_FLIGHT = 4
const JOB_CLEANUP_SECONDS = 60
type CommandOutput = Pick<ScheduleJobRun, 'exitCode' | 'stdout' | 'stderr'>
const logTail = (value: string) => value.slice(-8192).replaceAll('\u0000', '\uFFFD')

function jobSandbox(
  body: CreateSandboxBody,
  job: ScheduleJob,
  maxCommandTimeoutMs: number,
  maxSandboxTimeoutSeconds: number,
): CreateSandboxBody {
  const timeoutSeconds = Math.ceil(job.timeoutMs / 1000) + JOB_CLEANUP_SECONDS
  if (job.timeoutMs > maxCommandTimeoutMs || timeoutSeconds > maxSandboxTimeoutSeconds) {
    throw badRequest('The command job timeout exceeds this deployment’s limits.')
  }
  if (body.exposure !== 'restricted' || body.autoPause || body.autoPauseMemory || body.autoResume ||
      body.restartBackoff || (body.restartPolicy !== undefined && body.restartPolicy !== 'Never')) {
    throw badRequest('Command jobs require restricted exposure, with automatic pause, resume and restart disabled.')
  }
  return { ...body, timeoutSeconds, autoPause: false, restartPolicy: 'Never' }
}

export class SchedulesService {
  private readonly store: ScheduleStore
  private readonly log: FastifyBaseLogger
  private readonly sandboxes: CubeSandboxService
  private readonly events: ScheduleEventSink
  private readonly now: () => number
  private readonly pollMs: number
  private readonly batchSize: number
  private readonly maxPerSubject: number
  private readonly maxCommandTimeoutMs: number
  private readonly maxSandboxTimeoutSeconds: number
  private timer: ReturnType<typeof setInterval> | null = null
  /** Re-entrancy guard: one sweep at a time, like the webhook engine. */
  private sweep: Promise<number> | undefined
  private readonly runningJobs = new Set<Promise<void>>()
  private closing = false
  private closed: Promise<void> | undefined

  constructor(options: SchedulesServiceOptions) {
    this.store = options.store
    this.log = options.logger
    this.sandboxes = options.sandboxes
    this.events = options.events
    this.now = options.now ?? (() => Date.now())
    this.pollMs = options.pollMs ?? 30_000
    this.batchSize = options.batchSize ?? 10
    this.maxPerSubject = options.maxPerSubject ?? MAX_SCHEDULES_PER_SUBJECT
    this.maxCommandTimeoutMs = options.maxCommandTimeoutMs ?? DEFAULT_LIMITS.maxCommandTimeoutMs
    this.maxSandboxTimeoutSeconds = options.maxSandboxTimeoutSeconds ?? DEFAULT_LIMITS.maxSandboxTimeoutSeconds
  }

  // ── CRUD with the refusals ────────────────────────────────────────────────

  async createSchedule(
    input: {
      subjectId: string
      ownerSub: string
      organizationId: string | null
      /** The project the schedule fires into — resolved by the route's project
       *  resolver (from the body or the creating key). Null only when no project
       *  system is wired; then the fire resolves from the create body as before. */
      projectId: string | null
      /** The authenticated key's id, when the caller was a key. */
      keyId: string | null
      name: string | null
      cron: string
      /** The validated, defaulted create body — stored verbatim, fired verbatim. */
      createBody: CreateSandboxBody
      job?: ScheduleJob
      enabled: boolean
    },
  ): Promise<ScheduleRecord> {
    if ((await this.events.endpointCount(input.subjectId)) === 0) throw new ScheduleWebhookRequiredError()
    if ((await this.store.countBySubject(input.subjectId)) >= this.maxPerSubject)
      throw new ScheduleQuotaError(this.maxPerSubject)
    const nextRunAt = this.validateCron(input.cron)
    const now = this.now()
    const effectiveSandbox = input.job
      ? jobSandbox(input.createBody, input.job, this.maxCommandTimeoutMs, this.maxSandboxTimeoutSeconds)
      : input.createBody
    await this.sandboxes.assertScheduleSandboxLifetimeAllowed(
      input.subjectId,
      effectiveSandbox.timeoutSeconds,
    )
    const record: ScheduleRecord = {
      scheduleId: randomBase62(10),
      subjectId: input.subjectId,
      ownerSub: input.ownerSub,
      organizationId: input.organizationId,
      projectId: input.projectId,
      keyId: input.keyId,
      name: input.name,
      cron: input.cron,
      createBody: JSON.stringify(input.createBody),
      job: input.job ?? null,
      enabled: input.enabled,
      nextRunAt,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunError: null,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.insert(record)
    this.log.info({ scheduleId: record.scheduleId, subjectId: input.subjectId, cron: input.cron }, 'schedule created')
    return record
  }

  getSchedule(subjectId: string, scheduleId: string): Promise<ScheduleRecord | null> {
    return this.store.getBySubjectAndId(subjectId, scheduleId)
  }

  listSchedules(subjectId: string): Promise<ScheduleRecord[]> {
    return this.store.listBySubject(subjectId)
  }

  listRuns(scheduleId: string, before?: number) { return this.store.listRuns(scheduleId, before) }
  getRun(scheduleId: string, runAt: number) { return this.store.getRun(scheduleId, runAt) }

  async updateSchedule(
    subjectId: string,
    scheduleId: string,
    input: { name?: string; cron?: string; enabled?: boolean; createBody?: CreateSandboxBody; job?: ScheduleJob | null },
  ): Promise<ScheduleRecord | null> {
    const existing = await this.store.getBySubjectAndId(subjectId, scheduleId)
    if (existing === null) return null
    const now = this.now()
    const enabled = input.enabled ?? existing.enabled
    const cron = input.cron ?? existing.cron
    const job = input.job === undefined ? existing.job : input.job
    const sandbox = input.createBody ?? (JSON.parse(existing.createBody) as CreateSandboxBody)
    const effectiveSandbox =
      job && (input.createBody !== undefined || input.job !== undefined)
        ? jobSandbox(sandbox, job, this.maxCommandTimeoutMs, this.maxSandboxTimeoutSeconds)
        : sandbox
    if (input.createBody !== undefined || input.job !== undefined) {
      await this.sandboxes.assertScheduleSandboxLifetimeAllowed(
        subjectId,
        effectiveSandbox.timeoutSeconds,
      )
    }

    // A new expression is validated exactly like a new schedule's — including
    // the never-fires check, so an update cannot produce a schedule that
    // silently stops running.
    const cronNextRunAt = input.cron === undefined ? null : this.validateCron(input.cron)

    // When the schedule will next fire after this update:
    // - disabled → the stored value no longer means anything (the DTO serves
    //   null), and re-enabling recomputes from that moment anyway;
    // - enabled and the cron changed → from now, on the new expression;
    // - enabled by this very update → from now (never the backlog);
    // - otherwise unchanged.
    const newlyEnabled = existing.enabled === false && enabled === true
    const nextRunAt =
      cronNextRunAt !== null
        ? cronNextRunAt
        : newlyEnabled
          ? this.validateCron(cron)
          : undefined

    const updated = await this.store.update({
      scheduleId,
      subjectId,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.cron === undefined ? {} : { cron: input.cron }),
      ...(input.createBody === undefined ? {} : { createBody: JSON.stringify(input.createBody) }),
      ...(input.job === undefined ? {} : { job: input.job }),
      enabled,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
      updatedAt: now,
    })
    if (updated !== null) this.log.info({ scheduleId, subjectId }, 'schedule updated')
    return updated
  }

  async deleteSchedule(subjectId: string, scheduleId: string): Promise<boolean> {
    const deleted = await this.store.delete(subjectId, scheduleId)
    if (deleted) this.log.info({ scheduleId, subjectId }, 'schedule deleted')
    return deleted
  }

  // ── The tick ──────────────────────────────────────────────────────────────

  /** Arms the fire loop. Separate from the constructor so tests fire by hand. */
  start(): void {
    if (this.closing || this.timer !== null) return
    this.timer = setInterval(() => {
      void this.fireDue()
    }, this.pollMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  stopAdmission(): void {
    this.closing = true
    this.stop()
  }

  /** Stops the loop and closes the store — an in-flight fire finishes first. */
  close(): Promise<void> {
    if (this.closed) return this.closed
    this.stopAdmission()
    this.closed = (async () => {
      await this.sweep
      await Promise.all(this.runningJobs)
      await this.store.close()
    })()
    return this.closed
  }

  /**
   * Fires every due schedule. Exported for tests, run by the timer in
   * production. The advance happens BEFORE the create (see the module
   * header) and each fire settles its own outcome — one schedule's failure
   * never stops the rest of the batch.
   */
  fireDue(): Promise<number> {
    if (this.closing || this.sweep) return Promise.resolve(0)
    this.sweep = this.runDue().finally(() => { this.sweep = undefined })
    return this.sweep
  }

  private async runDue(): Promise<number> {
    let fired = 0
    try {
      const now = this.now()
      await this.store.interruptExpired(now)
      const jobSlots = JOB_MAX_IN_FLIGHT - this.runningJobs.size
      const [sandboxes, jobs] = await Promise.all([
        this.store.due(now, this.batchSize, false),
        jobSlots > 0 ? this.store.due(now, jobSlots, true) : [],
      ])
      const due = [...jobs, ...sandboxes]
      for (const schedule of due) {
        if (this.closing) break
        // The next occurrence after the due instant — `max` so a schedule
        // that sat overdue while the API was down advances past `now`, not
        // into another immediate fire on the next tick.
        const following = nextRun(schedule.cron, Math.max(this.now(), schedule.nextRunAt))
        const now = this.now()
        const advanced = await this.store.markFiring(schedule, now, following ?? now + 365 * 24 * 3_600_000,
          schedule.job ? now + JOB_LEASE_MS : undefined)
        if (!advanced) continue // advanced by another process, deleted, or disabled since the read
        if (schedule.job) {
          const job = this.fire(schedule, now).catch(error => {
            this.log.error({ scheduleId: schedule.scheduleId, err: error }, 'failed to settle scheduled command')
          }).finally(() => { this.runningJobs.delete(job) })
          this.runningJobs.add(job)
        } else {
          await this.fire(schedule, now)
        }
        fired += 1
      }
    } catch (error) {
      this.log.error({ err: error }, 'schedule fire sweep failed')
    }
    return fired
  }

  /** Performs one scheduled create and settles its outcome. Never throws. */
  private async fire(schedule: ScheduleRecord, runAt: number): Promise<void> {
    const user: AuthenticatedUser = {
      sub: schedule.ownerSub,
      ...(schedule.organizationId === null ? {} : { organizationId: schedule.organizationId }),
      ...(schedule.keyId === null ? {} : { viaApiKey: true as const, apiKeyId: schedule.keyId }),
      // The schedule's bound project IS the fire's authorization: carried as the
      // synthetic user's bound project, the create resolves and attributes to it
      // regardless of whether the owner still holds a role or membership that would
      // otherwise grant access. Null (a legacy schedule) leaves resolution to the
      // stored create body, exactly as before.
      ...(schedule.projectId === null ? {} : { keyProjectId: schedule.projectId }),
      claims: {},
    }
    let sandboxId: string
    let output: CommandOutput | undefined
    try {
      const body = JSON.parse(schedule.createBody) as CreateSandboxBody
      const sandbox = schedule.job ? jobSandbox(body, schedule.job, this.maxCommandTimeoutMs, this.maxSandboxTimeoutSeconds) : body
      const startedAt = performance.now()
      const created = await this.sandboxes.createSandbox(user, sandbox)
      sandboxId = created.sandboxId
      if (schedule.job) {
        const result = await this.runJob(user, sandboxId, schedule, schedule.job, runAt, startedAt)
        output = result.output
        if (result.failure) throw new Error(result.failure)
      }
    } catch (error) {
      // A refused create is an outcome, not an error of the sweep: the quota
      // gate, the spend gate and template ownership all speak here, and their
      // messages are the owner's own error messages.
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
      const settled = await this.store.markRun(schedule.scheduleId, runAt, 'failed', message, this.now(), output)
      if (!settled && schedule.job) return
      await this.events.publish({
        type: 'schedule.failed',
        subjectId: schedule.subjectId,
        ...(schedule.projectId === null ? {} : { projectId: schedule.projectId }),
        extra: { scheduleId: schedule.scheduleId, error: message.slice(0, 300) },
      })
      this.log.warn({ scheduleId: schedule.scheduleId, subjectId: schedule.subjectId, err: error }, 'schedule fire failed')
      return
    }
    const settled = await this.store.markRun(schedule.scheduleId, runAt, 'fired', null, this.now(), output)
    if (!settled && schedule.job) return
    await this.events.publish({
      type: 'schedule.fired', subjectId: schedule.subjectId,
      ...(schedule.projectId === null ? {} : { projectId: schedule.projectId }),
      sandboxId, extra: { scheduleId: schedule.scheduleId },
    })
    this.log.info({ scheduleId: schedule.scheduleId, sandboxId, subjectId: schedule.subjectId }, 'schedule fired')
  }

  private async runJob(user: AuthenticatedUser, sandboxId: string, schedule: ScheduleRecord, job: ScheduleJob,
    runAt: number, startedAt: number) {
    let output: CommandOutput | undefined
    let failure: string | undefined
    try {
      if (performance.now() - startedAt + job.timeoutMs + JOB_CLEANUP_SECONDS * 1000 >= JOB_LEASE_MS) {
        throw new Error('Provisioning used the command job’s execution window.')
      }
      if (!await this.store.assignJobSandbox(schedule.scheduleId, runAt, sandboxId)) throw new Error('The execution claim is no longer active.')
      const result = await this.sandboxes.runCommand(user, sandboxId, { ...job, background: false, stdin: false },
        AbortSignal.timeout(job.timeoutMs + 1000)).catch(() => { throw new Error('The scheduled command failed to execute or timed out.') })
      output = { exitCode: result.exitCode, stdout: logTail(result.stdout), stderr: logTail(result.stderr) }
      if (result.exitCode !== 0) failure = `The scheduled command exited with status ${result.exitCode}.`
      else if (result.error) failure = 'The scheduled command failed to execute or timed out.'
    } catch (error) {
      failure = error instanceof Error ? error.message : 'The scheduled command failed.'
    } finally {
      try {
        await this.sandboxes.killSandbox(user, sandboxId)
      } catch (error) {
        if (!(error instanceof AppError && error.statusCode === 404)) failure = 'The command sandbox could not be cleaned up. It has a finite lifetime.'
      }
    }
    return { output, failure }
  }

  /** Parses, range-checks, and refuses an expression with no next occurrence. */
  private validateCron(cron: string): number {
    try {
      parseCron(cron)
    } catch (error) {
      throw new ScheduleCronError(error instanceof Error ? error.message : String(error))
    }
    const at = nextRun(cron, this.now())
    if (at === null) {
      throw new ScheduleCronError(`cron '${cron}' never fires — no occurrence exists within the five-year horizon`)
    }
    return at
  }
}

/** Public DTO shape — the stored create body parsed back out, the rest as-is. */
export function scheduleToDto(record: ScheduleRecord) {
  return {
    scheduleId: record.scheduleId,
    name: record.name,
    projectId: record.projectId,
    cron: record.cron,
    enabled: record.enabled,
    sandbox: JSON.parse(record.createBody) as Record<string, unknown>,
    ...(record.job ? { job: record.job } : {}),
    // Null while disabled: the stored instant is meaningless there, and
    // re-enabling recomputes from that moment — serving it would promise a
    // backlog that does not exist.
    nextRunAt: record.enabled ? iso(record.nextRunAt)! : null,
    lastRunAt: iso(record.lastRunAt),
    lastRunStatus: record.lastRunStatus,
    lastRunError: record.lastRunError,
    createdAt: iso(record.createdAt)!,
    updatedAt: iso(record.updatedAt)!,
  }
}

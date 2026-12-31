import { SnapshotModeSchema, SnapshotBackendInputSchema, StorageBackendSchema, RestartPolicySchema, RestartBackoffSchema, LivenessProbeSchema } from './runtime.js'
/**
 * Request bodies and query strings for the public REST API.
 *
 * Seven of these carry bounds the operator controls through the service
 * environment, so they are produced by `createRequestSchemas(limits)` rather
 * than exported as constants: the control plane instantiates them from its
 * validated `config`, and a client with no access to that env instantiates them
 * from `DEFAULT_LIMITS`. The bounds change; the inferred types never do.
 *
 * Everything whose bounds are structural — path shape, id length, page size —
 * is exported directly.
 */
import { z } from 'zod'

import type { ContractLimits } from './limits.js'
import { CronExpressionSchema, ScheduleJobSchema } from './schedules.js'
import { SandboxNetworkPolicySchema } from './network.js'
import { VolumeMountListSchema, VolumeMountPathSchema, VolumeNameSchema } from './volumes.js'
import { ProjectIdSchema } from './projects.js'
import {
  boundedIntegerParam,
  EnvsSchema,
  GuestPathSchema,
  MetadataSchema,
  RunCodeLanguageSchema,
  SandboxIdParamsSchema,
  SandboxStateSchema,
} from './primitives.js'

/**
 * Builds the env-bounded request schemas for one deployment's budgets.
 *
 * The return type is deliberately left to inference. Fastify's Zod type provider
 * reads the concrete schema objects to derive handler types and to emit the
 * OpenAPI document, and any widened `ZodType` annotation here would erase the
 * `.strict()` / `.default()` / `.describe()` detail it depends on. The canonical
 * body types are re-exported from `index.ts`.
 */
const ROOTFS_UNIT_MIB: Readonly<Record<string, bigint>> = {
  Mi: 1n,
  Gi: 1024n,
  Ti: 1024n * 1024n,
  Pi: 1024n * 1024n * 1024n,
}
const MAX_ROOTFS_MIB = 1024n * 1024n * 1024n // 1Pi

export function parseRootfsSizeMib(value: string): number | undefined {
  const match = /^([1-9]\d*)(Mi|Gi|Ti|Pi)$/.exec(value)
  if (!match) return undefined
  const mib = BigInt(match[1]!) * ROOTFS_UNIT_MIB[match[2]!]!
  if (mib < 512n || mib > MAX_ROOTFS_MIB || mib % 512n !== 0n) return undefined
  return Number(mib)
}

/** Formats a valid positive MiB multiple into its canonical Kubernetes binary quantity (e.g. `10240 -> "10Gi"`, `2560 -> "2560Mi"`). */
export function formatRootfsSizeMib(mib: number): string {
  const whole = Math.round(mib)
  if (whole >= 1024 && whole % 1024 === 0) return `${whole / 1024}Gi`
  return `${whole}Mi`
}

function isValidRootfsSize(value: string): boolean {
  return parseRootfsSizeMib(value) !== undefined
}

export const RootfsSizeSchema = z
  .string()
  .min(3)
  .max(24)
  .refine(isValidRootfsSize, 'rootfsSize must be a Kubernetes quantity multiple of 512Mi up to 1Pi (e.g. "2560Mi", "4Gi", "20Gi")')
  .describe('Optional writable rootfs target size (scale-up only, 512Mi step, max 1Pi, e.g. "10Gi", "20Gi").')

export function createRequestSchemas(limits: ContractLimits) {
  const sandboxLifetime = z.coerce.number().int().pipe(z.union([
    z.literal(-1),
    z.number().int().positive().max(limits.maxSandboxTimeoutSeconds),
  ]))
  const CreateSandboxBodySchema = z
    .object({
      template: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe('Template id or name. Defaults to CUBE_TEMPLATE_ID.'),
      timeoutSeconds: sandboxLifetime
        .default(limits.defaultSandboxTimeoutSeconds)
        .describe('Requested runtime in seconds; -1 means unlimited while funded. Omitted uses the finite deployment default.'),
      metadata: MetadataSchema.optional(),
      envs: EnvsSchema.optional().describe('Default environment for every execution in this sandbox.'),
      /** Full ordered L7 rules are installed natively before guest execution. */
      network: SandboxNetworkPolicySchema.optional(),
      /**
       * Volumes to attach at boot, each at an absolute guest path.
       *
       * Additional persistent volumes can also be hot-attached to a running
       * sandbox via `POST /sandboxes/{id}/volumes`.
       *
       * Every name must be a volume this caller owns. An unknown name fails the
       * create rather than booting a sandbox with a missing mount — the guest
       * would otherwise find an empty directory where its data should be and have
       * no way to tell the difference.
       */
      volumeMounts: VolumeMountListSchema.optional(),
      cpu: z
        .number()
        .int()
        .min(1000)
        .max(64000)
        .refine((v) => v % 1000 === 0, 'cpu must be a whole vCPU multiple in millicores (e.g. 2000, 4000)')
        .optional()
        .describe('Optional post-restore CPU override in millicores (within template [cpu, maxCpu]).'),
      memory: z
        .number()
        .int()
        .min(128)
        .max(262144)
        .refine((v) => v % 128 === 0, 'memory must be a 128 MiB multiple (ACPI DIMM hotplug step)')
        .optional()
        .describe('Optional post-restore memory override in MiB (within template [memory, maxMemory], 128 MiB step).'),
      rootfsSize: RootfsSizeSchema.optional(),
      backend: StorageBackendSchema.optional().describe('Inherit the template backend when omitted. cubestor uses local SSD overlay with shared object storage; jfs uses direct JuiceFS COW.'),
      restartPolicy: RestartPolicySchema.optional(),
      restartBackoff: RestartBackoffSchema.optional(),
      livenessProbe: LivenessProbeSchema.optional(),
      autoPauseMemory: z.literal(true).optional().describe('Automatic pause preserves memory. Use a manual fs-only snapshot for filesystem-only capture.'),
      /**
       * What happens when the idle timeout fires: pause the MicroVM instead of
       * deleting it.
       *
       * Upstream models this as a nested `lifecycle { onTimeout, autoResume }`, and
       * the E2B SDK as a `lifecycle` object it flattens onto the wire. This API
       * spells it flat because `autoPause` is already the field name on the resume
       * body and on every sandbox read — one vocabulary for one concept beats
       * matching two upstream spellings.
       *
       * Omitted means the deployment's default, which is `kill`.
       *
       * Automatic pause retains memory in Cube v0.8.0. Manual snapshots can
       * explicitly select filesystem-only capture using mode: 'fs-only'.
       */
      autoPause: z
        .boolean()
        .optional()
        .describe('Pause the sandbox when its timeout expires instead of killing it.'),
      /**
       * Wake a paused sandbox automatically when a request arrives for it, instead
       * of answering that it is paused.
       *
       * Only meaningful alongside `autoPause: true`: a killed sandbox no longer
       * exists, so there is nothing for traffic to wake. Asking for it without
       * `autoPause` is refused rather than ignored — see the object-level check.
       */
      autoResume: z
        .boolean()
        .optional()
        .describe('Wake the sandbox on inbound traffic. Requires autoPause: true.'),
      idleTimeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(86_400)
        .optional()
        .describe(
          'Inactivity auto-pause threshold in seconds. Resets on real exec, PTY, files, and preview HTTP/WebSocket activity.',
        ),
      pausedTtlSeconds: z
        .number()
        .int()
        .min(0)
        .max(90 * 86_400)
        .optional()
        .describe(
          'Inactivity auto-delete TTL in seconds after a sandbox is paused (0 disables auto-reclaim; default follows deployment policy).',
        ),
      /**
       * Who can reach this sandbox's ports from outside the guest.
       *
       * `restricted` (the default) gates every port — HTTP, WebSocket, anything —
       * behind a per-sandbox token that is delivered once, on the create response
       * and on `GET /sandboxes/{id}/preview-urls`. `public` lets anyone with the
       * URL connect on any port the guest listens on, which is the shape every
       * competitor offers but is also a guess-the-port scan surface.
       *
       * Unlike `network`, this is part of the create call itself: the proxy writes
       * its access metadata at creation only, and no later call can change it.
       */
      exposure: z
        .enum(['public', 'restricted'])
        .default('restricted')
        .describe('Port exposure. Restricted (token-gated) by default; cannot be changed later.'),
      /**
       * The project this sandbox is created in.
       *
       * Must be a project the caller can access inside their active workspace; a
       * project in another workspace, or one they cannot reach, is a 404, and an
       * archived one is a 400. Omitted attributes the sandbox to the workspace's
       * Default project, so a caller that never mentions a project keeps working.
       */
      projectId: ProjectIdSchema.optional().describe(
        'Project to create the sandbox in. Omit for the workspace Default project.',
      ),
    })
    .strict()
    // Upstream states the rule ("auto_resume only takes effect when
    // on_timeout = pause") but does not enforce it: it accepts the pair and drops
    // the flag. Checking here means a caller who asked for auto-resume either gets
    // it or is told why not.
    .refine(body => body.livenessProbe === undefined || (body.restartPolicy !== undefined && body.restartPolicy !== 'Never'), { message: 'A liveness probe requires OnFailure or Always restartPolicy', path: ['livenessProbe'] })
    .refine((body) => body.autoResume !== true || body.autoPause === true, {
      message: 'autoResume requires autoPause: true — a killed sandbox cannot be woken',
      path: ['autoResume'],
    })

  const RunCommandBodySchema = z
    .object({
      command: z.string().min(1).max(65_536).describe('Shell command to execute.'),
      cwd: GuestPathSchema.optional().describe('Working directory. Defaults to the template user home.'),
      envs: EnvsSchema.optional(),
      /**
       * Guide §5: a command must always carry an explicit positive timeout, or a
       * hung process deadlocks the upstream gateway lane. The default is applied
       * here so an omitted field can never become "no timeout".
       */
      timeoutMs: z.coerce
        .number()
        .int()
        .positive()
        .max(limits.maxCommandTimeoutMs)
        .default(limits.defaultCommandTimeoutMs)
        .describe('Hard limit for the command. Always sent upstream.'),
      background: z
        .boolean()
        .default(false)
        .describe(
          'Return a pid immediately (202) instead of blocking for the exit. `timeoutMs` still applies, but as the guest-side lifetime of the process, not as a hold on a gateway lane.',
        ),
      stdin: z
        .boolean()
        .default(false)
        .describe('Keep stdin open so `POST …/processes/{pid}/stdin` can write to it.'),
    })
    .strict()
    // A foreground run has no pid to write to and returns only once the process is
    // already gone, so an open stdin could never be used. Rejecting is kinder than
    // accepting a flag that silently does nothing.
    .refine((body) => !body.stdin || body.background, {
      message: 'stdin is only meaningful with background: true',
      path: ['stdin'],
    })

  const RunCodeBodySchema = z
    .object({
      code: z.string().min(1).max(1_000_000).describe('Source to evaluate in the stateful kernel.'),
      language: RunCodeLanguageSchema,
      envs: EnvsSchema.optional(),
      timeoutMs: z.coerce
        .number()
        .int()
        .positive()
        .max(limits.maxCommandTimeoutMs)
        .default(limits.defaultCodeTimeoutMs),
    })
    .strict()

  const WriteFileBodySchema = z
    .object({
      path: GuestPathSchema,
      content: z.string().max(limits.bodyLimitBytes).describe('UTF-8 file contents.'),
    })
    .strict()

  const ResumeBodySchema = z
    .object({
      timeoutSeconds: sandboxLifetime
        .optional()
        .describe('New lifetime after resume; -1 means unlimited. Omitted preserves an existing unlimited lifetime, otherwise uses the service default.'),
      /**
       * Re-pause instead of killing when the new timeout expires.
       *
       * Omitted keeps whatever the sandbox was created with. Upstream reads an
       * absent field as `false`, so the control plane re-sends the recorded value
       * rather than letting a resume quietly turn an auto-pausing sandbox into one
       * that gets deleted.
       *
       * There is no `autoResume` here because upstream's resume body has no field
       * for it.
       */
      autoPause: z.boolean().optional().describe('Re-pause instead of killing when the timeout expires. Defaults to the disposition the sandbox was created with.'),
    })
    .strict()

  const SetTimeoutBodySchema = z
    .object({
      timeoutSeconds: sandboxLifetime.describe('Replacement lifetime measured from now; -1 removes the requested expiry.'),
    })
    .strict()

  /**
   * `POST /sandboxes/{id}/refresh` — a keepalive, expressed as the caller means it.
   *
   * Upstream's own refresh route takes a `duration` and sets the deadline to
   * `now + duration`, which is byte-for-byte what its timeout route does; measured
   * against a real host, the two are one operation under two names. So this body is
   * *not* a passthrough. It offers the two things a caller actually wants and
   * upstream cannot express:
   *
   * - `extendBySeconds` — add to the lifetime **still remaining**. Upstream has no
   *   way to say this: every primitive it exposes replaces the deadline, so a client
   *   wanting "five more minutes" has to read the deadline, do the arithmetic, and
   *   race itself. The service does that arithmetic where the round trip is short.
   * - omitted — reset the clock to the lifetime this sandbox was last given, so a
   *   keepalive loop does not have to remember the TTL it asked for at create.
   *
   * Both are capped by the same ceiling as `timeoutSeconds`, and the response says
   * whether the cap bit, because a keepalive that silently gets less than it asked
   * for is how a sandbox dies mid-job.
   */
  /**
   * `POST /sandboxes/{id}/fork` — copy a running sandbox into a new one.
   *
   * Not an upstream primitive. CubeAPI has no fork route; what it has is a
   * dirty-page snapshot and a create that accepts a `snap-…` id as its
   * `templateID`, so a fork is those two calls with the service holding the pieces
   * together. Measured against a real host, the result is a **full VM restore**,
   * not a copy of the disk: the child came up with the parent's tmpfs contents
   * intact and the parent's `sleep` still running under the same pid, its uptime
   * continuing from the parent's rather than restarting.
   *
   * That is why so little is configurable here. Everything about the child's
   * *inside* — its packages, its processes, its memory — is inherited and cannot be
   * chosen; only what surrounds it can. `template` is absent for the same reason:
   * the child's template *is* the snapshot.
   */
  const ForkSandboxBodySchema = z
    .object({
      /**
       * Lifetime for the child, from the moment it boots.
       *
       * Deliberately not inherited: the parent's remaining seconds are an accident
       * of when the fork happened, and a fork taken a minute before the parent
       * expired would otherwise produce a child that dies immediately.
       */
      timeoutSeconds: sandboxLifetime
        .default(limits.defaultSandboxTimeoutSeconds)
        .describe("The child's own lifetime; -1 means unlimited. Not inherited from the parent."),
      /**
       * Labels for the child. **Replaces** the parent's set rather than merging
       * with it: a fork is usually being labelled to tell it apart from its parent,
       * and a merge would keep exactly the keys that make them look identical.
       * Omitted inherits the parent's labels unchanged.
       */
      metadata: MetadataSchema.optional(),
      network: SandboxNetworkPolicySchema.optional().describe('Policy installed before the restored guest runs. Omitted inherits the parent\'s recorded policy without injected secrets; when the parent has no recorded policy the child keeps the deployment default, the same as a fresh create. Supply fresh credentials when forking a policy with injection.'),
      /**
       * Name for the intermediate snapshot, which outlives this call.
       *
       * The snapshot is the child's copy-on-write base, not a temporary: upstream
       * refuses to delete it while the child is alive (`still has 1 active runtime
       * ref(s)`), so it is named rather than anonymous and reported back so it can
       * be cleaned up once the child is gone. Omitted generates one.
       */
      snapshotName: z.string().min(1).max(128).regex(/^(?!tpl-|snap-)/, 'Snapshot names must not start with tpl- or snap-').optional(),
      snapshotMode: SnapshotModeSchema.optional().describe('full preserves memory; fs-only cold-boots the child.'),
    })
    .strict()

  const RefreshBodySchema = z
    .object({
      extendBySeconds: z.coerce
        .number()
        .int()
        .positive()
        .max(limits.maxSandboxTimeoutSeconds)
        .optional()
        .describe(
          'Seconds to add to the lifetime still remaining. Omitted resets the clock to the lifetime this sandbox was last given.',
        ),
    })
    .strict()

  /**
   * The PTY upgrade's query string. Everything a terminal needs at open time has
   * to arrive here, because a WebSocket upgrade is a GET with no body.
   *
   * `timeoutMs` is bounded by the *sandbox* ceiling rather than the command one.
   * A tty exists to outlive the commands typed into it, so the command budget is
   * the wrong yardstick; and the real cap is the sandbox's own lifetime, since a
   * reclaimed MicroVM takes its terminals with it. Environment overrides are not
   * accepted — a query string cannot carry a map, and the sandbox's create-time
   * `envs` already apply.
   */
  const PtyQuerySchema = z
    .object({
      /**
       * Undefaulted, and only meaningful as a pair.
       *
       * A new tty is created at `PTY_DEFAULT_COLS`×`PTY_DEFAULT_ROWS` when no size
       * is given, but a *reattach* is different: the daemon will not say how big an
       * existing tty is, so the server has to distinguish "the client wants 80×24"
       * from "the client did not say". In the first case it resizes the adopted tty
       * and reports the size; in the second it reports no size at all rather than
       * echoing a default back as though it were the truth.
       */
      cols: boundedIntegerParam({ label: 'cols', max: 2_000 })
        .optional()
        .describe('Terminal width in columns. Send with `rows`.'),
      rows: boundedIntegerParam({ label: 'rows', max: 2_000 })
        .optional()
        .describe('Terminal height in rows. Send with `cols`.'),
      /**
       * Reattach instead of starting a shell. The pid comes from `GET …/processes`,
       * where a PTY appears alongside background commands. Output produced while no
       * socket was attached is gone — envd streams it once, to whoever was listening.
       */
      pid: boundedIntegerParam({ label: 'pid', max: 4_194_304 })
        .optional()
        .describe('Attach to this existing PTY instead of creating one.'),
      cwd: GuestPathSchema.optional().describe('Starting directory. Defaults to the template user home.'),
      timeoutMs: boundedIntegerParam({
        label: 'timeoutMs',
        min: 1_000,
        max: limits.maxSandboxTimeoutSeconds * 1_000,
      })
        .default(limits.defaultSandboxTimeoutSeconds * 1_000)
        .describe('Guest-side lifetime of the tty process.'),
    })
    .strict()
    // Half a geometry is not a geometry: a tty resized in one dimension only would
    // wrap at a width nothing asked for.
    .refine((query) => (query.cols === undefined) === (query.rows === undefined), {
      message: 'cols and rows must be sent together',
      path: ['cols'],
    })

  // A schedule's stored create body is the same body POST /sandboxes takes —
  // bound to the same operator-tunable budgets, which is why these two live
  // in this factory rather than beside their response shapes: a deployment
  // that tightens maxSandboxTimeoutSeconds must tighten it for scheduled
  // creates in the same breath. The schema's own defaults (timeoutSeconds
  // above all) are applied at schedule-create time and stored, so every fire
  // sends a complete, deterministic body.
  const CreateScheduleBodySchema = z
    .object({
      name: z.string().min(1).max(200).optional().describe('Human label for the schedule.'),
      cron: CronExpressionSchema,
      sandbox: CreateSandboxBodySchema.describe(
        'The create body fired on schedule. Validated and defaulted exactly as POST /sandboxes would, then stored verbatim.',
      ),
      job: ScheduleJobSchema.optional().describe('Runs one command in a restricted sandbox with finite lifetime and releases it after execution.'),
      enabled: z
        .boolean()
        .default(true)
        .describe('A disabled schedule never fires; re-enabling schedules from that moment, never the backlog.'),
    })
    .strict()

  const UpdateScheduleBodySchema = z
    .object({
      name: z.string().min(1).max(200).optional(),
      cron: CronExpressionSchema.optional(),
      enabled: z.boolean().optional(),
      sandbox: CreateSandboxBodySchema.optional().describe('Replaces the stored create body wholesale.'),
      job: ScheduleJobSchema.nullable().optional().describe('Replaces the command. Set null to return to webhook-driven sandbox creation.'),
    })
    .strict()
    .refine((body) => Object.keys(body).length > 0, {
      message: 'nothing to update: set at least one of name, cron, enabled, sandbox, job',
    })

  return {
    CreateSandboxBodySchema,
    RunCommandBodySchema,
    RunCodeBodySchema,
    WriteFileBodySchema,
    ResumeBodySchema,
    SetTimeoutBodySchema,
    RefreshBodySchema,
    ForkSandboxBodySchema,
    PtyQuerySchema,
    CreateScheduleBodySchema,
    UpdateScheduleBodySchema,
  }
}

// ── Requests with structural bounds only ──────────────────────────────────

/**
 * The `Idempotency-Key` header on `POST /sandboxes` and `POST /sandboxes/{id}/fork`.
 *
 * Stripe's contract: a client-generated random value that binds one retry-safe
 * execution. The first request with a key executes and its exact response —
 * traffic token included — is replayed to any retry carrying the same key and
 * the same body for 24 hours; the same key with a different body answers 409,
 * never a silent second execution. A failed request releases its key, so a
 * retry re-attempts rather than replaying a transient failure.
 *
 * A header, not a body field, so it never pollutes the request fingerprint the
 * key is bound to — the body a retry sends is the body the first request sent.
 */
export const IdempotencyKeySchema = z
  .string()
  .min(8)
  .max(255)
  .describe('Client-chosen retry-safety key; same key + same body replays the first response.')

export const ReadFileQuerySchema = z.object({ path: GuestPathSchema }).strict()

export const CreateSnapshotBodySchema = z
  .object({
    name: z.string().min(1).max(256).regex(/^(?!tpl-|snap-)/, 'Snapshot names must not start with tpl- or snap-').optional().describe('Human-readable snapshot label.'),
    mode: SnapshotModeSchema.optional(),
    backend: SnapshotBackendInputSchema.optional().describe('Storage backend override (xfs, jfs, or cubestor; s3 was removed in CubeSandbox v0.9.1).'),
    ttlSeconds: z
      .number()
      .int()
      .min(0)
      .max(365 * 86_400)
      .optional()
      .describe('Optional lifetime in seconds from READY; 0 or omitted means no automatic expiration.'),
  })
  .strict()

export const AttachSandboxVolumeBodySchema = z
  .object({
    volumeId: VolumeNameSchema.describe('Existing persistent volume ID or name owned by this workspace.'),
    path: VolumeMountPathSchema.describe('Absolute guest mount path below "/".'),
    readOnly: z.boolean().default(false).describe('Mount the volume read-only (defaults to false).'),
  })
  .strict()

export const ResizeSandboxBodySchema = z
  .object({
    cpu: z
      .number()
      .int()
      .min(1000)
      .max(64000)
      .refine((value) => value % 1000 === 0, 'cpu must be a whole vCPU multiple in millicores (e.g. 2000, 4000)')
      .optional()
      .describe('Target CPU in millicores; scale-up only, in whole-vCPU (1000 m) steps. Omitted keeps the current CPU.'),
    memory: z
      .number()
      .int()
      .min(128)
      .max(262144)
      .refine((value) => value % 128 === 0, 'memory must be a 128 MiB multiple (ACPI DIMM hotplug step)')
      .optional()
      .describe('Target memory in MiB; scale-up only, in 128 MiB steps. Omitted keeps the current memory.'),
  })
  .strict()
  .refine((body) => body.cpu !== undefined || body.memory !== undefined, {
    message: 'Specify cpu and/or memory; at least one target is required.',
  })

export const RollbackBodySchema = z
  .object({
    snapshotId: z.string().min(1).max(256).describe('Snapshot to restore in place.'),
    backend: SnapshotBackendInputSchema.optional(),
  })
  .strict()

/**
 * `key=value` pairs, comma separated — `?metadata=env%3Dci,team%3Dcore`.
 *
 * A repeated query key or a JSON blob would both work, but this matches how the
 * metadata filter is spelled upstream and keeps a hand-written curl readable.
 * Pairs are AND-ed; a sandbox must carry every one to match.
 */
const MetadataFilterSchema = z
  .union([z.string().max(2048), z.array(z.string().max(512)).max(32)])
  .transform((value, ctx) => {
    const rawParts = Array.isArray(value)
      ? value.flatMap((entry) => entry.split(','))
      : value.split(',')
    const pairs: Record<string, string> = {}
    for (const part of rawParts) {
      if (part.length === 0) continue
      const separator = part.indexOf('=')
      if (separator <= 0) {
        ctx.addIssue({
          code: 'custom',
          message: `"${part}" is not a key=value pair`,
        })
        return z.NEVER
      }
      pairs[part.slice(0, separator)] = part.slice(separator + 1)
    }
    return pairs
  })
  .describe('Comma-separated or repeated key=value pairs a sandbox must all carry, e.g. run_id=eval-42,env=ci')

export const ListSandboxesQuerySchema = z
  .object({
    state: SandboxStateSchema.optional().describe('Filter by lifecycle state.'),
    projectId: ProjectIdSchema.optional().describe(
      'Narrow the list to one project the caller can access.',
    ),
    metadata: MetadataFilterSchema.optional(),
    // A union rather than `z.coerce.number()`: coercion types its *input* as
    // `unknown`, which infects every typed client that builds this query, and it
    // silently accepts `null` and `[]` as 0. This accepts the two spellings that
    // actually occur — a query-string digit run, or a number from a typed client.
    limit: z
      .union([z.number().int(), z.string().regex(/^\d+$/, 'limit must be a whole number')])
      .transform((value) => Number(value))
      .pipe(z.number().int().positive().max(200))
      .default(50)
      .describe('Page size, counted in sandboxes the caller owns (up to 200).'),
    nextToken: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Opaque cursor from the previous page.'),
  })
  .strict()

export const BulkKillSandboxesBodySchema = z
  .object({
    metadata: z
      .record(z.string().min(1).max(256), z.string().max(1024))
      .refine((entries) => Object.keys(entries).length >= 1 && Object.keys(entries).length <= 32, {
        message: 'At least one metadata key=value filter (and at most 32) is required for bulk kill.',
      })
      .describe('Exact key-value metadata pairs every targeted sandbox must match (AND-ed).'),
    projectId: ProjectIdSchema.optional().describe('Optional project scope for the bulk kill.'),
    state: SandboxStateSchema.optional().describe('Optional lifecycle state filter (e.g. running or paused).'),
    dryRun: z
      .boolean()
      .default(false)
      .describe('When true, returns matched sandbox IDs without terminating them.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(500)
      .describe('Maximum number of matching sandboxes to terminate in one call.'),
  })
  .strict()

/** Maximum number of sandboxes one selection-based bulk action may target. */
export const BULK_SANDBOX_ACTION_MAX_IDS = 200

/** Lifecycle operations that make sense across an explicit selection of VMs. */
export const BulkSandboxActionSchema = z.enum(['pause', 'resume', 'delete'])

export const BulkSandboxActionBodySchema = z
  .object({
    action: BulkSandboxActionSchema.describe('Lifecycle operation to apply to every listed sandbox.'),
    sandboxIds: z
      .array(SandboxIdParamsSchema.shape.sandboxId)
      .min(1)
      .max(
        BULK_SANDBOX_ACTION_MAX_IDS,
        `A bulk action may target at most ${BULK_SANDBOX_ACTION_MAX_IDS} sandboxes.`,
      )
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'sandboxIds must not contain duplicates.',
      })
      .describe('Explicit sandbox IDs to act on. Each sandbox is attempted once; failures are reported per ID.'),
    projectId: ProjectIdSchema.optional().describe(
      'Optional project scope. Sandboxes outside this project are reported as not found.',
    ),
  })
  .strict()

export const ListSandboxGroupsQuerySchema = z
  .object({
    groupBy: z
      .string()
      .min(1)
      .max(128)
      .default('run_id')
      .describe('Metadata key to group sandboxes by (default: run_id, e.g. tenant_id).'),
    projectId: ProjectIdSchema.optional().describe('Optional project filter.'),
    state: SandboxStateSchema.optional().describe('Optional lifecycle state filter.'),
    limit: z
      .union([z.number().int(), z.string().regex(/^\d+$/, 'limit must be a whole number')])
      .transform((value) => Number(value))
      .pipe(z.number().int().min(1).max(200))
      .default(50)
      .describe('Maximum number of groups returned.'),
  })
  .strict()

const INTERNAL_CONTROL_PORTS = new Set([49983, 49999])

export const PreviewPortSchema = z
  .number()
  .int()
  .min(1)
  .max(65535)
  .refine((port) => !INTERNAL_CONTROL_PORTS.has(port), {
    message: 'Internal sandbox agent ports (49983, 49999) cannot be exposed as preview URLs.',
  })

export const CreatePreviewTokenBodySchema = z
  .object({
    port: PreviewPortSchema.describe('Guest TCP/HTTP port to grant preview access to (cannot be 49983 or 49999).'),
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(900)
      .describe('Lifetime of the signed preview token in seconds (default 900s = 15m, max 24h).'),
  })
  .strict()

export const SandboxBrowserTokenScopeSchema = z.enum(['exec', 'pty', 'files', 'ports'])

export const CreateSandboxTokenBodySchema = z
  .object({
    scopes: z
      .array(SandboxBrowserTokenScopeSchema)
      .min(1)
      .max(4)
      .transform((list) => [...new Set(list)])
      .describe('Capabilities granted to this single-sandbox browser token: exec, pty, files, ports.'),
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(3600)
      .default(900)
      .describe('Token lifetime in seconds (default 900s = 15m, max 3600s = 1h).'),
    allowedPorts: z
      .array(PreviewPortSchema)
      .max(16)
      .optional()
      .describe('Optional allowlist of preview ports when `ports` scope is granted.'),
  })
  .strict()

export const WatchFilesQuerySchema = z
  .object({
    path: GuestPathSchema.default('/').describe('Guest directory path to watch.'),
    recursive: z
      .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
      .default(true)
      .describe('Watch subdirectories recursively (default true).'),
    pollIntervalMs: z
      .union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)])
      .pipe(z.number().int().min(100).max(5000))
      .default(500)
      .describe('Change detection interval in milliseconds (100-5000, default 500).'),
    token: z.string().min(1).max(2048).optional().describe('Optional scoped browser token for EventSource clients.'),
  })
  .strict()

export const ListSnapshotsQuerySchema = z
  .object({
    sandboxId: z.string().min(1).max(128).optional(),
    name: z.string().min(1).max(256).optional().describe('Filter by snapshot name or ID.'),
    limit: z.coerce.number().int().positive().max(100).optional(),
    nextToken: z.string().min(1).max(4096).optional(),
    backend: SnapshotBackendInputSchema.optional(),
  })
  .strict()

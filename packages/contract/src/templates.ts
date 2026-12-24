import { StorageBackendSchema, StoredStorageBackendSchema, TemplateLifecycleSchema, TemplateQosSchema } from './runtime.js'
/**
 * Templates — the images a sandbox can boot from, and the snapshots taken of one.
 *
 * The two are the same resource upstream. CubeAPI keeps a single registry keyed
 * by `templateID`, and a snapshot is an entry in it whose id carries a `snap-`
 * prefix; `GET /templates/snap-…` returns the same document as any other
 * template. That is not an implementation detail we can hide, and it is worth
 * knowing: it is what makes snapshot deletion possible at all, because CubeAPI
 * has no `DELETE /snapshots/{id}` but does have `DELETE /templates/{id}`.
 */
import { z } from 'zod'

import { EgressTargetSchema } from './network.js'
import { SandboxIdParamsSchema } from './primitives.js'

/** Capture only a disposable, prepared build VM; no host command or spec override. */
export const CreateTemplateFromSandboxBodySchema = z.strictObject({
  sandboxId: SandboxIdParamsSchema.shape.sandboxId,
  name: z.string().min(1).max(128).optional(),
  dockerBuildId: z.uuid().optional().describe('For a Docker preparation, require this job to be ready and cleanly stop its managed daemon before capture.'),
  prepared: z.literal(true).describe('Confirm installation has completed, capability checks passed, credentials/customer data were removed, background work stopped and sync completed. Capture preserves disk AND memory.'),
})
export type CreateTemplateFromSandboxBody = z.infer<typeof CreateTemplateFromSandboxBodySchema>

export const TemplateBuildCapabilitiesSchema = z.strictObject({
  sandboxCapture: z.boolean().describe('Whether this deployment has the private sandbox-capture adapter configured.'),
  ociImport: z.boolean().describe('Whether operator-only unmetered OCI imports are enabled.'),
  ociGuestAgentInjection: z.boolean().optional().describe('Whether automatic guest-agent (envd) injection for standard public Docker/OCI images is enabled.'),
  capturePreservesMemory: z.literal(true),
})

/**
 * Template ids and aliases share one path parameter upstream, so the shape is
 * permissive — but `..` is rejected for the same reason it is on sandbox ids:
 * the value is interpolated into a CubeAPI path, and `encodeURIComponent` leaves
 * dots alone, so `..` would survive into `new URL()` and be normalised away.
 */
export const TemplateIdParamsSchema = z.object({
  templateId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9._-]+$/, 'templateId may only contain letters, digits, dot, dash, underscore')
    .refine((value) => !value.includes('..'), { message: 'templateId must not contain ".."' })
    .describe('Template id (`tpl-…`), snapshot id (`snap-…`), or an authorized platform/workspace alias.'),
})

export const SnapshotIdParamsSchema = z.object({
  snapshotId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9._-]+$/, 'snapshotId may only contain letters, digits, dot, dash, underscore')
    .refine((value) => !value.includes('..'), { message: 'snapshotId must not contain ".."' })
    .describe('Snapshot id returned by POST /api/v1/sandboxes/{id}/snapshots'),
})

/**
 * `READY` is the only status a sandbox can boot from. The others are reported
 * verbatim rather than collapsed, because "still building" and "failed" call for
 * different things from a caller and an operator.
 */
export const TemplateSummarySchema = z.object({
  templateId: z.string(),
  status: z.string().describe('Upstream build status, e.g. READY | BUILDING | FAILED.'),
  public: z.boolean(),
  aliases: z.array(z.string()).describe('Platform alias or workspace-scoped private alias; never a grant of access.'),
  kind: z
    .enum(['template', 'snapshot'])
    .describe('Derived from the id prefix: `snap-` ids are snapshots of a running sandbox.'),
  source: z.enum(['platform', 'user', 'snapshot']).optional().describe('Platform-published catalog, private workspace build, or owned snapshot.'),
  isDefault: z
    .boolean()
    .optional()
    .describe('Whether this is the deployment default template used when sandbox creation omits `template`.'),
  canManage: z.boolean().optional().describe('Whether the caller can rebuild, alias, or delete this template.'),
  createdBy: z.enum(['user', 'velos']).optional().describe('Creator of a private workspace template. Attribution only; source controls visibility.'),
  name: z.string().optional(),
  projectId: z.string().optional().describe('Private template project, when assigned.'),
  instanceType: z.string().optional(),
  version: z.string().optional(),
  image: z.string().optional().describe('Source image reference, when upstream reports one.'),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional().describe('Most recent known template creation, rebuild request, or catalog edit; never the client refresh time.'),
  lastError: z.string().optional().describe('Set when the most recent build failed.'),
  jobId: z.string().optional().describe('Latest create/rebuild job, for build-log lookups.'),
})

export const TemplateDetailSchema = TemplateSummarySchema.extend({
  storageBackend: StoredStorageBackendSchema.optional(),
  configuredQos: TemplateQosSchema.optional(),
  networkType: z.string().optional().describe('Guest network mode chosen at build time, e.g. "tap".'),
  allowInternetAccess: z
    .boolean()
    .optional()
    .describe('Whether sandboxes from this template may reach the public internet by default.'),
  replicaCount: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Prepared replicas of this template across the fleet.'),
  cpu: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Baseline boot CPU in millicores (1000 = 1 vCPU).'),
  memory: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Baseline boot memory in MiB.'),
  maxCpu: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Maximum hotplug vCPU ceiling in millicores when built with dynamic resize.'),
  maxMemory: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Maximum hotplug memory ceiling in MiB when built with dynamic resize.'),
  diskMib: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Baseline writable rootfs size in MiB built into this template.'),
  /**
   * Upstream stores build provenance as free-form annotations on the create
   * request — kernel build, envd version, CoW backend, writable-layer size. They
   * are passed through rather than parsed: they are genuinely useful for choosing
   * a template, and inventing a typed shape for labels upstream may rename would
   * be a guess.
   */
  annotations: z
    .record(z.string(), z.string())
    .optional()
    .describe('Build provenance labels reported by CubeMaster. Advisory, not contractual.'),
})

export const ListTemplatesQuerySchema = z
  .object({
    kind: z
      .enum(['template', 'snapshot', 'all'])
      .default('template')
      .describe('Snapshots share the template registry; the default hides them.'),
    instanceType: z.string().min(1).max(64).optional(),
    source: z.enum(['platform', 'user', 'all']).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional()
      .describe('Page size after access and catalog filters. Omit both paging fields for the complete list.'),
    offset: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
      .describe('Skip this many visible entries in template ID order. Uses a page size of 50 if limit is omitted.'),
  })
  .strict()

export const ListTemplatesResponseSchema = z.object({
  templates: z.array(TemplateSummarySchema),
  nextOffset: z.number().int().nonnegative().optional(),
})

export const DeleteSnapshotResponseSchema = z.object({
  status: z.literal('deleted'),
  snapshotId: z.string(),
})

/**
 * A template build, as CubeMaster runs it.
 *
 * Not a Dockerfile pipeline: CubeMaster pulls an OCI image, unpacks it into a
 * rootfs artifact, boots it once and snapshots the result, so what a caller
 * supplies here is a container spec rather than build steps. The build phases
 * observed on a live host are `PULLING` → `UNPACKING` → `BUILDING_EXT4` →
 * `GENERATING_JSON` → `DISTRIBUTING` → `CREATING_TEMPLATE` → `REGISTERING` →
 * `READY`, and a rebuild skips straight to `SNAPSHOTTING`.
 *
 * Two measurements shape the fields below more than the upstream spec does:
 * `writableLayerSize` is documented as optional and is in fact **required** (a
 * build without it fails with `writable_layer_size is required`), so it carries a
 * default here; and `probePort` is not metadata but a **build-time gate** —
 * CubeMaster boots the container during `CREATING_TEMPLATE` and polls the probe
 * for 30 seconds, so a probe the image does not answer fails the build with
 * `connection refused` rather than producing a template that merely looks
 * unhealthy later.
 */
export const CreateTemplateBodySchema = z
  .object({
    projectId: z.string().min(1).max(128).optional().describe('Target project; omitted uses the active workspace Default project.'),
    backend: StorageBackendSchema.optional(),
    user: z.string().min(1).max(256).optional().describe('Run-as username or numeric UID, e.g. root or 1000.'),
    qos: TemplateQosSchema.optional(),
    lifecycle: TemplateLifecycleSchema.optional().describe('Optional container lifecycle hooks (postStart / preStop).'),
    image: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/, 'must be an OCI image reference')
      .describe(
        'Image to build from, e.g. `docker.io/library/alpine:latest` or a digest-pinned reference. Private registries need `registryUsername`/`registryPassword`.',
      ),
    injectGuestAgent: z
      .boolean()
      .optional()
      .describe(
        'Automatically inject the Corevelos guest agent (envd) into a standard public Docker/OCI image (e.g. SWE-bench) during template build so exec/files/PTY work natively in the container rootfs.',
      ),
    name: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Label forwarded to CubeMaster. It does **not** create an alias — set a private workspace alias explicitly with PUT /templates/{id}/alias once the build is READY.',
      ),
    cpu: z
      .number()
      .int()
      .min(100)
      .max(64000)
      .optional()
      .describe('CPU in millicores. 1000 is one core. Omitted means CubeMaster’s default.'),
    memory: z
      .number()
      .int()
      .min(128)
      .max(262144)
      .optional()
      .describe('Memory in MiB.'),
    maxCpu: z
      .number()
      .int()
      .min(1000)
      .max(64000)
      .optional()
      .describe('Maximum hotplug vCPU ceiling in millicores (x86_64 only), e.g. 8000 for 8 vCPUs.'),
    maxMemory: z
      .number()
      .int()
      .min(128)
      .max(262144)
      .optional()
      .describe('Maximum hotplug memory ceiling in MiB (x86_64 only), e.g. 8192.'),
    writableLayerSize: z
      .string()
      .regex(/^[1-9][0-9]{0,4}[MG]$/, 'must be a size like "1G" or "512M"')
      .default('1G')
      .describe(
        'Size of the guest’s writable overlay. Required by CubeMaster despite being optional upstream, so it defaults rather than failing the build.',
      ),
    env: z
      .record(z.string().min(1).max(128), z.string().max(4096))
      .optional()
      .describe(
        'Environment baked into the container spec, sent upstream as KEY=VALUE strings. Measured: it reaches the image’s **init process** (`/proc/1/environ`) but **not** commands run through this API — envd starts each one with its own minimal environment and inherits nothing from PID 1. For a variable a command can read, use `envs` on `POST /api/v1/sandboxes` or on the command itself.',
      ),
    command: z
      .array(z.string().max(1024))
      .max(64)
      .optional()
      .describe('Overrides the image ENTRYPOINT.'),
    args: z
      .array(z.string().max(1024))
      .max(64)
      .optional()
      .describe('Overrides the image CMD.'),
    exposedPorts: z
      .array(z.number().int().min(1).max(65535))
      .max(32)
      .optional()
      .describe(
        'Ports **your** application listens on. The guest-agent ports this control plane needs are added for you — a template that did not expose them would boot and then answer nothing.',
      ),
    probePort: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .optional()
      .describe(
        'HTTP port CubeMaster polls **during the build**. The build fails if nothing answers within ~30s, so only set it for an image that really serves it.',
      ),
    probePath: z
      .string()
      .min(1)
      .max(512)
      .regex(/^\/[\x21-\x7e]*$/, 'must be an absolute path with no spaces or control characters')
      .optional()
      .describe('Path for the build-time probe. Defaults upstream to /health when probePort is set.'),
    allowInternetAccess: z
      .boolean()
      .optional()
      .describe('Whether sandboxes from this template may reach the public internet by default.'),
    allowOut: z.array(EgressTargetSchema).max(256).optional(),
    denyOut: z.array(EgressTargetSchema).max(256).optional(),
    dns: z
      .array(EgressTargetSchema)
      .max(8)
      .optional()
      .describe('Nameservers for the guest resolver.'),
    registryUsername: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe('Write-only. Never echoed back by any response.'),
    registryPassword: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('Write-only. Never echoed back, never written into the guest.'),
    instanceType: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('CubeMaster instance type, e.g. "cubebox". Omitted means the deployment default.'),
  })
  .strict()
  .refine((body) => body.probePath === undefined || body.probePort !== undefined, {
    message: 'probePath needs a probePort — a path alone is not a probe',
    path: ['probePath'],
  })
  /**
   * Measured: a build carrying `memory` and no `cpu` runs for two minutes of
   * pulling and unpacking and then dies with `should provide resources.cpu param`.
   * CubeMaster validates the resources block only once it has one, so the cost of
   * omitting half of it is paid at the end of the build rather than at the request.
   */
  .refine((body) => body.memory === undefined || body.cpu !== undefined, {
    message: 'memory needs a cpu — CubeMaster rejects a half-specified resources block, but only after the pull',
    path: ['memory'],
  })
  .refine((body) => body.maxCpu === undefined || body.cpu === undefined || body.maxCpu >= body.cpu, {
    message: 'maxCpu must be greater than or equal to cpu',
    path: ['maxCpu'],
  })
  .refine((body) => body.maxMemory === undefined || body.memory === undefined || body.maxMemory >= body.memory, {
    message: 'maxMemory must be greater than or equal to memory',
    path: ['maxMemory'],
  })
  .refine(
    (body) =>
      body.registryPassword === undefined || body.registryUsername !== undefined,
    { message: 'registryPassword needs a registryUsername', path: ['registryPassword'] },
  )

/**
 * Rebuild takes no parameters, and rejecting them is deliberate.
 *
 * Upstream's body is a free-form envelope, and measurement showed why: a rebuild
 * re-materialises the template from the spec it already has (phase `SNAPSHOTTING`,
 * no image pull), and fields sent with it are **ignored** — a rebuild asking for
 * `memory: 1024` on a 512 MiB template came back still 512 MiB. Accepting them
 * silently would be the worst of both, so a caller who wants a different spec is
 * told to create a new template instead.
 */
export const RebuildTemplateBodySchema = z.object({}).strict()

/**
 * `null` or an empty string clears the alias; anything else sets it.
 *
 * The pattern is CubeMaster's own, quoted from the 400 it returns
 * (`must match ^[a-z0-9][a-z0-9-]{0,63}$`), and enforced here so a typo costs a
 * validation error instead of a round trip.
 */
export const SetTemplateAliasBodySchema = z
  .object({
    alias: z
      .union([
        z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'must match ^[a-z0-9][a-z0-9-]{0,63}$'),
        z.literal(''),
        z.null(),
      ])
      .describe('Lowercase alphanumeric and hyphens, max 64 chars. `null` or "" clears the alias.'),
  })
  .strict()

export const BuildIdParamsSchema = TemplateIdParamsSchema.extend({
  buildId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'buildId may only contain letters, digits, dot, dash, underscore')
    .refine((value) => !value.includes('..'), { message: 'buildId must not contain ".."' })
    .describe('Build id from the create/rebuild response. Upstream calls it `jobID`.'),
})

/**
 * Where a build has got to, in a form a client can switch on.
 *
 * `status` is upstream's own word and is reported verbatim; `state` is derived
 * from it, and an unrecognised status maps to `unknown` rather than being guessed
 * into one of the others — a client showing "failed" for a status CubeMaster added
 * last week would be worse than one showing "unknown".
 */
export const TemplateBuildStateSchema = z
  .enum(['queued', 'building', 'ready', 'failed', 'unknown'])
  .describe('Derived from `status`. `unknown` means upstream reported something this build of the service does not recognise.')

/**
 * Upstream build phases reported in `phase` / `message`.
 *
 * A create/reuse build walks `PULLING` → `UNPACKING` → `BUILDING_EXT4` →
 * `GENERATING_JSON` → `DISTRIBUTING` → `CREATING_TEMPLATE` → `REGISTERING` →
 * `READY` (a remote build may resume or stop at `BUILDING_EXT4`/`DISTRIBUTING`).
 * A rebuild or sandbox capture skips straight to `SNAPSHOTTING`. Phases are
 * reported verbatim rather than enum-validated: upstream adds phases, and an
 * unrecognised one should show as itself rather than fail the read.
 */
export const TemplateBuildJobSchema = z.object({
  templateId: z.string().describe('Server-generated `tpl-…` id. Present from the first response, before the build finishes.'),
  buildId: z.string().describe('Poll `GET /templates/{templateId}/builds/{buildId}/status` with this.'),
  status: z.string().describe('Upstream status verbatim, e.g. PENDING.'),
  state: TemplateBuildStateSchema,
  phase: z
    .string()
    .optional()
    .describe(
      'Build stage, e.g. PULLING | UNPACKING | BUILDING_EXT4 | GENERATING_JSON | DISTRIBUTING | CREATING_TEMPLATE | REGISTERING | SNAPSHOTTING | READY.',
    ),
  progress: z.number().int().min(0).max(100),
})

/**
 * Failure diagnostics attached to a build status (CubeSandbox v0.9.1+).
 *
 * Upstream reports the phase and step a build failed in plus a bounded tail of
 * node/container output and an operator hint. Fields are optional because an
 * older runtime sends no `diagnostics` object at all, and some causes only
 * populate a subset.
 */
export const TemplateBuildDiagnosticsSchema = z.object({
  cause: z.string().optional().describe('The line or message upstream identified as the failure cause.'),
  phase: z.string().optional().describe('Build phase in which the failure was recorded.'),
  lastCompletedStep: z.string().optional().describe('Last build step that completed before the failure.'),
  failingStep: z.string().optional().describe('Step that was running when the build failed.'),
  budgetMs: z.number().int().nonnegative().optional().describe('Timeout budget for the failing step, in milliseconds.'),
  errors: z.array(z.string()).optional().describe('Upstream error lines.'),
  stderr: z.array(z.string()).optional().describe('Bounded tail of guest/container stderr or host output.'),
  hint: z.string().optional().describe('Upstream remedy hint, e.g. checking the entrypoint shebang or interpreter path.'),
  availability: z
    .string()
    .optional()
    .describe('Whether failure output was available, truncated, rotated, unsupported or unavailable.'),
})

export const TemplateBuildStatusSchema = z.object({
  templateId: z.string(),
  buildId: z.string(),
  status: z.string().describe('Upstream status verbatim: building | ready | error.'),
  state: TemplateBuildStateSchema,
  progress: z.number().int().min(0).max(100),
  message: z
    .string()
    .optional()
    .describe('The current phase while building, and the reason once a build has failed.'),
  diagnostics: TemplateBuildDiagnosticsSchema.optional().describe(
    'Failure diagnosis from CubeSandbox v0.9.1+: cause, failing step, budget, bounded stderr/errors and a hint. Absent on older runtimes.',
  ),
})

/**
 * One structured build log event from `GET /templates/{id}/builds/{id}/logs`.
 *
 * CubeSandbox v0.9.1 emits timestamped, cursor-addressed events — container
 * stdout/stderr tails, per-node steps and CubeMaster status messages — rather
 * than only the current phase. `lines` carries the same events pre-formatted;
 * `events` keeps the structured form. Every field except `message` is optional
 * so an event emitted by a newer runtime still decodes.
 */
export const TemplateBuildLogEventSchema = z.object({
  cursor: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Stable event cursor; pass the page `nextCursor` back as `since` to continue.'),
  ts: z.string().optional().describe('Event timestamp (RFC 3339), when upstream reports one.'),
  component: z.string().optional().describe('Emitter, e.g. CubeMaster, CubeTemplateCenter or container.'),
  phase: z.string().optional().describe('Build phase the event belongs to.'),
  level: z.string().optional().describe('Severity, e.g. info | warn | error.'),
  nodeID: z.string().optional().describe('Node that produced the event, when it is node-specific.'),
  nodeIP: z.string().optional().describe('Node IP that produced the event, when it is node-specific.'),
  stream: z.string().optional().describe('Captured stream, e.g. stdout | stderr, for container log events.'),
  message: z.string().describe('Event message.'),
})

/**
 * A page of build logs (CubeSandbox v0.9.1+).
 *
 * `lines` is the formatted event transcript; `events` is the same content with
 * timestamp/component/phase/level/node/stream metadata intact. `nextCursor` and
 * `hasMore` page with the `since` query parameter. `live` carries transient
 * in-flight tails (e.g. a running container's output) that never advance the
 * durable cursor. Older runtimes return only `lines` with the current phase, so
 * every new metadata field is optional.
 */
export const TemplateBuildLogsSchema = z.object({
  templateId: z.string(),
  buildId: z.string(),
  status: z.string(),
  state: TemplateBuildStateSchema,
  progress: z.number().int().min(0).max(100),
  phase: z
    .string()
    .optional()
    .describe('Upstream build phase when logs were read, e.g. BUILDING_EXT4 | DISTRIBUTING | REGISTERING | READY.'),
  lines: z
    .array(z.string())
    .describe(
      'Formatted build events, one line per event. From v0.9.1 this includes container stdout/stderr tails and build-step progress as well as phase status lines; older runtimes report only the current phase.',
    ),
  events: z
    .array(TemplateBuildLogEventSchema)
    .optional()
    .describe('Structured build events. Omitted on older runtimes that only report phase progress.'),
  live: z
    .array(TemplateBuildLogEventSchema)
    .optional()
    .describe('Transient live events (e.g. a running container tail) that are not part of the durable cursor.'),
  nextCursor: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Cursor of the last returned durable event; pass it back as `since` to page.'),
  hasMore: z.boolean().optional().describe('True when more durable events exist after `nextCursor`.'),
  availability: z
    .string()
    .optional()
    .describe('Log availability verdict: available | truncated | rotated | empty | unsupported | unavailable.'),
})

/**
 * Query string for `GET /templates/{id}/builds/{id}/logs`.
 *
 * Mirrors CubeAPI v0.9.1's pagination: `limit` is 1–500 (upstream default 100),
 * `offset` counts from the start (max 100000) and cannot be combined with a
 * non-zero `since` cursor — `since` is an exclusive durable cursor and
 * `nextCursor` tells the caller where to continue.
 *
 * `follow=1` asks upstream for an SSE live tail. This JSON API does not proxy
 * SSE; the parameter is accepted by the schema only so the route can reject it
 * with an explicit explanation instead of silently ignoring it. Poll with
 * `since` + `hasMore` instead.
 */
export const TemplateBuildLogsQuerySchema = z
  .object({
    offset: z
      .coerce.number()
      .int()
      .min(0)
      .max(100_000)
      .optional()
      .describe('Skip this many durable events from the start. Mutually exclusive with a non-zero `since`.'),
    limit: z.coerce.number().int().min(1).max(500).optional().describe('Events per page, 1–500 (default 100).'),
    since: z
      .coerce.number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe('Exclusive durable event cursor: return events after this id. Mutually exclusive with a non-zero `offset`.'),
    level: z.string().min(1).max(64).optional().describe('Only events with this level, e.g. info | warn | error.'),
    component: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Only events from this component, e.g. container | CubeMaster.'),
    node: z.string().min(1).max(256).optional().describe('Only events for this node ID or node IP.'),
    follow: z
      .coerce.number()
      .int()
      .min(0)
      .max(1)
      .optional()
      .describe('Upstream SSE live tail (1). Not supported by this JSON API; page with `since` + `hasMore` instead.'),
  })
  .strict()
  .refine((query) => !((query.since ?? 0) > 0 && (query.offset ?? 0) > 0), {
    message: 'since and offset are mutually exclusive',
    path: ['since'],
  })

export const DeleteTemplateResponseSchema = z.object({
  status: z.literal('deleted'),
  templateId: z.string(),
})

export const AdminTemplatesResponseSchema = z.object({
  templates: z.array(TemplateSummarySchema.extend({ registered: z.boolean(), published: z.boolean() })),
})
export const PublishPlatformTemplateBodySchema = z.object({
  name: z.string().min(1).max(128),
  alias: z.union([z.string().regex(/^corevelos-[a-z0-9][a-z0-9-]{0,53}$/, 'Platform aliases must start with corevelos-'), z.literal(''), z.null()]),
  published: z.boolean(),
}).strict()

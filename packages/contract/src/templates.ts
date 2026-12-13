import { StorageBackendSchema, TemplateLifecycleSchema, TemplateQosSchema } from './runtime.js'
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
  storageBackend: StorageBackendSchema.optional(),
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
 * supplies here is a container spec rather than build steps. The phases observed
 * on a live host are `PULLING` (0%) → `UNPACKING` (20%) → `CREATING_TEMPLATE`
 * (85%) → `READY` (100%), and a rebuild skips straight to `SNAPSHOTTING`.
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

export const TemplateBuildJobSchema = z.object({
  templateId: z.string().describe('Server-generated `tpl-…` id. Present from the first response, before the build finishes.'),
  buildId: z.string().describe('Poll `GET /templates/{templateId}/builds/{buildId}/status` with this.'),
  status: z.string().describe('Upstream status verbatim, e.g. PENDING.'),
  state: TemplateBuildStateSchema,
  phase: z.string().optional().describe('Build stage, e.g. PULLING | UNPACKING | CREATING_TEMPLATE | SNAPSHOTTING.'),
  progress: z.number().int().min(0).max(100),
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
})

export const TemplateBuildLogsSchema = z.object({
  templateId: z.string(),
  buildId: z.string(),
  status: z.string(),
  state: TemplateBuildStateSchema,
  progress: z.number().int().min(0).max(100),
  lines: z
    .array(z.string())
    .describe(
      'What upstream has to say about the build. Measured to be the current phase rather than a transcript — CubeMaster reports build progress, not a captured build log — so do not expect image-build output here.',
    ),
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

/**
 * Customer templates: explicitly published platform images and durable private
 * workspace builds. Unknown native entries fail closed; every alias resolves
 * through the same project authorization as its canonical ID.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import { requireUser } from '../ports/auth.js'
import { badRequest } from '../errors.js'
import { DockerTemplateBuildParamsSchema, DockerTemplatePreparationSchema, PrepareDockerTemplateBodySchema } from '@corevelos/contract'
import { CreateTemplateFromSandboxBodySchema, IdempotencyKeySchema, TemplateBuildCapabilitiesSchema } from '@corevelos/contract'
import { z } from 'zod'
import { runIdempotent, idempotencyScope } from '../idempotency/http.js'
import {
  BuildIdParamsSchema,
  CreateTemplateBodySchema,
  DeleteTemplateResponseSchema,
  ErrorResponseSchema,
  ListTemplatesQuerySchema,
  ListTemplatesResponseSchema,
  RebuildTemplateBodySchema,
  SetTemplateAliasBodySchema,
  TemplateBuildJobSchema,
  TemplateBuildLogsSchema,
  TemplateBuildLogsQuerySchema,
  TemplateBuildStatusSchema,
  TemplateDetailSchema,
  TemplateIdParamsSchema,
} from '../schemas.js'

const templateRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.post('/docker/:sandboxId/:buildId', {
    schema: {
      tags: ['templates'], security: [{ bearerAuth: [] }],
      summary: 'Prepare an uploaded image or Dockerfile context in a funded Docker sandbox',
      description: 'Upload checksum-addressed input chunks through the ordinary sandbox files API first. Preparation runs only inside the owned disposable MicroVM and survives API restarts. Poll this URL; ready means the Docker image is loaded and temporary inputs were removed. Review and capture separately using /templates/from-sandbox. The resulting template contains a Docker runtime; the image does not replace the guest filesystem. Identical build-ID retries are safe; differing inputs return 409.',
      params: DockerTemplateBuildParamsSchema, body: PrepareDockerTemplateBodySchema,
      response: { 202: DockerTemplatePreparationSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 402: ErrorResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema, 429: ErrorResponseSchema, 500: ErrorResponseSchema, 502: ErrorResponseSchema, 503: ErrorResponseSchema },
    },
  }, async (request, reply) => reply.code(202).send(await fastify.sandboxes.prepareDockerTemplate(requireUser(request), request.params.sandboxId, request.params.buildId, request.body)))

  fastify.get('/docker/:sandboxId/:buildId', {
    schema: {
      tags: ['templates'], security: [{ bearerAuth: [] }], summary: 'Read durable image preparation state and bounded logs',
      params: DockerTemplateBuildParamsSchema,
      response: { 200: DockerTemplatePreparationSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 402: ErrorResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema, 429: ErrorResponseSchema, 500: ErrorResponseSchema, 502: ErrorResponseSchema, 503: ErrorResponseSchema },
    },
  }, async request => fastify.sandboxes.getDockerTemplatePreparation(requireUser(request), request.params.sandboxId, request.params.buildId))

  fastify.get('/capabilities', {
    schema: {
      tags: ['templates'], security: [{ bearerAuth: [] }],
      summary: 'Inspect template build paths before allocating resources',
      response: { 200: TemplateBuildCapabilitiesSchema, 401: ErrorResponseSchema, 429: ErrorResponseSchema, 500: ErrorResponseSchema },
    },
  }, async () => fastify.sandboxes.templateBuildCapabilities())

  fastify.post('/from-sandbox', {
    schema: {
      tags: ['templates'], security: [{ bearerAuth: [] }],
      summary: 'Capture a prepared build sandbox as a private template',
      description: 'Captures disk and memory using the configured operator adapter. Requires an owned, running, disposable build sandbox without volume mounts or Velos session state. Preserve the source until the asynchronous build is ready. Reuse Idempotency-Key only for identical retries. Verify a fresh revision before aliasing; READY alone is not capability verification.',
      body: CreateTemplateFromSandboxBodySchema,
      headers: z.object({ 'idempotency-key': IdempotencyKeySchema }),
      response: { 202: TemplateBuildJobSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 402: ErrorResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema, 429: ErrorResponseSchema, 500: ErrorResponseSchema, 502: ErrorResponseSchema, 503: ErrorResponseSchema },
    },
  }, async (request, reply) => {
    const user = requireUser(request)
    // Authorize even replays: switching workspace must not replay another scope's job.
    await fastify.sandboxes.assertOwnership(user, request.body.sandboxId, { allowExternalVelosRead: true })
    const result = await runIdempotent(fastify.idempotency, idempotencyScope(user, user.keyProjectId ?? null), request, 202, () => fastify.sandboxes.createTemplateFromSandbox(user, request.body), async body => fastify.sandboxes.getTemplateBuildStatus(user, body.templateId, body.buildId), user.sub)
    return reply.code(result.status as 202).send(result.body)
  })

  fastify.get(
    '/',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'List bootable templates',
        description:
          "Only a template with `status: \"READY\"` can back a sandbox. The result includes the published catalog and any workspace templates the caller can access. Request snapshots with `kind` to include accessible snapshots. Set `limit` to page the filtered results in template ID order, and pass the returned `nextOffset` as `offset` for the next page.",
        querystring: ListTemplatesQuerySchema,
        response: {
          200: ListTemplatesResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) => fastify.sandboxes.listTemplates(requireUser(request), request.query),
  )

  fastify.get(
    '/:templateId',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Describe one template or snapshot',
        description:
          'Accepts a template id, a snapshot id, or a stable alias. `annotations` carries CubeMaster build provenance (kernel build, envd version, CoW backend, writable-layer size) and is advisory — upstream may rename those labels.\n\nAnswers **404** for another tenant\u2019s template or snapshot, and also for one of the caller\u2019s own templates whose build has not finished: upstream has no document to return until then. Poll the build status instead.',
        params: TemplateIdParamsSchema,
        response: {
          200: TemplateDetailSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) =>
      fastify.sandboxes.getTemplate(requireUser(request), request.params.templateId),
  )

  fastify.post(
    '/',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Build a template from a container image',
        description:
          "Answers **202** as soon as CubeMaster has accepted the job: a build takes minutes, so poll `GET /api/v1/templates/{templateId}/builds/{buildId}/status` with the ids returned here. That response now includes `diagnostics` on failure (`cause`, failing step, bounded `errors`/`stderr`, `hint`), and `GET .../logs` is a cursor-paginated build event transcript.\n\nThis is not a Dockerfile pipeline. CubeMaster pulls the image, unpacks it into a rootfs, builds and distributes that rootfs, boots it once and snapshots the result — the phases are `PULLING` → `UNPACKING` → `BUILDING_EXT4` → `GENERATING_JSON` → `DISTRIBUTING` → `CREATING_TEMPLATE` → `REGISTERING` → `READY` — so the body is a container spec, not build steps.\n\nTwo measured facts save a wasted build. `GET /api/v1/templates/{templateId}` **404s until the build finishes**, so the id in this response is real before the template behind it exists; the list (`GET /api/v1/templates`) is where a build in flight or a failure with its `lastError` shows up. And reaching `READY` does not promise a bootable sandbox: CubeMaster wraps the image rather than adding to it, so an image with no long-lived PID 1 — a bare `alpine` — builds perfectly and then fails at `POST /api/v1/sandboxes`. Build from an image that runs a Cube guest agent if the sandbox is meant to accept commands or files.\n\nBuild-time `env` lands in the container spec and is measurably present in the guest’s init environment (`/proc/1/environ`), but **not** in commands run through this API: envd starts every command with its own minimal environment and inherits nothing from PID 1. For a variable a command can read, pass `envs` on `POST /api/v1/sandboxes` or on the command itself.\n\nThe template belongs to the caller who built it: nobody else can see, boot, rebuild, alias or reclaim it.",
        body: CreateTemplateBodySchema,
        response: {
          202: TemplateBuildJobSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          422: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const job = await fastify.sandboxes.createTemplate(requireUser(request), request.body)
      return reply.code(202).send(job)
    },
  )

  fastify.post(
    '/:templateId/rebuild',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Rebuild a template from the spec it already has',
        description:
          "Re-materialises the template without re-pulling the image — the phase reported is `SNAPSHOTTING` — which makes it useful for picking up host guest-component upgrades, and useless for changing the spec.\n\nThe body must be empty, and that is deliberate: upstream accepts fields here and **ignores them**. A rebuild asking for `memory: 1024` on a 512 MiB template was measured to come back still 512 MiB. Silently accepting them would be worse than refusing, so a caller who wants a different spec creates a new template.\n\nOnly the owner of a template built through this API may rebuild it; anything else is **404**.",
        params: TemplateIdParamsSchema,
        body: RebuildTemplateBodySchema,
        response: {
          202: TemplateBuildJobSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const job = await fastify.sandboxes.rebuildTemplate(
        requireUser(request),
        request.params.templateId,
      )
      return reply.code(202).send(job)
    },
  )

  fastify.get(
    '/:templateId/builds/:buildId/status',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Where a build has got to',
        description:
          "The one endpoint that answers throughout a build, including before the template exists.\n\n`status` is upstream's own word — `building` | `ready` | `error` — and `state` is this service's fold of it into something a client can switch on. An unrecognised status becomes `unknown` rather than being rounded to `failed`: reporting a failure for a status CubeMaster added last week would be worse than admitting ignorance.\n\n`message` carries the current phase while building and the reason once a build has failed (`failed to download layer 0: unexpected EOF`, say). `diagnostics` (CubeSandbox v0.9.1+) adds the structured failure cause: `cause`, `phase`, `lastCompletedStep`, `failingStep`, `budgetMs`, bounded `errors` and `stderr` tails, a `hint` and an `availability` verdict. It is absent on older runtimes.",
        params: BuildIdParamsSchema,
        response: {
          200: TemplateBuildStatusSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) =>
      fastify.sandboxes.getTemplateBuildStatus(
        requireUser(request),
        request.params.templateId,
        request.params.buildId,
      ),
  )

  fastify.get(
    '/:templateId/builds/:buildId/logs',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Read paginated build logs and events',
        description:
          'A cursor-paginated build transcript. CubeSandbox v0.9.1+ returns formatted `lines` plus structured `events` (timestamp/component/phase/level/node/stream metadata) and transient `live` tails; `phase`, `progress`, `nextCursor`, `hasMore` and `availability` describe the page. Page with `since=<nextCursor>` while `hasMore` is true. `limit` is 1–500 (default 100); `offset` (max 100000) skips from the start and is mutually exclusive with a non-zero `since`; `level`, `component` and `node` filter events. `follow=1` (upstream SSE live tail) is rejected because this JSON API does not proxy SSE — poll with `since`/`hasMore` instead. Older runtimes return only `lines` with the current phase, so the new metadata fields are optional.',
        params: BuildIdParamsSchema,
        querystring: TemplateBuildLogsQuerySchema,
        response: {
          200: TemplateBuildLogsSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      if (request.query.follow === 1) {
        throw badRequest(
          'follow=1 requests an SSE live tail, which this JSON API does not proxy. Poll with `since` and `hasMore` instead.',
        )
      }
      return fastify.sandboxes.getTemplateBuildLogs(
        requireUser(request),
        request.params.templateId,
        request.params.buildId,
        request.query,
      )
    },
  )

  fastify.put(
    '/:templateId/alias',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Set or clear a template alias',
        description:
          "An alias is a stable name a sandbox can boot from, so `POST /api/v1/sandboxes` with `template: \"my-runtime\"` keeps working across rebuilds.\n\nIt is a separate call for a measured reason: `name` on create is a label and does **not** become an alias, and aliasing a template that is still building answers **404** because the template does not exist until the build finishes. The sequence is build → poll to ready → alias.\n\n`null` or `\"\"` clears the alias. The pattern `^[a-z0-9][a-z0-9-]{0,63}$` is CubeMaster's own, enforced here so a typo costs a validation error instead of a round trip.",
        params: TemplateIdParamsSchema,
        body: SetTemplateAliasBodySchema,
        response: {
          200: TemplateDetailSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) =>
      fastify.sandboxes.setTemplateAlias(
        requireUser(request),
        request.params.templateId,
        request.body.alias,
      ),
  )

  fastify.delete(
    '/:templateId',
    {
      schema: {
        tags: ['templates'],
        security: [{ bearerAuth: [] }],
        summary: 'Reclaim a template built through this API',
        description:
          "Only those. A platform or unregistered image answers **404** — reclaiming the deployment's base image on one caller's request would take every other tenant's sandboxes with it. A **failed** build is deletable for the same reason it is listable: it holds an artifact and a registry row, and leaving it as the only trace of a mistyped image would make the catalog grow forever.\n\nThe delete is synchronous upstream, so 200 means the extents are released rather than queued. Answers **409** while a sandbox is still booted from the template (naming what to kill first), while a build or snapshot operation for it is in progress (retry once it finishes), or when the identifier resolves ambiguously to multiple snapshots or to both a template alias and a snapshot name. A **400** is an invalid deletion request; a **503** carries `Retry-After` when the control plane is temporarily unable to reclaim storage. Ownership is retained on these failures so the delete can be retried.",
        params: TemplateIdParamsSchema,
        response: {
          200: DeleteTemplateResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
          500: ErrorResponseSchema,
          502: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request) =>
      fastify.sandboxes.deleteTemplate(requireUser(request), request.params.templateId),
  )
}

export default templateRoutes

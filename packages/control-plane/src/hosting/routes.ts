import { stripTrailingSlashes } from '../text-normalize.js'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FastifyReply } from 'fastify'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import {
  BindHostedServiceSchema, CreateHostedServiceSchema, HostedDomainConnectCallbackSchema, HostedDomainConnectResultSchema,
  HostedDomainConnectSchema, HostedDomainSchema, HostedHostnameSchema,
  HostedServiceIdSchema, HostedServiceSchema, HostingConnectorSchema, HostingListSchema, ProjectIdSchema,
  CreateHostedReleaseSchema, HostedBuildLogsSchema, HostedReleaseListSchema, HostedReleaseLogsSchema, HostedReleaseSchema,
  HostedEnvironmentSchema, HostedEnvironmentPatchSchema, HostedEnvironmentImportSchema, HostedEnvironmentRevisionsSchema,
  HostedEnvironmentRotationSchema, HostedEnvironmentRotationResultSchema,
  GitHubBranchesResponseSchema, GitHubConnectCallbackSchema, GitHubConnectResultSchema, GitHubConnectStartSchema,
  GitHubConnectUrlSchema, GitHubInstallationIdSchema, GitHubInstallationSchema, GitHubRepositoriesResponseSchema,
  HostedServiceSourceSchema, RedeployHostedServiceSchema, ResizeHostedServiceResponseSchema, ResizeHostedServiceSchema, RetryHostedReleaseSchema, UpdateHostedServiceSourceSchema,
  HostedGitHubRepositoryNameSchema, HostedPortSuggestionRequestSchema, HostedPortSuggestionSchema, HostedPublicGitHubRepoSchema,
  ResolveHostedImageRequestSchema, ResolveHostedImageResponseSchema,
  CatalogAppIdSchema, CatalogDeploymentSchema, DeployCatalogAppSchema, HostedCatalogSchema,
  HostedDeployHookStatusSchema, HostedDeployHookRotateResponseSchema, TriggerHostedDeploySchema,
  HostedDeployHookTriggerResponseSchema,
} from '@corevelos/contract'
import { requireUser, type AuthActor } from '../ports/auth.js'
import { noopResourcePolicyHooks, type ResourcePolicyHooks } from '../ports/policy.js'
import type { HostingEdgeDnsAdapter, HostingImageReclaimer } from '../ports/hosting.js'
import { AppError, badRequest, conflict, forbidden, notFound } from '../errors.js'
import type { Db } from '../db/pool.js'
import type { HostingConfig } from './config.js'
import { edgeAuthorized, edgeQuery, edgeResult, HostingService } from './service.js'
import { connectorSource, preparePublisher } from './install.js'
import { HostedReleaseRunner, readHostedReleaseLogs } from './releaseRunner.js'
import { parseEnvironmentImport } from './environment.js'

const params = z.object({ id: HostedServiceIdSchema })
const domainParams = params.extend({ hostname: HostedHostnameSchema })
const releaseParams = params.extend({ releaseId: z.uuid() })
const installationParams = z.object({ installationId: z.coerce.number().pipe(GitHubInstallationIdSchema) })
const branchParams = installationParams.extend({
  owner: z.string().min(1).max(39).regex(/^[A-Za-z0-9-]+$/),
  repo: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/),
})
const registryParams = params.extend({ registry: z.string().toLowerCase().max(259).refine(value => {
  const match = /^([^:]+)(?::([1-9][0-9]{0,4}))?$/.exec(value)
  return Boolean(match && HostedHostnameSchema.safeParse(match[1]).success && (!match[2] || Number(match[2]) <= 65535))
}, 'Enter a registry hostname with an optional port.') })
const tags = ['hosting']
const security = [{ bearerAuth: [] }]

export const hostingRoutes: FastifyPluginAsyncZod<{
  db: Db
  hosting: HostingConfig
  services?: HostingService
  policy?: ResourcePolicyHooks
  edgeDns?: HostingEdgeDnsAdapter
  imageReclaims?: HostingImageReclaimer
  maxSandboxTimeoutSeconds?: number
  /** Public API origin used to build user-facing deploy hook URLs; falls back to the request origin. */
  publicApiUrl?: string
}> = async (app, { db, hosting, services: providedServices, policy: providedPolicy, edgeDns, imageReclaims, maxSandboxTimeoutSeconds, publicApiUrl }) => {
  const policy: ResourcePolicyHooks = providedPolicy ?? app.policy ?? noopResourcePolicyHooks
  const services = providedServices ?? new HostingService(db, app.projects, hosting, {
    policy,
    ...(edgeDns ? { edgeDns } : {}),
    ...(app.onboarding ? { onboarding: app.onboarding } : {}),
  })
  const canManageEnvironment = (actor: AuthActor, projectId: string) =>
    actor.viaApiKey ? Promise.resolve(false) : app.projects.canManageProject(actor, projectId)
  const requireEnvironmentManager = async (actor: AuthActor, id: string) => {
    const service = await services.get(actor, id)
    if (!await canManageEnvironment(actor, service.projectId)) {
      throw forbidden('Sign in as a project administrator or owner to change hosted environment values.')
    }
  }
  const enabled = hosting.HOSTING_RELEASES_ENABLED === 'true'
  if (enabled) {
    const runner = new HostedReleaseRunner(
      services,
      app.sandboxes,
      app.keys,
      app.log,
      hosting,
      imageReclaims,
      policy,
      maxSandboxTimeoutSeconds,
      app.audit,
    )
    app.addHook('onListen', async () => { runner.start() })
    app.addHook('onClose', async () => { await runner.close() })
  }

  app.post('/edge', {
    config: { rateLimit: false },
    bodyLimit: 2048,
    onRequest: async request => {
      if (!edgeAuthorized(request.headers.authorization, hosting.HOSTING_EDGE_TOKEN)) throw notFound('Route not found.')
    },
    schema: { hide: true, body: edgeQuery, response: { 200: z.object({ route: edgeResult.nullable() }) } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (request.body.kind === 'health') await db.query('SELECT 1 FROM hosted_services LIMIT 1')
    return { route: await services.edge(request.body, async sandboxId => {
      try {
        return (await app.sandboxes.probeDriver.getInfo(sandboxId)).state === 'running'
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) return false
        throw error
      }
    }) }
  })

  // Deploy hooks are unauthenticated by design: the secret URL is the
  // credential an external CI system holds. Only the token's SHA-256 digest
  // is stored, and unknown, revoked and deleted-service hooks all answer the
  // same 404.
  const deployHookParams = z.object({ token: z.string().min(1).max(200) })
  const triggerDeployHook = async (token: string, rawInput: unknown, reply: FastifyReply) => {
    const parsed = TriggerHostedDeploySchema.safeParse(rawInput ?? {})
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid deploy hook request.')
    }
    const { release, actor } = await services.triggerDeployHook(token, parsed.data)
    app.audit.record(actor, {
      action: 'hosting.deploy_hook.trigger',
      resourceType: 'hosted_service',
      resourceId: release.serviceId,
      details: {
        releaseId: release.id,
        ...(parsed.data.ref !== undefined ? { ref: parsed.data.ref } : {}),
        ...(parsed.data.image !== undefined ? { image: parsed.data.image } : {}),
      },
    })
    reply.header('Cache-Control', 'no-store')
    return reply.code(202).send({ serviceId: release.serviceId, releaseId: release.id, status: release.status })
  }
  app.post('/deploy-hooks/:token', {
    bodyLimit: 4096,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { hide: true, params: deployHookParams, response: { 202: HostedDeployHookTriggerResponseSchema } },
  }, (request, reply) => {
    const pick = (value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
      const record = value as Record<string, unknown>
      return Object.fromEntries(['ref', 'image', 'requestId']
        .filter(key => record[key] !== undefined).map(key => [key, record[key]]))
    }
    return triggerDeployHook(request.params.token, { ...pick(request.query), ...pick(request.body) }, reply)
  })
  app.get('/deploy-hooks/:token', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { hide: true, params: deployHookParams, response: { 202: HostedDeployHookTriggerResponseSchema } },
  }, (request, reply) => {
    const pick = (value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
      const record = value as Record<string, unknown>
      return Object.fromEntries(['ref', 'image', 'requestId']
        .filter(key => record[key] !== undefined).map(key => [key, record[key]]))
    }
    return triggerDeployHook(request.params.token, pick(request.query), reply)
  })

  await app.register(async management => {
    management.addHook('preHandler', management.authenticate)
    management.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
    const routes = management.withTypeProvider<import('fastify-type-provider-zod').ZodTypeProvider>()
    routes.get('/connector', { schema: { tags, security } }, async (_request, reply) => {
      const source = await readFile(connectorSource)
      return reply.header('content-disposition', 'attachment; filename="corevelos-hosting-connector.py"')
        .type('application/octet-stream').send(source)
    })
    routes.get('/catalog', {
      schema: { tags, security, response: { 200: HostedCatalogSchema } },
    }, () => services.catalog(id => app.sandboxes.getTemplateBounds(id)))
    routes.post('/catalog/:appId/deploy', {
      bodyLimit: 4096,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags, security, params: z.object({ appId: CatalogAppIdSchema }),
        body: DeployCatalogAppSchema, response: { 202: CatalogDeploymentSchema } },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const result = await services.deployCatalog(actor, app.sandboxes, request.params.appId, request.body)
      app.audit.record(actor, { action: 'hosting.catalog.deploy', resourceType: 'hosted_service', resourceId: result.service.id,
        details: { appId: request.params.appId, releaseId: result.release.id } })
      return reply.code(202).send(result)
    })
    routes.get('/services', {
      schema: { tags, security, querystring: z.object({ projectId: ProjectIdSchema.optional() }), response: { 200: HostingListSchema } },
    }, request => services.list(requireUser(request), request.query.projectId, id => app.sandboxes.getTemplateBounds(id)))
    routes.get('/services/:id', {
      schema: { tags, security, params, response: { 200: HostedServiceSchema } },
    }, request => services.get(requireUser(request), request.params.id))
    routes.post('/services', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags, security, body: CreateHostedServiceSchema,
        querystring: z.object({ requireNew: z.literal('true').optional() }), response: { 201: HostedServiceSchema } },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const service = await services.create(actor, request.body, request.query.requireNew === 'true')
      app.audit.record(actor, { action: 'hosting.service.create', resourceType: 'hosted_service', resourceId: service.id })
      return reply.code(201).send(service)
    })
    routes.get('/services/:id/releases', {
      schema: { tags, security, params, querystring: z.object({ before: z.uuid().optional() }),
        response: { 200: HostedReleaseListSchema } },
    }, async request => {
      await services.get(requireUser(request), request.params.id)
      return services.releases.list(request.params.id, request.query.before)
    })
    routes.get('/services/:id/environment', {
      schema: { tags, security, params, response: { 200: HostedEnvironmentSchema } },
    }, async request => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      const data = await services.environment.get(request.params.id)
      return { ...data, canManage: await canManageEnvironment(actor, service.projectId) }
    })
    routes.patch('/services/:id/environment', {
      bodyLimit: 512_000,
      schema: { tags, security, params, body: HostedEnvironmentPatchSchema, response: { 200: HostedEnvironmentSchema } },
    }, async request => {
      const actor = requireUser(request)
      await requireEnvironmentManager(actor, request.params.id)
      const changed = await services.environment.patch(request.params.id, request.body)
      app.audit.record(actor, { action: 'hosting.environment.update', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { revision: changed.draftRevision, entryNames: request.body.changes.map(entry => entry.name) } })
      return { ...changed, canManage: true }
    })
    routes.post('/services/:id/environment/import', {
      bodyLimit: 512_000,
      schema: { tags, security, params, body: HostedEnvironmentImportSchema, response: { 200: HostedEnvironmentSchema } },
    }, async request => {
      const actor = requireUser(request)
      await requireEnvironmentManager(actor, request.params.id)
      const changes = parseEnvironmentImport(request.body.dotenv, request.body.kind)
      const changed = await services.environment.patch(request.params.id, { baseRevision: request.body.baseRevision, changes })
      app.audit.record(actor, { action: 'hosting.environment.import', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { revision: changed.draftRevision, entryNames: changes.map(entry => entry.name) } })
      return { ...changed, canManage: true }
    })
    routes.get('/services/:id/environment/revisions', {
      schema: { tags, security, params, querystring: z.object({ before: z.uuid().optional() }),
        response: { 200: HostedEnvironmentRevisionsSchema } },
    }, async request => {
      await services.get(requireUser(request), request.params.id)
      return services.environment.list(request.params.id, request.query.before)
    })
    routes.delete('/services/:id/environment/revisions/:revisionId', {
      schema: { tags, security, params: params.extend({ revisionId: z.uuid() }) },
    }, async (request, reply) => {
      const actor = requireUser(request)
      await requireEnvironmentManager(actor, request.params.id)
      await services.environment.revoke(request.params.id, request.params.revisionId)
      app.audit.record(actor, { action: 'hosting.environment.revoke', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { revision: request.params.revisionId } })
      return reply.code(204).send()
    })
    routes.post('/services/:id/environment/revisions/revoke-older', {
      schema: { tags, security, params, body: HostedEnvironmentRotationSchema, response: { 200: HostedEnvironmentRotationResultSchema } },
    }, async request => {
      const actor = requireUser(request)
      await requireEnvironmentManager(actor, request.params.id)
      const revoked = await services.environment.revokeOlder(request.params.id, request.body.keepRevision)
      app.audit.record(actor, { action: 'hosting.environment.revoke_older', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { keptRevision: request.body.keepRevision, revoked } })
      return { revoked }
    })
    routes.get('/services/:id/registries', {
      schema: { tags, security, params, response: { 200: z.array(z.object({ registry: z.string(), updatedAt: z.iso.datetime() })) } },
    }, async request => {
      const service = await services.get(requireUser(request), request.params.id)
      return services.registries.list(service.id)
    })
    routes.put('/services/:id/registries/:registry', {
      schema: { tags, security, params: registryParams, body: z.strictObject({
        username: z.string().min(1).max(255).regex(/^[^:\x00-\x20\x7f]+$/),
        password: z.string().min(1).max(4096),
      }) },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      await services.registries.put(service.id, request.params.registry, request.body.username, request.body.password)
      app.audit.record(actor, { action: 'hosting.registry.set', resourceType: 'hosted_service', resourceId: service.id,
        details: { registry: request.params.registry } })
      return reply.code(204).send()
    })
    routes.delete('/services/:id/registries/:registry', {
      schema: { tags, security, params: registryParams },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      await services.registries.delete(service.id, request.params.registry)
      app.audit.record(actor, { action: 'hosting.registry.delete', resourceType: 'hosted_service', resourceId: service.id,
        details: { registry: request.params.registry } })
      return reply.code(204).send()
    })
    routes.get('/services/:id/releases/:releaseId', {
      schema: { tags, security, params: releaseParams, response: { 200: HostedReleaseSchema } },
    }, async request => {
      await services.get(requireUser(request), request.params.id)
      return services.releases.get(request.params.id, request.params.releaseId)
    })
    routes.get('/services/:id/releases/:releaseId/logs', {
      schema: { tags, security, params: releaseParams, response: { 200: HostedReleaseLogsSchema } },
    }, async request => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      const release = await services.releases.get(request.params.id, request.params.releaseId)
      if (!release.sandboxId) throw conflict('No runtime is available for this release.')
      const entries = await services.environment.runtimeValues(service.id, release.environmentRevision ?? null)
      const secrets = entries.filter(entry => entry.kind === 'secret').map(entry => entry.value)
      const kind = release.spec.source.kind === 'template' ? 'template' : 'image'
      return { output: await readHostedReleaseLogs(app.sandboxes, actor, release.sandboxId, kind, secrets) }
    })
    routes.get('/services/:id/releases/:releaseId/build-logs', {
      schema: { tags, security, params: releaseParams, response: { 200: HostedBuildLogsSchema } },
    }, async request => {
      await services.get(requireUser(request), request.params.id)
      return services.releases.buildLogs(request.params.id, request.params.releaseId)
    })
    routes.post('/services/:id/releases', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags, security, params, body: CreateHostedReleaseSchema, response: { 202: HostedReleaseSchema } },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      if (!enabled) throw conflict('Managed releases are disabled.')
      if (request.body.spec.source.kind === 'image' && !hosting.HOSTING_RELEASE_DOCKER_TEMPLATE) {
        throw conflict('OCI deployments are disabled.')
      }
      if (request.body.spec.source.kind === 'github' && !hosting.HOSTING_BUILD_TEMPLATE) {
        throw conflict('GitHub source builds are disabled.')
      }
      if (request.body.spec.source.kind === 'github') {
        const buildPolicy = await policy.getBuildEntitlements?.(policy.subjectOf(actor)) ?? null
        await services.releases.assertBuildAttemptAllowed(actor, buildPolicy)
      }
      if (request.body.spec.source.kind === 'github' && request.body.spec.source.installationId) {
        await services.assertServiceInstallation(actor, service.projectId, request.body.spec.source.installationId)
      }
      const runtimeTemplate = request.body.spec.source.kind === 'template'
        ? request.body.spec.source.templateId
        : hosting.HOSTING_RELEASE_DOCKER_TEMPLATE
      await app.sandboxes.validateHostedCompute(actor, {
        ...(runtimeTemplate ? { template: runtimeTemplate } : {}),
        ...(request.body.spec.cpu !== undefined ? { cpu: request.body.spec.cpu } : {}),
        ...(request.body.spec.memory !== undefined ? { memory: request.body.spec.memory } : {}),
        ...(request.body.spec.rootfsSize !== undefined ? { rootfsSize: request.body.spec.rootfsSize } : {}),
        isReplacement: Boolean(service.sandboxId),
      })
      const release = await services.releases.enqueue(actor, service.id, request.body.requestId, request.body.spec)
      if (
        request.body.spec.cpu !== undefined ||
        request.body.spec.memory !== undefined ||
        request.body.spec.rootfsSize !== undefined
      ) {
        await services.setServiceCompute(
          service.id,
          request.body.spec.cpu ?? service.cpu ?? null,
          request.body.spec.memory ?? service.memory ?? null,
          request.body.spec.rootfsSize ?? service.rootfsSize ?? null,
        )
      }
      if (request.body.spec.source.kind === 'github' && request.body.spec.source.installationId &&
          !/^[a-f0-9]{40}$/.test(request.body.spec.source.ref)) {
        await services.saveServiceSource(actor, service.id, {
          installationId: request.body.spec.source.installationId,
          repository: request.body.spec.source.repository,
          branch: request.body.spec.source.ref,
          directory: request.body.spec.source.directory ?? null,
          builder: request.body.spec.source.builder,
          dockerfile: request.body.spec.source.dockerfile ?? null,
          readinessPath: request.body.spec.readinessPath ?? null,
          targetPort: request.body.spec.targetPort,
          command: request.body.spec.command ?? null,
          cpu: request.body.spec.cpu ?? null,
          memory: request.body.spec.memory ?? null,
          rootfsSize: request.body.spec.rootfsSize ?? null,
          autoDeploy: request.body.autoDeploy ?? true,
          ...(request.body.prPreviews !== undefined ? { prPreviews: request.body.prPreviews } : {}),
          ...(request.body.waitForCi !== undefined ? { waitForCi: request.body.waitForCi } : {}),
          ...(request.body.cancelInProgress !== undefined ? { cancelInProgress: request.body.cancelInProgress } : {}),
          ...(request.body.buildPaths !== undefined ? { buildPaths: request.body.buildPaths } : {}),
          ...(request.body.ignoredPaths !== undefined ? { ignoredPaths: request.body.ignoredPaths } : {}),
        })
      }
      app.audit.record(actor, { action: 'hosting.release.create', resourceType: 'hosted_service', resourceId: service.id,
        details: { releaseId: release.id } })
      app.onboarding?.markAppCreated(actor.sub)
      return reply.code(202).send(release)
    })
    routes.post('/services/:id/releases/:releaseId/retry', {
      schema: { tags, security, params: releaseParams, body: RetryHostedReleaseSchema, response: { 202: HostedReleaseSchema } },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      if (!enabled || !hosting.HOSTING_RELEASE_DOCKER_TEMPLATE) throw conflict('Managed image releases are disabled.')
      const release = await services.releases.enqueue(actor, service.id, request.body.requestId, request.params.releaseId, true, {
        retryPublished: true, retryTargetPort: request.body.targetPort,
      })
      app.audit.record(actor, { action: 'hosting.release.retry', resourceType: 'hosted_service', resourceId: service.id,
        details: { releaseId: release.id, sourceReleaseId: request.params.releaseId } })
      return reply.code(202).send(release)
    })
    routes.post('/services/:id/redeploy', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags, security, params, body: RedeployHostedServiceSchema, response: { 202: HostedReleaseSchema } },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const release = await services.redeploy(actor, request.params.id, request.body.requestId)
      app.audit.record(actor, { action: 'hosting.release.redeploy', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { releaseId: release.id } })
      return reply.code(202).send(release)
    })
    routes.post('/services/:id/resize', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags, security, params, body: ResizeHostedServiceSchema,
        response: { 200: ResizeHostedServiceResponseSchema, 202: ResizeHostedServiceResponseSchema },
      },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const result = await services.resize(actor, app.sandboxes, request.params.id, request.body)
      app.audit.record(actor, {
        action: 'hosting.service.resize', resourceType: 'hosted_service', resourceId: request.params.id,
        details: {
          cpu: request.body.cpu,
          memory: request.body.memory,
          ...(request.body.rootfsSize !== undefined ? { rootfsSize: request.body.rootfsSize } : {}),
          ...(result.release ? { releaseId: result.release.id } : {}),
        },
      })
      return reply.code(result.release ? 202 : 200).send(result)
    })
    routes.put('/services/:id/source', {
      schema: { tags, security, params, body: UpdateHostedServiceSourceSchema, response: { 200: HostedServiceSourceSchema } },
    }, async request => {
      const actor = requireUser(request)
      if (request.body.cpu != null || request.body.memory != null || request.body.rootfsSize != null) {
        await app.sandboxes.validateHostedCompute(actor, {
          ...(hosting.HOSTING_RELEASE_DOCKER_TEMPLATE ? { template: hosting.HOSTING_RELEASE_DOCKER_TEMPLATE } : {}),
          ...(request.body.cpu != null ? { cpu: request.body.cpu } : {}),
          ...(request.body.memory != null ? { memory: request.body.memory } : {}),
          ...(request.body.rootfsSize != null ? { rootfsSize: request.body.rootfsSize } : {}),
          isReplacement: true,
        })
      }
      const saved = await services.saveServiceSource(actor, request.params.id, request.body)
      app.audit.record(actor, { action: 'hosting.source.update', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { repository: saved.repository, branch: saved.branch, autoDeploy: saved.autoDeploy } })
      return saved
    })
    // The secret URL points at the hosting plugin's own prefix; derive it from
    // the management route instead of assuming a fixed API mount point.
    const deployHookUrl = (request: { url: string; protocol: string; host: string }, token: string) => {
      const marker = request.url.indexOf('/services/')
      const prefix = marker >= 0 ? request.url.slice(0, marker) : ''
      // PUBLIC_API_URL is optional in self-hosted/Cloud configs; a blank value
      // must fall back to the request origin instead of producing a relative URL.
      const configuredOrigin = publicApiUrl?.trim()
      const origin = stripTrailingSlashes(configuredOrigin || `${request.protocol}://${request.host}`)
      return `${origin}${prefix}/deploy-hooks/${token}`
    }
    const requireDeployHookManager = async (actor: AuthActor, serviceId: string) => {
      const service = await services.get(actor, serviceId)
      if (!await canManageEnvironment(actor, service.projectId)) {
        throw forbidden('Sign in as a project administrator or owner to manage deploy hooks.')
      }
      return service
    }
    routes.get('/services/:id/deploy-hook', {
      schema: { tags, security, params, response: { 200: HostedDeployHookStatusSchema } },
    }, async request => ({ hook: await services.getDeployHook(requireUser(request), request.params.id) }))
    routes.put('/services/:id/deploy-hook', {
      schema: { tags, security, params, response: { 200: HostedDeployHookRotateResponseSchema } },
    }, async request => {
      const actor = requireUser(request)
      await requireDeployHookManager(actor, request.params.id)
      const { hook, token } = await services.rotateDeployHook(actor, request.params.id)
      app.audit.record(actor, { action: 'hosting.deploy_hook.rotate', resourceType: 'hosted_service', resourceId: request.params.id })
      return { ...hook, url: deployHookUrl(request, token) }
    })
    routes.delete('/services/:id/deploy-hook', {
      schema: { tags, security, params },
    }, async (request, reply) => {
      const actor = requireUser(request)
      await requireDeployHookManager(actor, request.params.id)
      await services.revokeDeployHook(actor, request.params.id)
      app.audit.record(actor, { action: 'hosting.deploy_hook.revoke', resourceType: 'hosted_service', resourceId: request.params.id })
      return reply.code(204).send()
    })
    routes.delete('/services/:id/source', {
      schema: { tags, security, params },
    }, async (request, reply) => {
      const actor = requireUser(request)
      await services.deleteServiceSource(actor, request.params.id)
      app.audit.record(actor, { action: 'hosting.source.delete', resourceType: 'hosted_service', resourceId: request.params.id })
      return reply.code(204).send()
    })
    routes.get('/github/installations', {
      schema: { tags, security, response: { 200: z.array(GitHubInstallationSchema) } },
    }, request => services.listGitHubInstallations(requireUser(request)))
    routes.post('/github/connect', {
      schema: { tags, security, body: GitHubConnectStartSchema, response: { 200: GitHubConnectUrlSchema } },
    }, request => services.startGitHubConnect(requireUser(request), request.body))
    routes.post('/github/callback', {
      schema: { tags, security, body: GitHubConnectCallbackSchema, response: { 200: GitHubConnectResultSchema } },
    }, async request => {
      const actor = requireUser(request)
      const result = await services.completeGitHubConnect(actor, request.body)
      if (result.status === 'connected' && result.installation) {
        app.audit.record(actor, { action: 'hosting.github.connect', resourceType: 'github_installation',
          resourceId: String(result.installation.installationId), details: { accountLogin: result.installation.accountLogin } })
      }
      return result
    })
    routes.delete('/github/installations/:installationId', {
      schema: { tags, security, params: installationParams },
    }, async (request, reply) => {
      const actor = requireUser(request)
      await services.disconnectGitHubInstallation(actor, request.params.installationId)
      app.audit.record(actor, { action: 'hosting.github.disconnect', resourceType: 'github_installation',
        resourceId: String(request.params.installationId) })
      return reply.code(204).send()
    })
    routes.get('/github/installations/:installationId/repositories', {
      schema: { tags, security, params: installationParams,
        querystring: z.object({ page: z.coerce.number().int().min(1).max(100).default(1), q: z.string().max(100).optional() }),
        response: { 200: GitHubRepositoriesResponseSchema } },
    }, request => services.listGitHubRepositories(requireUser(request), request.params.installationId, request.query.page, request.query.q))
    routes.get('/github/installations/:installationId/repos/:owner/:repo/branches', {
      schema: { tags, security, params: branchParams, response: { 200: GitHubBranchesResponseSchema } },
    }, request => services.listGitHubBranches(requireUser(request), request.params.installationId, request.params.owner, request.params.repo))
    routes.post('/github/port-suggestion', {
      bodyLimit: 128 * 1024,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags, security, body: HostedPortSuggestionRequestSchema, response: { 200: HostedPortSuggestionSchema } },
    }, request => {
      if (!enabled || !hosting.HOSTING_BUILD_TEMPLATE) throw conflict('GitHub source builds are disabled.')
      return services.suggestGitHubPort(requireUser(request), request.body)
    })
    routes.get('/github/public-repo', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags,
        security,
        querystring: z.strictObject({ projectId: ProjectIdSchema, repository: HostedGitHubRepositoryNameSchema }),
        response: { 200: HostedPublicGitHubRepoSchema },
      },
    }, request => {
      if (!enabled || !hosting.HOSTING_BUILD_TEMPLATE) throw conflict('GitHub source builds are disabled.')
      return services.inspectPublicGitHubRepo(requireUser(request), request.query.projectId, request.query.repository)
    })
    routes.post('/images/resolve', {
      bodyLimit: 16 * 1024,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags,
        security,
        body: ResolveHostedImageRequestSchema,
        response: { 200: ResolveHostedImageResponseSchema },
      },
    }, request => {
      if (!enabled || !hosting.HOSTING_RELEASE_DOCKER_TEMPLATE) throw conflict('OCI deployments are disabled.')
      return services.resolveImage(requireUser(request), request.body)
    })
    routes.post('/services/:id/releases/:releaseId/rollback', {
      schema: { tags, security, params: releaseParams, body: z.strictObject({ requestId: z.uuid(), useCurrentEnvironment: z.boolean().default(false) }), response: { 202: HostedReleaseSchema } },
    }, async (request, reply) => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      if (!enabled) throw conflict('Managed releases are disabled.')
      const release = await services.releases.enqueue(actor, service.id, request.body.requestId, request.params.releaseId, request.body.useCurrentEnvironment)
      app.audit.record(actor, { action: 'hosting.release.rollback', resourceType: 'hosted_service', resourceId: service.id,
        details: { releaseId: release.id, rollbackFrom: release.rollbackFrom } })
      return reply.code(202).send(release)
    })
    routes.delete('/services/:id/releases/:releaseId', {
      schema: { tags, security, params: releaseParams, response: { 200: HostedReleaseSchema } },
    }, async request => {
      const actor = requireUser(request)
      const service = await services.get(actor, request.params.id)
      const release = await services.releases.cancel(service.id, request.params.releaseId)
      app.audit.record(actor, { action: 'hosting.release.cancel', resourceType: 'hosted_service', resourceId: service.id,
        details: { releaseId: release.id } })
      return release
    })
    routes.put('/services/:id/binding', {
      schema: { tags, security, params, body: BindHostedServiceSchema,
        querystring: z.object({ initial: z.literal('true').optional() }), response: { 200: HostingConnectorSchema } },
    }, async request => {
      const actor = requireUser(request)
      const connector = await services.bind(actor, request.params.id, request.body.sandboxId,
        id => app.sandboxes.getSandbox(actor, id),
        request.body.startConnector ? (id, port) => preparePublisher(app.sandboxes, actor, id, port) : undefined,
        request.query.initial === 'true')
      app.audit.record(actor, { action: 'hosting.service.bind', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { sandboxId: request.body.sandboxId } })
      return connector
    })
    routes.delete('/services/:id/binding', { schema: { tags, security, params } }, async (request, reply) => {
      const actor = requireUser(request)
      await services.disconnect(actor, request.params.id)
      app.audit.record(actor, { action: 'hosting.service.disconnect', resourceType: 'hosted_service', resourceId: request.params.id })
      return reply.code(204).send()
    })
    routes.post('/services/:id/client', {
      schema: { tags, security, params, response: { 200: HostingConnectorSchema } },
    }, async request => {
      const actor = requireUser(request)
      const connector = await services.privateCredentials(actor, request.params.id)
      app.audit.record(actor, { action: 'hosting.client.rotate', resourceType: 'hosted_service', resourceId: request.params.id })
      return connector
    })
    routes.delete('/services/:id/client', { schema: { tags, security, params } }, async (request, reply) => {
      const actor = requireUser(request)
      await services.privateCredentials(actor, request.params.id, true)
      app.audit.record(actor, { action: 'hosting.client.revoke', resourceType: 'hosted_service', resourceId: request.params.id })
      return reply.code(204).send()
    })
    routes.delete('/services/:id', { schema: { tags, security, params } }, async (request, reply) => {
      const actor = requireUser(request)
      await services.remove(actor, request.params.id)
      app.audit.record(actor, { action: 'hosting.service.delete', resourceType: 'hosted_service', resourceId: request.params.id })
      return reply.code(204).send()
    })
    routes.get('/services/:id/domains', {
      schema: { tags, security, params, response: { 200: z.array(HostedDomainSchema) } },
    }, request => services.listDomains(requireUser(request), request.params.id))
    routes.put('/services/:id/domains/:hostname', {
      schema: { tags, security, params: domainParams, response: { 200: HostedDomainSchema } },
    }, async request => {
      const actor = requireUser(request)
      const domain = await services.claimDomain(actor, request.params.id, request.params.hostname)
      app.audit.record(actor, { action: 'hosting.domain.add', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { hostname: domain.hostname } })
      return domain
    })
    routes.post('/services/:id/domains/:hostname/check', {
      schema: { tags, security, params: domainParams, response: { 200: HostedDomainSchema } },
    }, request => services.refreshDomain(requireUser(request), request.params.id, request.params.hostname))
    routes.post('/services/:id/domains/:hostname/dns-connect', {
      schema: { tags, security, params: domainParams, response: { 200: HostedDomainConnectSchema } },
    }, request => services.connectDomain(requireUser(request), request.params.id, request.params.hostname))
    routes.post('/dns-connect/callback', {
      schema: { tags, security, body: HostedDomainConnectCallbackSchema, response: { 200: HostedDomainConnectResultSchema } },
    }, async request => {
      const actor = requireUser(request)
      const result = await services.completeDnsConnect(actor, request.body.state, request.body.code)
      if (result.status === 'applied') app.audit.record(actor, {
        action: 'hosting.domain.dns_connect', resourceType: 'hosted_service', resourceId: result.serviceId,
        details: { hostname: result.hostname },
      })
      return result
    })
    routes.delete('/services/:id/domains/:hostname', {
      schema: { tags, security, params: domainParams },
    }, async (request, reply) => {
      const actor = requireUser(request)
      await services.removeDomain(actor, request.params.id, request.params.hostname)
      app.audit.record(actor, { action: 'hosting.domain.delete', resourceType: 'hosted_service', resourceId: request.params.id,
        details: { hostname: request.params.hostname } })
      return reply.code(204).send()
    })
  })
}

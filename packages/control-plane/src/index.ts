/**
 * `@corevelos/control-plane` — Open-source Corevelos control-plane library.
 *
 * Exports the core configuration schema, dependency-inversion ports, multi-dir
 * Postgres migration runner, Fastify plugins/routes, and domain services with
 * zero SaaS/Cloud dependencies.
 */
import './ports/auth.js'
import './ports/services.js'

export * from './coreConfig.js'
export * from './errors.js'
export * from './requestContext.js'
export {
  limitsFromCoreConfig,
  createControlPlaneSchemas,
  servedLimits,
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
} from './schemas.js'
export * from './version.js'
export * from './sandboxEnvdAuth.js'
export * from './sandboxGateway.js'
export * from './ssh/keys.js'
export * from './ssh/store.js'
export * from './ssh/types.js'

// Ports
export * from './ports/auth.js'
export * from './ports/policy.js'
export * from './ports/hosting.js'
export * from './ports/projects.js'
export * from './ports/velos.js'
export * from './ports/mcp.js'

// Database & migrations
export * from './db/pool.js'
export * from './db/migrate.js'
export * from './db/availability.js'
export * from './db/batch.js'
export * from './db/lookup.js'

// Core domain services & stores
export * from './audit/service.js'
export * from './audit/store.js'
export * from './idempotency/service.js'
export * from './idempotency/store.js'
export * from './idempotency/http.js'
export * from './keys/service.js'
export * from './keys/store.js'
export * from './keys/token.js'
export * from './onboarding/service.js'
export * from './onboarding/store.js'
export * from './projects/service.js'
export * from './projects/store.js'
export * from './sandboxTokens/store.js'
export * from './storage/store.js'
export * from './templates/store.js'
export * from './templates/readiness.js'
export * from './webhooks/events.js'
export * from './webhooks/service.js'
export * from './webhooks/store.js'
export * from './webhooks/signing.js'
export * from './schedules/service.js'
export * from './schedules/store.js'
export * from './schedules/cron.js'
export * from './rate-limit/redis.js'
export * from './otel/service.js'
export * from './otel/instrument.js'
export * from './mcp/dispatch.js'
export * from './mcp/coreServer.js'
export * from './mcp/skills.js'

// Sandbox & runtime services
export * from './services/internalActors.js'
export * from './services/cubeSandbox.js'
export * from './services/cubeApiClient.js'
export * from './services/cubeOpsClient.js'
export * from './services/e2bDriver.js'
export * from './services/sandboxDriver.js'
export * from './services/sandboxScopedTokens.js'
export * from './services/sandboxStartAdmission.js'
export * from './services/sandboxWarmPool.js'
export * from './services/idleLifecycleReaper.js'
export * from './services/ociGuestAgentInjector.js'
export * from './services/nodeCapacity.js'
export * from './services/logStream.js'
export * from './services/guestResponseBudget.js'
export * from './services/orphanReaper.js'
export * from './services/templateCapture.js'
export * from './services/templateBuildQueue.js'
export * from './services/networkPolicy.js'

// App Hosting
export * from './hosting/config.js'
export * from './hosting/service.js'
export * from './hosting/routes.js'
export * from './hosting/releaseRunner.js'
export * from './hosting/releases.js'
export * from './hosting/catalog.js'
export * from './hosting/install.js'
export * from './hosting/environment.js'
export * from './hosting/registry.js'
export * from './hosting/github.js'

// Velos Agent & BYOC
export * from './velos/service.js'
export * from './velos/store.js'
export * from './velos/credentialsStore.js'
export * from './velos/byocProvider.js'
export * from './velos/crypto.js'
export * from './velos/opencodeClient.js'
export * from './velos/reaper.js'
export * from './velos/mcpCredentials.js'

// Agent runtime, swarms & account credentials
export * from './agents/credentialPort.js'
export * from './agents/guestClient.js'
export * from './agents/guestRuntimeSource.js'
export * from './agents/service.js'
export * from './agents/credentials/catalog.js'
export * from './agents/credentials/crypto.js'
export * from './agents/credentials/store.js'
export * from './agents/credentials/service.js'
export * from './agents/credentials/loginSessions.js'
export * from './swarms/secrets.js'
export * from './swarms/store.js'
export * from './swarms/service.js'

// Managed PostgreSQL
export * from './databases/config.js'
export * from './databases/store.js'
export * from './databases/executor.js'
export * from './databases/ipAllowlist.js'
export * from './databases/service.js'
export * from './databases/reaper.js'
export * from './databases/pgProxy.js'
export * from './databases/edge.js'
export * from './databases/s3Cleanup.js'

// Fastify plugins & routes
export {
  default as openapiPlugin,
  DOCS_ROUTE_PREFIX,
  PUBLIC_OPENAPI_PATH,
  PUBLIC_OPENAPI_TAGS,
  filterPublicOpenApiDocument,
  type OpenApiPluginOptions,
} from './plugins/openapi.js'
export { default as websocketPlugin } from './plugins/websocket.js'
export { default as healthRoutes, type HealthRoutesOptions } from './routes/health.js'
export { default as limitsRoutes, type LimitsRoutesOptions } from './routes/limits.js'
export { default as sandboxRoutes, type SandboxRoutesOptions } from './routes/sandboxes.js'
export { default as ptyRoutes, type PtyRoutesOptions } from './routes/pty.js'
export { default as streamRoutes, type StreamRoutesOptions } from './routes/streams.js'
export { default as snapshotRoutes } from './routes/snapshots.js'
export { default as templateRoutes } from './routes/templates.js'
export { default as volumeRoutes } from './routes/volumes.js'
export { default as keyRoutes, type KeyRoutesOptions } from './routes/keys.js'
export { default as onboardingRoutes, type OnboardingRoutesOptions } from './routes/onboarding.js'
export { default as projectRoutes, type ProjectRoutesOptions } from './routes/projects.js'
export {
  default as previewProxyRoutes,
  registerPreviewHostGuard,
  type PreviewProxyPluginOptions,
  type PreviewUpstreamResolver,
} from './routes/previewProxy.js'
export { default as velosRoutes, type VelosRoutesOptions } from './routes/velos.js'
export { default as webhookRoutes } from './routes/webhooks.js'
export { default as scheduleRoutes, type ScheduleRoutesOptions } from './routes/schedules.js'
export { default as agentRoutes, type AgentRoutesOptions } from './routes/agents.js'
export { default as swarmRoutes } from './routes/swarms.js'
export { default as agentCredentialRoutes } from './routes/agentCredentials.js'
export { default as databaseRoutes } from './routes/databases.js'
export { default as mcpRoutes, resolveHostedMcp, type McpRouteOptions, type ResolveHostedMcpEnv } from './routes/mcp.js'
export { default as githubWebhookRoutes } from './routes/integrations/github.js'

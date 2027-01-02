/**
 * Thin standalone open-source Corevelos control-plane Fastify shell.
 *
 * Composes `@corevelos/control-plane` with:
 *  - `localAuthPlugin` (scrypt admin login, API-key cookie mode, loopback no-auth mode)
 *  - `noopResourcePolicyHooks` (zero billing/wallets/spend-caps)
 *  - `singleWorkspaceMembershipProvider` (single-tenant Projects)
 *  - `ByocVelosModelProvider` + `PgVelosCredentialsStore` (encrypted BYOC LLM keys)
 *  - `WildcardEdgeDnsAdapter` (default wildcard App Hosting, zero Cloudflare deps)
 *  - `createApiKeyMcpAuthenticator` (Streamable HTTP `/mcp` via standard `cv_...` API keys)
 *  - Optional static OSS Console SPA serving at `/` for 1-container self-hosting.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import fastifyCookie from '@fastify/cookie'
import fastifyCors from '@fastify/cors'
import fastifyRateLimit from '@fastify/rate-limit'
import fastifySensible from '@fastify/sensible'
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify'
import {
  hasZodFastifySchemaValidationErrors,
  InvalidSchemaError,
  isResponseSerializationError,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod'
import { PTY_BEARER_SUBPROTOCOL_PREFIX } from '@corevelos/contract'
import {
  API_PREFIX,
  AgentCredentialCipher,
  AgentCredentialService,
  AgentLoginSessionService,
  AgentService,
  AppError,
  AuditService,
  ByocVelosModelProvider,
  CubeApiClient,
  CubeMasterEnvdInjector,
  CubeOpsClient,
  CubeSandboxService,
  DatabaseLifecycleReaper,
  DatabaseUnavailableError,
  E2bSandboxDriver,
  HostingService,
  IdempotencyService,
  IdleLifecycleReaper,
  KeyService,
  LocalNodeCapacityProbe,
  LogStreamHub,
  ManagedDatabaseService,
  ManagedPgProxy,
  OnboardingService,
  OpencodeClient,
  OtelService,
  parseOtlpHeaders,
  PgAgentCredentialStore,
  PgAuditStore,
  PgIdempotencyStore,
  PgKeyStore,
  PgManagedDatabaseStore,
  PgOnboardingStore,
  PgProjectStore,
  PgSandboxTokenStore,
  PgScheduleStore,
  PgSshAccessStore,
  PgStorageResourceStore,
  PgSwarmStore,
  PgTemplateStore,
  PgVelosCredentialsStore,
  PgVelosStore,
  PgWebhookStore,
  ProjectService,
  RedisRateLimits,
  SERVICE_NAME,
  SandboxStartAdmission,
  SandboxWarmPool,
  SchedulesService,
  SwarmSecretCipher,
  SwarmService,
  VelosCipher,
  VelosIdleReaper,
  VelosMcpCredentials,
  VelosService,
  WebhookService,
  WildcardEdgeDnsAdapter,
  configureGuestHttpResponseBudget,
  createApiKeyMcpAuthenticator,
  createMcpDispatch,
  agentCredentialRoutes,
  agentRoutes,
  databaseRoutes,
  enterRequestContext,
  getAppDb,
  githubWebhookRoutes,
  hasSchedulableReplica,
  healthRoutes,
  hostingRoutes,
  instrumentSandboxService,
  keyRoutes,
  limitsFromCoreConfig,
  limitsRoutes,
  mcpRoutes,
  noopResourcePolicyHooks,
  onboardingRoutes,
  openapiPlugin,
  previewProxyRoutes,
  registerPreviewHostGuard,
  projectRoutes,
  provisioningServerTiming,
  ptyRoutes,
  rateLimitNamespace,
  readHostingEnv,
  readManagedDatabaseConfig,
  registerSandboxTrafficToken,
  resetAppDb,
  resolveHostedMcp,
  sandboxRoutes,
  scheduleRoutes,
  singleWorkspaceMembershipProvider,
  snapshotRoutes,
  streamRoutes,
  swarmRoutes,
  resolveTemplateCapture,
  templateRoutes,
  velosRoutes,
  volumeRoutes,
  webhookRoutes,
  websocketPlugin,
  type CubeSandboxServiceOptions,
  type DatabaseExecutor,
  type Db,
  type ErrorCode,
  type HostingConfig,
  type PreviewUpstreamResolver,
  type ResolveBackendEndpoint,
  type ResourcePolicyHooks,
  type SandboxDriver,
  type VelosModelProvider,
} from '@corevelos/control-plane'
import { parseOssConfig, type OssConfig } from './config.js'
import localAuthPlugin from './localAuthPlugin.js'
import { assertOssMigrationsCurrent } from './migrate.js'
import { configureOssSandboxTransport } from './sandboxTransport.js'
import { syncOssHostTemplates, type OssTemplateSyncResult } from './templatesSync.js'

declare module 'fastify' {
  interface FastifyInstance {
    templateSync: OssTemplateSyncResult
  }
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

export interface CreateOssAppOptions {
  config?: OssConfig
  env?: NodeJS.ProcessEnv
  db?: Db
  ownsDb?: boolean
  driver?: SandboxDriver
  cubeApi?: CubeApiClient
  cubeOps?: CubeOpsClient
  hostingEnv?: NodeJS.ProcessEnv
  velosModelProvider?: VelosModelProvider
  velosOpencode?: OpencodeClient
  databaseExecutor?: DatabaseExecutor
  databasePolicy?: ResourcePolicyHooks
  resolveDatabaseBackend?: ResolveBackendEndpoint
  serviceOverrides?: Omit<CubeSandboxServiceOptions, 'driver' | 'cubeApi' | 'logger'>
  previewUpstreamResolver?: PreviewUpstreamResolver
  logger?: boolean | Record<string, unknown>
  rateLimit?: { max: number; timeWindowMs: number }
}

/** Redacts query-carried credentials from request URLs before writing access logs. */
export function redactRequestLogUrl(url: string): string {
  const [pathname, search] = url.split('?', 2)
  const redactQuery =
    pathname === '/mcp' ||
    pathname?.startsWith('/api/v1/preview/') ||
    (search !== undefined && /(?:^|&)(?:cv_token|token)=/i.test(search))
  return redactQuery ? pathname ?? url : url
}

function codeForStatus(status: number): ErrorCode {
  if (status === 400) return 'bad_request'
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 413) return 'payload_too_large'
  if (status === 429) return 'rate_limited'
  if (status === 415 || (status >= 400 && status < 500)) return 'bad_request'
  return 'internal_error'
}

function toAppError(error: unknown, request: FastifyRequest): AppError {
  if (error instanceof AppError) return error
  if (error instanceof DatabaseUnavailableError) {
    return new AppError(503, 'upstream_unavailable', 'The database is temporarily unavailable. Please retry shortly.', {
      cause: error,
      retryAfterSeconds: 1,
    })
  }
  if (hasZodFastifySchemaValidationErrors(error)) {
    return new AppError(400, 'validation_failed', 'Request failed schema validation.', {
      details: {
        in: error.validationContext ?? 'request',
        issues: error.validation.map((issue) => ({
          path: issue.instancePath.replace(/^\//, '').split('/').filter(Boolean).join('.') || '(root)',
          message: issue.message ?? 'invalid value',
          keyword: issue.keyword,
        })),
      },
      cause: error,
    })
  }
  if (isResponseSerializationError(error)) {
    request.log.error({ err: error, method: error.method, url: error.url }, 'response failed schema validation')
    return new AppError(500, 'internal_error', 'The server produced an invalid response.')
  }
  if (error instanceof InvalidSchemaError) {
    return new AppError(500, 'internal_error', 'A route is registered with an invalid schema.', { cause: error })
  }
  const status = typeof (error as FastifyError | undefined)?.statusCode === 'number'
    ? (error as FastifyError).statusCode!
    : 500
  const message = error instanceof Error ? error.message : String(error)
  if (status === 415) {
    const received = request.headers['content-type']
    return new AppError(
      415,
      'bad_request',
      `Unsupported Media Type: ${received ?? '(none)'}. Send "application/json", or "application/octet-stream" on the binary file routes.`,
      { cause: error },
    )
  }
  if (status >= 400 && status < 500) {
    return new AppError(status, codeForStatus(status), message, { cause: error })
  }
  return new AppError(500, 'internal_error', 'An unexpected internal error occurred.', { cause: error })
}

function rateLimitKey(request: FastifyRequest, sessionCookieName: string): string {
  const authorization = request.headers.authorization
  if (authorization !== undefined) {
    return `tok:${createHash('sha256').update(authorization).digest('base64url').slice(0, 32)}`
  }
  const subprotocol = request.headers['sec-websocket-protocol']
  const protocols = (Array.isArray(subprotocol) ? subprotocol.join(',') : subprotocol)?.split(',') ?? []
  const bearerProtocol = protocols.map((v) => v.trim()).find((v) => v.startsWith(PTY_BEARER_SUBPROTOCOL_PREFIX))
  if (bearerProtocol !== undefined) {
    return `tok:${createHash('sha256').update(bearerProtocol).digest('base64url').slice(0, 32)}`
  }
  const sessionCookie = request.cookies?.[sessionCookieName]
  if (sessionCookie !== undefined) {
    return `ses:${createHash('sha256').update(sessionCookie).digest('base64url').slice(0, 32)}`
  }
  return `ip:${request.ip}`
}

export async function createOssApp(opts: CreateOssAppOptions = {}) {
  const config = opts.config ?? parseOssConfig(opts.env ?? process.env)
  const limits = limitsFromCoreConfig(config)

  // Mirror E2B env vars for the underlying `@e2b/code-interpreter` SDK
  process.env.E2B_API_URL = config.E2B_API_URL
  process.env.E2B_API_KEY = config.E2B_API_KEY
  if (config.E2B_DOMAIN) process.env.E2B_DOMAIN = config.E2B_DOMAIN

  const mcpEnv = {
    isProduction: config.isProduction,
    port: config.PORT,
    defaultEnabled: config.MCP_ENABLED,
    defaultResourceUrl:
      config.MCP_PUBLIC_URL ||
      (config.PUBLIC_API_URL
        ? `${config.PUBLIC_API_URL.replace(/\/$/, '')}/mcp`
        : `http://127.0.0.1:${config.PORT}/mcp`),
    defaultAllowedOrigins: config.MCP_ALLOWED_ORIGINS.split(',').map((x) => x.trim()).filter(Boolean),
    defaultReadScope: config.MCP_READ_SCOPE,
    defaultWriteScope: config.MCP_WRITE_SCOPE,
    defaultMaxConcurrent: config.MCP_MAX_CONCURRENT,
    defaultMaxConcurrentPerUser: config.MCP_MAX_CONCURRENT_PER_USER,
    defaultTimeoutMs: config.MCP_TIMEOUT_MS,
  }
  const hostedMcp = resolveHostedMcp({ requireOauthIssuerInProduction: false }, mcpEnv)
  const mcpDispatch = createMcpDispatch()

  const app = Fastify({
    logger: opts.logger ?? {
      level: config.LOG_LEVEL,
      name: `${SERVICE_NAME}-oss`,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body.password', 'req.body.apiKey'],
      serializers: {
        req: (request: FastifyRequest) => ({
          method: request.method,
          url: redactRequestLogUrl(request.url),
          hostname: request.hostname,
          remoteAddress: request.ip,
        }),
      },
    },
    bodyLimit: config.BODY_LIMIT_BYTES,
    trustProxy: config.TRUST_PROXY,
  }).withTypeProvider<ZodTypeProvider>()

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  app.addHook('onRequest', (_request, _reply, done) => {
    enterRequestContext(done)
  })
  registerPreviewHostGuard(app, {
    previewPublicUrl: config.PREVIEW_PUBLIC_URL,
    publicApiUrl: config.PUBLIC_API_URL,
  })
  app.addHook('onSend', async (request, reply, payload) => {
    const timing = provisioningServerTiming()
    if (timing !== undefined) reply.header('server-timing', timing)
    if ((request.url.startsWith('/api/') && !request.url.startsWith('/api/v1/preview/')) || /^\/(health|ready)(\?|$)/.test(request.url)) {
      reply.header('x-request-id', request.id)
      if (!String(reply.getHeader('cache-control') ?? '').includes('no-store')) reply.header('cache-control', 'no-store')
      reply.header('x-content-type-options', 'nosniff')
      reply.header('x-frame-options', 'DENY')
      reply.header('referrer-policy', 'no-referrer')
    }
    return payload
  })

  app.setErrorHandler((error, request, reply) => {
    const appError = toAppError(error, request)
    if (appError.statusCode >= 500) {
      request.log.error({ err: error, code: appError.code }, appError.message)
    }
    if (appError.retryAfterSeconds !== undefined) {
      reply.header('retry-after', String(appError.retryAfterSeconds))
    }
    return reply.code(appError.statusCode).send(appError.toEnvelope())
  })
  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send(
      new AppError(404, 'not_found', `Route ${request.method} ${request.url} not found.`).toEnvelope(),
    )
  })

  app.removeContentTypeParser('text/plain')

  // CORS + cookies + sensible + optional Redis rate limits
  const corsOrigins = config.CORS_ORIGIN === '*'
    ? true
    : config.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
  await app.register(fastifyCors, {
    origin: corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-CSRF-Token', 'Idempotency-Key', 'X-Request-Id'],
  })
  await app.register(fastifyCookie)
  await app.register(fastifySensible)

  const rateLimits = config.REDIS_URL
    ? new RedisRateLimits({
        url: config.REDIS_URL,
        namespace: config.RATE_LIMIT_NAMESPACE || rateLimitNamespace(config.DATABASE_URL, config.DATABASE_SCHEMA),
        policyTtlMs: config.RATE_LIMIT_POLICY_TTL_MS,
        connectTimeoutMs: config.RATE_LIMIT_REDIS_CONNECT_TIMEOUT_MS,
        commandTimeoutMs: config.RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS,
        logger: app.log,
      })
    : undefined
  if (rateLimits) {
    app.addHook('onReady', async () => { await rateLimits.connect() })
  }
  await app.register(fastifyRateLimit, {
    ...(rateLimits ? { store: rateLimits.fastifyStore() } : {}),
    max: opts.rateLimit?.max ?? config.RATE_LIMIT_MAX,
    timeWindow: opts.rateLimit?.timeWindowMs ?? config.RATE_LIMIT_WINDOW_MS,
    keyGenerator: (req) => mcpDispatch.rateLimitKey(req) ?? rateLimitKey(req, config.SESSION_COOKIE_NAME),
  })
  await app.register(websocketPlugin)

  // ── Core database & services ─────────────────────────────────────────────
  const db =
    opts.db ??
    getAppDb({
      connectionString: config.DATABASE_URL,
      schema: config.DATABASE_SCHEMA,
      max: config.DATABASE_POOL_MAX,
      connectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
      queryTimeoutMs: config.DATABASE_QUERY_TIMEOUT_MS,
      statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: config.DATABASE_LOCK_TIMEOUT_MS,
    })
  const ownsDb = opts.ownsDb ?? opts.db === undefined

  if (ownsDb) {
    await assertOssMigrationsCurrent(db)
  }

  configureGuestHttpResponseBudget(
    (config.isTest ? 128 : config.GUEST_RESPONSE_BUDGET_MIB) * 1024 * 1024,
  )

  // When running against a real Cube runtime (no injected test driver), arm
  // SDK env export, custom CA trust, sandbox-domain DNS pin, and restricted
  // traffic-token injection before E2bSandboxDriver makes its first call.
  if (opts.driver === undefined) {
    configureOssSandboxTransport(config)
  }

  const cubeApi =
    opts.cubeApi ??
    new CubeApiClient({
      baseUrl: config.E2B_API_URL,
      apiKey: config.E2B_API_KEY,
      requestTimeoutMs: config.CUBE_REQUEST_TIMEOUT_MS,
      lifecycleTimeoutMs: config.CUBE_LIFECYCLE_TIMEOUT_MS,
      snapshotTimeoutMs: config.CUBE_SNAPSHOT_TIMEOUT_MS,
    })
  const driver =
    opts.driver ??
    new E2bSandboxDriver({
      cubeApi,
      requestTimeoutMs: config.SDK_REQUEST_TIMEOUT_MS,
      maxBufferedGuestBytes: (config.isTest ? 128 : config.GUEST_BUFFER_BUDGET_MIB) * 1024 * 1024,
    })
  const cubeOps =
    opts.cubeOps ??
    new CubeOpsClient({ baseUrl: config.CUBEOPS_URL, requestTimeoutMs: config.CUBE_REQUEST_TIMEOUT_MS })
  const nodeCapacity = new LocalNodeCapacityProbe({
    storagePath: config.COREVELOS_DATA_DIR || '/',
    timeoutMs: 5_000,
  })
  const otel = new OtelService({
    ...(config.OTEL_EXPORTER_OTLP_ENDPOINT ? { endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT } : {}),
    ...(config.OTEL_EXPORTER_OTLP_HEADERS ? { headers: parseOtlpHeaders(config.OTEL_EXPORTER_OTLP_HEADERS) } : {}),
    serviceName: `${SERVICE_NAME}-oss`,
    exportIntervalMs: 10_000,
    logger: app.log,
  })
  const audit = new AuditService({ store: new PgAuditStore({ db }), logger: app.log })
  const onboarding = new OnboardingService({ store: new PgOnboardingStore({ db }), logger: app.log })
  const webhooks = new WebhookService({
    store: new PgWebhookStore({ db }),
    logger: app.log,
    pollMs: config.WEBHOOK_POLL_MS,
    attemptTimeoutMs: config.WEBHOOK_ATTEMPT_TIMEOUT_MS,
    allowInsecureHttp: !config.isProduction,
    allowPrivateNetwork: !config.isProduction,
  })
  const projects = new ProjectService({ store: new PgProjectStore({ db }) })
  const keys = new KeyService({
    store: new PgKeyStore({ db }),
    pepper: config.API_KEY_PEPPER,
    logger: app.log,
  })
  const idempotency = new IdempotencyService({ store: new PgIdempotencyStore({ db }), logger: app.log })

  const tokenStore = new PgSandboxTokenStore({ db })
  const sshAccessStore = new PgSshAccessStore({ db })
  // Direct SSH over WebSocket through CubeProxy: the API provisions customer
  // credentials into each guest's authorized_keys and clients connect to
  // `wss://<wsPort>-<sandboxId>.<E2B_DOMAIN>`.
  const sshAccessConfig = config.SSH_ACCESS_ENABLED
    ? {
        domain: config.E2B_DOMAIN,
        wsPort: config.SSH_ACCESS_WS_PORT,
        publicPort: config.SSH_ACCESS_PUBLIC_PORT,
        username: config.SSH_ACCESS_USERNAME,
        authFailureAlertThreshold: config.SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD,
      }
    : undefined
  for (const record of await tokenStore.all()) {
    if (record.trafficToken !== null) registerSandboxTrafficToken(record.sandboxId, record.trafficToken)
  }

  const startAdmission = config.SANDBOX_START_ADMISSION
    ? new SandboxStartAdmission(() => nodeCapacity.capacity(), 15_000, 750, {
        maxConcurrentStarts: config.SANDBOX_START_CONCURRENCY,
        maxQueue: config.SANDBOX_START_QUEUE_MAX,
        maxFreeQueue: Math.max(36, Math.floor(config.SANDBOX_START_QUEUE_MAX * 0.5)),
        saturateStatus: 429,
        memoryOvercommitFactor: config.SANDBOX_START_MEMORY_OVERCOMMIT,
        maxFreeDiskUsedRatio: config.SANDBOX_START_FREE_DISK_MAX_USED,
        sampleCacheMs: config.NODE_ENV === 'test' ? 0 : 2_500,
      })
    : undefined

  const ociGuestAgentInjector =
    config.CUBE_MASTER_URL && config.CUBE_ENVD_BINARY_PATH
      ? new CubeMasterEnvdInjector({
          cubeMasterUrl: config.CUBE_MASTER_URL,
          token: config.CUBE_MASTER_TOKEN || undefined,
          envdBinaryPath: config.CUBE_ENVD_BINARY_PATH,
        })
      : undefined

  const templateStore = new PgTemplateStore(db)
  const templateSync: OssTemplateSyncResult = config.COREVELOS_AUTO_SYNC_TEMPLATES
    ? await syncOssHostTemplates({
        cubeApi,
        templateStore,
        configuredDefault: config.CUBE_TEMPLATE_ID,
        internalTemplate: config.VELOS_TEMPLATE_ID,
        logger: app.log,
      })
    : {
        syncedCount: 0,
        totalReady: 0,
        defaultTemplateId: config.CUBE_TEMPLATE_ID,
        defaultResolvedFromHost: false,
        reachable: true,
        authFailed: false,
      }
  const effectiveDefaultTemplate = templateSync.defaultTemplateId

  const captureTemplate = resolveTemplateCapture({
    mode: config.CUBE_TEMPLATE_CAPTURE_MODE,
    cubeApi,
    cubeMasterUrl: config.CUBE_MASTER_URL,
    cubeMasterToken: config.CUBE_MASTER_TOKEN,
    cliPath: config.CUBE_TEMPLATE_COMMIT_CLI,
    timeoutMs: config.CUBE_REQUEST_TIMEOUT_MS,
  })
  const warmPool = config.SANDBOX_WARM_POOL_SIZE > 0
    ? new SandboxWarmPool({
        driver,
        templateId: effectiveDefaultTemplate,
        size: config.SANDBOX_WARM_POOL_SIZE,
        defaultAutoPause: config.SANDBOX_AUTOPAUSE_DEFAULT,
        ...(config.SANDBOX_WARM_POOL_CPU_MILLI === undefined
          ? {}
          : { cpuMilli: config.SANDBOX_WARM_POOL_CPU_MILLI }),
        ...(config.SANDBOX_WARM_POOL_MEMORY_MIB === undefined
          ? {}
          : { memoryMib: config.SANDBOX_WARM_POOL_MEMORY_MIB }),
        getClaimedSandboxIds: async () => new Set((await tokenStore.all()).map((row) => row.sandboxId)),
        logger: app.log,
      })
    : undefined
  warmPool?.start()
  const sandboxes = instrumentSandboxService(
    new CubeSandboxService({
      driver,
      cubeApi,
      logger: app.log,
      ...(warmPool === undefined ? {} : { warmPool }),
      miningPoolBlockEnabled: config.SANDBOX_MINING_POOL_BLOCK_ENABLED,
      defaultTemplate: effectiveDefaultTemplate,
      ...(config.VOLUME_DEFAULT_DRIVER === undefined ? {} : { defaultVolumeDriver: config.VOLUME_DEFAULT_DRIVER }),
      ...(config.VOLUME_ALLOWED_DRIVERS === undefined ? {} : { allowedVolumeDrivers: config.VOLUME_ALLOWED_DRIVERS }),
      defaultPausedTtlSeconds: config.DEFAULT_PAUSED_SANDBOX_TTL_SECONDS,
      defaultSandboxTimeoutSeconds: config.DEFAULT_SANDBOX_TIMEOUT_SECONDS,
      defaultAutoPause: config.SANDBOX_AUTOPAUSE_DEFAULT,
      maxSandboxTimeoutSeconds: config.MAX_SANDBOX_TIMEOUT_SECONDS,
      maxSandboxesPerUser: config.MAX_SANDBOXES_PER_USER,
      maxFileReadBytes: config.MAX_FILE_READ_BYTES,
      maxDownloadBytes: config.MAX_DOWNLOAD_BYTES,
      killOnShutdown: config.KILL_TRACKED_SANDBOXES_ON_SHUTDOWN,
      orphanGraceSeconds: config.ORPHAN_GRACE_SECONDS,
      e2bDomain: config.E2B_DOMAIN,
      apiKeyPepper: config.API_KEY_PEPPER,
      publicApiUrl: config.PUBLIC_API_URL,
      previewPublicUrl: config.PREVIEW_PUBLIC_URL,
      nativeTemplateBuilds: config.CUBE_NATIVE_TEMPLATE_BUILDS,
      templateMaxConcurrentBuilds: config.TEMPLATE_MAX_CONCURRENT_BUILDS,
      ...(ociGuestAgentInjector ? { ociGuestAgentInjector } : {}),
      ...(captureTemplate ? { captureTemplate } : {}),
      ...(startAdmission ? { startAdmission } : {}),
      billing: noopResourcePolicyHooks,
      audit,
      sshMetrics: {
        increment: (name, by = 1, attributes = {}) => {
          if (otel.enabled) otel.incrementCounter(name, by, attributes)
        },
        gauge: (name, value, attributes = {}) => {
          if (otel.enabled) otel.setGauge(name, value, attributes)
        },
      },
      onboarding,
      tokenStore,
      sshAccessStore,
      ...(sshAccessConfig === undefined ? {} : { sshAccess: sshAccessConfig }),
      storageStore: new PgStorageResourceStore(db),
      catalogVolumeService: async (volumeId) =>
        (
          await db.query<{ id: string }>(
            'SELECT id FROM hosted_services WHERE catalog_volume_id=$1 AND deleted_at IS NULL',
            [volumeId],
          )
        ).rows[0]?.id,
      templateStore,
      templateReadiness: async (detail) => hasSchedulableReplica(detail, await cubeOps.listNodes()),
      internalTemplate: config.VELOS_TEMPLATE_ID,
      events: webhooks,
      projectResolver: projects,
      ...opts.serviceOverrides,
    }),
    otel,
  )

  const logStream = new LogStreamHub({
    cubeApi,
    driver,
    pollMs: config.LOG_STREAM_POLL_MS,
    logger: app.log,
  })
  const schedules = new SchedulesService({
    store: new PgScheduleStore({ db }),
    logger: app.log,
    sandboxes,
    events: webhooks,
    pollMs: config.SCHEDULES_POLL_MS,
    maxCommandTimeoutMs: config.MAX_COMMAND_TIMEOUT_MS,
    maxSandboxTimeoutSeconds: config.MAX_SANDBOX_TIMEOUT_SECONDS,
  })

  // In-sandbox coding agent runtime, credential profiles, guided logins & swarms
  const agentCredentials = new AgentCredentialService({
    store: new PgAgentCredentialStore({ db }),
    cipher: new AgentCredentialCipher(config.VELOS_ENCRYPTION_KEY),
    logger: app.log,
  })
  const agents = new AgentService({
    sandboxes,
    apiKeyPepper: config.API_KEY_PEPPER,
    credentialResolver: agentCredentials,
  })
  const swarms = new SwarmService({
    store: new PgSwarmStore({ db, sealer: new SwarmSecretCipher(config.VELOS_ENCRYPTION_KEY) }),
    sandboxes,
    agents,
    logger: app.log,
    defaultTemplate: effectiveDefaultTemplate,
    projects,
  })
  const agentLoginSessions = new AgentLoginSessionService({
    sandboxes,
    credentials: agentCredentials,
    logger: app.log,
    templates: {
      ...(config.AGENT_LOGIN_TEMPLATE_CLAUDE
        ? { 'claude-subscription': config.AGENT_LOGIN_TEMPLATE_CLAUDE }
        : {}),
      ...(config.AGENT_LOGIN_TEMPLATE_CODEX
        ? { 'chatgpt-subscription': config.AGENT_LOGIN_TEMPLATE_CODEX }
        : {}),
    },
  })

  // Velos Agent with encrypted BYOC credentials + optional env fallbacks
  const velosCipher = new VelosCipher(config.VELOS_ENCRYPTION_KEY)
  const velosCredentialsStore = new PgVelosCredentialsStore({ db })
  const rawEnv = opts.env ?? process.env
  const envFallbacks = {
    anthropicApiKey: config.VELOS_ANTHROPIC_API_KEY || rawEnv.ANTHROPIC_API_KEY?.trim() || undefined,
    openaiApiKey: config.VELOS_OPENAI_API_KEY || rawEnv.OPENAI_API_KEY?.trim() || undefined,
    googleApiKey: config.VELOS_GOOGLE_API_KEY || rawEnv.GOOGLE_API_KEY?.trim() || rawEnv.GEMINI_API_KEY?.trim() || undefined,
    openrouterApiKey: config.VELOS_OPENROUTER_API_KEY || rawEnv.OPENROUTER_API_KEY?.trim() || undefined,
    openaiCompatibleApiKey: rawEnv.OPENAI_COMPATIBLE_API_KEY?.trim() || undefined,
    openaiCompatibleBaseUrl: config.VELOS_OLLAMA_BASE_URL || rawEnv.OPENAI_COMPATIBLE_BASE_URL?.trim() || undefined,
    openaiCompatibleModel: config.VELOS_OLLAMA_MODEL || rawEnv.OPENAI_COMPATIBLE_MODEL?.trim() || undefined,
  }
  const velosModelProvider =
    opts.velosModelProvider ??
    new ByocVelosModelProvider({
      store: velosCredentialsStore,
      cipher: velosCipher,
      envFallbacks,
      defaultProviderId: config.VELOS_DEFAULT_PROVIDER_ID || undefined,
      defaultModelId: config.VELOS_DEFAULT_MODEL_ID || undefined,
    })
  const velos = new VelosService({
    store: new PgVelosStore({ db }),
    credentialsStore: velosCredentialsStore,
    modelProvider: velosModelProvider,
    aiBaseUrl: '',
    cipher: velosCipher,
    sandboxes,
    opencode: opts.velosOpencode ?? new OpencodeClient({ port: config.VELOS_OPENCODE_PORT, logger: app.log }),
    projects,
    audit,
    logger: app.log,
    template: config.VELOS_TEMPLATE_ID ?? effectiveDefaultTemplate,
    sandboxTimeoutSeconds: Math.min(config.VELOS_SANDBOX_TIMEOUT_SECONDS, config.MAX_SANDBOX_TIMEOUT_SECONDS),
    maxRunSeconds: config.VELOS_MAX_RUN_SECONDS,
    credentialLeaseSeconds: config.VELOS_CREDENTIAL_LEASE_SECONDS,
    healthPollTimeoutMs: config.VELOS_OPENCODE_HEALTH_TIMEOUT_MS,
    opencodePort: config.VELOS_OPENCODE_PORT,
    mcp: {
      enabled: config.VELOS_MCP_ENABLED,
      url: config.VELOS_MCP_URL,
      allowHost: config.VELOS_MCP_ALLOW_HOST,
      timeoutMs: config.MCP_TIMEOUT_MS,
    },
    apiPort: config.PORT,
    keys: new VelosMcpCredentials(db, keys, config.API_KEY_PEPPER),
  })
  const velosReaper = new VelosIdleReaper({
    store: new PgVelosStore({ db }),
    service: velos,
    logger: app.log,
    pollMs: config.VELOS_REAPER_POLL_MS,
    idlePauseSeconds: config.VELOS_IDLE_PAUSE_SECONDS,
    idleStopSeconds: config.VELOS_IDLE_STOP_SECONDS,
  })
  const idleReaper = new IdleLifecycleReaper(
    sandboxes,
    config.isTest ? 0 : config.IDLE_REAPER_INTERVAL_MS,
    app.log,
  )

  const managedDbConfig = readManagedDatabaseConfig(config)
  const dbCipher = config.MANAGED_PG_ENCRYPTION_KEY
    ? new VelosCipher(config.MANAGED_PG_ENCRYPTION_KEY)
    : velosCipher
  const databaseStore = new PgManagedDatabaseStore({ db, cipher: dbCipher })
  const effectivePolicy = opts.databasePolicy ?? noopResourcePolicyHooks
  const databases = new ManagedDatabaseService({
    store: databaseStore,
    sandboxes,
    cubeApi,
    projects,
    policy: effectivePolicy,
    audit,
    events: webhooks,
    config: managedDbConfig,
    logger: app.log,
    ...(opts.databaseExecutor ? { executor: opts.databaseExecutor } : {}),
    ...(opts.resolveDatabaseBackend ? { resolveBackendEndpoint: opts.resolveDatabaseBackend } : {}),
  })
  const databaseReaper = new DatabaseLifecycleReaper({
    store: databaseStore,
    service: databases,
    logger: app.log,
    pollMs: config.isTest ? 0 : managedDbConfig.reaperPollMs,
  })
  const pgProxy =
    managedDbConfig.enabled && managedDbConfig.proxyPort > 0
      ? new ManagedPgProxy({
          service: databases,
          domain: managedDbConfig.domain,
          host: managedDbConfig.proxyBind,
          port: managedDbConfig.proxyPort,
          ...(managedDbConfig.tlsCertPath && managedDbConfig.tlsKeyPath
            ? {
                tlsCertPath: managedDbConfig.tlsCertPath,
                tlsKeyPath: managedDbConfig.tlsKeyPath,
                requireTls: managedDbConfig.requireTls,
              }
            : {}),
          logger: app.log,
        })
      : undefined

  app.decorate('policy', effectivePolicy)
  app.decorate('sandboxes', sandboxes)
  app.decorate('keys', keys)
  app.decorate('idempotency', idempotency)
  app.decorate('audit', audit)
  app.decorate('onboarding', onboarding)
  app.decorate('logStream', logStream)
  app.decorate('otel', otel)
  app.decorate('webhooks', webhooks)
  app.decorate('schedules', schedules)
  app.decorate('agents', agents)
  app.decorate('swarms', swarms)
  app.decorate('agentCredentials', agentCredentials)
  app.decorate('agentLoginSessions', agentLoginSessions)
  app.decorate('velos', velos)
  app.decorate('velosReaper', velosReaper)
  app.decorate('idleReaper', idleReaper)
  app.decorate('projects', projects)
  app.decorate('cubeOps', cubeOps)
  app.decorate('nodeCapacity', nodeCapacity)
  app.decorate('templateSync', templateSync)
  app.decorate('databases', databases)
  app.decorate('databaseReaper', databaseReaper)
  if (pgProxy) app.decorate('pgProxy', pgProxy)

  app.addHook('onClose', async () => {
    idleReaper.stop()
    if (pgProxy) await pgProxy.close()
    await databaseReaper.close()
    swarms.close()
    agentLoginSessions.close()
    await schedules.close()
    await velosReaper.close()
    await velos.close()
    await sandboxes.shutdown()
    await onboarding.close()
    await webhooks.close()
    await otel.close()
    if (rateLimits) await rateLimits.close()
    if (ownsDb) await resetAppDb()
  })

  // ── Auth plugin + Core Open-Source Routes ────────────────────────────────
  await app.register(localAuthPlugin, {
    db,
    keys,
    config,
    internalUser: (request) => mcpDispatch.internalUser(request),
  })

  await app.register(openapiPlugin, {
    enabled: config.ENABLE_DOCS,
    host: config.HOST,
    port: config.PORT,
    publicServerUrl: config.PUBLIC_API_URL,
  })

  await app.register(healthRoutes, {
    databaseReady: async () => { await db.query('SELECT 1') },
    ...(rateLimits ? { rateLimitReady: () => rateLimits.ready() } : {}),
  })
  await app.register(limitsRoutes, { prefix: `${API_PREFIX}/limits`, limits })
  await app.register(sandboxRoutes, {
    prefix: `${API_PREFIX}/sandboxes`,
    canSeeHostMetadata: () => true,
    ...(config.isProduction
      ? { mutationRateLimit: { max: config.RATE_LIMIT_SANDBOX_CREATE_MAX, timeWindow: '1 minute' as const } }
      : {}),
    fallbackPort: config.PORT,
    limits,
    maxFileReadBytes: config.MAX_FILE_READ_BYTES,
    maxUploadBytes: config.MAX_UPLOAD_BYTES,
    maxDownloadBytes: config.MAX_DOWNLOAD_BYTES,
  })
  await app.register(ptyRoutes, { prefix: `${API_PREFIX}/sandboxes`, limits })
  await app.register(streamRoutes, { prefix: `${API_PREFIX}/sandboxes`, limits })
  await app.register(agentRoutes, { prefix: `${API_PREFIX}/sandboxes` })
  await app.register(swarmRoutes, { prefix: `${API_PREFIX}/swarms` })
  await app.register(agentCredentialRoutes, { prefix: `${API_PREFIX}/agent-credentials` })
  await app.register(snapshotRoutes, { prefix: `${API_PREFIX}/snapshots` })
  await app.register(templateRoutes, { prefix: `${API_PREFIX}/templates` })
  app.post(
    `${API_PREFIX}/templates/sync`,
    { preHandler: app.authenticate },
    async () => {
      const synced = await syncOssHostTemplates({
        cubeApi,
        templateStore,
        configuredDefault: config.CUBE_TEMPLATE_ID,
        internalTemplate: config.VELOS_TEMPLATE_ID,
        logger: app.log,
      })
      if (synced.defaultTemplateId) {
        sandboxes.setDefaultTemplate(synced.defaultTemplateId)
      }
      return synced
    },
  )
  await app.register(volumeRoutes, { prefix: `${API_PREFIX}/volumes` })
  await app.register(keyRoutes, { prefix: `${API_PREFIX}/keys` })
  await app.register(onboardingRoutes, { prefix: `${API_PREFIX}/onboarding` })
  await app.register(projectRoutes, {
    prefix: `${API_PREFIX}/projects`,
    memberships: singleWorkspaceMembershipProvider,
  })
  await app.register(previewProxyRoutes, {
    prefix: `${API_PREFIX}/preview`,
    apiKeyPepper: config.API_KEY_PEPPER,
    publicApiUrl: config.PUBLIC_API_URL,
    previewPublicUrl: config.PREVIEW_PUBLIC_URL,
    authCookieSecure: config.AUTH_COOKIE_SECURE,
    isInternalRequest: mcpDispatch.isInternalRequest,
    ...(sshAccessConfig === undefined ? {} : { sshWsPort: sshAccessConfig.wsPort }),
    ...(opts.previewUpstreamResolver ? { upstreamResolver: opts.previewUpstreamResolver } : {}),
  })

  // App Hosting defaults to `wildcard` DNS mode in OSS (zero Cloudflare required)
  const rawHostingEnv = {
    HOSTING_DNS_MODE: 'wildcard',
    ...(opts.hostingEnv ?? opts.env ?? process.env),
  }
  const hosting: HostingConfig | undefined = readHostingEnv(rawHostingEnv)
  const hostingService = hosting
    ? new HostingService(db, projects, hosting, {
        policy: noopResourcePolicyHooks,
        onboarding,
        events: webhooks,
        edgeDns: new WildcardEdgeDnsAdapter({
          hostingDomain: hosting.HOSTING_DOMAIN,
          customDomainsEnabled: hosting.HOSTING_CUSTOM_DOMAINS !== 'false',
          customDomainLimit: hosting.HOSTING_CF_CUSTOM_DOMAIN_LIMIT,
        }),
      })
    : undefined
  if (hosting && hostingService) {
    await app.register(hostingRoutes, {
      prefix: `${API_PREFIX}/hosting`,
      db,
      hosting,
      services: hostingService,
      policy: noopResourcePolicyHooks,
      maxSandboxTimeoutSeconds: config.MAX_SANDBOX_TIMEOUT_SECONDS,
      publicApiUrl: config.PUBLIC_API_URL,
    })
    await app.register(githubWebhookRoutes, {
      prefix: `${API_PREFIX}/integrations/github`,
      hosting,
      services: hostingService,
    })
  }

  await app.register(velosRoutes, {
    prefix: `${API_PREFIX}/velos`,
    enableByocCredentials: true,
  })
  await app.register(webhookRoutes, { prefix: `${API_PREFIX}/webhooks` })
  await app.register(scheduleRoutes, { prefix: `${API_PREFIX}/schedules`, limits })
  if (managedDbConfig.enabled) {
    await app.register(databaseRoutes, { prefix: `${API_PREFIX}/databases` })
  }
  await app.register(mcpRoutes, {
    hosted: hostedMcp,
    env: mcpEnv,
    dispatch: mcpDispatch,
    authenticator: createApiKeyMcpAuthenticator(app, {
      verifyVelosToken: (token) => app.velos.verifyMcpToken(token),
    }),
  })

  // Optional static OSS Console SPA serving at `/` (single-container self-host mode)
  const consoleDist = config.COREVELOS_SERVE_CONSOLE
    ? resolve(config.OSS_CONSOLE_DIST_DIR || join(process.cwd(), 'console-dist'))
    : ''
  if (consoleDist && existsSync(join(consoleDist, 'index.html'))) {
    const indexHtml = readFileSync(join(consoleDist, 'index.html'))
    app.get('/*', async (request, reply) => {
      const reqPath = (request.url.split('?')[0] || '/').replace(/^\/+/, '')
      if (reqPath.startsWith('api/') || reqPath === 'api' || reqPath === 'mcp' || reqPath === 'health' || reqPath === 'ready') {
        return reply.code(404).send({
          error: { code: 'not_found', message: `Route ${request.method} ${request.url} not found.` },
        })
      }
      const candidate = resolve(consoleDist, reqPath || 'index.html')
      if (candidate.startsWith(`${consoleDist}${sep}`) && existsSync(candidate) && statSync(candidate).isFile()) {
        const mime = STATIC_MIME[extname(candidate).toLowerCase()] ?? 'application/octet-stream'
        const immutable = reqPath.startsWith('assets/')
        reply.header('content-type', mime)
        reply.header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache')
        return reply.send(readFileSync(candidate))
      }
      reply.header('content-type', 'text/html; charset=utf-8')
      reply.header('cache-control', 'no-cache')
      return reply.send(indexHtml)
    })
  }

  if (!config.isTest) {
    app.webhooks.start()
    app.otel.start()
    app.schedules.start()
    app.swarms.start()
    app.velosReaper.start()
    if (config.IDLE_REAPER_INTERVAL_MS > 0) app.idleReaper.start()
    databaseReaper.start()
    if (pgProxy) await pgProxy.listen()
  }

  try {
    await app.ready()
  } catch (error) {
    await app.close().catch(() => {})
    throw error
  }

  return app
}

export type OssCorevelosApp = Awaited<ReturnType<typeof createOssApp>>

/**
 * Pure core control-plane configuration schema (`CoreConfigSchema`).
 *
 * Contains ONLY environment variables required by `@corevelos/control-plane`
 * (sandbox runtime, Postgres, Redis rate limits, webhooks, schedules, Velos,
 * App Hosting, MCP, OTel). Contains ZERO WorkOS, Creem, Cloudflare AI Gateway,
 * billing, or platform-admin variables, and intentionally omits Cloud's
 * `BILLING_STORAGE_MEASUREMENT !== 'node-agent'` boot lock on
 * `SANDBOX_START_ADMISSION` so self-hosted OSS nodes can enable admission
 * control with `LocalNodeCapacityProbe`.
 */
import { DEFAULT_VELOS_MODEL_ID } from '@corevelos/contract'
import { z } from 'zod'

const booleanish = (fallback: boolean) =>
  z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0', 'yes', 'no', ''])])
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return fallback
      if (typeof v === 'boolean') return v
      return v === 'true' || v === '1' || v === 'yes'
    })

export const CoreEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  TRUST_PROXY: booleanish(false),
  CORS_ORIGIN: z.string().min(1).default('*'),
  CONSOLE_ORIGIN: z.string().default(''),
  PUBLIC_API_URL: z.string().default(''),
  /**
   * Optional dedicated origin for `/api/v1/preview/*` (e.g. `https://preview.example.com`).
   * When set to a different host than `PUBLIC_API_URL`, minted preview URLs target this
   * origin, API-host preview requests redirect/refuse, and the preview host blocks all
   * non-preview control-plane routes for strict browser cookie/origin isolation.
   */
  PREVIEW_PUBLIC_URL: z
    .string()
    .trim()
    .default('')
    .refine((value) => {
      if (!value) return true
      try {
        const u = new URL(value)
        return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash
      } catch {
        return false
      }
    }, 'PREVIEW_PUBLIC_URL must be a plain http:// or https:// origin URL'),
  AUTH_COOKIE_SECURE: booleanish(false),
  ENABLE_DOCS: booleanish(true),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),

  // ── PostgreSQL ──────────────────────────────────────────────────────────
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'),
  DATABASE_SCHEMA: z
    .string()
    .regex(/^[a-z_][a-z0-9_]*$/, 'DATABASE_SCHEMA must be a valid unquoted Postgres identifier')
    .default('public'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).optional(),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(5_000),
  DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  DATABASE_LOCK_TIMEOUT_MS: z.coerce.number().int().min(200).max(60_000).default(5_000),

  // ── Rate limiting & Redis ───────────────────────────────────────────────
  REDIS_URL: z
    .string()
    .default('')
    .refine((value) => {
      if (!value) return true
      try {
        return ['redis:', 'rediss:'].includes(new URL(value).protocol)
      } catch {
        return false
      }
    }, 'REDIS_URL must be a redis:// or rediss:// URL'),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().optional(),
  RATE_LIMIT_SANDBOX_CREATE_MAX: z.coerce.number().int().positive().optional(),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_NAMESPACE: z.string().max(100).regex(/^[a-zA-Z0-9:_-]*$/).default(''),
  RATE_LIMIT_POLICY_TTL_MS: z.coerce.number().int().min(1_000).max(60_000).default(30_000),
  RATE_LIMIT_REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(5_000).default(1_000),
  RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(100).max(5_000).default(1_000),

  // ── API keys & scoped preview tokens ────────────────────────────────────
  API_KEY_PEPPER: z.string().min(16).default('dev-insecure-pepper-change-in-production'),

  // ── SSH access gateway ───────────────────────────────────────────────────
  /**
   * Direct SSH-over-WebSocket via CubeProxy: clients connect to
   * `wss://<SSH_ACCESS_WS_PORT>-<sandboxId>.<E2B_DOMAIN>` and the API
   * provisions per-grant keys into the configured guest account's
   * `authorized_keys` (`/root/.ssh/authorized_keys` for the default `root`,
   * `/home/<username>/.ssh/authorized_keys` for a non-root account). Non-root
   * accounts are provisioned in the guest on first grant (sudo, key, root
   * login disabled). Disabled by default and needs no separate public-host
   * configuration.
   */
  SSH_ACCESS_ENABLED: booleanish(false),
  /** Guest sshd port mapped by CubeProxy for direct SSH access. */
  SSH_ACCESS_WS_PORT: z.coerce.number().int().min(1).max(65_535).default(8081),
  /** Public port clients connect to (443 for TLS WebSocket behind the edge). */
  SSH_ACCESS_PUBLIC_PORT: z.coerce.number().int().min(1).max(65_535).default(443),
  /**
   * Guest account SSH clients authenticate as. `root` keeps the template's root
   * account. Any other lowercase Linux account is created on first grant with
   * passwordless sudo; its keys live under `/home/<username>/.ssh/authorized_keys`
   * and `PermitRootLogin no` is enforced for new logins (existing root keys are
   * migrated to the account).
   */
  SSH_ACCESS_USERNAME: z
    .string()
    .trim()
    .regex(/^(root|[a-z_][a-z0-9_-]{0,31})$/, 'SSH_ACCESS_USERNAME must be root or a lowercase Linux user name')
    .default('root'),
  /**
   * Failed SSH public-key authentications in the recent guest sshd log at or
   * above this count trigger an alert log via `GET /sandboxes/:sandboxId/ssh-audit`.
   */
  SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD: z.coerce.number().int().min(1).max(1000).default(5),

  // ── SSH access gateway (legacy shared gateway) ───────────────────────────
  /** Customer-facing SSH gateway. Disabled by default; set PUBLIC_HOST and enable to use. */
  SSH_GATEWAY_ENABLED: booleanish(false),
  SSH_GATEWAY_HOST: z.string().trim().min(1).default('0.0.0.0'),
  SSH_GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(2222),
  /** Host clients should use in SSH commands (for example `ssh.example.com`). */
  SSH_GATEWAY_PUBLIC_HOST: z.string().trim().default(''),
  /** Optional public port; defaults to SSH_GATEWAY_PORT. */
  SSH_GATEWAY_PUBLIC_PORT: z
    .preprocess(
      (value) => (value === '' ? undefined : value),
      z.coerce.number().int().min(1).max(65535).optional(),
    ),
  /** Guest account the gateway uses; SSH-ready templates allow root key login. */
  SSH_GATEWAY_UPSTREAM_USER: z.string().trim().min(1).default('root'),
  /** Guest port the template must expose to the node. */
  SSH_GATEWAY_UPSTREAM_PORT: z.coerce.number().int().min(1).max(65535).default(22),
  /** Optional dedicated gateway secret; falls back to API_KEY_PEPPER when unset. */
  SSH_GATEWAY_SECRET: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().min(16).optional(),
  ),
  SSH_GATEWAY_AUTH_FAILURE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(20),
  SSH_GATEWAY_AUTH_FAILURE_WINDOW_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  SSH_GATEWAY_ACTIVITY_INTERVAL_MS: z.coerce.number().int().min(1_000).max(600_000).default(30_000),

  // ── Sandbox runtime (CubeSandbox / E2B-compatible) ──────────────────────
  E2B_DOMAIN: z.string().min(1).default('cube.app'),
  E2B_API_URL: z.string().url().default('http://127.0.0.1:3000'),
  VOLUME_DEFAULT_DRIVER: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  ),
  VOLUME_ALLOWED_DRIVERS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((v) => v.trim()).filter(Boolean))
    .pipe(z.array(z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/)))
    .transform((values) => (values.length ? [...new Set(values)] : undefined)),
  E2B_API_KEY: z.string().min(1).default('dev-cubeapi-placeholder'),
  E2B_SANDBOX_URL: z.string().default(''),
  CUBE_SANDBOX_GATEWAY: z.string().default(''),
  CUBE_TEMPLATE_ID: z.string().min(1).default('base'),
  CUBE_MASTER_URL: z.string().default(''),
  CUBE_MASTER_TOKEN: z.string().default(''),
  CUBE_ENVD_BINARY_PATH: z.string().default(''),
  CUBE_TEMPLATE_CAPTURE_MODE: z.enum(['off', 'api', 'master', 'cli']).default('off'),
  CUBE_TEMPLATE_COMMIT_CLI: z.string().trim().default(''),
  CUBE_NATIVE_TEMPLATE_BUILDS: booleanish(false),
  TEMPLATE_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).max(16).default(1),
  CUBE_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  CUBE_LIFECYCLE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  CUBE_SNAPSHOT_TIMEOUT_MS: z.coerce.number().int().positive().default(240_000),
  SDK_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  // ── Execution budgets & admission ───────────────────────────────────────
  DEFAULT_SANDBOX_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(600),
  MAX_SANDBOX_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(86_400),
  DEFAULT_PAUSED_SANDBOX_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(90 * 86_400)
    .default(7 * 86_400),
  SANDBOX_AUTOPAUSE_DEFAULT: booleanish(true),
  IDLE_REAPER_INTERVAL_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  ORPHAN_REAPER_ENABLED: booleanish(true),
  ORPHAN_GRACE_SECONDS: z.coerce.number().int().min(60).default(300),
  ORPHAN_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(15).default(60),
  DEFAULT_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  MAX_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  DEFAULT_CODE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  SANDBOX_START_ADMISSION: booleanish(false),
  SANDBOX_START_CONCURRENCY: z.coerce.number().int().min(1).max(128).default(16),
  SANDBOX_START_QUEUE_MAX: z.coerce.number().int().min(48).max(2_000).default(256),
  /**
   * Memory overcommit factor for `SandboxStartAdmission`:
   *   - `0`: unlimited memory overcommit (skip RAM pressure checks; rely on CoW & graceful retry)
   *   - `1`: strict 1:1 physical RAM reservation
   *   - `> 1`: divide declared VM memory by this factor (e.g. `16` = 16x CoW overcommit)
   */
  SANDBOX_START_MEMORY_OVERCOMMIT: z.coerce.number().min(0).max(1024).default(0),
  /** Max projected disk-used ratio (0.5..0.95) before deferring free starts. */
  SANDBOX_START_FREE_DISK_MAX_USED: z.coerce.number().min(0.5).max(0.95).default(0.9),
  SANDBOX_MINING_POOL_BLOCK_ENABLED: booleanish(false),
  /** Number of virgin pre-warmed MicroVMs to keep ready for the default template (0 disables). */
  SANDBOX_WARM_POOL_SIZE: z.coerce.number().int().min(0).max(64).default(0),
  GUEST_BUFFER_BUDGET_MIB: z.coerce.number().int().min(128).max(8_192).default(1_024),
  GUEST_RESPONSE_BUDGET_MIB: z.coerce.number().int().min(128).max(8_192).default(512),
  MAX_SANDBOXES_PER_USER: z.coerce.number().int().positive().default(10_000),
  MAX_FILE_READ_BYTES: z.coerce.number().int().positive().default(4 * 1024 * 1024),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(32 * 1024 * 1024),
  MAX_DOWNLOAD_BYTES: z.coerce.number().int().positive().default(32 * 1024 * 1024),
  KILL_TRACKED_SANDBOXES_ON_SHUTDOWN: booleanish(false),

  // ── Webhooks, Schedules, Velos, MCP, OTel ───────────────────────────────
  WEBHOOK_POLL_MS: z.coerce.number().int().min(500).max(300_000).default(10_000),
  WEBHOOK_ATTEMPT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  SCHEDULES_POLL_MS: z.coerce.number().int().min(500).max(300_000).default(5_000),
  VELOS_ENCRYPTION_KEY: z.string().default(''),
  VELOS_TEMPLATE_ID: z.string().optional(),
  VELOS_DEFAULT_MODEL_ID: z.string().min(1).default(DEFAULT_VELOS_MODEL_ID),
  VELOS_SANDBOX_TIMEOUT_SECONDS: z.coerce.number().int().min(60).default(3_600),
  VELOS_MAX_RUN_SECONDS: z.coerce.number().int().min(360).default(86_400),
  VELOS_CREDENTIAL_LEASE_SECONDS: z.coerce.number().int().min(60).default(900),
  VELOS_OPENCODE_PORT: z.coerce.number().int().min(1).max(65535).default(4096),
  VELOS_OPENCODE_HEALTH_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(45_000),
  VELOS_REAPER_POLL_MS: z.coerce.number().int().min(1_000).default(30_000),
  VELOS_IDLE_PAUSE_SECONDS: z.coerce.number().int().min(60).default(900),
  VELOS_IDLE_STOP_SECONDS: z.coerce.number().int().min(60).default(86_400),
  VELOS_MCP_ENABLED: booleanish(true),
  VELOS_MCP_URL: z.string().default(''),
  VELOS_MCP_ALLOW_HOST: booleanish(false),

  MCP_ENABLED: booleanish(true),
  MCP_PUBLIC_URL: z.string().optional(),
  MCP_ALLOWED_ORIGINS: z.string().default(''),
  MCP_READ_SCOPE: z.string().default('mcp:read'),
  MCP_WRITE_SCOPE: z.string().default('mcp:write'),
  MCP_MAX_CONCURRENT: z.coerce.number().int().min(1).max(500).default(64),
  MCP_MAX_CONCURRENT_PER_USER: z.coerce.number().int().min(1).max(100).default(8),
  MCP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(360_000),

  // ── Managed PostgreSQL (MicroVM + Cloudflare R2 / S3 PITR + SNI Wake Proxy) ──
  MANAGED_PG_ENABLED: booleanish(true),
  MANAGED_PG_TEMPLATE_ID: z.string().trim().default('corevelos-postgres-17'),
  MANAGED_PG_DOMAIN: z.string().trim().default('db.localhost'),
  MANAGED_PG_PUBLIC_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  MANAGED_PG_PROXY_BIND: z.string().trim().default('0.0.0.0'),
  /** Set > 0 to run the PostgreSQL SNI/Wake proxy embedded in the API process (0 disables embedded listener). */
  MANAGED_PG_PROXY_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  MANAGED_PG_TLS_CERT_PATH: z.string().trim().default(''),
  MANAGED_PG_TLS_KEY_PATH: z.string().trim().default(''),
  MANAGED_PG_REQUIRE_TLS: booleanish(false),
  MANAGED_PG_ENCRYPTION_KEY: z.string().trim().default(''),
  /** Bearer secret authenticating remote `databases/edge.js` SNI proxies calling `/api/v1/databases/edge/*`. */
  MANAGED_PG_EDGE_TOKEN: z.string().trim().default(''),
  MANAGED_PG_REAPER_POLL_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  MANAGED_PG_DEFAULT_IDLE_PAUSE_SECONDS: z.coerce.number().int().min(60).max(86_400).default(300),
  MANAGED_PG_DEFAULT_COLD_ARCHIVE_SECONDS: z.coerce.number().int().min(0).max(90 * 86_400).default(1_800),
  MANAGED_PG_WAKE_TIMEOUT_MS: z.coerce.number().int().min(2_000).max(180_000).default(30_000),
  /** S3-compatible object storage (Cloudflare R2, MinIO, AWS S3) for pgBackRest continuous WAL & backups. */
  MANAGED_PG_BACKUP_S3_ENDPOINT: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_BUCKET: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_REGION: z.string().trim().default('auto'),
  MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_PREFIX: z.string().trim().default('managed-pg'),
  MANAGED_PG_BACKUP_VERIFY_TLS: booleanish(true),
})

export type CoreEnv = z.infer<typeof CoreEnvSchema>

export function parseCoreConfig(source: NodeJS.ProcessEnv = process.env) {
  const env = CoreEnvSchema.parse(source)
  if (
    env.VOLUME_ALLOWED_DRIVERS &&
    (!env.VOLUME_DEFAULT_DRIVER || !env.VOLUME_ALLOWED_DRIVERS.includes(env.VOLUME_DEFAULT_DRIVER))
  ) {
    throw new Error(
      'VOLUME_DEFAULT_DRIVER must be set to an allowed driver when VOLUME_ALLOWED_DRIVERS is configured.',
    )
  }
  const safeWindow = Math.min(env.VELOS_SANDBOX_TIMEOUT_SECONDS, env.MAX_SANDBOX_TIMEOUT_SECONDS)
  if (env.VELOS_MAX_RUN_SECONDS < safeWindow + 300) {
    throw new Error(
      'VELOS_MAX_RUN_SECONDS must exceed min(VELOS_SANDBOX_TIMEOUT_SECONDS, MAX_SANDBOX_TIMEOUT_SECONDS) by at least 300 seconds.',
    )
  }
  if (
    env.VELOS_CREDENTIAL_LEASE_SECONDS > safeWindow ||
    env.VELOS_REAPER_POLL_MS * 6 >= Math.min(env.VELOS_CREDENTIAL_LEASE_SECONDS, safeWindow) * 1000
  ) {
    throw new Error(
      'VELOS_CREDENTIAL_LEASE_SECONDS must fit within the Velos sandbox timeout window, with at least six VELOS_REAPER_POLL_MS ticks per lease.',
    )
  }
  if (env.SSH_GATEWAY_ENABLED && env.SSH_GATEWAY_PUBLIC_HOST.length === 0) {
    throw new Error('SSH_GATEWAY_PUBLIC_HOST must be set when SSH_GATEWAY_ENABLED is true.')
  }
  return {
    ...env,
    DATABASE_POOL_MAX: env.DATABASE_POOL_MAX ?? (env.NODE_ENV === 'production' ? 20 : 16),
    RATE_LIMIT_MAX: env.RATE_LIMIT_MAX ?? (env.NODE_ENV === 'production' ? 1_200 : 6_000),
    RATE_LIMIT_SANDBOX_CREATE_MAX:
      env.RATE_LIMIT_SANDBOX_CREATE_MAX ?? (env.NODE_ENV === 'production' ? 300 : 6_000),
    isProduction: env.NODE_ENV === 'production',
    isTest: env.NODE_ENV === 'test',
  } as const
}

export type CoreConfig = ReturnType<typeof parseCoreConfig>

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadDotenv } from 'dotenv'
import { getAppDb, probeSandboxGateway, startOrphanReaper } from '@corevelos/control-plane'
import { createOssApp } from './app.js'
import { runOssBootstrap } from './bootstrap.js'
import { parseOssConfig } from './config.js'
import { runOssMigrations } from './migrate.js'
import { configureOssSandboxTransport } from './sandboxTransport.js'

const caCertsFromLaunchEnv = process.env.NODE_EXTRA_CA_CERTS
// Load app-local `.env` first, then fall back to repo-root `.env` so
// `cp .env.example .env && pnpm run dev:api` works without copying twice.
// Existing shell environment variables always take precedence.
const localEnvPath = resolve(process.cwd(), '.env')
const repoRootEnvPath = fileURLToPath(new URL('../../../.env', import.meta.url))
if (existsSync(localEnvPath)) loadDotenv({ path: localEnvPath })
if (repoRootEnvPath !== localEnvPath && existsSync(repoRootEnvPath)) loadDotenv({ path: repoRootEnvPath })

const config = parseOssConfig(process.env)
const transport = configureOssSandboxTransport(config, { caCertsFromLaunchEnv })

const db = getAppDb({
  connectionString: config.DATABASE_URL,
  schema: config.DATABASE_SCHEMA,
  max: config.DATABASE_POOL_MAX,
  connectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
  queryTimeoutMs: config.DATABASE_QUERY_TIMEOUT_MS,
  statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
  lockTimeoutMs: config.DATABASE_LOCK_TIMEOUT_MS,
})

if (config.COREVELOS_AUTO_MIGRATE) {
  const { applied } = await runOssMigrations(db, (msg) => console.info(`[migrate] ${msg}`))
  if (applied.length > 0) {
    console.info(`[migrate] Applied ${applied.length} migration(s).`)
  }
}

const app = await createOssApp({ config, db, ownsDb: true })
const bootstrap = await runOssBootstrap({
  db,
  keys: app.keys,
  projects: app.projects,
  config,
})

await app.listen({ host: config.HOST, port: config.PORT })

const baseUrl = config.PUBLIC_API_URL || `http://localhost:${config.PORT}`
console.info('')
console.info('  Corevelos Open-Source Control Plane is ready!')
console.info(`  • Console / API : ${baseUrl}`)
console.info(`  • Health        : ${baseUrl}/health`)
console.info(`  • MCP endpoint  : ${baseUrl}/mcp`)
console.info(`  • Auth mode     : ${config.COREVELOS_AUTH_MODE}`)
console.info(
  `  • Sandbox proxy : ${transport.sandboxGateway?.address ?? '(host DNS)'} (*.${config.E2B_DOMAIN})`,
)
if (config.SSH_GATEWAY_ENABLED) {
  const publicPort = config.SSH_GATEWAY_PUBLIC_PORT ?? config.SSH_GATEWAY_PORT
  console.info(
    `  • SSH gateway   : ${config.SSH_GATEWAY_PUBLIC_HOST}:${publicPort} (listening ${config.SSH_GATEWAY_HOST}:${config.SSH_GATEWAY_PORT})`,
  )
}
if (app.templateSync.authFailed) {
  console.warn('  ──────────────────────────────────────────────────────────')
  console.warn(`  ! Runtime auth error: CubeAPI (${config.E2B_API_URL}) rejected E2B_API_KEY (HTTP 401/403).`)
  console.warn('    Sandbox and template requests will return 502 (upstream_unauthorized) until')
  console.warn('    E2B_API_KEY matches your Corevelos Runtime key (CUBE_API_KEY / AUTH_CALLBACK_URL).')
  console.warn('    Update .env and restart, or run: ./scripts/doctor.sh')
  console.warn('  ──────────────────────────────────────────────────────────')
} else if (!app.templateSync.reachable) {
  console.warn(`  ! Runtime warning : Could not reach CubeAPI at ${config.E2B_API_URL} — run ./scripts/doctor.sh`)
} else if (app.templateSync.totalReady > 0) {
  const defaultLabel = app.templateSync.defaultTemplateName
    ? `${app.templateSync.defaultTemplateName} (${app.templateSync.defaultTemplateId})`
    : app.templateSync.defaultTemplateId
  console.info(`  • Templates     : ${app.templateSync.totalReady} ready · default: ${defaultLabel}`)
} else {
  console.info('  • Templates     : 0 READY on Cube host — build one on /templates before creating VMs')
}
if (bootstrap.seededAdminEmail) {
  console.info(`  • Local admin   : ${bootstrap.seededAdminEmail} (seeded from env)`)
}
if (bootstrap.bootstrapApiKey) {
  console.info('  ──────────────────────────────────────────────────────────')
  console.info('  First-boot API Key (shown once — save it now):')
  console.info(`    export COREVELOS_API_URL=${baseUrl}`)
  console.info(`    export COREVELOS_API_KEY=${bootstrap.bootstrapApiKey}`)
  if (bootstrap.bootstrapKeyFile) {
    console.info(`  (Also saved with 0600 permissions at ${bootstrap.bootstrapKeyFile})`)
  }
  console.info('  ──────────────────────────────────────────────────────────')
}
console.info('')

void probeSandboxGateway(transport.sandboxGateway ?? { domain: config.E2B_DOMAIN }).then(
  (result) => {
    const detail = {
      domain: config.E2B_DOMAIN,
      probed: result.hostname,
      via: transport.sandboxGateway?.address ?? '(host resolver)',
      reason: result.reason,
      detail: result.detail,
      remedy: result.remedy,
      trafficAuthPatched: transport.sandboxTrafficAuth.patched,
    }
    if (result.reachable) app.log.info(detail, 'sandbox gateway reachable')
    else
      app.log.warn(
        detail,
        'sandbox gateway unreachable — sandboxes will start but exec, files and PTY will fail',
      )
  },
)

const stopOrphanReaper = config.ORPHAN_REAPER_ENABLED
  ? startOrphanReaper({
      sweep: () => app.sandboxes.sweepOrphans(),
      intervalMs: config.ORPHAN_SWEEP_INTERVAL_SECONDS * 1_000,
      logger: app.log,
    })
  : undefined

const shutdown = async (signal: string) => {
  app.schedules.stopAdmission()
  stopOrphanReaper?.()
  app.log.info({ signal }, 'shutting down Corevelos OSS control plane')
  await app.close()
  process.exit(0)
}
process.once('SIGINT', () => void shutdown('SIGINT'))
process.once('SIGTERM', () => void shutdown('SIGTERM'))

import 'dotenv/config'
import { getAppDb } from '@corevelos/control-plane/db/pool.js'
import { createOssApp } from './app.js'
import { runOssBootstrap } from './bootstrap.js'
import { parseOssConfig } from './config.js'
import { runOssMigrations } from './migrate.js'

const config = parseOssConfig(process.env)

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

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down Corevelos OSS control plane')
  await app.close()
  process.exit(0)
}
process.once('SIGINT', () => void shutdown('SIGINT'))
process.once('SIGTERM', () => void shutdown('SIGTERM'))

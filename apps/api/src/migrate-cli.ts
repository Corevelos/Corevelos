import 'dotenv/config'
import { PgPoolDb } from '@corevelos/control-plane/db/pool.js'
import { parseOssConfig } from './config.js'
import { runOssMigrations } from './migrate.js'

const config = parseOssConfig(process.env)
const db = new PgPoolDb({
  connectionString: config.DATABASE_URL,
  schema: config.DATABASE_SCHEMA,
  max: 2,
})

try {
  const { applied } = await runOssMigrations(db, (message) => console.info(message))
  console.info(
    applied.length === 0
      ? 'Corevelos OSS database is already up to date.'
      : `Applied ${applied.length} migration(s): ${applied.join(', ')}`,
  )
} finally {
  await db.end()
}

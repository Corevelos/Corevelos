import { fileURLToPath } from 'node:url'
import {
  CORE_MIGRATIONS_DIR,
  assertMigrationsCurrent as coreAssertMigrationsCurrent,
  createSchemaDb as coreCreateSchemaDb,
  loadMigrations as coreLoadMigrations,
  runMigrations as coreRunMigrations,
  type Migration,
  type SchemaDb,
} from '@corevelos/control-plane/db/migrate.js'
import type { Db, Queryable } from '@corevelos/control-plane/db/pool.js'

export const OSS_SHELL_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url))
export const OSS_MIGRATION_DIRS = [CORE_MIGRATIONS_DIR, OSS_SHELL_MIGRATIONS_DIR] as const

export { CORE_MIGRATIONS_DIR }
export type { Migration, SchemaDb }

export function loadOssMigrations(): Promise<Migration[]> {
  return coreLoadMigrations({ migrationDirs: OSS_MIGRATION_DIRS })
}

export function runOssMigrations(
  db: Db,
  log?: (message: string) => void,
): Promise<{ applied: string[] }> {
  return coreRunMigrations(db, { migrationDirs: OSS_MIGRATION_DIRS, ...(log ? { log } : {}) })
}

export function assertOssMigrationsCurrent(db: Queryable): Promise<void> {
  return coreAssertMigrationsCurrent(db, { migrationDirs: OSS_MIGRATION_DIRS })
}

export function createOssSchemaDb(options?: {
  connectionString?: string
  max?: number
}): Promise<SchemaDb> {
  return coreCreateSchemaDb({
    migrationDirs: OSS_MIGRATION_DIRS,
    ...(options?.connectionString ? { connectionString: options.connectionString } : {}),
    ...(options?.max !== undefined ? { max: options.max } : {}),
  })
}

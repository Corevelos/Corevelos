/**
 * Managed PostgreSQL contract schemas and shared types (`@corevelos/contract`).
 *
 * Runtime-agnostic (Zod only) so Fastify validation, OpenAPI docs, SDKs, MCP,
 * and the Console Database Studio share one canonical specification.
 */
import { z } from 'zod'

import { IsoTimestampSchema, SubjectIdSchema } from './primitives.js'

export const MANAGED_DATABASE_ENGINES = ['postgres'] as const
export const ManagedDatabaseEngineSchema = z.enum(MANAGED_DATABASE_ENGINES)

export const MANAGED_DATABASE_VERSIONS = ['17'] as const
export const ManagedDatabaseVersionSchema = z.enum(MANAGED_DATABASE_VERSIONS)

export const MANAGED_DATABASE_STATES = [
  'provisioning',
  'running',
  'pausing',
  'paused',
  'resuming',
  'archiving',
  'archived',
  'restoring',
  'error',
  'deleting',
  'deleted',
] as const
export const ManagedDatabaseStateSchema = z.enum(MANAGED_DATABASE_STATES)

export const MANAGED_DATABASE_BACKUP_TYPES = ['full', 'diff', 'incr'] as const
export const ManagedDatabaseBackupTypeSchema = z.enum(MANAGED_DATABASE_BACKUP_TYPES)

export const MANAGED_DATABASE_BACKUP_STATUSES = ['running', 'completed', 'failed'] as const
export const ManagedDatabaseBackupStatusSchema = z.enum(MANAGED_DATABASE_BACKUP_STATUSES)

export const DATABASE_ID_REGEX = /^db_[A-Za-z0-9]{8,40}$/
export const DATABASE_BACKUP_ID_REGEX = /^dbb_[A-Za-z0-9]{8,40}$/
export const SQL_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/
export const DATABASE_NAME_REGEX = /^[a-z][a-z0-9-]{1,47}$/
export const DATABASE_BRANCH_NAME_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const DATABASE_EXTENSION_NAME_REGEX = /^[a-z][a-z0-9_-]{0,62}$/

export const DatabaseIdParamsSchema = z.object({
  databaseId: z
    .string()
    .regex(DATABASE_ID_REGEX, 'databaseId must start with db_ followed by 8-40 alphanumeric characters'),
})

export const DatabaseBackupIdParamsSchema = DatabaseIdParamsSchema.extend({
  backupId: z
    .string()
    .regex(DATABASE_BACKUP_ID_REGEX, 'backupId must start with dbb_ followed by 8-40 alphanumeric characters'),
})

export const DatabaseExtensionParamsSchema = DatabaseIdParamsSchema.extend({
  extensionName: z
    .string()
    .regex(DATABASE_EXTENSION_NAME_REGEX, 'extensionName must be a valid PostgreSQL extension identifier'),
})

export const DatabaseTableParamsSchema = DatabaseIdParamsSchema.extend({
  tableName: z
    .string()
    .regex(SQL_IDENTIFIER_REGEX, 'tableName must be a valid lowercase PostgreSQL identifier'),
})

export const DatabaseNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DATABASE_NAME_REGEX, 'Use 2-48 lowercase letters, numbers, or hyphens starting with a letter')

export const SqlIdentifierSchema = z
  .string()
  .trim()
  .regex(SQL_IDENTIFIER_REGEX, 'Use 1-63 lowercase letters, numbers, or underscores starting with a letter or underscore')

export const DatabaseExtensionNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DATABASE_EXTENSION_NAME_REGEX, 'Invalid PostgreSQL extension identifier')

function isValidIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  return parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)
}

function isValidIpv6(ip: string): boolean {
  if (!ip || ip.includes('%')) return false
  const doubleColons = ip.split('::')
  if (doubleColons.length > 2) return false
  const checkGroups = (side: string, allowTrailingIpv4: boolean): number => {
    if (!side) return 0
    const parts = side.split(':')
    let count = 0
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (allowTrailingIpv4 && i === parts.length - 1 && part.includes('.')) {
        if (!isValidIpv4(part)) return -1
        count += 2
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        count += 1
      } else {
        return -1
      }
    }
    return count
  }
  if (doubleColons.length === 1) {
    return checkGroups(doubleColons[0]!, true) === 8
  }
  const left = checkGroups(doubleColons[0]!, false)
  const right = checkGroups(doubleColons[1]!, true)
  return left >= 0 && right >= 0 && left + right < 8
}

export function isValidIpCidrEntry(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  const parts = trimmed.split('/')
  if (parts.length > 2) return false
  const [addr, prefixRaw] = parts
  if (!addr) return false
  if (isValidIpv4(addr)) {
    if (prefixRaw === undefined) return true
    if (!/^(?:0|[1-9]\d?)$/.test(prefixRaw)) return false
    const prefix = Number(prefixRaw)
    return prefix >= 0 && prefix <= 32
  }
  if (isValidIpv6(addr)) {
    if (prefixRaw === undefined) return true
    if (!/^(?:0|[1-9]\d{0,2})$/.test(prefixRaw)) return false
    const prefix = Number(prefixRaw)
    return prefix >= 0 && prefix <= 128
  }
  return false
}

export const IpCidrEntrySchema = z
  .string()
  .trim()
  .refine(isValidIpCidrEntry, {
    message: 'Use a valid IPv4/IPv6 address or CIDR range (e.g. 203.0.113.10/32)',
  })

export interface CuratedPostgresExtension {
  readonly name: string
  readonly category: 'ai' | 'geospatial' | 'search' | 'security' | 'monitoring' | 'scheduling' | 'utility'
  readonly description: string
  readonly preloadLibrary?: string
}

/**
 * Curated PostgreSQL 17 extensions baked into the official `corevelos-postgres-17`
 * MicroVM image. Safe to install via the control plane without granting customers
 * unrestricted PostgreSQL SUPERUSER access.
 */
export const CURATED_POSTGRES_EXTENSIONS: readonly CuratedPostgresExtension[] = [
  { name: 'vector', category: 'ai', description: 'pgvector — vector similarity search and HNSW/IVFFlat indexes for AI embeddings.' },
  { name: 'postgis', category: 'geospatial', description: 'PostGIS spatial types, indexing, and geographic functions.' },
  { name: 'pg_stat_statements', category: 'monitoring', description: 'Track planning and execution statistics of all SQL statements.', preloadLibrary: 'pg_stat_statements' },
  { name: 'pg_trgm', category: 'search', description: 'Trigram matching for fast fuzzy text search and LIKE/ILIKE indexes.' },
  { name: 'unaccent', category: 'search', description: 'Text search dictionary that removes accents/diacritics.' },
  { name: 'fuzzystrmatch', category: 'search', description: 'Levenshtein, Soundex, and Metaphone string similarity functions.' },
  { name: 'pgcrypto', category: 'security', description: 'Cryptographic functions (SHA, HMAC, PGP, gen_random_uuid/bytes).' },
  { name: 'uuid-ossp', category: 'utility', description: 'Generate universally unique identifiers (UUID v1, v3, v4, v5).' },
  { name: 'citext', category: 'utility', description: 'Case-insensitive character string type (ideal for emails and slugs).' },
  { name: 'hstore', category: 'utility', description: 'Key-value pair data type with GIN/GiST indexing.' },
  { name: 'ltree', category: 'utility', description: 'Hierarchical tree-like label path data type.' },
  { name: 'btree_gin', category: 'utility', description: 'GIN operator classes for common scalar data types.' },
  { name: 'btree_gist', category: 'utility', description: 'GiST operator classes for exclusion constraints and range queries.' },
  { name: 'pg_cron', category: 'scheduling', description: 'Run periodic cron-scheduled SQL jobs inside PostgreSQL.', preloadLibrary: 'pg_cron' },
  { name: 'hypopg', category: 'monitoring', description: 'Create hypothetical indexes to test EXPLAIN plans without disk overhead.' },
  { name: 'tablefunc', category: 'utility', description: 'Crosstab / pivot table functions.' },
  { name: 'intarray', category: 'utility', description: 'Operators and indexes for 1-D integer arrays.' },
  { name: 'cube', category: 'geospatial', description: 'Multi-dimensional cube data type.' },
  { name: 'earthdistance', category: 'geospatial', description: 'Great-circle distance calculations on Earth (uses cube).' },
  { name: 'isn', category: 'utility', description: 'International product numbering standards (ISBN, ISSN, UPC, EAN).' },
] as const

export const CURATED_POSTGRES_EXTENSION_NAMES = new Set<string>(
  CURATED_POSTGRES_EXTENSIONS.map((item) => item.name),
)

// ── Requests ──────────────────────────────────────────────────────────────────

const RESERVED_PG_DATABASE_NAMES = new Set(['postgres', 'template0', 'template1', 'pgbouncer'])
const RESERVED_PG_ROLE_NAMES = new Set(['postgres', 'pgbouncer'])

export const ManagedDatabaseDbNameSchema = SqlIdentifierSchema.refine(
  (name) => !RESERVED_PG_DATABASE_NAMES.has(name.toLowerCase()),
  'Choose a database name other than reserved PostgreSQL system databases (postgres, template0, template1)',
)

export const ManagedDatabaseUsernameSchema = SqlIdentifierSchema.refine(
  (name) => !RESERVED_PG_ROLE_NAMES.has(name.toLowerCase()) && !name.toLowerCase().startsWith('pg_'),
  'Choose a username other than reserved PostgreSQL system roles (postgres, pg_*)',
)

export const CreateDatabaseBodySchema = z.object({
  name: DatabaseNameSchema,
  projectId: z.string().min(1).max(128).optional(),
  version: ManagedDatabaseVersionSchema.default('17'),
  databaseName: ManagedDatabaseDbNameSchema.default('app'),
  username: ManagedDatabaseUsernameSchema.default('corevelos_admin'),
  cpuMilli: z.number().int().min(500).max(16_000).default(1_000),
  memoryMib: z.number().int().min(256).max(32_768).default(2_048),
  storageMib: z.number().int().min(512).max(262_144).default(4_096),
  autoPause: z.boolean().default(true),
  idleTimeoutSeconds: z.number().int().min(60).max(86_400).optional(),
  coldArchiveAfterPauseSeconds: z.number().int().min(0).max(90 * 86_400).optional(),
  publicAccess: z.boolean().default(true),
  poolingEnabled: z.boolean().default(true),
  ipAllowlist: z.array(IpCidrEntrySchema).max(32).default([]),
  extensions: z.array(DatabaseExtensionNameSchema).max(25).default([]),
})

export const UpdateDatabaseBodySchema = z
  .object({
    autoPause: z.boolean().optional(),
    idleTimeoutSeconds: z.number().int().min(60).max(86_400).optional(),
    coldArchiveAfterPauseSeconds: z.number().int().min(0).max(90 * 86_400).optional(),
    publicAccess: z.boolean().optional(),
    poolingEnabled: z.boolean().optional(),
    ipAllowlist: z.array(IpCidrEntrySchema).max(32).optional(),
    cpuMilli: z.number().int().min(500).max(16_000).optional(),
    memoryMib: z.number().int().min(256).max(32_768).optional(),
    storageMib: z.number().int().min(512).max(262_144).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'Provide at least one field to update',
  })

export const BranchDatabaseBodySchema = z.object({
  name: DatabaseNameSchema,
  branchName: z
    .string()
    .trim()
    .toLowerCase()
    .regex(DATABASE_BRANCH_NAME_REGEX, 'Use 1-64 lowercase letters, numbers, dots, underscores, or hyphens')
    .optional(),
  pointInTime: IsoTimestampSchema.optional(),
  autoPause: z.boolean().optional(),
  idleTimeoutSeconds: z.number().int().min(60).max(86_400).optional(),
  coldArchiveAfterPauseSeconds: z.number().int().min(0).max(90 * 86_400).optional(),
})

export const CreateDatabaseBackupBodySchema = z.object({
  type: ManagedDatabaseBackupTypeSchema.default('incr'),
  label: z.string().trim().min(1).max(120).optional(),
})

export const RestoreDatabaseBodySchema = z
  .object({
    targetName: DatabaseNameSchema,
    backupId: z.string().regex(DATABASE_BACKUP_ID_REGEX).optional(),
    pointInTime: IsoTimestampSchema.optional(),
  })
  .refine((value) => Boolean(value.backupId) || Boolean(value.pointInTime), {
    message: 'Provide either backupId or pointInTime to restore',
  })

export const EnableDatabaseExtensionBodySchema = z.object({
  name: DatabaseExtensionNameSchema,
  schema: SqlIdentifierSchema.optional(),
})

export const RunDatabaseQueryBodySchema = z.object({
  sql: z.string().trim().min(1).max(100_000),
  readOnly: z.boolean().default(false),
  maxRows: z.number().int().min(1).max(1_000).default(250),
  timeoutMs: z.number().int().min(500).max(30_000).default(10_000),
})

export const ListDatabaseTablesQuerySchema = z.object({
  schema: SqlIdentifierSchema.optional(),
})

export const ListDatabaseTableRowsQuerySchema = z.object({
  schema: SqlIdentifierSchema.default('public'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  orderBy: SqlIdentifierSchema.optional(),
  orderDir: z.enum(['asc', 'desc']).default('asc'),
})

export const InsertTableRowBodySchema = z.object({
  schema: SqlIdentifierSchema.default('public'),
  values: z.record(SqlIdentifierSchema, z.unknown()).refine((v) => Object.keys(v).length > 0, {
    message: 'values must include at least one column',
  }),
})

export const UpdateTableRowBodySchema = z.object({
  schema: SqlIdentifierSchema.default('public'),
  primaryKey: z.record(SqlIdentifierSchema, z.unknown()).refine((v) => Object.keys(v).length > 0, {
    message: 'primaryKey must identify the row to update',
  }),
  values: z.record(SqlIdentifierSchema, z.unknown()).refine((v) => Object.keys(v).length > 0, {
    message: 'values must include at least one column to update',
  }),
})

export const DeleteTableRowBodySchema = z.object({
  schema: SqlIdentifierSchema.default('public'),
  primaryKey: z.record(SqlIdentifierSchema, z.unknown()).refine((v) => Object.keys(v).length > 0, {
    message: 'primaryKey must identify the row to delete',
  }),
})

export const ListDatabasesQuerySchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  parentDatabaseId: z.string().regex(DATABASE_ID_REGEX).optional(),
  state: ManagedDatabaseStateSchema.optional(),
})

export const DatabaseLogsQuerySchema = z.object({
  tail: z.coerce.number().int().min(1).max(500).default(100),
})

// ── Responses ─────────────────────────────────────────────────────────────────

export const DatabaseConnectionInfoSchema = z.object({
  host: z.string(),
  poolerHost: z.string(),
  port: z.number().int().min(1).max(65535),
  database: z.string(),
  username: z.string(),
  sslMode: z.enum(['require', 'prefer', 'disable']),
  directUriMasked: z.string(),
  poolerUriMasked: z.string(),
  directUri: z.string().optional(),
  poolerUri: z.string().optional(),
  password: z.string().optional(),
  internalHost: z.string().nullable().optional(),
})

export const DatabasePolicySummarySchema = z.object({
  tierName: z.string().optional(),
  maxDatabases: z.number().int().positive(),
  maxBranchesPerDatabase: z.number().int().nonnegative(),
  maxCpuMilli: z.number().int().positive(),
  maxMemoryMib: z.number().int().positive(),
  maxStorageMib: z.number().int().positive(),
  defaultIdlePauseSeconds: z.number().int().nonnegative(),
  maxIdlePauseSeconds: z.number().int().positive().nullable(),
  allowDisableAutoPause: z.boolean(),
  defaultColdArchiveSeconds: z.number().int().nonnegative().nullable(),
  allowPublicEndpoint: z.boolean(),
  allowPointInTimeRecovery: z.boolean(),
  allowBranching: z.boolean(),
})

export const ManagedDatabaseSummarySchema = z.object({
  id: z.string(),
  subjectId: SubjectIdSchema,
  projectId: z.string().nullable(),
  name: z.string(),
  slug: z.string(),
  engine: ManagedDatabaseEngineSchema,
  version: ManagedDatabaseVersionSchema,
  state: ManagedDatabaseStateSchema,
  sandboxId: z.string().nullable(),
  parentDatabaseId: z.string().nullable(),
  branchName: z.string().nullable(),
  databaseName: z.string(),
  username: z.string(),
  cpuMilli: z.number().int(),
  memoryMib: z.number().int(),
  storageMib: z.number().int(),
  diskUsedMib: z.number().int(),
  autoPause: z.boolean(),
  idleTimeoutSeconds: z.number().int(),
  coldArchiveAfterPauseSeconds: z.number().int(),
  publicAccess: z.boolean(),
  poolingEnabled: z.boolean(),
  ipAllowlist: z.array(z.string()),
  activeConnections: z.number().int(),
  lastActivityAt: IsoTimestampSchema,
  lastWakeLatencyMs: z.number().int().nullable(),
  pausedAt: IsoTimestampSchema.nullable(),
  archivedAt: IsoTimestampSchema.nullable(),
  lastBackupAt: IsoTimestampSchema.nullable(),
  pitrEnabled: z.boolean(),
  pitrEarliestAt: IsoTimestampSchema.nullable(),
  pitrLatestAt: IsoTimestampSchema.nullable(),
  connection: DatabaseConnectionInfoSchema,
  lastError: z.string().nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
})

export const ManagedDatabaseDetailSchema = ManagedDatabaseSummarySchema.extend({
  branchCount: z.number().int().nonnegative().default(0),
  backupConfigured: z.boolean().default(false),
})

export const ListDatabasesResponseSchema = z.object({
  databases: z.array(ManagedDatabaseSummarySchema),
  policy: DatabasePolicySummarySchema.nullable().optional(),
  backupConfigured: z.boolean().default(false),
  proxyConfigured: z.boolean().default(false),
})

export const DeleteDatabaseResponseSchema = z.object({
  deleted: z.literal(true),
  databaseId: z.string(),
})

export const DatabaseBackupSchema = z.object({
  id: z.string(),
  databaseId: z.string(),
  type: ManagedDatabaseBackupTypeSchema,
  status: ManagedDatabaseBackupStatusSchema,
  label: z.string().nullable(),
  stanzaLabel: z.string().nullable(),
  lsnStart: z.string().nullable(),
  lsnStop: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative(),
  repoSizeBytes: z.number().int().nonnegative(),
  error: z.string().nullable(),
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.nullable(),
})

export const ListDatabaseBackupsResponseSchema = z.object({
  backups: z.array(DatabaseBackupSchema),
  pitrEnabled: z.boolean(),
  pitrEarliestAt: IsoTimestampSchema.nullable(),
  pitrLatestAt: IsoTimestampSchema.nullable(),
})

export const DatabaseExtensionSchema = z.object({
  name: z.string(),
  installed: z.boolean(),
  installedVersion: z.string().nullable(),
  defaultVersion: z.string().nullable(),
  schema: z.string().nullable(),
  category: z.enum(['ai', 'geospatial', 'search', 'security', 'monitoring', 'scheduling', 'utility']),
  description: z.string(),
  curated: z.boolean(),
})

export const ListDatabaseExtensionsResponseSchema = z.object({
  extensions: z.array(DatabaseExtensionSchema),
})

export const DatabaseColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
  isPrimaryKey: z.boolean(),
  ordinalPosition: z.number().int(),
})

export const DatabaseIndexSchema = z.object({
  name: z.string(),
  definition: z.string(),
  isUnique: z.boolean(),
  isPrimary: z.boolean(),
})

export const DatabaseTableSummarySchema = z.object({
  schema: z.string(),
  name: z.string(),
  kind: z.enum(['table', 'view', 'materialized_view']),
  estimatedRows: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  columns: z.array(DatabaseColumnSchema).optional(),
  primaryKeyColumns: z.array(z.string()).default([]),
})

export const ListDatabaseTablesResponseSchema = z.object({
  schemas: z.array(z.string()),
  tables: z.array(DatabaseTableSummarySchema),
})

export const DatabaseTableDetailSchema = DatabaseTableSummarySchema.extend({
  columns: z.array(DatabaseColumnSchema),
  indexes: z.array(DatabaseIndexSchema),
})

export const DatabaseQueryColumnSchema = z.object({
  name: z.string(),
  dataTypeId: z.number().int().optional(),
  dataType: z.string().optional(),
})

export const DatabaseQueryResultSchema = z.object({
  command: z.string(),
  columns: z.array(DatabaseQueryColumnSchema),
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  durationMs: z.number().nonnegative(),
  notice: z.string().nullable().optional(),
})

export const ListDatabaseTableRowsResponseSchema = z.object({
  schema: z.string(),
  table: z.string(),
  columns: z.array(DatabaseColumnSchema),
  primaryKeyColumns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  totalRows: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
})

export const DatabaseTableMutationResponseSchema = z.object({
  affectedRows: z.number().int().nonnegative(),
  row: z.record(z.string(), z.unknown()).nullable().optional(),
})

export const DatabaseMetricsSchema = z.object({
  databaseId: z.string(),
  state: ManagedDatabaseStateSchema,
  activeConnections: z.number().int().nonnegative(),
  maxConnections: z.number().int().nonnegative(),
  databaseSizeBytes: z.number().int().nonnegative(),
  storageLimitBytes: z.number().int().nonnegative(),
  cacheHitRatio: z.number().min(0).max(100).nullable(),
  transactionsCommitted: z.number().int().nonnegative(),
  transactionsRolledBack: z.number().int().nonnegative(),
  uptimeSeconds: z.number().int().nonnegative(),
  walBytes: z.number().int().nonnegative().optional(),
  capturedAt: IsoTimestampSchema,
})

export const DatabaseLogsResponseSchema = z.object({
  databaseId: z.string(),
  lines: z.array(z.string()),
})

// ── Types ─────────────────────────────────────────────────────────────────────

export type ManagedDatabaseEngine = z.infer<typeof ManagedDatabaseEngineSchema>
export type ManagedDatabaseVersion = z.infer<typeof ManagedDatabaseVersionSchema>
export type ManagedDatabaseState = z.infer<typeof ManagedDatabaseStateSchema>
export type ManagedDatabaseBackupType = z.infer<typeof ManagedDatabaseBackupTypeSchema>
export type ManagedDatabaseBackupStatus = z.infer<typeof ManagedDatabaseBackupStatusSchema>
export type DatabaseIdParams = z.infer<typeof DatabaseIdParamsSchema>
export type CreateDatabaseBody = z.infer<typeof CreateDatabaseBodySchema>
export type CreateDatabaseBodyInput = z.input<typeof CreateDatabaseBodySchema>
export type UpdateDatabaseBody = z.infer<typeof UpdateDatabaseBodySchema>
export type BranchDatabaseBody = z.infer<typeof BranchDatabaseBodySchema>
export type CreateDatabaseBackupBody = z.infer<typeof CreateDatabaseBackupBodySchema>
export type RestoreDatabaseBody = z.infer<typeof RestoreDatabaseBodySchema>
export type EnableDatabaseExtensionBody = z.infer<typeof EnableDatabaseExtensionBodySchema>
export type RunDatabaseQueryBody = z.infer<typeof RunDatabaseQueryBodySchema>
export type ListDatabaseTableRowsQuery = z.infer<typeof ListDatabaseTableRowsQuerySchema>
export type InsertTableRowBody = z.infer<typeof InsertTableRowBodySchema>
export type UpdateTableRowBody = z.infer<typeof UpdateTableRowBodySchema>
export type DeleteTableRowBody = z.infer<typeof DeleteTableRowBodySchema>
export type DatabaseConnectionInfo = z.infer<typeof DatabaseConnectionInfoSchema>
export type DatabasePolicySummary = z.infer<typeof DatabasePolicySummarySchema>
export type ManagedDatabaseSummary = z.infer<typeof ManagedDatabaseSummarySchema>
export type ManagedDatabaseDetail = z.infer<typeof ManagedDatabaseDetailSchema>
export type ListDatabasesResponse = z.infer<typeof ListDatabasesResponseSchema>
export type DeleteDatabaseResponse = z.infer<typeof DeleteDatabaseResponseSchema>
export type DatabaseBackup = z.infer<typeof DatabaseBackupSchema>
export type ListDatabaseBackupsResponse = z.infer<typeof ListDatabaseBackupsResponseSchema>
export type DatabaseExtension = z.infer<typeof DatabaseExtensionSchema>
export type ListDatabaseExtensionsResponse = z.infer<typeof ListDatabaseExtensionsResponseSchema>
export type DatabaseColumn = z.infer<typeof DatabaseColumnSchema>
export type DatabaseIndex = z.infer<typeof DatabaseIndexSchema>
export type DatabaseTableSummary = z.infer<typeof DatabaseTableSummarySchema>
export type ListDatabaseTablesResponse = z.infer<typeof ListDatabaseTablesResponseSchema>
export type DatabaseTableDetail = z.infer<typeof DatabaseTableDetailSchema>
export type DatabaseQueryColumn = z.infer<typeof DatabaseQueryColumnSchema>
export type DatabaseQueryResult = z.infer<typeof DatabaseQueryResultSchema>
export type ListDatabaseTableRowsResponse = z.infer<typeof ListDatabaseTableRowsResponseSchema>
export type DatabaseTableMutationResponse = z.infer<typeof DatabaseTableMutationResponseSchema>
export type DatabaseMetrics = z.infer<typeof DatabaseMetricsSchema>
export type DatabaseLogsResponse = z.infer<typeof DatabaseLogsResponseSchema>

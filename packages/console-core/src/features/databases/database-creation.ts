import { stripTrailingSlashes } from '../../lib/text-normalize'
/**
 * Pure models, presets, validation helpers, API snippets, and framework
 * connection snippets for Managed PostgreSQL creation and connection flows.
 *
 * Kept pure (zero DOM/browser side effects) so React components and Node SSR
 * tests share one canonical source of truth.
 */
import {
  CURATED_POSTGRES_EXTENSIONS,
  DatabaseNameSchema,
  IpCidrEntrySchema,
  SqlIdentifierSchema,
  type CreateDatabaseBodyInput,
  type DatabaseConnectionInfo,
  type DatabasePolicySummary,
} from '@corevelos/contract'

export type DatabaseStarterId = 'app' | 'ai' | 'geo' | 'minimal'

export interface DatabaseStarterSpec {
  readonly id: DatabaseStarterId
  readonly title: string
  readonly badge?: string
  readonly tagline: string
  readonly description: string
  readonly extensions: readonly string[]
}

export const DATABASE_STARTERS: readonly DatabaseStarterSpec[] = [
  {
    id: 'app',
    title: 'General app',
    badge: 'Recommended',
    tagline: 'SaaS, APIs & web apps',
    description: 'Balanced PostgreSQL 17 with query stats, UUIDs, and pgcrypto ready out of the box.',
    extensions: ['pg_stat_statements', 'uuid-ossp', 'pgcrypto'],
  },
  {
    id: 'ai',
    title: 'AI & Vector',
    tagline: 'RAG & embeddings',
    description: 'Pre-enables pgvector for HNSW/IVFFlat similarity search alongside trigram text matching.',
    extensions: ['vector', 'pg_trgm', 'pg_stat_statements'],
  },
  {
    id: 'geo',
    title: 'Geospatial',
    tagline: 'Maps & locations',
    description: 'Pre-enables PostGIS spatial geometry types, geographic indexes, and distance queries.',
    extensions: ['postgis', 'pg_trgm', 'pg_stat_statements'],
  },
  {
    id: 'minimal',
    title: 'Minimal',
    tagline: 'Clean Postgres 17',
    description: 'Standard upstream PostgreSQL 17 with query observability and zero extra extensions.',
    extensions: ['pg_stat_statements'],
  },
] as const

export type DatabaseSizeId = 'S' | 'M' | 'L' | 'XL' | 'XXL'

export interface DatabaseSizeSpec {
  readonly id: DatabaseSizeId
  readonly name: string
  readonly vcpu: number
  readonly ramGb: number
  readonly cpuMilli: number
  readonly memoryMib: number
  readonly defaultStorageGb: number
  readonly defaultStorageMib: number
  readonly tagline: string
}

export const DATABASE_SIZES: readonly DatabaseSizeSpec[] = [
  {
    id: 'S',
    name: 'Small',
    vcpu: 1,
    ramGb: 2,
    cpuMilli: 1_000,
    memoryMib: 2_048,
    defaultStorageGb: 4,
    defaultStorageMib: 4_096,
    tagline: 'Dev, trial & apps',
  },
  {
    id: 'M',
    name: 'Medium',
    vcpu: 2,
    ramGb: 4,
    cpuMilli: 2_000,
    memoryMib: 4_096,
    defaultStorageGb: 10,
    defaultStorageMib: 10_240,
    tagline: 'Production apps',
  },
  {
    id: 'L',
    name: 'Large',
    vcpu: 4,
    ramGb: 8,
    cpuMilli: 4_000,
    memoryMib: 8_192,
    defaultStorageGb: 20,
    defaultStorageMib: 20_480,
    tagline: 'High traffic & AI',
  },
  {
    id: 'XL',
    name: 'X-Large',
    vcpu: 8,
    ramGb: 16,
    cpuMilli: 8_000,
    memoryMib: 16_384,
    defaultStorageGb: 50,
    defaultStorageMib: 51_200,
    tagline: 'Analytics & HNSW',
  },
  {
    id: 'XXL',
    name: '2X-Large',
    vcpu: 16,
    ramGb: 32,
    cpuMilli: 16_000,
    memoryMib: 32_768,
    defaultStorageGb: 100,
    defaultStorageMib: 102_400,
    tagline: 'Peak throughput',
  },
] as const

export const DEFAULT_DATABASE_SIZE_ID: DatabaseSizeId = 'S'

export const DATABASE_STORAGE_PRESETS_GB = [4, 10, 20, 50, 100, 200] as const
export const MIN_DATABASE_STORAGE_GB = 1
export const MAX_DATABASE_STORAGE_GB = 256

export interface DurationPreset {
  readonly seconds: number
  readonly label: string
}

export const IDLE_PAUSE_PRESETS: readonly DurationPreset[] = [
  { seconds: 300, label: '5 min' },
  { seconds: 900, label: '15 min' },
  { seconds: 1_800, label: '30 min' },
  { seconds: 3_600, label: '1 hr' },
  { seconds: 14_400, label: '4 hr' },
] as const

export const COLD_ARCHIVE_PRESETS: readonly DurationPreset[] = [
  { seconds: 600, label: '10 min' },
  { seconds: 1_800, label: '30 min' },
  { seconds: 7_200, label: '2 hr' },
  { seconds: 86_400, label: '24 hr' },
  { seconds: 0, label: 'Never' },
] as const

export function getDatabaseSize(id: DatabaseSizeId): DatabaseSizeSpec {
  return DATABASE_SIZES.find((tier) => tier.id === id) ?? DATABASE_SIZES[0]!
}

export function matchDatabaseSizeId(cpuMilli: number, memoryMib: number): DatabaseSizeId {
  const exact = DATABASE_SIZES.find((t) => t.cpuMilli === cpuMilli && t.memoryMib === memoryMib)
  if (exact) return exact.id
  const nearest = DATABASE_SIZES.find((t) => t.cpuMilli >= cpuMilli && t.memoryMib >= memoryMib)
  return nearest?.id ?? 'XXL'
}

export interface DatabaseTierAvailability {
  readonly supported: boolean
  readonly reason?: string
}

export function evaluateDatabaseSizing(
  policy: DatabasePolicySummary | null | undefined,
): Record<DatabaseSizeId, DatabaseTierAvailability> {
  const result = {} as Record<DatabaseSizeId, DatabaseTierAvailability>
  for (const tier of DATABASE_SIZES) {
    if (!policy) {
      result[tier.id] = { supported: true }
      continue
    }
    const exceedsCpu = tier.cpuMilli > policy.maxCpuMilli
    const exceedsMem = tier.memoryMib > policy.maxMemoryMib
    if (exceedsCpu || exceedsMem) {
      const maxCpu = policy.maxCpuMilli / 1_000
      const maxMemGb =
        policy.maxMemoryMib >= 1_024 && policy.maxMemoryMib % 1_024 === 0
          ? `${policy.maxMemoryMib / 1_024} GB`
          : `${policy.maxMemoryMib} MiB`
      result[tier.id] = {
        supported: false,
        reason: `${policy.tierName ?? 'Current'} tier allows up to ${maxCpu} vCPU / ${maxMemGb} per database.`,
      }
    } else {
      result[tier.id] = { supported: true }
    }
  }
  return result
}

export function clampStorageMibForPolicy(
  storageMib: number,
  policy: DatabasePolicySummary | null | undefined,
): number {
  const maxMib = policy?.maxStorageMib ?? MAX_DATABASE_STORAGE_GB * 1_024
  return Math.max(512, Math.min(storageMib, maxMib))
}

export function parseCustomDatabaseStorageGbToMib(
  draft: string,
  maxMib = MAX_DATABASE_STORAGE_GB * 1_024,
): number | undefined {
  const trimmed = draft.trim()
  if (trimmed === '' || !/^\d+$/.test(trimmed)) return undefined
  const gb = Number(trimmed)
  const maxGb = Math.max(MIN_DATABASE_STORAGE_GB, Math.floor(maxMib / 1_024))
  if (!Number.isSafeInteger(gb) || gb < MIN_DATABASE_STORAGE_GB || gb > maxGb) return undefined
  return gb * 1_024
}

export function formatDatabaseStorageGb(mib: number): string {
  if (mib >= 1_024 && mib % 1_024 === 0) return `${mib / 1_024} GB`
  if (mib >= 1_024) return `${(mib / 1_024).toFixed(1)} GB`
  return `${mib} MiB`
}

export function formatDurationReadable(seconds: number): string {
  if (seconds <= 0) return 'Never'
  if (seconds < 60) return `${seconds} sec`
  if (seconds < 3_600) {
    const mins = Math.round(seconds / 60)
    return `${mins} min`
  }
  if (seconds < 86_400) {
    const hrs = seconds / 3_600
    return Number.isInteger(hrs) ? `${hrs} hr` : `${hrs.toFixed(1)} hr`
  }
  const days = Math.round(seconds / 86_400)
  return `${days}d`
}

const DB_NAME_ADJECTIVES = [
  'amber',
  'cedar',
  'cobalt',
  'coral',
  'ember',
  'flint',
  'harbor',
  'indigo',
  'maple',
  'meadow',
  'quartz',
  'river',
  'slate',
  'summit',
  'timber',
  'verve',
] as const

const DB_NAME_NOUNS = [
  'app',
  'atlas',
  'beacon',
  'core',
  'data',
  'ledger',
  'nexus',
  'pulse',
  'relay',
  'store',
  'vault',
  'works',
] as const

/** Generates a friendly DNS-safe PostgreSQL instance name matching `DatabaseNameSchema`. */
export function generateDatabaseName(): string {
  const adj = DB_NAME_ADJECTIVES[Math.floor(Math.random() * DB_NAME_ADJECTIVES.length)] ?? 'amber'
  const noun = DB_NAME_NOUNS[Math.floor(Math.random() * DB_NAME_NOUNS.length)] ?? 'app'
  const suffix = Math.floor(10 + Math.random() * 89)
  return `${adj}-${noun}-${suffix}`
}

export function parseIpAllowlistDraft(raw: string): { entries: string[]; error?: string } {
  const entries = raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (entries.length > 32) {
    return { entries, error: 'Use 32 CIDR entries or fewer.' }
  }
  for (const entry of entries) {
    const check = IpCidrEntrySchema.safeParse(entry)
    if (!check.success) {
      return { entries, error: `"${entry}": ${check.error.issues[0]?.message ?? 'Invalid IP or CIDR range.'}` }
    }
  }
  return { entries }
}

export function validateDatabaseCreateDraft(input: {
  name: string
  databaseName: string
  username: string
  publicAccess: boolean
  ipAllowlistRaw: string
}): Record<string, string> {
  const errors: Record<string, string> = {}
  const nameCheck = DatabaseNameSchema.safeParse(input.name)
  if (!nameCheck.success) {
    errors.name = nameCheck.error.issues[0]?.message ?? 'Enter a valid database name.'
  }
  const dbNameCheck = SqlIdentifierSchema.safeParse(input.databaseName.trim() || 'app')
  if (!dbNameCheck.success) {
    errors.databaseName = dbNameCheck.error.issues[0]?.message ?? 'Invalid PostgreSQL database identifier.'
  }
  const userCheck = SqlIdentifierSchema.safeParse(input.username.trim() || 'corevelos_admin')
  if (!userCheck.success) {
    errors.username = userCheck.error.issues[0]?.message ?? 'Invalid PostgreSQL username identifier.'
  }
  if (input.publicAccess) {
    const allowlist = parseIpAllowlistDraft(input.ipAllowlistRaw)
    if (allowlist.error) errors.ipAllowlist = allowlist.error
  }
  return errors
}

export function buildCreateDatabasePayload(input: {
  name: string
  projectId?: string | null
  databaseName: string
  username: string
  cpuMilli: number
  memoryMib: number
  storageMib: number
  autoPause: boolean
  idleTimeoutSeconds: number
  coldArchiveAfterPauseSeconds: number
  publicAccess: boolean
  poolingEnabled: boolean
  ipAllowlist: readonly string[]
  extensions: readonly string[]
}): CreateDatabaseBodyInput {
  const validExtSet = new Set(CURATED_POSTGRES_EXTENSIONS.map((item) => item.name))
  const extensions = [...new Set(input.extensions.filter((ext) => validExtSet.has(ext)))]
  const trimmedDb = input.databaseName.trim() || 'app'
  const trimmedUser = input.username.trim() || 'corevelos_admin'
  return {
    name: input.name.trim().toLowerCase(),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    version: '17',
    databaseName: trimmedDb,
    username: trimmedUser,
    cpuMilli: input.cpuMilli,
    memoryMib: input.memoryMib,
    storageMib: input.storageMib,
    autoPause: input.autoPause,
    idleTimeoutSeconds: input.idleTimeoutSeconds,
    coldArchiveAfterPauseSeconds: input.autoPause ? input.coldArchiveAfterPauseSeconds : 0,
    publicAccess: input.publicAccess,
    poolingEnabled: input.poolingEnabled,
    ...(input.publicAccess && input.ipAllowlist.length > 0 ? { ipAllowlist: [...input.ipAllowlist] } : {}),
    ...(extensions.length > 0 ? { extensions } : {}),
  }
}

export type DatabaseSnippetTab = 'curl' | 'json'

function shellJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/'/g, `'\\''`)
}

export function buildDatabaseApiSnippets(
  apiUrl: string,
  payload: CreateDatabaseBodyInput,
): Record<DatabaseSnippetTab, string> {
  const endpoint = `${stripTrailingSlashes(apiUrl)}/api/v1/databases`
  const curl = [
    `curl -fsS -X POST '${endpoint}' \\`,
    `  -H "Authorization: Bearer $COREVELOS_API_KEY" \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '${shellJson(payload)}'`,
  ].join('\n')
  return {
    curl,
    json: JSON.stringify(payload, null, 2),
  }
}

export type ConnectionSnippetTab = 'uri' | 'env' | 'psql' | 'node' | 'prisma' | 'python'

export const CONNECTION_SNIPPET_TABS: readonly { id: ConnectionSnippetTab; label: string }[] = [
  { id: 'uri', label: 'URI' },
  { id: 'env', label: '.env' },
  { id: 'psql', label: 'psql' },
  { id: 'node', label: 'Node.js' },
  { id: 'prisma', label: 'Prisma' },
  { id: 'python', label: 'Python' },
] as const

export function buildConnectionSnippets(
  conn: DatabaseConnectionInfo,
  options: { pooled: boolean },
): Record<ConnectionSnippetTab, string> {
  const activeUri = options.pooled
    ? (conn.poolerUri ?? conn.poolerUriMasked)
    : (conn.directUri ?? conn.directUriMasked)
  const directUri = conn.directUri ?? conn.directUriMasked
  const pooledUri = conn.poolerUri ?? conn.poolerUriMasked

  return {
    uri: activeUri,
    env: options.pooled
      ? [
          `DATABASE_URL="${pooledUri}"`,
          `DIRECT_URL="${directUri}"`,
        ].join('\n')
      : `DATABASE_URL="${directUri}"`,
    psql: `psql "${activeUri}"`,
    node: [
      `import { Pool } from 'pg'`,
      ``,
      `const pool = new Pool({`,
      `  connectionString: process.env.DATABASE_URL,`,
      `  ssl: { rejectUnauthorized: true },`,
      `})`,
      ``,
      `const { rows } = await pool.query('SELECT now()')`,
    ].join('\n'),
    prisma: [
      `// prisma/schema.prisma`,
      `datasource db {`,
      `  provider  = "postgresql"`,
      `  url       = env("DATABASE_URL") // PgBouncer pooled`,
      `  directUrl = env("DIRECT_URL")   // Direct for migrations`,
      `}`,
    ].join('\n'),
    python: [
      `import os, psycopg`,
      ``,
      `with psycopg.connect(os.environ["DATABASE_URL"]) as conn:`,
      `    with conn.cursor() as cur:`,
      `        cur.execute("SELECT version()")`,
      `        print(cur.fetchone())`,
    ].join('\n'),
  }
}

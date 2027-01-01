import { stripLeadingTrailingSlashes } from '../text-normalize.js'
/**
 * Managed PostgreSQL runtime configuration parsed from `CoreConfig`.
 *
 * Keeps object-storage backup configuration strictly S3-compatible
 * (Cloudflare R2 with `region=auto`, MinIO, AWS S3) and refuses half-configured
 * credentials so backups never silently drop data.
 */
import { z } from 'zod'
import type { CoreConfig } from '../coreConfig.js'

const booleanish = (defaultValue: boolean) =>
  z.preprocess((raw) => {
    if (raw === undefined || raw === '') return defaultValue
    if (typeof raw === 'boolean') return raw
    const value = String(raw).trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(value)) return true
    if (['0', 'false', 'no', 'off'].includes(value)) return false
    return raw
  }, z.boolean())

const ManagedDatabaseEnvSchema = z.object({
  MANAGED_PG_ENABLED: booleanish(true),
  MANAGED_PG_TEMPLATE_ID: z.string().trim().default('corevelos-postgres-17'),
  MANAGED_PG_DOMAIN: z.string().trim().default('db.localhost'),
  MANAGED_PG_PUBLIC_PORT: z.coerce.number().int().min(1).max(65_535).default(5432),
  MANAGED_PG_PROXY_BIND: z.string().trim().default('0.0.0.0'),
  MANAGED_PG_PROXY_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  MANAGED_PG_TLS_CERT_PATH: z.string().trim().default(''),
  MANAGED_PG_TLS_KEY_PATH: z.string().trim().default(''),
  MANAGED_PG_REQUIRE_TLS: booleanish(false),
  MANAGED_PG_EDGE_TOKEN: z.string().trim().default(''),
  MANAGED_PG_REAPER_POLL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(30_000),
  MANAGED_PG_DEFAULT_IDLE_PAUSE_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
  MANAGED_PG_DEFAULT_COLD_ARCHIVE_SECONDS: z.coerce.number().int().min(0).max(30 * 86_400).default(900),
  MANAGED_PG_WAKE_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(300_000).default(60_000),
  MANAGED_PG_BACKUP_S3_ENDPOINT: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_BUCKET: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_REGION: z.string().trim().default('auto'),
  MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY: z.string().trim().default(''),
  MANAGED_PG_BACKUP_S3_PREFIX: z.string().trim().default('managed-pg'),
  MANAGED_PG_BACKUP_VERIFY_TLS: booleanish(true),
})

export interface ManagedDatabaseBackupS3Config {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  prefix: string
  verifyTls: boolean
}

export interface ManagedDatabaseConfig {
  enabled: boolean
  templateId: string
  domain: string
  publicPort: number
  proxyBind: string
  proxyPort: number
  tlsCertPath: string
  tlsKeyPath: string
  requireTls: boolean
  edgeToken: string
  reaperPollMs: number
  defaultIdlePauseSeconds: number
  defaultColdArchiveSeconds: number
  wakeTimeoutMs: number
  backup?: ManagedDatabaseBackupS3Config
}

type ManagedDatabaseConfigFields = Pick<
  CoreConfig,
  | 'MANAGED_PG_ENABLED'
  | 'MANAGED_PG_TEMPLATE_ID'
  | 'MANAGED_PG_DOMAIN'
  | 'MANAGED_PG_PUBLIC_PORT'
  | 'MANAGED_PG_PROXY_BIND'
  | 'MANAGED_PG_PROXY_PORT'
  | 'MANAGED_PG_TLS_CERT_PATH'
  | 'MANAGED_PG_TLS_KEY_PATH'
  | 'MANAGED_PG_REQUIRE_TLS'
  | 'MANAGED_PG_EDGE_TOKEN'
  | 'MANAGED_PG_REAPER_POLL_MS'
  | 'MANAGED_PG_DEFAULT_IDLE_PAUSE_SECONDS'
  | 'MANAGED_PG_DEFAULT_COLD_ARCHIVE_SECONDS'
  | 'MANAGED_PG_WAKE_TIMEOUT_MS'
  | 'MANAGED_PG_BACKUP_S3_ENDPOINT'
  | 'MANAGED_PG_BACKUP_S3_BUCKET'
  | 'MANAGED_PG_BACKUP_S3_REGION'
  | 'MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID'
  | 'MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY'
  | 'MANAGED_PG_BACKUP_S3_PREFIX'
  | 'MANAGED_PG_BACKUP_VERIFY_TLS'
>

export function readManagedDatabaseConfig(config: ManagedDatabaseConfigFields): ManagedDatabaseConfig {
  const endpoint = config.MANAGED_PG_BACKUP_S3_ENDPOINT.trim()
  const bucket = config.MANAGED_PG_BACKUP_S3_BUCKET.trim()
  const accessKeyId = config.MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID.trim()
  const secretAccessKey = config.MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY.trim()
  const backupFields = [endpoint, bucket, accessKeyId, secretAccessKey]
  const anyBackup = backupFields.some(Boolean)
  const allBackup = backupFields.every(Boolean)
  if (anyBackup && !allBackup) {
    throw new Error(
      'Incomplete Managed PostgreSQL backup storage configuration: set all four of ' +
        'MANAGED_PG_BACKUP_S3_ENDPOINT, MANAGED_PG_BACKUP_S3_BUCKET, ' +
        'MANAGED_PG_BACKUP_S3_ACCESS_KEY_ID, and MANAGED_PG_BACKUP_S3_SECRET_ACCESS_KEY.',
    )
  }

  return {
    enabled: config.MANAGED_PG_ENABLED,
    templateId: config.MANAGED_PG_TEMPLATE_ID || 'corevelos-postgres-17',
    domain: config.MANAGED_PG_DOMAIN || 'db.localhost',
    publicPort: config.MANAGED_PG_PUBLIC_PORT,
    proxyBind: config.MANAGED_PG_PROXY_BIND,
    proxyPort: config.MANAGED_PG_PROXY_PORT,
    tlsCertPath: config.MANAGED_PG_TLS_CERT_PATH,
    tlsKeyPath: config.MANAGED_PG_TLS_KEY_PATH,
    requireTls:
      config.MANAGED_PG_REQUIRE_TLS ||
      Boolean(config.MANAGED_PG_TLS_CERT_PATH && config.MANAGED_PG_TLS_KEY_PATH),
    edgeToken: config.MANAGED_PG_EDGE_TOKEN,
    reaperPollMs: config.MANAGED_PG_REAPER_POLL_MS,
    defaultIdlePauseSeconds: config.MANAGED_PG_DEFAULT_IDLE_PAUSE_SECONDS,
    defaultColdArchiveSeconds: config.MANAGED_PG_DEFAULT_COLD_ARCHIVE_SECONDS,
    wakeTimeoutMs: config.MANAGED_PG_WAKE_TIMEOUT_MS,
    ...(allBackup
      ? {
          backup: {
            endpoint,
            bucket,
            region: config.MANAGED_PG_BACKUP_S3_REGION || 'auto',
            accessKeyId,
            secretAccessKey,
            prefix: stripLeadingTrailingSlashes(config.MANAGED_PG_BACKUP_S3_PREFIX) || 'managed-pg',
            verifyTls: config.MANAGED_PG_BACKUP_VERIFY_TLS,
          },
        }
      : {}),
  }
}

/**
 * Parses `MANAGED_PG_*` variables directly from a raw process environment so
 * host API shells that maintain their own `EnvSchema` can adopt Managed
 * PostgreSQL without duplicating config declarations.
 */
export function readManagedDatabaseEnv(env: NodeJS.ProcessEnv = process.env): ManagedDatabaseConfig {
  const parsed = ManagedDatabaseEnvSchema.parse(env)
  return readManagedDatabaseConfig(parsed)
}

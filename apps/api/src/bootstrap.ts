/**
 * First-boot idempotent bootstrapping for self-hosted OSS deployments:
 *  1. Seeds the local admin account if `COREVELOS_ADMIN_EMAIL` + `COREVELOS_ADMIN_PASSWORD`
 *     are configured and no admin exists yet.
 *  2. Seeds an initial `"Default CLI/SDK Key"` (`COREVELOS_BOOTSTRAP_API_KEY` or a freshly
 *     generated `cv_...` key) on first boot when zero active keys exist, optionally saving it
 *     with mode `0600` inside `COREVELOS_DATA_DIR/bootstrap-api-key.txt` and returning it once
 *     for the startup banner.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isApiKeyToken } from '@corevelos/contract'
import type { Db } from '@corevelos/control-plane/db/pool.js'
import type { KeyService } from '@corevelos/control-plane/keys/service.js'
import { hashSecret, parseApiKeyToken } from '@corevelos/control-plane/keys/token.js'
import type { ProjectService } from '@corevelos/control-plane/projects/service.js'
import type { OssConfig } from './config.js'
import { hashLocalPassword, OSS_LOCAL_SUBJECT_ID } from './localAuthPlugin.js'

export interface BootstrapResult {
  seededAdminEmail?: string
  bootstrapApiKey?: string
  bootstrapKeyFile?: string
}

export async function runOssBootstrap(opts: {
  db: Db
  keys: KeyService
  projects: ProjectService
  config: OssConfig
}): Promise<BootstrapResult> {
  const { db, keys, projects, config } = opts
  const result: BootstrapResult = {}

  // Ensure the Default project exists for `'local'`
  const defaultProject = await projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)

  // 1. Optional pre-seeded local admin account
  if (config.COREVELOS_ADMIN_EMAIL && config.COREVELOS_ADMIN_PASSWORD) {
    if (config.COREVELOS_ADMIN_PASSWORD.length < 10) {
      throw new Error('COREVELOS_ADMIN_PASSWORD must be at least 10 characters long.')
    }
    const email = config.COREVELOS_ADMIN_EMAIL.toLowerCase()
    const passwordHash = await hashLocalPassword(config.COREVELOS_ADMIN_PASSWORD)
    const now = Date.now()
    const inserted = await db.query(
      `INSERT INTO oss_local_users (id, email, password_hash, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (id) DO NOTHING`,
      [OSS_LOCAL_SUBJECT_ID, email, passwordHash, now],
    )
    if ((inserted.rowCount ?? 0) > 0) {
      result.seededAdminEmail = email
    }
  }

  // 2. First-boot bootstrap API key (only when zero API keys exist in `'local'`)
  const existingKeys = await keys.list(OSS_LOCAL_SUBJECT_ID)
  if (existingKeys.length === 0) {
    if (config.COREVELOS_BOOTSTRAP_API_KEY) {
      if (!isApiKeyToken(config.COREVELOS_BOOTSTRAP_API_KEY)) {
        throw new Error(
          'COREVELOS_BOOTSTRAP_API_KEY must follow the Corevelos API key format: cv_<10-char-id>_<43-char-secret>.',
        )
      }
      const parsed = parseApiKeyToken(config.COREVELOS_BOOTSTRAP_API_KEY)!
      const digest = hashSecret(parsed.secret, config.API_KEY_PEPPER)
      const now = Date.now()
      await db.query(
        `INSERT INTO api_keys
           (key_id, subject_id, organization_id, project_id, name, secret_hash, created_at, last_used_at, revoked_at)
         VALUES ($1, $2, NULL, $3, $4, $5, $6, NULL, NULL)
         ON CONFLICT (key_id) DO NOTHING`,
        [parsed.keyId, OSS_LOCAL_SUBJECT_ID, defaultProject.id, 'Bootstrap CLI/SDK Key', digest, now],
      )
      result.bootstrapApiKey = config.COREVELOS_BOOTSTRAP_API_KEY
    } else {
      const created = await keys.create(
        OSS_LOCAL_SUBJECT_ID,
        'Default CLI/SDK Key',
        null,
        defaultProject.id,
      )
      result.bootstrapApiKey = created.token
    }

    if (config.COREVELOS_DATA_DIR && result.bootstrapApiKey) {
      mkdirSync(config.COREVELOS_DATA_DIR, { recursive: true, mode: 0o700 })
      const keyFile = join(config.COREVELOS_DATA_DIR, 'bootstrap-api-key.txt')
      writeFileSync(keyFile, result.bootstrapApiKey + '\n', { mode: 0o600 })
      result.bootstrapKeyFile = keyFile
    }
  }

  return result
}

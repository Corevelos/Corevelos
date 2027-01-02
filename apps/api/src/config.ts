/**
 * Standalone self-hosted OSS configuration (`OssConfig`).
 *
 * Extends `CoreEnvSchema` with zero-friction self-hosting defaults:
 * - Local auth modes (`local`, `api-key`, `none`)
 * - Automatic first-boot cryptographic secret generation & persistence in
 *   `COREVELOS_DATA_DIR/secrets.json` (when not supplied explicitly via env)
 * - Optional Velos BYOC env-seeded keys and static OSS Console serving.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CoreEnvSchema, parseCoreConfig } from '@corevelos/control-plane/coreConfig.js'
import { LocalAuthModeSchema } from '@corevelos/contract'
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

export const OssEnvSchema = CoreEnvSchema.extend({
  COREVELOS_AUTH_MODE: LocalAuthModeSchema.default('local'),
  COREVELOS_ALLOW_INSECURE_NO_AUTH: booleanish(false),
  COREVELOS_ADMIN_EMAIL: z.string().trim().default(''),
  COREVELOS_ADMIN_PASSWORD: z.string().default(''),
  COREVELOS_BOOTSTRAP_API_KEY: z.string().trim().default(''),
  COREVELOS_DATA_DIR: z.string().trim().default(''),
  COREVELOS_AUTO_MIGRATE: booleanish(true),
  COREVELOS_AUTO_SYNC_TEMPLATES: booleanish(true),
  COREVELOS_SERVE_CONSOLE: booleanish(false),
  OSS_CONSOLE_DIST_DIR: z.string().trim().default(''),
  SESSION_SECRET: z.string().default(''),
  SESSION_COOKIE_NAME: z.string().min(1).default('cv_oss_session'),
  AUTH_CSRF_COOKIE_NAME: z.string().min(1).default('cv-csrf'),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(300).max(90 * 86_400).default(7 * 86_400),
  MAX_API_KEYS_PER_SUBJECT: z.coerce.number().int().min(1).max(1_000).default(50),
  CUBEOPS_URL: z.string().url().default('http://127.0.0.1:3010'),
  LOG_STREAM_POLL_MS: z.coerce.number().int().min(200).max(60_000).default(3_000),
  PUBLIC_URL: z.string().trim().default(''),
  NODE_EXTRA_CA_CERTS: z.string().trim().default(''),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().trim().default(''),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().trim().default(''),
  // Optional env-seeded BYOC LLM keys & default selection for Velos AI Agent
  VELOS_DEFAULT_PROVIDER_ID: z.string().trim().default(''),
  VELOS_DEFAULT_MODEL_ID: z.string().trim().default(''),
  VELOS_ANTHROPIC_API_KEY: z.string().trim().default(''),
  VELOS_OPENAI_API_KEY: z.string().trim().default(''),
  VELOS_GOOGLE_API_KEY: z.string().trim().default(''),
  VELOS_OPENROUTER_API_KEY: z.string().trim().default(''),
  VELOS_OLLAMA_BASE_URL: z.string().trim().default(''),
  VELOS_OLLAMA_MODEL: z.string().trim().default(''),
  // Sandbox templates that ship the vendor CLIs for guided subscription sign-in.
  // Empty disables the relay unless a caller passes `template` explicitly.
  AGENT_LOGIN_TEMPLATE_CLAUDE: z.string().trim().default(''),
  AGENT_LOGIN_TEMPLATE_CODEX: z.string().trim().default(''),
})

interface PersistedSecrets {
  apiKeyPepper?: string
  sessionSecret?: string
  velosEncryptionKey?: string
}

function loadOrGenerateSecrets(dataDir: string): Required<PersistedSecrets> {
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const filePath = join(dataDir, 'secrets.json')
    let existing: PersistedSecrets = {}
    if (existsSync(filePath)) {
      try {
        existing = JSON.parse(readFileSync(filePath, 'utf8')) as PersistedSecrets
      } catch {
        existing = {}
      }
    }
    const next: Required<PersistedSecrets> = {
      apiKeyPepper: existing.apiKeyPepper || randomBytes(32).toString('base64url'),
      sessionSecret: existing.sessionSecret || randomBytes(32).toString('base64url'),
      velosEncryptionKey: existing.velosEncryptionKey || randomBytes(32).toString('base64'),
    }
    if (
      next.apiKeyPepper !== existing.apiKeyPepper ||
      next.sessionSecret !== existing.sessionSecret ||
      next.velosEncryptionKey !== existing.velosEncryptionKey
    ) {
      writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    }
    return next
  }
  return {
    apiKeyPepper: randomBytes(32).toString('base64url'),
    sessionSecret: randomBytes(32).toString('base64url'),
    velosEncryptionKey: randomBytes(32).toString('base64'),
  }
}

export function parseOssConfig(source: NodeJS.ProcessEnv = process.env) {
  // Normalize empty-string optional secrets/overrides (e.g. Docker Compose `${VAR:-}`)
  const normalized: NodeJS.ProcessEnv = { ...source }
  for (const key of [
    'API_KEY_PEPPER',
    'SESSION_SECRET',
    'VELOS_ENCRYPTION_KEY',
    'DATABASE_POOL_MAX',
    'RATE_LIMIT_MAX',
    'RATE_LIMIT_SANDBOX_CREATE_MAX',
    'WEBHOOK_POLL_MS',
    'WEBHOOK_ATTEMPT_TIMEOUT_MS',
    'SCHEDULES_POLL_MS',
    'MCP_PUBLIC_URL',
    'PREVIEW_PUBLIC_URL',
    'CUBE_TEMPLATE_ID',
    'VELOS_TEMPLATE_ID',
    'VELOS_DEFAULT_MODEL_ID',
    'VELOS_DEFAULT_PROVIDER_ID',
    'SSH_ACCESS_ENABLED',
    'SSH_ACCESS_WS_PORT',
    'SSH_ACCESS_PUBLIC_PORT',
    'SSH_ACCESS_USERNAME',
    'SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD',
  ]) {
    if (normalized[key] !== undefined && normalized[key]!.trim() === '') {
      delete normalized[key]
    }
  }
  const core = parseCoreConfig(normalized)
  const raw = OssEnvSchema.parse(normalized)
  const needsGenerated =
    !normalized.API_KEY_PEPPER ||
    !normalized.SESSION_SECRET ||
    !normalized.VELOS_ENCRYPTION_KEY
  const generated = needsGenerated ? loadOrGenerateSecrets(raw.COREVELOS_DATA_DIR) : undefined

  const apiKeyPepper = normalized.API_KEY_PEPPER?.trim() || generated!.apiKeyPepper
  const sessionSecret = normalized.SESSION_SECRET?.trim() || generated!.sessionSecret
  const velosEncryptionKey = normalized.VELOS_ENCRYPTION_KEY?.trim() || generated!.velosEncryptionKey
  const publicApiUrl = raw.PUBLIC_API_URL.trim() || raw.PUBLIC_URL.trim()

  return {
    ...core,
    ...raw,
    API_KEY_PEPPER: apiKeyPepper,
    SESSION_SECRET: sessionSecret,
    VELOS_ENCRYPTION_KEY: velosEncryptionKey,
    PUBLIC_API_URL: publicApiUrl,
    isProduction: core.isProduction,
    isTest: core.isTest,
  } as const
}

export type OssConfig = ReturnType<typeof parseOssConfig>

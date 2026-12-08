/**
 * Control-plane API contract schemas with configurable execution limits.
 *
 * Unlike the Cloud app shell, this library module never reads `process.env` at
 * import time — it defaults to `DEFAULT_LIMITS` from `@corevelos/contract` and
 * exposes `createControlPlaneSchemas(limits)` + `limitsFromCoreConfig(config)`
 * so app shells can instantiate schemas bound to their validated runtime config.
 */
import { createRequestSchemas, DEFAULT_LIMITS, type ContractLimits } from '@corevelos/contract'
import type { CoreConfig } from './coreConfig.js'

export function limitsFromCoreConfig(
  cfg: Pick<
    CoreConfig,
    | 'MAX_SANDBOX_TIMEOUT_SECONDS'
    | 'DEFAULT_SANDBOX_TIMEOUT_SECONDS'
    | 'MAX_COMMAND_TIMEOUT_MS'
    | 'DEFAULT_COMMAND_TIMEOUT_MS'
    | 'DEFAULT_CODE_TIMEOUT_MS'
    | 'BODY_LIMIT_BYTES'
    | 'MAX_UPLOAD_BYTES'
    | 'MAX_DOWNLOAD_BYTES'
  >,
): ContractLimits {
  return {
    maxSandboxTimeoutSeconds: cfg.MAX_SANDBOX_TIMEOUT_SECONDS,
    defaultSandboxTimeoutSeconds: cfg.DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    maxCommandTimeoutMs: cfg.MAX_COMMAND_TIMEOUT_MS,
    defaultCommandTimeoutMs: cfg.DEFAULT_COMMAND_TIMEOUT_MS,
    defaultCodeTimeoutMs: cfg.DEFAULT_CODE_TIMEOUT_MS,
    bodyLimitBytes: cfg.BODY_LIMIT_BYTES,
    maxUploadBytes: cfg.MAX_UPLOAD_BYTES,
    maxDownloadBytes: cfg.MAX_DOWNLOAD_BYTES,
  }
}

export function createControlPlaneSchemas(limits: ContractLimits = DEFAULT_LIMITS) {
  return createRequestSchemas(limits)
}

export const servedLimits: ContractLimits = DEFAULT_LIMITS

export const {
  CreateSandboxBodySchema,
  RunCommandBodySchema,
  RunCodeBodySchema,
  WriteFileBodySchema,
  ResumeBodySchema,
  SetTimeoutBodySchema,
  RefreshBodySchema,
  ForkSandboxBodySchema,
  PtyQuerySchema,
  CreateScheduleBodySchema,
  UpdateScheduleBodySchema,
} = createRequestSchemas(DEFAULT_LIMITS)

export * from '@corevelos/contract'

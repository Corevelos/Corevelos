/**
 * Execution and payload budgets that bound the request schemas.
 *
 * These live in the contract rather than in the API's `config.ts` because both
 * sides of the wire need them: the service enforces them, and the console wants
 * to reject an out-of-range timeout before spending a round trip on it. The
 * service passes its own env-derived values in; anything that cannot read the
 * service env — a browser, a generated client — falls back to `DEFAULT_LIMITS`.
 */

import { z } from 'zod'

/** Explicit unlimited sandbox lifetime; zero is never an unlimited sentinel. */
export const NEVER_TIMEOUT = -1 as const

/** Bounds applied to the timeout and payload fields of the request schemas. */
export interface ContractLimits {
  /** Ceiling for a sandbox's wall-clock lifetime, in seconds. */
  maxSandboxTimeoutSeconds: number
  /** Lifetime applied when `timeoutSeconds` is omitted on create. */
  defaultSandboxTimeoutSeconds: number
  /** Ceiling for a single command or code execution, in milliseconds. */
  maxCommandTimeoutMs: number
  /** Applied when `timeoutMs` is omitted on `POST /commands`. */
  defaultCommandTimeoutMs: number
  /** Applied when `timeoutMs` is omitted on `POST /code`. */
  defaultCodeTimeoutMs: number
  /** Largest accepted `content` for a guest file write, in bytes. */
  bodyLimitBytes: number
  /**
   * Largest body accepted by `POST /files/upload`, in bytes.
   *
   * Separate from `bodyLimitBytes` because the two bound different things: that
   * one bounds a JSON document this process parses, this one bounds raw bytes it
   * only forwards. A console that hard-codes either number tells the operator a
   * ceiling the deployment may not have — which is why this is served.
   */
  maxUploadBytes: number
  /** Largest guest file `GET /files/download` will serve, in bytes. */
  maxDownloadBytes: number
}

/**
 * Mirrors the `EnvSchema` defaults in the API's `config.ts`. A deployment that
 * tightens its env will report the real ceilings in its OpenAPI document; these
 * are what a client should assume when it has not read that document.
 */
export const DEFAULT_LIMITS: ContractLimits = {
  maxSandboxTimeoutSeconds: 3_600,
  defaultSandboxTimeoutSeconds: 600,
  maxCommandTimeoutMs: 600_000,
  defaultCommandTimeoutMs: 120_000,
  defaultCodeTimeoutMs: 120_000,
  bodyLimitBytes: 8 * 1024 * 1024,
  maxUploadBytes: 32 * 1024 * 1024,
  maxDownloadBytes: 32 * 1024 * 1024,
}

/**
 * Effective ceilings served by `GET /api/v1/limits` for the authenticated caller.
 * Extends static deployment ceilings with optional workspace lifetime policy
 * bounds so clients (console, SDKs, CLI, MCP) know whether unlimited (`-1`)
 * lifetimes are permitted before sending a request.
 */
export interface EffectiveLimits extends ContractLimits {
  /** Whether the caller's policy permits unlimited (`-1` / `NEVER_TIMEOUT`) VM lifetimes. Defaults to `true` when omitted. */
  allowUnlimitedSandboxTimeout?: boolean
  /** Hard wall-clock VM lifetime ceiling (seconds) enforced for the caller's policy, or `null` when unlimited. */
  hardMaxSandboxLifetimeSeconds?: number | null
}

/**
 * The same document, as a schema, so a deployment can serve its *own* ceilings.
 *
 * `DEFAULT_LIMITS` is what a client assumes before it has asked; this is what it
 * gets when it does. `satisfies` is the guard that keeps the two from drifting:
 * drop a field the interface promises and this file stops compiling, which is
 * strictly better than a console quietly falling back to a stale constant.
 */
export const LimitsResponseSchema = z.object({
  maxSandboxTimeoutSeconds: z.number().int().positive(),
  defaultSandboxTimeoutSeconds: z.number().int().positive(),
  maxCommandTimeoutMs: z.number().int().positive(),
  defaultCommandTimeoutMs: z.number().int().positive(),
  defaultCodeTimeoutMs: z.number().int().positive(),
  bodyLimitBytes: z.number().int().positive(),
  maxUploadBytes: z.number().int().positive(),
  maxDownloadBytes: z.number().int().positive(),
  allowUnlimitedSandboxTimeout: z.boolean().optional(),
  hardMaxSandboxLifetimeSeconds: z.number().int().positive().nullable().optional(),
}) satisfies z.ZodType<EffectiveLimits>

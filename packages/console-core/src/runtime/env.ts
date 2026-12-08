import { API_PREFIX } from '@corevelos/contract'

/**
 * Neutral console runtime configuration consumed by `@corevelos/console-core`.
 *
 * Contains zero WorkOS or Cloud-specific flags. App shells (`apps/oss-console`
 * or Cloud `apps/console`) call `configureConsoleEnv(...)` during bootstrap if
 * they need to override defaults.
 */
const viteEnv = (import.meta as { env?: Record<string, unknown> }).env ?? {}
const buildEnv = viteEnv as Record<string, string | undefined>
const isDevBuild = viteEnv.DEV === true || viteEnv.DEV === 'true'

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
}

function normalizeBaseUrl(raw: string | undefined): string {
  const value = (raw ?? API_PREFIX).trim()
  return value.endsWith('/') ? value.slice(0, -1) : value
}

export interface ConsoleEnv {
  apiBaseUrl: string
  csrfCookieName: string
  fleetPollMs: number
  isDev: boolean
  /** True when the browser authenticates via an HttpOnly session cookie (rather than a pasted bearer token). */
  usesCookieAuth: boolean
}

const configuredApiBaseUrl = normalizeBaseUrl(buildEnv.VITE_API_BASE_URL)

export const consoleEnv: ConsoleEnv = {
  apiBaseUrl: isDevBuild ? configuredApiBaseUrl : API_PREFIX,
  csrfCookieName: buildEnv.VITE_AUTH_CSRF_COOKIE_NAME?.trim() || 'cv-csrf',
  fleetPollMs: readPositiveInt(buildEnv.VITE_FLEET_POLL_MS, 5_000),
  isDev: isDevBuild,
  usesCookieAuth: !isDevBuild || buildEnv.VITE_AUTH_MODE?.trim() !== 'token',
}

export function configureConsoleEnv(overrides: Partial<ConsoleEnv>): void {
  Object.assign(consoleEnv, overrides)
}

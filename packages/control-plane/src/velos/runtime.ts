import { VELOS_PERMISSION_CONFIG } from './permissions.js'

/** Shared by the clean image and every fresh/resumed conversation process. */
export const VELOS_RUNTIME_DEFAULTS = {
  autoupdate: false,
  snapshot: false,
  share: 'disabled',
  default_agent: 'velos',
  enabled_providers: ['corevelos'],
  ...VELOS_PERMISSION_CONFIG,
} as const

/** No credentials or deployment addresses belong in these image defaults. */
export const VELOS_SERVER_ENV = {
  HOME: '/root',
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
  OPENCODE_DISABLE_MODELS_FETCH: 'true',
} as const

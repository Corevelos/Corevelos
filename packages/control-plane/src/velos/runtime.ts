import { VELOS_PERMISSION_CONFIG } from './permissions.js'

/** Shared by the clean image and every fresh/resumed conversation process.
 * Tuned for headless 1 vCPU / 2 GiB MicroVMs: disables background LSP servers
 * and auto-formatters to prevent silent OOM/CPU spikes, and enables tool-output
 * compaction pruning to curb context bloat across long turns. */
export const VELOS_RUNTIME_DEFAULTS = {
  autoupdate: false,
  snapshot: false,
  share: 'disabled',
  lsp: false,
  formatter: false,
  compaction: {
    auto: true,
    prune: true,
  },
  default_agent: 'velos',
  enabled_providers: ['corevelos'],
  ...VELOS_PERMISSION_CONFIG,
} as const

/** No credentials or deployment addresses belong in these image defaults.
 * Disables network-bound startup fetches, unused cloud OAuth plugins, embedded
 * web UI, and background inotify watchers for fast air-gap-safe cold starts
 * and minimal idle CPU/RAM across high-concurrency MicroVM fleets. */
export const VELOS_SERVER_ENV = {
  HOME: '/root',
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
  OPENCODE_DISABLE_MODELS_FETCH: 'true',
  OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
  OPENCODE_DISABLE_EMBEDDED_WEB_UI: 'true',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
  OPENCODE_DISABLE_CLAUDE_CODE: 'true',
  OPENCODE_DISABLE_TERMINAL_TITLE: 'true',
  OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: 'true',
} as const

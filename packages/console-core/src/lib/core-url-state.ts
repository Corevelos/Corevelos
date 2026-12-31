import {
  HostedHostnameSchema,
  HostedServiceIdSchema,
  ProjectIdSchema,
} from '@corevelos/contract'
import { z } from 'zod'

/** Core URL search-param schemas shared across OSS and Cloud console shells. */

export const ApplicationSectionSchema = z.enum(['deployments', 'environment', 'access', 'settings'])
export type ApplicationSection = z.infer<typeof ApplicationSectionSchema>

export const FleetSearchSchema = z.object({
  view: z.literal('networking').optional().catch(undefined), // Legacy links only.
  networkQuery: z.string().max(128).optional().catch(undefined),
  appQuery: z.string().max(128).optional().catch(undefined),
  scope: z.literal('workspace').optional().catch(undefined),
  service: HostedServiceIdSchema.optional().catch(undefined),
  section: ApplicationSectionSchema.optional().catch(undefined),
  dnsHostname: HostedHostnameSchema.optional().catch(undefined),
  dnsDeclined: z.boolean().optional().catch(undefined),
  dnsService: HostedServiceIdSchema.optional().catch(undefined),
  stateToken: z.string().max(128).optional().catch(undefined),
  code: z.string().max(4096).optional().catch(undefined),
  oauthError: z.boolean().optional().catch(undefined),
  githubState: z.string().max(128).optional().catch(undefined),
  githubCode: z.string().max(4096).optional().catch(undefined),
  githubInstallationId: z.coerce.number().int().positive().optional().catch(undefined),
  githubSetupAction: z.enum(['install', 'update', 'request']).optional().catch(undefined),
  deployGitHub: z.boolean().optional().catch(undefined),
  deploy: z.enum(['app', 'github']).optional().catch(undefined),
  create: z.literal('vm').optional().catch(undefined),
  state: z.enum(['running', 'paused', 'pausing', 'unknown']).optional(),
  label: z.string().max(2048).optional(),
  cursor: z.string().min(1).max(512).optional(),
  q: z.string().max(128).optional().catch(undefined),
  project: ProjectIdSchema.optional().catch(undefined),
  quickstart: z
    .union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')])
    .transform((value) => (value ? true : undefined))
    .optional()
    .catch(undefined),
})

export type FleetSearch = z.infer<typeof FleetSearchSchema>

function parseFleetSearchSafe(input: Record<string, unknown>): FleetSearch {
  const first = FleetSearchSchema.safeParse(input)
  if (first.success) return first.data
  const sanitized: Record<string, unknown> = { ...input }
  for (const issue of first.error.issues) {
    const key = issue.path[0]
    if (typeof key === 'string') delete sanitized[key]
  }
  const second = FleetSearchSchema.safeParse(sanitized)
  return second.success ? second.data : {}
}

/** Cloudflare and GitHub both return `state`, which is also the machine filter. */
export function parseFleetLocation(input: Record<string, unknown>): FleetSearch {
  const state = input.state
  if (typeof state === 'string' && /^gh_[A-Za-z0-9_-]{43}$/.test(state)) {
    return parseFleetSearchSafe({
      ...input,
      state: undefined,
      githubState: state,
      githubCode: typeof input.code === 'string' ? input.code : undefined,
      githubInstallationId: input.installation_id ?? input.githubInstallationId,
      githubSetupAction: typeof input.setup_action === 'string' ? input.setup_action : input.githubSetupAction,
      code: undefined,
    })
  }
  if (typeof state === 'string' && /^[A-Za-z0-9_-]{43}$/.test(state)) {
    return parseFleetSearchSafe({ ...input, state: undefined, stateToken: state,
      oauthError: Object.hasOwn(input, 'error') || undefined })
  }
  return parseFleetSearchSafe(input)
}

export function canonicalMachineFleet(search: FleetSearch, hash = '') {
  const { view, networkQuery, ...current } = search
  const wasNetworking = view === 'networking' || networkQuery !== undefined
  return {
    hash: hash || (wasNetworking && !current.service ? 'applications' : ''),
    search: {
      ...current,
      scope: wasNetworking ? undefined : current.scope,
      appQuery: current.appQuery ?? networkQuery,
      section: current.service ? current.section ?? (wasNetworking ? 'access' as const : undefined) : undefined,
    },
  }
}

/** Fixed metrics cadence. Refresh settings are not user-configurable. */
export const DEFAULT_METRICS_INTERVAL_MS = 5_000

export const WorkspaceSearchSchema = z.object({
  tab: z
    .enum([
      'overview',
      'desktop',
      'networking',
      'terminal',
      'ssh',
      'files',
      'code',
      'processes',
      'metrics',
      'logs',
      'preview',
      'snapshots',
      'inspect',
    ])
    .transform(tab => tab === 'logs' ? 'terminal' as const : tab === 'networking' || tab === 'inspect' ? 'overview' as const : tab)
    .default('terminal'),
  file: z.string().min(1).max(4096).optional(),
  service: HostedServiceIdSchema.optional().catch(undefined),
  follow: z
    .union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')])
    .default(true),
  level: z.enum(['all', 'debug', 'info', 'warn', 'error']).catch('all').default('all'),
  sampling: z.literal(true).catch(true).default(true),
  every: z.literal(DEFAULT_METRICS_INTERVAL_MS)
    .catch(DEFAULT_METRICS_INTERVAL_MS)
    .default(DEFAULT_METRICS_INTERVAL_MS),
})

export type WorkspaceSearch = z.infer<typeof WorkspaceSearchSchema>

export const CoreKeysSearchSchema = z.object({
  category: z.enum(['general', 'velos-agent']).optional(),
  history: z.boolean().default(false),
  key: z.string().min(1).max(64).optional(),
})

export type CoreKeysSearch = z.infer<typeof CoreKeysSearchSchema>

export const TemplatesSearchSchema = z.object({
  type: z.enum(['all', 'apps', 'images']).optional().catch(undefined),
  catalog: z.enum(['machines', 'apps']).optional().catch(undefined),
  create: z.literal('image').optional().catch(undefined),
  app: z.string().min(1).max(64).optional().catch(undefined),
  vm: z.string().min(1).max(128).optional().catch(undefined),
  source: z.enum(['all', 'platform', 'user', 'velos']).catch('all').default('all'),
  kind: z.enum(['template', 'snapshot', 'all']).catch('template').default('template'),
  template: z.string().min(1).max(128).optional().catch(undefined),
  build: z.string().min(1).max(128).optional().catch(undefined),
}).transform(({ catalog, type, ...rest }) => ({
  ...rest,
  type: type ?? (catalog === 'apps' ? ('apps' as const) : ('images' as const)),
}))

export type TemplatesSearch = z.output<typeof TemplatesSearchSchema>

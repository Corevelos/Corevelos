import { randomBytes } from 'node:crypto'
import type { HostingConfig } from './config.js'
import { HostedReleaseSpecSchema, type DeployCatalogApp } from '@corevelos/contract'
import type { HostedEnvironmentEntry } from './environment.js'

export const catalogVolumePath = '/mnt/corevelos-app-data'

export type CatalogLocalSubmount = {
  name: string
  seedFrom?: string
  venv?: boolean
}

export type CatalogSyncedSubmount = {
  name: string
  intervalSeconds?: number
}

export type CatalogApp = {
  id: string
  name: string
  description: string
  version: string
  access: 'https' | 'private'
  port: number
  healthPath: string
  image: string
  dataPath: string
  uid: number
  gid: number
  dataMode?: number
  localRoot?: boolean
  persistentSubmounts?: readonly string[]
  localSubmounts?: readonly CatalogLocalSubmount[]
  syncedSubmounts?: readonly CatalogSyncedSubmount[]
  templateSetting?: 'HOSTING_RELEASE_OPENCLAW_TEMPLATE'
  command?: string[]
  publishHost?: 'loopback' | 'interface'
  requiredVcpu?: number
  requiredMemoryMib?: number
  usernameVariable?: string
  defaultUsername?: string
  passwordVariable: string
  variables: Record<string, string>
  generatedSecrets?: string[]
  unavailableReason?: string
}

export const hostedCatalog: readonly CatalogApp[] = [
  {
    id: 'grafana',
    name: 'Grafana',
    description: 'Build dashboards for metrics, logs, and traces.',
    version: '13.3.2',
    access: 'https',
    port: 3000,
    healthPath: '/api/health',
    image: 'docker.io/grafana/grafana@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101',
    dataPath: '/var/lib/grafana',
    uid: 472,
    gid: 0,
    usernameVariable: 'GF_SECURITY_ADMIN_USER',
    defaultUsername: 'admin',
    passwordVariable: 'GF_SECURITY_ADMIN_PASSWORD',
    variables: {
      GF_AUTH_ANONYMOUS_ENABLED: 'false',
      GF_USERS_ALLOW_SIGN_UP: 'false',
      GF_SECURITY_COOKIE_SECURE: 'true',
      GF_DATABASE_WAL: 'true',
      GF_DATABASE_QUERY_RETRIES: '5',
    },
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    description: 'Run a private personal AI assistant with your own model provider and channels.',
    version: '2026.11.3',
    access: 'private',
    port: 8080,
    healthPath: '/healthz',
    image: 'docker.io/coollabsio/openclaw@sha256:eebbf7661330c4d39c711c650b863204e84feedfffc7b704964ea326b99457ab',
    dataPath: '/data',
    uid: 0,
    gid: 0,
    dataMode: 0o755,
    localRoot: true,
    persistentSubmounts: ['workspace'],
    localSubmounts: [
      { name: 'linuxbrew', seedFrom: '/home/linuxbrew/.linuxbrew' },
      { name: 'venv', venv: true },
    ],
    syncedSubmounts: [
      { name: '.openclaw', intervalSeconds: 30 },
      { name: 'npm-global', intervalSeconds: 60 },
      { name: 'uv', intervalSeconds: 60 },
      { name: 'go', intervalSeconds: 60 },
    ],
    templateSetting: 'HOSTING_RELEASE_OPENCLAW_TEMPLATE',
    command: ['/app/scripts/entrypoint.sh'],
    publishHost: 'interface',
    requiredVcpu: 2,
    requiredMemoryMib: 4096,
    usernameVariable: 'AUTH_USERNAME',
    defaultUsername: 'admin',
    passwordVariable: 'AUTH_PASSWORD',
    variables: {
      OPENCLAW_GATEWAY_PORT: '18789',
      OPENCLAW_GATEWAY_BIND: 'loopback',
      OPENCLAW_STATE_DIR: '/data/.openclaw',
      OPENCLAW_WORKSPACE_DIR: '/data/workspace',
      OPENCLAW_ALLOWED_ORIGINS: 'http://localhost:8080,http://127.0.0.1:8080',
      OPENCLAW_DISABLE_BONJOUR: '1',
      OPENCLAW_NO_RESPAWN: '1',
      NODE_COMPILE_CACHE: '/var/tmp/openclaw-compile-cache',
      XDG_CACHE_HOME: '/var/tmp/openclaw-cache',
      HOOKS_ENABLED: 'false',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
    },
    generatedSecrets: ['OPENCLAW_GATEWAY_TOKEN'],
  },
  {
    id: '9router',
    name: '9Router',
    description: 'Route AI requests through a private gateway for your team.',
    version: '0.5.116',
    access: 'private',
    port: 20128,
    healthPath: '/login',
    image: 'docker.io/decolua/9router@sha256:12086f97857f784ab7762e95595f70d71279a7a60c800af0f100183e8da7ea36',
    dataPath: '/app/data',
    uid: 1000,
    gid: 1000,
    passwordVariable: 'INITIAL_PASSWORD',
    variables: { DATA_DIR: '/app/data', REQUIRE_API_KEY: 'true', ENABLE_REQUEST_LOGS: 'false' },
    generatedSecrets: ['JWT_SECRET', 'API_KEY_SECRET', 'MACHINE_ID_SALT'],
  },
  {
    id: 'n8n',
    name: 'n8n',
    description: 'Build private workflow automations with visual nodes and webhooks.',
    version: '2.47.7',
    access: 'private',
    port: 5678,
    healthPath: '/healthz/readiness',
    image: 'docker.io/n8nio/n8n@sha256:b4b90747b81fcda7e76550c0d3aa7f0f64917a1e9573cff40d6834eaf2e0f8ea',
    dataPath: '/home/node/.n8n',
    uid: 1000,
    gid: 1000,
    usernameVariable: 'N8N_INITIAL_OWNER_EMAIL',
    defaultUsername: 'admin@corevelos.local',
    passwordVariable: 'N8N_INITIAL_OWNER_PASSWORD',
    variables: {
      N8N_LISTEN_ADDRESS: '0.0.0.0',
      N8N_PORT: '5678',
      N8N_PROTOCOL: 'http',
      N8N_SECURE_COOKIE: 'false',
      N8N_DIAGNOSTICS_ENABLED: 'false',
      N8N_BLOCK_ENV_ACCESS_IN_NODE: 'true',
      N8N_GIT_NODE_DISABLE_BARE_REPOS: 'true',
      N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: 'true',
      N8N_PROXY_HOPS: '1',
      N8N_SKIP_AUTH_ON_OAUTH_CALLBACK: 'false',
      DB_SQLITE_POOL_SIZE: '2',
    },
    generatedSecrets: ['N8N_ENCRYPTION_KEY'],
  },
]

export const catalogApp = (id: string) => hostedCatalog.find(app => app.id === id)

export const catalogReleaseSpec = (
  app: CatalogApp,
  settings?: Partial<Pick<HostingConfig, 'HOSTING_RELEASE_OPENCLAW_TEMPLATE'>>,
  compute?: { cpu?: number; memory?: number; rootfsSize?: string },
) => {
  const templateId = app.templateSetting ? settings?.[app.templateSetting] : undefined
  const readinessTimeoutSeconds = app.id === 'openclaw' ? 300 : app.id === 'grafana' || app.id === 'n8n' ? 180 : 120
  return HostedReleaseSpecSchema.parse({
    source: templateId ? { kind: 'template', templateId } : { kind: 'image', image: app.image },
    ...(app.command && templateId ? { command: app.command } : {}),
    ...(compute?.cpu !== undefined ? { cpu: compute.cpu } : {}),
    ...(compute?.memory !== undefined ? { memory: compute.memory } : {}),
    ...(compute?.rootfsSize !== undefined ? { rootfsSize: compute.rootfsSize } : {}),
    readinessPath: app.healthPath,
    readinessTimeoutSeconds,
  })
}

export const catalogProviderVariables = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', openrouter: 'OPENROUTER_API_KEY', gemini: 'GEMINI_API_KEY' } as const

export function catalogEnvironment(app: CatalogApp, adminPassword: string, adminUsername?: string,
  provider?: Pick<DeployCatalogApp, 'modelProvider' | 'providerApiKey'>): HostedEnvironmentEntry[] {
  const username = app.usernameVariable ? (adminUsername ?? app.defaultUsername) : undefined
  return [
    ...Object.entries(app.variables).map(([name, value]) => ({ name, value, kind: 'variable' as const })),
    ...(app.usernameVariable && username ? [{ name: app.usernameVariable, value: username, kind: 'variable' as const }] : []),
    { name: app.passwordVariable, value: adminPassword, kind: 'secret' },
    ...(provider?.modelProvider && provider.providerApiKey
      ? [{ name: catalogProviderVariables[provider.modelProvider], value: provider.providerApiKey, kind: 'secret' as const }] : []),
    ...(app.generatedSecrets ?? []).map(name => ({ name, value: randomBytes(32).toString('hex'), kind: 'secret' as const })),
  ]
}

export const catalogMount = (app: CatalogApp) => ({
  source: catalogVolumePath,
  directory: app.id,
  target: app.dataPath,
  uid: app.uid,
  gid: app.gid,
  ...(app.dataMode !== undefined ? { mode: app.dataMode } : {}),
  ...(app.localRoot ? { localRoot: true } : {}),
  ...(app.persistentSubmounts?.length ? { persistentSubmounts: app.persistentSubmounts } : {}),
  ...(app.localSubmounts?.length ? { localSubmounts: app.localSubmounts } : {}),
  ...(app.syncedSubmounts?.length ? { syncedSubmounts: app.syncedSubmounts } : {}),
})

import type { HostedService, TemplateSummary } from '@corevelos/contract'

import { consoleEnv } from '../../runtime/env'
import type { MachineRunMode } from '../../lib/machine-lifecycle'

export const ONBOARDING_HEADER = {
  title: 'Start by running agents or hosting apps',
  description: 'Isolated VMs built to run evals, untrusted code, and AI agents, or host production apps.',
  skipLabel: 'Skip quickstart',
} as const

export interface DeployApplicationPreset {
  id: 'app'
  title: string
  description: string
  mode: HostedService['mode']
  port: string
  readinessPath: string
  prPreviews?: boolean
  namePlaceholder: string
}

export interface CreateMachinePreset {
  id: 'app' | 'agent'
  title: string
  description: string
  namePlaceholder?: string
  candidateAliases: readonly string[]
  runMode?: MachineRunMode
  timeoutSeconds?: string
  autoPause?: boolean
  publicExposure?: boolean
  probeKind?: 'none' | 'tcp' | 'http'
  probePort?: string
  probePath?: string
}

export const DEPLOY_PRESETS: Readonly<Record<'app', DeployApplicationPreset>> = {
  app: {
    id: 'app',
    title: 'Deploy an app or website',
    description:
      'Host a backend API, full-stack web app, or static site with managed HTTPS, previews, and custom domains.',
    mode: 'https',
    port: '8080',
    readinessPath: '/',
    prPreviews: true,
    namePlaceholder: 'my-app',
  },
}

export const MACHINE_PRESETS: Readonly<Record<CreateMachinePreset['id'], CreateMachinePreset>> = {
  app: {
    id: 'app',
    title: 'Create an application Machine',
    description: 'An isolated microVM ready to host your API, web app, or site with HTTPS exposure and health checks.',
    namePlaceholder: 'my-app',
    candidateAliases: ['corevelos-base'],
    autoPause: true,
    publicExposure: true,
    probeKind: 'http',
    probePort: '8080',
    probePath: '/',
  },
  agent: {
    id: 'agent',
    title: 'Launch an AI agent sandbox',
    description: 'Boot a dedicated microVM with full shell, file tools, and an agent runtime ready to work.',
    namePlaceholder: 'agent-workspace',
    candidateAliases: [
      'corevelos-claude-code',
      'corevelos-codex-cli',
      'corevelos-openhands',
      'corevelos-hermes-agent',
      'corevelos-opencode',
      'corevelos-pi-agent',
      'corevelos-base',
    ],
    autoPause: true,
    publicExposure: false,
  },
}

/**
 * Picks the first READY template ID matching an ordered list of preferred platform
 * aliases. Returns an empty string when none match so the API uses its default.
 */
export function resolveWorkloadTemplateId(
  templates: readonly TemplateSummary[] | undefined,
  candidateAliases: readonly string[],
): string {
  if (!templates || templates.length === 0) return ''
  const ready = templates.filter(template => template.status.toUpperCase() === 'READY')
  for (const alias of candidateAliases) {
    const match = ready.find(
      template => template.aliases.includes(alias) || template.templateId === alias,
    )
    if (match) return match.templateId
  }
  return ''
}

const LOCAL_DEV_API_URL = 'http://127.0.0.1:8787'

export function resolveCodingAgentEndpoints(locationLike?: {
  origin?: string
  hostname?: string
  edition?: 'oss' | 'cloud'
}): { apiUrl: string; consoleKeysUrl: string } {
  const origin = locationLike?.origin
    ?? (typeof window !== 'undefined' ? window.location.origin : undefined)
  const hostname = locationLike?.hostname
    ?? (typeof window !== 'undefined' ? window.location.hostname : undefined)
  const isLocalHost = hostname === '127.0.0.1' || hostname === 'localhost'

  const trimmedOrigin = origin?.replace(/\/$/, '')
  const absoluteEnvApi =
    consoleEnv.apiBaseUrl.startsWith('http://') || consoleEnv.apiBaseUrl.startsWith('https://')
      ? consoleEnv.apiBaseUrl.replace(/\/api\/v1\/?$/, '').replace(/\/$/, '')
      : undefined

  let apiUrl: string
  if (absoluteEnvApi) {
    apiUrl = absoluteEnvApi
  } else if (locationLike?.edition === 'oss') {
    // Self-hosted control plane serves the console and API from the same origin.
    apiUrl = trimmedOrigin ?? LOCAL_DEV_API_URL
  } else {
    apiUrl = isLocalHost
      ? LOCAL_DEV_API_URL
      : origin?.startsWith('https://app.')
        ? origin.replace('://app.', '://api.')
        : origin ?? LOCAL_DEV_API_URL
  }

  const consoleOrigin = trimmedOrigin ?? LOCAL_DEV_API_URL
  return { apiUrl, consoleKeysUrl: `${consoleOrigin}/keys` }
}

/**
 * Generates an accurate, secret-safe prompt for coding agents using only
 * verified Corevelos CLI and MCP commands.
 */
export function buildCodingAgentPrompt({
  apiUrl,
  consoleKeysUrl,
  projectId,
  projectName,
}: {
  apiUrl: string
  consoleKeysUrl: string
  projectId?: string | null
  projectName?: string
}): string {
  const projectHint = projectId
    ? projectName
      ? `project "${projectName}" (${projectId})`
      : `project ${projectId}`
    : 'my active Corevelos project'

  return [
    `Set up Corevelos and help me deploy this project to ${projectHint}.`,
    '',
    '1. Read https://corevelos.com/docs/sdk-cli and https://corevelos.com/docs/quickstart. If the Corevelos CLI is missing, clone https://github.com/Corevelos/corevelos-cli outside this project and run `npm ci && npm run build`, then link the CLI or invoke `dist/corevelos.js` with Node.',
    `2. Use ${apiUrl} as COREVELOS_API_URL and read COREVELOS_API_KEY from the private environment. If it is missing, pause and ask me to mint a project API key at ${consoleKeysUrl} and set it in my private environment. Never ask for the key in chat or write it into versioned files.`,
    '3. Verify access with `corevelos sandbox list`. If this client supports local stdio MCP, configure it to launch `corevelos mcp start` with the same private environment while preserving existing MCP settings.',
    `4. Inspect this codebase to identify its build command, runtime port, and health endpoint. Summarize a deployment plan for ${projectHint} using \`corevelos hosting create\` and \`corevelos hosting deploy\` (or \`corevelos sandbox create\` for a standalone VM), and wait for my approval before creating or modifying any cloud resources.`,
  ].join('\n')
}

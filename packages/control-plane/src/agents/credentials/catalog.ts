/**
 * Agent credential provider catalogue.
 *
 * Each provider knows three things:
 *  1. how to validate/normalise the user's write-only secret input and derive a
 *     safe display summary (never containing secret material),
 *  2. how to map its secret + metadata into the exact environment variables and
 *     login files one harness expects (per harness, least privilege), and
 *  3. where it sits in the per-harness priority order.
 *
 * Harness mapping follows the conventions accepted by the official CLIs:
 *  - Claude Code: `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` +
 *    `~/.claude/.credentials.json`, `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`
 *    for Anthropic-compatible third-party endpoints, `CLAUDE_CODE_USE_BEDROCK`.
 *  - Codex CLI: `CODEX_API_KEY` (plus `OPENAI_API_KEY` for compatibility) and
 *    `~/.codex/auth.json` for ChatGPT subscription logins; the guest runtime
 *    translates `OPENAI_BASE_URL` into Codex's `openai_base_url` config override.
 *  - OpenCode: provider env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
 *    `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, …), `~/.local/share/opencode/auth.json`,
 *    and the `COREVELOS_AI_*` gateway variables consumed by the guest runtime.
 */
import {
  AgentCredentialIdSchema,
  type AddAgentCredentialAccountBody,
  type AgentCredentialId,
  type AgentCredentialProvider,
  type AgentHarness,
  type AgentLoginFile,
} from '@corevelos/contract'

import { badRequest } from '../../errors.js'
import type { AgentCredentialInjection } from '../credentialPort.js'

export interface AgentCredentialProviderDef extends AgentCredentialProvider {
  /** Primary providers supply model access; auxiliary providers (GitHub) always inject. */
  primary: boolean
  inject(
    secret: Record<string, string>,
    metadata: Record<string, string>,
    harness: AgentHarness,
  ): AgentCredentialInjection | null
}

function maskTail(value: string, visible = 4): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) return '••••'
  return `••••${trimmed.slice(-Math.min(visible, trimmed.length))}`
}

function requireString(secret: Record<string, string>, key: string, label: string): string {
  const value = secret[key]?.trim() ?? ''
  if (value.length === 0) throw badRequest(`${label} is required.`)
  return value
}

function optionalString(secret: Record<string, string>, key: string): string | undefined {
  const value = secret[key]?.trim()
  return value === undefined || value.length === 0 ? undefined : value
}

function requireJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    throw badRequest(`${label} must be valid JSON.`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest(`${label} must be a JSON object.`)
  }
  return parsed as Record<string, unknown>
}

function decodeJwtEmail(token: string): string | null {
  const parts = token.split('.')
  if (parts.length < 2 || parts[1] === undefined) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown
    if (payload !== null && typeof payload === 'object') {
      const email = (payload as Record<string, unknown>).email
      if (typeof email === 'string' && email.includes('@')) return email
    }
  } catch {
    /* display hint only */
  }
  return null
}

function requireHttpUrl(value: string | undefined, label: string): string {
  const raw = value?.trim() ?? ''
  if (raw.length === 0) throw badRequest(`${label} is required.`)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw badRequest(`${label} must be a valid URL.`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw badRequest(`${label} must be an http(s) URL.`)
  }
  return raw.replace(/\/+$/, '')
}

function safeHttpBaseUrl(value: string | undefined): string | null {
  const raw = value?.trim() ?? ''
  if (raw.length === 0) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  } catch {
    return null
  }
  return raw.replace(/\/+$/, '')
}

function envOnly(env: Record<string, string>): AgentCredentialInjection {
  return { env, loginFiles: [] }
}

function loginFileInjection(path: string, content: string): AgentCredentialInjection {
  const file: AgentLoginFile = { path, content }
  return { env: {}, loginFiles: [file] }
}

const SIMPLE_API_KEY_FIELDS = [
  { key: 'apiKey', label: 'API key', required: true, secret: true },
]

function apiKeyProvider(
  id: AgentCredentialId,
  label: string,
  description: string,
  harnesses: AgentHarness[],
  injectForHarness: (
    apiKey: string,
    metadata: Record<string, string>,
    harness: AgentHarness,
  ) => Record<string, string> | null,
  metadataKeys: string[] = [],
): AgentCredentialProviderDef {
  return {
    id,
    label,
    kind: id === 'corevelos-ai-key' ? 'cloud' : 'api-key',
    description,
    harnesses,
    fields: SIMPLE_API_KEY_FIELDS,
    metadataKeys,
    loginRelay: false,
    primary: true,
    inject(secret, metadata, harness) {
      if (!harnesses.includes(harness)) return null
      const apiKey = secret.apiKey?.trim() ?? ''
      if (apiKey.length === 0) return null
      const env = injectForHarness(apiKey, metadata, harness)
      return env === null ? null : envOnly(env)
    },
  }
}

export const AGENT_CREDENTIAL_PROVIDERS: readonly AgentCredentialProviderDef[] = [
  {
    id: 'claude-subscription',
    label: 'Claude subscription (Pro/Max)',
    kind: 'subscription',
    description:
      'Sign in with a Claude Pro/Max subscription. Paste a `claude setup-token` OAuth token, or the contents of `~/.claude/.credentials.json` from a signed-in machine — or use the guided login relay to sign in inside a sandbox.',
    harnesses: ['claude'],
    fields: [
      {
        key: 'oauthToken',
        label: 'Setup token (sk-ant-oat…)',
        required: false,
        secret: true,
        placeholder: 'sk-ant-oat…',
      },
      { key: 'content', label: '~/.claude/.credentials.json', required: false, secret: true },
    ],
    metadataKeys: ['email'],
    loginRelay: true,
    primary: true,
    inject(secret, _metadata, harness) {
      if (harness !== 'claude') return null
      const oauthToken = optionalString(secret, 'oauthToken')
      const content = secret.content
      const env: Record<string, string> = {}
      const loginFiles: AgentLoginFile[] = []
      if (oauthToken !== undefined) env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken
      if (content !== undefined && content.length > 0) {
        loginFiles.push({ path: '~/.claude/.credentials.json', content })
      }
      if (oauthToken === undefined && loginFiles.length === 0) return null
      return { env, loginFiles }
    },
  },
  apiKeyProvider(
    'anthropic-api-key',
    'Anthropic API key',
    'Pay-as-you-go Anthropic API key (`ANTHROPIC_API_KEY`).',
    ['claude', 'opencode', 'pi'],
    (apiKey) => ({ ANTHROPIC_API_KEY: apiKey }),
  ),
  {
    id: 'chatgpt-subscription',
    label: 'ChatGPT subscription (Plus/Pro)',
    kind: 'subscription',
    description:
      'Sign in with a ChatGPT Plus/Pro/Business subscription for Codex. Paste the contents of `~/.codex/auth.json` from a signed-in machine, or use the guided login relay (device-code sign-in).',
    harnesses: ['codex'],
    fields: [{ key: 'content', label: '~/.codex/auth.json', required: true, secret: true }],
    metadataKeys: ['email'],
    loginRelay: true,
    primary: true,
    inject(secret, _metadata, harness) {
      if (harness !== 'codex') return null
      const content = secret.content
      if (content === undefined || content.length === 0) return null
      return loginFileInjection('~/.codex/auth.json', content)
    },
  },
  apiKeyProvider(
    'openai-api-key',
    'OpenAI API key',
    'Pay-as-you-go OpenAI API key mapped to `CODEX_API_KEY` + `OPENAI_API_KEY` for Codex and `OPENAI_API_KEY` for OpenCode and Pi.',
    ['codex', 'opencode', 'pi'],
    (apiKey, _metadata, harness): Record<string, string> =>
      harness === 'codex'
        ? { OPENAI_API_KEY: apiKey, CODEX_API_KEY: apiKey }
        : { OPENAI_API_KEY: apiKey },
  ),
  {
    id: 'opencode-login',
    label: 'OpenCode login file',
    kind: 'login',
    description:
      'Paste the contents of `~/.local/share/opencode/auth.json` produced by `opencode auth login` on a signed-in machine.',
    harnesses: ['opencode'],
    fields: [
      { key: 'content', label: '~/.local/share/opencode/auth.json', required: true, secret: true },
    ],
    metadataKeys: [],
    loginRelay: false,
    primary: true,
    inject(secret, _metadata, harness) {
      if (harness !== 'opencode') return null
      const content = secret.content
      if (content === undefined || content.length === 0) return null
      return loginFileInjection('~/.local/share/opencode/auth.json', content)
    },
  },
  apiKeyProvider(
    'openrouter-api-key',
    'OpenRouter API key',
    'OpenRouter key mapped to Anthropic-compatible endpoints for Claude Code (`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`) and `OPENROUTER_API_KEY` for OpenCode and Pi. Pass a model (e.g. `anthropic/claude-sonnet-4.5`).',
    ['claude', 'opencode', 'pi'],
    (apiKey, _metadata, harness): Record<string, string> | null =>
      harness === 'claude'
        ? {
            ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
            ANTHROPIC_AUTH_TOKEN: apiKey,
          }
        : { OPENROUTER_API_KEY: apiKey },
  ),
  apiKeyProvider(
    'deepseek-api-key',
    'DeepSeek API key',
    'DeepSeek key mapped to the native Anthropic endpoint for Claude Code (`https://api.deepseek.com/anthropic`), OpenAI-compatible endpoint for Codex, and `DEEPSEEK_API_KEY` for OpenCode and Pi.',
    ['claude', 'codex', 'opencode', 'pi'],
    (apiKey, metadata, harness): Record<string, string> | null => {
      const model = metadata.model?.trim() || 'deepseek-chat'
      if (harness === 'claude') {
        return {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: apiKey,
          ANTHROPIC_MODEL: model,
          ANTHROPIC_SMALL_FAST_MODEL: model,
        }
      }
      if (harness === 'codex') {
        return {
          OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
          OPENAI_API_KEY: apiKey,
          CODEX_API_KEY: apiKey,
        }
      }
      return { DEEPSEEK_API_KEY: apiKey }
    },
    ['model'],
  ),
  apiKeyProvider(
    'xai-api-key',
    'xAI (Grok) API key',
    'xAI key mapped to the OpenAI-compatible endpoint for Codex (`https://api.x.ai/v1`) and `XAI_API_KEY` for OpenCode and Pi. Pass a Grok model.',
    ['codex', 'opencode', 'pi'],
    (apiKey, _metadata, harness): Record<string, string> | null =>
      harness === 'codex'
        ? { OPENAI_BASE_URL: 'https://api.x.ai/v1', OPENAI_API_KEY: apiKey, CODEX_API_KEY: apiKey }
        : { XAI_API_KEY: apiKey },
  ),
  apiKeyProvider(
    'gemini-api-key',
    'Google Gemini API key',
    'Gemini API key (`GEMINI_API_KEY`) for OpenCode and Pi.',
    ['opencode', 'pi'],
    (apiKey) => ({ GEMINI_API_KEY: apiKey, GOOGLE_GENERATIVE_AI_API_KEY: apiKey }),
  ),
  apiKeyProvider(
    'mistral-api-key',
    'Mistral API key',
    'Mistral API key (`MISTRAL_API_KEY`) for OpenCode and Pi.',
    ['opencode', 'pi'],
    (apiKey) => ({ MISTRAL_API_KEY: apiKey }),
  ),
  apiKeyProvider(
    'moonshot-api-key',
    'Moonshot (Kimi) API key',
    'Moonshot key mapped to the Anthropic-compatible endpoint for Claude Code and `MOONSHOT_API_KEY` for OpenCode and Pi. Pass a Kimi model.',
    ['claude', 'opencode', 'pi'],
    (apiKey, _metadata, harness): Record<string, string> | null =>
      harness === 'claude'
        ? {
            ANTHROPIC_BASE_URL: 'https://api.moonshot.ai/anthropic',
            ANTHROPIC_AUTH_TOKEN: apiKey,
          }
        : { MOONSHOT_API_KEY: apiKey },
    ['model'],
  ),
  {
    id: 'aws-bedrock',
    label: 'Amazon Bedrock',
    kind: 'cloud',
    description:
      'AWS credentials (or a Bedrock API bearer token) + region for Claude Code (`CLAUDE_CODE_USE_BEDROCK=1`) and OpenCode. Secrets: `accessKeyId` + `secretAccessKey` (+ optional `sessionToken`), or `bearerToken`; metadata: `region`.',
    harnesses: ['claude', 'opencode'],
    fields: [
      { key: 'accessKeyId', label: 'AWS access key id', required: false, secret: true },
      { key: 'secretAccessKey', label: 'AWS secret access key', required: false, secret: true },
      { key: 'sessionToken', label: 'AWS session token', required: false, secret: true },
      { key: 'bearerToken', label: 'Bedrock bearer token', required: false, secret: true },
    ],
    metadataKeys: ['region', 'model'],
    loginRelay: false,
    primary: true,
    inject(secret, metadata, harness) {
      if (harness !== 'claude' && harness !== 'opencode') return null
      const region = metadata.region?.trim() ?? ''
      if (region.length === 0) return null
      const env: Record<string, string> = { AWS_REGION: region }
      if (harness === 'claude') env.CLAUDE_CODE_USE_BEDROCK = '1'
      const bearer = optionalString(secret, 'bearerToken')
      if (bearer !== undefined) {
        env.AWS_BEARER_TOKEN_BEDROCK = bearer
      } else {
        const accessKeyId = optionalString(secret, 'accessKeyId')
        const secretAccessKey = optionalString(secret, 'secretAccessKey')
        if (accessKeyId === undefined || secretAccessKey === undefined) return null
        env.AWS_ACCESS_KEY_ID = accessKeyId
        env.AWS_SECRET_ACCESS_KEY = secretAccessKey
        const sessionToken = optionalString(secret, 'sessionToken')
        if (sessionToken !== undefined) env.AWS_SESSION_TOKEN = sessionToken
      }
      return envOnly(env)
    },
  },
  apiKeyProvider(
    'corevelos-ai-key',
    'Corevelos AI gateway key',
    'Corevelos managed AI gateway key (`cv_…`). Requires `metadata.baseUrl` (the gateway OpenAI-compatible base URL, e.g. `https://api.example.com/api/v1/ai/v1`) and optionally `metadata.model`. Used by Codex, OpenCode and Pi; Claude requires the Corevelos Claude adapter template.',
    ['codex', 'opencode', 'pi'],
    (apiKey, metadata) => {
      const baseUrl = safeHttpBaseUrl(metadata.baseUrl)
      if (baseUrl === null) return null
      const env: Record<string, string> = {
        COREVELOS_AI_BASE_URL: baseUrl,
        COREVELOS_AI_API_KEY: apiKey,
      }
      const model = metadata.model?.trim()
      if (model !== undefined && model.length > 0) env.COREVELOS_AI_MODEL = model
      return env
    },
    ['baseUrl', 'model'],
  ),
  apiKeyProvider(
    'custom-api-key',
    'Custom Anthropic/OpenAI-compatible endpoint',
    'Any API key + `metadata.baseUrl` (and optional `metadata.model`). For Claude the endpoint must speak the Anthropic Messages API (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`); for Codex and Pi an OpenAI-compatible API (`OPENAI_BASE_URL` + `CODEX_API_KEY`/`OPENAI_API_KEY`).',
    ['claude', 'codex', 'pi'],
    (apiKey, metadata, harness): Record<string, string> | null => {
      const baseUrl = safeHttpBaseUrl(metadata.baseUrl)
      if (baseUrl === null) return null
      if (harness === 'claude') {
        return { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: apiKey }
      }
      return { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: apiKey, CODEX_API_KEY: apiKey }
    },
    ['baseUrl', 'model'],
  ),
  apiKeyProvider(
    'github-token',
    'GitHub token',
    'Personal access token or fine-grained token for git/gh operations (`GH_TOKEN` + `GITHUB_TOKEN`). Injected for every harness alongside the model credential.',
    ['claude', 'codex', 'opencode', 'pi'],
    (apiKey) => ({ GH_TOKEN: apiKey, GITHUB_TOKEN: apiKey }),
  ),
]

// GitHub token is auxiliary: it is injected for every harness alongside whichever
// model credential is active.
const GITHUB_DEF = AGENT_CREDENTIAL_PROVIDERS.find((def) => def.id === 'github-token')
if (GITHUB_DEF !== undefined) {
  ;(GITHUB_DEF as { primary: boolean }).primary = false
}

const PROVIDER_BY_ID = new Map<AgentCredentialId, AgentCredentialProviderDef>(
  AGENT_CREDENTIAL_PROVIDERS.map((def) => [def.id, def]),
)

export function tryProviderDef(id: string): AgentCredentialProviderDef | null {
  return PROVIDER_BY_ID.get(id as AgentCredentialId) ?? null
}

export function providerDef(id: AgentCredentialId): AgentCredentialProviderDef {
  const def = PROVIDER_BY_ID.get(id)
  if (def === undefined) throw badRequest(`Unknown credential provider "${id}".`)
  return def
}

/**
 * Priority per harness: model-access credentials first (the first active one
 * wins), auxiliary credentials (GitHub token) are applied afterwards.
 */
export const AGENT_CREDENTIAL_PRIORITY: Record<AgentHarness, readonly AgentCredentialId[]> = {
  claude: [
    'claude-subscription',
    'anthropic-api-key',
    'aws-bedrock',
    'openrouter-api-key',
    'deepseek-api-key',
    'moonshot-api-key',
    'custom-api-key',
    'github-token',
  ],
  codex: [
    'chatgpt-subscription',
    'openai-api-key',
    'deepseek-api-key',
    'xai-api-key',
    'corevelos-ai-key',
    'custom-api-key',
    'github-token',
  ],
  opencode: [
    'opencode-login',
    'anthropic-api-key',
    'openai-api-key',
    'openrouter-api-key',
    'deepseek-api-key',
    'gemini-api-key',
    'mistral-api-key',
    'xai-api-key',
    'moonshot-api-key',
    'aws-bedrock',
    'corevelos-ai-key',
    'github-token',
  ],
  pi: [
    'anthropic-api-key',
    'openai-api-key',
    'openrouter-api-key',
    'deepseek-api-key',
    'gemini-api-key',
    'mistral-api-key',
    'xai-api-key',
    'moonshot-api-key',
    'corevelos-ai-key',
    'custom-api-key',
    'github-token',
  ],
}

export function publicProviderCatalog(): AgentCredentialProvider[] {
  return AGENT_CREDENTIAL_PROVIDERS.map((def) => ({
    id: def.id,
    label: def.label,
    kind: def.kind,
    description: def.description,
    harnesses: [...def.harnesses],
    fields: def.fields.map((field) => ({ ...field })),
    metadataKeys: [...def.metadataKeys],
    loginRelay: def.loginRelay,
  }))
}

const SINGLE_KEY_PROVIDERS: ReadonlySet<AgentCredentialId> = new Set(
  AGENT_CREDENTIAL_PROVIDERS.filter(
    (def) => def.fields.some((field) => field.key === 'apiKey') && def.fields.length === 1,
  ).map((def) => def.id),
)

function requireApiKey(secret: Record<string, string>): string {
  const apiKey = secret.apiKey?.trim() ?? ''
  if (apiKey.length === 0) throw badRequest('apiKey (or secret.apiKey) is required.')
  secret.apiKey = apiKey
  return apiKey
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'endpoint'
  }
}

/** Normalise/validate the write-only account input and derive a safe summary. */
export function normalizeCredentialAccountInput(body: AddAgentCredentialAccountBody): {
  secret: Record<string, string>
  metadata: Record<string, string>
  summary: string
  label: string
} {
  const providerId = AgentCredentialIdSchema.parse(body.credentialId)
  const def = providerDef(providerId)
  const secret: Record<string, string> = {}
  for (const [key, value] of Object.entries(body.secret ?? {})) {
    if (value.length > 0) secret[key] = value
  }
  if (body.apiKey !== undefined) {
    if (secret.apiKey !== undefined) throw badRequest('Provide either apiKey or secret.apiKey, not both.')
    if (!SINGLE_KEY_PROVIDERS.has(providerId)) {
      throw badRequest(
        `apiKey is not accepted for ${providerId}; provide secret.${def.fields[0]?.key ?? 'apiKey'} or loginFile instead.`,
      )
    }
    secret.apiKey = body.apiKey
  }
  if (body.loginFile !== undefined) {
    if (providerId === 'claude-subscription') {
      const trimmed = body.loginFile.trim()
      if (trimmed.startsWith('{')) {
        if (secret.content !== undefined) throw badRequest('Provide either loginFile or secret.content, not both.')
        secret.content = body.loginFile
      } else {
        if (secret.oauthToken !== undefined) {
          throw badRequest('Provide either loginFile or secret.oauthToken, not both.')
        }
        secret.oauthToken = trimmed
      }
    } else if (providerId === 'chatgpt-subscription' || providerId === 'opencode-login') {
      if (secret.content !== undefined) throw badRequest('Provide either loginFile or secret.content, not both.')
      secret.content = body.loginFile
    } else {
      throw badRequest(`loginFile is not accepted for ${providerId}.`)
    }
  }
  const metadata: Record<string, string> = {}
  for (const [key, value] of Object.entries(body.metadata ?? {})) {
    const trimmed = value.trim()
    if (trimmed.length > 0) metadata[key] = trimmed
  }

  let summary = ''
  let label = body.label?.trim() ?? ''

  switch (providerId) {
    case 'claude-subscription': {
      const oauthToken = optionalString(secret, 'oauthToken')
      const content = secret.content
      if (oauthToken === undefined && content === undefined) {
        throw badRequest(
          'Provide a Claude setup token (secret.oauthToken / loginFile) or ~/.claude/.credentials.json contents.',
        )
      }
      if (oauthToken !== undefined && content === undefined) {
        if (oauthToken.length < 20 || /\s/.test(oauthToken)) {
          throw badRequest('Claude setup tokens are a single line and at least 20 characters long.')
        }
        secret.oauthToken = oauthToken
        summary = `Claude setup token ${maskTail(oauthToken)}`
      } else if (content !== undefined) {
        const parsed = requireJsonObject(content, 'Claude credentials.json')
        delete secret.oauthToken
        secret.content = content
        const account = parsed.oauthAccount as Record<string, unknown> | undefined
        const email = typeof account?.emailAddress === 'string' ? account.emailAddress : undefined
        const oauth = parsed.claudeAiOauth as Record<string, unknown> | undefined
        const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken : undefined
        summary = email ?? `Claude login ${maskTail(token ?? content)}`
      }
      break
    }
    case 'chatgpt-subscription': {
      const content = requireString(secret, 'content', '~/.codex/auth.json contents')
      const parsed = requireJsonObject(content, 'Codex auth.json')
      secret.content = content
      const tokens = parsed.tokens as Record<string, unknown> | undefined
      const accessToken = typeof tokens?.access_token === 'string' ? tokens.access_token : undefined
      const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token : undefined
      const refreshToken = typeof tokens?.refresh_token === 'string' ? tokens.refresh_token : undefined
      const email = idToken !== undefined ? decodeJwtEmail(idToken) : null
      summary = email ?? `ChatGPT login ${maskTail(refreshToken ?? accessToken ?? content)}`
      break
    }
    case 'opencode-login': {
      const content = requireString(secret, 'content', '~/.local/share/opencode/auth.json contents')
      const parsed = requireJsonObject(content, 'OpenCode auth.json')
      secret.content = content
      const providers = Object.keys(parsed).slice(0, 4).join(', ')
      summary =
        providers.length > 0 ? `OpenCode login (${providers})` : `OpenCode login ${maskTail(content)}`
      break
    }
    case 'aws-bedrock': {
      const region = metadata.region?.trim() ?? ''
      if (region.length === 0) throw badRequest('metadata.region is required for aws-bedrock.')
      if (!/^[a-z0-9-]+$/.test(region)) {
        throw badRequest('metadata.region must be an AWS region name (e.g. us-east-1).')
      }
      const bearer = optionalString(secret, 'bearerToken')
      if (bearer !== undefined) {
        delete secret.accessKeyId
        delete secret.secretAccessKey
        delete secret.sessionToken
        secret.bearerToken = bearer
        summary = `AWS Bedrock ${region} (bearer token)`
      } else {
        const accessKeyId = optionalString(secret, 'accessKeyId')
        const secretAccessKey = optionalString(secret, 'secretAccessKey')
        if (accessKeyId === undefined || secretAccessKey === undefined) {
          throw badRequest(
            'Provide secret.accessKeyId + secret.secretAccessKey (optional sessionToken) or secret.bearerToken.',
          )
        }
        delete secret.bearerToken
        secret.accessKeyId = accessKeyId
        secret.secretAccessKey = secretAccessKey
        const sessionToken = optionalString(secret, 'sessionToken')
        if (sessionToken !== undefined) secret.sessionToken = sessionToken
        else delete secret.sessionToken
        summary = `AWS Bedrock ${region} (${maskTail(accessKeyId)})`
      }
      break
    }
    case 'corevelos-ai-key': {
      const apiKey = requireApiKey(secret)
      metadata.baseUrl = requireHttpUrl(metadata.baseUrl, 'metadata.baseUrl')
      summary = `Corevelos AI (${safeHost(metadata.baseUrl)}) ${maskTail(apiKey)}`
      break
    }
    case 'custom-api-key': {
      const apiKey = requireApiKey(secret)
      metadata.baseUrl = requireHttpUrl(metadata.baseUrl, 'metadata.baseUrl')
      summary = `Custom endpoint (${safeHost(metadata.baseUrl)}) ${maskTail(apiKey)}`
      break
    }
    default: {
      if (!SINGLE_KEY_PROVIDERS.has(providerId)) {
        throw badRequest(`Unsupported credential provider "${providerId}".`)
      }
      const apiKey = requireApiKey(secret)
      summary = `${def.label} ${maskTail(apiKey)}`
      break
    }
  }

  if (label.length === 0) label = summary.length > 0 ? summary : def.label
  return { secret, metadata, summary, label }
}

export function injectForHarness(
  providerId: AgentCredentialId,
  secret: Record<string, string>,
  metadata: Record<string, string>,
  harness: AgentHarness,
): AgentCredentialInjection | null {
  return providerDef(providerId).inject(secret, metadata, harness)
}

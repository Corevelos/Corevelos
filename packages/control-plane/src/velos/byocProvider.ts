/**
 * Bring-Your-Own-Credentials (BYOC) implementation of `VelosModelProvider`.
 *
 * Powers OSS self-hosted Velos AI with zero managed AI gateway dependency:
 * resolves models from encrypted `velos_credentials` rows (and optional
 * operator env fallbacks like `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) and
 * configures OpenCode inside the sandbox to talk directly to the user's chosen
 * LLM provider (`anthropic`, `openai`, `google`, `openrouter`, or any
 * `openai-compatible` endpoint such as Ollama / vLLM / LiteLLM).
 */
import type { VelosByocProviderId, VelosProviderInfo } from '@corevelos/contract'

import type { VelosModelProvider, VelosResolvedRuntimeModel } from '../ports/velos.js'
import type { VelosCipher } from './crypto.js'
import {
  credentialAadContext,
  type VelosCredentialRecord,
  type VelosCredentialsStore,
} from './credentialsStore.js'
import { VelosValidationError } from './service.js'

interface ByocModelPreset {
  id: string
  name: string
  contextTokens: number
  maxOutputTokens: number
}

interface ByocProviderPreset {
  providerId: VelosByocProviderId
  name: string
  npmPackage: string
  defaultBaseUrl?: string
  models: readonly ByocModelPreset[]
}

export const BYOC_PROVIDER_PRESETS: Readonly<Record<VelosByocProviderId, ByocProviderPreset>> = {
  anthropic: {
    providerId: 'anthropic',
    name: 'Anthropic',
    npmPackage: '@ai-sdk/anthropic',
    models: [
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextTokens: 200_000, maxOutputTokens: 16_384 },
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', contextTokens: 200_000, maxOutputTokens: 16_384 },
      { id: 'claude-haiku-3-5', name: 'Claude 3.5 Haiku', contextTokens: 200_000, maxOutputTokens: 8_192 },
    ],
  },
  openai: {
    providerId: 'openai',
    name: 'OpenAI',
    npmPackage: '@ai-sdk/openai',
    models: [
      { id: 'gpt-5', name: 'GPT-5', contextTokens: 256_000, maxOutputTokens: 16_384 },
      { id: 'gpt-4.1', name: 'GPT-4.1', contextTokens: 1_000_000, maxOutputTokens: 16_384 },
      { id: 'o4-mini', name: 'o4-mini', contextTokens: 200_000, maxOutputTokens: 16_384 },
    ],
  },
  google: {
    providerId: 'google',
    name: 'Google Gemini',
    npmPackage: '@ai-sdk/google',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextTokens: 1_000_000, maxOutputTokens: 16_384 },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextTokens: 1_000_000, maxOutputTokens: 16_384 },
    ],
  },
  openrouter: {
    providerId: 'openrouter',
    name: 'OpenRouter',
    npmPackage: '@ai-sdk/openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    models: [
      { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5 (OpenRouter)', contextTokens: 200_000, maxOutputTokens: 16_384 },
      { id: 'openai/gpt-4.1', name: 'GPT-4.1 (OpenRouter)', contextTokens: 1_000_000, maxOutputTokens: 16_384 },
      { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1 (OpenRouter)', contextTokens: 128_000, maxOutputTokens: 16_384 },
    ],
  },
  'openai-compatible': {
    providerId: 'openai-compatible',
    name: 'OpenAI-Compatible',
    npmPackage: '@ai-sdk/openai-compatible',
    models: [
      { id: 'default', name: 'Custom Model', contextTokens: 128_000, maxOutputTokens: 8_192 },
    ],
  },
}

export interface ByocEnvFallbacks {
  anthropicApiKey?: string
  openaiApiKey?: string
  googleApiKey?: string
  openrouterApiKey?: string
  openaiCompatibleApiKey?: string
  openaiCompatibleBaseUrl?: string
  openaiCompatibleModel?: string
}

export function readByocEnvFallbacks(env: NodeJS.ProcessEnv = process.env): ByocEnvFallbacks {
  const clean = (v?: string) => (v && v.trim().length > 0 ? v.trim() : undefined)
  return {
    anthropicApiKey: clean(env.ANTHROPIC_API_KEY),
    openaiApiKey: clean(env.OPENAI_API_KEY),
    googleApiKey: clean(env.GOOGLE_API_KEY ?? env.GEMINI_API_KEY),
    openrouterApiKey: clean(env.OPENROUTER_API_KEY),
    openaiCompatibleApiKey: clean(env.OPENAI_COMPATIBLE_API_KEY),
    openaiCompatibleBaseUrl: clean(env.OPENAI_COMPATIBLE_BASE_URL),
    openaiCompatibleModel: clean(env.OPENAI_COMPATIBLE_MODEL),
  }
}

export class ByocVelosModelProvider implements VelosModelProvider {
  readonly configured = true
  private readonly store: VelosCredentialsStore
  private readonly cipher: VelosCipher
  private readonly envFallbacks: ByocEnvFallbacks
  private readonly now: () => number

  constructor(options: {
    store: VelosCredentialsStore
    cipher: VelosCipher
    envFallbacks?: ByocEnvFallbacks
    now?: () => number
  }) {
    this.store = options.store
    this.cipher = options.cipher
    this.envFallbacks = options.envFallbacks ?? {}
    this.now = options.now ?? (() => Date.now())
  }

  private envKeyFor(providerId: VelosByocProviderId): { apiKey: string; baseUrl?: string } | null {
    switch (providerId) {
      case 'anthropic':
        return this.envFallbacks.anthropicApiKey ? { apiKey: this.envFallbacks.anthropicApiKey } : null
      case 'openai':
        return this.envFallbacks.openaiApiKey ? { apiKey: this.envFallbacks.openaiApiKey } : null
      case 'google':
        return this.envFallbacks.googleApiKey ? { apiKey: this.envFallbacks.googleApiKey } : null
      case 'openrouter':
        return this.envFallbacks.openrouterApiKey
          ? { apiKey: this.envFallbacks.openrouterApiKey, baseUrl: BYOC_PROVIDER_PRESETS.openrouter.defaultBaseUrl }
          : null
      case 'openai-compatible':
        return this.envFallbacks.openaiCompatibleApiKey && this.envFallbacks.openaiCompatibleBaseUrl
          ? {
              apiKey: this.envFallbacks.openaiCompatibleApiKey,
              baseUrl: this.envFallbacks.openaiCompatibleBaseUrl,
            }
          : null
    }
  }

  async listProviders(subjectId: string): Promise<VelosProviderInfo[]> {
    const saved = await this.store.listBySubject(subjectId)
    const providers: VelosProviderInfo[] = []
    const coveredProviders = new Set<string>()

    for (const cred of saved) {
      const preset = BYOC_PROVIDER_PRESETS[cred.providerId as VelosByocProviderId]
      if (!preset) continue
      coveredProviders.add(cred.providerId)
      providers.push({
        providerId: cred.providerId,
        name: `${preset.name} (${cred.label})`,
        credentialId: cred.id,
        baseUrl: cred.baseUrl ?? preset.defaultBaseUrl ?? null,
        models: preset.models.map((m) => ({ id: m.id, name: m.name })),
      })
    }

    for (const providerId of Object.keys(BYOC_PROVIDER_PRESETS) as VelosByocProviderId[]) {
      if (coveredProviders.has(providerId)) continue
      const envFallback = this.envKeyFor(providerId)
      if (!envFallback) continue
      const preset = BYOC_PROVIDER_PRESETS[providerId]
      const models =
        providerId === 'openai-compatible' && this.envFallbacks.openaiCompatibleModel
          ? [{ id: this.envFallbacks.openaiCompatibleModel, name: this.envFallbacks.openaiCompatibleModel }]
          : preset.models.map((m) => ({ id: m.id, name: m.name }))
      providers.push({
        providerId,
        name: `${preset.name} (env)`,
        baseUrl: envFallback.baseUrl ?? preset.defaultBaseUrl ?? null,
        models,
      })
    }

    return providers
  }

  async resolveModel(
    providerId: string,
    modelId: string,
    subjectId?: string,
    credentialId?: string | null,
  ): Promise<VelosResolvedRuntimeModel> {
    const preset = BYOC_PROVIDER_PRESETS[providerId as VelosByocProviderId]
    if (!preset) {
      throw new VelosValidationError(
        `Unsupported BYOC provider "${providerId}". Configure an Anthropic, OpenAI, Google, OpenRouter, or OpenAI-compatible credential.`,
      )
    }

    let record: VelosCredentialRecord | null = null
    if (subjectId) {
      if (credentialId) {
        record = await this.store.getBySubjectAndId(subjectId, credentialId)
        if (!record || record.providerId !== providerId) {
          throw new VelosValidationError('The selected LLM credential was not found for this provider.')
        }
      } else {
        record = await this.store.findLatestBySubjectAndProvider(subjectId, providerId)
      }
    }

    let apiKey: string | undefined
    let baseUrl: string | undefined

    if (record) {
      apiKey = this.cipher.open(
        record.secret,
        credentialAadContext(record.subjectId, record.providerId, record.id),
      )
      baseUrl = record.baseUrl ?? preset.defaultBaseUrl
      await this.store.touch(record.id, this.now()).catch(() => {})
    } else {
      const envFallback = this.envKeyFor(providerId as VelosByocProviderId)
      if (!envFallback) {
        throw new VelosValidationError(
          `No API key configured for ${preset.name}. Add a BYOC credential in Settings or set the provider environment variable.`,
        )
      }
      apiKey = envFallback.apiKey
      baseUrl = envFallback.baseUrl ?? preset.defaultBaseUrl
    }

    if (providerId === 'openai-compatible' && !baseUrl) {
      throw new VelosValidationError('OpenAI-compatible credentials require a baseUrl.')
    }

    const modelPreset = preset.models.find((m) => m.id === modelId)
    return {
      providerId: preset.providerId,
      providerName: preset.name,
      modelId,
      upstreamModel: modelId,
      modelName: modelPreset?.name ?? modelId,
      contextTokens: modelPreset?.contextTokens ?? 128_000,
      maxOutputTokens: modelPreset?.maxOutputTokens ?? 16_384,
      npmPackage: preset.npmPackage,
      ...(baseUrl ? { baseUrl } : {}),
      apiKey,
      usesManagedGateway: false,
      reasoningConfig: {},
    }
  }
}

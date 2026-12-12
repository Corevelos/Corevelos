/**
 * Bring-Your-Own-Credentials (BYOC) implementation of `VelosModelProvider`.
 *
 * Powers OSS self-hosted Velos AI with zero managed AI gateway dependency:
 * resolves models from encrypted `velos_credentials` rows (and optional
 * operator env fallbacks like `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or
 * `VELOS_OLLAMA_BASE_URL`) and configures OpenCode inside the sandbox to talk
 * directly to the user's chosen LLM provider.
 */
import type { VelosByocProviderId, VelosModelInfo, VelosProviderInfo } from '@corevelos/contract'

import type {
  VelosDefaultModelSelection,
  VelosModelProvider,
  VelosResolvedRuntimeModel,
} from '../ports/velos.js'
import type { VelosCipher } from './crypto.js'
import {
  credentialAadContext,
  type VelosCredentialRecord,
  type VelosCredentialsStore,
} from './credentialsStore.js'
import { VelosValidationError } from './errors.js'
import { velosByocReasoningConfig } from './model.js'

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
  defaultProbeUrl?: string
  models: readonly ByocModelPreset[]
}

const KEYLESS_LOCAL_TOKEN = 'not-required'

export const BYOC_PROVIDER_PRESETS: Readonly<Record<VelosByocProviderId, ByocProviderPreset>> = {
  anthropic: {
    providerId: 'anthropic',
    name: 'Anthropic',
    npmPackage: '@ai-sdk/anthropic',
    defaultProbeUrl: 'https://api.anthropic.com',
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
    defaultProbeUrl: 'https://api.openai.com',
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
    defaultProbeUrl: 'https://generativelanguage.googleapis.com',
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
    defaultProbeUrl: 'https://openrouter.ai',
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
      { id: 'default', name: 'Default Model', contextTokens: 128_000, maxOutputTokens: 8_192 },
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

function modelsForCredential(preset: ByocProviderPreset, defaultModel: string | null): VelosModelInfo[] {
  const trimmed = defaultModel?.trim() || null
  if (preset.providerId === 'openai-compatible') {
    return trimmed
      ? [{ id: trimmed, name: trimmed }]
      : preset.models.map((m) => ({ id: m.id, name: m.name }))
  }
  const base = preset.models.map((m) => ({ id: m.id, name: m.name }))
  if (!trimmed || base.some((m) => m.id === trimmed)) return base
  return [{ id: trimmed, name: trimmed }, ...base]
}

export class ByocVelosModelProvider implements VelosModelProvider {
  readonly configured = true
  private readonly store: VelosCredentialsStore
  private readonly cipher: VelosCipher
  private readonly envFallbacks: ByocEnvFallbacks
  private readonly preferredProviderId?: string
  private readonly preferredModelId?: string
  private readonly now: () => number

  constructor(options: {
    store: VelosCredentialsStore
    cipher: VelosCipher
    envFallbacks?: ByocEnvFallbacks
    defaultProviderId?: string
    defaultModelId?: string
    now?: () => number
  }) {
    this.store = options.store
    this.cipher = options.cipher
    this.envFallbacks = options.envFallbacks ?? {}
    this.preferredProviderId = options.defaultProviderId?.trim() || undefined
    this.preferredModelId = options.defaultModelId?.trim() || undefined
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
        // Local inference servers (Ollama, vLLM, LM Studio) frequently require no API key.
        return this.envFallbacks.openaiCompatibleBaseUrl
          ? {
              apiKey: this.envFallbacks.openaiCompatibleApiKey || KEYLESS_LOCAL_TOKEN,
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
        models: modelsForCredential(preset, cred.defaultModel),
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

  async defaultSelection(subjectId: string): Promise<VelosDefaultModelSelection | null> {
    const providers = await this.listProviders(subjectId)
    if (providers.length === 0) return null

    if (this.preferredProviderId) {
      const matched = providers.find((p) => p.providerId === this.preferredProviderId)
      if (matched && matched.models.length > 0) {
        const model =
          (this.preferredModelId && matched.models.find((m) => m.id === this.preferredModelId)) ||
          matched.models[0]!
        return {
          providerId: matched.providerId,
          modelId: model.id,
          credentialId: matched.credentialId ?? null,
        }
      }
    }

    if (this.preferredModelId) {
      for (const provider of providers) {
        const model = provider.models.find((m) => m.id === this.preferredModelId)
        if (model) {
          return {
            providerId: provider.providerId,
            modelId: model.id,
            credentialId: provider.credentialId ?? null,
          }
        }
      }
    }

    const first = providers.find((p) => p.models.length > 0)
    if (!first) return null
    return {
      providerId: first.providerId,
      modelId: first.models[0]!.id,
      credentialId: first.credentialId ?? null,
    }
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
      const decrypted = this.cipher.open(
        record.secret,
        credentialAadContext(record.subjectId, record.providerId, record.id),
      )
      apiKey = decrypted.trim() || (providerId === 'openai-compatible' ? KEYLESS_LOCAL_TOKEN : '')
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
    if (providerId !== 'openai-compatible' && (!apiKey || apiKey.trim().length === 0)) {
      throw new VelosValidationError(`No API key configured for ${preset.name}.`)
    }

    const modelPreset = preset.models.find((m) => m.id === modelId)
    const connectivityProbeUrl = baseUrl ?? preset.defaultProbeUrl ?? null
    const runtimeProviderName = record ? `${preset.name} [${record.id}]` : `${preset.name} [env]`
    return {
      providerId: preset.providerId,
      providerName: runtimeProviderName,
      modelId,
      upstreamModel: modelId,
      modelName: modelPreset?.name ?? modelId,
      contextTokens: modelPreset?.contextTokens ?? 128_000,
      maxOutputTokens: modelPreset?.maxOutputTokens ?? 16_384,
      npmPackage: preset.npmPackage,
      ...(baseUrl ? { baseUrl } : {}),
      connectivityProbeUrl,
      apiKey,
      usesManagedGateway: false,
      reasoningConfig: velosByocReasoningConfig(preset.providerId, modelId),
    }
  }
}

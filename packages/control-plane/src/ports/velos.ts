/**
 * Core Velos AI model provider port.
 *
 * Decouples `VelosService` and `routes/velos.ts` from Cloud's Managed AI
 * Gateway (`../ai/service.js`, `../ai/cloudflare.js`, `../ai/rating.js`).
 *
 * - Cloud wires `ManagedAiVelosModelProvider` (resolves models from `AiInferenceService`,
 *   routes sandbox LLM calls through Corevelos's Managed AI Gateway with retail pricing).
 * - OSS wires `ByocVelosModelProvider` (resolves models from the user's encrypted
 *   `velos_credentials` BYOC records or operator env keys, calling Anthropic / OpenAI /
 *   Google / OpenRouter / OpenAI-compatible endpoints directly — zero AI Gateway!).
 */
import type { VelosProviderInfo } from '@corevelos/contract'

export interface VelosResolvedRuntimeModel {
  /** Logical provider id exposed in conversation DTOs (e.g. 'corevelos', 'anthropic', 'openai'). */
  providerId: string
  /** Display name for the provider (e.g. 'Corevelos', 'Anthropic', 'OpenAI'). */
  providerName: string
  /** Public model identifier selected by the user. */
  modelId: string
  /** Upstream model name passed to opencode. */
  upstreamModel: string
  /** Display name for the model. */
  modelName: string
  /** Context window size in tokens. */
  contextTokens: number
  /** Max output tokens per completion. */
  maxOutputTokens: number
  /**
   * opencode provider npm package (defaults to `@ai-sdk/openai-compatible`).
   */
  npmPackage?: string
  /** Direct upstream base URL for BYOC; when absent, Velos uses its runtime AI base URL. */
  baseUrl?: string
  /**
   * Optional HTTP(S) endpoint probed from inside the sandbox before dispatching a prompt.
   * - Managed gateway models leave this undefined (Velos probes its configured `aiBaseUrl`).
   * - Direct BYOC models supply their provider's API origin (or custom `baseUrl`).
   * - Explicit `null` skips the pre-dispatch probe.
   */
  connectivityProbeUrl?: string | null
  /** Decrypted BYOC API key for direct provider calls (never persisted in plaintext or returned in DTOs). */
  apiKey?: string
  /** Whether runtime uses Corevelos's managed AI proxy token instead of a BYOC key. */
  usesManagedGateway: boolean
  /** Optional model reasoning/thinking capability hints for opencode config. */
  reasoningConfig?: Record<string, unknown>
}

export interface VelosDefaultModelSelection {
  providerId: string
  modelId: string
  credentialId?: string | null
}

export interface VelosModelProvider {
  readonly configured: boolean
  /** Lists available providers & models for the caller's workspace (`GET /api/v1/velos/providers`). */
  listProviders(subjectId: string): Promise<VelosProviderInfo[]>
  /**
   * Optional default model selection for new conversations.
   * Returns `null` when no provider is configured yet (allowing a draft conversation
   * to be created so the UI can guide the user to add credentials).
   */
  defaultSelection?(subjectId: string): Promise<VelosDefaultModelSelection | null>
  /** Validates and resolves a provider/model (and optional BYOC credential) for a conversation turn. */
  resolveModel(
    providerId: string,
    modelId: string,
    subjectId?: string,
    credentialId?: string | null,
  ): Promise<VelosResolvedRuntimeModel>
}

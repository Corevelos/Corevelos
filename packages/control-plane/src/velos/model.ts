/**
 * Neutral reasoning/thinking capability configuration for OpenCode models.
 *
 * Lives in core `velos/` with zero imports from Cloud's AI gateway modules.
 */
const MUSE_EMBER_MODELS = new Set([
  'meta/muse-ember-1.0',
  'meta/muse-ember-1.1',
])
const THINKING_GATEWAY_MODELS = new Set([
  'deepseek/deepseek-flash',
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-r1',
])

/** Explicit capabilities also cover catalog aliases without "deepseek" in the ID. */
export function velosReasoningConfig(upstreamModel: string): Record<string, unknown> {
  if (MUSE_EMBER_MODELS.has(upstreamModel)) {
    return {
      reasoning: true,
      options: { reasoning_effort: 'max' },
    }
  }
  if (THINKING_GATEWAY_MODELS.has(upstreamModel)) {
    return {
      reasoning: true,
      interleaved: { field: 'reasoning_content' },
      options: { thinking: { type: 'enabled' } },
    }
  }
  return {}
}

/**
 * Reasoning capability hints for direct BYOC providers (Anthropic, OpenAI,
 * Google Gemini, OpenRouter, and OpenAI-compatible servers) so OpenCode
 * surfaces thinking/reasoning parts cleanly for capable models.
 */
export function velosByocReasoningConfig(providerId: string, modelId: string): Record<string, unknown> {
  const id = modelId.toLowerCase()

  if (providerId === 'anthropic') {
    if (/^claude-(?:opus-4|sonnet-4|3-7-sonnet)/.test(id)) {
      return { reasoning: true }
    }
    return {}
  }
  if (providerId === 'openai') {
    if (/^(?:o[134](?:-|$)|gpt-5(?:-|$))/.test(id)) {
      return { reasoning: true }
    }
    return {}
  }
  if (providerId === 'google') {
    if (/^gemini-2\.5-/.test(id) || /^gemini-3/.test(id)) {
      return { reasoning: true }
    }
    return {}
  }
  if (providerId === 'openrouter') {
    if (
      id.includes('deepseek-r1') ||
      id.includes('deepseek-reasoner') ||
      /^anthropic\/claude-(?:opus-4|sonnet-4|3\.7-sonnet)/.test(id) ||
      /^openai\/(?:o[134](?:-|$)|gpt-5(?:-|$))/.test(id) ||
      /^google\/gemini-2\.5-/.test(id)
    ) {
      return { reasoning: true }
    }
    return {}
  }
  if (providerId === 'openai-compatible') {
    if (/(?:deepseek-r1|qwq|qwen3|reasoning|think)/.test(id)) {
      return { reasoning: true }
    }
    return {}
  }
  return {}
}

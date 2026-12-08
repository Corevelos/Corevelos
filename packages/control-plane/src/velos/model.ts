/**
 * Neutral reasoning/thinking capability configuration for OpenCode models.
 *
 * Lives in core `velos/` with zero imports from Cloud's AI gateway modules.
 */
const MUSE_EMBER_MODEL = 'meta/muse-ember-1.0'
const THINKING_GATEWAY_MODELS = new Set([
  'deepseek/deepseek-flash',
  'deepseek/deepseek-v4-pro',
])

/** Explicit capabilities also cover catalog aliases without "deepseek" in the ID. */
export function velosReasoningConfig(upstreamModel: string): Record<string, unknown> {
  if (upstreamModel === MUSE_EMBER_MODEL) {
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

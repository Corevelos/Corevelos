/** Browser presentation limits. Durable OpenCode/Postgres history is never truncated. */
export const VELOS_TEXT_PREVIEW = 8_000
export const VELOS_PARTS_PER_PAGE = 16
export const VELOS_MESSAGES_PER_PAGE = 40
export const VELOS_PAGE_BYTES = 384 * 1024
export const VELOS_MESSAGE_CHARS = 32_000

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

/** Cancellation is a normal request outcome, not a provider failure. */
export function isVelosInterruption(error: unknown): boolean {
  return ['MessageAbortedError', 'AbortError'].includes(String(object(error).name))
}

export type VelosDisplayErrorName =
  | 'MessageAbortedError'
  | 'ProviderUnavailableError'
  | 'RateLimitError'
  | 'BillingError'
  | 'InferenceReviewError'
  | 'ProviderAuthError'
  | 'ContextOverflowError'
  | 'AgentError'

const VELOS_DISPLAY_ERROR_NAMES = new Set<string>([
  'MessageAbortedError',
  'ProviderUnavailableError',
  'RateLimitError',
  'BillingError',
  'InferenceReviewError',
  'ProviderAuthError',
  'ContextOverflowError',
  'AgentError',
])

const numericStatus = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** Classify into a safe allowlisted category; never emit raw upstream error text. */
export function velosDisplayError(error: unknown): { name: VelosDisplayErrorName } {
  if (isVelosInterruption(error)) return { name: 'MessageAbortedError' }
  const err = object(error)
  const rawName = typeof err.name === 'string' ? err.name : ''
  if (VELOS_DISPLAY_ERROR_NAMES.has(rawName)) return { name: rawName as VelosDisplayErrorName }
  const data = object(err.data)
  const status = numericStatus(data.statusCode) ?? numericStatus(err.statusCode) ?? numericStatus(data.status) ?? numericStatus(err.status)
  const sample = [err.name, err.code, err.message, data.code, data.message, data.responseBody]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .slice(0, 2048)
    .toLowerCase()

  if (status === 413 || /context.*(length|window|overflow|limit)|maximum context|too many tokens/.test(sample)) {
    return { name: 'ContextOverflowError' }
  }
  if (status === 402 || /payment_required|insufficient_funds|insufficient_credits|spend_cap|trial.*(token|credit|limit)|billing_required|plan_required/.test(sample)) {
    return { name: 'BillingError' }
  }
  if (status === 429 || /rate_limit|too many requests/.test(sample)) {
    return { name: 'RateLimitError' }
  }
  if (status === 502 || status === 503 || status === 504 || /upstream_unavailable|service unavailable|bad gateway|gateway timeout|overloaded/.test(sample)) {
    return { name: 'ProviderUnavailableError' }
  }
  if (/inference_review_required/.test(sample)) {
    return { name: 'InferenceReviewError' }
  }
  if (status === 401 || status === 403) {
    return { name: 'ProviderAuthError' }
  }
  return { name: 'AgentError' }
}

/** Safe user-facing copy derived strictly from the normalized error category. */
export function velosErrorMessage(error: unknown): string {
  switch (velosDisplayError(error).name) {
    case 'ProviderUnavailableError':
      return 'The model provider is temporarily unavailable. Please try again in a moment.'
    case 'RateLimitError':
      return 'The model provider rate-limited this request. Wait a moment and try again.'
    case 'BillingError':
      return 'This request could not be completed because of an account balance, credit, or usage limit. Check Billing or switch models and try again.'
    case 'InferenceReviewError':
      return 'The model response was interrupted before completion. Please retry your request.'
    case 'ProviderAuthError':
      return 'Model authentication failed. Check your provider credentials and model configuration.'
    case 'ContextOverflowError':
      return 'This conversation exceeded the model context limit. Start a new conversation or send a shorter prompt.'
    case 'MessageAbortedError':
      return 'The request was stopped.'
    default:
      return 'The agent could not complete this request. Retry, or check your model configuration and provider access.'
  }
}

/** An idle session can still be admitting a prompt. Only a final assistant
 * message (or its error) proves the request ended; tool steps are intermediate. */
export function isVelosAssistantFinished(info: unknown, parts: readonly unknown[] = []): boolean {
  const message = object(info)
  if (message.error != null) return true
  const completed = object(message.time).completed
  return typeof completed === 'number' && Number.isFinite(completed)
    && typeof message.finish === 'string' && message.finish.length > 0
    && !['tool-calls', 'unknown'].includes(message.finish)
    && !parts.some(part => object(part).type === 'tool' && ['pending', 'running'].includes(String(object(object(part).state).status)))
}
export function boundedVelosText(value: string, limit: number): string {
  // Materialize a clipped string so a tiny preview cannot retain a giant
  // transport string through an engine's substring/backing-store optimization.
  return value.length > limit ? JSON.parse(JSON.stringify(value.slice(0, limit))) as string : value
}
const text = (value: unknown, limit = 256): string | undefined =>
  typeof value === 'string' ? boundedVelosText(value, limit) : undefined

/** Whitelist display fields: omit inline attachments, tool metadata and large write inputs. */
export function velosDisplayPart(value: unknown, limit = VELOS_TEXT_PREVIEW): Record<string, unknown> {
  const part = object(value), state = object(part.state), input = object(state.input)
  const sourceText = typeof part.text === 'string' ? part.text : undefined
  const output = typeof state.output === 'string' ? state.output : typeof state.error === 'string' ? state.error : undefined
  const preview = object(part.preview)
  return {
    id: text(part.id), type: text(part.type, 64) ?? 'unknown',
    ...(sourceText === undefined ? {} : { text: boundedVelosText(sourceText, limit) }),
    ...(part.type === 'tool' ? {
      tool: text(part.tool), callID: text(part.callID),
      state: {
        status: text(state.status, 32), title: text(state.title),
        input: { command: text(input.command), filePath: text(input.filePath), path: text(input.path) },
        ...(output === undefined ? {} : { output: boundedVelosText(output, limit) }),
      },
    } : {}),
    ...(part.type === 'file' ? { filename: text(part.filename ?? part.path) } : {}),
    preview: {
      textChars: Math.max(sourceText?.length ?? 0, Number(preview.textChars) || 0),
      outputChars: Math.max(output?.length ?? 0, Number(preview.outputChars) || 0),
    },
  }
}

/** UI stream excludes global catalogs, diagnostics and large hidden tool inputs. */
export function velosDisplayEvent(event: { type: string; properties?: Record<string, unknown> }): typeof event | null {
  const props = event.properties ?? {}
  if (event.type === 'message.part.updated') {
    const part = object(props.part ?? props)
    return { type: event.type, properties: { part: { ...velosDisplayPart(part), messageID: text(part.messageID) } } }
  }
  if (event.type === 'message.part.delta') return { type: event.type, properties: { messageID: text(props.messageID), partID: text(props.partID), field: text(props.field, 64), delta: text(props.delta, VELOS_TEXT_PREVIEW), deltaChars: typeof props.delta === 'string' ? props.delta.length : 0 } }
  if (event.type === 'message.updated') {
    const info = object(props.info ?? props)
    return { type: event.type, properties: { info: { id: text(info.id), parentID: text(info.parentID), role: text(info.role, 32), ...(info.error == null ? {} : { error: velosDisplayError(info.error) }) } } }
  }
  if (event.type === 'session.error') return { type: event.type, properties: { ...(props.error == null ? {} : { error: velosDisplayError(props.error) }) } }
  if (['session.idle', 'permission.replied'].includes(event.type)) return { type: event.type, properties: {} }
  if (event.type === 'session.status') return { type: event.type, properties: { status: { type: text(object(props.status).type, 32) } } }
  if (['permission.updated', 'permission.asked'].includes(event.type)) return { type: event.type, properties: { id: text(props.id), title: text(props.title) } }
  return null
}

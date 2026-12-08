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

/** Preserve only the outcome; upstream error text may contain private details. */
export function velosDisplayError(error: unknown): { name: string } {
  return { name: isVelosInterruption(error) ? 'MessageAbortedError' : 'AgentError' }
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

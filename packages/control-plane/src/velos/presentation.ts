import { boundedVelosText, velosDisplayError, velosDisplayPart, VELOS_MESSAGE_CHARS, VELOS_PARTS_PER_PAGE, type VelosMessage } from '@corevelos/contract'

export function presentVelosMessage(message: VelosMessage, offset?: number): VelosMessage {
  const totalParts = message.parts.length
  const lastActivity = message.parts.findLastIndex(value => {
    const part = value as { type?: string; text?: unknown } | null
    return part?.type === 'tool' || (part?.type === 'reasoning' && typeof part.text === 'string' && part.text.trim().length > 0)
  })
  const partOffset = Math.min(offset ?? Math.max(0, totalParts - VELOS_PARTS_PER_PAGE), totalParts)
  let budget = VELOS_MESSAGE_CHARS
  const parts = message.parts.slice(partOffset, partOffset + VELOS_PARTS_PER_PAGE).map((raw, index) => {
    const part = velosDisplayPart(raw, Math.min(8_000, Math.floor(budget / 2)))
    budget -= String(part.text ?? '').length + String((part.state as { output?: string })?.output ?? '').length
    return { ...part, sourceIndex: partOffset + index }
  })
  const source = message.info as { parentID?: string; time?: { created?: number; completed?: number }; finish?: string; error?: unknown } | null
  // Provider metadata and attachments may be very large; only display status is needed.
  const timestamp = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const info = { parentID: typeof source?.parentID === 'string' ? boundedVelosText(source.parentID, 256) : undefined, time: { created: timestamp(source?.time?.created), completed: timestamp(source?.time?.completed) }, finish: typeof source?.finish === 'string' ? boundedVelosText(source.finish, 64) : undefined, ...(source?.error == null ? {} : { error: velosDisplayError(source.error) }) }
  return { ...message, role: boundedVelosText(message.role, 64), info, parts, presentation: { totalParts, partOffset, nextPartOffset: partOffset + parts.length < totalParts ? partOffset + parts.length : null, answerPartOffset: lastActivity + 1, hasActivity: lastActivity >= 0 } }
}

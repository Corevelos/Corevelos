import { isVelosAssistantFinished, type VelosMessage } from '@corevelos/contract'
import type { DisplayMessage } from './display'
import type { VelosPart } from './store'
import { validateContentPage, type ContentPage } from './content-reader'
import { displayMessageParts } from './work-groups'

export function canCopyVelosAnswer(message: DisplayMessage): boolean {
  return message.role === 'assistant' && !message.streaming && message.mode !== 'final-activity'
    && (message.info as { error?: unknown } | undefined)?.error == null
    && (message.mode === 'answer' || isVelosAssistantFinished(message.info, message.parts))
    && (displayMessageParts({ ...message, mode: 'answer' }).some(part => part.type === 'text' && (!!part.text || (part.preview?.textChars ?? 0) > 0))
      || (message.presentation?.answerPartOffset ?? 0) < (message.presentation?.totalParts ?? 0))
}

/** Read only on Copy, outside Query/cache. Clipboard text is released afterward;
 * normal transcript rendering keeps its existing preview and memory limits. */
export async function loadVelosAnswerText(message: DisplayMessage, read: {
  message: (offset: number, signal: AbortSignal) => Promise<VelosMessage>
  content: (part: { partId?: string; partOffset: number }, offset: number, signal: AbortSignal) => Promise<ContentPage>
}, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const visible = displayMessageParts({ ...message, mode: 'answer' }).filter(part => part.type === 'text')
  const page = message.presentation
  const wholeAnswerVisible = page !== undefined && page.partOffset <= (page.answerPartOffset ?? 0) && page.nextPartOffset === null
  if (wholeAnswerVisible && visible.every(part => (part.preview?.textChars ?? 0) <= (part.text?.length ?? 0))) return visible.map(part => part.text ?? '').join('\n\n')

  const chunks: string[] = []
  let partOffset = page?.answerPartOffset ?? 0
  let totalParts: number | undefined
  for (;;) {
    const saved = await read.message(partOffset, signal)
    signal.throwIfAborted()
    if (!saved.presentation || saved.presentation.partOffset !== partOffset
      || (totalParts !== undefined && totalParts !== saved.presentation.totalParts)) throw new Error('Response changed. Please try copying again.')
    totalParts = saved.presentation.totalParts
    const answerStart = saved.presentation.answerPartOffset ?? 0
    if (partOffset < answerStart) { partOffset = answerStart; continue }
    for (const [index, value] of saved.parts.entries()) {
      const part = value as VelosPart
      if (part.type !== 'text') continue
      if ((part.preview?.textChars ?? 0) <= (part.text?.length ?? 0)) { chunks.push(part.text ?? ''); continue }
      const text: string[] = []
      let offset = 0
      let total: number | undefined
      for (;;) {
        const window = await read.content({ partId: part.id, partOffset: part.sourceIndex ?? partOffset + index }, offset, signal)
        signal.throwIfAborted()
        validateContentPage(window, offset)
        if (total !== undefined && total !== window.totalChars) throw new Error('Response changed. Please try copying again.')
        total = window.totalChars
        text.push(window.text)
        if (window.nextOffset === null) break
        offset = window.nextOffset
      }
      chunks.push(text.join(''))
    }
    const next = saved.presentation.nextPartOffset
    if (next === null) break
    if (next <= partOffset) throw new Error('Invalid response page')
    partOffset = next
  }
  return chunks.filter(Boolean).join('\n\n')
}

import { boundedVelosText } from '@corevelos/contract'
import type { VelosPart } from './store'

export function isVisibleVelosPart(part: VelosPart): boolean {
  return part.type === 'tool' || part.type === 'file'
    || ((part.type === 'text' || part.type === 'reasoning') && (!!part.text?.trim() || (part.preview?.textChars ?? 0) > (part.text?.length ?? 0)))
}

export const PROMPT_PREVIEW_CHARS = 600
export const PROMPT_PREVIEW_LINES = 5

/** Clip before rendering Markdown, instead of retaining hidden full prompt DOM. */
export function promptPreview(parts: VelosPart[]): { parts: VelosPart[]; expandable: boolean } {
  let chars = PROMPT_PREVIEW_CHARS
  let lines = PROMPT_PREVIEW_LINES
  let expandable = false
  const preview = parts.flatMap(part => {
    if (part.type !== 'text' || typeof part.text !== 'string') return [part]
    const text = boundedVelosText(part.text, chars).split('\n').slice(0, lines).join('\n')
    if (text.length < part.text.length || (part.preview?.textChars ?? 0) > part.text.length) expandable = true
    chars -= text.length
    lines = Math.max(0, lines - (text ? (text.match(/\n/g)?.length ?? 0) + 1 : 0))
    return text ? [{ ...part, text, preview: undefined }] : []
  })
  return { parts: preview, expandable }
}

import { Lexer, type TokensList } from 'marked'
import { boundedVelosText, VELOS_TEXT_PREVIEW } from '@corevelos/contract'

export const STREAMING_ACTIVE_BLOCK_CHARS = 2_048

/** Use a GFM lexer for structural boundaries, never blank-line splitting. Raw
 * tokens are rendered by Streamdown; Marked never produces HTML.
 * Definitions/footnotes need document-wide context, so keep those together.
 * If the lexer's raw blocks cannot reconstruct the source, fail back to one
 * authoritative block rather than risking lost text or changed structure. */
export function markdownBlocks(source: string): string[] {
  // The source preview is 8,000 characters; allow a fixed small suffix for
  // Remend's temporary closing markers/image placeholder on the render copy.
  const text = boundedVelosText(source, VELOS_TEXT_PREVIEW + 128).replace(/\r\n?/g, '\n')
  let tokens: TokensList
  try { tokens = Lexer.lex(text, { gfm: true }) }
  catch { return [text] }
  if (Object.keys(tokens.links).length > 0 || /\[\^/.test(text) || tokens.some(token => token.type === 'html')) return [text]
  const blocks: string[] = []
  for (const token of tokens) {
    if (token.type === 'space' && blocks.length > 0) blocks[blocks.length - 1] += token.raw
    else blocks.push(token.raw)
  }
  return blocks.join('') === text ? blocks : [text]
}

/** Presentation budget only; Streamdown owns repair and React block memoization.
 * Dense active paragraphs/tables retain a stable prefix until their boundary.
 * Returns pre-lexed blocks alongside the bounded source so callers do not lex twice. */
export function streamingMarkdownPlan(source: string): { source: string; pending: boolean; blocks: string[] } {
  const blocks = markdownBlocks(source)
  const last = blocks.at(-1)
  if (!last || last.length <= STREAMING_ACTIVE_BLOCK_CHARS || /\n[ \t]*\n[ \t]*$/.test(last) || /^ {0,3}(?:`{3,}|~{3,})/.test(last)) {
    return { source: blocks.join(''), pending: false, blocks }
  }
  let end = STREAMING_ACTIVE_BLOCK_CHARS
  const unit = last.charCodeAt(end - 1)
  if (unit >= 0xd800 && unit <= 0xdbff) end--
  blocks[blocks.length - 1] = last.slice(0, end)
  return { source: blocks.join(''), pending: true, blocks }
}

/** Presentation budget only; Streamdown owns repair and React block memoization.
 * Dense active paragraphs/tables retain a stable prefix until their boundary.
 * No compiled elements, prior snapshots or ASTs are cached by this adapter. */
export function streamingMarkdownView(source: string): { source: string; pending: boolean } {
  const { source: bounded, pending } = streamingMarkdownPlan(source)
  return { source: bounded, pending }
}

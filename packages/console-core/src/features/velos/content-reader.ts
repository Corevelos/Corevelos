import { VELOS_TEXT_PREVIEW } from '@corevelos/contract'
import { Lexer } from 'marked'

export const INLINE_ANSWER_CHARS = 256_000
export const INLINE_OUTPUT_CHARS = 32_000
export const INLINE_CONTENT_BUDGET = 1_024_000
export const CONTENT_OVERSCAN = 1
export const CONTENT_RANGE_PAGES = 128
export interface ReaderPosition { page: number; within: number; size?: number }

/** Rebase the scrollbar's logical range around the reading position, keeping
 * both physical scroll height and virtualizer measurement metadata bounded. */
export function contentRange(totalChars: number, page: number) {
  const pages = Math.ceil(totalChars / VELOS_TEXT_PREVIEW)
  const anchor = Math.max(0, Math.min(pages - 1, Math.floor(page)))
  const start = Math.max(0, Math.min(Math.max(0, pages - CONTENT_RANGE_PAGES), anchor - CONTENT_RANGE_PAGES / 2))
  return { start, count: Math.min(CONTENT_RANGE_PAGES, pages - start) }
}

/** Content hydration has its own small HTTP pool. It never gates the SSE
 * connection, prompt submission, tool execution or other platform requests. */
export function createContentReadPool(concurrency = 2, pendingLimit = 128) {
  let active = 0
  const queued: Array<{ start(): void }> = []
  return {
    run<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(signal.reason)
      return new Promise<T>((resolve, reject) => {
        const cancel = () => {
          const index = queued.indexOf(entry)
          if (index >= 0) queued.splice(index, 1)
          signal.removeEventListener('abort', cancel)
          reject(signal.reason)
        }
        const entry = { start() {
          signal.removeEventListener('abort', cancel)
          active++
          Promise.resolve().then(() => { signal.throwIfAborted(); return read() }).then(resolve, reject).finally(() => {
            active--
            queued.shift()?.start()
          })
        } }
        if (active < concurrency) entry.start()
        else if (queued.length >= pendingLimit) reject(new Error('Content reader is busy. Try again.'))
        else { queued.push(entry); signal.addEventListener('abort', cancel, { once: true }) }
      })
    },
    pending: () => queued.length,
  }
}

export interface ContentPage { text: string; offset: number; totalChars: number; nextOffset: number | null; before?: string; after?: string }
export type ContentResult = { kind: 'inline'; text: string } | { kind: 'scroll'; first: ContentPage }
export type LoadContentPage = (offset: number, signal: AbortSignal) => Promise<ContentPage>

/** Aggregate source leases, not merely a per-answer ceiling. A crowded viewport
 * falls back to bounded scroll readers rather than multiplying retained text. */
export function createContentBudget(limit = INLINE_CONTENT_BUDGET) {
  const leases = new Map<string, number>()
  let used = 0
  return {
    reserve(key: string, size: number): boolean {
      const previous = leases.get(key) ?? 0
      if (used - previous + size > limit) return false
      leases.set(key, size)
      used += size - previous
      return true
    },
    release(key: string): void { used -= leases.get(key) ?? 0; leases.delete(key) },
    used: () => used,
  }
}

/** Consume transport pages privately; never append an unbounded infinite-query
 * array. An oversized result switches to a viewport reader after one request. */
export async function loadCompleteContent(load: LoadContentPage, signal: AbortSignal, limit: number, admit: (chars: number) => boolean = () => true): Promise<ContentResult> {
  const chunks: string[] = []
  let offset = 0
  let total: number | undefined
  for (;;) {
    signal.throwIfAborted()
    const page = await load(offset, signal)
    signal.throwIfAborted()
    validateContentPage(page, offset)
    if (total !== undefined && total !== page.totalChars) throw new Error('Content changed while loading. Try again.')
    total = page.totalChars
    if (total > limit || (offset === 0 && !admit(total))) return { kind: 'scroll', first: page }
    chunks.push(page.text)
    if (page.nextOffset === null) return { kind: 'inline', text: chunks.join('') }
    offset = page.nextOffset
  }
}

export function validateContentPage(page: ContentPage, offset: number): void {
  const end = page.offset + page.text.length
  if (page.offset !== offset || !Number.isSafeInteger(page.totalChars) || page.totalChars < end
    || page.text.length > VELOS_TEXT_PREVIEW || (page.nextOffset !== null && (page.nextOffset !== end || end >= page.totalChars))
    || (page.nextOffset === null && end !== page.totalChars) || (page.text.length === 0 && end < page.totalChars)
    || (page.before?.length ?? 0) > 1 || (page.after?.length ?? 0) > 1) {
    throw new Error('Invalid content window')
  }
}

/** Move a surrogate pair split by fixed transport offsets into its second
 * window. Concatenating adjacent visible windows still reconstructs the source. */
export function visibleContentWindow(page: ContentPage): string {
  let text = page.text
  const leading = text.charCodeAt(0), before = page.before?.charCodeAt(0) ?? 0
  if (leading >= 0xdc00 && leading <= 0xdfff && before >= 0xd800 && before <= 0xdbff) text = (page.before ?? '') + text
  const trailing = text.charCodeAt(text.length - 1), after = page.after?.charCodeAt(0) ?? 0
  if (trailing >= 0xd800 && trailing <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) text = text.slice(0, -1)
  return text
}

/** Whole-document lexing preserves Markdown boundaries and references. Only
 * current bounded source is retained; compilation happens near the viewport. */
export function contentSections(text: string): string[] {
  if (text.length > INLINE_ANSWER_CHARS) throw new Error('Inline content budget exceeded')
  let tokens
  try { tokens = Lexer.lex(text, { gfm: true }) }
  catch { return [text] }
  if (Object.keys(tokens.links).length || /\[\^/.test(text) || tokens.some(token => token.type === 'html')) return [text]
  if (tokens.map(token => token.raw).join('') !== text) return [text]
  const sections: string[] = []
  let current = ''
  for (const token of tokens) {
    if (current && current.length + token.raw.length > VELOS_TEXT_PREVIEW && token.type !== 'space') {
      sections.push(current); current = ''
    }
    current += token.raw
  }
  if (current) sections.push(current)
  return sections
}

export function estimateContentHeight(text: string): number {
  return Math.max(48, (Math.ceil(text.length / 85) + (text.match(/\n/g)?.length ?? 0)) * 21)
}

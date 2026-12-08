import { boundedVelosText, VELOS_TEXT_PREVIEW } from '@corevelos/contract'
import { isWithinCodeBlock } from 'remend'

export const MARKDOWN_STREAM_INTERVAL_MS = 100
export const MARKDOWN_STREAM_MAX_INTERVAL_MS = 1_000

interface SnapshotClock {
  now(): number
  schedule(callback: () => void, delay: number): number
  cancel(id: number): void
}

/** A presentation-only cadence, independent of SSE/store/tool publication.
 * Retain the latest bounded snapshot, never a token queue or parsed history.
 * An active deadline is not extended by another token. */
export function createMarkdownStream(publish: (text: string) => void, clock: SnapshotClock, initialText = '', workDuration: () => number = () => 0) {
  let latest = boundedVelosText(initialText, VELOS_TEXT_PREVIEW)
  let shown = latest
  let publishedAt = clock.now()
  let timer: number | null = null
  let generation = 0
  let visible = true
  let disposed = false
  const cancel = (): void => {
    generation++
    if (timer !== null) clock.cancel(timer)
    timer = null
  }
  const flush = (): void => {
    cancel()
    if (disposed || !visible || latest === shown) return
    shown = latest
    publishedAt = clock.now()
    publish(shown)
  }
  return {
    update(text: string): void {
      if (disposed) return
      const next = boundedVelosText(text, VELOS_TEXT_PREVIEW)
      if (next === latest) return
      const appended = next.startsWith(latest)
      latest = next
      if (!visible) return
      // Large single tables/lists cannot reuse earlier blocks. Adapt to their
      // measured parse cost instead of saturating the UI with another parse.
      const interval = Math.max(MARKDOWN_STREAM_INTERVAL_MS, Math.min(MARKDOWN_STREAM_MAX_INTERVAL_MS, workDuration() * 4))
      // Mirror corrections/truncations replace old content immediately.
      if (!appended || clock.now() - publishedAt >= interval) { flush(); return }
      if (timer !== null) return
      const scheduledGeneration = generation
      timer = clock.schedule(() => {
        if (disposed || scheduledGeneration !== generation) return
        timer = null
        flush()
      }, Math.max(0, interval - (clock.now() - publishedAt)))
    },
    setVisible(value: boolean): void {
      if (disposed) return
      visible = value
      if (value) flush()
      else cancel()
    },
    dispose(): void {
      disposed = true
      cancel()
      latest = shown = ''
    },
  }
}

/** Count GFM cells, where escaped pipes are literal even inside inline code. */
function cells(line: string): string[] {
  const result: string[] = []
  let cell = ''
  let escaped = false
  for (const character of line.trim()) {
    if (character === '|' && !escaped) { result.push(cell.trim()); cell = ''; continue }
    cell += character
    escaped = character === '\\' && !escaped
  }
  result.push(cell.trim())
  if (result[0] === '') result.shift()
  if (result.at(-1) === '') result.pop()
  return result
}

function hasTablePipe(line: string): boolean {
  if (/^(?: {4}|\t)/.test(line)) return false
  let codeRun = 0
  for (let index = 0; index < line.length; index++) {
    if (line[index] === '\\') { index++; continue }
    if (line[index] === '`') {
      let end = index + 1
      while (line[end] === '`') end++
      const length = end - index
      if (codeRun === 0) codeRun = length
      else if (codeRun === length) codeRun = 0
      index = end - 1
    } else if (line[index] === '|' && codeRun === 0) {
      // Bare shell/logical operators in prose are not pending table headers.
      if (line.trimStart().startsWith('|') || (line[index - 1] !== '|' && line[index + 1] !== '|')) return true
    }
  }
  return false
}

/** GFM needs a header AND a delimiter row before it can recognize a table.
 * Hold only that ambiguous trailing line/pair, never the response. Code fences,
 * indented code and escaped pipes must remain literal. No synthetic table data. */
function holdTableTail(text: string): string {
  const lines = text.split('\n')
  let blockStart = lines.length - 1
  while (blockStart > 0 && lines[blockStart - 1]!.trim() !== '') blockStart--
  const offset = lines.slice(0, blockStart).join('\n').length + (blockStart > 0 ? 1 : 0)
  const block = lines.slice(blockStart)
  // Once a real table has started, GFM can render each partial body row itself.
  for (let index = 1; index < block.length; index++) {
    const header = block[index - 1]!, delimiter = cells(block[index]!)
    if (hasTablePipe(header) && delimiter.length > 0 && delimiter.length === cells(header).length && delimiter.every(cell => /^:?-+:?$/.test(cell))) return text
  }
  const last = block.at(-1) ?? ''
  const previous = block.at(-2) ?? ''
  let held = 0
  // A pipe inside an ordinary prose line is ambiguous literal text. Only
  // pipe-led headers are held; pipe-less GFM tables format once recognized.
  const pendingHeader = (line: string): boolean => /^ {0,3}\|/.test(line)
  if (pendingHeader(previous) && /^ {0,3}[:|\-\s]*$/.test(last)) held = previous.length + 1 + last.length
  else if (pendingHeader(last)) held = last.length
  if (held === 0) return text
  const start = text.length - held
  if (isWithinCodeBlock(text, Math.max(offset, start))) return text
  return text.slice(0, start)
}

/** Only syntax lookahead needs the complete bounded preview. Completed block
 * repairs are cached separately so new tokens do not rescan old Markdown. */
export function streamingMarkdownSource(text: string): string {
  return holdTableTail(boundedVelosText(text, VELOS_TEXT_PREVIEW))
}

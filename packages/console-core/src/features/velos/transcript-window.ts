import { VELOS_MESSAGES_PER_PAGE, VELOS_PAGE_BYTES, type ListVelosMessagesResponse, type VelosMessage, type VelosTurnSummary } from '@corevelos/contract'

export const TRANSCRIPT_WINDOW_PAGES = 3
export const TRANSCRIPT_EDGE_PX = 240
export type HistoryDirection = 'older' | 'newer'
export type HistoryCursor = { beforeSeq: number } | { afterSeq: number }
type Page = ListVelosMessagesResponse
export interface TranscriptWindowState {
  pages: readonly Page[]
  latest: Page | undefined
  pending: HistoryDirection | null
  error: { direction: HistoryDirection; message: string } | null
  following: boolean
  scrollRequest: number
}

function validatePage(page: Page): void {
  if (page.messages.length + (page.context ? 1 : 0) > VELOS_MESSAGES_PER_PAGE
    || new TextEncoder().encode(JSON.stringify(page)).byteLength > VELOS_PAGE_BYTES) throw new Error('Conversation history exceeded its display limit.')
}
const lastSeq = (page?: Page): number => page?.messages.at(-1)?.seq ?? 0
const livePage = (state: Pick<TranscriptWindowState, 'pages' | 'latest'>): Page | undefined =>
  lastSeq(state.pages.at(-1)) > lastSeq(state.latest) ? state.pages.at(-1) : state.latest

/** Only the current contiguous window is retained. Context prompts are deduped
 * against actual rows; fresh summaries may settle work without loading its body. */
export function transcriptWindowView(state: Pick<TranscriptWindowState, 'pages' | 'latest'>) {
  const messages = new Map<string, VelosMessage>()
  const turns = new Map<string, VelosTurnSummary>()
  for (const page of state.pages) {
    if (page.context && !messages.has(page.context.opencodeMessageId)) messages.set(page.context.opencodeMessageId, page.context)
    for (const message of page.messages) messages.set(message.opencodeMessageId, message)
    for (const turn of page.turns ?? []) turns.set(turn.requestMessageId, turn)
  }
  for (const turn of state.latest?.turns ?? []) if (turns.has(turn.requestMessageId)) turns.set(turn.requestMessageId, turn)
  const end = state.pages.at(-1)
  const newerThan = end?.page?.newerThan ?? (lastSeq(end) < lastSeq(state.latest) ? lastSeq(end) || null : null)
  return {
    messages: [...messages.values()].sort((a, b) => a.seq - b.seq), turns: [...turns.values()],
    olderThan: state.pages[0]?.page?.olderThan ?? null,
    newerThan, atLive: state.pages.length > 0 && newerThan === null,
  }
}

/** User scroll intent consumes at most one boundary read. Geometry changes from
 * measuring/prepending alone must never walk the whole transcript. */
export function transcriptScrollEdge(direction: HistoryDirection, geometry: { top: number; height: number; viewport: number }): HistoryDirection | null {
  return direction === 'older' ? geometry.top <= TRANSCRIPT_EDGE_PX ? 'older' : null
    : geometry.height - geometry.viewport - geometry.top <= TRANSCRIPT_EDGE_PX ? 'newer' : null
}

export function pruneTranscriptMeasurements<K>(measurements: Map<K, number>, retained: ReadonlySet<K>): void {
  for (const key of measurements.keys()) if (!retained.has(key)) measurements.delete(key)
}

/** One cancellable read and at most three compact responses, with no historical
 * Query cache or ever-growing cursor list. The live-tail Query remains separate. */
export function createTranscriptWindow(read: (cursor: HistoryCursor, signal: AbortSignal) => Promise<Page>, initial?: Page) {
  if (initial) validatePage(initial)
  let state: TranscriptWindowState = { pages: initial ? [initial] : [], latest: initial, pending: null, error: null, following: true, scrollRequest: 0 }
  let generation = 0, invalidated = false
  let pending: AbortController | undefined
  const listeners = new Set<() => void>()
  const publish = (next: TranscriptWindowState): void => { state = next; for (const listener of listeners) listener() }
  const cancel = (): void => {
    generation++; pending?.abort(); pending = undefined
    if (state.pending) publish({ ...state, pending: null })
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    cancel,
    invalidate() { cancel(); invalidated = true; publish({ pages: [], latest: undefined, pending: null, error: null, following: true, scrollRequest: state.scrollRequest }) },
    updateLatest(latest: Page | undefined) {
      if (invalidated || !latest || state.latest === latest) return
      validatePage(latest)
      const next = { ...state, latest }
      publish({ ...next, pages: state.following || state.pages.length === 0 ? [livePage(next)!] : state.pages })
    },
    setFollowing(following: boolean) {
      if (invalidated || state.following === following || (following && transcriptWindowView(state).newerThan !== null)) return
      publish({ ...state, following, pages: following && livePage(state) ? [livePage(state)!] : state.pages })
    },
    returnToLive() {
      if (invalidated) return
      cancel()
      const page = livePage(state)
      publish({ ...state, pages: page ? [page] : [], following: true, error: null, scrollRequest: state.scrollRequest + 1 })
    },
    async load(direction: HistoryDirection): Promise<void> {
      if (invalidated || pending) return
      const view = transcriptWindowView(state)
      const cursor = direction === 'older' ? view.olderThan : view.newerThan
      if (cursor === null) return
      const controller = new AbortController(), current = ++generation
      pending = controller
      publish({ ...state, pending: direction, following: false, error: null })
      try {
        const page = await read(direction === 'older' ? { beforeSeq: cursor } : { afterSeq: cursor }, controller.signal)
        if (controller.signal.aborted || current !== generation) return
        validatePage(page)
        if (!page.messages.length || page.messages.some(message => direction === 'older' ? message.seq >= cursor : message.seq <= cursor)) throw new Error('Could not load more messages. Please try again.')
        const pages = direction === 'older' ? [page, ...state.pages].slice(0, TRANSCRIPT_WINDOW_PAGES) : [...state.pages, page].slice(-TRANSCRIPT_WINDOW_PAGES)
        publish({ ...state, pages, pending: null })
      } catch (error) {
        if (!controller.signal.aborted && current === generation) publish({ ...state, pending: null, error: { direction, message: error instanceof Error ? error.message : 'Could not load more messages. Please try again.' } })
      } finally { if (pending === controller) pending = undefined }
    },
  }
}

export interface TranscriptScroll {
  older: boolean
  newer: boolean
  following: boolean
  pending: TranscriptWindowState['pending']
  error: TranscriptWindowState['error']
  scrollRequest: number
  load: (direction: HistoryDirection) => Promise<void>
  setFollowing: (following: boolean) => void
  returnToLive: () => void
}

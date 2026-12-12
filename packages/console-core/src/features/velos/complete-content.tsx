import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { hashKey, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { VELOS_TEXT_PREVIEW } from '@corevelos/contract'
import { api } from '../../lib/api/core-endpoints'
import { ContentVisibility } from './content-visibility'
import { CONTENT_OVERSCAN, CONTENT_RANGE_PAGES, INLINE_ANSWER_CHARS, INLINE_OUTPUT_CHARS, contentRange, contentSections, createContentBudget, createContentReadPool, estimateContentHeight, loadCompleteContent, validateContentPage, visibleContentWindow, type ContentPage, type ReaderPosition } from './content-reader'

export interface ContentAddress { conversationId: string; messageId: string; partId?: string; partOffset: number; field: 'text' | 'output' }
type Render = (text: string) => ReactNode
const key = (address: ContentAddress) => ['velos', 'content', address.conversationId, address.messageId, address.partId ?? address.partOffset, address.field]
const reads = createContentReadPool()
const load = (address: ContentAddress, offset: number, signal: AbortSignal) => reads.run(signal, () => api.getVelosContent(address.conversationId, address.messageId, { partOffset: address.partOffset, partId: address.partId, field: address.field, offset }, signal))
const budgets = new WeakMap<QueryClient, ReturnType<typeof createContentBudget>>()
export function contentBudget(client: QueryClient) {
  let budget = budgets.get(client)
  if (!budget) {
    budget = createContentBudget()
    const leases = budget
    client.getQueryCache().subscribe(event => { if (event.type === 'removed') leases.release(event.query.queryHash) })
    budgets.set(client, budget)
  }
  return budget
}

const CompleteMarkdown = memo(function CompleteMarkdown({ text, render }: { text: string; render: Render }) {
  const sections = useMemo(() => contentSections(text), [text])
  return <div className="space-y-2">
    {sections.map((section, index) => <ContentVisibility key={index} initial={index === 0} estimate={estimateContentHeight(section)}>{render(section)}</ContentVisibility>)}
  </div>
})

function Window({ address, revision, offset, seed }: { address: ContentAddress; revision: string; offset: number; seed?: ContentPage }) {
  const query = useQuery({
    queryKey: [...key(address), 'window', revision, offset],
    queryFn: async ({ signal }) => { const page = await load(address, offset, signal); validateContentPage(page, offset); return page },
    initialData: seed, gcTime: 0, staleTime: Infinity, retry: 1,
  })
  if (query.error) return <p className="p-3 text-xs text-state-error">Could not load this text. <button className="underline" type="button" onClick={() => void query.refetch()}>Try again</button></p>
  return query.data ? <pre className="whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed text-text-secondary">{visibleContentWindow(query.data)}</pre>
    : <p role="status" className="p-3 text-xs text-text-muted" style={{ minHeight: 1_800 }}>Loading…</p>
}

function ContentRange({ address, revision, first, position, start, scroll, rebase }: { address: ContentAddress; revision: string; first: ContentPage; position: RefObject<ReaderPosition>; start: number; scroll: RefObject<HTMLDivElement | null>; rebase: (start: number) => void }) {
  const count = Math.min(CONTENT_RANGE_PAGES, Math.ceil(first.totalChars / VELOS_TEXT_PREVIEW) - start)
  const initialOffset = useRef(Math.max(0, (position.current.page - start) * 1_800 + position.current.within)).current
  const virtualizer = useVirtualizer({
    count, getScrollElement: () => scroll.current, getItemKey: useCallback(index => start + index, [start]),
    estimateSize: index => start + index === position.current.page ? position.current.size ?? 1_800 : 1_800, overscan: CONTENT_OVERSCAN,
    initialOffset,
    useAnimationFrameWithResizeObserver: true,
  })
  useLayoutEffect(() => {
    const node = scroll.current!
    virtualizer.scrollToOffset(initialOffset)
    const update = () => {
      const anchor = virtualizer.getVirtualItems().find(row => row.end > node.scrollTop)
      if (!anchor) return
      const page = start + anchor.index
      position.current = { page, within: Math.max(0, node.scrollTop - anchor.start), size: anchor.size }
      if (anchor.index < 4 || anchor.index >= count - 4) {
        const next = contentRange(first.totalChars, page)
        if (next.start !== start) rebase(next.start)
      }
    }
    node.addEventListener('scroll', update, { passive: true })
    return () => node.removeEventListener('scroll', update)
  }, [virtualizer, initialOffset, start, count, first.totalChars, position, scroll, rebase])
  return <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map(row => <div key={row.key} data-index={row.index} ref={virtualizer.measureElement} className="absolute left-0 top-0 w-full" style={{ transform: `translateY(${row.start}px)` }}>
        <Window address={address} revision={revision} offset={(start + row.index) * VELOS_TEXT_PREVIEW} seed={start + row.index === 0 ? first : undefined} />
      </div>)}
  </div>
}

/** Extremely large documents/logs stay readable by scrolling, with at most
 * viewport + overscan windows in Query/DOM. This view preserves literal text. */
function ScrollingContent({ address, revision, first, position }: { address: ContentAddress; revision: string; first: ContentPage; position: RefObject<ReaderPosition> }) {
  const scroll = useRef<HTMLDivElement>(null)
  const [start, rebase] = useState(() => contentRange(first.totalChars, position.current.page).start)
  return <div ref={scroll} data-velos-scrollport tabIndex={0} role="region" aria-label={address.field === 'output' ? 'Complete tool output' : 'Complete response'} className="h-[28rem] max-h-[70vh] overflow-auto overscroll-contain rounded-md bg-surface-sunken ring-1 ring-border-subtle ring-inset [overflow-anchor:none]">
    <ContentRange key={start} address={address} revision={revision} first={first} position={position} start={start} scroll={scroll} rebase={rebase} />
  </div>
}

function LoadedContent({ address, revision, preview, render, height, position }: { address: ContentAddress; revision: string; preview: ReactNode; render: Render; height: number; position: RefObject<ReaderPosition> }) {
  const client = useQueryClient()
  const queryKey = [...key(address), 'complete', revision]
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const budget = contentBudget(client), hash = client.getQueryCache().find({ queryKey, exact: true })?.queryHash ?? hashKey(queryKey)
      try {
        return await loadCompleteContent((offset, readSignal) => load(address, offset, readSignal), signal, address.field === 'output' ? INLINE_OUTPUT_CHARS : INLINE_ANSWER_CHARS, size => budget.reserve(hash, size))
      } catch (error) { budget.release(hash); throw error }
    },
    gcTime: 0, staleTime: Infinity, retry: 1,
  })
  if (!query.data) return <div style={{ minHeight: height || undefined }}>{preview}<p role={query.error ? 'alert' : 'status'} className="mt-2 text-xs text-text-muted">
    {query.error ? <>Could not load the rest. <button type="button" className="text-text-link underline" onClick={() => void query.refetch()}>Try again</button></> : 'Loading the rest…'}
  </p></div>
  if (query.data.kind === 'scroll') return <ScrollingContent address={address} revision={revision} first={query.data.first} position={position} />
  return address.field === 'text' ? <CompleteMarkdown text={query.data.text} render={render} /> : render(query.data.text)
}

/** Transport pagination stays private. No content fetch while streaming or
 * while its message/disclosure is offscreen; navigation aborts all reads. */
export function CompleteContent({ address, revision, streaming, preview, render }: { address: ContentAddress; revision: string; streaming: boolean; preview: ReactNode; render: Render }) {
  const position = useRef<ReaderPosition>({ page: 0, within: 0 })
  if (streaming) return preview
  return <ContentVisibility fallback={preview}>
    {height => <LoadedContent key={`${address.partId ?? address.partOffset}:${revision}`} address={address} revision={revision} preview={preview} render={render} height={height} position={position} />}
  </ContentVisibility>
}

import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Spinner } from '../../components/ui/spinner'
import { MessageBubble } from './message-bubble'
import type { DisplayMessage } from './display'
import { WorkSummary } from './work-summary'
import { createEntranceTracker } from './reveal'
import { pruneTranscriptMeasurements, transcriptScrollEdge, type HistoryDirection, type TranscriptScroll } from './transcript-window'

/** A moving data window and keyed end anchoring preserve the visible message
 * while old rows are prepended or opposite-edge rows are released. */
export function VirtualTranscript({ messages, conversationId, history, onReturnToLive, label = 'Conversation messages', children }: {
  messages: DisplayMessage[]; conversationId: string; history?: TranscriptScroll; onReturnToLive?: () => void; label?: string; children: ReactNode
}) {
  const [entrances] = useState(() => createEntranceTracker(messages.map(message => message.id)))
  const scroll = useRef<HTMLDivElement>(null)
  const positioned = useRef(false)
  const intent = useRef<HistoryDirection | 'either' | null>(null)
  const lastOffset = useRef(0)
  const touchY = useRef<number | undefined>(undefined)
  const [following, setFollowing] = useState(true)
  const [expandedWork, setExpandedWork] = useState<Set<string>>(() => new Set())
  const [expandedPrompts, setExpandedPrompts] = useState<Set<string>>(() => new Set())
  const hadPendingQuestion = useRef(false)
  const atLive = !history?.newer
  const follow = atLive && (history?.following ?? following)
  // The last key must change with the actual tail, including a same-size slide.
  // A permanent sentinel at both edges would hide those shifts from anchoring.
  const statusKey = `turn-status:${messages.at(-1)?.id ?? 'empty'}`
  const rowKeys = useMemo(() => new Set([...messages.map(message => message.id), statusKey]), [messages, statusKey])
  const toggleWork = (id: string): void => setExpandedWork(previous => {
    const next = new Set(previous)
    if (next.has(id)) next.delete(id)
    else { next.add(id); if (next.size > 128) next.delete(next.values().next().value!) }
    return next
  })
  const togglePrompt = useCallback((id: string): void => {
    setExpandedPrompts(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else { next.add(id); if (next.size > 128) next.delete(next.values().next().value!) }
      return next
    })
  }, [])
  const virtualizer = useVirtualizer({
    count: messages.length + 1,
    getScrollElement: () => scroll.current,
    getItemKey: useCallback((index: number) => messages[index]?.id ?? statusKey, [messages, statusKey]),
    estimateSize: () => 160,
    overscan: 3,
    paddingStart: 24, paddingEnd: 12,
    anchorTo: 'end', followOnAppend: follow, scrollEndThreshold: 80,
    useAnimationFrameWithResizeObserver: true,
  })
  useLayoutEffect(() => {
    pruneTranscriptMeasurements(virtualizer.itemSizeCache, rowKeys)
    setExpandedWork(previous => [...previous].every(key => rowKeys.has(key)) ? previous : new Set([...previous].filter(key => rowKeys.has(key))))
    const hasPending = rowKeys.has('pending-question')
    const latestUser = messages.findLast(message => message.role === 'user' && message.id !== 'pending-question')
    setExpandedPrompts(previous => {
      let next: Set<string> | null = null
      if (hadPendingQuestion.current && !hasPending && previous.has('pending-question') && latestUser) {
        next = new Set(previous)
        next.delete('pending-question')
        next.add(latestUser.id)
      }
      const source = next ?? previous
      if ([...source].every(key => rowKeys.has(key))) return source
      return new Set([...source].filter(key => rowKeys.has(key)))
    })
    hadPendingQuestion.current = hasPending
  }, [virtualizer, rowKeys, messages])
  useLayoutEffect(() => {
    if (messages.length === 0 || (positioned.current && !follow)) return
    positioned.current = true
    virtualizer.scrollToEnd()
  }, [messages.length, virtualizer, follow])
  useLayoutEffect(() => {
    if (!history?.scrollRequest) return
    intent.current = null
    virtualizer.scrollToEnd()
    setFollowing(true)
  }, [history?.scrollRequest, virtualizer])

  const loadNearEdge = (direction: HistoryDirection, node: HTMLDivElement): void => {
    if (!history || history.pending || !(direction === 'older' ? history.older : history.newer)) return
    if (!transcriptScrollEdge(direction, { top: node.scrollTop, height: node.scrollHeight, viewport: node.clientHeight })) return
    intent.current = null
    void history.load(direction)
  }
  const ownsEvent = (target: EventTarget | null, node: HTMLDivElement): boolean => target instanceof Element && target.closest('[data-velos-scrollport]') === node
  const edge = (direction: HistoryDirection) => history?.pending === direction || history?.error?.direction === direction ? <div className={`absolute ${direction === 'older' ? 'top-1' : 'bottom-1'} left-1/2 z-10 -translate-x-1/2 rounded-md bg-surface-base px-3 py-1 text-xs text-text-muted`}>
    {history.pending === direction ? <Spinner label="Loading messages" className="size-3 motion-reduce:animate-none" /> : <span role="alert">Could not load messages. <button type="button" className="underline" onClick={() => void history.load(direction)}>Try again</button></span>}
  </div> : null
  return <div className="relative min-h-0 flex-1">
    {edge('older')}
    <div ref={scroll} data-velos-scrollport role="region" aria-label={label} tabIndex={0} className="h-full overflow-y-auto overscroll-contain [overflow-anchor:none]"
      onWheel={event => {
        if (event.ctrlKey || !event.deltaY || !ownsEvent(event.target, event.currentTarget)) return
        const direction = event.deltaY < 0 ? 'older' : 'newer'
        intent.current = direction
        loadNearEdge(direction, event.currentTarget)
      }}
      onTouchStart={event => { if (ownsEvent(event.target, event.currentTarget)) touchY.current = event.touches[0]?.clientY }}
      onTouchMove={event => {
        if (!ownsEvent(event.target, event.currentTarget)) return
        const y = event.touches[0]?.clientY, previous = touchY.current
        touchY.current = y
        if (y === undefined || previous === undefined || y === previous) return
        const direction = y > previous ? 'older' : 'newer'
        intent.current = direction
        loadNearEdge(direction, event.currentTarget)
      }}
      onPointerDown={event => { if (event.target === event.currentTarget) intent.current = 'either' }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        const direction = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey) ? 'older' : ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) ? 'newer' : null
        if (direction) { intent.current = direction; loadNearEdge(direction, event.currentTarget) }
      }}
      onScroll={event => {
        const node = event.currentTarget, offset = node.scrollTop
        const end = atLive && virtualizer.isAtEnd()
        setFollowing(end); history?.setFollowing(end)
        const direction = intent.current === 'either' ? offset < lastOffset.current ? 'older' : 'newer' : intent.current
        lastOffset.current = offset
        if (direction) loadNearEdge(direction, node)
      }}>
      <div className="relative mx-auto max-w-3xl" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(row => <div key={row.key} data-index={row.index} ref={virtualizer.measureElement} className="absolute left-0 top-0 w-full px-5 pb-6" style={{ transform: `translateY(${row.start}px)` }}>
          {messages[row.index]?.work ? <WorkSummary work={messages[row.index]!.work!} conversationId={conversationId} open={expandedWork.has(messages[row.index]!.id)} onToggle={() => toggleWork(messages[row.index]!.id)} /> : messages[row.index] ? <MessageBubble key={messages[row.index]!.mode ?? 'full'} message={messages[row.index]!} conversationId={conversationId} claimEntrance={entrances.claim} {...(messages[row.index]!.role === 'user' ? { promptExpanded: expandedPrompts.has(messages[row.index]!.id), onTogglePrompt: () => togglePrompt(messages[row.index]!.id) } : {})} /> : <div className="space-y-4">{children}</div>}
        </div>)}
      </div>
    </div>
    {edge('newer')}
    {!follow ? <button type="button" aria-label="Scroll to bottom" title="Scroll to bottom" className="absolute bottom-3 right-4 flex size-8 items-center justify-center rounded-md border border-border-default bg-surface-raised text-text-secondary shadow-sm" onClick={() => {
      intent.current = null
      if (history) history.returnToLive()
      else { virtualizer.scrollToEnd(); setFollowing(true) }
      onReturnToLive?.()
    }}><ArrowDown aria-hidden className="size-4" /></button> : null}
  </div>
}

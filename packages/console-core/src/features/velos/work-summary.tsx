import { useId } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { api } from '../../lib/api/core-endpoints'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { cn } from '../../lib/utils'
import type { VelosPart } from './store'
import type { DisplayMessage, VelosWorkGroup } from './display'
import { workActivityMessages, workedDurationLabel } from './work-groups'
import { useTranscriptWindow } from './use-transcript-window'
import { VirtualTranscript } from './virtual-transcript'
import { MessageBubble } from './message-bubble'

const noEntrance = () => false

/** Mounted only while expanded, so closing releases paged content and queries. */
function WorkActivity({ work, conversationId }: { work: VelosWorkGroup; conversationId: string }) {
  const query = useQuery({
    queryKey: [...queryKeys.velos.messages(conversationId), 'work', work.requestMessageId, work.finalMessageId],
    queryFn: ({ signal }) => api.listVelosMessages(conversationId, signal, { requestMessageId: work.requestMessageId }),
    enabled: work.persisted, gcTime: 0, staleTime: Infinity, retry: false,
  })
  const history = useTranscriptWindow(conversationId, query.data, work.requestMessageId)
  const messages: DisplayMessage[] = query.data ? history.messages.filter(message => message.role === 'assistant').map(message => ({
    id: message.opencodeMessageId, role: message.role, parts: message.parts as VelosPart[], info: message.info, presentation: message.presentation,
  })) : work.messages
  const activity = workActivityMessages(messages, work.finalMessageId, work.outcome === 'stopped')
  const needsViewport = history.scroll.older || history.scroll.newer || activity.length > 4
  return <div className="space-y-3">
    {query.isFetching ? <p role="status" className="text-xs text-text-muted">Loading activity…</p> : null}
    {query.error ? <p role="alert" className="text-xs text-state-error">Could not load saved activity. <button type="button" className="underline" onClick={() => void query.refetch()}>Try again</button></p> : null}
    {needsViewport ? <div className="flex h-[28rem] max-h-[65vh] min-h-0 flex-col"><VirtualTranscript messages={activity} conversationId={conversationId} history={history.scroll} label="Work details">{null}</VirtualTranscript></div>
      : activity.map(message => <MessageBubble key={message.id} message={message} conversationId={conversationId} claimEntrance={noEntrance} />)}
  </div>
}

export function WorkSummary({ work, conversationId, open, onToggle }: { work: VelosWorkGroup; conversationId: string; open: boolean; onToggle: () => void }) {
  const contentId = useId()
  return <div className="min-w-0">
    <button type="button" aria-expanded={open} aria-controls={contentId} onClick={onToggle} className="flex w-full min-w-0 items-center gap-1.5 py-0.5 text-left font-sans text-xs leading-5 text-text-muted transition hover:text-text-secondary">
      <ChevronRight aria-hidden className={cn('size-3 shrink-0 text-text-faint transition-transform', open && 'rotate-90')} />
      <span>{workedDurationLabel(work.durationMs)}</span>
      {work.outcome !== 'completed' ? <span className={cn('ml-auto pl-2', work.outcome === 'failed' ? 'text-state-error' : 'text-text-faint')}>{work.outcome === 'failed' ? 'Failed' : 'Stopped'}</span> : null}
    </button>
    <div id={contentId} hidden={!open} className="mt-2 border-l border-border-subtle pl-3">{open ? <WorkActivity work={work} conversationId={conversationId} /> : null}</div>
  </div>
}

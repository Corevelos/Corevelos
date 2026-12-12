import { memo, useCallback, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { DisplayMessage } from './display'
import { api } from '../../lib/api/core-endpoints'
import { MessagePart } from './message-parts'
import type { VelosPart } from './store'
import { promptPreview } from './visibility'
import { displayMessageParts, initialWorkPartOffset, messagePartNavigation } from './work-groups'
import { canCopyVelosAnswer } from './copy-answer'
import { AnswerCopyButton } from './answer-copy-button'

/** Stable rows let React skip completed prose and collapsed tools on token updates. */
export const MessageBubble = memo(function MessageBubble({
  message,
  conversationId,
  claimEntrance,
  promptExpanded: controlledPromptExpanded,
  onTogglePrompt,
}: {
  message: DisplayMessage
  conversationId: string
  claimEntrance: (id: string) => boolean
  promptExpanded?: boolean
  onTogglePrompt?: () => void
}) {
  const initialOffset = initialWorkPartOffset(message)
  const [partOffset, setPartOffset] = useState<number | null>(initialOffset)
  const [localPromptExpanded, setLocalPromptExpanded] = useState(false)
  const promptExpanded = controlledPromptExpanded ?? localPromptExpanded
  const togglePrompt = onTogglePrompt ?? (() => setLocalPromptExpanded(value => !value))
  const page = useQuery({
    queryKey: ['velos', 'parts', conversationId, message.id, partOffset],
    queryFn: ({ signal }) => api.getVelosMessage(conversationId, message.id, partOffset ?? 0, signal),
    enabled: partOffset !== null, gcTime: 0, staleTime: Infinity,
  })
  const parts = (page.data?.parts as VelosPart[] | undefined) ?? message.parts
  const presentation = page.data?.presentation ?? message.presentation
  const isUser = message.role === 'user'
  const navigation = messagePartNavigation(message, presentation)
  const enter = useCallback((node: HTMLDivElement | null) => {
    if (node && message.entrance && claimEntrance(message.id)) node.classList.add('animate-velos-reveal')
  }, [message.id, message.entrance, claimEntrance])
  const visible = useMemo(() => displayMessageParts(message, parts, presentation), [parts, presentation, message.mode])
  const summary = useMemo(() => isUser ? promptPreview(visible) : null, [isUser, visible])
  if (visible.length === 0 && !message.streaming && !presentation?.totalParts) return null
  return <div ref={enter} className={isUser ? 'flex justify-end' : 'min-w-0'}>
    <div className={isUser ? 'max-w-[80%] rounded-2xl rounded-tr-sm bg-surface-raised px-3.5 py-2 text-sm text-text-primary' : 'min-w-0 text-sm'}>
      <div className="space-y-2">
        {(isUser && !promptExpanded ? summary!.parts : visible).map((part, index) => <MessagePart key={part.id ?? index} part={part} streaming={message.streaming} interrupted={message.interrupted} conversationId={conversationId} messageId={message.id} />)}
        {isUser && (summary?.expandable || (presentation && presentation.totalParts > parts.length)) ? <button type="button" aria-expanded={promptExpanded} className="text-xs font-medium text-text-link hover:underline" onClick={togglePrompt}>{promptExpanded ? 'Show less' : 'Show full prompt'}</button> : null}
        {(!isUser || promptExpanded) && presentation && (navigation.previous !== null || navigation.next !== null || partOffset !== initialOffset) ? <div className="flex gap-3 text-xs text-text-link">
          <button type="button" disabled={navigation.previous === null || page.isFetching} onClick={() => setPartOffset(navigation.previous)}>{isUser || message.mode === 'answer' ? 'Previous section' : 'Earlier activity'}</button>
          <button type="button" disabled={navigation.next === null || page.isFetching} onClick={() => setPartOffset(navigation.next)}>{isUser || message.mode === 'answer' ? 'Next section' : 'Later activity'}</button>
          {partOffset !== initialOffset ? <button type="button" onClick={() => setPartOffset(initialOffset)}>{isUser ? 'Start of prompt' : message.mode === 'answer' ? 'Latest section' : 'Latest activity'}</button> : null}
        </div> : null}
        {page.isFetching ? <p role="status" className="text-xs text-text-muted">Loading…</p> : null}
        {page.error ? <p className="text-xs text-state-error">Could not load activity. Try again.</p> : null}
      </div>
      {canCopyVelosAnswer(message) ? <AnswerCopyButton message={message} conversationId={conversationId} /> : null}
    </div>
  </div>
}, (previous, next) => previous.conversationId === next.conversationId
  && previous.claimEntrance === next.claimEntrance
  && previous.promptExpanded === next.promptExpanded
  && previous.onTogglePrompt === next.onTogglePrompt
  && previous.message.id === next.message.id
  && previous.message.role === next.message.role
  && previous.message.mode === next.message.mode
  && previous.message.streaming === next.message.streaming
  && previous.message.entrance === next.message.entrance
  && previous.message.interrupted === next.message.interrupted
  && previous.message.info === next.message.info
  && previous.message.presentation === next.message.presentation
  && previous.message.parts.length === next.message.parts.length
  && previous.message.parts.every((part, index) => part === next.message.parts[index]))

import { useCallback } from 'react'
import { CopyButton } from '../../components/ui/copy-button'
import { coreApi as api } from '../../lib/api/core-endpoints'
import type { DisplayMessage } from './display'
import { loadVelosAnswerText } from './copy-answer'

export function AnswerCopyButton({ message, conversationId }: { message: DisplayMessage; conversationId: string }) {
  const load = useCallback((signal: AbortSignal) => loadVelosAnswerText(message, {
    message: (offset, signal) => api.getVelosMessage(conversationId, message.id, offset, signal),
    content: (part, offset, signal) => api.getVelosContent(conversationId, message.id, { ...part, field: 'text', offset }, signal),
  }, AbortSignal.any([signal, AbortSignal.timeout(120_000)])), [conversationId, message])
  return <div className="mt-2 flex items-center">
    <CopyButton value={load} label="response" className="text-text-faint" />
  </div>
}

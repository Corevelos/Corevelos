import { useConsoleNavigate } from '../runtime/console-link'
import { z } from 'zod'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import { VelosChat } from '../features/velos/velos-chat'
import { createWorkspaceEntryController, type WorkspaceEntryState } from '../features/velos/workspace-entry'
import { api } from '../lib/api/core-endpoints'
import { queryKeys } from '../lib/api/core-keys'
import { useConsoleSessionStore } from '../runtime/session-bridge'

/**
 * Velos AI — the agent chat. The selected conversation lives in the `?c=` search
 * param so a conversation is deep-linkable and survives a reload, the same
 * convention the keys and schedules pages use for their selection.
 */
export const VelosSearchSchema = z.object({ c: z.string().min(1).max(80).optional() })

export function VelosAiPage({ c }: { c?: string }) {
  const navigate = useConsoleNavigate()
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate
  const cache = useQueryClient()
  const scope = useConsoleSessionStore((state) => JSON.stringify([state.userId ?? '', state.organizationId ?? null]))
  const [controller] = useState(() => createWorkspaceEntryController(api))
  const [entry, setEntry] = useState<WorkspaceEntryState>({ binding: { scope, conversationId: c ?? null }, status: 'loading' })
  const [retry, setRetry] = useState(0)
  const handoff = useRef<{ scope: string; id: string } | null>(null)
  const navigationGeneration = useRef(0)

  useEffect(() => {
    navigationGeneration.current++
    // A successful default entry already authorized and remembered this ID.
    // Consume the handoff once when writing it into the URL, without a flicker
    // or second selection request. Later explicit navigations revalidate.
    if (handoff.current?.scope === scope && handoff.current.id === c) { handoff.current = null; return }
    return controller.open({ scope, conversationId: c ?? null }, (next, signal) => {
      if (next.status === 'ready') {
        cache.setQueryData(queryKeys.velos.conversation(next.conversation.id), next.conversation)
        if (c === undefined) {
          handoff.current = { scope, id: next.conversation.id }
          void navigateRef.current({ search: previous => ({ ...previous, c: next.conversation.id }), replace: true }).catch(() => {
            if (!signal.aborted) setEntry({ binding: next.binding, status: 'error', message: 'Could not update the conversation link. Please try again.' })
          })
        }
      }
      setEntry(next)
    })
  }, [c, scope, retry, controller, cache])

  const select = useCallback((id: string | null): void => {
    if (id === (c ?? null)) return
    controller.cancel()
    handoff.current = null
    const generation = ++navigationGeneration.current
    void navigateRef.current({ search: previous => ({ ...previous, c: id ?? undefined }), replace: true }).catch(() => {
      if (generation === navigationGeneration.current) setEntry({ binding: { scope, conversationId: c ?? null }, status: 'error', message: 'Could not open the conversation link. Please try again.' })
    })
  }, [c, scope, controller])
  const matches = entry.binding.scope === scope && entry.binding.conversationId === (c ?? null)
  const ready = entry.status === 'ready' && entry.binding.scope === scope && (c === undefined ? entry.binding.conversationId === null : entry.conversation.id === c)
  const entryState = { pending: !ready && (!matches || entry.status === 'loading'), error: matches && entry.status === 'error' ? entry.message : undefined, retry: () => { handoff.current = null; setRetry(value => value + 1) } }

  return (
    <div className="h-full min-h-0">
      <VelosChat conversationId={ready ? entry.conversation.id : null} onSelect={select} entryState={entryState} />
    </div>
  )
}

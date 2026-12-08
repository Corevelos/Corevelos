import { useEffect, useRef } from 'react'
import { apiStream } from '../../lib/api/client'
import { useVelosStore } from './store'
import { consumeVelosStream } from './reconnect'
import { createVelosEventBatch } from './batch'

export function useVelosEventStream(
  conversationId: string | null,
  conversationState: string | null | undefined,
  onIdle: () => void,
): void {
  const onIdleRef = useRef(onIdle)
  onIdleRef.current = onIdle
  const enabled = conversationState === 'active'
  useEffect(() => {
    if (conversationId === null || !enabled) return
    const controller = new AbortController()
    const epoch = useVelosStore.getState().epoch
    const current = (): boolean => !controller.signal.aborted && epoch === useVelosStore.getState().epoch
    const refresh = (): void => { if (current()) onIdleRef.current() }
    const batch = createVelosEventBatch(conversationId, refresh)
    const unsubscribe = useVelosStore.subscribe(state => {
      if (state.epoch !== epoch) { controller.abort(); batch.dispose() }
    })
    void consumeVelosStream({
      signal: controller.signal,
      connect: signal => apiStream({ path: `/velos/conversations/${encodeURIComponent(conversationId)}/events`, query: { view: 'compact' }, signal }),
      handle: event => { if (current()) batch.handle(event) },
      reconnecting: value => { if (!current()) return; if (value) batch.flush(); useVelosStore.getState().setReconnecting(conversationId, value) },
      refresh,
      // Observation failure says nothing about whether the backend task failed.
      failed: () => { if (current()) useVelosStore.getState().setReconnecting(conversationId, true); refresh() },
    }).finally(() => { unsubscribe(); batch.dispose() })
    return () => { if (current()) batch.flush(); controller.abort(); unsubscribe(); batch.dispose() }
  }, [conversationId, enabled])
}

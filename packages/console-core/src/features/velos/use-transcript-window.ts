import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ListVelosMessagesResponse } from '@corevelos/contract'
import { api } from '../../lib/api/core-endpoints'
import { useVelosStore } from './store'
import { createTranscriptWindow, transcriptWindowView, type TranscriptScroll } from './transcript-window'

/** Mounted historical data is owned here; unmount cancels the single boundary
 * request and releases the entire window. Only the usual live tail is cached. */
export function useTranscriptWindow(conversationId: string, latest: ListVelosMessagesResponse | undefined, requestMessageId?: string) {
  const [controller] = useState(() => createTranscriptWindow((cursor, signal) =>
    api.listVelosMessages(conversationId, AbortSignal.any([signal, AbortSignal.timeout(10_000)]), { ...cursor, ...(requestMessageId ? { requestMessageId } : {}) }), latest))
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  useLayoutEffect(() => controller.updateLatest(latest), [controller, latest])
  useEffect(() => {
    const epoch = useVelosStore.getState().epoch
    const unsubscribe = useVelosStore.subscribe(next => { if (next.epoch !== epoch) controller.invalidate() })
    return () => { unsubscribe(); controller.cancel() }
  }, [controller])
  const view = useMemo(() => transcriptWindowView(state), [state])
  const scroll: TranscriptScroll = useMemo(() => ({
    older: view.olderThan !== null, newer: view.newerThan !== null, following: state.following,
    pending: state.pending, error: state.error, scrollRequest: state.scrollRequest,
    load: controller.load, setFollowing: controller.setFollowing, returnToLive: controller.returnToLive,
  }), [controller, view.olderThan, view.newerThan, state.following, state.pending, state.error, state.scrollRequest])
  return { ...view, scroll }
}

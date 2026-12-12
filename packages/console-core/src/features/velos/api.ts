/**
 * Velos AI data layer.
 *
 * TanStack Query owns the REST reads and the non-streaming mutations; the live
 * agent reply does NOT go through Query — it streams over the SSE transport in
 * `./stream.ts`. Mutations invalidate the narrowest complete key prefix so an
 * unmounted conversation list still refetches (console guardrail).
 */
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'

import type {
  CreateConversationBody,
  ListConversationsResponse,
  ListVelosMessagesResponse,
  SendMessageBody,
  UpdateConversationBody,
  VelosConversation,
  VelosProviderInfo,
  VelosWorkStatus,
} from '@corevelos/contract'

import { api } from '../../lib/api/core-endpoints'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { isTurnRunning, useVelosStore } from './store'
import { conversationHistoryQuery, refreshActiveVelosMessages, velosMessagesQuery } from './workspace-data'
import { velosWorkStatusPollMs } from './work-status-view'
import { trackVelosAdmission } from './interrupt'

const CONVERSATION_POLL_MS = 5_000

export function useVelosWorkStatus(id: string): UseQueryResult<VelosWorkStatus> {
  const running = useVelosStore(state => isTurnRunning(state.turns[id]))
  return useQuery({
    queryKey: queryKeys.velos.workStatus(id),
    queryFn: ({ signal }) => api.getVelosWorkStatus(id, AbortSignal.any([signal, AbortSignal.timeout(10_000)])),
    staleTime: 2_000, gcTime: 0, retry: false,
    refetchInterval: query => velosWorkStatusPollMs(running, query.state.data?.state),
  })
}

export function useVelosConversations(): UseQueryResult<readonly VelosConversation[]> {
  return useQuery({
    ...conversationHistoryQuery(),
    select: (response: ListConversationsResponse) => response.conversations,
  })
}

export function useVelosConversation(id: string | null, poll = true): UseQueryResult<VelosConversation> {
  const pending = useVelosStore(s => id !== null && isTurnRunning(s.turns[id]))
  return useQuery({
    queryKey: queryKeys.velos.conversation(id ?? ''),
    queryFn: ({ signal }) => api.getVelosConversation(id!, signal),
    enabled: id !== null,
    // Poll while a conversation is mid-lifecycle so cold-start/pause/stop land.
    refetchInterval: poll ? (query) => {
      const state = query.state.data?.state
      return pending || state === 'active' || state === 'starting' || state === 'draft' ? CONVERSATION_POLL_MS : false
    } : false,
  })
}

export function useVelosMessages(id: string | null, active = false, cursor?: { beforeSeq?: number; afterSeq?: number }): UseQueryResult<ListVelosMessagesResponse> {
  const client = useQueryClient()
  const liveTail = cursor === undefined
  const previous = useRef({ id, active, liveTail })
  const messages = useQuery(velosMessagesQuery(client, id, active, cursor))
  useEffect(() => {
    const prior = previous.current
    previous.current = { id, active, liveTail }
    // Mounts already revalidate through refetchOnMount. Only an activation of
    // the observed live tail can leave its startup read in the same cache key.
    if (id === null || prior.id !== id || prior.active || !prior.liveTail || !active || !liveTail) return
    const controller = new AbortController()
    void refreshActiveVelosMessages(client, id, controller.signal)
    return () => controller.abort()
  }, [client, id, active, liveTail])
  return messages
}

export function useVelosProviders(enabled = true): UseQueryResult<readonly VelosProviderInfo[]> {
  return useQuery({
    queryKey: queryKeys.velos.providers,
    queryFn: ({ signal }) => api.listVelosProviders(signal),
    select: (response) => response.providers,
    staleTime: 30_000,
    enabled,
  })
}

export function useCreateConversation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateConversationBody) => api.createVelosConversation(body),
    onMutate: () => useVelosStore.getState().epoch,
    onSuccess: (conversation, _body, epoch) => {
      if (epoch !== useVelosStore.getState().epoch) return
      qc.setQueryData(queryKeys.velos.conversation(conversation.id), conversation)
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversationsAll })
    },
  })
}

export function useUpdateConversation(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: UpdateConversationBody) => api.updateVelosConversation(id, body),
    onMutate: () => useVelosStore.getState().epoch,
    onSuccess: (conversation, _body, epoch) => {
      if (epoch !== useVelosStore.getState().epoch) return
      qc.setQueryData(queryKeys.velos.conversation(id), conversation)
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversation(id) })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversationsAll })
    },
  })
}

export function useDeleteConversation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.deleteVelosConversation(id),
    onMutate: () => useVelosStore.getState().epoch,
    onSuccess: (_result, id, epoch) => {
      if (epoch !== useVelosStore.getState().epoch) return
      useVelosStore.getState().forgetConversation(id)
      qc.removeQueries({ queryKey: queryKeys.velos.conversation(id) })
      qc.removeQueries({ queryKey: queryKeys.velos.messages(id) })
      qc.removeQueries({ queryKey: queryKeys.velos.workStatus(id) })
      qc.removeQueries({ queryKey: ['velos', 'parts', id] })
      qc.removeQueries({ queryKey: ['velos', 'content', id] })
      qc.removeQueries({ queryKey: ['velos', 'workspace', id] })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversationsAll })
    },
  })
}

export function useStopConversation(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.stopVelos(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.velos.workStatus(id) })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversation(id) })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversationsAll })
    },
  })
}

export function useSendMessage(id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (body: SendMessageBody) => {
      try { return await trackVelosAdmission(id, () => api.sendVelosMessage(id, body, AbortSignal.timeout(4 * 60_000))) }
      catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') throw new Error('Timed out waiting for the agent. Check saved messages before sending the request again.')
        throw error
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.velos.workStatus(id) })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversation(id) })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.messages(id) })
      void qc.invalidateQueries({ queryKey: queryKeys.velos.conversationsAll })
    },
  })
}

/** Invalidate the mirrored history — called when the stream reports the turn idle. */
export function useRefreshMessages(id: string): () => void {
  const qc = useQueryClient()
  return () => {
    void qc.invalidateQueries({ queryKey: queryKeys.velos.messages(id) })
    void qc.invalidateQueries({ queryKey: queryKeys.velos.workStatus(id) })
  }
}

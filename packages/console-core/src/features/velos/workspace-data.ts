import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api/core-endpoints'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { trimVelosTranscripts, TRANSCRIPT_RETENTION_MS } from './lifecycle'

/** Reobserve a newly active runtime without letting an earlier startup read win. */
export async function refreshActiveVelosMessages(client: QueryClient, id: string, signal: AbortSignal): Promise<void> {
  const query = { queryKey: [...queryKeys.velos.messages(id), null], exact: true }
  // Metadata and transcript reads are independent. A transcript request started
  // before activation can still be in flight when the runtime becomes ready.
  await client.cancelQueries(query)
  if (!signal.aborted) await client.invalidateQueries(query)
}

export function velosMessagesQuery(client: QueryClient, id: string | null, active = false, cursor?: { beforeSeq?: number; afterSeq?: number }) {
  return queryOptions({
    queryKey: [...queryKeys.velos.messages(id ?? ''), cursor ?? null],
    queryFn: async ({ signal }) => {
      const response = await api.listVelosMessages(id!, signal, cursor)
      if (!signal.aborted && cursor === undefined) trimVelosTranscripts(client, id!)
      return response
    },
    enabled: id !== null,
    refetchInterval: active && cursor === undefined ? 5_000 : false,
    staleTime: 4_000,
    gcTime: cursor === undefined ? TRANSCRIPT_RETENTION_MS : 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
  })
}

/** Only observed while the history dialog is open. No transcript prefetch. */
export function conversationHistoryQuery() {
  return queryOptions({
    queryKey: queryKeys.velos.conversationsAll,
    queryFn: ({ signal }) => api.listVelosConversations(signal),
    staleTime: 5_000,
    gcTime: 0,
    retry: false,
  })
}

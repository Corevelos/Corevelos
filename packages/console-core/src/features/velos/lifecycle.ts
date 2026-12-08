import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '../../lib/api/core-keys'
import { useVelosStore } from './store'

export const TRANSCRIPT_RETENTION_MS = 2 * 60_000
export const MAX_CACHED_TRANSCRIPTS = 3

/** Only compact latest pages survive navigation; historical pages release on close. */
export function trimVelosTranscripts(client: QueryClient, currentId?: string): void {
  const pages = client.getQueryCache().findAll({ queryKey: ['velos', 'messages'] })
    .filter(query => query.queryKey[3] === null && query.state.data !== undefined)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
  let retained = currentId === undefined ? 0 : 1
  for (const query of pages) {
    if (query.queryKey[2] === currentId) continue
    if (query.getObserversCount() > 0) { retained++; continue }
    if (++retained > MAX_CACHED_TRANSCRIPTS) client.removeQueries({ queryKey: query.queryKey, exact: true })
  }
}

interface SessionIdentity {
  authenticated: boolean
  userId?: string | null
  scopeId?: string | null
  claims?: { sub?: string; org_id?: string } | null
  user?: { id: string } | null
  organizationId: string | null
}
export const velosSessionIdentity = (session: SessionIdentity): string => JSON.stringify([
  session.authenticated,
  session.userId ?? session.claims?.sub ?? session.user?.id ?? '',
  session.organizationId ?? session.claims?.org_id ?? session.scopeId ?? null,
])

/** Installed once at application startup, so signing out away from Velos also
 * erases retained buffers. Refreshing the same identity does not erase a task. */
export function bindVelosSession(client: QueryClient, session: {
  subscribe: (listener: (state: SessionIdentity, previous: SessionIdentity) => void) => () => void
}): () => void {
  return session.subscribe((state, previous) => {
    if (velosSessionIdentity(state) === velosSessionIdentity(previous)) return
    useVelosStore.getState().reset()
    void client.cancelQueries({ queryKey: queryKeys.velos.root })
    client.removeQueries({ queryKey: queryKeys.velos.root })
  })
}

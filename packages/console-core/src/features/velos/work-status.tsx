import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { BrandMark } from '../../components/brand-mark'
import { cn } from '../../lib/utils'
import { useVelosWorkStatus } from './api'
import { useVelosStore } from './store'
import { nextWorkStatusExpiry, workStatusActivityDetail, workStatusAttention, workStatusView, type WorkStatusEvidence } from './work-status-view'

/** One small status query, independent of virtualized history and token renders. */
export function WorkStatus({ conversationId }: { conversationId: string }) {
  const query = useVelosWorkStatus(conversationId)
  const turn = useVelosStore(useShallow(state => {
    const turn = state.turns[conversationId]
    return turn ? { requestId: turn.requestId, accepted: turn.accepted, acceptedAt: turn.acceptedAt, phase: turn.phase, submittedAt: turn.submittedAt, messageId: turn.messageId, error: turn.error, endedAt: turn.endedAt, reconnecting: turn.reconnecting, waitingPermission: turn.permission !== null } : undefined
  }))
  const [startup, setStartup] = useState<{ conversationId: string; requestId: number; at: number }>()
  const [confirmed, setConfirmed] = useState<WorkStatusEvidence & { conversationId: string; requestId: number | undefined }>()
  const previous = confirmed?.conversationId === conversationId && confirmed.requestId === turn?.requestId ? confirmed : undefined
  const startupConfirmedAt = startup?.conversationId === conversationId && startup.requestId === turn?.requestId ? startup.at : null
  const pending = turn ? { ...turn, startupConfirmedAt } : undefined
  const [now, setNow] = useState(Date.now)
  const status = query.data
  useEffect(() => {
    if (!query.isError && status && !(status.state === 'unavailable' && status.reason === 'network')) {
      setConfirmed({ conversationId, requestId: turn?.requestId, status, receivedAt: query.dataUpdatedAt })
    }
  }, [conversationId, turn?.requestId, query.isError, status, query.dataUpdatedAt])
  useEffect(() => {
    if (turn && ['awaiting', 'streaming'].includes(turn.phase) && !turn.accepted && !query.isError
      && status?.state === 'starting' && query.dataUpdatedAt >= turn.submittedAt && Date.now() - query.dataUpdatedAt < status.validForMs) {
      setStartup({ conversationId, requestId: turn.requestId, at: query.dataUpdatedAt })
    }
  }, [conversationId, turn?.requestId, turn?.phase, turn?.accepted, turn?.submittedAt, status?.state, status?.validForMs, query.dataUpdatedAt, query.isError])
  useEffect(() => {
    const at = Date.now()
    const expiry = nextWorkStatusExpiry(status, query.dataUpdatedAt, at, pending, previous)
    const timer = expiry === undefined ? undefined : window.setTimeout(() => setNow(Date.now()), expiry - at + 1)
    const visible = (): void => setNow(Date.now())
    document.addEventListener('visibilitychange', visible)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', visible) }
  }, [query.dataUpdatedAt, status?.state, status?.reason, status?.validForMs, turn?.requestId, turn?.phase, turn?.accepted, turn?.acceptedAt, turn?.submittedAt, startupConfirmedAt, previous, now])
  const currentTime = Math.max(now, Date.now())
  const view = workStatusView(status, query.dataUpdatedAt, currentTime, pending, query.isError, previous)
  const working = view !== null
  const detail = working ? workStatusActivityDetail(status, query.dataUpdatedAt, currentTime, turn?.reconnecting ?? false) : null
  const attention = working ? null : workStatusAttention(status, query.dataUpdatedAt, currentTime, query.isError)
  const [present, setPresent] = useState(working)
  useEffect(() => {
    if (working) { setPresent(true); return }
    const timer = window.setTimeout(() => setPresent(false), 150)
    return () => clearTimeout(timer)
  }, [working])
  if (!working && !present && attention === null) return null
  if (!working && !present && attention !== null) {
    return <div className="shrink-0 bg-transparent px-5 pb-2 pt-1">
      <div className="mx-auto flex max-w-3xl flex-col items-center gap-1 bg-transparent text-center text-xs">
        <p role="status" aria-live="polite" aria-atomic="true" className="max-w-full rounded-md border border-border-subtle bg-surface-raised px-3 py-1.5 font-medium leading-5 text-text-secondary">
          {attention.text}
        </p>
      </div>
    </div>
  }
  return <div aria-hidden={!working} className={cn('shrink-0 bg-transparent px-5 pb-2 pt-1 transition-opacity duration-150 motion-reduce:transition-none', working ? 'animate-velos-status-in opacity-100' : 'pointer-events-none opacity-0')}>
    <div className="mx-auto flex max-w-3xl flex-col items-center gap-1.5 bg-transparent text-center text-xs">
      <p role="status" aria-live="polite" aria-atomic="true" className="inline-flex max-w-full items-center justify-center gap-2 font-medium leading-5 text-text-secondary">
        <BrandMark id="velos-work" className={cn('block size-4 shrink-0', working && 'animate-velos-working')} />
        <span>{view?.label ?? 'Velos agent is working…'}</span>
        {detail ? <span className="truncate font-normal text-text-muted">· {detail}</span> : null}
      </p>
    </div>
  </div>
}

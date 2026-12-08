import type { VelosWorkStatus } from '@corevelos/contract'

export interface WorkStatusView { label: 'Velos agent is working…'; working: true }
const working: WorkStatusView = { label: 'Velos agent is working…', working: true }

const HANDOFF_MS = 15_000

export function velosWorkStatusPollMs(running: boolean, state: VelosWorkStatus['state'] | undefined): number {
  return running || !['idle', 'paused', 'stopped', 'failed'].includes(state ?? '') ? 5_000 : 15_000
}

export interface WorkStatusPending {
  accepted: boolean
  acceptedAt?: number | null
  phase: string
  submittedAt: number
  messageId: string | null
  error?: string | null
  waitingPermission?: boolean
  endedAt?: number | null
  /** Last fresh startup observation for this local request only. */
  startupConfirmedAt?: number | null
}
export interface WorkStatusEvidence { status: VelosWorkStatus; receivedAt: number }
const running = (pending?: WorkStatusPending): boolean => pending?.phase === 'awaiting' || pending?.phase === 'streaming'
const submissionDeadline = (pending: WorkStatusPending): number => Math.max(pending.submittedAt, pending.startupConfirmedAt ?? 0) + HANDOFF_MS

/** Only bridge normal startup/admission; explicit attention evidence always wins. */
export function workStatusView(status: VelosWorkStatus | undefined, receivedAt: number, now: number, pending?: WorkStatusPending, queryFailed = false, previous?: WorkStatusEvidence): WorkStatusView | null {
  if (queryFailed || pending?.error || pending?.phase === 'error' || pending?.waitingPermission) return null
  if (pending?.endedAt != null && receivedAt <= pending.endedAt) return null
  const admitting = pending && running(pending) && pending.accepted && pending.acceptedAt != null
    && now >= pending.acceptedAt && now < pending.acceptedAt + HANDOFF_MS
  if (status?.state === 'unavailable' && status.reason === 'network') {
    // A failed read is not a new health observation. Never renew the original
    // evidence lease, but don't discard still-valid startup/admission evidence.
    if (admitting) return working
    if (previous && previous.receivedAt <= receivedAt && ['starting', 'working', 'retrying'].includes(previous.status.state)
      && now - previous.receivedAt < previous.status.validForMs) {
      return workStatusView(previous.status, previous.receivedAt, now, pending)
    }
    return null
  }
  const fresh = status !== undefined && now - receivedAt < status.validForMs
    && (!running(pending) || receivedAt >= pending!.submittedAt)
  if (fresh && !['idle', 'checking', 'starting', 'working', 'retrying'].includes(status.state)) return null
  if (pending && running(pending)) {
    if (!pending.accepted) {
      if (fresh && ['starting', 'working', 'retrying'].includes(status.state)) return working
      return now < submissionDeadline(pending) ? working : null
    }
    // OpenCode acknowledges prompt_async before saving user parts/publishing busy.
    // Cold startup has already consumed the submission grace by this point.
    if (admitting && (!fresh || ['idle', 'checking'].includes(status.state))) return working
    if (!fresh) return null
    if (status.state !== 'starting' && pending.messageId !== null && status.requestMessageId !== pending.messageId) return null
  }
  return fresh && ['working', 'starting', 'retrying'].includes(status.state) ? working : null
}

/** Wake at the earliest evidence OR handoff expiry, even without a poll/render. */
export function nextWorkStatusExpiry(status: VelosWorkStatus | undefined, receivedAt: number, now: number, pending?: WorkStatusPending, previous?: WorkStatusEvidence): number | undefined {
  const deadlines = status ? [receivedAt + status.validForMs] : []
  if (status?.state === 'unavailable' && status.reason === 'network' && previous) deadlines.push(previous.receivedAt + previous.status.validForMs)
  if (pending && running(pending)) {
    if (!pending.accepted) deadlines.push(submissionDeadline(pending))
    else if (pending.acceptedAt != null) deadlines.push(pending.acceptedAt + HANDOFF_MS)
  }
  return deadlines.filter(at => at > now).sort((a, b) => a - b)[0]
}

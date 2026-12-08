import { isVelosInterruption, VELOS_TEXT_PREVIEW, type VelosMessage } from '@corevelos/contract'
import type { DisplayMessage } from './display'
import { foldVelosWork, type WorkGroupOptions } from './work-groups'
import { isTurnRunning, selectLiveMessages, type TurnState, type VelosPart } from './store'
import { isVisibleVelosPart } from './visibility'

type MirroredMessage = Pick<VelosMessage, 'opencodeMessageId' | 'role' | 'info' | 'parts' | 'presentation'>

/** Keep an optimistic question in its row until its actual content is available.
 * OpenCode saves message headers and parts separately, so ID presence alone
 * cannot hand off the question or prove that an answer is visible. */
export function buildVelosTranscript(mirrored: readonly MirroredMessage[], turn: TurnState | undefined, latest = true, options: WorkGroupOptions = {}) {
  const inFlight = isTurnRunning(turn)
  const pendingText = latest ? turn?.pendingText ?? null : null
  const live = latest ? selectLiveMessages(turn) : []
  const liveById = new Map(live.map(message => [message.id, message]))
  const mirroredIds = new Set(mirrored.map(message => message.opencodeMessageId))
  const pausedRequest = options.conversationState === 'paused'
    ? options.turns?.find(summary => summary.isLatest && summary.outcome === null)?.requestMessageId : undefined
  const fresh = mirrored.filter(message => !turn?.baselineIds.includes(message.opencodeMessageId))
  const question = pendingText === null ? undefined : fresh.find(message => message.role === 'user'
    && (turn?.messageId != null ? message.opencodeMessageId === turn.messageId
      : message.parts.filter(part => (part as VelosPart).type === 'text').map(part => (part as VelosPart).text ?? '').join('') === pendingText.slice(0, VELOS_TEXT_PREVIEW)))
  const optimisticParts: VelosPart[] = pendingText === null ? [] : [{ type: 'text', text: pendingText.slice(0, VELOS_TEXT_PREVIEW) }]
  const rows: DisplayMessage[] = mirrored.map(message => {
    const overlay = liveById.get(message.opencodeMessageId)
    const completed = typeof (message.info as { time?: { completed?: number } })?.time?.completed === 'number'
    let parts = overlay === undefined ? message.parts as VelosPart[] : mergeVelosParts(message.parts as VelosPart[], overlay.parts, completed)
    if (message === question && !parts.some(isVisibleVelosPart)) parts = optimisticParts
    const parentID = (message.info as { parentID?: string })?.parentID
    const interrupted = isVelosInterruption((message.info as { error?: unknown })?.error)
      || (turn?.interrupted === true && parentID !== undefined && parentID === turn.messageId)
      || (pausedRequest !== undefined && parentID === pausedRequest)
      || options.turns?.some(summary => summary.requestMessageId === parentID && summary.outcome === 'stopped') === true
    return { id: message.opencodeMessageId, role: message.role, info: message.info, requestMessageId: parentID, parts, interrupted, streaming: !!overlay && inFlight && !completed, entrance: latest && message.role === 'assistant' && !!overlay && inFlight && !completed, presentation: message.presentation }
  })
  if (pendingText !== null && question === undefined) rows.push({ id: turn?.messageId ?? 'pending-question', role: 'user', parts: optimisticParts })
  for (const message of live) {
    if (message.role === 'assistant' && !mirroredIds.has(message.id) && message.parts.some(isVisibleVelosPart)) {
      rows.push({ id: message.id, role: message.role, requestMessageId: turn?.messageId ?? `pending:${turn?.requestId}`, parts: message.parts, interrupted: turn?.interrupted, streaming: inFlight, entrance: inFlight })
    }
  }
  const mirrorAnswerVisible = rows.some(message => mirroredIds.has(message.id) && message.role === 'assistant'
    && !turn?.baselineIds.includes(message.id) && message.parts.some(isVisibleVelosPart))
  const liveResponseVisible = live.some(message => message.role === 'assistant' && message.parts.some(isVisibleVelosPart))
  const showEmptyResponse = latest && turn?.phase === 'idle' && turn.accepted && pendingText !== null && !mirrorAnswerVisible && !liveResponseVisible
  return { rows: foldVelosWork(rows, turn, { ...options, history: !latest }), mirrorAnswerVisible, liveResponseVisible, showEmptyResponse }
}

/** SSE may be ahead of the mirror or behind it after a disconnect. Completed
 * mirrored messages and terminal tool results must never regress to an old live part. */
export function mergeVelosParts(mirrored: VelosPart[], live: VelosPart[], completed: boolean): VelosPart[] {
  if (completed) return mirrored
  if (live.length === 0) return mirrored
  const overlays = new Map(live.filter(part => part.id !== undefined).map(part => [part.id, part]))
  const ids = new Set(mirrored.map(part => part.id))
  const merged = mirrored.map(part => {
    const overlay = part.id === undefined ? undefined : overlays.get(part.id)
    if (overlay === undefined) return part
    if (part.state?.status === 'completed' || part.state?.status === 'error') return part
    if (typeof part.text === 'string' && typeof overlay.text === 'string' && part.text.length > overlay.text.length) return part
    return overlay
  })
  for (const part of live) if (part.id === undefined || !ids.has(part.id)) merged.push(part)
  return merged.length === mirrored.length && merged.every((part, index) => part === mirrored[index]) ? mirrored : merged
}

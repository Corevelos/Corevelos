import { isVelosAssistantFinished, isVelosInterruption, type VelosTurnSummary } from '@corevelos/contract'
import type { DisplayMessage, VelosWorkGroup } from './display'
import { isTurnRunning, type TurnState, type VelosPart } from './store'
import { isVisibleVelosPart } from './visibility'

export interface WorkGroupOptions {
  turns?: readonly VelosTurnSummary[]
  runtime?: { status: string }
  conversationState?: string
  history?: boolean
}

type Info = { parentID?: string; finish?: string; error?: unknown; time?: { created?: number; completed?: number } }
const timestamp = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
export const isAnswerPart = (part: VelosPart): boolean => part.type === 'text' || part.type === 'file'
export function displayMessageParts(message: DisplayMessage, parts = message.parts, presentation = message.presentation): VelosPart[] {
  const lastActivity = parts.findLastIndex(part => isVisibleVelosPart(part) && (part.type === 'tool' || part.type === 'reasoning'))
  const answerOffset = presentation?.answerPartOffset ?? (lastActivity < 0 ? 0 : (parts[lastActivity]?.sourceIndex ?? (presentation?.partOffset ?? 0) + lastActivity) + 1)
  return parts.filter((part, index) => {
    if (!isVisibleVelosPart(part)) return false
    const answer = isAnswerPart(part) && (part.sourceIndex ?? (presentation?.partOffset ?? 0) + index) >= answerOffset
    return message.mode === 'answer' ? answer : message.mode === 'final-activity' ? !answer : true
  })
}

export function initialWorkPartOffset(message: DisplayMessage): number | null {
  const page = message.presentation
  return message.mode === 'final-activity' && page?.answerPartOffset !== undefined && page.answerPartOffset > 0 && page.partOffset >= page.answerPartOffset
    ? Math.max(0, page.answerPartOffset - 16) : null
}

/** Part navigation stays within the work/answer region of a final message. */
export function messagePartNavigation(message: DisplayMessage, page = message.presentation): { previous: number | null; next: number | null } {
  if (!page) return { previous: null, next: null }
  const start = message.mode === 'answer' ? page.answerPartOffset ?? 0 : 0
  const end = message.mode === 'final-activity' ? page.answerPartOffset ?? page.totalParts : page.totalParts
  return {
    previous: page.partOffset > start ? Math.max(start, page.partOffset - 16) : null,
    next: page.nextPartOffset !== null && page.nextPartOffset < end ? page.nextPartOffset : null,
  }
}

/** The final answer stays outside; earlier prose is part of the work chronology. */
export function workActivityMessages(messages: readonly DisplayMessage[], finalMessageId: string | null, interrupted = false): DisplayMessage[] {
  return messages.map(message => message.id === finalMessageId
    ? { ...message, mode: 'final-activity' as const, entrance: false, streaming: false, interrupted: interrupted || message.interrupted }
    : { ...message, entrance: false, streaming: false, interrupted: interrupted || message.interrupted })
    .filter(message => message.mode === 'final-activity' && message.presentation?.hasActivity === false ? false : displayMessageParts(message).length > 0 || (message.presentation?.totalParts ?? 0) > message.parts.length)
}

/** Freeze durations from saved timestamps, with no timer on historical turns. */
export function workedDurationLabel(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'Worked'
  const seconds = Math.max(1, Math.floor(ms / 1000))
  if (seconds < 60) return `Worked for ${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `Worked for ${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ''}`
  return `Worked for ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
}

/** Collapse only a settled request. Neither intermediate prose, a completed
 * tool step, an SSE disconnect nor an approval wait establishes that boundary. */
export function foldVelosWork(rows: DisplayMessage[], turn: TurnState | undefined, options: WorkGroupOptions): DisplayMessage[] {
  const summaries = new Map(options.turns?.map(summary => [summary.requestMessageId, summary]))
  const groups = new Map<string, DisplayMessage[]>()
  const prompts = new Map(rows.filter(row => row.role === 'user').map(row => [row.id, row]))
  const latestPrompt = rows.findLast(row => row.role === 'user')?.id
  for (const row of rows) {
    if (row.role !== 'assistant' || !row.requestMessageId) continue
    const group = groups.get(row.requestMessageId) ?? []
    group.push(row); groups.set(row.requestMessageId, group)
  }
  const settled = new Map<string, VelosWorkGroup>()
  for (const [requestId, messages] of groups) {
    const last = messages.at(-1)!
    const info = last.info as Info | undefined
    const promptInfo = prompts.get(requestId)?.info as Info | undefined
    const current = turn?.messageId === requestId || (turn?.messageId == null && requestId === `pending:${turn?.requestId}`)
    const localStop = current && turn?.phase === 'idle' && turn.interrupted && turn.endedAt !== null
    const localCompletion = current && turn?.phase === 'idle' && turn.accepted && turn.endedAt !== null
    const summary = summaries.get(requestId)
    const final = summary !== undefined ? summary.outcome !== null ? summary : null : info?.parentID === requestId && isVelosAssistantFinished(info, last.parts) ? {
      outcome: info.error == null ? 'completed' as const : isVelosInterruption(info.error) ? 'stopped' as const : 'failed' as const,
      finalMessageId: last.id, completedAt: timestamp(info.time?.completed),
      startedAt: timestamp(promptInfo?.time?.created), isLatest: requestId === latestPrompt,
    } : null
    if (isTurnRunning(turn) && (current || (turn?.messageId === null && messages.some(message => !turn.baselineIds.includes(message.id))))) continue
    const inactive = ['paused', 'stopped', 'error'].includes(options.conversationState ?? '')
    const confirmed = final !== null && (!final.isLatest || options.runtime?.status === 'idle' || inactive || localCompletion)
    if (!localStop && (!confirmed || (final?.isLatest && ['busy', 'retry'].includes(options.runtime?.status ?? '')))) continue
    // A concurrent mirror can publish completion metadata just ahead of this
    // window's answer. Keep live activity until that answer is also available.
    if (!localStop && !options.history && final?.isLatest && final.outcome === 'completed' && !messages.some(message => message.id === final.finalMessageId)) continue
    const outcome = localStop ? 'stopped' : final!.outcome!
    const finalMessageId = outcome === 'completed' ? final?.finalMessageId ?? null : null
    const activity = workActivityMessages(messages, finalMessageId)
    if (activity.length === 0) continue
    const start = timestamp(summary?.startedAt ?? final?.startedAt ?? promptInfo?.time?.created ?? (current ? turn?.submittedAt : null))
    const end = timestamp(localStop ? turn?.endedAt : final?.completedAt ?? (current ? turn?.endedAt : null))
    settled.set(requestId, {
      requestMessageId: requestId, finalMessageId, outcome,
      durationMs: start !== null && end !== null && end >= start ? end - start : null,
      persisted: summary !== undefined || prompts.has(requestId), messages,
    })
  }
  if (settled.size === 0) return rows
  const emitted = new Set<string>()
  return rows.flatMap(row => {
    const group = row.role === 'assistant' && row.requestMessageId ? settled.get(row.requestMessageId) : undefined
    if (!group) return [row]
    const result: DisplayMessage[] = []
    if (!emitted.has(group.requestMessageId)) {
      emitted.add(group.requestMessageId)
      result.push({ id: `work:${group.requestMessageId}`, role: 'activity', parts: [], work: group })
    }
    if (row.id === group.finalMessageId) {
      const answer = { ...row, mode: 'answer' as const, streaming: false }
      if (displayMessageParts(answer).length > 0) result.push(answer)
    }
    return result
  })
}

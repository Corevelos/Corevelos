import { createHash } from 'node:crypto'
import { isVelosInterruption, type VelosWorkStatus } from '@corevelos/contract'
import type { OpencodeClient } from './opencodeClient.js'

export type RuntimeEvidence = Awaited<ReturnType<OpencodeClient['inspectRuntime']>>
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const timestamp = (value: unknown, now: number): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= now ? value : 0

/** Fingerprint only observable work; repeated busy/heartbeat observations are not progress. */
export function activityFingerprint(evidence: RuntimeEvidence, now: number): { fingerprint: string; progressAt: number } {
  const hash = createHash('sha256')
  let progressAt = 0
  for (const message of evidence.messages) {
    const time = record(message.info.time)
    progressAt = Math.max(progressAt, timestamp(time.created, now), timestamp(time.completed, now))
    hash.update(JSON.stringify([message.info.id, message.info.role, time.created, time.completed, message.info.finish, !!message.info.error]))
    for (const part of message.parts) {
      const state = record(part.state), timing = record(state.time ?? part.time)
      progressAt = Math.max(progressAt, timestamp(timing.start, now), timestamp(timing.end, now))
      hash.update(JSON.stringify([part.id, part.type, part.text, state.status, state.output, state.error, timing.start, timing.end]))
    }
  }
  hash.update(JSON.stringify([evidence.permission?.id, evidence.question?.id]))
  return { fingerprint: hash.digest('hex'), progressAt: progressAt || now }
}

export function classifyActivity(evidence: RuntimeEvidence, observation: { progressAt: number; idleSince: number | null }, now: number): Pick<VelosWorkStatus, 'state' | 'reason' | 'requestMessageId' | 'tool' | 'retry' | 'permission' | 'question'> {
  const last = evidence.messages.at(-1)
  const requestMessageId = String(last?.info.role === 'user' ? last.info.id ?? '' : last?.info.parentID ?? evidence.messages.findLast(message => message.info.role === 'user')?.info.id ?? '').slice(0, 256) || null
  const base = { requestMessageId }
  if (evidence.permission) return { ...base, state: 'waiting_permission', reason: 'approval', permission: { id: evidence.permission.id.slice(0, 256), title: `Allow ${String(evidence.permission.permission ?? 'this action').slice(0, 220)}?` } }
  if (evidence.question) return { ...base, state: 'waiting_input', reason: 'input', question: { id: evidence.question.id.slice(0, 256), prompt: String(evidence.question.questions?.[0]?.question ?? 'The agent needs your input.').slice(0, 600) } }
  if (evidence.status.type === 'retry') {
    const next = timestamp(evidence.status.next, 8.64e15)
    if (now - observation.progressAt >= 45_000 && (next === 0 || now - next >= 30_000)) return { ...base, state: 'quiet', reason: 'no_progress' }
    return { ...base, state: 'retrying', reason: 'retry', retry: { attempt: Number.isSafeInteger(evidence.status.attempt) && evidence.status.attempt! >= 0 ? evidence.status.attempt! : 0, nextAt: next ? new Date(next).toISOString() : null } }
  }
  const tool = last?.parts.findLast(part => part.type === 'tool' && ['running', 'pending'].includes(String(record(part.state).status)))
  if (evidence.status.type === 'busy') {
    if (now - observation.progressAt >= 45_000) return { ...base, state: 'quiet', reason: 'no_progress' }
    const name = typeof tool?.tool === 'string' && /^[\w.-]{1,64}$/.test(tool.tool) ? tool.tool : 'tool'
    return { ...base, state: 'working', reason: tool ? 'tool' : 'generating', ...(tool ? { tool: name } : {}) }
  }
  if (last?.info.error != null) return isVelosInterruption(last.info.error)
    ? { ...base, state: 'interrupted', reason: 'incomplete' }
    : { ...base, state: 'failed', reason: 'error' }
  const unfinished = last?.info.role === 'user' || (last?.info.role === 'assistant' && (record(last.info.time).completed === undefined || tool !== undefined || last.info.finish === 'tool-calls'))
  if (unfinished) return { ...base, state: observation.idleSince !== null && now - observation.idleSince >= 5_000 ? 'interrupted' : 'checking', reason: observation.idleSince !== null && now - observation.idleSince >= 5_000 ? 'incomplete' : 'finishing' }
  return { ...base, state: 'idle', reason: 'ready' }
}

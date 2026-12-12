/**
 * Velos ephemeral client state (Zustand).
 *
 * Deliberately scoped to state that is genuinely cross-component and ephemeral —
 * the kind Zustand is for, and nothing that belongs elsewhere:
 *   - REST/server data stays in TanStack Query (the message mirror, conversations).
 *   - Deep-linkable selection stays in the URL (`?c=`).
 *   - This store holds the two things that are neither: the per-conversation
 *     composer **draft** (so switching conversations preserves what you typed),
 *     and the **in-flight turn** streamed over SSE (phase + live message parts +
 *     a pending permission), which the transcript, the composer's Stop button,
 *     and the status chip all read.
 */
import { create } from 'zustand'
import { boundedVelosText, isVelosAssistantFinished, isVelosInterruption, velosDisplayPart, VELOS_PARTS_PER_PAGE } from '@corevelos/contract'

/** One content part, loosely typed — opencode owns the exact shape. */
export interface VelosPart {
  id?: string
  type: string
  text?: string
  tool?: string
  callID?: string
  sourceIndex?: number
  preview?: { textChars?: number; outputChars?: number }
  state?: {
    status?: string
    input?: Record<string, unknown>
    output?: string
    title?: string
    metadata?: Record<string, unknown>
  }
  [key: string]: unknown
}

export interface VelosLiveMessage {
  id: string
  role: string
  parts: VelosPart[]
}

export interface VelosPermission {
  id: string
  title?: string
}

/** `awaiting` = sent, nothing back yet; `streaming` = parts arriving; `idle` = turn done. */
export type VelosPhase = 'idle' | 'awaiting' | 'streaming' | 'error'

export interface TurnState {
  requestId: number
  pendingText: string | null
  baselineIds: string[]
  messageId: string | null
  submittedAt: number
  endedAt: number | null
  interrupted: boolean
  stopping: boolean
  accepted: boolean
  /** Client acknowledgement time; cold boot time is not prompt admission time. */
  acceptedAt: number | null
  reconnecting: boolean
  phase: VelosPhase
  order: string[]
  messages: Record<string, VelosLiveMessage>
  permission: VelosPermission | null
  error: string | null
}

const EMPTY_TURN: TurnState = { requestId: 0, pendingText: null, baselineIds: [], messageId: null, submittedAt: 0, endedAt: null, interrupted: false, stopping: false, accepted: false, acceptedAt: null, reconnecting: false, phase: 'idle', order: [], messages: {}, permission: null, error: null }
let requestSequence = 0
export const MAX_LIVE_MESSAGES = 32
export const MAX_RETAINED_TURNS = 8
/** The backend owns execution. Evicting a display buffer never stops its task. */
function retainTurn(turns: Record<string, TurnState>, id: string, turn: TurnState): Record<string, TurnState> {
  const next = { ...turns }
  delete next[id]
  next[id] = turn
  for (const key of Object.keys(next).slice(0, -MAX_RETAINED_TURNS)) delete next[key]
  return next
}
export interface VelosPartUpdate { messageId: string; role: string; part: VelosPart }

interface VelosStore {
  epoch: number
  drafts: Record<string, string>
  turns: Record<string, TurnState>
  setDraft: (conversationId: string, text: string) => void
  /** Mark a turn as sent and awaiting the first token. */
  beginTurn: (conversationId: string, text: string, baselineIds: string[]) => number
  acceptTurn: (conversationId: string, requestId: number, messageId: string) => void
  setReconnecting: (conversationId: string, reconnecting: boolean) => void
  /** Upsert a streamed part into its message, moving the turn to `streaming`. */
  applyPart: (conversationId: string, messageId: string, role: string, part: VelosPart) => void
  applyParts: (conversationId: string, updates: VelosPartUpdate[]) => void
  pruneMirrored: (conversationId: string, completedIds: Set<string>) => void
  /** Correct a live message's role once opencode's `message.updated` reveals it. */
  setMessageRole: (conversationId: string, messageId: string, role: string) => void
  setPermission: (conversationId: string, permission: VelosPermission | null) => void
  setError: (conversationId: string, message: string, requestId?: number) => void
  /** Turn finished — keep the live parts (the transcript dedupes them against the mirror). */
  endTurn: (conversationId: string, completedAt?: number) => void
  /** Stop intent survives navigation and silences cancellation-related errors. */
  beginInterrupt: (conversationId: string) => number | null
  failInterrupt: (conversationId: string, requestId: number) => void
  /** Drop a conversation's in-flight state (when a conversation is deleted). */
  cancelTurn: (conversationId: string) => void
  clearTurn: (conversationId: string) => void
  forgetConversation: (conversationId: string) => void
  reset: () => void
}

export const useVelosStore = create<VelosStore>((set, get) => ({
  epoch: 0,
  drafts: {},
  turns: {},

  setDraft: (conversationId, text) =>
    set((s) => {
      if (s.drafts[conversationId] === text) return s
      const drafts = { ...s.drafts }
      delete drafts[conversationId]
      drafts[conversationId] = boundedVelosText(text, 64_000)
      for (const key of Object.keys(drafts).slice(0, -20)) delete drafts[key]
      return { drafts }
    }),

  beginTurn: (conversationId, text, baselineIds) => {
    let requestId = 0
    set((s) => {
      requestId = ++requestSequence
      return { turns: retainTurn(s.turns, conversationId, { ...EMPTY_TURN, phase: 'awaiting', requestId, pendingText: boundedVelosText(text, 64_000), baselineIds: baselineIds.slice(-256), submittedAt: Date.now() }) }
    })
    return requestId
  },

  acceptTurn: (conversationId, requestId, messageId) => set((s) => {
    const turn = s.turns[conversationId]
    if (turn?.requestId !== requestId) return s
    const message = turn.messages[messageId]
    const messages = message && message.role !== 'user' ? { ...turn.messages, [messageId]: { ...message, role: 'user' } } : turn.messages
    return { turns: { ...s.turns, [conversationId]: { ...turn, accepted: true, acceptedAt: turn.acceptedAt ?? Date.now(), messageId, messages } } }
  }),

  setReconnecting: (conversationId, reconnecting) => set((s) => (s.turns[conversationId] === undefined && !reconnecting) || s.turns[conversationId]?.reconnecting === reconnecting ? s : ({
    turns: retainTurn(s.turns, conversationId, { ...(s.turns[conversationId] ?? EMPTY_TURN), reconnecting }),
  })),

  applyPart: (conversationId, messageId, role, part) => get().applyParts(conversationId, [{ messageId, role, part }]),
  applyParts: (conversationId, updates) =>
    set((s) => {
      const turn = s.turns[conversationId] ?? EMPTY_TURN
      const messages = { ...turn.messages }
      const order = turn.order.slice()
      let changed = false
      for (const { messageId, role, part: source } of updates) {
        if (turn.baselineIds.includes(messageId)) continue
        const part = velosDisplayPart(source) as VelosPart
        const existing = messages[messageId] ?? { id: messageId, role, parts: [] }
        const parts = existing.parts.slice()
        const idx = part.id !== undefined ? parts.findIndex(p => p.id === part.id) : -1
        if (idx >= 0) parts[idx] = part
        else parts.push(part)
        if (!messages[messageId]) order.push(messageId)
        messages[messageId] = { id: messageId, role: messageId === turn.messageId ? 'user' : role || existing.role, parts: parts.slice(-VELOS_PARTS_PER_PAGE) }
        changed = true
      }
      if (!changed) return s
      for (const id of order.splice(0, Math.max(0, order.length - MAX_LIVE_MESSAGES))) delete messages[id]
      return {
        turns: retainTurn(s.turns, conversationId, {
          ...turn,
          phase: turn.phase === 'idle' || turn.phase === 'error' ? turn.phase : 'streaming',
          order, messages,
        }),
      }
    }),

  pruneMirrored: (conversationId, completedIds) => set(s => {
    const turn = s.turns[conversationId]
    if (!turn || !turn.order.some(id => completedIds.has(id))) return s
    const messages = { ...turn.messages }
    for (const id of completedIds) delete messages[id]
    return { turns: { ...s.turns, [conversationId]: { ...turn, order: turn.order.filter(id => !completedIds.has(id)), messages } } }
  }),

  setMessageRole: (conversationId, messageId, role) =>
    set((s) => {
      const turn = s.turns[conversationId]
      const msg = turn?.messages[messageId]
      if (turn === undefined || msg === undefined || role === '' || msg.role === role) return s
      return {
        turns: {
          ...s.turns,
          [conversationId]: {
            ...turn,
            messages: { ...turn.messages, [messageId]: { ...msg, role } },
          },
        },
      }
    }),

  setPermission: (conversationId, permission) =>
    set((s) => {
      const turn = s.turns[conversationId] ?? EMPTY_TURN
      if (permission !== null && (turn.stopping || turn.interrupted)) return s
      return { turns: retainTurn(s.turns, conversationId, { ...turn, permission }) }
    }),

  setError: (conversationId, message, requestId) => set((s) => {
    const turn = s.turns[conversationId] ?? EMPTY_TURN
    if (requestId !== undefined && turn.requestId !== requestId) return s
    if (turn.stopping || turn.interrupted) return s
    return { turns: retainTurn(s.turns, conversationId, { ...turn, phase: 'error', permission: null, error: message }) }
  }),

  endTurn: (conversationId, completedAt) =>
    set((s) => {
      const turn = s.turns[conversationId]
      if (turn === undefined || ((turn.phase === 'idle' || turn.phase === 'error') && turn.permission === null)) return s
      return { turns: { ...s.turns, [conversationId]: { ...turn, phase: turn.phase === 'error' ? 'error' : 'idle', permission: null, endedAt: turn.endedAt ?? completedAt ?? Date.now() } } }
    }),

  beginInterrupt: (conversationId) => {
    let requestId: number | null = null
    set(s => {
      const turn = s.turns[conversationId] ?? { ...EMPTY_TURN, requestId: ++requestSequence, phase: 'streaming' as const }
      if (turn.stopping) return s
      requestId = turn.requestId
      return { turns: retainTurn(s.turns, conversationId, { ...turn, stopping: true, error: null, permission: null }) }
    })
    return requestId
  },

  failInterrupt: (conversationId, requestId) => set(s => {
    const turn = s.turns[conversationId]
    if (!turn?.stopping || turn.requestId !== requestId) return s
    return { turns: { ...s.turns, [conversationId]: { ...turn, stopping: false } } }
  }),

  cancelTurn: (conversationId) => set((s) => {
    const turn = s.turns[conversationId]
    if (turn === undefined || (turn.phase === 'idle' && !turn.accepted && turn.endedAt !== null && !turn.stopping)) return s
    return { turns: { ...s.turns, [conversationId]: { ...turn, requestId: ++requestSequence, accepted: false, phase: 'idle', stopping: false, error: null, permission: null, endedAt: turn.endedAt ?? Date.now(), interrupted: turn.interrupted || turn.stopping || turn.phase !== 'idle' } } }
  }),

  clearTurn: (conversationId) =>
    set((s) => {
      if (s.turns[conversationId] === undefined) return s
      const turns = { ...s.turns }
      delete turns[conversationId]
      return { turns }
    }),

  forgetConversation: (id) => set(s => {
    const turns = { ...s.turns }, drafts = { ...s.drafts }
    delete turns[id]; delete drafts[id]
    return { turns, drafts }
  }),
  reset: () => set(s => ({ epoch: s.epoch + 1, turns: {}, drafts: {} })),
}))

/** Ordered live messages for a conversation's in-flight turn. */
export function selectLiveMessages(turn: TurnState | undefined): VelosLiveMessage[] {
  if (turn === undefined) return []
  return turn.order.map((id) => turn.messages[id]).filter((m): m is VelosLiveMessage => m !== undefined)
}

export const isTurnRunning = (turn: TurnState | undefined): boolean => turn?.phase === 'awaiting' || turn?.phase === 'streaming'

/** Reconcile a fresh REST snapshot after events were missed. Old history cannot finish a new turn. */
export function reconcileTurn(conversationId: string, snapshot: {
  messages: readonly { opencodeMessageId: string; role: string; info: unknown; parts?: unknown[] }[]
  context?: { opencodeMessageId: string; role: string; info: unknown; parts?: unknown[] }
  runtime?: { status: string }
}): void {
  const store = useVelosStore.getState()
  store.pruneMirrored(conversationId, new Set(snapshot.messages.filter(m => typeof (m.info as { time?: { completed?: number } })?.time?.completed === 'number').map(m => m.opencodeMessageId)))
  let turn = useVelosStore.getState().turns[conversationId]
  const messages = snapshot.context ? [snapshot.context, ...snapshot.messages] : snapshot.messages
  const latestUser = messages.findLast(message => message.role === 'user')
  const busy = snapshot.runtime?.status === 'busy' || snapshot.runtime?.status === 'retry'
  const newerRequest = latestUser !== undefined && turn?.accepted && turn.messageId !== null
    && latestUser.opencodeMessageId !== turn.messageId && !turn.baselineIds.includes(latestUser.opencodeMessageId)
  // A task may have started in another tab after this local turn ended, or
  // after an ambiguous POST failure. A fresh busy observation takes precedence.
  if (!turn?.stopping && (newerRequest || (busy && !isTurnRunning(turn) && (turn === undefined || turn.requestId === 0 || latestUser?.opencodeMessageId !== turn.messageId || turn.phase === 'error')))) {
    const lastUser = messages.findLastIndex(message => message.role === 'user')
    const baselineIds = (lastUser >= 0 ? messages.slice(0, lastUser) : messages.filter(message => typeof (message.info as { time?: { completed?: number } })?.time?.completed === 'number')).map(message => message.opencodeMessageId).slice(-256)
    const baselineSet = new Set(baselineIds)
    const preservedOrder = (turn?.order ?? []).filter(id => !baselineSet.has(id) && turn?.messages[id] !== undefined)
    const preservedMessages: Record<string, VelosLiveMessage> = {}
    for (const id of preservedOrder) preservedMessages[id] = turn!.messages[id]!
    useVelosStore.setState(s => ({ turns: retainTurn(s.turns, conversationId, { ...EMPTY_TURN, reconnecting: turn?.reconnecting ?? false, requestId: ++requestSequence, submittedAt: Date.now(), phase: 'streaming', accepted: true, baselineIds, messageId: messages[lastUser]?.opencodeMessageId ?? null, order: preservedOrder, messages: preservedMessages }) }))
    turn = useVelosStore.getState().turns[conversationId]
  }
  if (turn === undefined || (!isTurnRunning(turn) && turn.phase !== 'error')) return
  const fresh = messages.filter(m => !turn.baselineIds.includes(m.opencodeMessageId))
  if (!turn.accepted || turn.messageId === null) return
  const last = fresh.at(-1)
  const info = last?.info as { parentID?: string; error?: unknown; time?: { completed?: number } } | undefined
  if (last?.role !== 'assistant' || info?.parentID !== turn.messageId) return
  if (info?.error != null) {
    if (isVelosInterruption(info.error)) store.cancelTurn(conversationId)
    else store.setError(conversationId, 'The agent could not complete this request. Check your model configuration, provider credentials, and account access.')
    return
  }
  if (snapshot.runtime?.status === 'idle' && isVelosAssistantFinished(info, last.parts)) store.endTurn(conversationId, info.time?.completed)
}

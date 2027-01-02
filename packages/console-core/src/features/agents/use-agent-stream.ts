/**
 * Live agent event feed for the Agents page.
 *
 * The control plane exposes the runtime's durable event log as a REST endpoint
 * with long-polling (`waitMs`). This hook keeps a cursor, drains pages, long-polls
 * while a turn is active, and follows a freshly submitted prompt while it is
 * queued before the runtime marks it running. Unlike the Velos chat stream this
 * is a normalized event log, so a small accumulated event array is the right
 * shape (and it is never terminal PTY I/O).
 */
import type {
  AgentEvent,
  AgentEventsResponse,
  AgentPromptStatus,
} from '@corevelos/contract'
import { useCallback, useEffect, useRef, useState } from 'react'

import { getAgentEvents, getAgentPrompt } from './api'

const AGENT_EVENTS_PAGE_LIMIT = 200
const AGENT_EVENTS_LONG_POLL_MS = 15_000
const PROMPT_QUEUE_POLL_MS = 500

export const AGENT_TERMINAL_STATUSES: ReadonlySet<AgentPromptStatus> = new Set([
  'completed',
  'failed',
  'interrupted',
  'cancelled',
])

/** Merge event pages by cursor, keeping ascending cursor order and no duplicates. */
export function mergeAgentEvents(
  current: readonly AgentEvent[],
  incoming: readonly AgentEvent[],
): AgentEvent[] {
  const byCursor = new Map<number, AgentEvent>()
  for (const event of current) byCursor.set(event.cursor, event)
  for (const event of incoming) byCursor.set(event.cursor, event)
  return [...byCursor.values()].sort((left, right) => left.cursor - right.cursor)
}

/** The most recently emitted prompt id in an event log, or null when empty. */
export function latestPromptId(events: readonly AgentEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.promptId) return event.promptId
  }
  return null
}

function abortError(): Error {
  return typeof DOMException === 'function'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' })
}

function isAbortLike(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError')
  )
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? abortError())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface UseAgentEventStreamOptions {
  sandboxId: string | null
  conversationId: string | null
  /**
   * The prompt just submitted or steered. While it is queued/running the hook
   * keeps polling even when the runtime's `active` field is briefly null.
   */
  followPromptId?: string | null
  enabled?: boolean
  pollMs?: number
  waitMs?: number
}

export interface AgentEventStreamState {
  events: AgentEvent[]
  active: AgentEventsResponse['active']
  loading: boolean
  streaming: boolean
  error: unknown
  refresh: () => void
}

export function useAgentEventStream(
  options: UseAgentEventStreamOptions,
): AgentEventStreamState {
  const {
    sandboxId,
    conversationId,
    followPromptId = null,
    enabled = true,
    pollMs = PROMPT_QUEUE_POLL_MS,
    waitMs = AGENT_EVENTS_LONG_POLL_MS,
  } = options
  const [events, setEvents] = useState<AgentEvent[]>([])
  const [active, setActive] = useState<AgentEventsResponse['active']>(null)
  const [loading, setLoading] = useState(enabled)
  const [streaming, setStreaming] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [revision, setRevision] = useState(0)
  const eventsRef = useRef<AgentEvent[]>([])
  const cursorRef = useRef(-1)
  const scopeRef = useRef('')

  const refresh = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    if (!enabled || sandboxId === null || sandboxId.length === 0) {
      setLoading(false)
      setStreaming(false)
      return
    }
    const scope = `${sandboxId}\u0000${conversationId ?? ''}`
    if (scopeRef.current !== scope) {
      scopeRef.current = scope
      eventsRef.current = []
      cursorRef.current = -1
      setEvents([])
      setActive(null)
      setError(null)
      setLoading(true)
    } else {
      setError(null)
      setLoading(eventsRef.current.length === 0)
    }

    let cancelled = false
    const controller = new AbortController()
    const signal = controller.signal

    const fetchEvents = (pageWaitMs: number): Promise<AgentEventsResponse> =>
      getAgentEvents(
        sandboxId,
        {
          ...(conversationId === null ? {} : { conversationId }),
          after: cursorRef.current,
          limit: AGENT_EVENTS_PAGE_LIMIT,
          waitMs: pageWaitMs,
        },
        signal,
      )

    const apply = (response: AgentEventsResponse) => {
      if (cancelled) return
      const known = new Set(eventsRef.current.map((event) => event.cursor))
      const hasNewEvent = response.events.some((event) => !known.has(event.cursor))
      if (hasNewEvent) {
        eventsRef.current = mergeAgentEvents(eventsRef.current, response.events)
        setEvents(eventsRef.current)
      }
      const maxEventCursor = response.events.reduce(
        (maximum, event) => Math.max(maximum, event.cursor),
        cursorRef.current,
      )
      cursorRef.current = Math.max(cursorRef.current, response.nextCursor, maxEventCursor)
      setActive(response.active)
    }

    const run = async () => {
      try {
        let response = await fetchEvents(0)
        if (cancelled) return
        apply(response)
        setLoading(false)

        while (!cancelled) {
          if (response.hasMore) {
            setStreaming(true)
            response = await fetchEvents(0)
            if (cancelled) return
            apply(response)
            continue
          }
          if (response.active !== null) {
            setStreaming(true)
            response = await fetchEvents(waitMs)
            if (cancelled) return
            apply(response)
            continue
          }

          const candidate = followPromptId ?? latestPromptId(eventsRef.current)
          if (candidate === null) break
          const prompt = await getAgentPrompt(sandboxId, candidate, signal)
          if (cancelled) return
          if (!AGENT_TERMINAL_STATUSES.has(prompt.status)) {
            setStreaming(true)
            await sleep(pollMs, signal)
            if (cancelled) return
            response = await fetchEvents(0)
            if (cancelled) return
            apply(response)
            continue
          }
          // The prompt is terminal. Drain anything written just after the
          // status flip, then stop if the log has settled too.
          const beforeCursor = cursorRef.current
          const drain = await fetchEvents(0)
          if (cancelled) return
          apply(drain)
          const grew = drain.events.some((event) => event.cursor > beforeCursor)
          if (drain.hasMore || drain.active !== null || grew) {
            response = drain
            continue
          }
          break
        }
      } catch (caught) {
        if (cancelled || signal.aborted || isAbortLike(caught)) return
        setError(caught)
      } finally {
        if (!cancelled) {
          setLoading(false)
          setStreaming(false)
        }
      }
    }
    void run()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [sandboxId, conversationId, followPromptId, enabled, pollMs, waitMs, revision])

  return { events, active, loading, streaming, error, refresh }
}

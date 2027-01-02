/**
 * Incremental live event log for one swarm (optionally one task).
 *
 * Unlike a plain infinite query, this hook keeps a cursor and appends pages as
 * new events arrive, so a long-running swarm's event log keeps growing past the
 * first page. It long-polls the control plane while the swarm is active and
 * settles once the swarm reaches a terminal status.
 *
 * Swarm events are normalized control-plane data, not PTY output, so holding a
 * bounded list of them in React state is appropriate.
 */
import type { SwarmEvent } from '@corevelos/contract'
import { useCallback, useEffect, useRef, useState } from 'react'

import { listSwarmEvents } from './api'

export function mergeSwarmEvents(
  current: readonly SwarmEvent[],
  incoming: readonly SwarmEvent[],
): SwarmEvent[] {
  const byCursor = new Map<number, SwarmEvent>()
  for (const event of current) byCursor.set(event.cursor, event)
  for (const event of incoming) byCursor.set(event.cursor, event)
  return [...byCursor.values()].sort((left, right) => left.cursor - right.cursor)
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

export interface UseSwarmEventStreamOptions {
  enabled?: boolean
  taskId?: string
  types?: string
  active?: boolean
  /** Delay after an empty poll before asking again. */
  pollMs?: number
  /** Long-poll window passed to the API while the swarm is active. */
  longPollMs?: number
  limit?: number
}

export function useSwarmEventStream(
  swarmId: string | null,
  options: UseSwarmEventStreamOptions = {},
) {
  const {
    enabled = true,
    taskId,
    types,
    active = false,
    pollMs = 1_500,
    longPollMs = 10_000,
    limit = 100,
  } = options
  const [events, setEvents] = useState<SwarmEvent[]>([])
  const [loading, setLoading] = useState(enabled && swarmId !== null)
  const [error, setError] = useState<unknown>(undefined)
  const [revision, setRevision] = useState(0)
  const activeRef = useRef(active)
  activeRef.current = active

  const refresh = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    if (!enabled || swarmId === null) {
      setEvents([])
      setLoading(false)
      setError(undefined)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    let cursor = -1
    let initialized = false
    setEvents([])
    setLoading(true)
    setError(undefined)

    void (async () => {
      while (!cancelled) {
        try {
          const response = await listSwarmEvents(
            swarmId,
            {
              after: cursor,
              limit,
              waitMs: activeRef.current ? longPollMs : 0,
              ...(taskId === undefined ? {} : { taskId }),
              ...(types === undefined ? {} : { types }),
            },
            controller.signal,
          )
          if (cancelled) return
          if (response.nextCursor > cursor) cursor = response.nextCursor
          if (response.events.length > 0) {
            setEvents((previous) => mergeSwarmEvents(previous, response.events))
          }
          if (!initialized) {
            initialized = true
            setLoading(false)
          }
          setError(undefined)
          if (response.hasMore) continue
          if (!activeRef.current) {
            if (response.events.length === 0) break
            continue
          }
          await sleep(pollMs, controller.signal)
        } catch (caught) {
          if (cancelled || isAbortLike(caught)) return
          setLoading(false)
          setError(caught)
          if (!activeRef.current) break
          try {
            await sleep(pollMs * 2, controller.signal)
          } catch {
            return
          }
        }
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [enabled, swarmId, taskId, types, limit, pollMs, longPollMs, revision])

  return { events, loading, error, refresh }
}

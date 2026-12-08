/**
 * The window the log panel renders, as a pure fold over stream events.
 *
 * Separate from the hook that feeds it because the invariant is the part worth
 * testing: the window must answer the same question the REST read does — the
 * newest `limit` lines of the record — while new lines keep arriving, and it
 * must say in `truncated` when the beginning has fallen out rather than
 * pretending it is still there.
 */
import { MAX_LOG_LIMIT, type LogStreamEvent, type SandboxLogEntry } from '@corevelos/contract'

export type LogStreamStatus = 'off' | 'connecting' | 'live' | 'gone' | 'dropped'

export interface LogStreamState {
  status: LogStreamStatus
  /** The newest lines, oldest first — the same shape the REST read returns. */
  logs: readonly SandboxLogEntry[]
  /** Lines the record holds, not lines this window shows. */
  total: number
  /** Whether `logs` is a clipped view of `total`. */
  truncated: boolean
  /** The failure behind a `dropped`, for the header's tooltip. */
  error: unknown
}

export const IDLE_LOG_STREAM: LogStreamState = {
  status: 'off',
  logs: [],
  total: 0,
  truncated: false,
  error: undefined,
}

/**
 * Folds one stream event into the window.
 *
 * The cap is `MAX_LOG_LIMIT`, the same ceiling the REST read's widest window
 * offers: following for a day must not grow the console's memory without
 * bound.
 */
export function reduceLogEvent(state: LogStreamState, event: LogStreamEvent): LogStreamState {
  switch (event.type) {
    case 'snapshot':
      return {
        ...state,
        status: 'live',
        logs: event.logs,
        total: event.total,
        truncated: event.truncated,
      }
    case 'log': {
      const grown = [...state.logs, event.entry]
      const overflow = grown.length > MAX_LOG_LIMIT ? grown.length - MAX_LOG_LIMIT : 0
      return {
        ...state,
        status: 'live',
        logs: overflow > 0 ? grown.slice(overflow) : grown,
        total: state.total + 1,
        truncated: state.truncated || overflow > 0,
      }
    }
    case 'gone':
      return { ...state, status: 'gone' }
  }
}

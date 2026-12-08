import { useSyncExternalStore } from 'react'

/**
 * One clock for every countdown in the app.
 *
 * A deadline is a fixed instant the host already told us, so advancing a countdown
 * is arithmetic — not new information. Refetching once a second to make a number
 * change would be polling the API to do subtraction, and on a fleet of five hundred
 * rows it would be polling it five hundred times.
 *
 * So: a single interval, shared by every subscriber, started when the first
 * countdown mounts and cleared when the last one leaves. Nothing ticks on a screen
 * with no deadlines on it.
 *
 * The value is this browser's clock, not the host's. A skewed client therefore shows
 * a skewed countdown, which is why every countdown also carries the absolute instant
 * as reported by the service — the two disagreeing is the visible symptom.
 */

let now = Date.now()
const listeners = new Set<() => void>()
let timer: number | undefined

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (timer === undefined) {
    now = Date.now()
    timer = window.setInterval(() => {
      now = Date.now()
      for (const notify of listeners) notify()
    }, 1_000)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }
}

const snapshot = (): number => now

/** Re-renders the caller once a second. The value is `Date.now()` at the last tick. */
export function useClock(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

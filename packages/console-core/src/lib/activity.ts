import { create } from 'zustand'

/**
 * What this tab has done, in memory.
 *
 * This is deliberately **not** an audit log, and the capability registry says so:
 * it does not survive a reload and it cannot show an action taken from another tab,
 * another operator, or the CLI. It exists because an operator who just paused six
 * sandboxes needs to see that all six actually landed, and because every entry is
 * keyed by the same intent name a future agent runtime will use — so when that
 * runtime starts issuing operations, its work shows up here beside a human's
 * without any change to this file.
 *
 * A server-side event route replaces the store behind `useActivityStore` and the
 * feed component is untouched.
 */

export type ActivityStatus = 'pending' | 'succeeded' | 'failed'

export interface ActivityEvent {
  id: string
  atMs: number
  /** The intent name, e.g. `sandbox.pause` — stable, serializable, agent-visible. */
  intent: string
  /** One line, already written for a human. */
  label: string
  sandboxId?: string
  status: ActivityStatus
  durationMs?: number
  error?: { code: string; message: string }
}

/**
 * Old entries are dropped rather than kept forever: this is a session feed, and an
 * unbounded array behind a virtualized list is a slow memory leak.
 */
const MAX_EVENTS = 200

let counter = 0

/** Ids are React keys, not tokens — `crypto.randomUUID` needs a secure context. */
function nextId(): string {
  counter += 1
  return `ev-${Date.now().toString(36)}-${counter.toString(36)}`
}

interface ActivityState {
  /** Newest first, so the feed renders in order without reversing on every paint. */
  events: readonly ActivityEvent[]
  /** Records an in-flight action and returns its id. */
  begin: (event: { intent: string; label: string; sandboxId?: string }) => string
  /** Closes out an action. Unknown ids are ignored so a late settle cannot throw. */
  settle: (
    id: string,
    outcome: { status: Exclude<ActivityStatus, 'pending'>; error?: { code: string; message: string } },
  ) => void
  clear: () => void
}

export const useActivityStore = create<ActivityState>((set) => ({
  events: [],

  begin: ({ intent, label, sandboxId }) => {
    const id = nextId()
    set((state) => ({
      events: [
        { id, atMs: Date.now(), intent, label, sandboxId, status: 'pending' as const },
        ...state.events,
      ].slice(0, MAX_EVENTS),
    }))
    return id
  },

  settle: (id, outcome) => {
    set((state) => ({
      events: state.events.map((event) =>
        event.id === id
          ? {
              ...event,
              status: outcome.status,
              durationMs: Date.now() - event.atMs,
              error: outcome.error,
            }
          : event,
      ),
    }))
  },

  clear: () => set({ events: [] }),
}))

/** Reads the store outside React — the action runner is not a component. */
export const activity = {
  begin: (event: { intent: string; label: string; sandboxId?: string }) =>
    useActivityStore.getState().begin(event),
  settle: (
    id: string,
    outcome: { status: Exclude<ActivityStatus, 'pending'>; error?: { code: string; message: string } },
  ) => useActivityStore.getState().settle(id, outcome),
}

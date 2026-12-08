import { useVelosStore } from './store'

// Only pending HTTP admissions live here; entries release on success or failure.
// Keeping them outside the route prevents navigation from racing Stop with POST.
const admissions = new Map<string, Promise<unknown>>()
const key = (id: string, epoch: number): string => `${epoch}:${id}`

export async function trackVelosAdmission<T>(id: string, send: () => Promise<T>): Promise<T> {
  const idKey = key(id, useVelosStore.getState().epoch)
  const pending = send()
  admissions.set(idKey, pending)
  try { return await pending }
  finally { if (admissions.get(idKey) === pending) admissions.delete(idKey) }
}

/** Startup can be cancelled immediately. For an existing session, abort after
 * prompt admission so a slow preflight cannot start work after Stop succeeded. */
export async function interruptVelosTurn(id: string, interrupt: () => Promise<unknown>, refresh: () => void, waitForAdmission = true): Promise<void> {
  const store = useVelosStore.getState()
  const epoch = store.epoch
  const requestId = store.beginInterrupt(id)
  if (requestId === null) return
  const current = (): boolean => {
    const state = useVelosStore.getState()
    return state.epoch === epoch && state.turns[id]?.requestId === requestId && state.turns[id]?.stopping === true
  }
  if (waitForAdmission) {
    try { await admissions.get(key(id, epoch)) } catch { /* An ambiguous POST may still have been admitted. */ }
  }
  if (!current()) return
  try {
    await interrupt()
  } catch (error) {
    // A correlated abort event can confirm Stop even if its HTTP reply is lost.
    if (!current()) return
    store.failInterrupt(id, requestId)
    refresh()
    throw error
  }
  if (useVelosStore.getState().epoch !== epoch) return
  if (current()) store.cancelTurn(id)
  refresh()
}

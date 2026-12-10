import { create } from 'zustand'

import { useConsoleSessionStore } from '../../runtime/session-bridge'

/**
 * Fast client-side mirror of monotonic per-user Quickstart graduation.
 *
 * The PostgreSQL `user_onboarding_state` table is the durable source of truth
 * across browsers and devices; this `localStorage` cache lets returning
 * experienced users render `/machines` without waiting on `/api/v1/onboarding`
 * or risking a Quickstart flash during transient network errors.
 *
 * Nothing here is secret — only a boolean per user id saying "never auto-open
 * Quickstart again".
 */

export const ONBOARDING_STORAGE_KEY = 'corevelos.console.onboardingGraduated.v1'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function safeStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function readGraduatedUsers(
  storage: Pick<Storage, 'getItem'> | null | undefined = safeStorage(),
): Record<string, true> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(ONBOARDING_STORAGE_KEY)
    if (raw === null) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, true> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key.length > 0 && value === true) out[key] = true
    }
    return out
  } catch {
    return {}
  }
}

export function writeGraduatedUsers(
  map: Record<string, true>,
  storage: StorageLike | null | undefined = safeStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Full or blocked browser storage must not break console actions; the
    // server-side onboarding record remains authoritative.
  }
}

interface OnboardingLocalState {
  graduatedByUser: Record<string, true>
  markGraduated: (userId: string) => void
}

export const useOnboardingStore = create<OnboardingLocalState>((set, get) => ({
  graduatedByUser: readGraduatedUsers(),
  markGraduated: (userId) => {
    const id = userId.trim()
    if (!id || get().graduatedByUser[id] === true) return
    const next: Record<string, true> = { ...get().graduatedByUser, [id]: true }
    writeGraduatedUsers(next)
    set({ graduatedByUser: next })
  },
}))

export function markCurrentUserGraduated(): void {
  const userId = useConsoleSessionStore.getState().userId
  if (userId) useOnboardingStore.getState().markGraduated(userId)
}

export function useIsUserGraduatedLocal(userId: string | null): boolean {
  return useOnboardingStore((state) => (userId ? state.graduatedByUser[userId] === true : false))
}

import { create } from 'zustand'

/**
 * Neutral reactive session bridge consumed by `@corevelos/console-core`.
 *
 * Both external OIDC/OAuth shells and the self-hosted shell (local
 * email/password, API key, or no-auth mode) sync their session state into this
 * store so shared hooks, workspace state, networking panels, settings, and PTY
 * transports never import Cloud-specific auth code.
 */
export interface ConsoleSessionState {
  readonly hydrated: boolean
  readonly authenticated: boolean
  readonly userId: string | null
  readonly scopeId: string | null
  readonly organizationId: string | null
  readonly role: string | null
  readonly actorLabel: string | null
  readonly actorEmail: string | null
  readonly actorName: string | null
  readonly emailVerified: boolean
  readonly authenticationMethod: string | null
  readonly token: string | null
  readonly renewable: boolean
  readonly refreshing: boolean
  /** True when the deployment supports cookie/session auth without a bearer token in memory. */
  readonly cookieSession: boolean
}

const INITIAL_SESSION: ConsoleSessionState = {
  hydrated: false,
  authenticated: false,
  userId: null,
  scopeId: null,
  organizationId: null,
  role: null,
  actorLabel: null,
  actorEmail: null,
  actorName: null,
  emailVerified: false,
  authenticationMethod: null,
  token: null,
  renewable: false,
  refreshing: false,
  cookieSession: false,
}

export const useConsoleSessionStore = create<ConsoleSessionState>(() => INITIAL_SESSION)

export function syncConsoleSession(next: Partial<ConsoleSessionState>): void {
  useConsoleSessionStore.setState(next)
}

export function resetConsoleSession(): void {
  useConsoleSessionStore.setState(INITIAL_SESSION)
}

export function getConsoleToken(): string | null {
  return useConsoleSessionStore.getState().token
}

export function isConsoleSessionRenewable(): boolean {
  const state = useConsoleSessionStore.getState()
  return state.renewable || state.cookieSession
}

interface ConsoleSessionActions {
  refreshSession: () => Promise<boolean>
  signOut: (reason?: string) => void
}

let sessionActions: ConsoleSessionActions = {
  refreshSession: async () => false,
  signOut: () => {},
}

export function configureConsoleSessionActions(actions: Partial<ConsoleSessionActions>): void {
  sessionActions = { ...sessionActions, ...actions }
}

export function refreshConsoleSession(): Promise<boolean> {
  return sessionActions.refreshSession()
}

export function signOutConsoleSession(reason?: string): void {
  sessionActions.signOut(reason)
}

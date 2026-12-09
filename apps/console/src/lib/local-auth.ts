import {
  API_PREFIX,
  LocalAuthSessionSchema,
  LocalAuthStatusResponseSchema,
  type LocalAuthMode,
} from '@corevelos/contract'
import { create } from 'zustand'

import { configureApiClient } from '@corevelos/console-core/lib/api/client'
import { ApiError } from '@corevelos/console-core/lib/api/errors'
import { configureConsoleEnv } from '@corevelos/console-core/runtime/env'
import {
  configureConsoleSessionActions,
  syncConsoleSession,
} from '@corevelos/console-core/runtime/session-bridge'

export interface LocalAuthUser {
  id: string
  email: string
}

export interface LocalAuthState {
  hydrated: boolean
  mode: LocalAuthMode
  needsSetup: boolean
  authenticated: boolean
  user: LocalAuthUser | null
  notice: string | null
  hydrate: () => Promise<void>
  setup: (email: string, password: string) => Promise<void>
  login: (email: string, password: string) => Promise<void>
  loginWithApiKey: (apiKey: string) => Promise<void>
  signOut: (notice?: string) => Promise<void>
}

const rawApiBase = (import.meta as { env?: Record<string, string> }).env?.VITE_API_BASE_URL?.trim()
const API_BASE = (rawApiBase && rawApiBase.length > 0 ? rawApiBase : API_PREFIX).replace(/\/$/, '')
const CSRF_COOKIE_NAME = 'cv-csrf'

function readCsrfCookie(): string | null {
  if (typeof document === 'undefined') return null
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() === CSRF_COOKIE_NAME) {
      return decodeURIComponent(part.slice(eq + 1).trim())
    }
  }
  return null
}

async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const method = (init.method ?? 'GET').toUpperCase()
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = readCsrfCookie()
    if (csrf) headers.set('x-csrf-token', csrf)
  }
  return fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    credentials: 'include',
  })
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string } }
    if (data?.error?.message) return data.error.message
  } catch {
    // ignore non-json error body
  }
  return fallback
}

function mirrorToCoreBridge(state: Pick<LocalAuthState, 'hydrated' | 'authenticated' | 'user' | 'mode'>): void {
  syncConsoleSession({
    hydrated: state.hydrated,
    authenticated: state.authenticated,
    userId: state.user?.id ?? null,
    scopeId: state.user?.id ?? null,
    organizationId: null,
    role: 'owner',
    actorLabel: state.user?.email ?? null,
    actorEmail: state.user?.email ?? null,
    actorName: state.user?.email ?? null,
    emailVerified: true,
    authenticationMethod: state.mode,
    token: null,
    renewable: false,
    refreshing: false,
    cookieSession: true,
  })
}

export const useLocalAuthStore = create<LocalAuthState>((set, get) => ({
  hydrated: false,
  mode: 'local',
  needsSetup: false,
  authenticated: false,
  user: null,
  notice: null,

  hydrate: async () => {
    try {
      const res = await authFetch('/auth/status')
      if (!res.ok) {
        const next = { hydrated: true, mode: 'local' as const, needsSetup: false, authenticated: false, user: null }
        set(next)
        mirrorToCoreBridge(next)
        return
      }
      const status = LocalAuthStatusResponseSchema.parse(await res.json())
      const next = {
        hydrated: true,
        mode: status.mode,
        needsSetup: status.needsSetup,
        authenticated: status.authenticated,
        user: status.user,
      }
      set(next)
      mirrorToCoreBridge(next)
    } catch {
      const next = { hydrated: true, mode: 'local' as const, needsSetup: false, authenticated: false, user: null }
      set(next)
      mirrorToCoreBridge(next)
    }
  },

  setup: async (email, password) => {
    const res = await authFetch('/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    })
    if (!res.ok) {
      throw new ApiError({
        status: res.status,
        code: 'bad_request',
        message: await parseErrorMessage(res, 'Could not create admin account.'),
      })
    }
    const session = LocalAuthSessionSchema.parse(await res.json())
    const next = {
      hydrated: true,
      mode: session.mode,
      needsSetup: false,
      authenticated: session.authenticated,
      user: session.user,
      notice: null,
    }
    set(next)
    mirrorToCoreBridge(next)
  },

  login: async (email, password) => {
    const res = await authFetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    })
    if (!res.ok) {
      throw new ApiError({
        status: res.status,
        code: 'unauthorized',
        message: await parseErrorMessage(res, 'Invalid email or password.'),
      })
    }
    const session = LocalAuthSessionSchema.parse(await res.json())
    const next = {
      hydrated: true,
      mode: session.mode,
      needsSetup: false,
      authenticated: session.authenticated,
      user: session.user,
      notice: null,
    }
    set(next)
    mirrorToCoreBridge(next)
  },

  loginWithApiKey: async (apiKey) => {
    const res = await authFetch('/auth/api-key', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    })
    if (!res.ok) {
      throw new ApiError({
        status: res.status,
        code: 'unauthorized',
        message: await parseErrorMessage(res, 'Invalid or revoked API key.'),
      })
    }
    const session = LocalAuthSessionSchema.parse(await res.json())
    const next = {
      hydrated: true,
      mode: session.mode,
      needsSetup: false,
      authenticated: session.authenticated,
      user: session.user,
      notice: null,
    }
    set(next)
    mirrorToCoreBridge(next)
  },

  signOut: async (notice?: string) => {
    try {
      await authFetch('/auth/logout', { method: 'POST' })
    } catch {
      // always clear local UI state even if server is unreachable
    }
    const mode = get().mode
    const next = {
      hydrated: true,
      mode,
      needsSetup: false,
      authenticated: false,
      user: null,
      notice: notice ?? null,
    }
    set(next)
    mirrorToCoreBridge(next)
  },
}))

/** Boot-time wiring between the OSS local auth store and `@corevelos/console-core`. */
export function initOssConsoleRuntime(): void {
  configureConsoleEnv({
    apiBaseUrl: API_BASE,
    csrfCookieName: CSRF_COOKIE_NAME,
    fleetPollMs: 10_000,
    isDev: Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV),
    usesCookieAuth: true,
  })

  configureConsoleSessionActions({
    signOut: (reason) => {
      void useLocalAuthStore.getState().signOut(reason)
    },
    refreshSession: async () => {
      // Local sessions don't rotate in the background; clear state and return false.
      const prev = useLocalAuthStore.getState()
      if (prev.authenticated) {
        const next = {
          hydrated: true,
          mode: prev.mode,
          needsSetup: false,
          authenticated: false,
          user: null,
          notice: 'Your session expired. Sign in again to continue.',
        }
        useLocalAuthStore.setState(next)
        mirrorToCoreBridge(next)
      }
      return false
    },
  })

  configureApiClient({
    getToken: () => null,
    useCookieAuth: true,
    onUnauthorized: async () => {
      const prev = useLocalAuthStore.getState()
      if (prev.authenticated) {
        const next = {
          hydrated: true,
          mode: prev.mode,
          needsSetup: false,
          authenticated: false,
          user: null,
          notice: 'Your session expired. Sign in again to continue.',
        }
        useLocalAuthStore.setState(next)
        mirrorToCoreBridge(next)
      }
      return false
    },
  })
}

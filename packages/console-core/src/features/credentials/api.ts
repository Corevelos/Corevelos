/**
 * AI agent credential profiles, accounts and guided subscription sign-in relay.
 *
 * Secrets are write-only at the API boundary: this module sends them in request
 * bodies only and never stores them in query data or component state after a
 * mutation completes.
 */
import {
  AgentCredentialAccountSchema,
  AgentCredentialProfileSchema,
  AgentLoginSessionSchema,
  ListAgentCredentialAccountsResponseSchema,
  ListAgentCredentialProfilesResponseSchema,
  ListAgentCredentialProvidersResponseSchema,
  TestAgentCredentialAccountResponseSchema,
  type AddAgentCredentialAccountBody,
  type AgentCredentialProfile,
  type AgentLoginSession,
  type StartAgentLoginBody,
  type SubmitAgentLoginBody,
} from '@corevelos/contract'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { useConsoleSessionStore } from '../../runtime/session-bridge'

const CREDENTIALS = '/agent-credentials'

function profilePath(profileId: string, suffix = ''): string {
  return `${CREDENTIALS}/profiles/${encodeURIComponent(profileId)}${suffix}`
}

function accountPath(accountId: string, suffix = ''): string {
  return `${CREDENTIALS}/accounts/${encodeURIComponent(accountId)}${suffix}`
}

function loginPath(sessionId: string, suffix = ''): string {
  return `${CREDENTIALS}/login-sessions/${encodeURIComponent(sessionId)}${suffix}`
}

function useViewerScope() {
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  return { userId, organizationId, role }
}

export const credentialKeys = {
  all: ['agent-credentials'] as const,
  providers: ['agent-credentials', 'providers'] as const,
  profilesAll: ['agent-credentials', 'profiles'] as const,
  profiles: ['agent-credentials', 'profiles'] as const,
  profile: (profileRef: string) => ['agent-credentials', 'profile', profileRef] as const,
  accounts: (profileRef: string) => ['agent-credentials', 'accounts', profileRef] as const,
  loginsAll: ['agent-credentials', 'login'] as const,
  login: (sessionId: string) => ['agent-credentials', 'login', sessionId] as const,
}

// ── Requests ────────────────────────────────────────────────────────────────

export const listAgentCredentialProviders = (signal?: AbortSignal) =>
  apiRequest(ListAgentCredentialProvidersResponseSchema, {
    path: `${CREDENTIALS}/providers`,
    signal,
  })

export const listAgentCredentialProfiles = (signal?: AbortSignal) =>
  apiRequest(ListAgentCredentialProfilesResponseSchema, {
    path: `${CREDENTIALS}/profiles`,
    signal,
  })

export const createAgentCredentialProfile = (
  body: { name: string; copyFrom?: string },
  signal?: AbortSignal,
) =>
  apiRequest(AgentCredentialProfileSchema, {
    method: 'POST',
    path: `${CREDENTIALS}/profiles`,
    body,
    signal,
  })

export const getAgentCredentialProfile = (profileRef: string, signal?: AbortSignal) =>
  apiRequest(AgentCredentialProfileSchema, { path: profilePath(profileRef), signal })

export const updateAgentCredentialProfile = (
  profileRef: string,
  body: { name: string },
  signal?: AbortSignal,
) =>
  apiRequest(AgentCredentialProfileSchema, {
    method: 'PATCH',
    path: profilePath(profileRef),
    body,
    signal,
  })

export const deleteAgentCredentialProfile = (profileRef: string, signal?: AbortSignal) =>
  apiRequestVoid({
    method: 'DELETE',
    path: profilePath(profileRef),
    signal,
  })

export const setDefaultAgentCredentialProfile = (profileRef: string, signal?: AbortSignal) =>
  apiRequest(AgentCredentialProfileSchema, {
    method: 'POST',
    path: profilePath(profileRef, '/default'),
    signal,
  })

export const listAgentCredentialAccounts = (profileRef: string, signal?: AbortSignal) =>
  apiRequest(ListAgentCredentialAccountsResponseSchema, {
    path: profilePath(profileRef, '/accounts'),
    signal,
  })

export const addAgentCredentialAccount = (
  body: AddAgentCredentialAccountBody,
  signal?: AbortSignal,
) =>
  apiRequest(AgentCredentialAccountSchema, {
    method: 'POST',
    path: `${CREDENTIALS}/accounts`,
    body,
    signal,
  })

export const deleteAgentCredentialAccount = (accountId: string, signal?: AbortSignal) =>
  apiRequestVoid({
    method: 'DELETE',
    path: accountPath(accountId),
    signal,
  })

export const activateAgentCredentialAccount = (accountId: string, signal?: AbortSignal) =>
  apiRequest(AgentCredentialAccountSchema, {
    method: 'POST',
    path: accountPath(accountId, '/activate'),
    signal,
  })

export const testAgentCredentialAccount = (accountId: string, signal?: AbortSignal) =>
  apiRequest(TestAgentCredentialAccountResponseSchema, {
    method: 'POST',
    path: accountPath(accountId, '/test'),
    signal,
  })

export const startAgentLogin = (body: StartAgentLoginBody, signal?: AbortSignal) =>
  apiRequest(AgentLoginSessionSchema, {
    method: 'POST',
    path: `${CREDENTIALS}/login-sessions`,
    body,
    signal,
  })

export const getAgentLogin = (sessionId: string, signal?: AbortSignal) =>
  apiRequest(AgentLoginSessionSchema, { path: loginPath(sessionId), signal })

export const submitAgentLogin = (
  sessionId: string,
  body: SubmitAgentLoginBody,
  signal?: AbortSignal,
) =>
  apiRequest(AgentLoginSessionSchema, {
    method: 'POST',
    path: loginPath(sessionId, '/submit'),
    body,
    signal,
  })

export const cancelAgentLogin = (sessionId: string, signal?: AbortSignal) =>
  apiRequest(AgentLoginSessionSchema, {
    method: 'DELETE',
    path: loginPath(sessionId),
    signal,
  })

// ── Queries ─────────────────────────────────────────────────────────────────

export function useAgentCredentialProviders(enabled = true) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...credentialKeys.providers, viewer],
    queryFn: ({ signal }) => listAgentCredentialProviders(signal),
    select: (response) => response.providers,
    enabled,
    staleTime: 5 * 60_000,
  })
}

export function useAgentCredentialProfiles(enabled = true) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...credentialKeys.profiles, viewer],
    queryFn: ({ signal }) => listAgentCredentialProfiles(signal),
    select: (response) => response.profiles,
    enabled,
    staleTime: 3_000,
  })
}

export function useAgentLoginSession(sessionId: string | null, enabled = true) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...credentialKeys.login(sessionId ?? ''), viewer],
    queryFn: ({ signal }) => getAgentLogin(sessionId!, signal),
    enabled: enabled && sessionId !== null && sessionId.length > 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'starting' || status === 'pending' ? 2_000 : false
    },
  })
}

// ── Mutations ───────────────────────────────────────────────────────────────

function useInvalidateCredentialProfiles() {
  const queryClient = useQueryClient()
  return () => {
    void queryClient.invalidateQueries({ queryKey: credentialKeys.profilesAll })
    void queryClient.invalidateQueries({ queryKey: ['agent-credentials', 'accounts'] })
  }
}

export function useCreateAgentCredentialProfile() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation<AgentCredentialProfile, unknown, { name: string; copyFrom?: string }>({
    mutationFn: (body) => createAgentCredentialProfile(body),
    onSuccess: () => invalidate(),
  })
}

export function useRenameAgentCredentialProfile() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation<AgentCredentialProfile, unknown, { profileId: string; name: string }>({
    mutationFn: ({ profileId, name }) => updateAgentCredentialProfile(profileId, { name }),
    onSuccess: () => invalidate(),
  })
}

export function useDeleteAgentCredentialProfile() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation<void, unknown, string>({
    mutationFn: (profileId) => deleteAgentCredentialProfile(profileId),
    onSuccess: () => invalidate(),
  })
}

export function useSetDefaultAgentCredentialProfile() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation<AgentCredentialProfile, unknown, string>({
    mutationFn: (profileId) => setDefaultAgentCredentialProfile(profileId),
    onSuccess: () => invalidate(),
  })
}

export function useAddAgentCredentialAccount() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation({
    mutationFn: (body: AddAgentCredentialAccountBody) => addAgentCredentialAccount(body),
    onSuccess: () => invalidate(),
  })
}

export function useDeleteAgentCredentialAccount() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation<void, unknown, string>({
    mutationFn: (accountId) => deleteAgentCredentialAccount(accountId),
    onSuccess: () => invalidate(),
  })
}

export function useActivateAgentCredentialAccount() {
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation({
    mutationFn: (accountId: string) => activateAgentCredentialAccount(accountId),
    onSuccess: () => invalidate(),
  })
}

export function useTestAgentCredentialAccount() {
  return useMutation({
    mutationFn: (accountId: string) => testAgentCredentialAccount(accountId),
  })
}

export function useStartAgentLogin() {
  const queryClient = useQueryClient()
  const viewer = useViewerScope()
  return useMutation<AgentLoginSession, unknown, StartAgentLoginBody>({
    mutationFn: (body) => startAgentLogin(body),
    onSuccess: (session) => {
      queryClient.setQueryData([...credentialKeys.login(session.id), viewer], session)
      void queryClient.invalidateQueries({ queryKey: credentialKeys.loginsAll })
    },
  })
}

export function useSubmitAgentLogin() {
  const queryClient = useQueryClient()
  const viewer = useViewerScope()
  const invalidate = useInvalidateCredentialProfiles()
  return useMutation<AgentLoginSession, unknown, { sessionId: string; input: string }>({
    mutationFn: ({ sessionId, input }) => submitAgentLogin(sessionId, { input }),
    onSuccess: (session) => {
      queryClient.setQueryData([...credentialKeys.login(session.id), viewer], session)
      void queryClient.invalidateQueries({ queryKey: credentialKeys.login(session.id) })
      if (session.status === 'completed') invalidate()
    },
  })
}

export function useCancelAgentLogin() {
  const queryClient = useQueryClient()
  const viewer = useViewerScope()
  return useMutation<AgentLoginSession, unknown, string>({
    mutationFn: (sessionId) => cancelAgentLogin(sessionId),
    onSuccess: (session) => {
      queryClient.setQueryData([...credentialKeys.login(session.id), viewer], session)
      void queryClient.invalidateQueries({ queryKey: credentialKeys.login(session.id) })
    },
  })
}

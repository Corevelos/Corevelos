import {
  GitHubBranchesResponseSchema,
  GitHubConnectUrlSchema,
  GitHubInstallationSchema,
  GitHubRepositoriesResponseSchema,
  HostedReleaseSchema,
  HostedPortSuggestionSchema,
  HostedPublicGitHubRepoSchema,
  HostedServiceSchema,
  HostedServiceSourceSchema,
  HostingConnectorSchema,
  HostingListSchema,
  ResizeHostedServiceResponseSchema,
  ResolveHostedImageResponseSchema,
  type CreateHostedService,
  type HostedPortSuggestionRequest,
  type ResizeHostedService,
  type ResolveHostedImageRequest,
} from '@corevelos/contract'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'

export const hostingPath = '/hosting/services'
export const githubHostingPath = '/hosting/github'
export type HostingCapabilities = z.infer<typeof HostingListSchema>
export const hostingKeys = {
  all: ['hosting-services'] as const,
  domains: (id: string) => ['hosting-domains', id] as const,
  githubInstallations: ['hosting-github-installations'] as const,
}

export function useHostedService(id: string) {
  const user = useConsoleSessionStore(state => state.userId ?? undefined)
  const organization = useConsoleSessionStore(state => state.organizationId)
  const role = useConsoleSessionStore(state => state.role ?? undefined)
  return useQuery({
    queryKey: [...hostingKeys.all, 'service', id, user, organization, role],
    queryFn: ({ signal }) => apiRequest(HostedServiceSchema, { path: `${hostingPath}/${id}`, signal }),
    retry: false,
  })
}

export function useHosting(
  projectId: string | null | undefined,
  options: { live?: boolean } = {},
) {
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  const live = options.live !== false
  return useQuery({
    queryKey: [...hostingKeys.all, projectId, userId, organizationId, role],
    enabled: Boolean(projectId),
    queryFn: ({ signal }) =>
      apiRequest(HostingListSchema, { path: hostingPath, query: { projectId }, signal }),
    retry: false,
    staleTime: 5_000,
    // Background viewers stay quiet unless a binding or deployment is actually in flight.
    refetchInterval: (query) => {
      const busy = query.state.data?.services.some(service =>
        service.pendingSandboxId || service.latestDeployment?.status === 'queued' ||
        service.latestDeployment?.status === 'deploying')
      if (busy) return 3_000
      return live ? 15_000 : false
    },
    ...(live ? {} : { refetchOnWindowFocus: false as const }),
  })
}

export const createHostedService = (body: CreateHostedService, requireNew = false) =>
  apiRequest(HostedServiceSchema, { method: 'POST', path: hostingPath, query: requireNew ? { requireNew: true } : undefined, body })

export const bindHostedService = (id: string, sandboxId: string, startConnector = true, initial = false) =>
  apiRequest(HostingConnectorSchema, {
    method: 'PUT',
    path: `${hostingPath}/${id}/binding`,
    query: initial ? { initial: true } : undefined,
    body: { sandboxId, startConnector },
  })

export function useGitHubInstallations(enabled: boolean) {
  const userId = useConsoleSessionStore(state => state.userId)
  const organizationId = useConsoleSessionStore(state => state.organizationId)
  return useQuery({
    queryKey: [...hostingKeys.githubInstallations, userId, organizationId],
    enabled,
    queryFn: ({ signal }) => apiRequest(z.array(GitHubInstallationSchema), { path: `${githubHostingPath}/installations`, signal }),
    retry: false,
    staleTime: 10_000,
  })
}

export function useGitHubRepositories(installationId: number | undefined, searchQuery: string) {
  const userId = useConsoleSessionStore(state => state.userId)
  const organizationId = useConsoleSessionStore(state => state.organizationId)
  return useQuery({
    queryKey: [...hostingKeys.githubInstallations, 'repos', installationId, searchQuery, userId, organizationId],
    enabled: Boolean(installationId),
    queryFn: ({ signal }) => apiRequest(GitHubRepositoriesResponseSchema, {
      path: `${githubHostingPath}/installations/${installationId}/repositories`,
      query: { q: searchQuery.trim() || undefined },
      signal,
    }),
    retry: false,
    staleTime: 15_000,
  })
}

export function useGitHubBranches(installationId: number | undefined, repository: string) {
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const parts = repository.split('/')
  const valid = Boolean(installationId && parts.length === 2 && parts[0] && parts[1])
  return useQuery({
    queryKey: [...hostingKeys.githubInstallations, 'branches', installationId, repository, userId, organizationId],
    enabled: valid,
    queryFn: ({ signal }) => apiRequest(GitHubBranchesResponseSchema, {
      path: `${githubHostingPath}/installations/${installationId}/repos/${encodeURIComponent(parts[0]!)}/${encodeURIComponent(parts[1]!)}/branches`,
      signal,
    }),
    retry: false,
    staleTime: 15_000,
  })
}

export function useGitHubPortSuggestion(request: HostedPortSuggestionRequest | undefined) {
  const user = useConsoleSessionStore(state => state.userId ?? undefined)
  const organization = useConsoleSessionStore(state => state.organizationId)
  const role = useConsoleSessionStore(state => state.role ?? undefined)
  const [debounced, setDebounced] = useState<HostedPortSuggestionRequest>()
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(request), 400)
    return () => window.clearTimeout(timer)
  }, [request])
  const current = request === debounced ? request : undefined
  const query = useQuery({
    queryKey: [...hostingKeys.githubInstallations, 'port', user, organization, role, current],
    enabled: Boolean(current),
    queryFn: ({ signal }) => apiRequest(HostedPortSuggestionSchema, {
      method: 'POST', path: `${githubHostingPath}/port-suggestion`, body: current, signal,
    }),
    retry: false,
    staleTime: 30_000,
  })
  return {
    suggestion: current ? query.data : undefined,
    checking: Boolean(request && (!current || query.isPending)),
    unavailable: Boolean(current && query.isError),
  }
}

export const startGitHubConnect = (body: { projectId?: string, serviceId?: string }) =>
  apiRequest(GitHubConnectUrlSchema, { method: 'POST', path: `${githubHostingPath}/connect`, body })

export const inspectPublicGitHubRepo = (projectId: string, repository: string, signal?: AbortSignal) =>
  apiRequest(HostedPublicGitHubRepoSchema, {
    path: `${githubHostingPath}/public-repo`,
    query: { projectId, repository },
    signal,
  })

export const resolveHostedImage = (body: ResolveHostedImageRequest, signal?: AbortSignal) =>
  apiRequest(ResolveHostedImageResponseSchema, {
    method: 'POST',
    path: '/hosting/images/resolve',
    body,
    signal,
  })

export const disconnectGitHubInstallation = (installationId: number) =>
  apiRequestVoid({ method: 'DELETE', path: `${githubHostingPath}/installations/${installationId}` })

export const redeployHostedService = (serviceId: string, requestId: string) =>
  apiRequest(HostedReleaseSchema, { method: 'POST', path: `${hostingPath}/${serviceId}/redeploy`, body: { requestId } })

export const resizeHostedService = (serviceId: string, body: ResizeHostedService) =>
  apiRequest(ResizeHostedServiceResponseSchema, { method: 'POST', path: `${hostingPath}/${serviceId}/resize`, body })

export const updateHostedServiceSource = (serviceId: string, body: z.input<typeof HostedServiceSourceSchema> | Record<string, unknown>) =>
  apiRequest(HostedServiceSourceSchema, { method: 'PUT', path: `${hostingPath}/${serviceId}/source`, body })

export const deleteHostedServiceSource = (serviceId: string) =>
  apiRequestVoid({ method: 'DELETE', path: `${hostingPath}/${serviceId}/source` })

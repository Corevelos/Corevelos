/**
 * Agent swarm orchestration data layer for the console.
 *
 * A swarm fans one prompt list across worker sandboxes and can collect patches,
 * integrate them into a base sandbox, run a verify command, and expose a preview.
 * Polling intervals adapt to whether a swarm is still active so a finished swarm
 * does not keep spending the console's request budget.
 */
import {
  AgentInterruptResponseSchema,
  ListSwarmsResponseSchema,
  SwarmDetailSchema,
  SwarmEventsResponseSchema,
  SwarmTaskPatchSchema,
  SwarmTaskSchema,
  SwarmTaskSteerResponseSchema,
  type CreateSwarmBody,
  type SwarmDetail,
  type SwarmStatus,
} from '@corevelos/contract'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'

import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { useConsoleSessionStore } from '../../runtime/session-bridge'

const SWARMS = '/swarms'

export const SWARM_ACTIVE_STATUSES: ReadonlySet<SwarmStatus> = new Set([
  'queued',
  'provisioning',
  'running',
  'integrating',
])

export const SWARM_TERMINAL_STATUSES: ReadonlySet<SwarmStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
])

function swarmPath(swarmId: string, suffix = ''): string {
  return `${SWARMS}/${encodeURIComponent(swarmId)}${suffix}`
}

function useViewerScope() {
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  return { userId, organizationId, role }
}

export function newSwarmIdempotencyKey(): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `console-swarm-${uuid}`
}

export const swarmKeys = {
  all: ['swarms'] as const,
  lists: ['swarms', 'list'] as const,
  list: (status?: SwarmStatus) => ['swarms', 'list', status ?? 'all'] as const,
  details: ['swarms', 'detail'] as const,
  detail: (swarmId: string) => ['swarms', 'detail', swarmId] as const,
  events: (swarmId: string, query: Record<string, unknown>) =>
    ['swarms', 'events', swarmId, query] as const,
  eventsAll: (swarmId: string) => ['swarms', 'events', swarmId] as const,
  patches: ['swarms', 'patch'] as const,
  patch: (swarmId: string, taskId: string) =>
    ['swarms', 'patch', swarmId, taskId] as const,
}

// ── Requests ────────────────────────────────────────────────────────────────

export const createSwarm = (body: CreateSwarmBody, idempotencyKey?: string) =>
  apiRequest(SwarmDetailSchema, {
    method: 'POST',
    path: SWARMS,
    body: idempotencyKey === undefined ? body : { ...body, idempotencyKey },
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  })

export const listSwarms = (
  query: { status?: SwarmStatus; limit?: number; beforeCreatedAt?: number } = {},
  signal?: AbortSignal,
) =>
  apiRequest(ListSwarmsResponseSchema, {
    path: SWARMS,
    query: {
      status: query.status,
      limit: query.limit,
      beforeCreatedAt: query.beforeCreatedAt,
    },
    signal,
  })

export const getSwarm = (swarmId: string, signal?: AbortSignal) =>
  apiRequest(SwarmDetailSchema, { path: swarmPath(swarmId), signal })

export const deleteSwarm = (swarmId: string) =>
  apiRequestVoid({ method: 'DELETE', path: swarmPath(swarmId) })

export const collectSwarm = (swarmId: string, signal?: AbortSignal) =>
  apiRequest(SwarmDetailSchema, {
    method: 'POST',
    path: swarmPath(swarmId, '/collect'),
    signal,
  })

export const cancelSwarm = (
  swarmId: string,
  body: { killSandboxes?: boolean } = {},
  signal?: AbortSignal,
) =>
  apiRequest(SwarmDetailSchema, {
    method: 'POST',
    path: swarmPath(swarmId, '/cancel'),
    body,
    signal,
  })

export const getSwarmTask = (swarmId: string, taskId: string, signal?: AbortSignal) =>
  apiRequest(SwarmTaskSchema, {
    path: swarmPath(swarmId, `/tasks/${encodeURIComponent(taskId)}`),
    signal,
  })

export const getSwarmTaskPatch = (
  swarmId: string,
  taskId: string,
  signal?: AbortSignal,
) =>
  apiRequest(SwarmTaskPatchSchema, {
    path: swarmPath(swarmId, `/tasks/${encodeURIComponent(taskId)}/patch`),
    signal,
  })

export const steerSwarmTask = (
  swarmId: string,
  taskId: string,
  prompt: string,
  signal?: AbortSignal,
) =>
  apiRequest(SwarmTaskSteerResponseSchema, {
    method: 'POST',
    path: swarmPath(swarmId, `/tasks/${encodeURIComponent(taskId)}/steer`),
    body: { prompt },
    signal,
  })

export const interruptSwarmTask = (
  swarmId: string,
  taskId: string,
  signal?: AbortSignal,
) =>
  apiRequest(AgentInterruptResponseSchema, {
    method: 'POST',
    path: swarmPath(swarmId, `/tasks/${encodeURIComponent(taskId)}/interrupt`),
    signal,
  })

export const listSwarmEvents = (
  swarmId: string,
  query: {
    after?: number
    limit?: number
    waitMs?: number
    taskId?: string
    types?: string
  } = {},
  signal?: AbortSignal,
) =>
  apiRequest(SwarmEventsResponseSchema, {
    path: swarmPath(swarmId, '/events'),
    query: {
      after: query.after,
      limit: query.limit,
      waitMs: query.waitMs,
      taskId: query.taskId,
      types: query.types,
    },
    signal,
  })

// ── Queries ─────────────────────────────────────────────────────────────────

export function useSwarms(status?: SwarmStatus, options: { enabled?: boolean } = {}) {
  const viewer = useViewerScope()
  const enabled = options.enabled ?? true
  return useInfiniteQuery({
    queryKey: [...swarmKeys.list(status), viewer],
    enabled,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) =>
      listSwarms(
        {
          ...(status === undefined ? {} : { status }),
          limit: 50,
          ...(pageParam === undefined ? {} : { beforeCreatedAt: pageParam }),
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 2_000,
    refetchInterval: (query) => {
      const swarms = query.state.data?.pages.flatMap((page) => page.swarms) ?? []
      return swarms.some((swarm) => SWARM_ACTIVE_STATUSES.has(swarm.status)) ? 3_000 : 15_000
    },
  })
}

export function useSwarm(swarmId: string | null, enabled = true) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...swarmKeys.detail(swarmId ?? ''), viewer],
    queryFn: ({ signal }) => getSwarm(swarmId!, signal),
    enabled: enabled && swarmId !== null && swarmId.length > 0,
    staleTime: 1_000,
    refetchInterval: (query) => {
      const status = query.state.data?.swarm.status
      return status !== undefined && SWARM_ACTIVE_STATUSES.has(status) ? 2_500 : false
    },
  })
}

export function useSwarmTaskPatch(swarmId: string | null, taskId: string | null) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...swarmKeys.patch(swarmId ?? '', taskId ?? ''), viewer],
    queryFn: ({ signal }) => getSwarmTaskPatch(swarmId!, taskId!, signal),
    enabled: swarmId !== null && taskId !== null,
    staleTime: 5_000,
  })
}

// ── Mutations ───────────────────────────────────────────────────────────────

export interface CreateSwarmVariables {
  body: CreateSwarmBody
  idempotencyKey?: string
}

export function useCreateSwarm() {
  const queryClient = useQueryClient()
  const viewer = useViewerScope()
  return useMutation<SwarmDetail, unknown, CreateSwarmVariables>({
    mutationFn: ({ body, idempotencyKey }) => createSwarm(body, idempotencyKey ?? newSwarmIdempotencyKey()),
    onSuccess: (detail) => {
      queryClient.setQueryData([...swarmKeys.detail(detail.swarm.id), viewer], detail)
      void queryClient.invalidateQueries({ queryKey: swarmKeys.lists })
    },
  })
}

export function useCollectSwarm() {
  const queryClient = useQueryClient()
  const viewer = useViewerScope()
  return useMutation<SwarmDetail, unknown, string>({
    mutationFn: (swarmId) => collectSwarm(swarmId),
    onSuccess: (detail) => {
      queryClient.setQueryData([...swarmKeys.detail(detail.swarm.id), viewer], detail)
      void queryClient.invalidateQueries({ queryKey: swarmKeys.eventsAll(detail.swarm.id) })
      void queryClient.invalidateQueries({ queryKey: swarmKeys.patches })
      void queryClient.invalidateQueries({ queryKey: swarmKeys.lists })
    },
  })
}

export function useCancelSwarm() {
  const queryClient = useQueryClient()
  const viewer = useViewerScope()
  return useMutation<SwarmDetail, unknown, { swarmId: string; killSandboxes?: boolean }>({
    mutationFn: ({ swarmId, killSandboxes }) =>
      cancelSwarm(swarmId, killSandboxes === undefined ? {} : { killSandboxes }),
    onSuccess: (detail, variables) => {
      queryClient.setQueryData([...swarmKeys.detail(detail.swarm.id), viewer], detail)
      void queryClient.invalidateQueries({ queryKey: swarmKeys.eventsAll(variables.swarmId) })
      void queryClient.invalidateQueries({ queryKey: swarmKeys.lists })
    },
  })
}

export function useDeleteSwarm() {
  const queryClient = useQueryClient()
  return useMutation<void, unknown, string>({
    mutationFn: (swarmId) => deleteSwarm(swarmId),
    onSuccess: (_result, swarmId) => {
      queryClient.removeQueries({ queryKey: swarmKeys.detail(swarmId) })
      queryClient.removeQueries({ queryKey: swarmKeys.eventsAll(swarmId) })
      void queryClient.invalidateQueries({ queryKey: swarmKeys.lists })
    },
  })
}

export interface SteerSwarmTaskVariables {
  swarmId: string
  taskId: string
  prompt: string
}

export function useSteerSwarmTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ swarmId, taskId, prompt }: SteerSwarmTaskVariables) =>
      steerSwarmTask(swarmId, taskId, prompt),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: swarmKeys.detail(variables.swarmId) })
      void queryClient.invalidateQueries({ queryKey: swarmKeys.eventsAll(variables.swarmId) })
    },
  })
}

export function useInterruptSwarmTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ swarmId, taskId }: { swarmId: string; taskId: string }) =>
      interruptSwarmTask(swarmId, taskId),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: swarmKeys.detail(variables.swarmId) })
      void queryClient.invalidateQueries({ queryKey: swarmKeys.eventsAll(variables.swarmId) })
    },
  })
}

// ── Status helpers ──────────────────────────────────────────────────────────

export type SwarmBadgeVariant =
  | 'neutral'
  | 'outline'
  | 'brand'
  | 'running'
  | 'paused'
  | 'pausing'
  | 'cyan'
  | 'error'
  | 'unknown'
  | 'info'
  | 'agent'

export function swarmStatusMeta(status: string): {
  label: string
  variant: SwarmBadgeVariant
  active: boolean
} {
  switch (status) {
    case 'queued':
      return { label: 'Queued', variant: 'neutral', active: true }
    case 'provisioning':
      return { label: 'Provisioning', variant: 'info', active: true }
    case 'running':
      return { label: 'Running', variant: 'running', active: true }
    case 'integrating':
      return { label: 'Integrating', variant: 'brand', active: true }
    case 'completed':
      return { label: 'Completed', variant: 'running', active: false }
    case 'failed':
      return { label: 'Failed', variant: 'error', active: false }
    case 'cancelled':
      return { label: 'Cancelled', variant: 'neutral', active: false }
    default:
      return { label: status, variant: 'unknown', active: false }
  }
}

export function swarmTaskStatusMeta(status: string): {
  label: string
  variant: SwarmBadgeVariant
  active: boolean
} {
  switch (status) {
    case 'queued':
      return { label: 'Queued', variant: 'neutral', active: true }
    case 'provisioning':
      return { label: 'Provisioning', variant: 'info', active: true }
    case 'running':
      return { label: 'Running', variant: 'running', active: true }
    case 'completed':
      return { label: 'Completed', variant: 'running', active: false }
    case 'failed':
      return { label: 'Failed', variant: 'error', active: false }
    case 'interrupted':
      return { label: 'Interrupted', variant: 'paused', active: false }
    case 'cancelled':
      return { label: 'Cancelled', variant: 'neutral', active: false }
    default:
      return { label: status, variant: 'unknown', active: false }
  }
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { AlertTriangle, Layers, RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { Button } from '@corevelos/console-core/components/ui/button'
import { apiRequest } from '@corevelos/console-core/lib/api/client'
import { useTemplates } from '@corevelos/console-core/lib/api/core-hooks'
import { isApiError } from '@corevelos/console-core/lib/api/errors'
import { consoleEnv } from '@corevelos/console-core/runtime/env'

const HealthCubeSchema = z.object({
  status: z.string(),
  cube: z
    .object({
      reachable: z.boolean(),
      apiUrl: z.string().optional(),
      error: z.string().optional(),
    })
    .optional(),
})

const ReadinessProbeSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({
    database: z.boolean(),
    cube: z.boolean(),
    canary: z.boolean().optional(),
  }),
  reasons: z
    .object({
      cube: z.enum(['unauthorized', 'unreachable', 'rate_limited', 'error']).optional(),
    })
    .optional(),
})

const TemplateSyncResponseSchema = z.object({
  syncedCount: z.number(),
  totalReady: z.number(),
  defaultTemplateId: z.string(),
  defaultTemplateName: z.string().optional(),
  defaultResolvedFromHost: z.boolean(),
  reachable: z.boolean(),
  authFailed: z.boolean().optional(),
})

function resolveRootEndpoint(pathname: '/health' | '/ready'): string {
  const base = consoleEnv.apiBaseUrl.trim()
  if (base.startsWith('http://') || base.startsWith('https://')) {
    return `${base.replace(/\/api\/v1\/?$/, '').replace(/\/$/, '')}${pathname}`
  }
  return pathname
}

export type OssRuntimeBannerState =
  | { kind: 'ok' }
  | { kind: 'runtime-unreachable'; apiUrl?: string }
  | { kind: 'runtime-unauthorized'; apiUrl?: string }
  | { kind: 'runtime-degraded'; apiUrl?: string; reason?: string }
  | { kind: 'no-templates' }

export function OssRuntimeBannerView({
  state,
  busy = false,
  onRetry,
  onSyncTemplates,
  templatesAction,
}: {
  state: OssRuntimeBannerState
  busy?: boolean
  onRetry?: () => void
  onSyncTemplates?: () => void
  templatesAction?: ReactNode
}) {
  if (state.kind === 'ok') return null

  if (state.kind === 'runtime-unreachable') {
    return (
      <div
        role="status"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-state-paused/40 bg-state-paused-bg px-3 py-1.5 text-xs text-text-primary"
      >
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle className="size-3.5 shrink-0 text-state-paused" aria-hidden />
          <span className="truncate">
            Corevelos Runtime is unreachable
            {state.apiUrl ? ` (${state.apiUrl})` : ''}. Check your runtime node or run{' '}
            <code className="rounded-xs bg-surface-base/70 px-1 py-0.5 font-mono text-[0.7rem]">
              ./scripts/doctor.sh
            </code>
            .
          </span>
        </div>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onRetry}>
            <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} aria-hidden />
            Retry
          </Button>
        ) : null}
      </div>
    )
  }

  if (state.kind === 'runtime-unauthorized') {
    return (
      <div
        role="alert"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-state-error/40 bg-state-error-bg px-3 py-1.5 text-xs text-text-primary"
      >
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle className="size-3.5 shrink-0 text-state-error" aria-hidden />
          <span className="truncate">
            Corevelos Runtime
            {state.apiUrl ? ` (${state.apiUrl})` : ''} rejected{' '}
            <code className="rounded-xs bg-surface-base/70 px-1 py-0.5 font-mono text-[0.7rem]">
              E2B_API_KEY
            </code>{' '}
            (HTTP 401). Update{' '}
            <code className="rounded-xs bg-surface-base/70 px-1 py-0.5 font-mono text-[0.7rem]">
              .env
            </code>{' '}
            and restart, or run{' '}
            <code className="rounded-xs bg-surface-base/70 px-1 py-0.5 font-mono text-[0.7rem]">
              ./scripts/doctor.sh
            </code>
            .
          </span>
        </div>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onRetry}>
            <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} aria-hidden />
            Retry
          </Button>
        ) : null}
      </div>
    )
  }

  if (state.kind === 'runtime-degraded') {
    return (
      <div
        role="status"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-state-paused/40 bg-state-paused-bg px-3 py-1.5 text-xs text-text-primary"
      >
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle className="size-3.5 shrink-0 text-state-paused" aria-hidden />
          <span className="truncate">
            Corevelos Runtime
            {state.apiUrl ? ` (${state.apiUrl})` : ''} is reachable, but failed sandbox readiness
            {state.reason === 'rate_limited' ? ' (throttled)' : ''}. Run{' '}
            <code className="rounded-xs bg-surface-base/70 px-1 py-0.5 font-mono text-[0.7rem]">
              ./scripts/doctor.sh
            </code>{' '}
            to diagnose.
          </span>
        </div>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onRetry}>
            <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} aria-hidden />
            Retry
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-secondary-bg px-3 py-1.5 text-xs text-text-secondary"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Layers className="size-3.5 shrink-0 text-brand-500" aria-hidden />
        <span className="truncate">
          Runtime connected, but no <strong className="font-medium text-text-primary">READY</strong>{' '}
          templates are registered yet. Sync templates from your runtime or build a starter image before creating Machines.
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {onSyncTemplates ? (
          <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={onSyncTemplates}>
            <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} aria-hidden />
            Sync from runtime
          </Button>
        ) : null}
        {templatesAction ?? null}
      </div>
    </div>
  )
}

/**
 * Self-dismissing first-run health banner for self-hosted deployments.
 * Renders nothing while healthy, authenticated, and at least one READY template is registered.
 */
export function OssRuntimeBanner() {
  const queryClient = useQueryClient()

  const health = useQuery({
    queryKey: ['oss', 'health'],
    queryFn: async ({ signal }) => {
      const response = await fetch(resolveRootEndpoint('/health'), {
        credentials: 'include',
        headers: { accept: 'application/json' },
        signal,
      })
      if (!response.ok) return null
      const parsed = HealthCubeSchema.safeParse(await response.json())
      return parsed.success ? parsed.data : null
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  })

  const readiness = useQuery({
    queryKey: ['oss', 'ready'],
    queryFn: async ({ signal }) => {
      const response = await fetch(resolveRootEndpoint('/ready'), {
        credentials: 'include',
        headers: { accept: 'application/json' },
        signal,
      })
      if (response.status !== 200 && response.status !== 503) return null
      const parsed = ReadinessProbeSchema.safeParse(await response.json())
      return parsed.success ? parsed.data : null
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  })

  const templates = useTemplates({ kind: 'template', source: 'all' })

  const syncMutation = useMutation({
    mutationFn: () =>
      apiRequest(TemplateSyncResponseSchema, {
        method: 'POST',
        path: '/templates/sync',
        body: {},
      }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ['templates'] })
      await Promise.all([health.refetch(), readiness.refetch()])
      if (result.authFailed) {
        toast.error('Corevelos Runtime rejected E2B_API_KEY (HTTP 401). Update E2B_API_KEY in .env and restart.')
      } else if (!result.reachable) {
        toast.error('Could not reach Corevelos Runtime to sync templates.')
      } else if (result.totalReady === 0) {
        toast.info('Runtime is connected, but has 0 READY templates yet. Build a starter template first.')
      } else {
        toast.success(
          `Templates ready (${result.totalReady} total${result.syncedCount > 0 ? `, ${result.syncedCount} newly synced` : ''}).`,
        )
      }
    },
    onError: () => {
      toast.error('Template sync failed. Check control-plane logs or run ./scripts/doctor.sh.')
    },
  })

  const retryAll = () => {
    void health.refetch()
    void readiness.refetch()
    void queryClient.invalidateQueries({ queryKey: ['templates'] })
    void queryClient.invalidateQueries({ queryKey: ['sandboxes'] })
  }

  if (health.isPending && readiness.isPending) return null

  const apiUrl = health.data?.cube?.apiUrl
  const busy = health.isFetching || readiness.isFetching

  if (health.data?.cube?.reachable === false || readiness.data?.reasons?.cube === 'unreachable') {
    return (
      <OssRuntimeBannerView
        state={{ kind: 'runtime-unreachable', apiUrl }}
        busy={busy}
        onRetry={retryAll}
      />
    )
  }

  const templatesUnauthorized =
    templates.isError && isApiError(templates.error) && templates.error.code === 'upstream_unauthorized'
  if (readiness.data?.reasons?.cube === 'unauthorized' || templatesUnauthorized) {
    return (
      <OssRuntimeBannerView
        state={{ kind: 'runtime-unauthorized', apiUrl }}
        busy={busy}
        onRetry={retryAll}
      />
    )
  }

  if (readiness.data?.checks.cube === false) {
    return (
      <OssRuntimeBannerView
        state={{ kind: 'runtime-degraded', apiUrl, reason: readiness.data.reasons?.cube }}
        busy={busy}
        onRetry={retryAll}
      />
    )
  }

  if (
    health.data?.cube?.reachable === true &&
    templates.isSuccess &&
    !templates.data.some((template) => template.status.toUpperCase() === 'READY')
  ) {
    return (
      <OssRuntimeBannerView
        state={{ kind: 'no-templates' }}
        busy={syncMutation.isPending}
        onSyncTemplates={() => syncMutation.mutate()}
        templatesAction={
          <Button type="button" variant="ghost" size="xs" asChild>
            <Link to="/templates" search={{ kind: 'template', source: 'all' }}>
              Templates
            </Link>
          </Button>
        }
      />
    )
  }

  return null
}

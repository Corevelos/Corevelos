import {
  HostedDeployHookRotateResponseSchema,
  HostedDeployHookStatusSchema,
  type HostedService,
} from '@corevelos/contract'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Webhook } from 'lucide-react'
import { useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { formatAbsolute, formatRelative } from '../../lib/format'
import { hostingPath } from './api'

/**
 * One secret deploy hook per application. Creating or rotating reveals the
 * URL exactly once; afterwards only its lifecycle timestamps remain visible.
 */
export function DeployHookPanel({ service }: { service: HostedService }) {
  const client = useQueryClient()
  const path = `${hostingPath}/${service.id}/deploy-hook`
  const queryKey = ['hosting-deploy-hook', service.id]
  const [revealed, setRevealed] = useState<{ url: string; rotated: boolean }>()

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiRequest(HostedDeployHookStatusSchema, { path, signal }),
    retry: false,
  })
  const invalidate = () => void client.invalidateQueries({ queryKey })
  const rotate = useMutation({
    mutationFn: () =>
      apiRequest(HostedDeployHookRotateResponseSchema, { method: 'PUT', path }),
    onSuccess: (data) => {
      setRevealed({ url: data.url, rotated: data.rotatedAt !== null })
      invalidate()
    },
  })
  const revoke = useMutation({
    mutationFn: () => apiRequestVoid({ method: 'DELETE', path }),
    onSuccess: () => {
      setRevealed(undefined)
      invalidate()
    },
  })

  const hook = query.data?.hook ?? null
  const error = query.error ?? rotate.error ?? revoke.error
  const busy = rotate.isPending || revoke.isPending

  const stamp = (label: string, iso: string | null | undefined) => {
    if (!iso) return null
    const relative = formatRelative(iso)
    return (
      <span title={formatAbsolute(iso)}>
        {label} {relative ?? formatAbsolute(iso)}
      </span>
    )
  }

  return (
    <section
      aria-label="CI/CD deploy hook"
      className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg"
    >
      <div className="flex items-start gap-2.5 border-b border-border-subtle px-4 py-3">
        <Webhook className="mt-0.5 size-4 shrink-0 text-text-muted" aria-hidden />
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-text-primary">CI/CD deploy hook</h2>
          <p className="mt-0.5 text-xs text-text-muted">
            Call this secret URL from any CI/CD system to deploy this application without an API key.
            Send a POST (or GET) request, optionally with a <code>ref</code> branch or commit for Git-backed
            applications, a pinned <code>image</code> digest for image-backed applications, or a{' '}
            <code>requestId</code> to make retries idempotent. The URL is shown once when created or
            rotated — store it in your CI secret store.
          </p>
        </div>
      </div>

      <div className="space-y-3 p-4">
        {error ? <Alert variant="danger">{describeError(error).title}</Alert> : null}

        {query.isPending ? (
          <p className="text-xs text-text-muted">Loading deploy hook…</p>
        ) : revealed ? (
          <div className="space-y-2 rounded-md border border-border-default bg-surface-sunken p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-secondary">
                {revealed.rotated ? 'New deploy hook URL — the previous URL is revoked' : 'Deploy hook URL'}
              </span>
              <CopyButton value={revealed.url} label="Copy deploy hook URL" />
            </div>
            <code className="block break-all rounded-md border border-border-subtle bg-secondary-bg px-2.5 py-2 text-xs text-text-primary">
              {revealed.url}
            </code>
            <p className="text-xs text-text-muted">
              Copy this URL into your CI secret store now. It is shown once and cannot be retrieved
              again; rotate it if you lose it.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => setRevealed(undefined)}>
                Done
              </Button>
              <Button
                size="sm"
                variant="secondary"
                loading={rotate.isPending}
                disabled={revoke.isPending}
                onClick={() => rotate.mutate()}
              >
                Rotate URL
              </Button>
            </div>
          </div>
        ) : hook ? (
          <div className="space-y-2">
            <p className="flex flex-wrap gap-x-1 text-xs text-text-secondary">
              <span>Hook active ·</span>
              {stamp('created', hook.createdAt)}
              {hook.rotatedAt ? (
                <>
                  <span>·</span>
                  {stamp('rotated', hook.rotatedAt)}
                </>
              ) : null}
              <span>·</span>
              {hook.lastUsedAt ? stamp('last used', hook.lastUsedAt) : <span>not used yet</span>}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={rotate.isPending}
                disabled={revoke.isPending}
                onClick={() => rotate.mutate()}
              >
                Rotate URL
              </Button>
              <Button
                size="sm"
                variant="danger"
                loading={revoke.isPending}
                disabled={rotate.isPending}
                onClick={() => revoke.mutate()}
              >
                Revoke
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-text-muted">
              No deploy hook yet. Create one to trigger deployments from any CI/CD system or automation.
            </p>
            <Button
              size="sm"
              variant="secondary"
              loading={rotate.isPending}
              disabled={busy}
              onClick={() => rotate.mutate()}
            >
              Create deploy hook
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}

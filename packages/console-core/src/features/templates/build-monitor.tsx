import { CircleCheck, CircleX, X } from 'lucide-react'

import type { TemplateBuildState } from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Spinner } from '../../components/ui/spinner'
import { describeError } from '../../lib/api/errors'
import { useTemplateBuild, useTemplateBuildLogs } from '../../lib/api/core-hooks'
import { truncateId } from '../../lib/format'

/**
 * A build, while it runs.
 *
 * The build status route is the only read that answers before the template exists -
 * the detail route 404s until the snapshot lands - so this watches the build, not the
 * template, and stops polling on its own once the state is terminal.
 *
 * What upstream calls logs are phase reports, not a transcript of the image build, and
 * the panel says so rather than leaving an operator waiting for output that is never
 * coming.
 */

const STATE_BADGE: Record<TemplateBuildState, 'neutral' | 'info' | 'running' | 'error' | 'unknown'> =
  {
    queued: 'neutral',
    building: 'info',
    ready: 'running',
    failed: 'error',
    unknown: 'unknown',
  }

const STATE_WORD: Record<TemplateBuildState, string> = {
  queued: 'Queued',
  building: 'Building',
  ready: 'Ready',
  failed: 'Failed',
  unknown: 'Unrecognised',
}

export function BuildMonitor({
  templateId,
  buildId,
  onDismiss,
}: {
  templateId: string
  buildId: string
  onDismiss: () => void
}) {
  const build = useTemplateBuild(templateId, buildId)
  const logs = useTemplateBuildLogs(templateId, buildId, { enabled: build.data?.state === 'failed' || build.data?.state === 'ready' })

  const state = build.data?.state ?? 'queued'
  const progress = build.data?.progress ?? 0
  const lines = logs.data?.lines ?? []
  const settled = state === 'ready' || state === 'failed'

  return (
    <section
      aria-label="Build progress"
      className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-raised p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        {state === 'ready' ? (
          <CircleCheck className="size-4 shrink-0 text-state-running" aria-hidden />
        ) : state === 'failed' ? (
          <CircleX className="size-4 shrink-0 text-state-error" aria-hidden />
        ) : (
          <Spinner className="size-4 shrink-0" />
        )}

        <span className="font-mono text-sm text-text-primary" title={templateId}>
          {truncateId(templateId, 16, 6)}
        </span>
        <CopyButton value={templateId} label="template id" />

        <Badge variant={STATE_BADGE[state]}>{STATE_WORD[state]}</Badge>
        {build.data === undefined || build.data.status === state ? null : (
          <span className="font-mono text-xs text-text-faint">
            upstream: {build.data.status}
          </span>
        )}

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-text-muted">
            {progress}%{settled ? '' : ' · Live progress'}
          </span>
          <Button variant="ghost" size="sm" onClick={onDismiss} aria-label="Stop watching this build">
            <X className="size-3.5" aria-hidden />
            Dismiss
          </Button>
        </div>
      </div>

      <div
        role="progressbar"
        aria-valuenow={progress}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Build progress"
        className="h-1.5 w-full overflow-hidden rounded-xs bg-surface-sunken"
      >
        <div
          className={
            state === 'failed'
              ? 'h-full rounded-xs bg-state-error transition-[width] duration-500'
              : state === 'ready'
                ? 'h-full rounded-xs bg-state-running transition-[width] duration-500'
                : 'h-full rounded-xs bg-brand-500 transition-[width] duration-500'
          }
          style={{ width: `${Math.max(progress, 2)}%` }}
        />
      </div>

      {build.isError ? (
        <Alert variant="danger" title={describeError(build.error).title}>
          {describeError(build.error).hint}
        </Alert>
      ) : state === 'failed' ? (
        <Alert variant="danger" title="The build failed">
          {build.data?.message ??
            'Upstream reported a failure without a reason. The two usual causes are an image the registry would not serve and a build probe nothing answered.'}
        </Alert>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <p className="min-w-0 text-xs text-text-secondary [overflow-wrap:anywhere]">
          {build.data?.message ?? (build.isPending ? 'Asking for the build status…' : 'No phase reported yet.')}
        </p>

        {lines.length === 0 ? null : (
          <ol className="flex flex-col gap-0.5 rounded-md bg-surface-sunken p-2.5 font-mono text-xs text-text-secondary">
            {lines.map((line, index) => (
              <li key={`${index}-${line}`} className="[overflow-wrap:anywhere]">
                {line}
              </li>
            ))}
          </ol>
        )}

        <p className="text-xs text-text-faint">
          CubeMaster reports the current phase here rather than a captured build log, so this stays
          short. Phases run PULLING, UNPACKING, CREATING_TEMPLATE, READY; a rebuild goes straight to
          SNAPSHOTTING.
        </p>
      </div>

      {state === 'ready' ? (
        <p className="text-xs text-state-running">
          The template is in the catalogue and machines can start from it.
        </p>
      ) : null}
    </section>
  )
}

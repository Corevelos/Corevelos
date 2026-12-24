import { ArrowRight, Check, CircleCheck, CircleX, Tag, X } from 'lucide-react'
import { useEffect, useState } from 'react'

import { SetTemplateAliasBodySchema, type TemplateBuildState } from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Input } from '../../components/ui/input'
import { Spinner } from '../../components/ui/spinner'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useTemplateBuild, useTemplateBuildLogs } from '../../lib/api/core-hooks'
import { truncateId } from '../../lib/format'
import { buildLogDisplayLines, buildPhaseSteps, validateOptionalAlias } from '../../lib/template-builder'
import { cn } from '../../lib/utils'

/**
 * Live build monitor for an active or recently completed template job.
 *
 * The build status route is the only read that answers before the template exists
 * (GET /templates/:id returns 404 until materialisation finishes), so this watches
 * the build job and stops polling once terminal. Failure diagnostics come from the
 * status document (v0.9.1+) while the log transcript comes from the logs endpoint
 * as structured events, falling back to formatted lines on older runtimes. When
 * ready, it offers immediate post-build actions (assign alias, launch VM) without
 * hunting through the grid.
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

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return `${mins}m ${String(rem).padStart(2, '0')}s`
}

export function BuildMonitor({
  templateId,
  buildId,
  onDismiss,
  onCreateVm,
}: {
  templateId: string
  buildId: string
  onDismiss: () => void
  onCreateVm?: (templateId: string) => void
}) {
  const build = useTemplateBuild(templateId, buildId)
  const logs = useTemplateBuildLogs(templateId, buildId, {
    enabled: build.data !== undefined,
  })

  const state = build.data?.state ?? 'queued'
  const progress = build.data?.progress ?? 0
  const diagnostics = build.data?.diagnostics
  const diagnosticErrors = diagnostics?.errors ?? []
  const diagnosticStderr = diagnostics?.stderr ?? []
  const diagnosticMeta = diagnostics
    ? [
        diagnostics.phase,
        diagnostics.failingStep ? `failing step: ${diagnostics.failingStep}` : undefined,
        diagnostics.lastCompletedStep ? `last completed: ${diagnostics.lastCompletedStep}` : undefined,
        diagnostics.budgetMs !== undefined ? `budget: ${diagnostics.budgetMs} ms` : undefined,
        diagnostics.availability ? `output: ${diagnostics.availability}` : undefined,
      ].filter((part): part is string => part !== undefined)
    : []
  const hasDiagnostics = Boolean(
    diagnostics &&
      (diagnostics.cause ||
        diagnostics.hint ||
        diagnosticErrors.length > 0 ||
        diagnosticStderr.length > 0 ||
        diagnosticMeta.length > 0),
  )
  const lines = buildLogDisplayLines(logs.data)
  const settled = build.isError || state === 'ready' || state === 'failed' || state === 'unknown'
  const steps = buildPhaseSteps(state, build.data?.message, progress)

  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [aliasOpen, setAliasOpen] = useState(false)
  const [aliasDraft, setAliasDraft] = useState('')
  const [aliasError, setAliasError] = useState<string>()
  const [savedAlias, setSavedAlias] = useState<string>()

  const aliasAction = useAction('template.alias', {
    successMessage: (_result, input) =>
      input.alias ? `Alias "${input.alias}" assigned.` : 'Alias cleared.',
    onSuccess: (_result, input) => {
      if (input.alias) setSavedAlias(input.alias)
      setAliasOpen(false)
      setAliasDraft('')
      setAliasError(undefined)
    },
  })

  useEffect(() => {
    setElapsedSeconds(0)
    setAliasOpen(false)
    setAliasDraft('')
    setAliasError(undefined)
    setSavedAlias(undefined)
  }, [templateId, buildId])

  useEffect(() => {
    if (settled) return
    const timer = setInterval(() => setElapsedSeconds((prev) => prev + 1), 1000)
    return () => clearInterval(timer)
  }, [settled])

  const submitAlias = (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = aliasDraft.trim()
    const issue = validateOptionalAlias(trimmed)
    if (issue) {
      setAliasError(issue)
      return
    }
    const parsed = SetTemplateAliasBodySchema.safeParse({ alias: trimmed })
    if (!parsed.success || !trimmed) {
      setAliasError(parsed.error?.issues[0]?.message ?? 'Enter a valid alias.')
      return
    }
    setAliasError(undefined)
    aliasAction.mutate({ templateId, alias: trimmed })
  }

  return (
    <section
      aria-label="Build progress"
      className="flex flex-col gap-3.5 rounded-lg border border-border-default bg-secondary-bg p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        {state === 'ready' ? (
          <CircleCheck className="size-4 shrink-0 text-state-running" aria-hidden />
        ) : build.isError || state === 'failed' ? (
          <CircleX className="size-4 shrink-0 text-state-error" aria-hidden />
        ) : state === 'unknown' ? null : (
          <Spinner className="size-4 shrink-0" />
        )}

        <span className="font-mono text-sm font-medium text-text-primary" title={templateId}>
          {truncateId(templateId, 18, 6)}
        </span>
        <CopyButton value={templateId} label="template id" />

        <Badge variant={STATE_BADGE[state]}>{STATE_WORD[state]}</Badge>
        {savedAlias ? (
          <Badge variant="brand" size="sm" className="font-mono">
            {savedAlias}
          </Badge>
        ) : null}

        <div className="ml-auto flex items-center gap-2.5">
          <span className="text-xs tabular-nums text-text-muted">
            {progress}%{settled ? '' : ` · ${formatElapsed(elapsedSeconds)}`}
          </span>
          <Button variant="ghost" size="xs" onClick={onDismiss} aria-label="Stop watching this build">
            <X className="size-3.5" aria-hidden />
            Dismiss
          </Button>
        </div>
      </div>

      {/* 4-stage visual pipeline stepper */}
      <ol aria-label="Build stages" className="grid grid-cols-4 gap-2">
        {steps.map((step, index) => (
          <li key={step.id} className="flex flex-col gap-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
              <div
                className={cn(
                  'h-full rounded-full transition-[width,background-color] duration-300',
                  step.status === 'complete' && 'w-full bg-state-running',
                  step.status === 'active' && 'bg-primary motion-safe:animate-pulse',
                  step.status === 'failed' && 'w-full bg-state-error',
                  step.status === 'pending' && 'w-0',
                )}
                style={
                  step.status === 'active'
                    ? { width: `${Math.max(25, Math.min(100, progress || (index + 1) * 25))}%` }
                    : undefined
                }
              />
            </div>
            <span
              className={cn(
                'inline-flex items-center gap-1 text-[0.72rem] font-medium',
                step.status === 'complete' && 'text-state-running',
                step.status === 'active' && 'text-text-primary',
                step.status === 'failed' && 'text-state-error',
                step.status === 'pending' && 'text-text-faint',
              )}
            >
              {step.status === 'complete' ? <Check className="size-3 shrink-0" aria-hidden /> : null}
              {step.label}
            </span>
          </li>
        ))}
      </ol>

      <div
        role="progressbar"
        aria-valuenow={progress}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Build progress"
        className="sr-only"
      />

      {build.isError ? (
        <Alert variant="danger" title={describeError(build.error).title}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{describeError(build.error).hint}</span>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={build.isFetching}
              onClick={() => void build.refetch()}
            >
              Retry
            </Button>
          </div>
        </Alert>
      ) : state === 'failed' ? (
        <Alert variant="danger" title="The image build failed">
          <div className="flex flex-col gap-0.5">
            <span>
              {diagnostics?.cause ??
                build.data?.message ??
                'The runtime reported a failure without additional detail. Inspect the diagnostics below or retry with a fresh build machine.'}
            </span>
            {diagnostics?.hint ? <span className="text-tone-warning">{diagnostics.hint}</span> : null}
          </div>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <p className="min-w-0 text-text-secondary [overflow-wrap:anywhere]">
          {state === 'ready'
            ? 'Template snapshot is ready. Fresh machines will boot from this image in about a second.'
            : build.data?.message ?? (build.isPending ? 'Checking build status…' : 'Waiting for build phase…')}
        </p>

        {state === 'ready' ? (
          <div className="flex shrink-0 items-center gap-2">
            {!aliasOpen ? (
              <Button type="button" variant="secondary" size="xs" onClick={() => setAliasOpen(true)}>
                <Tag className="size-3.5" aria-hidden />
                {savedAlias ? 'Change alias' : 'Set alias'}
              </Button>
            ) : null}
            {onCreateVm ? (
              <Button type="button" variant="primary" size="xs" onClick={() => onCreateVm(templateId)}>
                Create VM <ArrowRight className="size-3.5" aria-hidden />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {state === 'ready' && aliasOpen ? (
        <form
          onSubmit={submitAlias}
          className="flex flex-wrap items-start gap-2 rounded-md border border-border-subtle bg-surface-base p-2.5"
        >
          <div className="min-w-[14rem] flex-1">
            <Input
              value={aliasDraft}
              autoFocus
              spellCheck={false}
              aria-label="Private template alias"
              aria-invalid={aliasError ? true : undefined}
              placeholder="e.g. python-uv-dev"
              onChange={(event) => {
                setAliasDraft(event.target.value)
                setAliasError(undefined)
              }}
            />
            {aliasError ? <p className="mt-1 text-xs text-tone-danger">{aliasError}</p> : null}
          </div>
          <Button type="submit" size="sm" loading={aliasAction.isPending}>
            Save alias
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={aliasAction.isPending}
            onClick={() => {
              setAliasOpen(false)
              setAliasError(undefined)
            }}
          >
            Cancel
          </Button>
        </form>
      ) : null}

      {lines.length > 0 || hasDiagnostics ? (
        <details open={state === 'failed'} className="text-xs">
          <summary className="cursor-pointer select-none font-medium text-text-muted hover:text-text-primary">
            Build logs &amp; diagnostics{lines.length > 0 ? ` (${lines.length})` : ''}
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {hasDiagnostics ? (
              <div className="flex flex-col gap-1 rounded-md border border-border-subtle bg-surface-base p-2.5 [overflow-wrap:anywhere]">
                {diagnosticMeta.length > 0 ? (
                  <p className="font-mono text-[0.7rem] text-text-muted">{diagnosticMeta.join(' · ')}</p>
                ) : null}
                {diagnostics?.cause ? <p className="font-medium text-tone-danger">{diagnostics.cause}</p> : null}
                {diagnostics?.hint ? <p className="text-text-secondary">{diagnostics.hint}</p> : null}
                {diagnosticErrors.length > 0 ? (
                  <ul className="flex flex-col gap-0.5 font-mono text-xs text-tone-danger">
                    {diagnosticErrors.map((item, index) => (
                      <li key={`error-${index}`} className="[overflow-wrap:anywhere]">
                        {item}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {diagnosticStderr.length > 0 ? (
                  <ul className="flex flex-col gap-0.5 font-mono text-xs text-text-secondary">
                    {diagnosticStderr.map((item, index) => (
                      <li key={`stderr-${index}`} className="[overflow-wrap:anywhere]">
                        {item}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {lines.length > 0 ? (
              <ol className="flex flex-col gap-0.5 rounded-md bg-surface-sunken p-2.5 font-mono text-xs text-text-secondary">
                {lines.map((line, index) => (
                  <li key={`${index}-${line}`} className="[overflow-wrap:anywhere]">
                    {line}
                  </li>
                ))}
              </ol>
            ) : null}
          </div>
        </details>
      ) : null}
    </section>
  )
}

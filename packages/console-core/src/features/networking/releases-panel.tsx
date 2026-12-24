import {
  HostedAppPortSchema,
  HostedBuildLogsSchema,
  HostedReleaseListSchema,
  HostedReleaseLogsSchema,
  HostedReleaseSchema,
  type HostedRailpackInfo,
  type HostedRelease,
  type HostedService,
} from '@corevelos/contract'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChevronDown,
  GitBranch,
  HardDrive,
  History,
  RefreshCw,
  Rocket,
  Terminal,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { EmptyState } from '../../components/ui/empty-state'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import { useHostedCatalog, type CatalogApp } from '../catalog/hosted-apps'
import { apiRequest } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { useConsoleFeatures, useConsoleSlots, useUsageGuard } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { formatAbsolute, formatRelative, truncateId } from '../../lib/format'
import { parseHostedPathFilterInput } from '../../lib/hosting'
import {
  formatReleaseHeading,
  formatReleaseTrigger,
  formatStorageSummary,
  summarizeReleaseFailure,
  type QuietStatusTone,
} from '../../lib/hosting-display'
import { formatCompactCompute } from '../../lib/vm-creation'
import { cn } from '../../lib/utils'
import { hostingKeys, hostingPath, redeployHostedService, updateHostedServiceSource } from './api'
import { QuietStatus } from './status-dot'

const pending = (release: HostedRelease) =>
  release.status === 'queued' || release.status === 'deploying'

function formatBuildStage(phase?: string | null): string {
  switch (phase) {
    case 'checkout':
      return 'Checking out'
    case 'build':
      return 'Building'
    case 'publish':
      return 'Publishing'
    case 'complete':
      return 'Starting runtime'
    case 'failed':
      return 'Failed'
    default:
      return phase ? phase.charAt(0).toUpperCase() + phase.slice(1) : 'Deploying'
  }
}

export function releaseStatusMeta(release: Pick<HostedRelease, 'status' | 'buildPhase'> & { failure?: string | null }): {
  label: string
  tone: QuietStatusTone
} {
  switch (release.status) {
    case 'active':
      return { label: 'Active', tone: 'running' }
    case 'queued':
      return { label: 'Queued', tone: 'info' }
    case 'deploying':
      return release.buildPhase === 'failed'
        ? { label: 'Failed', tone: 'error' }
        : { label: formatBuildStage(release.buildPhase), tone: 'info' }
    case 'failed':
      return { label: 'Failed', tone: 'error' }
    case 'cancelled':
      return { label: 'Cancelled', tone: 'outline' }
    case 'retired': {
      const summary = release.failure ? summarizeReleaseFailure(release.failure) : undefined
      if (summary?.badgeLabel) {
        return { label: summary.badgeLabel, tone: 'paused' }
      }
      return { label: 'Previous', tone: 'neutral' }
    }
    default:
      return { label: release.status, tone: 'neutral' }
  }
}

/**
 * Edits the source's monorepo build path filters. Both fields hold
 * comma-separated repository-relative globs; saving sends the parsed arrays.
 */
function SourceFilterFields({
  sourceConfig,
  pending,
  onSave,
}: {
  sourceConfig: NonNullable<HostedService['sourceConfig']>
  pending: boolean
  onSave: (patch: { buildPaths: string[]; ignoredPaths: string[] }) => void
}) {
  const buildKey = sourceConfig.buildPaths.join(',')
  const ignoredKey = sourceConfig.ignoredPaths.join(',')
  const [buildPaths, setBuildPaths] = useState(sourceConfig.buildPaths.join(', '))
  const [ignoredPaths, setIgnoredPaths] = useState(sourceConfig.ignoredPaths.join(', '))
  useEffect(() => {
    setBuildPaths(sourceConfig.buildPaths.join(', '))
    setIgnoredPaths(sourceConfig.ignoredPaths.join(', '))
  }, [buildKey, ignoredKey])

  const nextBuild = parseHostedPathFilterInput(buildPaths)
  const nextIgnored = parseHostedPathFilterInput(ignoredPaths)
  const dirty = nextBuild.join('\n') !== sourceConfig.buildPaths.join('\n') ||
    nextIgnored.join('\n') !== sourceConfig.ignoredPaths.join('\n')

  return (
    <div className="mt-2.5 space-y-2">
      <div>
        <p className="text-xs font-medium text-text-secondary">Build path filters</p>
        <p className="text-text-muted text-xs">
          Optional repository-relative globs, comma-separated. A push deploys only when a changed file
          matches an included path and no ignored path; ignored paths win. Leave both empty to deploy on
          every push.
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-text-secondary">
          <span>Only deploy when these paths change</span>
          <Input
            value={buildPaths}
            onChange={(event) => setBuildPaths(event.target.value)}
            placeholder="apps/web/**, packages/shared/**"
            aria-label="Included build path filters"
            spellCheck={false}
          />
        </label>
        <label className="space-y-1 text-xs text-text-secondary">
          <span>Never deploy for these paths</span>
          <Input
            value={ignoredPaths}
            onChange={(event) => setIgnoredPaths(event.target.value)}
            placeholder="docs/**, README.md"
            aria-label="Ignored build path filters"
            spellCheck={false}
          />
        </label>
      </div>
      <Button
        size="sm"
        variant="secondary"
        disabled={!dirty || pending}
        loading={pending}
        onClick={() => onSave({ buildPaths: nextBuild, ignoredPaths: nextIgnored })}
      >
        Save path filters
      </Button>
    </div>
  )
}

export function ReleasesPanel({
  service,
  releaseTargetPortsAvailable,
  onNewDeployment,
}: {
  service: HostedService
  releaseTargetPortsAvailable?: boolean
  onNewDeployment?: () => void
}) {
  const catalogAppId = service.catalogAppId ?? service.catalog?.appId
  const catalogAppFlag = Boolean(catalogAppId)
  const catalogQuery = useHostedCatalog()
  const catalogApp = catalogAppId
    ? catalogQuery.data?.find((item) => item.id === catalogAppId)
    : undefined

  const client = useQueryClient()
  const guardUsage = useUsageGuard()
  const user = useConsoleSessionStore((state) => state.userId ?? undefined)
  const organization = useConsoleSessionStore((state) => state.organizationId)
  const path = `${hostingPath}/${service.id}/releases`
  const queryKey = ['hosting-releases', service.projectId, service.id, user, organization]

  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) =>
      apiRequest(HostedReleaseListSchema, { path, signal, query: { before: pageParam } }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (result) =>
      result.state.data?.pages[0]?.releases.some(pending) ? 3000 : 15000,
    retry: false,
  })

  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({})
  const [rollback, setRollback] = useState<{
    release: HostedRelease
    requestId: string
    useCurrentEnvironment: boolean
  }>()
  const [retry, setRetry] = useState<{
    releaseId: string
    requestId: string
    port: string
  }>()

  const invalidate = () => {
    void client.invalidateQueries({ queryKey })
    void client.invalidateQueries({ queryKey: hostingKeys.all })
  }

  const redeploy = useMutation({
    mutationFn: (requestId: string) => redeployHostedService(service.id, requestId),
    onSuccess: invalidate,
  })

  const toggleSourceOption = useMutation({
    mutationFn: (patch: {
      autoDeploy?: boolean
      prPreviews?: boolean
      waitForCi?: boolean
      cancelInProgress?: boolean
      buildPaths?: string[]
      ignoredPaths?: string[]
    }) => {
      const src = service.sourceConfig!
      return updateHostedServiceSource(service.id, {
        installationId: src.installationId,
        repository: src.repository,
        branch: src.branch,
        directory: src.directory,
        builder: src.builder,
        dockerfile: src.dockerfile,
        readinessPath: src.readinessPath,
        command: src.command,
        autoDeploy: patch.autoDeploy ?? src.autoDeploy,
        prPreviews: patch.prPreviews ?? src.prPreviews,
        waitForCi: patch.waitForCi ?? src.waitForCi,
        cancelInProgress: patch.cancelInProgress ?? src.cancelInProgress,
        buildPaths: patch.buildPaths ?? src.buildPaths,
        ignoredPaths: patch.ignoredPaths ?? src.ignoredPaths,
      })
    },
    onSuccess: invalidate,
  })

  const action = useMutation({
    mutationFn: (selection: {
      releaseId: string
      requestId?: string
      useCurrentEnvironment?: boolean
    }) =>
      apiRequest(
        HostedReleaseSchema,
        selection.requestId
          ? {
              method: 'POST',
              path: `${path}/${selection.releaseId}/rollback`,
              body: {
                requestId: selection.requestId,
                useCurrentEnvironment: selection.useCurrentEnvironment,
              },
            }
          : { method: 'DELETE', path: `${path}/${selection.releaseId}` },
      ),
    onSuccess: () => {
      setRollback(undefined)
      invalidate()
    },
  })

  const retryRuntime = useMutation({
    mutationFn: ({
      releaseId,
      requestId,
      targetPort,
    }: {
      releaseId: string
      requestId: string
      targetPort?: number
    }) =>
      apiRequest(HostedReleaseSchema, {
        method: 'POST',
        path: `${path}/${releaseId}/retry`,
        body: { requestId, targetPort },
      }),
    onSuccess: () => {
      setRetry(undefined)
      invalidate()
    },
  })

  const retryPort = retry?.port ? HostedAppPortSchema.safeParse(Number(retry.port)) : undefined
  const releases = query.data?.pages.flatMap((page) => page.releases) ?? []
  const rolling = releases.some(pending)
  const sourceConfig = service.sourceConfig
  const storageSummary = formatStorageSummary(service)
  const canRedeploy = Boolean(
    sourceConfig ||
      releases.some(
        (item) =>
          item.activatedAt ||
          (catalogAppFlag && (item.status === 'failed' || item.status === 'cancelled')),
      ),
  )

  return (
    <section
      aria-label="Deployments"
      className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg"
    >
      {/* Unified header bar: source/storage context + single coherent deploy control */}
      <div className="border-b border-border-subtle px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h2 className="text-sm font-medium text-text-primary">Deployments</h2>
              {releases.length > 0 ? (
                <span className="text-xs text-text-faint tabular-nums">
                  {releases.length} {releases.length === 1 ? 'release' : 'releases'}
                </span>
              ) : null}
            </div>

            {sourceConfig ? (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-muted">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-text-secondary">
                  <GitBranch className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                  <span>Tracking branch <span className="font-mono text-text-primary">{sourceConfig.branch}</span></span>
                </span>
              </div>
            ) : (
              <p className="flex items-center gap-1.5 text-xs text-text-muted">
                {catalogAppFlag ? (
                  <>
                    <HardDrive className="size-3.5 shrink-0 text-text-faint" aria-hidden />
                    <span>{storageSummary.description}</span>
                  </>
                ) : (
                  <span>Deploy container images or source updates cleanly with full revision history.</span>
                )}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canRedeploy ? (
              <Button
                size="sm"
                variant={!catalogAppFlag && onNewDeployment ? 'secondary' : 'primary'}
                disabled={rolling || redeploy.isPending}
                loading={redeploy.isPending}
                onClick={() => {
                  if (!guardUsage('deploy-app')) return
                  redeploy.mutate(crypto.randomUUID())
                }}
              >
                <RefreshCw className="size-3.5" aria-hidden /> Redeploy
              </Button>
            ) : null}
            {!catalogAppFlag && onNewDeployment ? (
              <Button
                size="sm"
                variant="primary"
                disabled={rolling}
                onClick={() => {
                  if (!guardUsage('deploy-app')) return
                  onNewDeployment()
                }}
              >
                <Rocket className="size-3.5" aria-hidden /> New deployment
              </Button>
            ) : null}
          </div>
        </div>

        {sourceConfig ? (
          <div className="mt-3 border-t border-border-subtle pt-2.5">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <label className="flex items-center gap-2 text-xs text-text-secondary">
                <Switch
                  checked={sourceConfig.autoDeploy}
                  disabled={toggleSourceOption.isPending}
                  onCheckedChange={(checked) => toggleSourceOption.mutate({ autoDeploy: checked })}
                  aria-label="Auto-deploy on push"
                />
                <span>Auto-deploy on push</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-text-secondary">
                <Switch
                  checked={sourceConfig.prPreviews}
                  disabled={toggleSourceOption.isPending}
                  onCheckedChange={(checked) => toggleSourceOption.mutate({ prPreviews: checked })}
                  aria-label="Pull request previews"
                />
                <span>Pull request previews</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-text-secondary">
                <Switch
                  checked={sourceConfig.waitForCi}
                  disabled={toggleSourceOption.isPending}
                  onCheckedChange={(checked) => toggleSourceOption.mutate({ waitForCi: checked })}
                  aria-label="Wait for GitHub checks"
                />
                <span>Wait for GitHub checks</span>
              </label>
              <label className="flex items-center gap-2 text-xs text-text-secondary">
                <Switch
                  checked={sourceConfig.cancelInProgress}
                  disabled={toggleSourceOption.isPending}
                  onCheckedChange={(checked) => toggleSourceOption.mutate({ cancelInProgress: checked })}
                  aria-label="Cancel in-progress deploy on push"
                />
                <span>Cancel in-progress on push</span>
              </label>
            </div>
            <SourceFilterFields
              sourceConfig={sourceConfig}
              pending={toggleSourceOption.isPending}
              onSave={(patch) => toggleSourceOption.mutate(patch)}
            />
          </div>
        ) : null}

        {redeploy.error || toggleSourceOption.error ? (
          <Alert variant="danger" className="mt-3">
            {describeError(redeploy.error ?? toggleSourceOption.error).title}
          </Alert>
        ) : null}
      </div>

      {/* Release list or empty/loading states */}
      <div>
        {query.error || (action.error && !rollback) || (retryRuntime.error && !retry) ? (
          <div className="space-y-2 border-b border-border-subtle p-4">
            {query.error ? <Alert variant="danger">{describeError(query.error).title}</Alert> : null}
            {action.error && !rollback ? (
              <Alert variant="danger">{describeError(action.error).title}</Alert>
            ) : null}
            {retryRuntime.error && !retry ? (
              <Alert variant="danger">{describeError(retryRuntime.error).title}</Alert>
            ) : null}
          </div>
        ) : null}

        {query.isPending ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : releases.length === 0 ? (
          <div className="p-4">
            <EmptyState
              icon={History}
              title="No deployments yet"
              description="Deploy a release to start the application runtime and track logs."
            />
          </div>
        ) : (
          <ul className="divide-y divide-border-subtle">
            {releases.map((release, index) => {
              const autoExpand = index === 0 && (release.status === 'failed' || pending(release))
              const expanded = expandedOverrides[release.id] ?? autoExpand
              return (
                <ReleaseRow
                  key={release.id}
                  service={service}
                  release={release}
                  catalogApp={catalogApp}
                  catalogAppId={catalogAppId}
                  expanded={expanded}
                  onToggleExpanded={() =>
                    setExpandedOverrides((prev) => ({ ...prev, [release.id]: !expanded }))
                  }
                  queryKey={queryKey}
                  path={path}
                  rolling={rolling}
                  actionPending={action.isPending}
                  retryPending={retryRuntime.isPending}
                  canRedeploy={canRedeploy}
                  onRedeploy={() => {
                    if (!guardUsage('deploy-app')) return
                    redeploy.mutate(crypto.randomUUID())
                  }}
                  releaseTargetPortsAvailable={Boolean(releaseTargetPortsAvailable)}
                  retryingThis={retry?.releaseId === release.id ? retry : undefined}
                  retryPortValidationError={
                    retry?.releaseId === release.id && retryPort?.success === false
                      ? retryPort.error.issues[0]?.message
                      : undefined
                  }
                  retryMutationError={
                    retry?.releaseId === release.id && retryRuntime.error
                      ? describeError(retryRuntime.error).title
                      : undefined
                  }
                  onStartRetry={() => {
                    const selection = { releaseId: release.id, requestId: crypto.randomUUID() }
                    if (service.mode !== 'https' || !releaseTargetPortsAvailable) {
                      retryRuntime.mutate(selection)
                    } else {
                      retryRuntime.reset()
                      setRollback(undefined)
                      setRetry({ ...selection, port: '' })
                    }
                  }}
                  onUpdateRetryPort={(port) => {
                    retryRuntime.reset()
                    setRetry((prev) =>
                      prev ? { ...prev, requestId: crypto.randomUUID(), port } : undefined,
                    )
                  }}
                  onSubmitRetry={() => {
                    if (!retry || retryPort?.success === false || retryRuntime.isPending) return
                    retryRuntime.mutate({
                      releaseId: retry.releaseId,
                      requestId: retry.requestId,
                      targetPort: retryPort?.data,
                    })
                  }}
                  onCancelRetry={() => setRetry(undefined)}
                  rollingBackThis={rollback?.release.id === release.id ? rollback : undefined}
                  rollbackMutationError={
                    rollback?.release.id === release.id && action.error
                      ? describeError(action.error).title
                      : undefined
                  }
                  onStartRollback={() => {
                    action.reset()
                    setRetry(undefined)
                    setRollback({
                      release,
                      requestId: crypto.randomUUID(),
                      useCurrentEnvironment: false,
                    })
                  }}
                  onToggleRollbackEnv={(checked) => {
                    action.reset()
                    setRollback((prev) =>
                      prev
                        ? {
                            ...prev,
                            requestId: crypto.randomUUID(),
                            useCurrentEnvironment: checked,
                          }
                        : undefined,
                    )
                  }}
                  onConfirmRollback={() => {
                    if (!rollback) return
                    action.mutate({
                      releaseId: rollback.release.id,
                      requestId: rollback.requestId,
                      useCurrentEnvironment: rollback.useCurrentEnvironment,
                    })
                  }}
                  onCancelRollback={() => setRollback(undefined)}
                  onCancelPending={() => action.mutate({ releaseId: release.id })}
                />
              )
            })}
          </ul>
        )}
      </div>

      {query.hasNextPage ? (
        <div className="border-t border-border-subtle px-4 py-2.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? 'Loading…' : 'Load earlier releases'}
          </Button>
        </div>
      ) : null}
    </section>
  )
}

function ReleaseRow({
  service,
  release,
  catalogApp,
  catalogAppId,
  expanded,
  onToggleExpanded,
  queryKey,
  path,
  rolling,
  actionPending,
  retryPending,
  canRedeploy,
  onRedeploy,
  retryingThis,
  retryPortValidationError,
  retryMutationError,
  onStartRetry,
  onUpdateRetryPort,
  onSubmitRetry,
  onCancelRetry,
  rollingBackThis,
  rollbackMutationError,
  onStartRollback,
  onToggleRollbackEnv,
  onConfirmRollback,
  onCancelRollback,
  onCancelPending,
}: {
  service: HostedService
  release: HostedRelease
  catalogApp?: CatalogApp
  catalogAppId?: string
  expanded: boolean
  onToggleExpanded: () => void
  queryKey: readonly unknown[]
  path: string
  rolling: boolean
  actionPending: boolean
  retryPending: boolean
  canRedeploy: boolean
  onRedeploy: () => void
  releaseTargetPortsAvailable: boolean
  retryingThis?: { releaseId: string; requestId: string; port: string }
  retryPortValidationError?: string
  retryMutationError?: string
  onStartRetry: () => void
  onUpdateRetryPort: (port: string) => void
  onSubmitRetry: () => void
  onCancelRetry: () => void
  rollingBackThis?: { release: HostedRelease; requestId: string; useCurrentEnvironment: boolean }
  rollbackMutationError?: string
  onStartRollback: () => void
  onToggleRollbackEnv: (checked: boolean) => void
  onConfirmRollback: () => void
  onCancelRollback: () => void
  onCancelPending: () => void
}) {
  const slots = useConsoleSlots()
  const status = releaseStatusMeta(release)
  const canRetryRuntime = Boolean(release.builtImage && (release.status === 'failed' || release.status === 'retired'))
  const failureRetryHandler = canRetryRuntime && !rolling && !retryPending ? onStartRetry : undefined
  const failureRedeployHandler = canRedeploy && !rolling ? onRedeploy : undefined
  const failurePreview = release.failure && !expanded ? summarizeReleaseFailure(release.failure) : undefined
  const heading = formatReleaseHeading(release, { catalogApp, catalogAppId })
  const relativeTime = formatRelative(release.createdAt)
  const port = release.resolvedPort ?? release.targetPort

  const metaItems: string[] = [heading.subtitle]
  const computeLabel = formatCompactCompute(release.spec.cpu, release.spec.memory, release.spec.rootfsSize)
  if (computeLabel) metaItems.push(computeLabel)
  if (release.pullRequestNumber) metaItems.push(`PR #${release.pullRequestNumber}`)
  else if (release.trigger && release.trigger !== 'manual') {
    metaItems.push(formatReleaseTrigger(release.trigger))
  }
  if (port != null) metaItems.push(`Port ${port}`)
  if (relativeTime) metaItems.push(relativeTime)

  return (
    <li>
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 transition-colors hover:bg-surface-hover">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <QuietStatus tone={status.tone}>{status.label}</QuietStatus>
            <span className="truncate text-sm font-medium text-text-primary">{heading.title}</span>
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-text-muted">
            {metaItems.map((item, idx) => (
              <span key={`${release.id}-meta-${idx}`} className="inline-flex items-center gap-2">
                {idx > 0 ? <span className="text-text-faint" aria-hidden>·</span> : null}
                <span
                  title={idx === metaItems.length - 1 && relativeTime ? formatAbsolute(release.createdAt) : undefined}
                >
                  {item}
                </span>
              </span>
            ))}
            {release.expiresAt && (pending(release) || release.status === 'active') ? (
              <span className="inline-flex items-center gap-2">
                <span className="text-text-faint" aria-hidden>·</span>
                <span>
                  Expires <time dateTime={release.expiresAt}>{formatAbsolute(release.expiresAt)}</time>
                </span>
              </span>
            ) : null}
          </div>

          {failurePreview?.tone === 'warn' ? (
            <p className="text-xs text-tone-warning">
              {failurePreview.headline}
              {failurePreview.guidance ? <span className="text-text-muted"> — {failurePreview.guidance}</span> : null}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {release.status === 'failed' && slots.releaseFailureAction
            ? slots.releaseFailureAction({
                service,
                release,
                variant: 'row',
                ...(failureRetryHandler ? { onRetryRuntime: failureRetryHandler } : {}),
                ...(failureRedeployHandler ? { onRedeploy: failureRedeployHandler } : {}),
              })
            : null}

          {release.builtImage && (release.status === 'failed' || release.status === 'retired') ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={rolling || retryPending}
              onClick={onStartRetry}
            >
              Retry runtime
            </Button>
          ) : null}

          {pending(release) ? (
            <Button size="xs" variant="ghost" disabled={actionPending} onClick={onCancelPending}>
              Cancel
            </Button>
          ) : release.activatedAt && release.status !== 'active' ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={rolling || actionPending}
              onClick={onStartRollback}
            >
              Roll back
            </Button>
          ) : null}

          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
            className="text-text-secondary"
          >
            <Terminal className="size-3.5" aria-hidden />
            <span>{expanded ? 'Hide details' : 'Logs & details'}</span>
            <ChevronDown
              className={cn(
                'size-3.5 transition-transform motion-reduce:transition-none',
                expanded && 'rotate-180',
              )}
              aria-hidden
            />
          </Button>
        </div>
      </div>

      {/* Inline retry port prompt */}
      {retryingThis ? (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            onSubmitRetry()
          }}
          className="space-y-2 border-t border-border-subtle bg-surface-sunken/40 px-4 py-3"
        >
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-48 flex-1 space-y-1 text-xs text-text-secondary">
              <span>App port (optional)</span>
              <Input
                type="number"
                min={1}
                max={65535}
                value={retryingThis.port}
                placeholder="Keep release default port"
                disabled={retryPending}
                onChange={(event) => onUpdateRetryPort(event.target.value)}
              />
            </label>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              loading={retryPending}
              disabled={Boolean(retryPortValidationError) || retryPending}
            >
              Start runtime
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={retryPending} onClick={onCancelRetry}>
              Cancel
            </Button>
          </div>
          {retryPortValidationError ? <Alert variant="danger">{retryPortValidationError}</Alert> : null}
          {retryMutationError ? <Alert variant="danger">{retryMutationError}</Alert> : null}
        </form>
      ) : null}

      {/* Inline rollback confirm */}
      {rollingBackThis ? (
        <div className="space-y-2 border-t border-border-subtle bg-surface-sunken/40 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <p className="text-xs font-medium text-text-primary">
                Roll back to this version? Traffic switches once health checks pass.
              </p>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
                <Switch
                  checked={rollingBackThis.useCurrentEnvironment}
                  disabled={actionPending}
                  onCheckedChange={onToggleRollbackEnv}
                  aria-label="Use current environment draft instead of the snapshot from this release"
                />
                <span>Use current environment draft instead of the snapshot from this release</span>
              </label>
            </div>
            <div className="flex items-center gap-2">
              <Button size="xs" variant="primary" loading={actionPending} onClick={onConfirmRollback}>
                Confirm rollback
              </Button>
              <Button size="xs" variant="ghost" disabled={actionPending} onClick={onCancelRollback}>
                Cancel
              </Button>
            </div>
          </div>
          {rollbackMutationError ? <Alert variant="danger">{rollbackMutationError}</Alert> : null}
        </div>
      ) : null}

      {/* Inline logs and technical inspection drawer */}
      {expanded ? (
        <ReleaseInspector
          service={service}
          release={release}
          heading={heading}
          queryKey={queryKey}
          path={path}
          onRetryRuntime={failureRetryHandler}
          onRedeploy={failureRedeployHandler}
        />
      ) : null}
    </li>
  )
}

function ReleaseInspector({
  service,
  release,
  heading,
  queryKey,
  path,
  onRetryRuntime,
  onRedeploy,
}: {
  service: HostedService
  release: HostedRelease
  heading: ReturnType<typeof formatReleaseHeading>
  queryKey: readonly unknown[]
  path: string
  onRetryRuntime?: () => void
  onRedeploy?: () => void
}) {
  const isGithubSourceBuild =
    release.spec.source.kind === 'github' &&
    !release.rollbackFrom &&
    !release.recoveryFrom &&
    release.trigger !== 'resize'
  const hasBuildLogs = isGithubSourceBuild || release.status === 'failed'
  const hasRuntimeLogs = Boolean(release.sandboxId)
  const buildTabLabel = isGithubSourceBuild
    ? release.status === 'failed' && release.buildPhase === 'complete'
      ? 'Build & startup logs'
      : 'Build logs'
    : 'Startup logs'

  const defaultTab = hasBuildLogs && !hasRuntimeLogs ? 'build' : hasRuntimeLogs ? 'runtime' : hasBuildLogs ? 'build' : 'details'
  const [tab, setTab] = useState<'runtime' | 'build' | 'details'>(defaultTab)

  const runtimeQuery = useQuery({
    queryKey: [...queryKey, path, release.id, 'runtime-logs'],
    queryFn: ({ signal }) =>
      apiRequest(HostedReleaseLogsSchema, { path: `${path}/${release.id}/logs`, signal }),
    enabled: hasRuntimeLogs && tab === 'runtime',
    refetchInterval: pending(release) && tab === 'runtime' ? 3000 : false,
    retry: pending(release) ? 2 : false,
  })

  const buildQuery = useQuery({
    queryKey: [...queryKey, path, release.id, 'build-logs'],
    queryFn: ({ signal }) =>
      apiRequest(HostedBuildLogsSchema, { path: `${path}/${release.id}/build-logs`, signal }),
    enabled: hasBuildLogs && tab === 'build',
    refetchInterval: pending(release) && tab === 'build' ? 2500 : false,
    retry: false,
  })

  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const failure = release.failure ? summarizeReleaseFailure(release.failure) : undefined
  const activeOutput = tab === 'runtime' ? runtimeQuery.data?.output : buildQuery.data?.output
  const activeLoading = tab === 'runtime' ? runtimeQuery.isPending : buildQuery.isPending
  const activeFetching = tab === 'runtime' ? runtimeQuery.isFetching : buildQuery.isFetching
  const activeError = tab === 'runtime' ? runtimeQuery.error : buildQuery.error

  return (
    <div className="space-y-3 border-t border-border-subtle bg-surface-sunken/60 px-4 py-3">
      {failure ? (
        <Alert
          variant={failure.tone === 'warn' ? 'warn' : 'danger'}
          title={failure.headline}
          className="text-xs"
        >
          {failure.guidance ? <p>{failure.guidance}</p> : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {release.status === 'failed' && slots.releaseFailureAction
              ? slots.releaseFailureAction({
                  service,
                  release,
                  variant: 'alert',
                  ...(onRetryRuntime ? { onRetryRuntime } : {}),
                  ...(onRedeploy ? { onRedeploy } : {}),
                })
              : null}
            {failure.showBillingCta && features.billing ? (
              <Button variant="secondary" size="xs" asChild>
                <ConsoleLink to="/billing">Add credits in Billing</ConsoleLink>
              </Button>
            ) : null}
            {failure.raw !== failure.headline ? (
              <details>
                <summary className="cursor-pointer text-[11px] font-medium text-text-muted hover:text-text-secondary">
                  Technical details
                </summary>
                <code className="mt-1 block break-all font-mono text-[11px] text-text-muted">
                  {failure.raw}
                </code>
              </details>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {/* Inline view tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Deployment inspection views" className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface-base p-0.5">
          {hasRuntimeLogs ? (
            <DrawerTabButton active={tab === 'runtime'} onClick={() => setTab('runtime')}>
              Runtime logs
            </DrawerTabButton>
          ) : null}
          {hasBuildLogs ? (
            <DrawerTabButton active={tab === 'build'} onClick={() => setTab('build')}>
              {buildTabLabel}
            </DrawerTabButton>
          ) : null}
          <DrawerTabButton active={tab === 'details'} onClick={() => setTab('details')}>
            Technical details
          </DrawerTabButton>
        </div>

        {(tab === 'runtime' && hasRuntimeLogs) || (tab === 'build' && hasBuildLogs) ? (
          <div className="flex items-center gap-2">
            {pending(release) ? (
              <QuietStatus tone="info">Streaming</QuietStatus>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              disabled={activeFetching}
              onClick={() =>
                tab === 'runtime' ? void runtimeQuery.refetch() : void buildQuery.refetch()
              }
            >
              <RefreshCw
                className={cn('size-3', activeFetching && 'animate-spin')}
                aria-hidden
              />
              Refresh
            </Button>
            {activeOutput ? <CopyButton value={activeOutput} label="Copy logs" /> : null}
          </div>
        ) : null}
      </div>

      {/* Tab content */}
      {tab === 'build' && hasBuildLogs ? (
        <div className="space-y-2">
          {release.railpack ? (
            <RailpackSummary info={release.railpack} />
          ) : null}
          <LogTerminal
            loading={activeLoading}
            error={activeError ? describeError(activeError).title : undefined}
            phase={buildQuery.data?.phase}
            output={
              buildQuery.data?.output ||
              (pending(release) && !buildQuery.data?.phase
                ? 'Queued. Build output appears automatically when the builder starts.'
                : 'No build output recorded yet.')
            }
          />
        </div>
      ) : tab === 'runtime' && hasRuntimeLogs ? (
        <LogTerminal
          loading={activeLoading}
          error={activeError ? describeError(activeError).title : undefined}
          output={
            runtimeQuery.data?.output ||
            (pending(release)
              ? 'Waiting for application startup output…'
              : 'No container log output was captured for this release.')
          }
        />
      ) : (
        <TechnicalDetailsGrid service={service} release={release} heading={heading} />
      )}
    </div>
  )
}

function DrawerTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: string
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'cursor-pointer rounded-sm border px-2.5 py-1 text-xs font-medium transition-colors',
        active
          ? 'border-border-default bg-secondary-bg text-text-primary'
          : 'border-transparent text-text-muted hover:bg-secondary-bg-hover hover:text-text-primary',
      )}
    >
      {children}
    </button>
  )
}

function RailpackSummary({ info }: { info: HostedRailpackInfo }) {
  return (
    <div className="rounded-md border border-border-subtle bg-surface-base px-3 py-2 text-xs text-text-secondary">
      <p>
        Builder: Railpack{info.version ? ` ${info.version}` : ''}
        {info.providers.length ? ` · ${info.providers.join(', ')}` : ''}
      </p>
      {info.packages.length ? (
        <p className="mt-0.5 break-words font-mono text-[11px] text-text-muted">
          {info.packages.map((tool) => `${tool.name}@${tool.version}`).join(', ')}
        </p>
      ) : null}
    </div>
  )
}

function LogTerminal({
  loading,
  error,
  phase,
  output,
}: {
  loading: boolean
  error?: string
  phase?: string | null
  output: string
}) {
  if (loading) {
    return (
      <div className="rounded-md border border-border-subtle bg-surface-sunken p-3 text-xs text-text-muted">
        Loading log output…
      </div>
    )
  }
  if (error) {
    return <Alert variant="danger">{error}</Alert>
  }
  return (
    <div className="overflow-hidden rounded-md border border-border-subtle bg-surface-sunken">
      {phase ? (
        <div className="border-b border-border-subtle px-3 py-1.5 text-[11px] font-medium capitalize text-text-muted">
          Phase: {phase}
        </div>
      ) : null}
      <pre className="max-h-72 overflow-auto p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all text-text-secondary">
        {output}
      </pre>
    </div>
  )
}

function TechnicalDetailsGrid({
  service,
  release,
  heading,
}: {
  service: HostedService
  release: HostedRelease
  heading: ReturnType<typeof formatReleaseHeading>
}) {
  const imageRef = heading.imageDetails?.full ?? release.builtImage?.image
  const resolvedPort = release.resolvedPort ?? release.targetPort

  return (
    <div className="rounded-md border border-border-subtle bg-surface-base">
      <dl className="divide-y divide-border-subtle text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <dt className="text-text-muted">Release ID</dt>
          <dd className="flex items-center gap-1.5 font-mono text-text-secondary">
            <span>{truncateId(release.id, 12, 6)}</span>
            <CopyButton value={release.id} label="Copy release ID" />
          </dd>
        </div>

        {imageRef ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <dt className="text-text-muted">
              Container artifact{heading.imageDetails?.registry ? ` (${heading.imageDetails.registry})` : ''}
            </dt>
            <dd className="flex min-w-0 max-w-full items-center gap-1.5 font-mono text-text-secondary">
              <span className="break-all text-right">{imageRef}</span>
              <CopyButton value={imageRef} label="Copy container image reference" />
            </dd>
          </div>
        ) : null}

        {release.builtImage ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <dt className="text-text-muted">Build metadata</dt>
            <dd className="font-mono text-text-secondary">
              {release.builtImage.builder} · {release.builtImage.commit.slice(0, 7)}
            </dd>
          </div>
        ) : null}

        {resolvedPort != null ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <dt className="text-text-muted">Application port</dt>
            <dd className="font-mono text-text-secondary">
              {resolvedPort} ({service.mode})
            </dd>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <dt className="text-text-muted">Created</dt>
          <dd className="text-text-secondary">{formatAbsolute(release.createdAt)}</dd>
        </div>

        {release.activatedAt ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <dt className="text-text-muted">Activated</dt>
            <dd className="text-text-secondary">{formatAbsolute(release.activatedAt)}</dd>
          </div>
        ) : null}
      </dl>
    </div>
  )
}

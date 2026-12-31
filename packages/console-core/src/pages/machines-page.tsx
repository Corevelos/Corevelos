import { ConsoleLink as Link, useConsoleNavigate } from '../runtime/console-link'
import { useUsageGuard } from '../runtime/console-context'
import { useConsoleSessionStore } from '../runtime/session-bridge'
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Layers, RefreshCw, SearchX, Server, Terminal } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { HostedService } from '@corevelos/contract'

import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Alert } from '../components/ui/alert'
import { ErrorAlert } from '../components/ui/error-alert'
import { Button } from '../components/ui/button'
import { EmptyState } from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import { useHosting } from '../features/networking/api'
import { ApplicationWorkspace } from '../features/networking/applications'
import { CreateResourceMenu, resolveCreateMenuAvailability } from '../features/machines/create-resource-menu'
import { CreateVmMethodsDialog, CreateVmMethodsPanel } from '../features/machines/create-vm-methods'
import { DeployApplicationView, type DeployApplicationInitialPreset } from '../features/networking/deploy-application-dialog'
import { MachinesOnboarding } from '../features/onboarding/machines-onboarding'
import { ONBOARDING_HEADER } from '../features/onboarding/onboarding-config'
import { useIsUserGraduatedLocal, useOnboardingStore } from '../features/onboarding/onboarding-state'
import { CreateSandboxView, type CreateSandboxInitialPreset } from '../features/sandboxes/create-sandbox-dialog'
import { BulkMachineActions } from '../features/sandboxes/bulk-machine-actions'
import { FleetFilters } from '../features/sandboxes/fleet-filters'
import { FleetTable } from '../features/sandboxes/fleet-table'
import { RUN_METADATA_KEY, RunsGroupTable } from '../features/sandboxes/runs-group-table'
import { useActiveProject } from '../features/workspace/workspace-state'
import { describeError, isNotFound } from '../lib/api/errors'
import { useApiKeys, useDismissQuickstart, useLimits, useOnboarding, useSandboxGroups, useSandboxPage, useTemplates } from '../lib/api/core-hooks'
import { buildFleetQuery, describeLabelFilter, parseLabelFilters } from '../lib/fleet-filter'
import {
  DEFAULT_MACHINE_PAGE_SIZE,
  buildMachineInventory,
  resolveMachinePagePresentation,
  resolveVisiblePageSizes,
} from '../lib/machine-inventory'
import { parseFleetLocation } from '../lib/core-url-state'
import { cn } from '../lib/utils'

const DnsReturn = lazy(() => import('../features/networking/dns-return').then(m => ({ default: m.DnsReturn })))
const GitHubReturn = lazy(() => import('../features/networking/github-return').then(m => ({ default: m.GitHubReturn })))

export type MachinesPageSearch = ReturnType<typeof parseFleetLocation>

export function MachinesPage({ search }: { search: MachinesPageSearch }) {
  if (search.githubState) return <Suspense fallback={<Skeleton className="m-5 h-24" />}><GitHubReturn search={search} /></Suspense>
  if (search.stateToken || search.dnsService) return <Suspense fallback={<Skeleton className="m-5 h-24" />}><DnsReturn search={search} /></Suspense>
  if (search.service) return <ApplicationWorkspace key={search.service} id={search.service} search={search} />
  return <ProjectResources search={search} />
}

const GITHUB_DEPLOY_PRESET: DeployApplicationInitialPreset = {
  id: 'github',
  title: 'Deploy app from GitHub',
  defaultSource: 'github',
}

function ProjectResources({ search }: { search: MachinesPageSearch }) {
  const navigate = useConsoleNavigate()
  const guardUsage = useUsageGuard()
  const [machinePreset, setMachinePreset] = useState<CreateSandboxInitialPreset | undefined>(undefined)
  const [deployPreset, setDeployPreset] = useState<DeployApplicationInitialPreset | undefined>(() =>
    search.deploy === 'github' || search.deployGitHub ? GITHUB_DEPLOY_PRESET : undefined,
  )
  const [skippedScopeKey, setSkippedScopeKey] = useState<string | null>(null)
  const [vmMethodsOpen, setVmMethodsOpen] = useState(false)
  const [inventoryTab, setInventoryTab] = useState<'machines' | 'runs'>('machines')
  const [pageSize, setPageSize] = useState<number>(DEFAULT_MACHINE_PAGE_SIZE)
  const [cursorHistory, setCursorHistory] = useState<(string | undefined)[]>([])
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const active = useActiveProject()
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const locallyGraduated = useIsUserGraduatedLocal(userId)
  const markGraduated = useOnboardingStore((state) => state.markGraduated)
  const onboarding = useOnboarding()
  useLimits()
  const dismissQuickstart = useDismissQuickstart()
  const projectId = search.project ?? active.activeProjectId
  const project = active.projects.find(item => item.id === projectId)
  const workspace = search.scope === 'workspace'
  const scopeKey = workspace ? 'workspace' : (projectId ?? '__none__')
  const onboardingSkipped = skippedScopeKey === scopeKey
  const hosting = useHosting(projectId)
  const caps = hosting.data
  const canDeploy = Boolean(projectId && !project?.archivedAt && caps?.managedReleasesAvailable)
  const canCreateMachine = !project?.archivedAt
  const createMenuAvailability = resolveCreateMenuAvailability({
    hasProject: Boolean(projectId),
    projectArchived: Boolean(project?.archivedAt),
    hostingPending: Boolean(projectId) && hosting.isPending,
    hostingError: Boolean(projectId) && Boolean(hosting.error) && !caps,
    managedReleasesAvailable: caps?.managedReleasesAvailable,
    githubReleasesAvailable: caps?.githubReleasesAvailable,
  })

  const inventoryQuery = search.q ?? search.appQuery
  const labelError = search.label === undefined ? undefined : describeLabelFilter(search.label)
  const fleetProject = workspace ? undefined : projectId ?? undefined
  const query = useMemo(
    () => buildFleetQuery({ ...search, project: fleetProject }, labelError, pageSize),
    [search.state, search.label, search.cursor, fleetProject, labelError, pageSize],
  )
  const page = useSandboxPage(query)
  const filterMachines = search.state !== undefined || (!labelError && parseLabelFilters(search.label).length > 0)
  const entries = useMemo(() => buildMachineInventory({
    apps: workspace ? [] : caps?.services ?? [],
    machines: page.data?.sandboxes ?? [],
    query: inventoryQuery,
    filterMachines,
  }), [workspace, caps?.services, page.data?.sandboxes, inventoryQuery, filterMachines])
  const projectNames = useMemo(() => new Map(active.projects.map(item => [item.id, item.name])), [active.projects])
  const selectableMachines = useMemo(
    () => entries.flatMap(entry => (entry.kind === 'machine' && entry.machine !== undefined ? [entry.machine] : [])),
    [entries],
  )
  const selectableIds = useMemo(
    () => selectableMachines.map(machine => machine.sandboxId),
    [selectableMachines],
  )
  const selectedMachines = useMemo(
    () => selectableMachines.filter(machine => selectedIds.has(machine.sandboxId)),
    [selectableMachines, selectedIds],
  )
  const nextToken = page.data?.nextToken
  const paged = search.cursor !== undefined
  const choosingProject = !workspace && !search.project && active.isLoading
  const mineTotal = page.data?.activity
    ? page.data.activity.mine.running +
      page.data.activity.mine.paused +
      page.data.activity.mine.pausing
    : 0
  const workspaceTotal = page.data?.activity
    ? (page.data.activity.organization ?? page.data.activity.mine).running +
      (page.data.activity.organization ?? page.data.activity.mine).paused +
      (page.data.activity.organization ?? page.data.activity.mine).pausing
    : undefined
  const personalHasApps = organizationId === null && (caps?.services.length ?? 0) > 0
  const onboardingGraduated =
    locallyGraduated || Boolean(onboarding.data?.graduated) || mineTotal > 0 || personalHasApps
  const workspaceHasResources =
    (workspaceTotal ?? 0) > 0 || Boolean(onboarding.data?.workspaceHasApps)
  const onboardingReady = onboardingGraduated || onboarding.isSuccess
  const narrowed = paged || filterMachines || Boolean(inventoryQuery?.trim())
  const waitingForOnboarding =
    !onboardingGraduated &&
    !workspaceHasResources &&
    !narrowed &&
    !search.quickstart &&
    entries.length === 0 &&
    onboarding.isPending
  const loading =
    choosingProject ||
    page.isPending ||
    (!workspace && Boolean(projectId) && hosting.isPending) ||
    waitingForOnboarding
  const refreshing = page.isFetching || hosting.isFetching
  const hostingFailure = hosting.error ? describeError(hosting.error) : undefined
  const machineFailure = page.error ? describeError(page.error) : undefined
  const { showOnboarding, showManagedDeploymentsDisabled } = resolveMachinePagePresentation({
    choosingProject,
    loading,
    hasPageData: Boolean(page.data),
    entryCount: entries.length,
    narrowed,
    quickstartRequested: Boolean(search.quickstart),
    onboardingSkipped,
    onboardingGraduated,
    onboardingReady,
    workspaceHasResources,
    managedReleasesAvailable: caps?.managedReleasesAvailable,
    hostingError: Boolean(hosting.error),
  })
  // The Runs & Metadata tab only makes sense once the user has actually tagged
  // a VM with `run_id`. Until the grouped API proves at least one such group
  // exists, the machines/metadata switcher stays hidden entirely.
  const runGroups = useSandboxGroups(
    {
      groupBy: RUN_METADATA_KEY,
      ...(fleetProject ? { projectId: fleetProject } : {}),
      limit: 1,
    },
    { enabled: !showOnboarding && !loading && Boolean(page.data) },
  )
  const hasRunTaggedMachines = (runGroups.data?.groups.length ?? 0) > 0
  const showingRuns = hasRunTaggedMachines && inventoryTab === 'runs'

  useEffect(() => {
    // If the last run-tagged VM disappears while the grouped view is open,
    // fall back to Machines instead of stranding the user on a hidden tab.
    if (inventoryTab === 'runs' && runGroups.data && !hasRunTaggedMachines) {
      setInventoryTab('machines')
    }
  }, [inventoryTab, runGroups.data, hasRunTaggedMachines])

  useEffect(() => {
    setCursorHistory([])
  }, [scopeKey])

  // Selection is scoped to one visible page of one view. Any navigation,
  // filter, page-size, or tab change must not leave unseen VMs armed for a
  // bulk action.
  const selectionScopeKey = [
    scopeKey,
    search.project ?? '',
    workspace ? 'workspace' : 'project',
    inventoryTab,
    inventoryQuery ?? '',
    search.state ?? '',
    search.label ?? '',
    search.cursor ?? '',
    String(pageSize),
  ].join('\u0000')
  useEffect(() => {
    setSelectedIds(previous => (previous.size === 0 ? previous : new Set()))
  }, [selectionScopeKey])

  // A row that vanished (deleted elsewhere, or by the action just completed)
  // cannot stay selected — otherwise the next action would target an ID the
  // user can no longer see.
  useEffect(() => {
    setSelectedIds(previous => {
      if (previous.size === 0) return previous
      const visible = new Set(selectableIds)
      let changed = false
      const next = new Set<string>()
      for (const id of previous) {
        if (visible.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : previous
    })
  }, [selectableIds])

  const toggleMachineSelection = (sandboxId: string, selected: boolean) => {
    setSelectedIds(previous => {
      const next = new Set(previous)
      if (selected) next.add(sandboxId)
      else next.delete(sandboxId)
      return next
    })
  }
  const toggleAllMachines = (selected: boolean) => {
    setSelectedIds(selected ? new Set(selectableIds) : new Set())
  }
  const removeSelectedIds = (sandboxIds: readonly string[]) => {
    setSelectedIds(previous => {
      if (previous.size === 0) return previous
      const next = new Set(previous)
      let changed = false
      for (const id of sandboxIds) {
        if (next.delete(id)) changed = true
      }
      return changed ? next : previous
    })
  }
  const clearSelection = () => setSelectedIds(previous => (previous.size === 0 ? previous : new Set()))

  useEffect(() => {
    if (search.cursor === undefined) {
      setCursorHistory([])
    }
  }, [search.cursor])

  useEffect(() => {
    if (!userId || locallyGraduated) return
    if (onboarding.data?.graduated || mineTotal > 0 || personalHasApps) {
      markGraduated(userId)
    }
  }, [userId, locallyGraduated, onboarding.data?.graduated, mineTotal, personalHasApps, markGraduated])

  const quickstartOpenedManually =
    Boolean(search.quickstart) && (onboardingGraduated || workspaceHasResources || entries.length > 0)

  const handleExitQuickstart = () => {
    setSkippedScopeKey(scopeKey)
    if (!onboardingGraduated) {
      dismissQuickstart.mutate()
    }
    if (search.quickstart) {
      void navigate({
        search: previous => ({ ...previous, quickstart: undefined }),
        replace: true,
      })
    }
  }

  const templates = useTemplates({ kind: 'template' }, { enabled: showOnboarding })
  const apiKeys = useApiKeys({ enabled: showOnboarding })

  const openDeployment = (app: HostedService) => {
    setDeployPreset(undefined)
    void navigate({
      search: previous => ({
        ...previous,
        project: app.projectId,
        service: app.id,
        section: 'deployments',
        scope: undefined,
        quickstart: undefined,
        deploy: undefined,
        deployGitHub: undefined,
        create: undefined,
        cursor: workspace ? undefined : previous.cursor,
      }),
      hash: '',
    })
  }
  const deployMode = search.deploy ?? (search.deployGitHub ? 'github' : undefined)
  const closeDeployView = () => {
    setDeployPreset(undefined)
    void navigate({
      search: previous => ({ ...previous, deploy: undefined, deployGitHub: undefined }),
      replace: true,
    })
  }
  const closeCreateView = () => {
    setMachinePreset(undefined)
    void navigate({
      search: previous => ({ ...previous, create: undefined }),
      replace: true,
    })
  }
  const visiblePageSizes = useMemo(
    () =>
      resolveVisiblePageSizes({
        entryCount: entries.length,
        pageSize,
        hasNextPage: Boolean(nextToken),
        isPaged: paged,
        totalHint: workspace ? workspaceTotal : undefined,
      }),
    [entries.length, pageSize, nextToken, paged, workspace, workspaceTotal],
  )
  const showPaginationBar = !choosingProject && (paged || Boolean(nextToken) || visiblePageSizes.length > 0)

  const activityControls = (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Refresh inventory"
      title="Refresh inventory"
      disabled={refreshing}
      onClick={() => {
        void page.refetch()
        if (projectId) void hosting.refetch()
      }}
    >
      <RefreshCw className={cn(refreshing && 'motion-safe:animate-spin')} />
    </Button>
  )

  if (search.create === 'vm') {
    if (choosingProject) {
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={closeCreateView}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Machines</span>
              </button>
              <h1>{machinePreset?.title ?? 'Create a VM'}</h1>
              <p className="mt-0.5 text-xs text-text-muted">Loading active project…</p>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-5xl">
            <Skeleton className="h-56 w-full" />
          </PageBody>
        </PageShell>
      )
    }

    if (!canCreateMachine) {
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={closeCreateView}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Machines</span>
              </button>
              <h1>{machinePreset?.title ?? 'Create a VM'}</h1>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-3xl">
            <Alert variant="neutral" title="This project is archived">
              Unarchive this project or switch to another active project first to create a VM.
              <div className="mt-3">
                <Button size="sm" variant="ghost" onClick={closeCreateView}>Back to Machines</Button>
              </div>
            </Alert>
          </PageBody>
        </PageShell>
      )
    }

    return (
      <CreateSandboxView
        key={`${projectId ?? 'default'}:${machinePreset?.id ?? 'vm'}`}
        projectId={projectId ?? undefined}
        projectName={project?.name}
        backLabel={showOnboarding ? 'Quickstart' : 'Machines'}
        initialPreset={machinePreset}
        onClose={closeCreateView}
      />
    )
  }

  if (deployMode !== undefined) {
    if (choosingProject || (Boolean(projectId) && hosting.isPending && !caps)) {
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={closeDeployView}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Machines</span>
              </button>
              <h1>{deployMode === 'github' ? 'Deploy app from GitHub' : 'Deploy application'}</h1>
              <p className="mt-0.5 text-xs text-text-muted">Checking deployment capabilities…</p>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-5xl">
            <Skeleton className="h-56 w-full" />
          </PageBody>
        </PageShell>
      )
    }

    if (!projectId || !canDeploy || !caps || (deployMode === 'github' && !caps.githubReleasesAvailable)) {
      const githubDisabledOnly = Boolean(
        projectId && !project?.archivedAt && caps?.managedReleasesAvailable && deployMode === 'github' && !caps.githubReleasesAvailable,
      )
      const reasonTitle = !projectId
        ? 'Select an active project'
        : project?.archivedAt
          ? 'This project is archived'
          : hosting.error && !caps
            ? describeError(hosting.error).title
            : !caps?.managedReleasesAvailable
              ? 'Managed deployments are disabled'
              : 'GitHub deployments are disabled'
      const reasonHint = !projectId
        ? 'Choose an active project from the workspace switcher to deploy applications.'
        : project?.archivedAt
          ? 'Unarchive this project or switch to another active project first.'
          : hosting.error && !caps
            ? describeError(hosting.error).hint
            : githubDisabledOnly
              ? 'GitHub source builds require a configured builder template and registry on this installation. Deploy an app from templates, Docker image, or machine template instead.'
              : 'Managed application deployments are not enabled on this installation.'
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={closeDeployView}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Machines</span>
              </button>
              <h1>{deployMode === 'github' ? 'Deploy app from GitHub' : 'Deploy application'}</h1>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-3xl">
            <Alert variant={hosting.error && !caps ? (describeError(hosting.error).tone ?? 'danger') : 'neutral'} title={reasonTitle}>
              {reasonHint}
              <div className="mt-3 flex flex-wrap gap-2">
                {hosting.error && !caps ? (
                  <Button size="sm" variant="secondary" onClick={() => void hosting.refetch()}>Retry</Button>
                ) : null}
                {githubDisabledOnly ? (
                  <>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        setDeployPreset(undefined)
                        void navigate({
                          search: previous => ({ ...previous, deploy: 'app', deployGitHub: undefined }),
                          replace: true,
                        })
                      }}
                    >
                      Deploy container image or app
                    </Button>
                    <Button asChild size="sm" variant="secondary">
                      <Link to="/templates" search={{ type: 'apps' }}>Browse app templates</Link>
                    </Button>
                  </>
                ) : null}
                <Button size="sm" variant="ghost" onClick={closeDeployView}>Back to Machines</Button>
              </div>
            </Alert>
          </PageBody>
        </PageShell>
      )
    }

    const activePreset = deployPreset ?? (deployMode === 'github' ? GITHUB_DEPLOY_PRESET : undefined)
    return (
      <DeployApplicationView
        key={`${projectId}:${activePreset?.id ?? deployMode}`}
        projectId={projectId}
        projectName={project?.name}
        imageAvailable={Boolean(caps.imageReleasesAvailable)}
        githubAvailable={Boolean(caps.githubReleasesAvailable)}
        githubAppAvailable={Boolean(caps.githubAppAvailable)}
        environmentAvailable={Boolean(caps.environmentAvailable)}
        releaseTargetPortsAvailable={caps.releaseTargetPortsAvailable}
        buildRegistry={caps.buildRegistry}
        buildRegistryManaged={Boolean(caps.buildRegistryManaged)}
        publicTcpAvailable={caps.publicTcpAvailable}
        runtimeTemplateBounds={caps.runtimeTemplateBounds}
        initialPreset={activePreset}
        backLabel="Machines"
        onClose={(created) => {
          if (created) {
            openDeployment(created)
            return
          }
          closeDeployView()
        }}
        onDeployed={openDeployment}
      />
    )
  }

  return (
    <PageShell>
      <PageHeader className="min-h-20 py-3">
        {showOnboarding ? (
          <>
            <div>
              <h1>{ONBOARDING_HEADER.title}</h1>
              <p className="max-w-[72ch]">
                {ONBOARDING_HEADER.description}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleExitQuickstart}
            >
              {quickstartOpenedManually ? 'Back to Machines' : ONBOARDING_HEADER.skipLabel}
            </Button>
          </>
        ) : (
          <>
            <div><h1>VMs</h1><p>Virtual machines can run AI agents and host apps.</p></div>
            <CreateResourceMenu
              availability={createMenuAvailability}
              onCreateVm={() => {
                if (!guardUsage('create-vm')) return
                setMachinePreset(undefined)
                void navigate({
                  search: previous => ({ ...previous, create: 'vm', deploy: undefined, deployGitHub: undefined, quickstart: undefined }),
                })
              }}
              onDeployAppFromGithub={() => {
                if (!guardUsage('deploy-app')) return
                setDeployPreset(GITHUB_DEPLOY_PRESET)
                void navigate({ search: previous => ({ ...previous, deploy: 'github', quickstart: undefined }) })
              }}
            />
          </>
        )}
      </PageHeader>

      <PageBody contentClassName="max-w-screen-2xl">
        {showOnboarding ? (
          <div className="space-y-4">
            {!workspace && hostingFailure && !isNotFound(hosting.error) ? (
              <ErrorAlert failure={hostingFailure} title="Could not load applications" />
            ) : null}
            {machineFailure ? (
              <ErrorAlert
                failure={machineFailure}
                title={page.data ? 'Could not refresh machines' : 'Could not load machines'}
              />
            ) : null}
            <MachinesOnboarding
              showHeader={false}
              projectId={projectId ?? undefined}
              projectName={project?.name}
              canDeploy={canDeploy}
              canCreateMachine={canCreateMachine}
              templates={templates.data}
              apiKeys={apiKeys.data}
              apiKeysLoading={apiKeys.isPending}
              apiKeysError={apiKeys.isError}
              onSkipOnboarding={handleExitQuickstart}
              onDeployPreset={(preset) => {
                if (!guardUsage('deploy-app')) return
                setDeployPreset(preset)
                void navigate({ search: previous => ({ ...previous, deploy: 'app' }) })
              }}
              onMachinePreset={(preset, templateId) => {
                if (!guardUsage('create-vm')) return
                setMachinePreset({
                  id: preset.id,
                  title: preset.title,
                  description: preset.description,
                  name: preset.namePlaceholder,
                  namePlaceholder: preset.namePlaceholder,
                  template: templateId,
                  runMode: preset.runMode,
                  timeoutSeconds: preset.timeoutSeconds,
                  autoPause: preset.autoPause,
                  publicExposure: preset.publicExposure,
                  probeKind: preset.probeKind,
                  probePort: preset.probePort,
                  probePath: preset.probePath,
                })
                void navigate({ search: previous => ({ ...previous, create: 'vm' }) })
              }}
            />
          </div>
        ) : (
          <>
            <section id="applications" aria-label="Resource inventory" className="min-w-0 scroll-mt-4 overflow-hidden rounded-xl border border-border-subtle">
            {hasRunTaggedMachines || (!loading && entries.length > 0) ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2">
                {hasRunTaggedMachines ? (
                  <div role="tablist" aria-label="Inventory views" className="inline-flex items-center gap-1 text-xs">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inventoryTab === 'machines'}
                      onClick={() => setInventoryTab('machines')}
                      className={cn(
                        'inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors',
                        inventoryTab === 'machines'
                          ? 'border-border-default bg-surface-base text-text-primary'
                          : 'border-transparent text-text-muted hover:bg-secondary-bg-hover hover:text-text-primary',
                      )}
                    >
                      <Server className="size-3.5" aria-hidden />
                      Machines
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inventoryTab === 'runs'}
                      onClick={() => setInventoryTab('runs')}
                      className={cn(
                        'inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors',
                        inventoryTab === 'runs'
                          ? 'border-border-default bg-surface-base text-text-primary'
                          : 'border-transparent text-text-muted hover:bg-secondary-bg-hover hover:text-text-primary',
                      )}
                    >
                      <Layers className="size-3.5" aria-hidden />
                      Runs &amp; Metadata
                    </button>
                  </div>
                ) : null}
                {!showingRuns && !loading && entries.length > 0 ? (
                  <span className="ml-auto text-xs text-text-faint tabular-nums">
                    {entries.length} {entries.length === 1 ? 'item' : 'items'}
                    {paged || nextToken ? ' on this page' : ''}
                  </span>
                ) : null}
              </div>
            ) : null}

            {showingRuns ? (
              <RunsGroupTable
                projectId={fleetProject}
                onInspectGroup={(groupKey, groupValue) => {
                  const candidateLabel = `${groupKey}=${groupValue}`
                  const labelInvalid = describeLabelFilter(candidateLabel) !== undefined
                  setInventoryTab('machines')
                  setCursorHistory([])
                  void navigate({
                    search: previous => ({
                      ...previous,
                      ...(labelInvalid
                        ? { label: undefined, q: groupValue }
                        : { label: candidateLabel }),
                      cursor: undefined,
                    }),
                  })
                }}
              />
            ) : (
            <>
            <FleetFilters
              search={{ ...search, q: inventoryQuery }}
              labelError={labelError}
              workspace={workspace}
              activity={activityControls}
              onChange={update => {
                void navigate({
                  search: previous => {
                    const prev = previous as MachinesPageSearch
                    const next = update({ ...prev, q: prev.q ?? prev.appQuery })
                    if (next.cursor === undefined && prev.cursor !== undefined) {
                      setCursorHistory([])
                    }
                    return {
                      ...next,
                      appQuery: undefined,
                      quickstart: undefined,
                    }
                  },
                  replace: true,
                })
              }}
            />

            {labelError ? <Alert className="m-3" variant="warn" title="Label filter not applied">{labelError}</Alert> : null}
            {!workspace && hostingFailure && !isNotFound(hosting.error) ? (
              <ErrorAlert className="m-3" failure={hostingFailure} title="Could not load applications" />
            ) : null}
            {machineFailure ? (
              <ErrorAlert
                className="m-3"
                failure={machineFailure}
                title={page.data ? 'Could not refresh machines' : 'Could not load machines'}
              />
            ) : null}
            {!choosingProject && entries.length ? (
              <>
                {selectedMachines.length > 0 ? (
                  <BulkMachineActions
                    selectedMachines={selectedMachines}
                    projectId={workspace ? undefined : projectId ?? undefined}
                    onRemoveSelection={removeSelectedIds}
                    onClearSelection={clearSelection}
                  />
                ) : null}
                <FleetTable
                  key={workspace ? 'workspace' : projectId}
                  entries={entries}
                  search={search}
                  workspace={workspace}
                  projectNames={projectNames}
                  appsAvailable={!workspace && caps !== undefined}
                  selection={selectableIds.length > 0 ? {
                    selectedIds,
                    onToggle: toggleMachineSelection,
                    onToggleAll: toggleAllMachines,
                  } : undefined}
                />
                <div className="flex items-center justify-center border-t border-border-subtle px-4 py-2 text-xs text-text-muted">
                  <button
                    type="button"
                    onClick={() => setVmMethodsOpen(true)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-text-muted transition-colors hover:bg-secondary-bg-hover hover:text-text-primary focus-visible:outline-none"
                  >
                    <Terminal className="size-3.5" aria-hidden />
                    <span>Other ways to create VMs</span>
                    <ArrowRight className="size-3 text-text-faint" aria-hidden />
                  </button>
                </div>
              </>
            ) : loading ? (
              <div className="space-y-2 px-4 py-3" aria-label="Loading inventory">
                {[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-10 w-full" />)}
              </div>
            ) : page.data ? (
              narrowed ? (
                <EmptyState
                  icon={SearchX}
                  title="No matching resources on this page"
                  description="Try a different search or clear the filters."
                  action={(
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setCursorHistory([])
                        void navigate({
                          search: previous => ({
                            ...previous,
                            q: undefined,
                            appQuery: undefined,
                            state: undefined,
                            label: undefined,
                            cursor: undefined,
                            quickstart: undefined,
                          }),
                          replace: true,
                        })
                      }}
                    >
                      Clear filters
                    </Button>
                  )}
                />
              ) : (
                <div className="px-5 py-7">
                  <CreateVmMethodsPanel
                    variant="inline"
                    projectId={projectId ?? undefined}
                    projectName={project?.name}
                  />
                </div>
              )
            ) : null}

            {showPaginationBar ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle px-4 py-2 text-xs text-text-muted">
                <span className="tabular-nums">
                  Page {cursorHistory.length + 1} · Showing {entries.length} {entries.length === 1 ? 'row' : 'rows'}
                  {workspace && workspaceTotal !== undefined ? ` · ${workspaceTotal} total in workspace` : ''}
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  {visiblePageSizes.length > 0 ? (
                    <div className="flex items-center gap-1.5">
                      <span className="text-text-faint">Rows</span>
                      <div className="inline-flex items-center gap-0.5">
                        {visiblePageSizes.map(size => (
                          <Button
                            key={size}
                            type="button"
                            size="xs"
                            variant={pageSize === size ? 'secondary' : 'ghost'}
                            onClick={() => {
                              setPageSize(size)
                              setCursorHistory([])
                              void navigate({ search: previous => ({ ...previous, cursor: undefined }), replace: true })
                            }}
                          >
                            {size}
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {paged || nextToken ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {paged ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setCursorHistory([])
                            void navigate({ search: previous => ({ ...previous, cursor: undefined }) })
                          }}
                        >
                          First
                        </Button>
                      ) : null}
                      {cursorHistory.length > 0 ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            const prev = cursorHistory[cursorHistory.length - 1]
                            setCursorHistory(history => history.slice(0, -1))
                            void navigate({ search: previous => ({ ...previous, cursor: prev }) })
                          }}
                        >
                          <ChevronLeft />Previous
                        </Button>
                      ) : null}
                      {nextToken ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setCursorHistory(history => [...history, search.cursor])
                            void navigate({ search: previous => ({ ...previous, cursor: nextToken }) })
                          }}
                        >
                          Next<ChevronRight />
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
            </>
            )}
          </section>
          {showManagedDeploymentsDisabled ? (
            <p className="text-xs text-text-muted">Managed deployments are disabled on this installation.</p>
          ) : null}
        </>
        )}
      </PageBody>
      <CreateVmMethodsDialog
        open={vmMethodsOpen}
        onOpenChange={setVmMethodsOpen}
        projectId={projectId ?? undefined}
        projectName={project?.name}
      />
    </PageShell>
  )
}

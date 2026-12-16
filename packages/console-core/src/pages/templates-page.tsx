import type { TemplateSummary } from '@corevelos/contract'
import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { useUsageGuard } from '../runtime/console-context'
import { useConsoleNavigate } from '../runtime/console-link'
import { ArrowLeft, Layers, Plus, RefreshCw, Search, SlidersHorizontal } from 'lucide-react'
import { useMemo, useState } from 'react'

import { Alert } from '../components/ui/alert'
import { ErrorAlert } from '../components/ui/error-alert'
import { Button } from '../components/ui/button'
import { EmptyState } from '../components/ui/empty-state'
import { Input } from '../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover'
import { Skeleton } from '../components/ui/skeleton'
import { DeployCatalogView, useHostedCatalog, type CatalogApp } from '../features/catalog/hosted-apps'
import { CreateSandboxView } from '../features/sandboxes/create-sandbox-dialog'
import { BuildImageView } from '../features/templates/build-image-view'
import { BuildMonitor } from '../features/templates/build-monitor'
import { TemplateCategoryBar } from '../features/templates/template-category-bar'
import { TemplateGrid } from '../features/templates/template-grid'
import { useActiveProject } from '../features/workspace/workspace-state'
import { describeError } from '../lib/api/errors'
import { useTemplate, useTemplates } from '../lib/api/core-hooks'
import { isTemplateBuilding, templateName } from '../lib/templates'
import {
  buildUnifiedTemplates,
  type TemplateKindFilter,
  type TemplateSourceFilter,
  type UnifiedTemplateItem,
} from '../lib/unified-templates'
import { TemplatesSearchSchema } from '../lib/core-url-state'

/**
 * The unified Templates catalog: deployable apps and bootable machine images.
 *
 * The build being watched lives in the URL rather than in state, because a build
 * outlives the tab that started it: an operator who reloads, or who sends the link to
 * whoever is on call, gets the same progress view instead of losing the build id. The
 * catalogue itself polls only while a known build is active, so a finished build appears here
 * without a refresh.
 */

const KIND_LABEL: Record<TemplateKindFilter, string> = {
  template: 'Images',
  snapshot: 'Snapshots',
  all: 'Images & snapshots',
}

const SOURCE_OPTIONS: readonly [TemplateSourceFilter, string][] = [
  ['all', 'All sources'],
  ['platform', 'Platform'],
  ['user', 'User-created'],
  ['velos', 'Created by Velos'],
]

const TEMPLATE_PAGE_SIZE = 24

function PagedTemplateGrid({
  items,
  canDeployApps,
  canCreateVm,
  onDeployApp,
  onCreateVm,
  onBuildStarted,
}: {
  items: readonly UnifiedTemplateItem[]
  canDeployApps: boolean
  canCreateVm: boolean
  onDeployApp: (app: CatalogApp) => void
  onCreateVm: (template: TemplateSummary) => void
  onBuildStarted: (templateId: string, buildId: string) => void
}) {
  const [page, setPage] = useState(0)
  const pageCount = Math.ceil(items.length / TEMPLATE_PAGE_SIZE)
  const currentPage = Math.min(page, pageCount - 1)
  const offset = currentPage * TEMPLATE_PAGE_SIZE
  return (
    <>
      <TemplateGrid
        items={items.slice(offset, offset + TEMPLATE_PAGE_SIZE)}
        canDeployApps={canDeployApps}
        canCreateVm={canCreateVm}
        onDeployApp={onDeployApp}
        onCreateVm={onCreateVm}
        onBuildStarted={onBuildStarted}
      />
      {pageCount > 1 ? (
        <nav aria-label="Template pages" className="flex items-center justify-end gap-3">
          <span className="text-xs tabular-nums text-text-muted">Page {currentPage + 1} of {pageCount}</span>
          <Button variant="secondary" size="xs" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</Button>
          <Button variant="secondary" size="xs" disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)}>Next</Button>
        </nav>
      ) : null}
    </>
  )
}

export type TemplatesPageSearch = ReturnType<typeof TemplatesSearchSchema.parse>

export function TemplatesPage({ search: routeSearch }: { search: TemplatesPageSearch }) {
  const { type, kind, source, create, template, build, app: selectedAppId, vm: selectedVmId } = routeSearch
  const navigate = useConsoleNavigate()
  const guardUsage = useUsageGuard()
  const [search, setSearch] = useState('')

  const project = useActiveProject().activeProject
  const canDeployApps = Boolean(project && !project.archivedAt)
  const canCreateVm = !project?.archivedAt

  const effectiveSourceForQuery = kind === 'snapshot' ? 'all' : source
  const templatesQuery = useTemplates({
    kind,
    source: effectiveSourceForQuery === 'velos' ? 'user' : effectiveSourceForQuery,
  })
  const selectedVmFromList = selectedVmId !== undefined
    ? templatesQuery.data?.find(
        (item) => item.templateId === selectedVmId || item.aliases.includes(selectedVmId),
      )
    : undefined
  const selectedVmDetailQuery = useTemplate(
    selectedVmId !== undefined && selectedVmFromList === undefined ? selectedVmId : null,
    { enabled: selectedVmId !== undefined && selectedVmFromList === undefined },
  )
  const catalogQuery = useHostedCatalog()

  const unified = useMemo(
    () =>
      buildUnifiedTemplates({
        apps: catalogQuery.data ?? [],
        images: templatesQuery.data ?? [],
        type,
        source,
        kind,
        search,
      }),
    [catalogQuery.data, templatesQuery.data, type, source, kind, search],
  )

  const term = search.trim()
  const activeBuilds = useMemo(
    () => (templatesQuery.data ?? []).filter((item) => isTemplateBuilding(item.status)),
    [templatesQuery.data],
  )
  const building = activeBuilds.length > 0
  const watching = template !== undefined && build !== undefined
  const latestUpdatedAt = Math.max(templatesQuery.dataUpdatedAt, catalogQuery.dataUpdatedAt)
  const lastUpdated = latestUpdatedAt > 0 ? new Date(latestUpdatedAt) : undefined
  const updatedLabel = lastUpdated?.toLocaleString([], { dateStyle: 'medium', timeStyle: 'long' })
  const isFetching = templatesQuery.isFetching || catalogQuery.isFetching

  const isInitialLoading =
    type === 'apps'
      ? catalogQuery.isPending
      : type === 'images'
        ? templatesQuery.isPending
        : (unified.includesApps && catalogQuery.isPending) ||
          (unified.includesImages && templatesQuery.isPending)

  const totalLoadError =
    type === 'apps'
      ? catalogQuery.isError && catalogQuery.data === undefined
      : type === 'images'
        ? templatesQuery.isError && templatesQuery.data === undefined
        : (!unified.includesApps || (catalogQuery.isError && catalogQuery.data === undefined)) &&
          (!unified.includesImages || (templatesQuery.isError && templatesQuery.data === undefined))

  const hasVisibleStatus =
    (unified.includesApps && catalogQuery.data !== undefined) ||
    (unified.includesImages && templatesQuery.data !== undefined)

  const hasNarrowedFilters = Boolean(term) || unified.activeImageFilters > 0

  const watch = (templateId: string, buildId: string) => {
    void navigate({ search: (prev) => ({ ...prev, template: templateId, build: buildId }) })
  }

  const resetAllFilters = () => {
    setSearch('')
    void navigate({
      search: (prev) => ({ ...prev, source: 'all', kind: 'template' }),
      replace: true,
    })
  }

  const searchLabel = type === 'apps' ? 'Search apps' : type === 'images' ? 'Search images' : 'Search templates'

  const refreshAll = () => {
    void Promise.all([templatesQuery.refetch(), catalogQuery.refetch()])
  }

  const statusText = (() => {
    const total = unified.items.length
    if (type === 'apps') {
      return `${total} ${total === 1 ? 'app' : 'apps'}`
    }
    if (type === 'images') {
      if (unified.effectiveKind === 'snapshot') {
        return `${total} ${total === 1 ? 'snapshot' : 'snapshots'}`
      }
      if (unified.effectiveKind === 'template') {
        return `${total} ${total === 1 ? 'image' : 'images'}`
      }
      return `${total} ${total === 1 ? 'item' : 'items'}`
    }
    const base = `${total} ${total === 1 ? 'template' : 'templates'}`
    if (unified.apps.length > 0 && unified.images.length > 0) {
      const imagesLabel =
        unified.effectiveKind === 'all'
          ? 'images & snapshots'
          : unified.images.length === 1
            ? 'image'
            : 'images'
      return `${base} · ${unified.apps.length} ${unified.apps.length === 1 ? 'app' : 'apps'}, ${unified.images.length} ${imagesLabel}`
    }
    return base
  })()

  const clearSelectedApp = () => {
    void navigate({ search: (prev) => ({ ...prev, app: undefined }) })
  }
  const clearSelectedVm = () => {
    void navigate({ search: (prev) => ({ ...prev, vm: undefined }) })
  }
  const openBuildImage = () => {
    if (!guardUsage('build-template')) return
    void navigate({ search: (prev) => ({ ...prev, create: 'image' }) })
  }
  const closeBuildImage = () => {
    void navigate({ search: (prev) => ({ ...prev, create: undefined }) })
  }

  if (create === 'image') {
    return (
      <BuildImageView
        onClose={closeBuildImage}
        onStarted={(job) =>
          void navigate({
            search: (prev) => ({
              ...prev,
              create: undefined,
              template: job.templateId,
              build: job.buildId,
            }),
          })
        }
        onCreateVm={(templateId) => {
          if (!guardUsage('create-vm')) return
          void navigate({
            search: (prev) => ({
              ...prev,
              create: undefined,
              kind: 'template',
              source: 'all',
              template: undefined,
              build: undefined,
              vm: templateId,
            }),
          })
        }}
      />
    )
  }

  if (selectedVmId !== undefined) {
    const selectedVm = selectedVmFromList ?? (selectedVmDetailQuery.data
      ? {
          templateId: selectedVmDetailQuery.data.templateId,
          aliases: selectedVmDetailQuery.data.aliases,
          name: selectedVmDetailQuery.data.name,
          kind: selectedVmDetailQuery.data.kind,
          status: 'READY',
        }
      : undefined)
    if (
      (templatesQuery.isPending && !templatesQuery.data) ||
      (!selectedVm && selectedVmDetailQuery.isPending)
    ) {
      return (
        <PageShell>
          <PageHeader>
            <div>
              <Button type="button" variant="ghost" size="xs" onClick={clearSelectedVm} className="-ml-2 mb-1.5 text-text-muted">
                <ArrowLeft className="size-3.5" aria-hidden /> Templates
              </Button>
              <h1>Create a VM from template</h1>
              <p>Loading template…</p>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-6xl">
            <Skeleton className="h-56 w-full" />
          </PageBody>
        </PageShell>
      )
    }

    if (templatesQuery.isError && !templatesQuery.data) {
      const failure = describeError(templatesQuery.error)
      return (
        <PageShell>
          <PageHeader>
            <div>
              <Button type="button" variant="ghost" size="xs" onClick={clearSelectedVm} className="-ml-2 mb-1.5 text-text-muted">
                <ArrowLeft className="size-3.5" aria-hidden /> Templates
              </Button>
              <h1>Create a VM from template</h1>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-3xl">
            <Alert variant={failure.tone ?? 'danger'} title={failure.title}>
              {failure.hint}
              <div className="mt-3 flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => void templatesQuery.refetch()}>Retry</Button>
                <Button size="sm" variant="ghost" onClick={clearSelectedVm}>Back to Templates</Button>
              </div>
            </Alert>
          </PageBody>
        </PageShell>
      )
    }

    const ready = selectedVm ? selectedVm.status.toUpperCase() === 'READY' : false
    if (!selectedVm || !ready || project?.archivedAt) {
      const reasonTitle = !selectedVm
        ? 'Template not found'
        : project?.archivedAt
          ? 'This project is archived'
          : `${templateName(selectedVm)} is not ready`
      const reasonDescription = !selectedVm
        ? `No machine template matched “${selectedVmId}”.`
        : project?.archivedAt
          ? 'Switch to an active project from the workspace switcher to launch VMs from templates.'
          : 'Only templates with Ready status can start a microVM.'
      return (
        <PageShell>
          <PageHeader>
            <div>
              <Button type="button" variant="ghost" size="xs" onClick={clearSelectedVm} className="-ml-2 mb-1.5 text-text-muted">
                <ArrowLeft className="size-3.5" aria-hidden /> Templates
              </Button>
              <h1>Create a VM from template</h1>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-3xl">
            <EmptyState
              className="rounded-lg border border-border-subtle bg-secondary-bg"
              icon={Layers}
              title={reasonTitle}
              description={reasonDescription}
              action={
                <Button variant="secondary" size="sm" onClick={clearSelectedVm}>
                  Back to Templates
                </Button>
              }
            />
          </PageBody>
        </PageShell>
      )
    }

    return (
      <CreateSandboxView
        key={`${project?.id ?? 'default'}:${selectedVm.templateId}`}
        projectId={project?.id}
        projectName={project?.name}
        backLabel="Templates"
        initialPreset={{
          id: `template:${selectedVm.templateId}`,
          title: 'Create a VM from template',
          description: `Launch a new microVM using ${templateName(selectedVm)}.`,
          template: selectedVm.templateId,
        }}
        onClose={clearSelectedVm}
      />
    )
  }

  if (selectedAppId !== undefined) {
    const selectedApp = catalogQuery.data?.find((item) => item.id === selectedAppId)
    if (catalogQuery.isPending && !catalogQuery.data) {
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={clearSelectedApp}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Templates</span>
              </button>
              <h1>Deploy application</h1>
              <p className="mt-0.5 text-xs text-text-muted">Loading catalog template…</p>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-5xl">
            <Skeleton className="h-56 w-full" />
          </PageBody>
        </PageShell>
      )
    }

    if (catalogQuery.isError && !catalogQuery.data) {
      const failure = describeError(catalogQuery.error)
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={clearSelectedApp}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Templates</span>
              </button>
              <h1>Deploy application</h1>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-3xl">
            <Alert variant={failure.tone ?? 'danger'} title={failure.title}>
              {failure.hint}
              <div className="mt-3 flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => void catalogQuery.refetch()}>Retry</Button>
                <Button size="sm" variant="ghost" onClick={clearSelectedApp}>Back to Templates</Button>
              </div>
            </Alert>
          </PageBody>
        </PageShell>
      )
    }

    if (!selectedApp || !selectedApp.enabled || !project || project.archivedAt) {
      const reasonTitle = !selectedApp
        ? 'Template not found'
        : !selectedApp.enabled
          ? `${selectedApp.name} is currently unavailable`
          : !project
            ? 'Select an active project'
            : 'This project is archived'
      const reasonDescription = !selectedApp
        ? `No hosted application template matched “${selectedAppId}”.`
        : !selectedApp.enabled
          ? 'This catalog application is unavailable on the current installation.'
          : 'Switch to an active, unarchived project in the workspace switcher to deploy catalog apps.'
      return (
        <PageShell>
          <PageHeader className="py-3">
            <div>
              <button
                type="button"
                onClick={clearSelectedApp}
                className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                <span>Templates</span>
              </button>
              <h1>{selectedApp ? `Deploy ${selectedApp.name}` : 'Deploy application'}</h1>
            </div>
          </PageHeader>
          <PageBody contentClassName="max-w-3xl">
            <EmptyState
              className="rounded-lg border border-border-default bg-transparent"
              icon={Layers}
              title={reasonTitle}
              description={reasonDescription}
              action={
                <Button variant="secondary" size="sm" onClick={clearSelectedApp}>
                  Back to Templates
                </Button>
              }
            />
          </PageBody>
        </PageShell>
      )
    }

    return (
      <DeployCatalogView
        key={project.id + selectedApp.id}
        app={selectedApp}
        project={project}
        onClose={clearSelectedApp}
      />
    )
  }

  return (
    <PageShell>
      <PageHeader>
        <div className="min-w-0 flex-1">
          <h1>Templates</h1>
          <p>
            Deploy hosted apps or launch machines from ready images.
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={openBuildImage}>
          <Plus className="size-3.5" aria-hidden /> Build image
        </Button>
      </PageHeader>
      <PageBody aria-label="Templates">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex min-w-[min(100%,16rem)] flex-1 items-center rounded-md border border-border-default bg-surface-control transition-colors focus-within:border-border-strong sm:max-w-md">
            <div className="relative min-w-0 flex-1 overflow-hidden rounded-l-[calc(var(--radius-md)-1px)]">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
              <Input
                type="search"
                className="h-8 rounded-none bg-surface-control pl-9 text-xs shadow-none ring-0 hover:ring-0 focus-visible:outline-none"
                aria-label={searchLabel}
                placeholder={`${searchLabel}…`}
                value={search}
                onChange={event => setSearch(event.target.value)}
              />
            </div>
            <span className="h-4 w-px shrink-0 bg-border-subtle" aria-hidden />
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-8 shrink-0 rounded-l-none px-3"
                  aria-label={`Filters${unified.activeImageFilters ? `, ${unified.activeImageFilters} active` : ''}`}
                >
                  <SlidersHorizontal className="size-3.5" aria-hidden /> Filters
                  {unified.activeImageFilters ? <span className="text-text-muted">{unified.activeImageFilters}</span> : null}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-72 space-y-4" aria-label="Image filters">
                {type === 'apps' ? (
                  <p className="text-xs leading-snug text-text-muted">
                    Source and snapshot filters apply to images. Select All or Images to use them.
                  </p>
                ) : null}
                <fieldset disabled={type === 'apps' || kind === 'snapshot'} className="space-y-1.5 disabled:opacity-50">
                  <legend className="mb-1.5 text-xs font-medium text-text-primary">Image source</legend>
                  <div className="grid grid-cols-2 gap-1">
                    {SOURCE_OPTIONS.map(([value, label]) => (
                      <label key={value} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-text-secondary hover:bg-surface-hover has-checked:bg-surface-hover has-disabled:cursor-not-allowed">
                        <input
                          type="radio"
                          name="template-source"
                          className="size-3 accent-primary"
                          checked={unified.effectiveSource === value}
                          onChange={() => void navigate({ search: prev => ({ ...prev, source: value }), replace: true })}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <fieldset disabled={type === 'apps'} className="space-y-1.5 disabled:opacity-50">
                  <legend className="mb-1.5 text-xs font-medium text-text-primary">Include</legend>
                  <div className="flex flex-wrap gap-1">
                    {(['template', 'snapshot', 'all'] as const).map(value => (
                      <label key={value} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-text-secondary hover:bg-surface-hover has-checked:bg-surface-hover has-disabled:cursor-not-allowed">
                        <input
                          type="radio"
                          name="template-kind"
                          className="size-3 accent-primary"
                          checked={kind === value}
                          onChange={() => void navigate({ search: prev => ({ ...prev, kind: value }), replace: true })}
                        />
                        {KIND_LABEL[value]}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className="flex justify-end border-t border-border-subtle pt-2">
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={unified.activeImageFilters === 0}
                    onClick={() => void navigate({ search: prev => ({ ...prev, source: 'all', kind: 'template' }), replace: true })}
                  >
                    Reset filters
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </div>

          <TemplateCategoryBar
            value={type}
            counts={unified.counts}
            imagesLoaded={templatesQuery.data !== undefined}
            appsLoaded={catalogQuery.data !== undefined}
            onChange={(next) => void navigate({ search: prev => ({ ...prev, type: next }), replace: true })}
          />

          <div className="ml-auto flex items-center gap-3">
            {lastUpdated ? (
              <span className="whitespace-nowrap text-xs text-text-faint">
                Updated <time
                  dateTime={lastUpdated.toISOString()}
                  title={`Last successful update: ${updatedLabel}`}
                  aria-label={`Last successful update: ${updatedLabel}`}
                  className="tabular-nums"
                >{lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' })}</time>
              </span>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={isFetching}
              onClick={refreshAll}
              aria-label="Refresh templates"
              aria-busy={isFetching}
              title={building && !templatesQuery.isError ? 'Updates automatically every 15 seconds while builds are active' : 'Refresh the templates catalog'}
            >
              <RefreshCw className={isFetching ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} aria-hidden /> Refresh
            </Button>
          </div>
        </div>

        {hasVisibleStatus ? (
          <p className="text-xs text-text-muted" role="status">
            {statusText}{term ? ` matching “${term}”` : ''}
          </p>
        ) : null}

        {watching ? (
          <BuildMonitor
            templateId={template}
            buildId={build}
            onDismiss={() =>
              void navigate({
                search: (prev) => ({ ...prev, template: undefined, build: undefined }),
                replace: true,
              })
            }
            onCreateVm={(readyTemplateId) => {
              if (!guardUsage('create-vm')) return
              void navigate({
                search: (prev) => ({
                  ...prev,
                  kind: 'template',
                  source: 'all',
                  template: undefined,
                  build: undefined,
                  vm: readyTemplateId,
                }),
              })
            }}
          />
        ) : activeBuilds.length > 0 ? (
          <section
            aria-label="In-progress image builds"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border-default bg-secondary-bg px-3.5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="size-2 shrink-0 rounded-full bg-state-pausing motion-safe:animate-pulse-state"
                aria-hidden="true"
              />
              <span className="font-medium text-text-primary">
                {activeBuilds.length}{' '}
                {activeBuilds.length === 1 ? 'image build in progress' : 'image builds in progress'}
              </span>
              <span className="truncate text-text-muted">
                {activeBuilds.map((item) => templateName(item)).join(', ')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {activeBuilds
                .filter((item) => Boolean(item.jobId))
                .slice(0, 2)
                .map((item) => (
                  <Button
                    key={item.templateId}
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => watch(item.templateId, item.jobId!)}
                  >
                    Watch {templateName(item)}
                  </Button>
                ))}
            </div>
          </section>
        ) : null}

        {unified.includesApps && catalogQuery.isError ? (
          <ErrorAlert
            error={catalogQuery.error}
            title={catalogQuery.data === undefined ? undefined : 'Could not refresh apps'}
          >
            {catalogQuery.data !== undefined ? 'Showing the last loaded apps.' : null}
          </ErrorAlert>
        ) : null}

        {unified.includesImages && templatesQuery.isError ? (
          <ErrorAlert
            error={templatesQuery.error}
            title={templatesQuery.data === undefined ? undefined : 'Could not refresh images'}
          >
            {templatesQuery.data !== undefined ? 'Showing the last loaded images.' : null}
          </ErrorAlert>
        ) : null}

        {unified.includesApps && !canDeployApps && unified.apps.some(app => app.enabled) ? (
          <Alert variant="neutral" title="Select an active project to deploy apps">
            Apps deploy into a project. Choose an active project from the workspace switcher to enable Deploy.
          </Alert>
        ) : null}

        {unified.includesImages && project?.archivedAt ? (
          <Alert variant="neutral" title="This project is archived">
            Choose an active project from the workspace switcher to launch VMs from these templates.
          </Alert>
        ) : null}

        {unified.includesImages && unified.effectiveKind !== 'template' ? (
          <Alert variant="neutral" title="Snapshots share this registry">
            Snapshots restore a saved machine. Manage and delete them from the Snapshots page.
          </Alert>
        ) : null}

        {isInitialLoading ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17.5rem),1fr))] gap-3">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((row) => (
              <Skeleton key={row} className="h-[7.25rem] w-full rounded-md" />
            ))}
          </div>
        ) : totalLoadError ? null : unified.items.length === 0 ? (
          <EmptyState
            className="rounded-lg border border-border-subtle bg-secondary-bg"
            icon={Layers}
            title={
              hasNarrowedFilters
                ? type === 'apps'
                  ? 'No matching apps'
                  : type === 'images'
                    ? 'No matching images'
                    : 'No matching templates'
                : type === 'apps'
                  ? 'No apps available'
                  : kind === 'snapshot'
                    ? 'No snapshots in the registry'
                    : type === 'images'
                      ? 'No images yet'
                      : 'No templates yet'
            }
            description={
              hasNarrowedFilters
                ? 'Try another search or reset your filters.'
                : type === 'apps'
                  ? 'No hosted apps are currently configured in the catalog.'
                  : kind === 'snapshot'
                    ? 'Take a snapshot from a running machine and it will appear here as well as on the snapshots page.'
                    : 'Build a reusable image from a base template + setup script, a Dockerfile, or a customized build machine.'
            }
            action={
              hasNarrowedFilters ? (
                <Button variant="secondary" size="sm" onClick={resetAllFilters}>
                  Reset filters
                </Button>
              ) : type === 'apps' ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void navigate({ search: prev => ({ ...prev, type: 'images' }), replace: true })}
                >
                  Show images
                </Button>
              ) : undefined
            }
          />
        ) : (
          <PagedTemplateGrid
            key={JSON.stringify([type, unified.effectiveKind, unified.effectiveSource, term])}
            items={unified.items}
            canDeployApps={canDeployApps}
            canCreateVm={canCreateVm}
            onDeployApp={(app) => {
              if (!guardUsage('deploy-app')) return
              void navigate({ search: (prev) => ({ ...prev, type: 'apps', app: app.id }) })
            }}
            onCreateVm={(tpl) => {
              if (!guardUsage('create-vm')) return
              void navigate({ search: (prev) => ({ ...prev, vm: tpl.templateId }) })
            }}
            onBuildStarted={watch}
          />
        )}
      </PageBody>
    </PageShell>
  )
}

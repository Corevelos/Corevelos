import type { HostedService } from '@corevelos/contract'
import { ConsoleLink, useConsoleNavigate } from '../../runtime/console-link'
import {
  ArrowLeft,
  Boxes,
  ExternalLink,
  GitBranch,
  Globe,
  KeyRound,
  LockKeyhole,
  Rocket,
  Server,
  Settings,
  Waypoints,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Skeleton } from '../../components/ui/skeleton'
import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { useActiveProject } from '../workspace/workspace-state'
import { describeError, isNotFound } from '../../lib/api/errors'
import { formatCompactCompute } from '../../lib/vm-creation'
import { truncateId } from '../../lib/format'
import { applicationStatus, SERVICE_ACCESS } from '../../lib/hosting'
import type { ApplicationSection, FleetSearch } from '../../lib/core-url-state'
import { cn } from '../../lib/utils'
import { useHostedService, useHosting } from './api'
import { DeployApplicationView } from './deploy-application-dialog'
import { QuietStatus } from './status-dot'

const ApplicationDetails = lazy(() =>
  import('./application-details').then((m) => ({ default: m.ApplicationDetails })),
)

const icons: Record<HostedService['mode'], LucideIcon> = {
  https: Globe,
  private: LockKeyhole,
  tcp: Waypoints,
  worker: Workflow,
}

const sectionMeta: readonly {
  value: ApplicationSection
  label: string
  icon: LucideIcon
}[] = [
  { value: 'deployments', label: 'Deployments', icon: Rocket },
  { value: 'environment', label: 'Environment', icon: KeyRound },
  { value: 'access', label: 'Access', icon: Globe },
  { value: 'settings', label: 'Settings', icon: Settings },
]

/** Horizontal 4-section navigation strip matching Corevelos's workspace tab architecture. */
export function ApplicationWorkspaceNav({
  service,
  search,
  activeSection,
  showEnvironment,
}: {
  service: Pick<HostedService, 'id' | 'projectId' | 'mode'>
  search: FleetSearch
  activeSection: ApplicationSection
  showEnvironment: boolean
}) {
  const accessLabel =
    service.mode === 'worker' ? 'Runtime' : service.mode === 'https' ? 'Domains & access' : 'Access'
  const AccessIcon = icons[service.mode] ?? Globe

  return (
    <div className="shrink-0 overflow-x-auto border-b border-border-subtle bg-surface-base px-4 py-1.5 sm:px-5">
      <nav aria-label="Application sections" className="inline-flex min-w-max items-center gap-1">
        {sectionMeta
          .filter((item) => item.value !== 'environment' || showEnvironment)
          .map((item) => {
            const Icon = item.value === 'access' ? AccessIcon : item.icon
            const label = item.value === 'access' ? accessLabel : item.label
            const active = activeSection === item.value
            return (
              <ConsoleLink
                key={item.value}
                to="/machines"
                search={{ ...search, project: service.projectId, service: service.id, section: item.value }}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-sm font-medium whitespace-nowrap transition-colors',
                  active
                    ? 'border-border-default bg-secondary-bg text-text-primary'
                    : 'border-transparent bg-transparent text-text-muted hover:bg-secondary-bg-hover hover:text-text-primary',
                )}
              >
                <Icon className="size-3.5 shrink-0" aria-hidden />
                <span>{label}</span>
              </ConsoleLink>
            )
          })}
      </nav>
    </div>
  )
}

export function ApplicationWorkspace({ id, search }: { id: string; search: FleetSearch }) {
  const navigate = useConsoleNavigate()
  const activeProject = useActiveProject()
  const query = useHostedService(id)
  const hosting = useHosting(query.data?.projectId)
  const [creatingRelease, setCreatingRelease] = useState(false)
  const back: FleetSearch = {
    ...search,
    service: undefined,
    section: undefined,
    dnsHostname: undefined,
    dnsDeclined: undefined,
  }
  const capabilities = hosting.data
  const service = capabilities?.services.find((app) => app.id === id) ?? query.data
  const failure = query.error ?? hosting.error
  const showEnvironment = Boolean(capabilities?.environmentAvailable)
  const defaultSection =
    capabilities?.managedReleasesAvailable && service?.latestDeployment ? 'deployments' : 'access'
  const status = service ? applicationStatus(service) : undefined
  const appPort =
    service?.activePort ?? (service?.latestDeployment && !service.sandboxId ? null : service?.port)
  const section: ApplicationSection =
    search.section === 'environment' && !showEnvironment
      ? defaultSection
      : search.section ?? defaultSection
  const Icon = service ? icons[service.mode] : Boxes
  const projectName = activeProject.projects.find((item) => item.id === service?.projectId)?.name

  if (creatingRelease && service && capabilities?.managedReleasesAvailable) {
    return (
      <DeployApplicationView
        projectId={service.projectId}
        projectName={projectName}
        service={service}
        imageAvailable={Boolean(capabilities.imageReleasesAvailable)}
        githubAvailable={Boolean(capabilities.githubReleasesAvailable)}
        githubAppAvailable={Boolean(capabilities.githubAppAvailable)}
        environmentAvailable={Boolean(capabilities.environmentAvailable)}
        releaseTargetPortsAvailable={capabilities.releaseTargetPortsAvailable}
        buildRegistry={capabilities.buildRegistry}
        buildRegistryManaged={Boolean(capabilities.buildRegistryManaged)}
        publicTcpAvailable={capabilities.publicTcpAvailable}
        runtimeTemplateBounds={capabilities.runtimeTemplateBounds}
        backLabel={service.name}
        onClose={() => setCreatingRelease(false)}
        onDeployed={() => {
          setCreatingRelease(false)
          void query.refetch()
          void hosting.refetch()
        }}
      />
    )
  }

  return (
    <PageShell>
      <PageHeader>
        <div className="min-w-0 flex-1">
          <ConsoleLink
            to="/machines"
            search={back}
            hash="applications"
            className="inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
          >
            <ArrowLeft className="size-3.5" aria-hidden /> Machines
          </ConsoleLink>

          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span
              aria-hidden
              className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border-default bg-transparent text-text-secondary"
            >
              <Icon className="size-3.5" />
            </span>
            <h1 className="truncate">{service?.name ?? 'Application'}</h1>
            {status ? <QuietStatus tone={status.variant}>{status.label}</QuietStatus> : null}
          </div>

          {service ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
              <span>{SERVICE_ACCESS[service.mode].label}</span>
              {appPort != null ? <span>Port {appPort}</span> : null}
              {formatCompactCompute(service.cpu, service.memory) ? (
                <span className="font-mono text-text-secondary">
                  {formatCompactCompute(service.cpu, service.memory)}
                </span>
              ) : null}
              {service.sourceConfig ? (
                <span className="inline-flex min-w-0 items-center gap-1 text-text-secondary">
                  <GitBranch className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{service.sourceConfig.repository}</span>
                </span>
              ) : null}
              {service.endpoint && service.mode === 'https' ? (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <a
                    href={service.endpoint}
                    target="_blank"
                    rel="noreferrer"
                    className="truncate text-text-link hover:underline"
                  >
                    {service.endpoint}
                  </a>
                  <CopyButton value={service.endpoint} label="Copy application URL" />
                </span>
              ) : null}
              {service.sandboxId ? (
                <ConsoleLink
                  to="/machines/$sandboxId"
                  params={{ sandboxId: service.sandboxId }}
                  search={{ tab: 'overview' }}
                  title={`Open machine ${service.sandboxId}`}
                  className="inline-flex items-center gap-1 font-mono text-text-secondary hover:text-text-primary"
                >
                  <Server className="size-3" aria-hidden />
                  {truncateId(service.sandboxId, 8, 4)}
                </ConsoleLink>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {service?.endpoint && service.mode === 'https' && service.sandboxId ? (
            <Button size="sm" variant="secondary" asChild>
              <a href={service.endpoint} target="_blank" rel="noreferrer">
                <ExternalLink aria-hidden /> Open application
              </a>
            </Button>
          ) : null}
        </div>
      </PageHeader>

      {service && capabilities ? (
        <ApplicationWorkspaceNav
          service={service}
          search={search}
          activeSection={section}
          showEnvironment={showEnvironment}
        />
      ) : null}

      <PageBody contentClassName="max-w-5xl">
        {failure ? (
          <Alert
            variant="danger"
            title={
              isNotFound(failure)
                ? 'Application unavailable in this workspace'
                : describeError(failure).title
            }
          />
        ) : null}

        {!service || !capabilities ? (
          !failure && (
            <div className="space-y-4" aria-label="Loading application">
              <Skeleton className="h-32 w-full" />
              <Skeleton className="h-48 w-full" />
            </div>
          )
        ) : (
          <Suspense fallback={<Skeleton className="h-48 w-full" aria-label="Loading application settings" />}>
            <ApplicationDetails
              key={service.id}
              service={service}
              section={section}
              capabilities={capabilities}
              returnedDomain={search.dnsHostname}
              dnsDeclined={search.dnsDeclined}
              onNewDeployment={() => setCreatingRelease(true)}
              onDeleted={() =>
                void navigate({ to: '/machines', search: back, hash: 'applications', replace: true })
              }
            />
          </Suspense>
        )}
      </PageBody>
    </PageShell>
  )
}

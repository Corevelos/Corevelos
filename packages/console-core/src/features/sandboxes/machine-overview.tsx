import type { SandboxDetailDto } from '@corevelos/contract'
import { ConsoleLink, useConsoleNavigate } from '../../runtime/console-link'
import {
  ArrowRight,
  Cpu,
  HardDrive,
  ListTree,
  MemoryStick,
  RotateCw,
  Terminal,
} from 'lucide-react'
import { useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { CopyButton } from '../../components/ui/copy-button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Skeleton } from '../../components/ui/skeleton'
import { useHosting } from '../networking/api'
import { ExistingAppAccess } from '../networking/existing-app-access'
import { EgressPolicy } from './egress-policy'
import { Inspector } from './inspector'
import { useTemplate } from '../../lib/api/core-hooks'
import { describeError, isNotFound } from '../../lib/api/errors'
import { useClock } from '../../lib/clock'
import { formatAbsolute, formatDuration, formatMiB } from '../../lib/format'
import { SERVICE_ACCESS, serviceBindingState, servicesForMachine } from '../../lib/hosting'
import { templateSourceLabel } from '../../lib/templates'
import { cn } from '../../lib/utils'
import { useConsoleSlots } from '../../runtime/console-context'
import { InspectRow, InspectSection } from './inspect-layout'
import { effectiveSandboxEndAt, isEffectiveUnlimited } from './sandbox-state'

/** Live expiry summary for the Overview: absolute deadline, relative countdown and state. */
function ExpiryStatus({ sandbox }: { sandbox: SandboxDetailDto }) {
  const now = useClock()

  if (isEffectiveUnlimited(sandbox)) {
    return (
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge variant="outline" size="sm">
          No expiry
        </Badge>
        <span className="text-xs text-text-muted">Runs until paused or deleted.</span>
      </span>
    )
  }

  const endAt = effectiveSandboxEndAt(sandbox)
  const endMs = endAt === undefined ? Number.NaN : Date.parse(endAt)
  if (!Number.isFinite(endMs)) {
    return (
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge variant="outline" size="sm">
          Unknown
        </Badge>
        <span className="text-xs text-text-muted">No deadline reported for this machine.</span>
      </span>
    )
  }

  const expired = endMs <= now
  const remaining = Math.max(0, endMs - now)
  const urgent = !expired && remaining <= 120_000
  const disposition =
    sandbox.autoPause === undefined
      ? ''
      : sandbox.autoPause
        ? 'Pauses at deadline'
        : 'Deletes at deadline'

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={expired ? 'error' : urgent ? 'paused' : 'neutral'} size="sm">
          {expired ? 'Expired' : urgent ? 'Expires soon' : 'Scheduled'}
        </Badge>
        <span
          className={cn(
            'text-sm font-medium tabular-nums',
            expired ? 'text-state-error' : urgent ? 'text-state-paused' : 'text-text-primary',
          )}
        >
          {expired ? 'Deadline passed' : `in ${formatDuration(remaining)}`}
        </span>
      </div>
      <p className="text-xs text-text-muted">
        <time dateTime={endAt}>{formatAbsolute(endAt)}</time>
        {disposition === '' ? '' : ` · ${disposition}`}
      </p>
    </div>
  )
}

export function MachineOverview({ sandbox }: { sandbox: SandboxDetailDto }) {
  const navigate = useConsoleNavigate()
  const [settingUpAccess, setSettingUpAccess] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const hosting = useHosting(sandbox.projectId, { live: false })
  const templateDetail = useTemplate(sandbox.template === '' ? null : sandbox.template)
  const templateName =
    sandbox.alias?.trim() ||
    templateDetail.data?.name?.trim() ||
    templateDetail.data?.aliases.find((alias) => alias.trim())
  const slots = useConsoleSlots()
  const extraRows = slots.sandboxInspectorRows?.(sandbox)
  const services = servicesForMachine(hosting.data?.services ?? [], sandbox.sandboxId)
  const canSetUpAccess = sandbox.state === 'running' && !sandbox.metadata.corevelosHostedRelease
  const cpu =
    sandbox.cpuCount ?? (sandbox.cpuMilli === undefined ? undefined : sandbox.cpuMilli / 1000)
  const mounts = sandbox.volumeMounts ?? []
  const rootDiskKnown = sandbox.diskSizeMB !== undefined && sandbox.diskSizeMB > 0
  const alwaysOn = isEffectiveUnlimited(sandbox)
  const hostingFailure = hosting.error ? describeError(hosting.error) : undefined
  const hostingUnavailable = hosting.error !== undefined && hosting.data === undefined

  const stats = [
    {
      label: 'CPU',
      value: cpu === undefined ? 'Not reported' : `${cpu} vCPU${cpu === 1 ? '' : 's'}`,
      Icon: Cpu,
    },
    {
      label: 'Memory',
      value: sandbox.memoryMB === undefined ? 'Not reported' : formatMiB(sandbox.memoryMB),
      Icon: MemoryStick,
    },
    {
      label: 'Root disk',
      value: rootDiskKnown ? formatMiB(sandbox.diskSizeMB) : 'Not reported',
      Icon: HardDrive,
    },
  ]

  const appUrlAction =
    hosting.data && canSetUpAccess && !settingUpAccess ? (
      <Button
        type="button"
        size="sm"
        variant={services.length ? 'secondary' : 'primary'}
        onClick={() => setSettingUpAccess(true)}
      >
        {services.length ? 'Add app URL' : 'Create app URL'}
      </Button>
    ) : undefined

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <section
        aria-label="Machine summary"
        className="rounded-lg border border-border-default bg-secondary-bg p-4 sm:p-5"
      >
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <dl className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 sm:gap-x-6">
            {stats.map(({ label, value, Icon }) => (
              <div key={label} className="min-w-0">
                <dt className="flex items-center gap-1.5 text-xs text-text-muted">
                  <Icon className="size-3.5 shrink-0" aria-hidden />
                  {label}
                </dt>
                <dd className="mt-0.5 truncate text-base font-semibold tabular-nums text-text-primary">
                  {value}
                </dd>
              </div>
            ))}
          </dl>

          <div className="flex shrink-0 flex-col gap-2 sm:flex-row lg:border-l lg:border-border-subtle lg:pl-5">
            <Button asChild size="sm" variant="primary" className="w-full sm:w-auto">
              <ConsoleLink
                to="/machines/$sandboxId"
                params={{ sandboxId: sandbox.sandboxId }}
                search={{ tab: 'terminal' }}
              >
                <Terminal aria-hidden />
                Open terminal
              </ConsoleLink>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="w-full sm:w-auto"
              onClick={() => setDetailsOpen(true)}
            >
              <ListTree aria-hidden />
              All details
            </Button>
          </div>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          <InspectSection title="Runtime">
            <dl className="divide-y divide-border-subtle">
              <InspectRow label="Run mode">
                {alwaysOn
                  ? 'Always on'
                  : sandbox.timeoutSeconds === undefined
                    ? 'Not reported'
                    : 'Timed session'}
              </InspectRow>
              <InspectRow label="Expiry status">
                <ExpiryStatus sandbox={sandbox} />
              </InspectRow>
              {!alwaysOn ? (
                <InspectRow label="When time expires">
                  {sandbox.autoPause === undefined
                    ? 'Not reported'
                    : sandbox.autoPause
                      ? 'Pause machine'
                      : 'Delete machine'}
                </InspectRow>
              ) : null}
              {sandbox.autoResume !== undefined ? (
                <InspectRow label="Resume on access">
                  {sandbox.autoResume ? 'Enabled' : 'Disabled'}
                </InspectRow>
              ) : null}
              <InspectRow label="Restart policy">
                {sandbox.restartStatus?.restartPolicy ?? 'Not reported'}
              </InspectRow>
              {sandbox.restartStatus ? (
                <InspectRow label="Restarts">
                  <span className="flex items-center gap-1.5">
                    <RotateCw className="size-3.5 text-text-muted" aria-hidden />
                    {sandbox.restartStatus.restartCount} · {sandbox.restartStatus.restartState}
                  </span>
                </InspectRow>
              ) : null}
              {sandbox.restartStatus?.lastExitReason ? (
                <InspectRow label="Last exit">{sandbox.restartStatus.lastExitReason}</InspectRow>
              ) : null}
              {sandbox.restartStatus?.nextRestartAt ? (
                <InspectRow label="Next restart">{formatAbsolute(sandbox.restartStatus.nextRestartAt)}</InspectRow>
              ) : null}
              {extraRows}
            </dl>
          </InspectSection>

          <InspectSection title="Storage">
            <dl className="divide-y divide-border-subtle">
              <InspectRow label="Root disk">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="tabular-nums text-text-primary">
                    {rootDiskKnown ? formatMiB(sandbox.diskSizeMB) : 'Not reported'}
                  </span>
                  {rootDiskKnown ? (
                    <Badge variant="outline" size="sm">
                      Temporary
                    </Badge>
                  ) : null}
                </span>
                <p className="mt-1 text-xs leading-5 text-text-muted">
                  Deleted when this machine is deleted.
                </p>
              </InspectRow>
              <InspectRow label="Persistent volumes">
                {mounts.length ? (
                  <ul className="-my-1 divide-y divide-border-subtle">
                    {mounts.map((mount) => (
                      <li
                        key={`${mount.name}:${mount.path}`}
                        className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                      >
                        <div className="min-w-0">
                          <p className="text-sm text-text-primary">{mount.name}</p>
                          <p className="mt-0.5 break-all font-mono text-xs text-text-muted">{mount.path}</p>
                        </div>
                        <Badge variant="outline">{mount.readOnly ? 'Read only' : 'Read / write'}</Badge>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-text-muted">No persistent volumes attached.</p>
                )}
              </InspectRow>
            </dl>
            <p className="mt-3 text-xs leading-5 text-text-muted">
              {mounts.length
                ? 'Volumes persist independently of the root disk.'
                : 'Volumes persist independently of the root disk. Add one when creating a machine.'}
            </p>
            <ConsoleLink
              to="/volumes"
              className="mt-3 inline-flex items-center gap-1 text-xs text-text-link hover:underline"
            >
              Manage volumes
              <ArrowRight className="size-3" aria-hidden />
            </ConsoleLink>
          </InspectSection>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <InspectSection title="Template">
            <dl className="divide-y divide-border-subtle">
              <InspectRow label="Name">
                {templateName ?? <span className="text-text-muted">Not reported</span>}
              </InspectRow>
              <InspectRow label="Template ID">
                <span className="flex min-w-0 items-start gap-2">
                  <span className="min-w-0 flex-1 break-all font-mono text-xs">
                    {sandbox.template}
                  </span>
                  <CopyButton
                    value={sandbox.template}
                    label="template ID"
                    className={toolbarControlClassName}
                  />
                </span>
              </InspectRow>
              {templateDetail.data === undefined ? null : (
                <InspectRow label="Source">
                  {templateSourceLabel(templateDetail.data)}
                </InspectRow>
              )}
              {templateDetail.data?.version === undefined ? null : (
                <InspectRow label="Version">
                  <span className="font-mono text-xs">{templateDetail.data.version}</span>
                </InspectRow>
              )}
            </dl>
          </InspectSection>

          <InspectSection title="App URL" action={appUrlAction}>
            {sandbox.projectId && hosting.data === undefined && hosting.isPending ? (
              <div className="space-y-2" role="status" aria-label="Loading app URLs">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ) : null}
            {hostingUnavailable ? (
              <Alert
                variant={isNotFound(hosting.error) ? 'neutral' : 'danger'}
                title={isNotFound(hosting.error) ? 'App URLs unavailable' : (hostingFailure?.title ?? 'App URLs unavailable')}
              >
                {isNotFound(hosting.error)
                  ? 'App URLs are unavailable on this installation.'
                  : hostingFailure?.hint}
              </Alert>
            ) : null}
            {!sandbox.projectId ? (
              <p className="text-sm text-text-muted">
                Assign this machine to a project to create a URL.
              </p>
            ) : null}
            {hosting.data && services.length === 0 && !settingUpAccess ? (
              <p className="text-sm leading-6 text-text-muted">
                {sandbox.metadata.corevelosHostedRelease
                  ? 'Managed by its deployment.'
                  : canSetUpAccess
                    ? 'Expose a web app or API at a public URL.'
                    : 'Start or resume this machine to create a URL.'}
              </p>
            ) : null}
            {services.length ? (
              <ul className="divide-y divide-border-subtle">
                {services.map((service) => {
                  const binding = serviceBindingState(service)
                  return (
                    <li
                      key={service.id}
                      className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2.5 first:pt-0 last:pb-0"
                    >
                      <ConsoleLink
                        to="/machines"
                        search={{ project: service.projectId, service: service.id, section: 'access' }}
                        className="text-sm font-medium text-text-link hover:underline"
                      >
                        {service.name}
                      </ConsoleLink>
                      <Badge variant={binding.variant}>{binding.label}</Badge>
                      <span className="text-xs text-text-muted">
                        {SERVICE_ACCESS[service.mode].label}
                        {service.port !== null ? ` · :${service.port}` : ''}
                      </span>
                      {service.endpoint ? (
                        <span className="w-full break-all font-mono text-xs text-text-muted">
                          {service.endpoint}
                        </span>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            ) : null}
            {settingUpAccess && sandbox.projectId && hosting.data ? (
              <ExistingAppAccess
                machine={sandbox}
                projectId={sandbox.projectId}
                publicTcpAvailable={hosting.data.publicTcpAvailable}
                onCancel={() => setSettingUpAccess(false)}
                onDone={app => void navigate({ to: '/machines', search: { project: app.projectId, service: app.id, section: 'access' } })}
              />
            ) : null}
          </InspectSection>

          <EgressPolicy sandboxId={sandbox.sandboxId} />
        </div>
      </div>

      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>Machine details</DialogTitle>
            <DialogDescription>
              Full configuration, lifecycle and metadata for this machine.
            </DialogDescription>
          </DialogHeader>
          <Inspector sandbox={sandbox} />
        </DialogContent>
      </Dialog>
    </div>
  )
}

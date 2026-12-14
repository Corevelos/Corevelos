import type { SandboxDetailDto } from '@corevelos/contract'
import { ConsoleLink, useConsoleNavigate } from '../../runtime/console-link'
import {
  Activity,
  ArrowRight,
  Cpu,
  HardDrive,
  MemoryStick,
  Network,
  RotateCw,
  Terminal,
} from 'lucide-react'
import { useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { useHosting } from '../networking/api'
import { ExistingAppAccess } from '../networking/existing-app-access'
import { EgressPolicy } from './egress-policy'
import { describeError, isNotFound } from '../../lib/api/errors'
import { useLimits } from '../../lib/api/core-hooks'
import { formatMiB } from '../../lib/format'
import { SERVICE_ACCESS, serviceBindingState, servicesForMachine } from '../../lib/hosting'
import { formatCompactDuration } from '../../lib/vm-creation'
import { useConsoleFeatures } from '../../runtime/console-context'
import { InspectRow, InspectSection } from './inspect-layout'
import { isEffectiveUnlimited, Lifetime } from './sandbox-state'

export function MachineOverview({ sandbox }: { sandbox: SandboxDetailDto }) {
  const navigate = useConsoleNavigate()
  const features = useConsoleFeatures()
  const { limits } = useLimits()
  const [settingUpAccess, setSettingUpAccess] = useState(false)
  const hosting = useHosting(sandbox.projectId)
  const services = servicesForMachine(hosting.data?.services ?? [], sandbox.sandboxId)
  const canSetUpAccess = sandbox.state === 'running' && !sandbox.metadata.corevelosHostedRelease
  const cpu =
    sandbox.cpuCount ?? (sandbox.cpuMilli === undefined ? undefined : sandbox.cpuMilli / 1000)
  const mounts = sandbox.volumeMounts ?? []
  const alwaysOn = isEffectiveUnlimited(sandbox)
  const allowUnlimited = limits.allowUnlimitedSandboxTimeout !== false
  const hardMax = limits.hardMaxSandboxLifetimeSeconds ?? null
  const maxTimeoutSeconds =
    hardMax !== null && hardMax > 0
      ? Math.min(limits.maxSandboxTimeoutSeconds, hardMax)
      : limits.maxSandboxTimeoutSeconds
  const hostingFailure = hosting.error ? describeError(hosting.error) : undefined
  const link = (tab: 'terminal' | 'metrics') => ({
    to: '/machines/$sandboxId' as const,
    params: { sandboxId: sandbox.sandboxId },
    search: { tab },
  })

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-text-primary">
            Machine overview
          </h2>
          <p className="mt-1 text-sm leading-6 text-text-muted">
            {alwaysOn
              ? 'A persistent runtime for your application.'
              : 'Runtime, resources and app access at a glance.'}
          </p>
        </div>
        <div className="flex gap-2">
          <Button asChild size="sm" variant="secondary">
            <ConsoleLink {...link('terminal')}>
              <Terminal />
              Open terminal
            </ConsoleLink>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <ConsoleLink {...link('metrics')}>
              <Activity />
              Metrics
            </ConsoleLink>
          </Button>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {[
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
            label: 'Writable disk',
            value:
              sandbox.diskSizeMB === undefined || sandbox.diskSizeMB <= 0
                ? 'Not reported'
                : formatMiB(sandbox.diskSizeMB),
            Icon: HardDrive,
          },
        ].map(({ label, value, Icon }) => (
          <div
            key={label}
            className="rounded-xl border border-border-subtle bg-secondary-bg p-4"
          >
            <p className="flex items-center gap-2 text-xs text-text-muted">
              <Icon className="size-4" aria-hidden />
              {label}
            </p>
            <p className="mt-2 text-lg font-semibold tabular-nums text-text-primary">{value}</p>
          </div>
        ))}
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <InspectSection title="Runtime">
          <dl className="divide-y divide-border-subtle">
            <InspectRow label="Run mode">
              {alwaysOn
                ? 'Always on'
                : sandbox.timeoutSeconds === undefined
                  ? 'Not reported'
                  : 'Timed session'}
            </InspectRow>
            <InspectRow label="Scheduled expiry">
              <Lifetime sandbox={sandbox} />
            </InspectRow>
            <InspectRow label="Restart policy">
              {sandbox.restartStatus?.restartPolicy ?? 'Not reported'}
            </InspectRow>
            {sandbox.restartStatus ? (
              <InspectRow label="Restarts">
                <span className="flex items-center gap-2">
                  <RotateCw className="size-3.5 text-text-muted" aria-hidden />
                  {sandbox.restartStatus.restartCount} · {sandbox.restartStatus.restartState}
                </span>
              </InspectRow>
            ) : null}
            <InspectRow label="Template">{sandbox.alias || sandbox.template}</InspectRow>
          </dl>
          <p className="mt-3 text-xs leading-5 text-text-muted">
            {alwaysOn
              ? 'No scheduled pause or expiry. Usage is billed while active.'
              : allowUnlimited
                ? 'For a continuous service, set no expiry from the machine actions.'
                : features.billing
                  ? `Your current plan limits machines to ${formatCompactDuration(maxTimeoutSeconds)}. Add credits in Billing for always-on machines.`
                  : `This deployment limits machines to ${formatCompactDuration(maxTimeoutSeconds)}.`}{' '}
            Restart policies restart the whole VM on its current node.
          </p>
        </InspectSection>
        <InspectSection title="Persistent storage">
          {mounts.length ? (
            <ul className="divide-y divide-border-subtle">
              {mounts.map((mount) => (
                <li
                  key={`${mount.name}:${mount.path}`}
                  className="flex flex-wrap justify-between gap-2 py-2 first:pt-0"
                >
                  <div>
                    <p className="text-sm text-text-primary">{mount.name}</p>
                    <p className="mt-1 break-all font-mono text-xs text-text-muted">{mount.path}</p>
                  </div>
                  <Badge variant="outline">{mount.readOnly ? 'Read only' : 'Read / write'}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-text-muted">No persistent volumes attached.</p>
          )}
          <p className="mt-3 text-xs leading-5 text-text-muted">
            Volumes retain application data when you replace a machine. The machine’s writable disk
            is removed when you delete it. Choose volume mounts during creation.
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
      <section aria-labelledby="machine-app-access" className="rounded-xl border border-border-subtle bg-surface-base p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id="machine-app-access" className="flex items-center gap-2 text-sm font-semibold text-text-primary">
            <Network className="size-4 text-text-muted" aria-hidden />
            App access
          </h3>
          {hosting.data && canSetUpAccess ? (
            <Button size="sm" variant="secondary" aria-expanded={settingUpAccess} disabled={settingUpAccess}
              onClick={() => setSettingUpAccess(true)}>Set up app access</Button>
          ) : null}
        </div>
        {sandbox.projectId && hosting.isPending ? <Skeleton className="mt-4 h-12 w-full" /> : null}
        {hosting.error ? (
          <Alert
            className="mt-4"
            variant={isNotFound(hosting.error) ? 'neutral' : 'danger'}
            title={isNotFound(hosting.error) ? 'App access unavailable' : (hostingFailure?.title ?? 'App access unavailable')}
          >
            {isNotFound(hosting.error)
              ? 'Application access is unavailable on this installation.'
              : hostingFailure?.hint}
          </Alert>
        ) : null}
        {hosting.data && services.length === 0 && !settingUpAccess ? (
          <p className="mt-3 text-sm leading-6 text-text-muted">
            {sandbox.metadata.corevelosHostedRelease ? 'This machine belongs to a managed deployment.' : canSetUpAccess
              ? 'Give a web app or API running on this machine a URL.'
              : 'Start or resume this machine to set up access for an app.'}
          </p>
        ) : null}
        {!sandbox.projectId ? (
          <p className="mt-3 text-sm text-text-muted">
            App access requires a machine assigned to a project.
          </p>
        ) : null}
        {services.length ? (
          <ul className="mt-3 divide-y divide-border-subtle">
            {services.map((service) => (
              <li key={service.id} className="flex flex-wrap items-center gap-2 py-3 last:pb-0">
                <ConsoleLink
                  to="/machines"
                  search={{ project: service.projectId, service: service.id, section: 'access' }}
                  className="text-sm font-medium text-text-link hover:underline"
                >
                  {service.name}
                </ConsoleLink>
                <span className="text-xs text-text-muted">
                  {SERVICE_ACCESS[service.mode].label}{service.port !== null ? ` · Port ${service.port}` : ''}
                </span>
                <Badge variant={serviceBindingState(service).variant}>
                  {serviceBindingState(service).label}
                </Badge>
                {service.endpoint ? (
                  <span className="w-full break-all font-mono text-xs text-text-muted">
                    {service.endpoint}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {settingUpAccess && sandbox.projectId && hosting.data ? (
          <ExistingAppAccess machine={sandbox} projectId={sandbox.projectId}
            publicTcpAvailable={hosting.data.publicTcpAvailable}
            onCancel={() => setSettingUpAccess(false)}
            onDone={app => void navigate({ to: '/machines', search: { project: app.projectId, service: app.id, section: 'access' } })} />
        ) : null}
      </section>
      <EgressPolicy sandboxId={sandbox.sandboxId} />
    </div>
  )
}

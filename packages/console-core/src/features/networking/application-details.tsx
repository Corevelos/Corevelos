import {
  HostedCatalogSchema,
  HostedEnvironmentSchema,
  HostingConnectorSchema,
  parseRootfsSizeMib,
  type HostedService,
  type HostingConnector,
} from '@corevelos/contract'
import { ConsoleLink } from '../../runtime/console-link'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Cpu,
  ExternalLink,
  GitBranch,
  HardDrive,
  KeyRound,
  LockKeyhole,
  RefreshCw,
  Server,
  ShieldAlert,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { apiDownload, apiRequest, apiRequestVoid } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { truncateId } from '../../lib/format'
import { SERVICE_ACCESS, serviceBindingState } from '../../lib/hosting'
import {
  effectiveTierDiskMib,
  evaluateAppSizing,
  formatCompactCompute,
  formatFullSizeSpec,
  formatTemplateBaseSpec,
  getVmSize,
  matchVmSizeChoice,
  resolveEffectiveDiskMib,
  resolveRootfsSizeForPayload,
  resolveSizeChoiceForTemplate,
  type VmSizeChoice,
} from '../../lib/vm-creation'
import type { ApplicationSection } from '../../lib/core-url-state'
import { RootDiskPicker } from '../sandboxes/create-vm/root-disk-picker'
import { SizePicker } from '../sandboxes/create-vm/size-picker'
import { deleteHostedServiceSource, hostingKeys, hostingPath, resizeHostedService, type HostingCapabilities } from './api'
import { DeployHookPanel } from './deploy-hook-panel'
import { DomainsPanel } from './domains-panel'
import { EnvironmentPanel } from './environment-panel'
import { RegistrySettings } from './registry-settings'
import { ReleasesPanel } from './releases-panel'
import { ConnectMachineDialog } from './service-dialogs'
import { QuietStatus } from './status-dot'

export function ApplicationDetails({
  service,
  section,
  capabilities,
  returnedDomain,
  dnsDeclined,
  onNewDeployment,
  onDeleted,
}: {
  service: HostedService
  section: ApplicationSection
  capabilities: HostingCapabilities
  returnedDomain?: string
  dnsDeclined?: boolean
  onNewDeployment?: () => void
  onDeleted: () => void
}) {
  const client = useQueryClient()
  const slots = useConsoleSlots()
  const path = `${hostingPath}/${service.id}`
  const catalogApp = Boolean(service.catalogAppId || service.catalog)
  const catalogAppId = service.catalogAppId ?? service.catalog?.appId
  const [connecting, setConnecting] = useState(false)
  const [confirmUnlink, setConfirmUnlink] = useState(false)
  const [confirm, setConfirm] = useState<'delete' | 'disconnect' | 'revoke'>()
  const [credential, setCredential] = useState<{ data: HostingConnector; mode: 'publish' | 'connect' }>()
  const catalogQuery = useQuery({
    queryKey: ['hosted-catalog'],
    queryFn: ({ signal }) => apiRequest(HostedCatalogSchema, { path: '/hosting/catalog', signal }),
    enabled: Boolean(catalogAppId && (section === 'access' || section === 'settings')),
    retry: false,
  })
  const catalogEntry = catalogQuery.data?.find((item) => item.id === catalogAppId)
  const catalogEnvQuery = useQuery({
    queryKey: ['hosting-catalog-access-env', service.projectId, service.id],
    queryFn: ({ signal }) => apiRequest(HostedEnvironmentSchema, { path: `${path}/environment`, signal }),
    enabled: Boolean(
      catalogAppId &&
        section === 'access' &&
        capabilities.environmentAvailable &&
        catalogEntry?.usernameVariable,
    ),
    retry: false,
  })
  const catalogSignInUser = catalogEntry?.usernameVariable
    ? catalogEnvQuery.data?.entries.find(
        (entry) => entry.name === catalogEntry.usernameVariable && entry.kind === 'variable',
      )
    : undefined
  const signInUsername =
    (catalogSignInUser?.kind === 'variable' ? catalogSignInUser.value : undefined) ??
    catalogEntry?.defaultAdminUsername

  const action = useMutation({
    mutationFn: async (kind: 'delete' | 'disconnect' | 'private' | 'revoke') => {
      setCredential(undefined)
      if (kind === 'private') {
        const data = await apiRequest(HostingConnectorSchema, { method: 'POST', path: `${path}/client` })
        setCredential({ data, mode: 'connect' })
        return
      }
      await apiRequestVoid({
        method: 'DELETE',
        path: path + (kind === 'disconnect' ? '/binding' : kind === 'revoke' ? '/client' : ''),
      })
    },
    onSuccess: (_, kind) => {
      setConfirm(undefined)
      if (kind === 'delete') onDeleted()
    },
    onSettled: () => void client.invalidateQueries({ queryKey: hostingKeys.all }),
  })

  const unlinkSource = useMutation({
    mutationFn: () => deleteHostedServiceSource(service.id),
    onSuccess: () => {
      setConfirmUnlink(false)
      void client.invalidateQueries({ queryKey: hostingKeys.all })
    },
  })

  const features = useConsoleFeatures()
  const currentCpu = service.cpu ?? service.sourceConfig?.cpu ?? null
  const currentMemory = service.memory ?? service.sourceConfig?.memory ?? null
  const currentRootfsSize = service.rootfsSize ?? service.sourceConfig?.rootfsSize ?? null
  const activeBounds = catalogApp
    ? catalogEntry?.templateBounds ?? capabilities.runtimeTemplateBounds
    : capabilities.runtimeTemplateBounds
  const computeSizing = useMemo(
    () =>
      evaluateAppSizing(activeBounds, {
        minCpuMilli: catalogEntry?.requiredVcpu ? catalogEntry.requiredVcpu * 1000 : undefined,
        minMemoryMib: catalogEntry?.requiredMemoryMib,
        appName: catalogEntry?.name,
      }),
    [activeBounds, catalogEntry?.requiredVcpu, catalogEntry?.requiredMemoryMib, catalogEntry?.name],
  )
  const savedChoice: VmSizeChoice =
    currentCpu != null && currentMemory != null
      ? matchVmSizeChoice(currentCpu, currentMemory)
      : 'template'
  const savedCustomDiskMib = useMemo(() => {
    if (!currentRootfsSize) return undefined
    const parsedMib = parseRootfsSizeMib(currentRootfsSize)
    if (parsedMib === undefined) return undefined
    if (savedChoice !== 'template') {
      const tierDisk = effectiveTierDiskMib(getVmSize(savedChoice), computeSizing.baseDiskMib)
      if (tierDisk === parsedMib) return undefined
    }
    return parsedMib
  }, [currentRootfsSize, savedChoice, computeSizing.baseDiskMib])
  const [sizeDraft, setSizeDraft] = useState<VmSizeChoice>(savedChoice)
  const [userChoseTemplateDefault, setUserChoseTemplateDefault] = useState(savedChoice === 'template')
  const [customDiskDraft, setCustomDiskDraft] = useState<number | undefined>(savedCustomDiskMib)
  const [resizeNotice, setResizeNotice] = useState<string>()
  const effectiveSizeDraft = resolveSizeChoiceForTemplate(sizeDraft, computeSizing, {
    userChoseTemplateDefault,
  })
  const selectedResizeSpec =
    effectiveSizeDraft === 'template' ? undefined : getVmSize(effectiveSizeDraft)
  const resizeSizeDefaultDiskMib = selectedResizeSpec
    ? effectiveTierDiskMib(selectedResizeSpec, computeSizing.baseDiskMib)
    : computeSizing.baseDiskMib
  const effectiveResizeDiskMib = resolveEffectiveDiskMib({
    selectedSize: selectedResizeSpec,
    customDiskMib: customDiskDraft,
    baseDiskMib: computeSizing.baseDiskMib,
  })
  const targetCpu = selectedResizeSpec ? selectedResizeSpec.cpuMilli : null
  const targetMemory = selectedResizeSpec ? selectedResizeSpec.memoryMib : null
  const targetRootfsSize =
    resolveRootfsSizeForPayload(effectiveResizeDiskMib, computeSizing.baseDiskMib) ?? null
  const isCustomResizeDisk =
    customDiskDraft !== undefined &&
    effectiveResizeDiskMib !== undefined &&
    effectiveResizeDiskMib !== resizeSizeDefaultDiskMib
  const computeChanged =
    targetCpu !== currentCpu ||
    targetMemory !== currentMemory ||
    targetRootfsSize !== currentRootfsSize
  const resizePending = Boolean(
    service.pendingSandboxId ||
      service.latestDeployment?.status === 'queued' ||
      service.latestDeployment?.status === 'deploying',
  )

  useEffect(() => {
    setSizeDraft(savedChoice)
    setUserChoseTemplateDefault(savedChoice === 'template')
    setCustomDiskDraft(savedCustomDiskMib)
  }, [savedChoice, savedCustomDiskMib])

  const resize = useMutation({
    mutationFn: () =>
      resizeHostedService(service.id, {
        requestId: crypto.randomUUID(),
        cpu: targetCpu,
        memory: targetMemory,
        rootfsSize: targetRootfsSize,
      }),
    onSuccess: (result) => {
      setResizeNotice(
        result.release
          ? 'Resize deployment queued. Traffic will switch automatically once the resized machine is ready.'
          : 'Machine size saved for the next deployment.',
      )
      void client.invalidateQueries({ queryKey: hostingKeys.all })
      void client.invalidateQueries({ queryKey: ['hosting-releases', service.projectId, service.id] })
    },
  })

  const binding = serviceBindingState(service)

  return (
    <>
      {section === 'deployments' ? (
        capabilities.managedReleasesAvailable ? (
          <div className="space-y-4">
            <ReleasesPanel
              service={service}
              releaseTargetPortsAvailable={capabilities.releaseTargetPortsAvailable}
              onNewDeployment={onNewDeployment}
            />
            <DeployHookPanel service={service} />
          </div>
        ) : (
          <Alert variant="neutral" title="Managed deployments unavailable">
            Managed deployments are disabled on this installation. Switch to{' '}
            <ConsoleLink
              to="/machines"
              search={{ project: service.projectId, service: service.id, section: 'access' }}
              className="font-medium text-text-link underline underline-offset-4"
            >
              Domains &amp; access
            </ConsoleLink>{' '}
            to bind a running machine directly.
          </Alert>
        )
      ) : null}

      {section === 'environment' && capabilities.environmentAvailable ? (
        <EnvironmentPanel service={service} />
      ) : null}

      {section === 'access' ? (
        <div className="space-y-4">
          <div className={service.endpoint ? 'grid gap-4 lg:grid-cols-2' : undefined}>
            {service.endpoint ? (
              <section
                aria-label={service.mode === 'https' ? 'Public web URL' : 'Public TCP address'}
                className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg"
              >
                <div className="border-b border-border-subtle px-4 py-2.5">
                  <h3 className="text-sm font-medium text-text-primary">
                    {service.mode === 'https' ? 'Public web URL' : 'Public TCP address'}
                  </h3>
                  <p className="mt-0.5 text-xs text-text-muted">{SERVICE_ACCESS[service.mode].description}</p>
                </div>
                <div className="space-y-3 p-4">
                  <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2">
                    {service.mode === 'https' ? (
                      <a
                        href={service.endpoint}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex min-w-0 items-center gap-1.5 break-all text-sm font-medium text-text-link hover:underline"
                      >
                        {service.endpoint}
                        <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                      </a>
                    ) : (
                      <code className="min-w-0 break-all text-xs font-medium text-text-primary">
                        {service.endpoint}
                      </code>
                    )}
                    <CopyButton value={service.endpoint} label="Copy application address" />
                  </div>

                  {signInUsername ? (
                    <div className="space-y-1 border-t border-border-subtle pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="text-text-muted">Initial admin username</span>
                        <span className="inline-flex items-center gap-1.5">
                          <code className="font-medium text-text-primary">{signInUsername}</code>
                          <CopyButton value={signInUsername} label="Copy initial admin username" />
                        </span>
                      </div>
                      <p className="text-xs text-text-faint">
                        Sign in using this username and the admin password chosen during setup.
                      </p>
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}

            <section
              aria-label={`${service.name} machine connection`}
              className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <h3 className="text-sm font-medium text-text-primary">
                      {service.mode === 'worker' ? 'Runtime' : 'Connected machine'}
                    </h3>
                    <QuietStatus tone={binding.variant}>{binding.label}</QuietStatus>
                  </div>
                  <p className="mt-0.5 text-xs text-text-muted">
                    {service.mode === 'worker'
                      ? 'Active background worker container.'
                      : 'Active microVM handling inbound traffic.'}
                  </p>
                </div>
                {service.mode !== 'worker' && !catalogApp ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={action.isPending}
                    onClick={() => setConnecting(true)}
                  >
                    {service.sandboxId ? 'Replace machine' : 'Connect machine'}
                  </Button>
                ) : null}
              </div>

              <div className="space-y-3 p-4">
                {service.sandboxId ? (
                  <div className="flex flex-wrap items-center gap-2.5 rounded-md border border-border-subtle bg-surface-base px-3 py-2 text-xs">
                    <Server className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                    <ConsoleLink
                      to="/machines/$sandboxId"
                      params={{ sandboxId: service.sandboxId }}
                      search={{ tab: 'overview' }}
                      title={service.sandboxId}
                      className="min-w-0 font-mono font-medium text-text-link hover:underline"
                    >
                      {truncateId(service.sandboxId, 10, 4)}
                    </ConsoleLink>
                    {service.port !== null ? (
                      <>
                        <span className="text-text-faint" aria-hidden>·</span>
                        <span className="text-text-secondary">
                          Port {service.activePort ?? service.port}
                        </span>
                      </>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost"
                      className="ml-auto"
                      disabled={action.isPending}
                      onClick={() => setConfirm('disconnect')}
                    >
                      {service.mode === 'worker' ? 'Stop' : 'Disconnect'}
                    </Button>
                  </div>
                ) : service.mode !== 'worker' && !service.pendingSandboxId && !service.latestDeployment ? (
                  <p className="text-xs leading-relaxed text-text-muted">
                    The address is reserved. Start your application on port {service.port}, then connect a running machine.
                  </p>
                ) : !service.pendingSandboxId ? (
                  <p className="text-xs text-text-muted">No machine is currently active for this service.</p>
                ) : null}

                {service.pendingSandboxId ? (
                  <div className="space-y-2 rounded-md border border-border-subtle bg-surface-sunken/60 px-3 py-2">
                    <p role="status" className="flex items-start gap-2 text-xs text-text-secondary">
                      <RefreshCw
                        className="mt-0.5 size-3.5 shrink-0 text-tone-brand motion-safe:animate-spin"
                        aria-hidden
                      />
                      <span>
                        Waiting for machine{' '}
                        <code title={service.pendingSandboxId} className="font-medium">
                          {truncateId(service.pendingSandboxId, 10, 4)}
                        </code>{' '}
                        to connect.
                        {service.sandboxId ? ' Current machine stays live until switchover completes.' : ''}
                      </span>
                    </p>
                    {!service.sandboxId ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={action.isPending}
                        onClick={() => setConfirm('disconnect')}
                      >
                        Cancel pending connection
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          </div>

          {service.mode === 'private' ? (
            <section
              aria-label="Private connections"
              className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg"
            >
              <div className="border-b border-border-subtle px-4 py-2.5">
                <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
                  <LockKeyhole className="size-3.5 text-text-muted" aria-hidden />
                  Private connections
                </h3>
                <p className="mt-0.5 text-xs text-text-muted">
                  Run an authenticated connector locally or inside a calling machine to reach this service over localhost.
                </p>
              </div>
              <div className="space-y-2.5 p-4">
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={action.isPending}
                    onClick={() => action.mutate('private')}
                  >
                    <KeyRound className="size-3.5" aria-hidden /> Create client config
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={action.isPending}
                    onClick={() => setConfirm('revoke')}
                  >
                    Revoke client key
                  </Button>
                </div>
                <p className="text-xs text-text-faint">
                  Generating a new client config replaces any previously issued client key.
                </p>
              </div>
            </section>
          ) : null}

          {service.mode === 'tcp' ? (
            <Alert variant="neutral" title="Public TCP routing">
              Traffic forwards directly to your application port. Configure TLS and application authentication in your service.
            </Alert>
          ) : null}

          {capabilities.customDomainsAvailable && service.mode === 'https' ? (
            <DomainsPanel
              serviceId={service.id}
              returnedDomain={returnedDomain}
              dnsDeclined={dnsDeclined}
            />
          ) : null}

          {service.mode === 'https' && !capabilities.customDomainsAvailable ? (
            <Alert variant="neutral">Custom domains are unavailable on this installation.</Alert>
          ) : null}
        </div>
      ) : null}

      {section === 'settings' ? (
        <div className="space-y-4">
          <section className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
            <div className="border-b border-border-subtle px-4 py-2.5">
              <h3 className="text-sm font-medium text-text-primary">Service identity &amp; network</h3>
              <p className="mt-0.5 text-xs text-text-muted">Access mode, ports, and outbound network details.</p>
            </div>
            <dl className="divide-y divide-border-subtle px-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <dt className="text-text-faint">Application name</dt>
                <dd className="font-medium text-text-primary">{service.name}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <dt className="text-text-faint">Access mode</dt>
                <dd className="text-text-secondary">{SERVICE_ACCESS[service.mode].label}</dd>
              </div>
              {service.port !== null ? (
                <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <dt className="text-text-faint">Default port</dt>
                  <dd className="font-mono text-text-secondary">{service.activePort ?? service.port}</dd>
                </div>
              ) : null}
              {capabilities.sharedOutboundIpv4 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <dt className="text-text-faint">Shared outbound IPv4</dt>
                  <dd className="flex items-center gap-1.5 font-mono text-text-primary">
                    <span>{capabilities.sharedOutboundIpv4}</span>
                    <CopyButton value={capabilities.sharedOutboundIpv4} label="Copy shared outbound IPv4" />
                  </dd>
                </div>
              ) : null}
              <div className="py-2.5">
                <details>
                  <summary className="cursor-pointer select-none text-text-muted hover:text-text-secondary">
                    Technical identifier
                  </summary>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle px-3 py-2">
                    <span className="text-text-faint">Application ID</span>
                    <span className="flex items-center gap-1.5 font-mono text-text-secondary">
                      <span className="break-all">{service.id}</span>
                      <CopyButton value={service.id} label="Copy application ID" />
                    </span>
                  </div>
                </details>
              </div>
            </dl>
          </section>

          <section
            aria-label="Compute and machine size"
            className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5">
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
                  <Cpu className="size-3.5 text-text-muted" aria-hidden />
                  Machine size
                </h3>
                <p className="mt-0.5 text-xs text-text-muted">
                  {service.catalog?.volumeId
                    ? 'Change CPU, memory, and root disk without rebuilding. Briefly restarts to hand off persistent storage cleanly.'
                    : 'Change CPU, memory, and root disk without rebuilding code. Traffic switches automatically once health checks pass.'}
                </p>
              </div>
              {computeSizing.known && computeSizing.supportsHotplug && effectiveSizeDraft !== 'template' ? (
                <button
                  type="button"
                  disabled={resize.isPending || resizePending}
                  onClick={() => {
                    setSizeDraft('template')
                    setUserChoseTemplateDefault(true)
                    setCustomDiskDraft(undefined)
                    setResizeNotice(undefined)
                    resize.reset()
                  }}
                  className="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
                >
                  Use template default
                </button>
              ) : computeSizing.known && !computeSizing.supportsHotplug ? (
                <Badge variant="outline">Fixed by template</Badge>
              ) : null}
            </div>
            <div className="space-y-3 p-4">
              <SizePicker
                value={effectiveSizeDraft}
                sizing={computeSizing}
                disabled={resize.isPending || resizePending}
                onChange={(id) => {
                  setSizeDraft(id)
                  setUserChoseTemplateDefault(false)
                  setCustomDiskDraft(undefined)
                  setResizeNotice(undefined)
                  resize.reset()
                }}
              />
              <RootDiskPicker
                effectiveDiskMib={effectiveResizeDiskMib}
                sizeDefaultDiskMib={resizeSizeDefaultDiskMib}
                sizeName={selectedResizeSpec?.name}
                baseDiskMib={computeSizing.baseDiskMib}
                isCustom={isCustomResizeDisk}
                disabled={resize.isPending || resizePending}
                note={
                  features.billing
                    ? 'Thin-provisioned NVMe root disk — billed only on actual space used.'
                    : 'Thin-provisioned root disk.'
                }
                onChange={(diskMib) => {
                  setCustomDiskDraft(diskMib)
                  setResizeNotice(undefined)
                  resize.reset()
                }}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted">
                <span>
                  Current:{' '}
                  <span className="font-mono text-text-primary">
                    {formatCompactCompute(currentCpu, currentMemory, currentRootfsSize) ??
                      (formatTemplateBaseSpec(activeBounds)
                        ? `Template default (${formatTemplateBaseSpec(activeBounds)})`
                        : 'Template default')}
                  </span>
                </span>
                {selectedResizeSpec ? (
                  <span>
                    Selected:{' '}
                    <span className="font-mono text-text-primary">
                      {selectedResizeSpec.name} · {formatFullSizeSpec(selectedResizeSpec, effectiveResizeDiskMib)}
                    </span>
                  </span>
                ) : null}
              </div>

              {slots.deployAppCostSummary?.({
                cpuMilli: selectedResizeSpec?.cpuMilli ?? computeSizing.baseCpuMilli,
                memoryMib: selectedResizeSpec?.memoryMib ?? computeSizing.baseMemoryMib,
                diskMib: effectiveResizeDiskMib,
                compact: true,
              })}

              {resize.error ? (
                <ErrorAlert error={resize.error} />
              ) : null}
              {resizeNotice ? (
                <Alert variant="neutral" role="status">
                  {resizeNotice}
                </Alert>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <p className="text-xs text-text-faint">
                  {resizePending
                    ? 'Wait for the current deployment to finish before resizing.'
                    : 'Future auto-deploys and manual redeploys keep this size (PR previews stay on the base size).'}
                </p>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!computeChanged || resize.isPending || resizePending}
                  loading={resize.isPending}
                  onClick={() => resize.mutate()}
                >
                  {service.latestDeployment ? 'Apply size & redeploy' : 'Save size'}
                </Button>
              </div>
            </div>
          </section>

          {service.sourceConfig ? (
            <section className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
                    <GitBranch className="size-3.5 text-text-muted" aria-hidden />
                    Linked GitHub repository
                  </h3>
                  <p className="mt-0.5 text-xs text-text-muted">
                    Connected to <code className="text-text-primary">{service.sourceConfig.repository}</code> on{' '}
                    <code className="text-text-primary">{service.sourceConfig.branch}</code>
                    {service.sourceConfig.autoDeploy ? ' · auto-deploy on push' : ' · manual releases'}
                    {service.sourceConfig.prPreviews ? ' · PR previews enabled' : ''}.
                  </p>
                </div>
                {confirmUnlink ? (
                  <div className="flex items-center gap-2">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={unlinkSource.isPending}
                      onClick={() => setConfirmUnlink(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="xs"
                      variant="danger"
                      loading={unlinkSource.isPending}
                      onClick={() => unlinkSource.mutate()}
                    >
                      Confirm unlink
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => setConfirmUnlink(true)}>
                    Unlink repository
                  </Button>
                )}
              </div>
              {unlinkSource.error ? (
                <div className="border-t border-border-subtle px-4 py-3">
                  <Alert variant="danger">{describeError(unlinkSource.error).title}</Alert>
                </div>
              ) : null}
            </section>
          ) : null}

          {service.catalog ? (
            <section className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
                    <HardDrive className="size-3.5 text-text-muted" aria-hidden />
                    Persistent volume
                  </h3>
                  <p className="mt-0.5 text-xs text-text-muted">
                    App data stays preserved across updates and remains intact if this application is deleted.
                  </p>
                </div>
                <Button asChild size="xs" variant="secondary">
                  <ConsoleLink to="/volumes" search={{ volume: service.catalog.volumeId }}>
                    Manage in Volumes
                  </ConsoleLink>
                </Button>
              </div>
              <div className="border-t border-border-subtle px-4 py-2.5 text-xs">
                <details>
                  <summary className="cursor-pointer select-none text-text-muted hover:text-text-secondary">
                    Volume identifier
                  </summary>
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-border-subtle px-3 py-2">
                    <code className="break-all font-mono text-text-secondary">{service.catalog.volumeId}</code>
                    <CopyButton value={service.catalog.volumeId} label="Copy volume ID" />
                  </div>
                </details>
              </div>
            </section>
          ) : null}

          {!catalogApp &&
          (capabilities.imageReleasesAvailable ||
            (capabilities.githubReleasesAvailable && !capabilities.buildRegistryManaged)) ? (
            <RegistrySettings
              serviceId={service.id}
              buildRegistry={capabilities.buildRegistry}
              buildRegistryManaged={Boolean(capabilities.buildRegistryManaged)}
            />
          ) : null}

          <section className="overflow-hidden rounded-lg border border-danger-500/35 bg-secondary-bg">
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 text-sm font-medium text-tone-danger">
                  <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
                  Danger zone
                </h3>
                <p className="mt-0.5 text-xs text-text-muted">
                  Remove the application address, detach routing, and terminate managed deployment machines.
                </p>
              </div>
              <Button
                size="sm"
                variant="danger"
                disabled={action.isPending}
                onClick={() => setConfirm('delete')}
              >
                Delete application
              </Button>
            </div>
          </section>
        </div>
      ) : null}

      {action.error && !confirm ? (
        <ErrorAlert error={action.error} className="mt-4" />
      ) : null}

      {connecting ? (
        <ConnectMachineDialog
          service={service}
          onClose={() => setConnecting(false)}
          onConnected={(config) => {
            setConnecting(false)
            if (config) setCredential({ data: config, mode: 'publish' })
          }}
        />
      ) : null}
      {credential ? (
        <ConnectorDialog credential={credential} onClose={() => setCredential(undefined)} />
      ) : null}
      {confirm ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !action.isPending) setConfirm(undefined)
          }}
        >
          <DialogContent showClose={!action.isPending}>
            <DialogHeader>
              <DialogTitle>
                {confirm === 'delete'
                  ? `Delete ${service.name}?`
                  : confirm === 'disconnect'
                    ? `Disconnect ${service.name}?`
                    : 'Revoke private client key?'}
              </DialogTitle>
              <DialogDescription>
                {confirm === 'delete'
                  ? 'The application address stops routing traffic and managed release machines are terminated. Remove custom domains first.'
                  : confirm === 'disconnect'
                    ? 'Incoming traffic stops and managed release machines terminate. The address stays reserved for future bindings.'
                    : 'Clients using the current key lose access. Create a new client config to reconnect.'}
              </DialogDescription>
            </DialogHeader>
            {action.error ? (
              <ErrorAlert error={action.error} />
            ) : null}
            <DialogFooter>
              <Button variant="ghost" disabled={action.isPending} onClick={() => setConfirm(undefined)}>
                Cancel
              </Button>
              <Button variant="danger" loading={action.isPending} onClick={() => action.mutate(confirm)}>
                {confirm === 'delete'
                  ? 'Delete application'
                  : confirm === 'disconnect'
                    ? 'Disconnect'
                    : 'Revoke key'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}

function saveDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

function ConnectorDialog({
  credential,
  onClose,
}: {
  credential: { data: HostingConnector; mode: 'publish' | 'connect' }
  onClose: () => void
}) {
  const download = useMutation({
    mutationFn: async () => {
      const result = await apiDownload({ path: '/hosting/connector' })
      saveDownload(result.blob, 'corevelos-hosting-connector.py')
    },
  })
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {credential.mode === 'connect' ? 'Connect a private client' : 'Install the publisher connector'}
          </DialogTitle>
          <DialogDescription>
            Download the connector and its private configuration. Keep the config file secure.
          </DialogDescription>
        </DialogHeader>
        <ol className="list-decimal space-y-3 pl-5 text-sm text-text-secondary">
          <li>
            Use Python 3.11 or newer and install <code className="text-xs">websockets==17.3</code>.
          </li>
          <li>
            Save both files in the same directory.
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" disabled={download.isPending} onClick={() => download.mutate()}>
                Download connector
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  saveDownload(
                    new Blob([JSON.stringify(credential.data, null, 2)], { type: 'application/json' }),
                    'connector.json',
                  )
                }
              >
                Download config
              </Button>
            </div>
          </li>
          <li>
            Run the connector:
            <code className="mt-2 block break-all rounded-md border border-border-subtle bg-surface-sunken p-3 text-xs">
              python3 corevelos-hosting-connector.py {credential.mode} --config connector.json
            </code>
          </li>
        </ol>
        {credential.mode === 'connect' ? (
          <p className="text-xs text-text-muted">
            Keep the connector running and point your client at{' '}
            <code>127.0.0.1:{credential.data.port}</code>.
          </p>
        ) : null}
        {download.error ? (
          <Alert variant="danger" title={describeError(download.error).title}>
            {describeError(download.error).hint}
          </Alert>
        ) : null}
        <DialogFooter>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

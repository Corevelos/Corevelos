import {
  CatalogDeploymentSchema,
  DeployCatalogAppSchema,
  HostedCatalogSchema,
  type HostedCatalogAppSchema,
  type HostedService,
} from '@corevelos/contract'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useConsoleNavigate } from '../../runtime/console-link'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'
import { ArrowLeft, Globe, HardDrive, LockKeyhole, ShieldCheck, Zap } from 'lucide-react'
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { hostingKeys } from '../networking/api'
import { markCurrentUserGraduated } from '../onboarding/onboarding-state'
import { networkSelectClass } from '../networking/service-dialogs'
import { RootDiskPicker } from '../sandboxes/create-vm/root-disk-picker'
import { SizePicker } from '../sandboxes/create-vm/size-picker'
import { apiRequest } from '../../lib/api/client'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError } from '../../lib/api/errors'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { formatAppResources } from '../../lib/unified-templates'
import { resolveAppIconId } from '../../lib/template-icons'
import { TemplateIconTile } from '../templates/template-icons'
import {
  effectiveTierDiskMib,
  evaluateAppSizing,
  formatDiskMibLabel,
  formatFullSizeSpec,
  formatTemplateBaseSpec,
  getVmSize,
  resolveEffectiveDiskMib,
  resolveRootfsSizeForPayload,
  resolveSizeChoiceForTemplate,
  type VmSizeChoice,
} from '../../lib/vm-creation'
import { cn } from '../../lib/utils'

export type CatalogApp = z.infer<typeof HostedCatalogAppSchema>
export const catalogPath = '/hosting/catalog'
export const hostedCatalogQueryKey = ['hosted-catalog'] as const

export function useHostedCatalog() {
  return useQuery({
    queryKey: hostedCatalogQueryKey,
    queryFn: ({ signal }) => apiRequest(HostedCatalogSchema, { path: catalogPath, signal }),
    retry: false,
    staleTime: 60_000,
  })
}

/**
 * Dedicated full-page workflow for deploying a curated catalog application.
 */
export function DeployCatalogView({
  app,
  project,
  onClose,
  backLabel = 'Templates',
  topBanner,
  onDeployed,
}: {
  app: CatalogApp
  project: { id: string; name: string }
  onClose: () => void
  backLabel?: string
  topBanner?: ReactNode
  onDeployed?: (service: HostedService) => void
}) {
  const formId = useId()
  const navigate = useConsoleNavigate()
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const client = useQueryClient()
  const [storage, setStorage] = useState<'temporary' | 'persistent'>('persistent')
  const [name, setName] = useState(app.id)
  const [username, setUsername] = useState(app.defaultAdminUsername ?? '')
  const [password, setPassword] = useState('')
  const [modelProvider, setModelProvider] = useState<
    NonNullable<z.infer<typeof DeployCatalogAppSchema>['modelProvider']>
  >('openai')
  const [providerApiKey, setProviderApiKey] = useState('')
  const [validation, setValidation] = useState('')
  const [volumeReady, setVolumeReady] = useState(false)
  const [requestId] = useState(() => crypto.randomUUID())
  const volumeId = `app-${app.id}-${requestId}`

  const sizing = useMemo(
    () =>
      evaluateAppSizing(app.templateBounds, {
        minCpuMilli: app.requiredVcpu ? app.requiredVcpu * 1000 : undefined,
        minMemoryMib: app.requiredMemoryMib,
        appName: app.name,
      }),
    [app.templateBounds, app.requiredVcpu, app.requiredMemoryMib, app.name],
  )
  const [sizeChoice, setSizeChoice] = useState<VmSizeChoice>(() => sizing.defaultChoice)
  const [userChoseTemplateDefault, setUserChoseTemplateDefault] = useState(false)
  const [customDiskMib, setCustomDiskMib] = useState<number | undefined>(undefined)
  const [diskDraftError, setDiskDraftError] = useState<string | undefined>()
  const effectiveSizeChoice = resolveSizeChoiceForTemplate(sizeChoice, sizing, {
    userChoseTemplateDefault,
  })
  const selectedSize =
    effectiveSizeChoice === 'template' ? undefined : getVmSize(effectiveSizeChoice)
  const effectiveCpuMilli =
    selectedSize?.cpuMilli ?? sizing.baseCpuMilli ?? (app.requiredVcpu ? app.requiredVcpu * 1000 : undefined)
  const effectiveMemoryMib =
    selectedSize?.memoryMib ?? sizing.baseMemoryMib ?? app.requiredMemoryMib
  const sizeDefaultDiskMib = selectedSize
    ? effectiveTierDiskMib(selectedSize, sizing.baseDiskMib)
    : sizing.baseDiskMib
  const effectiveDiskMib = resolveEffectiveDiskMib({
    selectedSize,
    customDiskMib,
    baseDiskMib: sizing.baseDiskMib,
  })
  const resolvedRootfsSize = resolveRootfsSizeForPayload(effectiveDiskMib, sizing.baseDiskMib)
  const isCustomDisk =
    customDiskMib !== undefined &&
    effectiveDiskMib !== undefined &&
    effectiveDiskMib !== sizeDefaultDiskMib
  const templateBaseSpec = formatTemplateBaseSpec(app.templateBounds)

  useEffect(() => {
    if (sizing.known && effectiveSizeChoice !== sizeChoice) {
      setSizeChoice(effectiveSizeChoice)
    }
  }, [sizing.known, effectiveSizeChoice, sizeChoice])

  const deploy = useMutation({
    mutationFn: async (body: z.infer<typeof DeployCatalogAppSchema>) => {
      if (body.volumeId && !volumeReady) {
        try {
          await api.createVolume({ projectId: project.id, name: volumeId, driver: 'juicefs' })
        } catch (error) {
          // A previous response may have been lost after creating the volume.
          if (!(await api.getVolume(volumeId).catch(() => undefined))) throw error
        }
        setVolumeReady(true)
        void client.invalidateQueries({ queryKey: queryKeys.volumes.root })
      }
      return apiRequest(CatalogDeploymentSchema, {
        method: 'POST',
        path: `${catalogPath}/${app.id}/deploy`,
        body,
      })
    },
    onSuccess: ({ service }) => {
      markCurrentUserGraduated()
      void client.invalidateQueries({ queryKey: queryKeys.onboarding.root })
      if (onDeployed) {
        onDeployed(service)
        return
      }
      void navigate({
        to: '/machines',
        search: { project: service.projectId, service: service.id, section: 'deployments' },
      })
    },
    onSettled: () => void client.invalidateQueries({ queryKey: hostingKeys.all }),
  })

  const error = deploy.error && describeError(deploy.error)
  const resources = formatAppResources(app)
  const AccessIcon = app.access === 'private' ? LockKeyhole : Globe

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (diskDraftError) {
      setValidation(diskDraftError)
      return
    }
    const trimmedName = name.trim()
    const trimmedUsername = username.trim()
    const parsed = DeployCatalogAppSchema.safeParse({
      projectId: project.id,
      name: trimmedName,
      ...(app.defaultAdminUsername ? { adminUsername: trimmedUsername } : {}),
      ...(storage === 'persistent' ? { volumeId } : {}),
      ...(selectedSize ? { cpu: selectedSize.cpuMilli, memory: selectedSize.memoryMib } : {}),
      ...(resolvedRootfsSize ? { rootfsSize: resolvedRootfsSize } : {}),
      requestId,
      adminPassword: password,
      ...(app.id === 'openclaw' ? { modelProvider, providerApiKey } : {}),
    })
    let message = parsed.success ? '' : parsed.error.issues[0]?.message ?? 'Check the deployment settings.'
    if (!message && app.id === 'n8n') {
      if (!z.email().safeParse(trimmedUsername).success) {
        message = 'n8n requires a valid email address for the initial admin username.'
      } else if (password.length > 64 || !/[A-Z]/.test(password) || !/\d/.test(password)) {
        message = 'n8n requires a 16-64 character password containing an uppercase letter and a number.'
      }
    }
    setValidation(message)
    if (parsed.success && !message && !deploy.isPending) deploy.mutate(parsed.data)
  }

  return (
    <PageShell>
      <PageHeader className="py-3">
        <div className="min-w-0">
          <button
            type="button"
            disabled={deploy.isPending}
            onClick={onClose}
            className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary disabled:opacity-50"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>{backLabel}</span>
          </button>
          <div className="mt-1 flex items-start gap-3">
            <TemplateIconTile id={resolveAppIconId(app)} size="lg" tone="app" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1>Deploy {app.name}</h1>
                <Badge variant="outline" size="sm" className="font-mono">
                  {app.version}
                </Badge>
                <Badge variant="cyan" size="sm">
                  {app.access === 'private' ? 'Private' : 'HTTPS'}
                </Badge>
              </div>
              <p className="mt-0.5 text-xs text-text-muted">
                {app.description} Starts in {project.name}.
                {app.access === 'private' ? ' Private client config generated after launch.' : ''}
              </p>
            </div>
          </div>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-5xl">
        {topBanner}
        <form
          id={formId}
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_17.5rem] lg:items-start"
          onSubmit={handleSubmit}
        >
          <div className="min-w-0 space-y-4">
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Application &amp; Credentials</h2>
                <span className="text-xs text-text-faint">Identity and admin access</span>
              </div>
              <div className="space-y-4 p-4">
                <Field
                  label="Application name"
                  hint="Lowercase letters, numbers, and hyphens."
                  required
                >
                  {(control) => (
                    <Input
                      {...control}
                      value={name}
                      maxLength={32}
                      placeholder={app.id}
                      autoComplete="off"
                      disabled={deploy.isPending}
                      onChange={(event) => setName(event.target.value)}
                    />
                  )}
                </Field>

                {app.id === 'openclaw' ? (
                  <div className="grid gap-3.5 border-t border-border-subtle pt-3.5 sm:grid-cols-2">
                    <Field label="Model provider" hint="Required provider key to start." required>
                      {(control) => (
                        <select
                          {...control}
                          className={networkSelectClass}
                          value={modelProvider}
                          disabled={deploy.isPending}
                          onChange={(event) => setModelProvider(event.target.value as typeof modelProvider)}
                        >
                          <option value="openai">OpenAI</option>
                          <option value="anthropic">Anthropic</option>
                          <option value="openrouter">OpenRouter</option>
                          <option value="gemini">Google Gemini</option>
                        </select>
                      )}
                    </Field>
                    <Field
                      label="Provider API key"
                      hint="Sealed into managed environment."
                      required
                    >
                      {(control) => (
                        <Input
                          {...control}
                          type="password"
                          autoComplete="off"
                          value={providerApiKey}
                          minLength={8}
                          maxLength={4096}
                          disabled={deploy.isPending}
                          onChange={(event) => setProviderApiKey(event.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                ) : null}

                <div className="grid gap-3.5 border-t border-border-subtle pt-3.5 sm:grid-cols-2">
                  {app.defaultAdminUsername ? (
                    <Field
                      label="Initial admin username"
                      hint={
                        app.id === 'n8n'
                          ? `Valid email required. Default: ${app.defaultAdminUsername}.`
                          : `Default: ${app.defaultAdminUsername}.`
                      }
                      required
                    >
                      {(control) => (
                        <Input
                          {...control}
                          value={username}
                          maxLength={64}
                          placeholder={app.defaultAdminUsername}
                          autoComplete="username"
                          disabled={deploy.isPending}
                          onChange={(event) => setUsername(event.target.value)}
                        />
                      )}
                    </Field>
                  ) : null}
                  <Field
                    className={app.defaultAdminUsername ? undefined : 'sm:col-span-2'}
                    label="Initial admin password"
                    hint={
                      app.id === 'n8n'
                        ? '16-64 chars, at least 1 uppercase and 1 number.'
                        : '16+ characters. Save before deploying.'
                    }
                    required
                  >
                    {(control) => (
                      <Input
                        {...control}
                        type="password"
                        autoComplete="new-password"
                        value={password}
                        minLength={16}
                        maxLength={app.id === 'n8n' ? 64 : 128}
                        disabled={deploy.isPending}
                        onChange={(event) => setPassword(event.target.value)}
                      />
                    )}
                  </Field>
                </div>
              </div>
            </section>

            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
                <div>
                  <h2 className="text-sm font-medium text-text-primary">Machine size</h2>
                  <p className="mt-0.5 text-xs text-text-muted">
                    CPU, memory, and root disk reserved for {app.name}. Resize later from Settings.
                  </p>
                </div>
                {sizing.known && sizing.supportsHotplug && effectiveSizeChoice !== 'template' ? (
                  <button
                    type="button"
                    disabled={deploy.isPending}
                    onClick={() => {
                      setSizeChoice('template')
                      setUserChoseTemplateDefault(true)
                      setCustomDiskMib(undefined)
                    }}
                    className="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
                  >
                    Use template default
                  </button>
                ) : null}
              </div>
              <div className="space-y-2.5 p-4">
                <SizePicker
                  value={effectiveSizeChoice}
                  sizing={sizing}
                  disabled={deploy.isPending}
                  onChange={(id) => {
                    setSizeChoice(id)
                    setUserChoseTemplateDefault(false)
                    setCustomDiskMib(undefined)
                  }}
                />
                <RootDiskPicker
                  effectiveDiskMib={effectiveDiskMib}
                  sizeDefaultDiskMib={sizeDefaultDiskMib}
                  sizeName={selectedSize?.name}
                  baseDiskMib={sizing.baseDiskMib}
                  isCustom={isCustomDisk}
                  disabled={deploy.isPending}
                  note={
                    features.billing
                      ? 'Thin-provisioned NVMe root disk for OS, runtime, and temporary files — billed only on actual space used.'
                      : 'Thin-provisioned root disk for OS, runtime, and temporary files.'
                  }
                  onChange={setCustomDiskMib}
                  onDraftErrorChange={setDiskDraftError}
                />
                {resources ? (
                  <p className="text-xs text-text-muted">
                    Minimum recommended for {app.name}: <span className="font-mono text-text-secondary">{resources}</span>.
                  </p>
                ) : null}
              </div>
            </section>

            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">App Data &amp; Persistence</h2>
                <span className="text-xs text-text-faint">Storage durability</span>
              </div>
              <div className="p-4">
                <fieldset className="grid gap-2.5 sm:grid-cols-2" disabled={deploy.isPending}>
                  <button
                    type="button"
                    aria-pressed={storage === 'persistent'}
                    onClick={() => setStorage('persistent')}
                    className={cn(
                      'flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                      storage === 'persistent'
                        ? 'border-border-brand bg-surface-selected'
                        : 'border-border-subtle bg-transparent hover:border-border-default hover:bg-surface-hover',
                    )}
                  >
                    <HardDrive
                      className={cn(
                        'mt-0.5 size-3.5 shrink-0',
                        storage === 'persistent' ? 'text-tone-brand' : 'text-text-muted',
                      )}
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-sm font-medium text-text-primary">
                        Persistent volume
                        <Badge variant="brand" size="sm">Recommended</Badge>
                      </span>
                      <span className="mt-0.5 block text-xs leading-snug text-text-muted">
                        Durable JuiceFS volume that survives redeploys and restarts.
                      </span>
                    </span>
                  </button>

                  <button
                    type="button"
                    aria-pressed={storage === 'temporary'}
                    onClick={() => setStorage('temporary')}
                    className={cn(
                      'flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                      storage === 'temporary'
                        ? 'border-border-brand bg-surface-selected'
                        : 'border-border-subtle bg-transparent hover:border-border-default hover:bg-surface-hover',
                    )}
                  >
                    <Zap
                      className={cn(
                        'mt-0.5 size-3.5 shrink-0',
                        storage === 'temporary' ? 'text-tone-brand' : 'text-text-muted',
                      )}
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-text-primary">Temporary storage</span>
                      <span className="mt-0.5 block text-xs leading-snug text-text-muted">
                        Ephemeral machine disk erased when stopped or redeployed.
                      </span>
                    </span>
                  </button>
                </fieldset>
              </div>
            </section>
          </div>

          <aside className="lg:sticky lg:top-4">
            <div className="rounded-lg border border-border-default bg-secondary-bg p-4">
              <h2 className="text-sm font-semibold text-text-primary">Launch summary</h2>
              <p className="mt-0.5 text-xs text-text-muted">{app.name} configuration</p>

              <dl className="mt-3 divide-y divide-border-subtle text-xs">
                <div className="flex items-center justify-between gap-2 py-2 first:pt-0">
                  <dt className="text-text-faint">Project</dt>
                  <dd className="font-medium text-text-primary">{project.name}</dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Application</dt>
                  <dd className="truncate font-medium text-text-primary">{name.trim() || app.id}</dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Access</dt>
                  <dd className="inline-flex items-center gap-1.5 text-text-secondary">
                    <AccessIcon className="size-3.5 text-text-faint" aria-hidden />
                    {app.access === 'private' ? 'Private connection' : 'Public HTTPS'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Machine</dt>
                  <dd className="font-mono text-text-secondary">
                    {selectedSize
                      ? `${selectedSize.name} · ${formatFullSizeSpec(selectedSize, effectiveDiskMib)}`
                      : resources ?? (templateBaseSpec ? `Template default · ${templateBaseSpec}` : 'Template default')}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2 last:pb-0">
                  <dt className="text-text-faint">Storage</dt>
                  <dd className="text-text-secondary">
                    {storage === 'persistent'
                      ? 'Persistent volume'
                      : effectiveDiskMib !== undefined
                        ? `${formatDiskMibLabel(effectiveDiskMib)} temporary disk`
                        : 'Temporary disk'}
                  </dd>
                </div>
              </dl>

              {slots.deployAppCostSummary ? (
                <div className="-mx-4 mt-3">
                  {slots.deployAppCostSummary({
                    cpuMilli: effectiveCpuMilli,
                    memoryMib: effectiveMemoryMib,
                    diskMib: effectiveDiskMib,
                  })}
                </div>
              ) : null}

              <div className="mt-3 flex items-start gap-2 rounded-md border border-border-subtle bg-surface-sunken p-2.5 text-xs text-text-muted">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-tone-brand" aria-hidden />
                <span>Credentials seal into the managed environment at launch.</span>
              </div>

              {validation ? (
                <Alert variant="danger" className="mt-3">
                  {validation}
                </Alert>
              ) : null}
              {error ? (
                <ErrorAlert failure={error} className="mt-3">
                  {volumeReady ? (
                    <>
                      The volume <code className="break-all">{volumeId}</code> is saved for retries.
                    </>
                  ) : null}
                </ErrorAlert>
              ) : null}

              <div className="mt-4 flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="flex-1 justify-center"
                  disabled={deploy.isPending}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm" className="flex-[1.5] justify-center" loading={deploy.isPending}>
                  Deploy {app.name}
                </Button>
              </div>
            </div>
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

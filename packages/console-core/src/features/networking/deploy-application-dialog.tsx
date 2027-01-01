import { slugifyPreservingHyphens, stripLeadingTrailingSlashes } from '../../lib/text-normalize'
import {
  CreateHostedReleaseSchema,
  CreateHostedServiceSchema,
  HostedAppPortSchema,
  HostedEnvironmentSchema,
  HostedPortSuggestionRequestSchema,
  HostedReleaseSchema,
  parseRootfsSizeMib,
  type CreateHostedService,
  type HostedRuntimeTemplateBounds,
  type HostedService,
  type HostedSourceDetection,
} from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderTree,
  GitBranch,
  Globe,
  Hammer,
  HeartPulse,
  Layers,
  LockKeyhole,
  Lock,
  Rocket,
  SlidersHorizontal,
  Waypoints,
  Workflow,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { z } from 'zod'

import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import { Tabs } from '../../components/ui/tabs'
import { useConsoleSlots } from '../../runtime/console-context'
import { DeployCatalogView } from '../catalog/hosted-apps'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { useTemplate } from '../../lib/api/core-hooks'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { describeError } from '../../lib/api/errors'
import { markCurrentUserGraduated } from '../onboarding/onboarding-state'
import { SERVICE_ACCESS, parseHostedPathFilterInput } from '../../lib/hosting'
import { cn } from '../../lib/utils'
import {
  DEFAULT_VM_SIZE_ID,
  effectiveTierDiskMib,
  evaluateTemplateSizing,
  formatDiskMibLabel,
  formatFullSizeSpec,
  formatTemplateBaseSpec,
  getVmSize,
  matchVmSizeChoice,
  resolveEffectiveDiskMib,
  resolveRootfsSizeForPayload,
  resolveSizeChoiceForTemplate,
  type VmSizeChoice,
} from '../../lib/vm-creation'
import { ChoiceCard, FormSection, SegmentedControl, SettingRow } from '../sandboxes/create-vm/form-primitives'
import { RootDiskPicker } from '../sandboxes/create-vm/root-disk-picker'
import { SizePicker } from '../sandboxes/create-vm/size-picker'
import {
  createHostedService,
  hostingKeys,
  hostingPath,
  startGitHubConnect,
  useGitHubBranches,
  useGitHubPortSuggestion,
} from './api'
import { DeployCodePanel, type DeploySnippetInput } from './deploy/deploy-code-panel'
import { EnvironmentEditor, envDraftError, type EnvDraft } from './deploy/env-editor'
import { GitHubMark } from './deploy/github-mark'
import { formatStartCommand, parseStartCommand } from './deploy/shell-command'
import {
  SourceTabPanels,
  SourceTabsBar,
  getAvailableSourceTabs,
  resolveInitialSourceTab,
  sourceTabForPick,
  type SourceKind,
  type SourcePick,
  type SourceTab,
} from './deploy/source-picker'
import { networkSelectClass } from './service-dialogs'

const ACCESS_ICONS = { https: Globe, private: LockKeyhole, tcp: Waypoints, worker: Workflow } as const

const BUILDER_OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: 'railpack', label: 'Railpack' },
  { value: 'dockerfile', label: 'Dockerfile' },
] as const

function imageRegistry(image: string) {
  const first = image.trim().split('/')[0]!
  return image.includes('/') && /[.:]/.test(first) ? first.toLowerCase() : 'docker.io'
}

/** A DNS-safe default app name from a repository, image or template reference. */
export function defaultServiceName(reference: string) {
  const raw = reference.split('@')[0]!.split(':')[0]!.split('/').pop() ?? ''
  return slugifyPreservingHyphens(raw, 32)
}

type Request = z.output<typeof CreateHostedReleaseSchema>

export interface DeployApplicationInitialPreset {
  id: string
  title?: string
  description?: string
  defaultSource?: SourceKind
  mode?: HostedService['mode']
  port?: string
  readinessPath?: string
  prPreviews?: boolean
  namePlaceholder?: string
}

export interface DeployApplicationViewProps {
  projectId: string
  projectName?: string
  service?: HostedService
  imageAvailable: boolean
  githubAvailable: boolean
  githubAppAvailable?: boolean
  environmentAvailable?: boolean
  releaseTargetPortsAvailable?: boolean
  buildRegistry?: string
  buildRegistryManaged?: boolean
  publicTcpAvailable?: boolean
  runtimeTemplateBounds?: HostedRuntimeTemplateBounds
  initialPreset?: DeployApplicationInitialPreset
  /** Skip Import and open Configure for this source (deep links, onboarding, tests). */
  initialSource?: SourcePick
  backLabel?: string
  onClose: (created?: HostedService) => void
  onDeployed: (service: HostedService) => void
}

function initialPick(service: HostedService | undefined): SourcePick | undefined {
  const source = service?.sourceConfig
  if (!source) return undefined
  return { kind: 'github', repository: source.repository, branch: source.branch, installationId: source.installationId }
}

/** Stable React key for ConfigureDeployment that never serializes credentials. */
function configurePickKey(pick: Exclude<SourcePick, { kind: 'catalog' }>): string {
  if (pick.kind === 'github') return `github:${pick.installationId ?? ''}:${pick.repository}:${pick.branch}`
  if (pick.kind === 'image') return `image:${pick.image}`
  return `template:${pick.templateId}`
}

/**
 * Deploy an app: Import (choose a repository, container image, or pre-configured
 * app) → Configure (one page with detected defaults and plain-language choices)
 * → Deploy. Every choice maps 1:1 onto the hosted service, catalog, environment,
 * and release APIs, so nothing here is UI-only state.
 */
export function DeployApplicationView(props: DeployApplicationViewProps) {
  const { service, initialPreset, backLabel, onClose, projectName } = props
  const tabs = useMemo(
    () =>
      getAvailableSourceTabs({
        githubAvailable: props.githubAvailable,
        githubAppAvailable: Boolean(props.githubAppAvailable),
        imageAvailable: props.imageAvailable,
        appsAvailable: !service,
      }),
    [props.githubAvailable, props.githubAppAvailable, props.imageAvailable, service],
  )
  const defaultTab = resolveInitialSourceTab(tabs, initialPreset?.defaultSource)
  const [pick, setPick] = useState<SourcePick | undefined>(() => props.initialSource ?? initialPick(service))
  const [selectedTab, setSelectedTab] = useState<SourceTab | undefined>(() => {
    const initial = props.initialSource ?? initialPick(service)
    return initial ? sourceTabForPick(initial, tabs) : defaultTab
  })
  const [lastAppId, setLastAppId] = useState<string | undefined>(() =>
    props.initialSource?.kind === 'catalog' ? props.initialSource.app.id : undefined,
  )
  const activeTab = selectedTab && tabs.some((item) => item.id === selectedTab) ? selectedTab : defaultTab
  const activeTabMeta = activeTab ? tabs.find((item) => item.id === activeTab) ?? tabs[0] : undefined
  const [connectError, setConnectError] = useState('')
  const connectGitHub = useMutation({
    mutationFn: () => startGitHubConnect({ projectId: props.projectId, ...(service ? { serviceId: service.id } : {}) }),
    onSuccess: ({ url }) => {
      if (url) window.location.assign(url)
      else setConnectError('GitHub App integration is unavailable on this deployment.')
    },
  })

  if (!pick) {
    const title = service ? `Deploy ${service.name}` : initialPreset?.title ?? 'Deploy an app'
    const hasAppsTab = tabs.some((item) => item.id === 'apps')
    return (
      <PageShell>
        <PageHeader className="py-3.5">
          <div className="min-w-0">
            <BackButton label={backLabel ?? (service ? service.name : 'Machines')} onClick={() => onClose()} />
            <div className="flex flex-wrap items-center gap-2">
              <h1>{title}</h1>
              {projectName ? <Badge variant="outline">{projectName}</Badge> : null}
            </div>
            {!service && initialPreset?.description ? (
              <p className="mt-0.5 text-xs text-text-muted">{initialPreset.description}</p>
            ) : null}
          </div>
        </PageHeader>
        {activeTab && activeTabMeta ? (
          <Tabs
            value={activeTab}
            onValueChange={(next) => setSelectedTab(next as SourceTab)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <SourceTabsBar tabs={tabs} value={activeTab} />
            <PageBody contentClassName="max-w-3xl">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
                <ImportSteps current="import" />
                <p className="text-xs text-text-muted">{activeTabMeta.stepHint}</p>
              </div>
              <SourceTabPanels
                tabs={tabs}
                projectId={props.projectId}
                githubAppAvailable={Boolean(props.githubAppAvailable)}
                connecting={connectGitHub.isPending}
                initialAppId={lastAppId}
                onConnectGitHub={() => connectGitHub.mutate()}
                onPick={(next) => {
                  setSelectedTab(sourceTabForPick(next, tabs))
                  if (next.kind === 'catalog') setLastAppId(next.app.id)
                  setPick(next)
                }}
              />
              {connectError ? (
                <Alert variant="danger" role="alert">
                  {connectError}
                </Alert>
              ) : connectGitHub.error ? (
                <ErrorAlert error={connectGitHub.error} />
              ) : null}
              {!service && !initialPreset && hasAppsTab && activeTab !== 'apps' ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-default bg-surface-base px-5 py-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-text-primary">
                      {activeTab === 'github'
                        ? 'Don’t have a repository ready?'
                        : 'Want a pre-configured app instead?'}
                    </p>
                    <p className="mt-0.5 text-xs text-text-muted">
                      Start from a ready-made app instead.
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setSelectedTab('apps')}
                  >
                    Browse apps
                    <ChevronRight className="size-3.5" aria-hidden />
                  </Button>
                </div>
              ) : null}
            </PageBody>
          </Tabs>
        ) : (
          <PageBody contentClassName="max-w-3xl">
            <Alert variant="neutral" title="No deployment sources enabled">
              Enable GitHub builds or container image releases on this deployment to create a new release.
            </Alert>
          </PageBody>
        )}
      </PageShell>
    )
  }

  if (pick.kind === 'catalog') {
    return (
      <DeployCatalogView
        key={pick.app.id}
        app={pick.app}
        project={{ id: props.projectId, name: projectName ?? 'Project' }}
        backLabel={backLabel ?? 'Machines'}
        onClose={() => onClose()}
        onDeployed={props.onDeployed}
        topBanner={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ImportSteps current="configure" onBackToImport={() => setPick(undefined)} />
            <Button type="button" size="xs" variant="ghost" onClick={() => setPick(undefined)}>
              Change app
            </Button>
          </div>
        }
      />
    )
  }

  return (
    <ConfigureDeployment
      key={configurePickKey(pick)}
      {...props}
      pick={pick}
      onChangeSource={() => setPick(undefined)}
    />
  )
}

function BackButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="mb-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary disabled:opacity-50"
    >
      <ArrowLeft className="size-3.5" aria-hidden />
      <span>{label}</span>
    </button>
  )
}

/** Import → Configure → Deploy progress indicator, placed below the source switcher. */
function ImportSteps({
  current,
  onBackToImport,
}: {
  current: 'import' | 'configure'
  onBackToImport?: () => void
}) {
  const steps = [
    { id: 'import', label: 'Import' },
    { id: 'configure', label: 'Configure' },
    { id: 'deploy', label: 'Deploy' },
  ] as const
  const index = steps.findIndex((step) => step.id === current)
  return (
    <ol aria-label="Deploy steps" className="flex flex-wrap items-center gap-2 text-xs">
      {steps.map((step, position) => {
        const completed = position < index
        const active = position === index
        const badge = (
          <span
            aria-hidden
            className={cn(
              'flex size-5 items-center justify-center rounded-full text-[0.6875rem] tabular-nums ring-1 ring-inset',
              completed
                ? 'bg-primary text-text-on-brand ring-primary'
                : active
                  ? 'bg-surface-selected font-semibold text-tone-brand ring-border-brand'
                  : 'text-text-faint ring-border-default',
            )}
          >
            {completed ? <Check className="size-2.5 stroke-[3]" /> : position + 1}
          </span>
        )
        return (
          <li key={step.id} className="flex items-center gap-2">
            {completed && step.id === 'import' && onBackToImport ? (
              <button
                type="button"
                onClick={onBackToImport}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm font-medium text-text-secondary transition-colors hover:text-text-primary"
              >
                {badge}
                <span>{step.label}</span>
              </button>
            ) : (
              <span
                aria-current={active ? 'step' : undefined}
                className={cn(
                  'inline-flex items-center gap-1.5 font-medium',
                  active ? 'text-text-primary' : completed ? 'text-text-secondary' : 'text-text-faint',
                )}
              >
                {badge}
                <span>{step.label}</span>
              </span>
            )}
            {position < steps.length - 1 ? <ChevronRight className="size-3 text-text-faint" aria-hidden /> : null}
          </li>
        )
      })}
    </ol>
  )
}

function DetectionChips({ detection, checking, builder }: { detection?: HostedSourceDetection; checking: boolean; builder: string }) {
  if (checking && !detection) {
    return (
      <div className="flex items-center gap-2" role="status" aria-label="Inspecting repository">
        <Skeleton className="h-6 w-24 rounded-md" />
        <Skeleton className="h-6 w-20 rounded-md" />
        <Skeleton className="h-6 w-28 rounded-md" />
      </div>
    )
  }
  const chips: { label: string; strong?: boolean }[] = []
  if (detection?.framework) chips.push({ label: detection.framework.name, strong: true })
  if (detection?.language && detection.language !== detection.framework?.name) chips.push({ label: detection.language })
  if (detection?.packageManager) chips.push({ label: detection.packageManager })
  chips.push({ label: builder === 'dockerfile' ? 'Builds from Dockerfile' : 'Builds with Railpack' })
  if (detection?.railpackConfig) chips.push({ label: 'railpack.json' })
  return (
    <ul aria-label="Detected stack" className="flex flex-wrap items-center gap-1.5">
      {chips.map((chip) => (
        <li
          key={chip.label}
          className={cn(
            'inline-flex min-h-6 items-center rounded-md px-2 text-xs ring-1 ring-inset',
            chip.strong
              ? 'bg-brand-500/12 font-medium text-tone-brand ring-brand-500/30'
              : 'bg-surface-hover text-text-secondary ring-border-subtle',
          )}
        >
          {chip.label}
        </li>
      ))}
    </ul>
  )
}

function ConfigureDeployment({
  projectId,
  projectName,
  service,
  imageAvailable: _imageAvailable,
  githubAppAvailable,
  environmentAvailable = true,
  releaseTargetPortsAvailable,
  buildRegistry,
  buildRegistryManaged,
  publicTcpAvailable,
  runtimeTemplateBounds,
  initialPreset,
  backLabel,
  onClose,
  onDeployed,
  pick,
  onChangeSource,
}: DeployApplicationViewProps & {
  pick: Exclude<SourcePick, { kind: 'catalog' }>
  onChangeSource: () => void
}) {
  const formId = useId()
  const summaryId = useId()
  const ids = { name: useId(), access: useId(), size: useId(), env: useId(), build: useId() }
  const slots = useConsoleSlots()
  const formRef = useRef<HTMLFormElement>(null)
  const client = useQueryClient()
  const created = useRef<HostedService | undefined>(service)
  const envSaved = useRef(false)
  const request = useRef<{ fingerprint: string; id: string } | undefined>(undefined)
  const saved = service?.sourceConfig
  const sameSavedGitHubSource = Boolean(
    pick.kind === 'github' && saved && saved.repository.toLowerCase() === pick.repository.toLowerCase(),
  )
  const matchingSaved = sameSavedGitHubSource ? saved : undefined
  const kind = pick.kind
  const reference = pick.kind === 'github' ? pick.repository : pick.kind === 'image' ? pick.image : pick.templateId

  const [name, setName] = useState(() =>
    service
      ? service.name
      : defaultServiceName(pick.kind === 'template' && pick.templateName ? pick.templateName : reference),
  )
  const [mode, setMode] = useState<HostedService['mode']>(service?.mode ?? initialPreset?.mode ?? 'https')
  const existingServiceCpu = service?.cpu ?? saved?.cpu
  const existingServiceMemory = service?.memory ?? saved?.memory
  const existingServiceRootfsSize = service?.rootfsSize ?? saved?.rootfsSize
  const initialSizeChoice: VmSizeChoice =
    existingServiceCpu != null && existingServiceMemory != null
      ? matchVmSizeChoice(existingServiceCpu, existingServiceMemory)
      : DEFAULT_VM_SIZE_ID
  const [sizeChoice, setSizeChoice] = useState<VmSizeChoice>(initialSizeChoice)
  const [userChoseTemplateDefault, setUserChoseTemplateDefault] = useState(false)
  const [customDiskMib, setCustomDiskMib] = useState<number | undefined>(() => {
    if (!existingServiceRootfsSize) return undefined
    const parsedMib = parseRootfsSizeMib(existingServiceRootfsSize)
    if (parsedMib === undefined) return undefined
    if (initialSizeChoice !== 'template' && getVmSize(initialSizeChoice).diskMib === parsedMib) {
      return undefined
    }
    return parsedMib
  })
  const [diskDraftError, setDiskDraftError] = useState<string | undefined>()
  const [portMode, setPortMode] = useState<'auto' | 'manual'>(
    matchingSaved?.targetPort === 'auto' || (!service && initialPreset?.port === undefined) ? 'auto' : 'manual',
  )
  const [manualPort, setManualPort] = useState<{ source: string; value: string }>()
  const [ref, setRef] = useState(pick.kind === 'github' ? pick.branch : 'main')
  const [pinCommit, setPinCommit] = useState(false)
  const [directory, setDirectory] = useState(matchingSaved?.directory ?? '')
  const [builder, setBuilder] = useState<'auto' | 'dockerfile' | 'railpack'>(matchingSaved?.builder ?? 'auto')
  const [dockerfile, setDockerfile] = useState(matchingSaved?.dockerfile ?? '')
  const [startCommand, setStartCommand] = useState(() => formatStartCommand(matchingSaved?.command ?? undefined))
  const [installCommand, setInstallCommand] = useState('')
  const [buildCommand, setBuildCommand] = useState('')
  const [readiness, setReadiness] = useState(matchingSaved?.readinessPath ?? initialPreset?.readinessPath ?? '/')
  const [autoDeploy, setAutoDeploy] = useState(matchingSaved?.autoDeploy ?? true)
  const [prPreviews, setPrPreviews] = useState(matchingSaved?.prPreviews ?? initialPreset?.prPreviews ?? false)
  const [waitForCi, setWaitForCi] = useState(matchingSaved?.waitForCi ?? false)
  const [cancelInProgress, setCancelInProgress] = useState(matchingSaved?.cancelInProgress ?? false)
  const [buildPaths, setBuildPaths] = useState((matchingSaved?.buildPaths ?? []).join(', '))
  const [ignoredPaths, setIgnoredPaths] = useState((matchingSaved?.ignoredPaths ?? []).join(', '))
  const [envDrafts, setEnvDrafts] = useState<EnvDraft[]>([])
  const [registryUser, setRegistryUser] = useState(() =>
    pick.kind === 'image' ? pick.registryCredentials?.username ?? '' : '',
  )
  const [registryPassword, setRegistryPassword] = useState(() =>
    pick.kind === 'image' ? pick.registryCredentials?.password ?? '' : '',
  )
  // Templates have no default process, so their required start command must be visible.
  const [advancedOpen, setAdvancedOpen] = useState(kind === 'template')
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [error, setError] = useState('')

  const templateDetail = useTemplate(kind === 'template' ? reference : null, {
    enabled: kind === 'template',
  })
  const sourceTitle =
    pick.kind === 'template' ? (pick.templateName || templateDetail.data?.name || reference) : reference
  const activeBounds = kind === 'template' ? templateDetail.data : runtimeTemplateBounds
  const sizing = useMemo(() => evaluateTemplateSizing(activeBounds), [activeBounds])
  const effectiveSizeChoice = resolveSizeChoiceForTemplate(sizeChoice, sizing, {
    userChoseTemplateDefault,
  })
  const selectedSize =
    effectiveSizeChoice === 'template' ? undefined : getVmSize(effectiveSizeChoice)
  const effectiveCpuMilli = selectedSize?.cpuMilli ?? sizing.baseCpuMilli
  const effectiveMemoryMib = selectedSize?.memoryMib ?? sizing.baseMemoryMib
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
  const templateBaseSpec = formatTemplateBaseSpec(activeBounds)
  const fixedTemplate = sizing.known && !sizing.supportsHotplug

  useEffect(() => {
    if (sizing.known && effectiveSizeChoice !== sizeChoice) {
      setSizeChoice(effectiveSizeChoice)
    }
  }, [sizing.known, effectiveSizeChoice, sizeChoice])

  const installationId = pick.kind === 'github' ? pick.installationId : undefined
  const connected = kind === 'github' && installationId !== undefined && Boolean(githubAppAvailable)
  const branches = useGitHubBranches(connected ? installationId : undefined, reference)
  const githubSource = useMemo(
    () =>
      pick.kind === 'github'
        ? {
            kind: 'github' as const,
            installationId,
            repository: pick.repository,
            ref: ref.trim(),
            directory: stripLeadingTrailingSlashes(directory.trim()) || undefined,
            builder,
            dockerfile: builder === 'railpack' ? undefined : dockerfile.trim() || undefined,
          }
        : undefined,
    [pick, installationId, ref, directory, builder, dockerfile],
  )
  const parsedCommand = parseStartCommand(startCommand)
  const argv = parsedCommand.ok ? parsedCommand.argv : undefined

  const canAutoPort = Boolean(releaseTargetPortsAvailable) && (kind === 'github' || kind === 'image') && mode === 'https'
  const autoPort = canAutoPort && portMode === 'auto'
  const portRequest = useMemo(() => {
    if (!githubSource || !githubSource.ref) return undefined
    const command = parseStartCommand(startCommand)
    const parsed = HostedPortSuggestionRequestSchema.safeParse({
      projectId, source: githubSource, command: command.ok ? command.argv : undefined,
    })
    return parsed.success ? parsed.data : undefined
  }, [projectId, githubSource, startCommand])
  const { suggestion, checking, unavailable } = useGitHubPortSuggestion(portRequest)
  const detection = suggestion?.detection
  const suggestedPort = HostedAppPortSchema.safeParse(suggestion?.port).data
  const effectiveBuilder = builder === 'auto' ? detection?.builder ?? 'railpack' : builder
  const portSource = pick.kind === 'github' ? `github:${pick.repository.toLowerCase()}` : kind
  const savedPort = typeof matchingSaved?.targetPort === 'number' ? matchingSaved.targetPort : service?.port
  const portLocked = Boolean(service) && !canAutoPort
  const port =
    manualPort?.source === portSource
      ? manualPort.value
      : savedPort?.toString() ?? initialPreset?.port ?? (kind === 'github' ? suggestedPort?.toString() ?? '' : '3000')

  const registry =
    kind === 'github' ? (buildRegistryManaged ? undefined : buildRegistry) : kind === 'image' ? imageRegistry(reference) : undefined

  const deploy = useMutation({
    mutationFn: async ({
      app,
      release,
      environment,
      credentials,
    }: {
      app?: CreateHostedService
      release: Request
      environment: { op: 'set'; name: string; kind: 'variable' | 'secret'; value: string }[]
      credentials?: { registry: string; username: string; password: string }
    }) => {
      const target = created.current ?? (await createHostedService(app!, true))
      created.current = target
      markCurrentUserGraduated()
      if (environment.length > 0 && !envSaved.current) {
        await apiRequest(HostedEnvironmentSchema, {
          method: 'PATCH',
          path: `${hostingPath}/${target.id}/environment`,
          body: { baseRevision: null, changes: environment },
        })
        envSaved.current = true
      }
      if (credentials) {
        const { registry: host, ...body } = credentials
        await apiRequestVoid({ method: 'PUT', path: `${hostingPath}/${target.id}/registries/${encodeURIComponent(host)}`, body })
        setRegistryUser('')
        setRegistryPassword('')
      }
      await apiRequest(HostedReleaseSchema, { method: 'POST', path: `${hostingPath}/${target.id}/releases`, body: release })
      return target
    },
    onSuccess: (target) => {
      markCurrentUserGraduated()
      void client.invalidateQueries({ queryKey: queryKeys.onboarding.root })
      onDeployed(target)
    },
    onSettled: () => void client.invalidateQueries({ queryKey: hostingKeys.all }),
  })
  const busy = deploy.isPending

  const envProblems = environmentAvailable ? envDrafts.map((draft) => envDraftError(draft, envDrafts)).filter(Boolean).length : 0
  // Deduplicate by name so setting RAILPACK_* in both the env editor and the build fields never conflicts.
  const environment = useMemo(() => {
    if (!environmentAvailable || service) return []
    const byName = new Map<string, { op: 'set'; name: string; kind: 'variable' | 'secret'; value: string }>()
    for (const draft of envDrafts) {
      const key = draft.name.trim()
      if (!key) continue
      byName.set(key, { op: 'set', name: key, kind: draft.secret ? 'secret' : 'variable', value: draft.value })
    }
    if (kind === 'github' && effectiveBuilder === 'railpack') {
      if (installCommand.trim()) {
        byName.set('RAILPACK_INSTALL_CMD', { op: 'set', name: 'RAILPACK_INSTALL_CMD', kind: 'variable', value: installCommand.trim() })
      }
      if (buildCommand.trim()) {
        byName.set('RAILPACK_BUILD_CMD', { op: 'set', name: 'RAILPACK_BUILD_CMD', kind: 'variable', value: buildCommand.trim() })
      }
    }
    return [...byName.values()]
  }, [environmentAvailable, service, envDrafts, kind, effectiveBuilder, installCommand, buildCommand])

  const portValid =
    mode === 'worker' ||
    autoPort ||
    portLocked ||
    (port.trim() !== '' && HostedAppPortSchema.safeParse(Number(port.trim())).success)

  const issues = [
    !service && !name.trim() ? 'name' : null,
    diskDraftError ? 'root disk' : null,
    !parsedCommand.ok ? 'start command' : null,
    kind === 'template' && !argv ? 'start command' : null,
    envProblems > 0 ? 'environment' : null,
    !portValid ? 'port' : null,
    kind === 'github' && !ref.trim() ? 'branch' : null,
  ].filter((item, index, list): item is string => item !== null && list.indexOf(item) === index)

  function handleSubmit() {
    if (busy) return
    if (diskDraftError) {
      setError(diskDraftError)
      return
    }
    if (!parsedCommand.ok) {
      setError(parsedCommand.error)
      setAdvancedOpen(true)
      return
    }
    if (!portValid) {
      setError('Enter a valid port between 1 and 65535.')
      setAdvancedOpen(true)
      return
    }
    if (envProblems > 0) {
      setError('Fix the highlighted environment variables.')
      return
    }
    const app = created.current
      ? undefined
      : CreateHostedServiceSchema.safeParse({
          projectId,
          name: name.trim(),
          mode,
          ...(mode === 'worker' ? {} : { port: autoPort ? suggestedPort ?? 3000 : Number(port.trim()) }),
          ...(selectedSize ? { cpu: selectedSize.cpuMilli, memory: selectedSize.memoryMib } : {}),
          ...(resolvedRootfsSize ? { rootfsSize: resolvedRootfsSize } : {}),
        })
    if (app && !app.success) {
      const issue = app.error.issues[0]
      setError(issue?.message ?? 'Check the application settings.')
      if (issue?.path.includes('port')) setAdvancedOpen(true)
      else requestAnimationFrame(() => document.getElementById(ids.name)?.focus())
      return
    }
    const spec = {
      source:
        kind === 'github' ? githubSource! : kind === 'image' ? { kind, image: reference } : { kind, templateId: reference },
      command: argv,
      ...(selectedSize ? { cpu: selectedSize.cpuMilli, memory: selectedSize.memoryMib } : {}),
      ...(resolvedRootfsSize ? { rootfsSize: resolvedRootfsSize } : {}),
      ...(mode === 'https' ? { readinessPath: readiness.trim() || '/' } : {}),
      ...(canAutoPort ? { targetPort: autoPort ? 'auto' : Number(port.trim()) } : {}),
    }
    const automation = connected && !pinCommit && /^[a-f0-9]{40}$/.test(ref.trim()) === false
    const automationSettings = automation
      ? {
          autoDeploy,
          prPreviews,
          waitForCi,
          cancelInProgress,
          buildPaths: parseHostedPathFilterInput(buildPaths),
          ignoredPaths: parseHostedPathFilterInput(ignoredPaths),
        }
      : {}
    const fingerprint = JSON.stringify({ spec, ...automationSettings })
    const requestId = request.current?.fingerprint === fingerprint ? request.current.id : crypto.randomUUID()
    const parsed = CreateHostedReleaseSchema.safeParse({ requestId, spec, ...automationSettings })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      setError(issue?.message ?? 'Check the deployment settings.')
      if (
        issue?.path.includes('readinessPath') ||
        issue?.path.includes('directory') ||
        issue?.path.includes('dockerfile') ||
        issue?.path.includes('targetPort') ||
        issue?.path.includes('command') ||
        issue?.path.includes('buildPaths') ||
        issue?.path.includes('ignoredPaths')
      ) {
        setAdvancedOpen(true)
      }
      return
    }
    if (registry && Boolean(registryUser.trim()) !== Boolean(registryPassword)) {
      setError('Enter both the registry username and password.')
      return
    }
    request.current = { fingerprint, id: requestId }
    setError('')
    deploy.mutate({
      app: app?.data,
      release: parsed.data,
      environment,
      credentials: registry && registryUser.trim() && registryPassword
        ? { registry, username: registryUser.trim(), password: registryPassword }
        : undefined,
    })
  }

  const accessModes = (['https', 'private', 'worker', 'tcp'] as const).filter((item) => item !== 'tcp' || publicTcpAvailable)
  const automationAvailable = connected && !pinCommit && !/^[a-f0-9]{40}$/.test(ref.trim())
  const snippetInput: DeploySnippetInput = useMemo(
    () => ({
      ...(service ? { serviceId: service.id } : {
        app: {
          projectId,
          name: name.trim() || defaultServiceName(reference) || 'my-app',
          mode,
          ...(mode === 'worker' ? {} : { port: autoPort ? suggestedPort ?? 3000 : Number(port) || 3000 }),
          ...(selectedSize ? { cpu: selectedSize.cpuMilli, memory: selectedSize.memoryMib } : {}),
          ...(resolvedRootfsSize ? { rootfsSize: resolvedRootfsSize } : {}),
        },
      }),
      environment,
      release: {
        spec: {
          source:
            kind === 'github'
              ? {
                  kind: 'github',
                  ...(githubSource?.installationId !== undefined ? { installationId: githubSource.installationId } : {}),
                  repository: reference,
                  ref: ref.trim() || 'main',
                  ...(githubSource?.directory ? { directory: githubSource.directory } : {}),
                  builder,
                  ...(githubSource?.dockerfile ? { dockerfile: githubSource.dockerfile } : {}),
                }
              : kind === 'image'
                ? { kind: 'image', image: reference }
                : { kind: 'template', templateId: reference },
          ...(argv ? { command: argv } : {}),
          ...(selectedSize ? { cpu: selectedSize.cpuMilli, memory: selectedSize.memoryMib } : {}),
          ...(resolvedRootfsSize ? { rootfsSize: resolvedRootfsSize } : {}),
          ...(mode === 'https' ? { readinessPath: readiness.trim() || '/' } : {}),
          ...(canAutoPort ? { targetPort: autoPort ? 'auto' : Number(port) || 3000 } : {}),
        },
        ...(automationAvailable ? {
          autoDeploy,
          prPreviews,
          waitForCi,
          cancelInProgress,
          buildPaths: parseHostedPathFilterInput(buildPaths),
          ignoredPaths: parseHostedPathFilterInput(ignoredPaths),
        } : {}),
      },
    }),
    [service, projectId, name, reference, mode, autoPort, suggestedPort, port, environment, kind, githubSource, ref, builder, argv, selectedSize, resolvedRootfsSize, readiness, canAutoPort, automationAvailable, autoDeploy, prPreviews, waitForCi, cancelInProgress, buildPaths, ignoredPaths],
  )
  const deployFailure = deploy.error ? describeError(deploy.error) : undefined
  const title = service ? `Deploy ${service.name}` : initialPreset?.title ?? 'Deploy an app'
  const advancedSummary = [
    directory.trim() ? `Root ${directory.trim()}` : null,
    builder !== 'auto' ? (builder === 'railpack' ? 'Railpack' : 'Dockerfile') : null,
    argv ? 'Custom start command' : null,
    installCommand.trim() || buildCommand.trim() ? 'Custom build' : null,
    mode !== 'worker' ? (autoPort ? 'Port auto-detected' : port ? `Port ${port}` : null) : null,
    mode === 'https' ? `Health check ${readiness.trim() || '/'}` : null,
    automationAvailable ? (autoDeploy ? 'Auto-deploy on push' : 'Manual deploys') : null,
    automationAvailable && prPreviews ? 'PR previews' : null,
    automationAvailable && waitForCi ? 'Wait for GitHub checks' : null,
    automationAvailable && cancelInProgress ? 'Cancel in-progress on push' : null,
    automationAvailable && (parseHostedPathFilterInput(buildPaths).length > 0 || parseHostedPathFilterInput(ignoredPaths).length > 0)
      ? 'Build path filters'
      : null,
  ].filter((item): item is string => item !== null)

  const steps: { icon: typeof Rocket; label: string; detail: string }[] =
    kind === 'github'
      ? [
          { icon: GitBranch, label: 'Clone', detail: `${reference}@${ref.trim() || 'main'}` },
          { icon: Hammer, label: 'Build', detail: effectiveBuilder === 'dockerfile' ? 'From your Dockerfile' : 'Railpack detects and builds your stack' },
          { icon: HeartPulse, label: 'Start & check', detail: mode === 'https' ? `Waits for ${readiness.trim() || '/'} to respond` : 'Waits for the process to start' },
          { icon: Rocket, label: 'Go live', detail: SERVICE_ACCESS[mode].label },
        ]
      : [
          { icon: kind === 'image' ? Box : Layers, label: kind === 'image' ? 'Pull image' : 'Boot template', detail: sourceTitle },
          { icon: HeartPulse, label: 'Start & check', detail: mode === 'https' ? `Waits for ${readiness.trim() || '/'} to respond` : 'Waits for the process to start' },
          { icon: Rocket, label: 'Go live', detail: SERVICE_ACCESS[mode].label },
        ]

  return (
    <PageShell>
      <PageHeader className="py-3.5">
        <div className="min-w-0">
          <BackButton
            label={backLabel ?? (service ? service.name : 'Machines')}
            disabled={busy}
            onClick={() => onClose(service ? undefined : created.current)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <h1>{title}</h1>
            {projectName ? <Badge variant="outline">{projectName}</Badge> : null}
          </div>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-6xl">
        <ImportSteps
          current="configure"
          onBackToImport={!(created.current && !service) && !busy ? onChangeSource : undefined}
        />
        <form
          id={formId}
          ref={formRef}
          noValidate
          aria-label="Configure deployment"
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start xl:gap-6"
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            if (event.metaKey || event.ctrlKey) {
              event.preventDefault()
              handleSubmit()
            } else if (event.target instanceof HTMLInputElement) {
              // A stray Enter in a text field should never start a deploy.
              event.preventDefault()
            }
          }}
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          <div className="min-w-0 space-y-4">
            <fieldset disabled={busy} className="min-w-0 divide-y divide-border-subtle rounded-xl border border-border-default bg-surface-base">
              {/* Source header: what we are deploying, and what we found in it */}
              <div className="space-y-3 px-5 py-4 sm:px-6">
                <div className="flex flex-wrap items-center gap-3">
                  <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface-hover ring-1 ring-border-default ring-inset">
                    {kind === 'github' ? <GitHubMark className="size-5 text-text-primary" /> : kind === 'image' ? <Box className="size-5 text-text-primary" /> : <Layers className="size-5 text-text-primary" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          'truncate text-sm font-medium text-text-primary',
                          sourceTitle === reference && 'font-mono',
                        )}
                        title={sourceTitle}
                      >
                        {sourceTitle}
                      </span>
                      {pick.kind === 'github' && pick.private ? <Lock className="size-3.5 shrink-0 text-text-faint" aria-label="Private repository" /> : null}
                      {kind === 'github' ? (
                        <a
                          href={`https://github.com/${reference}`}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Open repository on GitHub"
                          className="shrink-0 text-text-faint transition-colors hover:text-text-primary"
                        >
                          <ExternalLink className="size-3.5" aria-hidden />
                        </a>
                      ) : null}
                    </p>
                    <p className="text-xs text-text-muted">
                      {kind === 'github' ? (
                        connected ? 'Connected repository' : 'Public repository'
                      ) : kind === 'image' ? (
                        <>
                          Container image
                          {pick.kind === 'image' && pick.sourceTag ? (
                            <>
                              {' · pinned from '}
                              <span className="font-mono text-text-secondary">{pick.sourceTag}</span>
                            </>
                          ) : null}
                        </>
                      ) : (
                        <>
                          Machine template
                          {sourceTitle !== reference ? (
                            <span className="ml-1.5 font-mono text-text-faint">{reference}</span>
                          ) : null}
                        </>
                      )}
                    </p>
                  </div>
                  {!(created.current && !service) ? (
                    <Button type="button" size="xs" variant="ghost" onClick={onChangeSource}>
                      Change source
                    </Button>
                  ) : null}
                </div>

                {kind === 'github' ? (
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] sm:items-center">
                    <div className="flex items-center gap-2">
                      <GitBranch className="size-4 shrink-0 text-text-muted" aria-hidden />
                      {connected && !pinCommit && branches.data?.branches.length ? (
                        <select
                          aria-label="Branch"
                          className={cn(networkSelectClass, 'h-8 min-w-0 flex-1 font-mono text-xs')}
                          value={ref}
                          onChange={(event) => setRef(event.target.value)}
                        >
                          {!branches.data.branches.some((item) => item.name === ref) && ref ? <option value={ref}>{ref}</option> : null}
                          {branches.data.branches.map((item) => (
                            <option key={item.name} value={item.name}>
                              {item.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Input
                          aria-label={pinCommit ? 'Commit SHA' : 'Branch or commit SHA'}
                          value={ref}
                          onChange={(event) => setRef(event.target.value)}
                          placeholder={pinCommit ? '40-char commit SHA' : 'main'}
                          spellCheck={false}
                          autoComplete="off"
                          className="h-8 min-w-0 flex-1 font-mono text-xs"
                        />
                      )}
                      {connected && branches.data?.branches.length ? (
                        <button
                          type="button"
                          onClick={() => setPinCommit((pinned) => !pinned)}
                          className="shrink-0 cursor-pointer text-xs text-text-muted transition-colors hover:text-text-primary"
                        >
                          {pinCommit ? 'Pick branch' : 'Pin commit'}
                        </button>
                      ) : null}
                    </div>
                    <DetectionChips detection={detection} checking={checking} builder={effectiveBuilder} />
                  </div>
                ) : null}
                {kind === 'github' && unavailable ? (
                  <p className="text-xs text-text-muted">
                    We couldn’t inspect this branch automatically. Check the branch name, or set the port in Advanced settings.
                  </p>
                ) : null}
              </div>

              <FormSection
                step={1}
                labelledBy={ids.access}
                title="Name and access"
                className="py-4"
              >
                <div className="space-y-3.5">
                  {!service ? (
                    <Field id={ids.name} label="App name" hint="Lowercase letters, numbers and hyphens. Used in its URL." required className="max-w-sm">
                      {(control) => (
                        <Input
                          {...control}
                          value={name}
                          maxLength={32}
                          disabled={Boolean(created.current)}
                          placeholder={initialPreset?.namePlaceholder ?? 'my-app'}
                          onChange={(event) => setName(event.target.value.toLowerCase())}
                          spellCheck={false}
                          autoComplete="off"
                          className="h-9 font-mono text-[0.8125rem]"
                        />
                      )}
                    </Field>
                  ) : null}
                  <fieldset disabled={Boolean(created.current) || Boolean(service)} className="min-w-0">
                    <legend className="sr-only">Access</legend>
                    <div role="radiogroup" aria-label="Access" className="grid gap-2.5 sm:grid-cols-2">
                      {accessModes.map((item) => (
                        <ChoiceCard
                          key={item}
                          name={`${formId}-access`}
                          value={item}
                          checked={mode === item}
                          onSelect={() => setMode(item)}
                          icon={ACCESS_ICONS[item]}
                          title={SERVICE_ACCESS[item].label}
                          badge={item === 'https' ? <Badge variant="brand">Most apps</Badge> : undefined}
                          tooltip={SERVICE_ACCESS[item].description}
                        />
                      ))}
                    </div>
                  </fieldset>
                </div>
              </FormSection>

              <FormSection
                step={2}
                labelledBy={ids.size}
                title="How much power does it need?"
                className="py-4"
                action={
                  sizing.known && sizing.supportsHotplug && effectiveSizeChoice !== 'template' ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSizeChoice('template')
                        setUserChoseTemplateDefault(true)
                        setCustomDiskMib(undefined)
                      }}
                      className="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary"
                    >
                      Use template default
                    </button>
                  ) : fixedTemplate ? (
                    <Badge variant="outline">Fixed by template</Badge>
                  ) : null
                }
              >
                <SizePicker
                  value={effectiveSizeChoice}
                  sizing={sizing}
                  disabled={busy}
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
                  disabled={busy}
                  onChange={setCustomDiskMib}
                  onDraftErrorChange={setDiskDraftError}
                />
                {!selectedSize ? (
                  <p className="mt-2.5 text-xs leading-relaxed text-text-muted">
                    {fixedTemplate && sizing.supportedCount === 0 ? (
                      <>
                        <span className="font-medium text-text-primary">
                          Fixed size{templateBaseSpec ? ` · ${templateBaseSpec}` : ''}
                        </span>{' '}
                        — fixed at build time.
                      </>
                    ) : (
                      <>
                        <span className="font-medium text-text-primary">
                          Template default{templateBaseSpec ? ` · ${templateBaseSpec}` : ''}
                        </span>{' '}
                        — built into the runtime template.
                      </>
                    )}
                  </p>
                ) : (sizing.known && sizing.supportedCount < 5 && !fixedTemplate) ||
                  (kind === 'github' && automationAvailable && prPreviews) ? (
                  <p className="mt-2.5 text-xs leading-relaxed text-text-muted">
                    {sizing.known && sizing.supportedCount < 5 && !fixedTemplate
                      ? 'Some sizes aren’t available for this runtime; hover one to see why. '
                      : null}
                    {kind === 'github' && automationAvailable && prPreviews
                      ? 'Pull request previews use the base size to keep preview costs low.'
                      : null}
                  </p>
                ) : null}
              </FormSection>

              <FormSection
                step={3}
                labelledBy={ids.env}
                title="Environment variables"
                className="py-4"
                description={
                  !environmentAvailable
                    ? 'Encrypted environment storage is not enabled on this deployment.'
                    : service
                      ? 'Change these in the app’s Environment tab.'
                      : undefined
                }
              >
                {!environmentAvailable ? (
                  <p className="text-xs text-text-muted">Configure an environment encryption key on the server to manage variables here.</p>
                ) : service ? (
                  <p className="text-xs text-text-muted">The next deploy uses the app’s current environment.</p>
                ) : (
                  <EnvironmentEditor
                    drafts={envDrafts}
                    onChange={setEnvDrafts}
                    suggestions={detection?.envKeys}
                    suggestionSource={detection?.envFile}
                    disabled={busy || envSaved.current}
                  />
                )}
              </FormSection>
            </fieldset>

            {/* Advanced settings — the expert controls, summarised when closed */}
            <fieldset disabled={busy} className="min-w-0 rounded-xl border border-border-default bg-surface-base">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-5 py-4 text-left transition-colors hover:bg-surface-hover sm:px-6"
              >
                <SlidersHorizontal className="size-4 shrink-0 text-text-muted" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold tracking-tight text-text-primary">Build and runtime settings</span>
                  <span className="mt-0.5 block truncate text-xs text-text-muted">
                    {advancedOpen ? 'Root, builder, commands, port and automation' : advancedSummary.join(' · ') || 'Defaults'}
                  </span>
                </span>
                <ChevronRight
                  className={cn('size-4 shrink-0 text-text-faint motion-safe:transition-transform motion-safe:duration-150', advancedOpen && 'rotate-90')}
                  aria-hidden
                />
              </button>

              {advancedOpen ? (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  {kind === 'github' ? (
                    <>
                      <SettingRow
                        title="Root directory"
                        description="Folder containing your app. Empty for repo root."
                      >
                        <div className="relative max-w-sm">
                          <FolderTree className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
                          <Input
                            aria-label="Root directory"
                            value={directory}
                            onChange={(event) => setDirectory(event.target.value)}
                            placeholder="/"
                            spellCheck={false}
                            autoComplete="off"
                            className="h-9 pl-8 font-mono text-xs"
                          />
                        </div>
                        {detection?.workspaces.length ? (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <span className="text-xs text-text-muted">Apps in this repo:</span>
                            {detection.workspaces.map((workspace) => (
                              <button
                                key={workspace}
                                type="button"
                                aria-pressed={directory.trim() === workspace}
                                onClick={() => setDirectory(workspace)}
                                className={cn(
                                  'cursor-pointer rounded-md px-2 py-0.5 font-mono text-[0.6875rem] ring-1 ring-inset transition-colors',
                                  directory.trim() === workspace
                                    ? 'bg-surface-selected text-text-primary ring-border-brand'
                                    : 'text-text-secondary ring-border-default hover:bg-surface-hover',
                                )}
                              >
                                {workspace}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </SettingRow>

                      <SettingRow
                        title="Builder"
                        description="Auto uses your Dockerfile if present; otherwise Railpack."
                      >
                        <SegmentedControl label="Builder" value={builder} options={BUILDER_OPTIONS} onChange={setBuilder} />
                        {builder !== 'railpack' ? (
                          <div className="mt-3 max-w-sm">
                            <Field label="Dockerfile path" hint="Relative to the root directory.">
                              {(control) => (
                                <Input
                                  {...control}
                                  value={dockerfile}
                                  onChange={(event) => setDockerfile(event.target.value)}
                                  placeholder="Dockerfile"
                                  spellCheck={false}
                                  autoComplete="off"
                                  className="h-9 font-mono text-xs"
                                />
                              )}
                            </Field>
                          </div>
                        ) : null}
                        {effectiveBuilder === 'railpack' && environmentAvailable && !service ? (
                          <div className="mt-3 grid max-w-xl gap-3 sm:grid-cols-2">
                            <Field label="Install command" hint={detection?.packageManager ? `Default: ${detection.packageManager} install` : 'Leave empty to use the detected default.'}>
                              {(control) => (
                                <Input
                                  {...control}
                                  value={installCommand}
                                  onChange={(event) => setInstallCommand(event.target.value)}
                                  placeholder={detection?.packageManager ? `${detection.packageManager} install` : 'Detected automatically'}
                                  disabled={Boolean(service) || envSaved.current}
                                  spellCheck={false}
                                  autoComplete="off"
                                  className="h-9 font-mono text-xs"
                                />
                              )}
                            </Field>
                            <Field label="Build command" hint={detection?.buildCommand ? `Default: ${detection.buildCommand}` : 'Leave empty to use the detected default.'}>
                              {(control) => (
                                <Input
                                  {...control}
                                  value={buildCommand}
                                  onChange={(event) => setBuildCommand(event.target.value)}
                                  placeholder={detection?.buildCommand ?? 'Detected automatically'}
                                  disabled={Boolean(service) || envSaved.current}
                                  spellCheck={false}
                                  autoComplete="off"
                                  className="h-9 font-mono text-xs"
                                />
                              )}
                            </Field>
                          </div>
                        ) : null}
                      </SettingRow>
                    </>
                  ) : null}

                  <SettingRow
                    title="Start command"
                    description={kind === 'template' ? 'Required for templates: program and arguments.' : 'Runs directly, not through a shell.'}
                  >
                    <Field
                      label="Start command"
                      required={kind === 'template'}
                      error={parsedCommand.ok ? undefined : parsedCommand.error}
                      hint={
                        argv ? (
                          <span className="font-mono">Runs as {JSON.stringify(argv)}</span>
                        ) : detection?.startCommand ? (
                          `Detected: ${detection.startCommand}`
                        ) : kind === 'image' ? (
                          'Leave empty to use the container image’s default entrypoint and CMD.'
                        ) : (
                          'Leave empty to use the detected or image default.'
                        )
                      }
                    >
                      {(control) => (
                        <Input
                          {...control}
                          value={startCommand}
                          onChange={(event) => setStartCommand(event.target.value)}
                          placeholder={detection?.startCommand ?? (kind === 'template' ? './start --port 8080' : 'npm start')}
                          spellCheck={false}
                          autoComplete="off"
                          className="h-9 max-w-xl font-mono text-xs"
                        />
                      )}
                    </Field>
                  </SettingRow>

                  {mode !== 'worker' ? (
                    <SettingRow title="Port" description="Bound to 0.0.0.0.">
                      {canAutoPort ? (
                        <SegmentedControl
                          label="Port detection"
                          value={portMode}
                          options={[
                            { value: 'auto', label: 'Detect automatically' },
                            { value: 'manual', label: 'Set manually' },
                          ]}
                          onChange={setPortMode}
                        />
                      ) : null}
                      {!autoPort ? (
                        <div className={cn('max-w-[10rem]', canAutoPort && 'mt-3')}>
                          <Input
                            aria-label="Port number"
                            type="number"
                            min={1}
                            max={65535}
                            disabled={portLocked}
                            value={port}
                            onChange={(event) => setManualPort({ source: portSource, value: event.target.value })}
                            className="h-9 font-mono text-xs"
                          />
                        </div>
                      ) : null}
                      <p className="mt-2 text-xs text-text-muted" aria-live="polite">
                        {portLocked
                          ? 'Port is fixed for this existing service.'
                          : autoPort
                            ? suggestedPort
                              ? `Expected ${suggestedPort}; confirmed after the app starts.`
                              : kind === 'image'
                                ? 'Detected automatically after the container starts.'
                                : 'Detected after the app starts.'
                            : kind !== 'github'
                              ? 'Enter the port your app binds to.'
                              : checking
                                ? 'Inspecting the repository…'
                                : suggestedPort != null
                                  ? `Suggested ${suggestedPort} from ${suggestion?.kind === 'expose' ? 'Dockerfile EXPOSE' : suggestion?.kind === 'environment' ? 'the runtime default' : 'the start command'}.`
                                  : 'Enter the port your app listens on.'}
                      </p>
                    </SettingRow>
                  ) : null}

                  {mode === 'https' ? (
                    <SettingRow title="Health check path" description="Traffic switches once this responds.">
                      <Input
                        aria-label="Health check path"
                        value={readiness}
                        onChange={(event) => setReadiness(event.target.value)}
                        placeholder="/"
                        spellCheck={false}
                        autoComplete="off"
                        className="h-9 max-w-xs font-mono text-xs"
                      />
                    </SettingRow>
                  ) : null}

                  {kind === 'github' ? (
                    <SettingRow
                      title="Git automation"
                      description={automationAvailable ? 'Deploy and previews from Git.' : connected ? 'Unavailable for a fixed commit.' : 'Connect GitHub to deploy on push and preview pull requests.'}
                    >
                      <div className="space-y-3">
                        <label className="flex items-center justify-between gap-3">
                          <span className="min-w-0">
                            <span className="block text-sm text-text-primary">Deploy on every push</span>
                            <span className="block text-xs text-text-muted">
                              New commits to <code className="font-mono">{ref.trim() || 'main'}</code> deploy automatically.
                            </span>
                          </span>
                          <Switch checked={automationAvailable && autoDeploy} disabled={!automationAvailable} onCheckedChange={setAutoDeploy} />
                        </label>
                        <label className="flex items-center justify-between gap-3">
                          <span className="min-w-0">
                            <span className="block text-sm text-text-primary">Preview pull requests</span>
                            <span className="block text-xs text-text-muted">Each PR gets a temporary URL while open.</span>
                          </span>
                          <Switch checked={automationAvailable && prPreviews} disabled={!automationAvailable} onCheckedChange={setPrPreviews} />
                        </label>
                        <label className="flex items-center justify-between gap-3">
                          <span className="min-w-0">
                            <span className="block text-sm text-text-primary">Wait for GitHub checks</span>
                            <span className="block text-xs text-text-muted">Wait for GitHub checks before deploying. Failures skip the deploy.</span>
                          </span>
                          <Switch
                            checked={automationAvailable && waitForCi}
                            disabled={!automationAvailable}
                            onCheckedChange={setWaitForCi}
                            aria-label="Wait for GitHub checks"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-3">
                          <span className="min-w-0">
                            <span className="block text-sm text-text-primary">Cancel in-progress deployments</span>
                            <span className="block text-xs text-text-muted">A newer push cancels the one in progress.</span>
                          </span>
                          <Switch
                            checked={automationAvailable && cancelInProgress}
                            disabled={!automationAvailable}
                            onCheckedChange={setCancelInProgress}
                            aria-label="Cancel in-progress deploy on push"
                          />
                        </label>
                        <div className="grid gap-3 border-t border-border-subtle pt-3 sm:grid-cols-2">
                          <label className="block space-y-1">
                            <span className="block text-sm text-text-primary">Build path filters</span>
                            <Input
                              aria-label="Included build path filters"
                              value={buildPaths}
                              disabled={!automationAvailable}
                              onChange={(event) => setBuildPaths(event.target.value)}
                              placeholder="apps/web/**, packages/shared/**"
                              spellCheck={false}
                              autoComplete="off"
                              className="h-9 font-mono text-xs"
                            />
                            <span className="block text-xs text-text-muted">Comma-separated globs. Empty deploys every push.</span>
                          </label>
                          <label className="block space-y-1">
                            <span className="block text-sm text-text-primary">Ignored paths</span>
                            <Input
                              aria-label="Ignored build path filters"
                              value={ignoredPaths}
                              disabled={!automationAvailable}
                              onChange={(event) => setIgnoredPaths(event.target.value)}
                              placeholder="docs/**, README.md"
                              spellCheck={false}
                              autoComplete="off"
                              className="h-9 font-mono text-xs"
                            />
                            <span className="block text-xs text-text-muted">Skip deploys matching these globs.</span>
                          </label>
                        </div>
                      </div>
                    </SettingRow>
                  ) : null}
                </div>
              ) : null}
            </fieldset>

            {registry ? (
              <fieldset disabled={busy} className="min-w-0 rounded-xl border border-border-default bg-surface-base px-5 py-4 sm:px-6">
                <legend className="sr-only">Registry credentials</legend>
                <p className="text-sm font-semibold tracking-tight text-text-primary">
                  {kind === 'github' ? 'Build registry credentials' : 'Private registry credentials'}
                </p>
                <p className="mt-0.5 text-xs text-text-muted">
                  {kind === 'github'
                    ? `Built images go to ${registry}. Stored encrypted for this app.`
                    : `Only if ${registry} requires sign-in. Stored encrypted.`}
                </p>
                <div className="mt-3 grid max-w-xl gap-3 sm:grid-cols-2">
                  <Field label="Username">
                    {(control) => <Input {...control} autoComplete="off" value={registryUser} onChange={(event) => setRegistryUser(event.target.value)} className="h-9" />}
                  </Field>
                  <Field label="Password or token">
                    {(control) => (
                      <Input {...control} type="password" autoComplete="new-password" value={registryPassword} onChange={(event) => setRegistryPassword(event.target.value)} className="h-9" />
                    )}
                  </Field>
                </div>
              </fieldset>
            ) : null}
          </div>

          {/* Summary rail — cost and deploy stay visible; details stay one click away */}
          <aside aria-label="Deployment summary" className="space-y-3 lg:sticky lg:top-4">
            <div className="rounded-xl border border-border-default bg-surface-base">
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <h2 className="text-sm font-semibold text-text-primary">What happens next</h2>
                  <span
                    role="status"
                    className={cn('inline-flex items-center gap-1.5 text-xs font-medium', issues.length === 0 ? 'text-state-running' : 'text-tone-warning')}
                  >
                    <span aria-hidden className={cn('size-1.5 rounded-full', issues.length === 0 ? 'bg-state-running' : 'bg-warn-500')} />
                    {issues.length === 0 ? 'Ready to deploy' : `Check ${issues.join(', ')}`}
                  </span>
                </div>
                <button
                  type="button"
                  aria-expanded={summaryOpen}
                  aria-controls={summaryId}
                  onClick={() => setSummaryOpen((open) => !open)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
                >
                  {summaryOpen ? 'Hide details' : 'Show details'}
                  <ChevronDown
                    className={cn('size-3.5 motion-safe:transition-transform motion-safe:duration-150', summaryOpen && 'rotate-180')}
                    aria-hidden
                  />
                </button>
              </div>

              {summaryOpen ? (
                <div id={summaryId} className="border-t border-border-subtle">
                  <ol className="space-y-0 px-3.5 py-2.5">
                    {steps.map((step, index) => (
                      <li key={step.label} className="relative flex gap-2.5 pb-2.5 last:pb-0">
                        {index < steps.length - 1 ? <span aria-hidden className="absolute top-5 bottom-0 left-[0.625rem] w-px bg-border-default" /> : null}
                        <span aria-hidden className="relative flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-base ring-1 ring-border-default ring-inset">
                          <step.icon className="size-3 text-text-secondary" />
                        </span>
                        <span className="min-w-0">
                          <span className="block text-xs font-medium leading-tight text-text-primary">{step.label}</span>
                          <span className="mt-0.5 block text-[0.72rem] leading-snug break-words text-text-muted">{step.detail}</span>
                        </span>
                      </li>
                    ))}
                  </ol>

                  <dl className="space-y-1.5 border-t border-border-subtle px-3.5 py-2.5 text-xs">
                    {[
                      { label: 'App', value: service?.name ?? (name.trim() || '—'), mono: true },
                      ...(projectName ? [{ label: 'Project', value: projectName }] : []),
                      {
                        label: 'Machine',
                        value: selectedSize
                          ? `${selectedSize.name} · ${formatFullSizeSpec(selectedSize, effectiveDiskMib)}`
                          : `Template default${templateBaseSpec ? ` · ${templateBaseSpec}` : ''}${effectiveDiskMib !== undefined && effectiveDiskMib !== sizing.baseDiskMib ? ` · ${formatDiskMibLabel(effectiveDiskMib)} disk` : ''}`,
                      },
                      { label: 'Access', value: SERVICE_ACCESS[mode].label },
                      ...(!service ? [{ label: 'Environment', value: environment.length ? `${environment.length} ${environment.length === 1 ? 'variable' : 'variables'}` : 'None' }] : []),
                      ...(kind === 'github' ? [{ label: 'Updates', value: automationAvailable ? `${autoDeploy ? 'On every push' : 'Manual'}${prPreviews ? ' · PR previews' : ''}` : 'Manual' }] : []),
                    ].map((row) => (
                      <div key={row.label} className="flex items-baseline justify-between gap-3 leading-snug">
                        <dt className="shrink-0 text-text-muted">{row.label}</dt>
                        <dd className={cn('min-w-0 text-right text-text-primary [overflow-wrap:anywhere]', row.mono && 'font-mono')}>{row.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ) : null}

              {slots.deployAppCostSummary?.({
                cpuMilli: effectiveCpuMilli,
                memoryMib: effectiveMemoryMib,
                diskMib: effectiveDiskMib,
                isGitHub: kind === 'github',
              })}

              <div className="space-y-2 border-t border-border-subtle px-3.5 py-3">
                {error ? (
                  <Alert variant="danger" role="alert">
                    {error}
                    {!service && created.current ? <p className="mt-1">The app was created. Deploy again, or open it to review.</p> : null}
                  </Alert>
                ) : deployFailure ? (
                  <ErrorAlert failure={deployFailure}>
                    {!service && created.current ? 'The app was created. Deploy again, or open it to review.' : null}
                  </ErrorAlert>
                ) : null}
                <Button type="submit" variant="primary" size="md" className="w-full justify-center" loading={busy}>
                  {busy ? 'Deploying…' : 'Deploy'}
                </Button>
                {!service && created.current ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="w-full justify-center text-text-muted hover:text-text-primary"
                    disabled={busy}
                    onClick={() => onClose(created.current)}
                  >
                    Open app
                  </Button>
                ) : null}
              </div>
            </div>

            <DeployCodePanel input={snippetInput} />
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

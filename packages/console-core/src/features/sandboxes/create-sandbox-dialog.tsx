import {
  DEFAULT_LIMITS,
  VolumeMountListSchema,
  createRequestSchemas,
} from '@corevelos/contract'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'
import { ConsoleLink, useConsoleNavigate } from '../../runtime/console-link'
import {
  ArrowLeft,
  ChevronRight,
  Globe,
  Infinity as InfinityIcon,
  Lock,
  Shuffle,
  SlidersHorizontal,
  Timer,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { VolumeMountsField, type MountDraft } from './volume-mounts-field'
import { useActiveProject } from '../workspace/workspace-state'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError, isApiError } from '../../lib/api/errors'
import { useLimits, useTemplate, useTemplates } from '../../lib/api/core-hooks'
import { parseKeyValues } from '../../lib/key-values'
import {
  machineLifecycle,
  type MachineRestartPolicy,
  type MachineRunMode,
} from '../../lib/machine-lifecycle'
import { cn } from '../../lib/utils'
import {
  DEFAULT_VM_SIZE_ID,
  buildCreateSandboxPayload,
  buildDurationPresets,
  convertDurationUnit,
  describeLifetime,
  effectiveTierDiskMib,
  evaluateTemplateSizing,
  formatCompactDuration,
  formatDiskMibLabel,
  formatFullSizeSpec,
  formatTemplateBaseSpec,
  generateMachineName,
  getVmSize,
  initialDurationState,
  parseDurationToSeconds,
  resolveEffectiveDiskMib,
  resolveRootfsSizeForPayload,
  resolveSizeChoiceForTemplate,
  type DurationUnit,
  type VmSizeChoice,
} from '../../lib/vm-creation'
import { ChoiceCard, FormSection, SegmentedControl, SelectionDot, SettingRow } from './create-vm/form-primitives'
import { LaunchCodePanel } from './create-vm/launch-code-panel'
import { RootDiskPicker } from './create-vm/root-disk-picker'
import { SizePicker } from './create-vm/size-picker'
import { TemplateGallery, templateCardModel } from './create-vm/template-gallery'
import { TemplateIconTile } from '../templates/template-icons'

export interface CreateSandboxInitialPreset {
  id: string
  title?: string
  description?: string
  name?: string
  namePlaceholder?: string
  template?: string
  size?: VmSizeChoice
  runMode?: MachineRunMode
  timeoutSeconds?: string
  autoPause?: boolean
  publicExposure?: boolean
  probeKind?: 'none' | 'tcp' | 'http'
  probePort?: string
  probePath?: string
}

type ProbeKind = 'none' | 'tcp' | 'http'

const RESTART_OPTIONS: readonly {
  value: MachineRestartPolicy
  label: string
  summary: string
  detail: string
}[] = [
  {
    value: 'Never',
    label: 'Never',
    summary: 'Never restart',
    detail: 'If the machine stops or crashes, it stays stopped. Best for one-off jobs.',
  },
  {
    value: 'OnFailure',
    label: 'On failure',
    summary: 'Restart on failure',
    detail: 'Restarts automatically after a crash, but not after a clean exit.',
  },
  {
    value: 'Always',
    label: 'Always',
    summary: 'Always restart',
    detail: 'Keeps the machine running through crashes and exits. Best for apps and APIs.',
  },
]

const PROBE_OPTIONS: readonly { value: ProbeKind; label: string; detail: string }[] = [
  { value: 'none', label: 'Off', detail: 'No active health checking.' },
  { value: 'tcp', label: 'TCP port', detail: 'Healthy while a port inside the machine accepts connections.' },
  { value: 'http', label: 'HTTP', detail: 'Healthy while an HTTP endpoint answers with a 2xx status.' },
]

function pluralize(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`
}

/** Groups field-level errors into the topics the summary's readiness count speaks in. */
const ERROR_TOPIC: Readonly<Record<string, string>> = {
  timeoutSeconds: 'duration',
  envs: 'environment',
  probePort: 'health check',
  probePath: 'health check',
  volumeMounts: 'storage',
  rootfsSize: 'storage',
}

/**
 * Full-page workflow for creating a VM.
 *
 * Designed to be ready to launch on arrival (name, image and size are pre-filled),
 * organised around the four decisions a person actually makes, and to keep the
 * expert controls one click away under Advanced settings. Every field still maps
 * 1:1 to the `POST /api/v1/sandboxes` body, which the API panel shows as code.
 */
export function CreateSandboxView({
  onClose,
  projectId,
  projectName: suppliedProjectName,
  backLabel = 'Machines',
  initialPreset,
}: {
  onClose: () => void
  projectId?: string
  projectName?: string
  backLabel?: string
  initialPreset?: CreateSandboxInitialPreset
}) {
  const formId = useId()
  const ids = {
    name: useId(),
    template: useId(),
    size: useId(),
    lifetime: useId(),
    access: useId(),
    envs: useId(),
  }
  const navigate = useConsoleNavigate()
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const formRef = useRef<HTMLFormElement>(null)
  const { limits } = useLimits()
  const allowUnlimited = limits.allowUnlimitedSandboxTimeout !== false
  const hardMaxLifetimeSeconds = limits.hardMaxSandboxLifetimeSeconds ?? null
  const maxTimeoutSeconds =
    hardMaxLifetimeSeconds !== null && hardMaxLifetimeSeconds > 0
      ? Math.min(limits.maxSandboxTimeoutSeconds, hardMaxLifetimeSeconds)
      : limits.maxSandboxTimeoutSeconds
  const CreateSandboxBodySchema = useMemo(
    () =>
      createRequestSchemas({
        ...limits,
        maxSandboxTimeoutSeconds: maxTimeoutSeconds,
      }).CreateSandboxBodySchema,
    [limits, maxTimeoutSeconds],
  )
  const durationPresets = useMemo(
    () => buildDurationPresets(maxTimeoutSeconds),
    [maxTimeoutSeconds],
  )

  const defaultTimeoutSeconds = Math.min(
    limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds,
    maxTimeoutSeconds,
  )
  const initialPresetTimeoutSeconds =
    initialPreset?.timeoutSeconds !== undefined
      ? Math.min(Number(initialPreset.timeoutSeconds), maxTimeoutSeconds)
      : undefined
  const initialDuration = initialDurationState(
    initialPresetTimeoutSeconds !== undefined && Number.isFinite(initialPresetTimeoutSeconds) && initialPresetTimeoutSeconds > 0
      ? initialPresetTimeoutSeconds
      : defaultTimeoutSeconds,
  )

  const [name, setName] = useState(() => initialPreset?.name ?? generateMachineName())
  const [template, setTemplate] = useState(initialPreset?.template ?? '')
  const [sizeChoice, setSizeChoice] = useState<VmSizeChoice>(
    initialPreset?.size ?? DEFAULT_VM_SIZE_ID,
  )
  const [userChoseTemplateDefault, setUserChoseTemplateDefault] = useState(
    initialPreset?.size === 'template',
  )
  const [customDiskMib, setCustomDiskMib] = useState<number | undefined>(undefined)
  const [diskDraftError, setDiskDraftError] = useState<string | undefined>(undefined)
  const [durationDraft, setDurationDraft] = useState(initialDuration.value)
  const [durationUnit, setDurationUnit] = useState<DurationUnit>(initialDuration.unit)
  const [runMode, setRunMode] = useState<MachineRunMode | undefined>(initialPreset?.runMode)
  const [envsText, setEnvsText] = useState('')
  const [mounts, setMounts] = useState<readonly MountDraft[]>([])
  const [autoPause, setAutoPause] = useState(initialPreset?.autoPause ?? true)
  const [autoResume, setAutoResume] = useState(false)
  const [restartOverride, setRestartOverride] = useState<MachineRestartPolicy>()
  const [probeKind, setProbeKind] = useState<ProbeKind>(initialPreset?.probeKind ?? 'none')
  const [probePort, setProbePort] = useState(initialPreset?.probePort ?? '')
  const [probePath, setProbePath] = useState(initialPreset?.probePath ?? '')
  const [publicExposure, setPublicExposure] = useState(initialPreset?.publicExposure ?? false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})

  const active = useActiveProject()
  const templates = useTemplates({ kind: 'template' })
  const envs = parseKeyValues(envsText)
  const environmentCount = Object.keys(envs.values ?? {}).length
  const effectiveRunMode: MachineRunMode | undefined = !allowUnlimited ? 'timed' : runMode
  const { unlimited, restartPolicy } = machineLifecycle(effectiveRunMode, restartOverride)
  const creationProjectId = projectId ?? active.activeProjectId ?? undefined
  const projectName =
    suppliedProjectName ?? active.projects.find((project) => project.id === creationProjectId)?.name
  const livenessEnabled = restartPolicy !== 'Never' && probeKind !== 'none'

  const resolvedSeconds = parseDurationToSeconds(durationDraft, durationUnit)
  const effectiveTimeoutValue = resolvedSeconds ?? durationDraft.trim()

  const defaultTemplate = templates.data?.find((item) => item.isDefault)
  const matchedTemplate = template
    ? templates.data?.find((item) => item.templateId === template || item.aliases.includes(template))
    : defaultTemplate
  const rawCustomTemplateId = matchedTemplate ? null : template.trim() || null
  const [debouncedCustomTemplateId, setDebouncedCustomTemplateId] = useState<string | null>(rawCustomTemplateId)
  useEffect(() => {
    if (rawCustomTemplateId === null) {
      setDebouncedCustomTemplateId(null)
      return
    }
    const timer = window.setTimeout(() => setDebouncedCustomTemplateId(rawCustomTemplateId), 300)
    return () => window.clearTimeout(timer)
  }, [rawCustomTemplateId])
  const activeTemplateId = matchedTemplate?.templateId ?? debouncedCustomTemplateId
  const templateDetail = useTemplate(activeTemplateId, { enabled: activeTemplateId !== null })
  const sizing = useMemo(() => evaluateTemplateSizing(templateDetail.data), [templateDetail.data])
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
  const templateBaseSpec = formatTemplateBaseSpec(templateDetail.data)
  const templateCard = matchedTemplate
    ? templateCardModel(matchedTemplate, defaultTemplate?.templateId)
    : undefined
  const templateSummary = templateCard?.title ?? (template.trim() || 'Deployment default')

  const create = useAction('sandbox.create', {
    notifyErrors: false,
    onSuccess: (sandbox) => {
      onClose()
      void navigate({
        to: '/machines/$sandboxId',
        params: { sandboxId: sandbox.sandboxId },
        search: { tab: 'overview' },
      })
    },
  })

  // Parents remount this view per preset via `key`; this only covers an in-place
  // preset swap and deliberately skips the first render (and StrictMode replays).
  const resetCreate = create.reset
  const appliedPreset = useRef(initialPreset)
  useEffect(() => {
    if (appliedPreset.current === initialPreset) return
    appliedPreset.current = initialPreset
    const presetSecondsRaw =
      initialPreset?.timeoutSeconds !== undefined ? Number(initialPreset.timeoutSeconds) : defaultTimeoutSeconds
    const presetSeconds =
      Number.isFinite(presetSecondsRaw) && presetSecondsRaw > 0
        ? Math.min(presetSecondsRaw, maxTimeoutSeconds)
        : defaultTimeoutSeconds
    const nextDuration = initialDurationState(presetSeconds)
    setName(initialPreset?.name ?? generateMachineName())
    setTemplate(initialPreset?.template ?? '')
    setSizeChoice(initialPreset?.size ?? DEFAULT_VM_SIZE_ID)
    setUserChoseTemplateDefault(initialPreset?.size === 'template')
    setCustomDiskMib(undefined)
    setDiskDraftError(undefined)
    setDurationDraft(nextDuration.value)
    setDurationUnit(nextDuration.unit)
    setRunMode(initialPreset?.runMode)
    setAutoPause(initialPreset?.autoPause ?? true)
    setAutoResume(false)
    setPublicExposure(initialPreset?.publicExposure ?? false)
    setProbeKind(initialPreset?.probeKind ?? 'none')
    setProbePort(initialPreset?.probePort ?? '')
    setProbePath(initialPreset?.probePath ?? '')
    setRestartOverride(undefined)
    setEnvsText('')
    setMounts([])
    setAdvancedOpen(false)
    setErrors({})
    resetCreate()
  }, [initialPreset, resetCreate, defaultTimeoutSeconds, maxTimeoutSeconds])

  useEffect(() => {
    if (sizing.known && effectiveSizeChoice !== sizeChoice) {
      setSizeChoice(effectiveSizeChoice)
    }
  }, [sizing.known, effectiveSizeChoice, sizeChoice])

  // Only clamp when workspace limits tighten (e.g. after `/limits` loads with a lower
  // cap) — never hijack active typing when the user enters a custom duration.
  const prevMaxTimeoutRef = useRef(maxTimeoutSeconds)
  useEffect(() => {
    const prevMax = prevMaxTimeoutRef.current
    prevMaxTimeoutRef.current = maxTimeoutSeconds
    if (maxTimeoutSeconds < prevMax && resolvedSeconds !== undefined && resolvedSeconds > maxTimeoutSeconds) {
      const clamped = initialDurationState(maxTimeoutSeconds)
      setDurationDraft(clamped.value)
      setDurationUnit(clamped.unit)
    }
  }, [maxTimeoutSeconds, resolvedSeconds])

  function clearFieldError(...fields: string[]) {
    setErrors((previous) => {
      if (fields.every((field) => previous[field] === undefined)) return previous
      const next = { ...previous }
      for (const field of fields) delete next[field]
      return next
    })
  }

  const volumeMountsPayload = useMemo(
    () => mounts.map((mount) => ({ name: mount.name, path: mount.path.trim(), readOnly: mount.readOnly })),
    [mounts],
  )

  const liveCandidate = useMemo(
    () =>
      buildCreateSandboxPayload({
        name,
        template,
        sizeChoice: effectiveSizeChoice,
        rootfsSize: resolvedRootfsSize ?? null,
        unlimited,
        timeoutSeconds: effectiveTimeoutValue,
        projectId: creationProjectId,
        autoPause,
        autoResume,
        restartPolicy,
        probeKind,
        probePort,
        probePath,
        publicExposure,
        envs: envs.values,
        volumeMounts: volumeMountsPayload,
      }),
    [
      name,
      template,
      effectiveSizeChoice,
      resolvedRootfsSize,
      unlimited,
      effectiveTimeoutValue,
      creationProjectId,
      autoPause,
      autoResume,
      restartPolicy,
      probeKind,
      probePort,
      probePath,
      publicExposure,
      envs.values,
      volumeMountsPayload,
    ],
  )

  function handleSubmit() {
    if (create.isPending) return

    const parsedMounts = VolumeMountListSchema.safeParse(volumeMountsPayload)
    const fieldErrors: Record<string, string> = {}
    if (!name.trim()) fieldErrors.name = 'Give your machine a name.'
    if (name.trim().length > 128) fieldErrors.name = 'Use 128 characters or fewer.'
    if (diskDraftError !== undefined) fieldErrors.rootfsSize = diskDraftError
    if (envs.error !== undefined) fieldErrors.envs = envs.error
    if (livenessEnabled) {
      const trimmedPort = probePort.trim()
      const parsedPort = /^\d+$/.test(trimmedPort) ? Number(trimmedPort) : Number.NaN
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
        fieldErrors.probePort = 'Enter a whole port number between 1 and 65535.'
      }
      if (probeKind === 'http') {
        const trimmedPath = probePath.trim()
        if (trimmedPath !== '' && (!trimmedPath.startsWith('/') || /[\s\u0000-\u001f\u007f]/.test(trimmedPath))) {
          fieldErrors.probePath = 'Path must start with / and contain no spaces (for example, /health).'
        }
      }
    }
    if (unlimited && !allowUnlimited) {
      fieldErrors.timeoutSeconds = features.billing
        ? `Unlimited runtime requires paid credits. Choose up to ${formatCompactDuration(maxTimeoutSeconds)}.`
        : `Unlimited runtime is disabled by workspace policy. Choose up to ${formatCompactDuration(maxTimeoutSeconds)}.`
    } else if (!unlimited) {
      if (resolvedSeconds === undefined) {
        fieldErrors.timeoutSeconds = `Enter a whole number of ${durationUnit === 'min' ? 'minutes' : 'seconds'}.`
      } else if (resolvedSeconds > maxTimeoutSeconds) {
        fieldErrors.timeoutSeconds = `The longest allowed is ${formatCompactDuration(maxTimeoutSeconds)}.`
      }
    }
    if (!parsedMounts.success) {
      const issue = parsedMounts.error.issues[0]
      const index = issue?.path[0]
      const field = issue?.path[1]
      const message =
        field === 'name' && typeof index === 'number' && !volumeMountsPayload[index]?.name
          ? 'Select a volume.'
          : field === 'path' && typeof index === 'number' && !volumeMountsPayload[index]?.path
            ? 'Enter a mount path, such as /mnt/data.'
            : issue?.message ?? 'Check the volume mounts.'
      fieldErrors.volumeMounts =
        typeof index === 'number' ? `Mount ${index + 1}: ${message}` : message
    }

    const parsed = CreateSandboxBodySchema.safeParse(liveCandidate)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field =
          issue.path[0] === 'metadata'
            ? 'name'
            : issue.path[0] === 'livenessProbe' && issue.path[2] === 'path'
              ? 'probePath'
              : issue.path[0] === 'livenessProbe'
                ? 'probePort'
                : issue.path[0]
        if (typeof field === 'string' && fieldErrors[field] === undefined) {
          fieldErrors[field] = issue.message
        }
      }
    }

    if (fieldErrors.envs || fieldErrors.volumeMounts || fieldErrors.probePort || fieldErrors.probePath) {
      setAdvancedOpen(true)
    }
    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0) {
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      )
      return
    }

    create.mutate(liveCandidate)
  }

  const failure = create.isError ? describeError(create.error) : undefined
  const apiError = isApiError(create.error) ? create.error : undefined
  const capacityError = apiError?.code === 'cluster_at_capacity'
  const pending = create.isPending

  // Soft, live readiness so the summary can say "Ready" before anyone submits.
  const trimmedProbePort = probePort.trim()
  const parsedProbePort = /^\d+$/.test(trimmedProbePort) ? Number(trimmedProbePort) : Number.NaN
  const probePortInvalid = !Number.isInteger(parsedProbePort) || parsedProbePort < 1 || parsedProbePort > 65_535
  const trimmedProbePath = probePath.trim()
  const probePathInvalid =
    probeKind === 'http' &&
    trimmedProbePath !== '' &&
    (!trimmedProbePath.startsWith('/') || /[\s\u0000-\u001f\u007f]/.test(trimmedProbePath))
  const mountsInvalid =
    volumeMountsPayload.length > 0 && !VolumeMountListSchema.safeParse(volumeMountsPayload).success
  const liveIssues = [
    !name.trim() || name.trim().length > 128 ? 'name' : null,
    diskDraftError !== undefined || mountsInvalid ? 'storage' : null,
    (!unlimited && (resolvedSeconds === undefined || resolvedSeconds > maxTimeoutSeconds)) ||
    (unlimited && !allowUnlimited)
      ? 'duration'
      : null,
    envs.error !== undefined ? 'environment' : null,
    livenessEnabled && (probePortInvalid || probePathInvalid) ? 'health check' : null,
    ...Object.keys(errors).map((field) => ERROR_TOPIC[field] ?? field),
  ].filter((issue, index, list): issue is string => issue !== null && list.indexOf(issue) === index)

  const restartOption = RESTART_OPTIONS.find((item) => item.value === restartPolicy) ?? RESTART_OPTIONS[0]!
  const probeOption = PROBE_OPTIONS.find((item) => item.value === probeKind) ?? PROBE_OPTIONS[0]!
  const lifetimeText = describeLifetime({ unlimited, seconds: resolvedSeconds, autoPause, autoResume })
  const probeSummary = livenessEnabled
    ? `${probeKind === 'http' ? 'HTTP' : 'TCP'}${probePort.trim() ? ` :${probePort.trim()}` : ''}${probeKind === 'http' && probePath.trim() ? probePath.trim() : ''}`
    : undefined

  const rootDiskSummary =
    effectiveDiskMib !== undefined ? `${formatDiskMibLabel(effectiveDiskMib)} root disk` : 'Template disk'
  const summaryRows: readonly { label: string; value: string; mono?: boolean }[] = [
    { label: 'Name', value: name.trim() || '—', mono: true },
    ...(projectName ? [{ label: 'Project', value: projectName }] : []),
    { label: 'Lifetime', value: lifetimeText },
    { label: 'Access', value: publicExposure ? 'Public preview links' : 'Private, token required' },
    { label: 'Restarts', value: `${restartOption.summary}${probeSummary ? ` · ${probeSummary}` : ''}` },
    {
      label: 'Storage',
      value: mounts.length > 0 ? `${rootDiskSummary} + ${pluralize(mounts.length, 'volume')}` : rootDiskSummary,
    },
    ...(environmentCount > 0 ? [{ label: 'Environment', value: pluralize(environmentCount, 'variable') }] : []),
  ]

  const advancedErrors = ['envs', 'volumeMounts', 'probePort', 'probePath'].filter((field) => errors[field])
  const advancedSummary = [
    restartOption.summary,
    probeSummary ? `Health check ${probeSummary}` : null,
    environmentCount > 0 ? pluralize(environmentCount, 'variable') : null,
    mounts.length > 0 ? pluralize(mounts.length, 'volume') : null,
  ].filter((item): item is string => item !== null)

  const fixedTemplate = sizing.known && !sizing.supportsHotplug
  const sizeContext = selectedSize ? (
    sizing.known && sizing.supportedCount < 5 && !fixedTemplate ? (
      <span className="text-text-muted">
        Some sizes aren’t available for this template; hover one to see why.
      </span>
    ) : null
  ) : fixedTemplate && sizing.supportedCount === 0 ? (
    <>
      <span className="font-medium text-text-primary">
        Fixed size{templateBaseSpec ? ` · ${templateBaseSpec}` : ''}
      </span>
      <span className="text-text-muted">
        {' '}— this template always runs at the size it was built with. To offer other sizes, rebuild it with{' '}
        <code className="font-mono text-text-secondary">maxCpu</code> and{' '}
        <code className="font-mono text-text-secondary">maxMemory</code>.
      </span>
    </>
  ) : (
    <>
      <span className="font-medium text-text-primary">
        Template default{templateBaseSpec ? ` · ${templateBaseSpec}` : ''}
      </span>
      <span className="text-text-muted"> — uses the CPU and memory built into the template.</span>
    </>
  )

  return (
    <PageShell>
      <PageHeader className="py-3.5">
        <div className="min-w-0">
          <button
            type="button"
            disabled={pending}
            onClick={onClose}
            className="mb-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary disabled:opacity-50"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>{backLabel}</span>
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <h1>{initialPreset?.title ?? 'Create a VM'}</h1>
            {projectName ? <Badge variant="outline">{projectName}</Badge> : null}
          </div>
          <p className="mt-0.5 text-xs text-text-muted">
            {initialPreset?.description ??
              'An isolated microVM, ready in seconds. Everything is pre-filled — create it now or adjust anything below.'}
          </p>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-6xl">
        <form
          id={formId}
          ref={formRef}
          noValidate
          aria-label="Create a VM"
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start xl:gap-6"
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            if (event.metaKey || event.ctrlKey) {
              event.preventDefault()
              handleSubmit()
              return
            }
            // A stray Enter in a text field should never launch infrastructure.
            if (event.target instanceof HTMLInputElement) event.preventDefault()
          }}
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          <div className="min-w-0 space-y-4">
            <fieldset
              disabled={pending}
              className="min-w-0 divide-y divide-border-subtle rounded-xl border border-border-default bg-surface-base"
            >
              {/* Name — pre-filled so the form is valid on arrival */}
              <div className="px-5 py-4 sm:px-6">
                <Field id={ids.name} label="Name" required error={errors.name} className="max-w-md">
                  {(control) => (
                    <div className="flex items-center gap-2">
                      <Input
                        {...control}
                        name="machine-name"
                        value={name}
                        onChange={(event) => {
                          setName(event.target.value)
                          clearFieldError('name')
                        }}
                        maxLength={128}
                        placeholder={initialPreset?.namePlaceholder ?? 'production-api'}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        className="h-9 font-mono text-[0.8125rem]"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="shrink-0"
                        aria-label="Suggest another name"
                        title="Suggest another name"
                        onClick={() => {
                          setName(generateMachineName())
                          clearFieldError('name')
                        }}
                      >
                        <Shuffle className="size-4" aria-hidden />
                      </Button>
                    </div>
                  )}
                </Field>
              </div>

              <FormSection
                step={1}
                labelledBy={ids.template}
                title="What should it run?"
                description="Pick a ready-made environment. You can install anything else once it’s running."
              >
                <TemplateGallery
                  value={template}
                  disabled={pending}
                  onChange={(next) => {
                    setTemplate(next)
                    setUserChoseTemplateDefault(false)
                    setCustomDiskMib(undefined)
                    setDiskDraftError(undefined)
                    clearFieldError('template', 'cpu', 'memory', 'rootfsSize')
                  }}
                  error={errors.template}
                />
              </FormSection>

              <FormSection
                step={2}
                labelledBy={ids.size}
                title="How much power does it need?"
                description="CPU, memory, and root disk reserved for this machine."
                action={
                  sizing.known && sizing.supportsHotplug && effectiveSizeChoice !== 'template' ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSizeChoice('template')
                        setUserChoseTemplateDefault(true)
                        setCustomDiskMib(undefined)
                        clearFieldError('cpu', 'memory', 'rootfsSize')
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
                  disabled={pending}
                  onChange={(id) => {
                    setSizeChoice(id)
                    setUserChoseTemplateDefault(false)
                    setCustomDiskMib(undefined)
                    clearFieldError('cpu', 'memory', 'rootfsSize')
                  }}
                />
                <RootDiskPicker
                  effectiveDiskMib={effectiveDiskMib}
                  sizeDefaultDiskMib={sizeDefaultDiskMib}
                  sizeName={selectedSize?.name}
                  baseDiskMib={sizing.baseDiskMib}
                  isCustom={isCustomDisk}
                  disabled={pending}
                  error={errors.rootfsSize}
                  note={
                    features.billing
                      ? 'Thin-provisioned NVMe root disk — billed only on actual space used. Files persist across pauses; attach a persistent volume under Advanced settings to keep data after deletion.'
                      : 'Thin-provisioned root disk. Files persist across pauses; attach a persistent volume under Advanced settings to keep data after deletion.'
                  }
                  onChange={(diskMib) => {
                    setCustomDiskMib(diskMib)
                    clearFieldError('rootfsSize')
                  }}
                  onDraftErrorChange={(draftError) => {
                    setDiskDraftError(draftError)
                    if (draftError === undefined) clearFieldError('rootfsSize')
                  }}
                />
                {sizeContext ? (
                  <p
                    key={`${effectiveSizeChoice}:${activeTemplateId ?? 'default'}`}
                    className="mt-3 text-xs leading-relaxed motion-safe:animate-[velos-status-in_150ms_ease-out]"
                  >
                    {sizeContext}
                  </p>
                ) : null}
                {errors.cpu || errors.memory ? (
                  <p role="alert" className="mt-2 text-xs text-state-error">
                    {errors.cpu ?? errors.memory}
                  </p>
                ) : null}
              </FormSection>

              <FormSection
                step={3}
                labelledBy={ids.lifetime}
                title="How long should it run?"
                description="Machines that stop on their own never keep running forgotten."
              >
                <div role="radiogroup" aria-label="VM duration mode" className="grid gap-2.5 sm:grid-cols-2">
                  <ChoiceCard
                    name={`${formId}-lifetime`}
                    value="always-on"
                    checked={unlimited}
                    disabled={!allowUnlimited}
                    tooltip={
                      !allowUnlimited
                        ? features.billing
                          ? `Your current plan limits machines to ${formatCompactDuration(maxTimeoutSeconds)}. Add credits in Billing for unlimited uptime.`
                          : `Unlimited uptime is disabled by this deployment's lifetime policy (maximum ${formatCompactDuration(maxTimeoutSeconds)}).`
                        : undefined
                    }
                    badge={!allowUnlimited ? <Badge variant="outline">{features.billing ? 'Paid plans' : 'Disabled'}</Badge> : undefined}
                    onSelect={() => {
                      if (!allowUnlimited) return
                      setRunMode('always-on')
                      clearFieldError('timeoutSeconds')
                    }}
                    icon={InfinityIcon}
                    title="Keep running"
                    description={
                      !allowUnlimited
                        ? features.billing
                          ? `Requires paid credits. Your current plan caps machines at ${formatCompactDuration(maxTimeoutSeconds)}.`
                          : `Disabled by policy. Machines are capped at ${formatCompactDuration(maxTimeoutSeconds)}.`
                        : 'Runs until you stop or delete it. Best for apps and long-lived work.'
                    }
                  />
                  <ChoiceCard
                    name={`${formId}-lifetime`}
                    value="timed"
                    checked={!unlimited}
                    onSelect={() => {
                      setRunMode('timed')
                      clearFieldError('timeoutSeconds')
                    }}
                    icon={Timer}
                    title="Stop automatically"
                    description="Stops after a set time. Best for experiments, agents and jobs."
                  />
                </div>

                {!allowUnlimited ? (
                  <p className="mt-2.5 text-xs leading-relaxed text-text-muted">
                    {features.billing ? (
                      <>
                        Your current plan limits VM runtime to{' '}
                        <span className="font-medium text-text-secondary">{formatCompactDuration(maxTimeoutSeconds)}</span>{' '}
                        from creation.{' '}
                        <ConsoleLink to="/billing" className="text-text-link underline underline-offset-2 hover:text-text-primary">
                          Add credits in Billing
                        </ConsoleLink>{' '}
                        to unlock always-on machines.
                      </>
                    ) : (
                      <>
                        Workspace policy limits VM runtime to{' '}
                        <span className="font-medium text-text-secondary">{formatCompactDuration(maxTimeoutSeconds)}</span>{' '}
                        from creation.
                      </>
                    )}
                  </p>
                ) : null}

                {!unlimited ? (
                  <div className="mt-3 space-y-4 rounded-lg bg-surface-sunken/60 p-4 ring-1 ring-border-subtle ring-inset motion-safe:animate-[velos-status-in_150ms_ease-out]">
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-text-secondary">Stop after</p>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick duration presets">
                          {durationPresets.map((preset) => {
                            const matched = resolvedSeconds === preset.seconds
                            return (
                              <button
                                key={preset.seconds}
                                type="button"
                                aria-pressed={matched}
                                onClick={() => {
                                  const next = initialDurationState(preset.seconds)
                                  setDurationDraft(next.value)
                                  setDurationUnit(next.unit)
                                  clearFieldError('timeoutSeconds')
                                }}
                                className={cn(
                                  'h-8 min-w-11 cursor-pointer rounded-md px-2.5 text-xs font-medium tabular-nums ring-1 ring-inset transition-colors',
                                  matched
                                    ? 'bg-surface-selected text-text-primary ring-border-brand'
                                    : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                                )}
                              >
                                {preset.label}
                              </button>
                            )
                          })}
                        </div>
                        <span className="text-xs text-text-faint">or</span>
                        <div
                          className={cn(
                            'inline-flex h-8 items-center rounded-md border bg-surface-control transition-colors',
                            errors.timeoutSeconds
                              ? 'border-danger-500'
                              : 'border-control-border hover:border-control-border-hover',
                          )}
                        >
                          <input
                            type="text"
                            name="timeout-duration"
                            inputMode="numeric"
                            aria-label="Custom runtime duration"
                            aria-invalid={errors.timeoutSeconds ? true : undefined}
                            aria-describedby={`${formId}-duration-hint`}
                            value={durationDraft}
                            onChange={(event) => {
                              setDurationDraft(event.target.value.replace(/[^\d]/g, ''))
                              clearFieldError('timeoutSeconds')
                            }}
                            placeholder="10"
                            className="h-full w-14 bg-transparent px-2 text-right font-mono text-xs tabular-nums text-text-primary placeholder:text-text-faint focus:outline-none"
                          />
                          <span className="h-4 w-px bg-border-subtle" aria-hidden />
                          <button
                            type="button"
                            onClick={() => {
                              const nextUnit: DurationUnit = durationUnit === 'min' ? 'sec' : 'min'
                              setDurationDraft((current) => convertDurationUnit(current, durationUnit, nextUnit))
                              setDurationUnit(nextUnit)
                              clearFieldError('timeoutSeconds')
                            }}
                            aria-label={`Unit: ${durationUnit === 'min' ? 'minutes' : 'seconds'}. Switch unit.`}
                            title="Switch between minutes and seconds"
                            className="h-full cursor-pointer rounded-r-[5px] px-2 text-xs font-medium text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary"
                          >
                            {durationUnit}
                          </button>
                        </div>
                        <span id={`${formId}-duration-hint`} data-numeric className="text-xs text-text-faint">
                          Up to {formatCompactDuration(maxTimeoutSeconds)}
                        </span>
                      </div>
                      {errors.timeoutSeconds ? (
                        <p role="alert" className="text-xs text-state-error">{errors.timeoutSeconds}</p>
                      ) : null}
                    </div>

                    <div className="space-y-2">
                      <p className="text-xs font-medium text-text-secondary">When time is up</p>
                      <div role="radiogroup" aria-label="When time is up" className="grid gap-2 sm:grid-cols-2">
                        {(
                          [
                            {
                              value: true,
                              title: 'Pause it',
                              detail: 'Keeps files and memory so you can resume where you left off.',
                            },
                            {
                              value: false,
                              title: 'Delete it',
                              detail: 'Removes the machine and frees every resource.',
                            },
                          ] as const
                        ).map((option) => {
                          const checked = autoPause === option.value
                          return (
                            <label
                              key={String(option.value)}
                              className={cn(
                                'group flex cursor-pointer items-start gap-2.5 rounded-md px-3 py-2.5 ring-1 ring-inset transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus-ring',
                                checked
                                  ? 'bg-surface-selected ring-border-brand'
                                  : 'bg-surface-base ring-border-subtle hover:bg-surface-hover',
                              )}
                            >
                              <input
                                type="radio"
                                name={`${formId}-expiry`}
                                checked={checked}
                                onChange={() => {
                                  setAutoPause(option.value)
                                  if (!option.value) setAutoResume(false)
                                }}
                                className="sr-only"
                              />
                              <span className="mt-px">
                                <SelectionDot selected={checked} />
                              </span>
                              <span className="min-w-0">
                                <span className="block text-sm font-medium text-text-primary">{option.title}</span>
                                <span className="mt-0.5 block text-xs leading-relaxed text-text-muted">{option.detail}</span>
                              </span>
                            </label>
                          )
                        })}
                      </div>
                      {autoPause ? (
                        <div className="flex items-center justify-between gap-3 pt-1">
                          <label htmlFor={`${formId}-auto-resume`} className="min-w-0 cursor-pointer">
                            <span className="block text-sm text-text-primary">Wake up on visit</span>
                            <span className="block text-xs text-text-muted">
                              Resume automatically when someone opens one of its preview links.
                            </span>
                          </label>
                          <Switch
                            id={`${formId}-auto-resume`}
                            checked={autoResume}
                            onCheckedChange={setAutoResume}
                          />
                        </div>
                      ) : null}
                      {errors.autoPause || errors.autoResume ? (
                        <p role="alert" className="text-xs text-state-error">{errors.autoPause ?? errors.autoResume}</p>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </FormSection>

              <FormSection
                step={4}
                labelledBy={ids.access}
                title="Who can reach it?"
                description="Controls who can open preview links to ports on this machine."
              >
                <div role="radiogroup" aria-label="Preview access" className="grid gap-2.5 sm:grid-cols-2">
                  <ChoiceCard
                    name={`${formId}-access`}
                    value="restricted"
                    checked={!publicExposure}
                    onSelect={() => setPublicExposure(false)}
                    icon={Lock}
                    title="Private"
                    badge={<Badge variant="brand">Recommended</Badge>}
                    description="Preview links require an access token, so only people you share it with can open them."
                  />
                  <ChoiceCard
                    name={`${formId}-access`}
                    value="public"
                    checked={publicExposure}
                    onSelect={() => setPublicExposure(true)}
                    icon={Globe}
                    title="Public"
                    description="Anyone with a preview link can open exposed ports. Use for demos and public apps."
                  />
                </div>
              </FormSection>
            </fieldset>

            {/* Advanced settings — expert controls, one click away */}
            <fieldset
              disabled={pending}
              className="min-w-0 rounded-xl border border-border-default bg-surface-base"
            >
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-5 py-4 text-left transition-colors hover:bg-surface-hover sm:px-6"
              >
                <SlidersHorizontal className="size-4 shrink-0 text-text-muted" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold tracking-tight text-text-primary">Advanced settings</span>
                    {advancedErrors.length > 0 ? (
                      <Badge variant="error">{pluralize(advancedErrors.length, 'issue')}</Badge>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-text-muted">
                    {advancedOpen
                      ? 'Environment variables, storage, restarts and health checks'
                      : advancedSummary.join(' · ')}
                  </span>
                </span>
                <ChevronRight
                  className={cn(
                    'size-4 shrink-0 text-text-faint motion-safe:transition-transform motion-safe:duration-150',
                    advancedOpen && 'rotate-90',
                  )}
                  aria-hidden
                />
              </button>

              {advancedOpen ? (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  <SettingRow
                    title="Environment variables"
                    htmlFor={ids.envs}
                    description={
                      <>
                        Available to commands in the machine. Paste a <span className="font-mono">.env</span> file;
                        one <span className="font-mono">KEY=value</span> per line.
                      </>
                    }
                  >
                    <Textarea
                      id={ids.envs}
                      name="envs"
                      value={envsText}
                      aria-invalid={errors.envs ? true : undefined}
                      aria-describedby={errors.envs ? `${ids.envs}-error` : undefined}
                      onChange={(event) => {
                        setEnvsText(event.target.value)
                        clearFieldError('envs')
                      }}
                      rows={4}
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      autoComplete="off"
                      placeholder={'NODE_ENV=production\nLOG_LEVEL=info'}
                      className="min-h-24 bg-surface-sunken font-mono text-xs leading-relaxed"
                    />
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
                      {errors.envs ? (
                        <p id={`${ids.envs}-error`} role="alert" className="text-state-error">{errors.envs}</p>
                      ) : (
                        <p className="text-text-muted">
                          {environmentCount > 0
                            ? `${pluralize(environmentCount, 'variable')} · values are hidden from the API code preview`
                            : 'Lines starting with # are ignored.'}
                        </p>
                      )}
                      {envsText.trim() ? (
                        <button
                          type="button"
                          onClick={() => {
                            setEnvsText('')
                            clearFieldError('envs')
                          }}
                          className="shrink-0 cursor-pointer rounded-sm px-1.5 py-0.5 text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary"
                        >
                          Clear
                        </button>
                      ) : null}
                    </div>
                  </SettingRow>

                  <SettingRow
                    title="Persistent storage"
                    description="Machine disks are temporary. Attach a volume to keep files after the machine is deleted."
                  >
                    <VolumeMountsField
                      mounts={mounts}
                      onChange={(next) => {
                        setMounts(next)
                        clearFieldError('volumeMounts')
                      }}
                      error={errors.volumeMounts}
                    />
                  </SettingRow>

                  <SettingRow title="Restart policy" description="What happens if the machine’s main process stops.">
                    <SegmentedControl
                      label="Restart policy"
                      value={restartPolicy}
                      options={RESTART_OPTIONS}
                      onChange={(value) => {
                        setRestartOverride(value)
                        if (value === 'Never') clearFieldError('probePort', 'probePath')
                      }}
                    />
                    <p className="mt-2 text-xs leading-relaxed text-text-muted">{restartOption.detail}</p>
                  </SettingRow>

                  <SettingRow
                    title="Health check"
                    description="Restart the machine automatically when it stops responding."
                  >
                    {restartPolicy === 'Never' ? (
                      <p className="text-xs leading-relaxed text-text-muted">
                        Health checks need a restart policy of <span className="text-text-secondary">On failure</span> or{' '}
                        <span className="text-text-secondary">Always</span>.
                      </p>
                    ) : (
                      <>
                        <SegmentedControl
                          label="Health check"
                          value={probeKind}
                          options={PROBE_OPTIONS}
                          onChange={(value) => {
                            setProbeKind(value)
                            clearFieldError('probePort', 'probePath')
                          }}
                        />
                        <p className="mt-2 text-xs leading-relaxed text-text-muted">{probeOption.detail}</p>
                        {livenessEnabled ? (
                          <div className="mt-3 grid max-w-md gap-3 sm:grid-cols-[7rem_minmax(0,1fr)]">
                            <Field label="Port" error={errors.probePort} required>
                              {(control) => (
                                <Input
                                  {...control}
                                  name="probe-port"
                                  inputMode="numeric"
                                  value={probePort}
                                  onChange={(event) => {
                                    setProbePort(event.target.value)
                                    clearFieldError('probePort')
                                  }}
                                  placeholder="8080"
                                  className="font-mono text-xs"
                                />
                              )}
                            </Field>
                            {probeKind === 'http' ? (
                              <Field label="Path" error={errors.probePath}>
                                {(control) => (
                                  <Input
                                    {...control}
                                    name="probe-path"
                                    value={probePath}
                                    onChange={(event) => {
                                      setProbePath(event.target.value)
                                      clearFieldError('probePath')
                                    }}
                                    placeholder="/health"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="font-mono text-xs"
                                  />
                                )}
                              </Field>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    )}
                  </SettingRow>
                </div>
              ) : null}
            </fieldset>
          </div>

          {/* Summary rail — what will be created, and the one button that does it */}
          <aside aria-label="Launch summary" className="space-y-4 lg:sticky lg:top-4">
            <div className="rounded-xl border border-border-default bg-secondary-bg">
              <div className="border-b border-border-subtle p-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-text-primary">Summary</h2>
                  <span
                    role="status"
                    className={cn(
                      'inline-flex items-center gap-1.5 text-xs font-medium',
                      liveIssues.length === 0 ? 'text-state-running' : 'text-tone-warning',
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        'size-1.5 rounded-full',
                        liveIssues.length === 0 ? 'bg-state-running' : 'bg-warn-500',
                      )}
                    />
                    {liveIssues.length === 0 ? 'Ready to create' : `${pluralize(liveIssues.length, 'item')} to fix`}
                  </span>
                </div>

                <div className="mt-3 flex items-center gap-3">
                  <TemplateIconTile
                    id={templateCard?.iconId ?? 'image'}
                    size="md"
                    tone={templateCard?.tag === 'Snapshot' ? 'snapshot' : 'image'}
                  />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-text-primary" title={templateSummary}>
                      {templateSummary}
                    </p>
                    <p data-numeric className="truncate text-xs text-text-muted">
                      {selectedSize
                        ? `${selectedSize.name} · ${formatFullSizeSpec(selectedSize, effectiveDiskMib)}`
                        : `Template default${templateBaseSpec ? ` · ${templateBaseSpec}` : ''}`}
                    </p>
                  </div>
                </div>
              </div>

              <dl className="divide-y divide-border-subtle px-4 text-xs">
                {summaryRows.map(({ label, value, mono }) => (
                  <div key={label} className="flex items-start justify-between gap-3 py-2.5">
                    <dt className="shrink-0 text-text-muted">{label}</dt>
                    <dd
                      className={cn(
                        'min-w-0 text-right text-text-primary [overflow-wrap:anywhere]',
                        mono && 'font-mono',
                      )}
                    >
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>

              {slots.createVmCostSummary?.({
                cpuMilli: effectiveCpuMilli,
                memoryMib: effectiveMemoryMib,
                diskMib: effectiveDiskMib,
                unlimited,
                timeoutSeconds: resolvedSeconds,
              })}

              <div className="space-y-3 border-t border-border-subtle p-4">
                {failure ? (
                  <ErrorAlert failure={failure} />
                ) : errors.projectId ? (
                  <Alert variant="danger" role="alert">{errors.projectId}</Alert>
                ) : null}

                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full justify-center"
                  loading={pending}
                >
                  {pending
                    ? 'Creating…'
                    : capacityError &&
                        !(
                          apiError?.details &&
                          typeof apiError.details === 'object' &&
                          'reason' in apiError.details &&
                          apiError.details.reason === 'template_too_large'
                        )
                      ? 'Retry'
                      : 'Create VM'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-center"
                  disabled={pending}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <p className="text-xs leading-relaxed text-text-muted">
                  Access, restart policy and health check are fixed once the VM boots.
                </p>
              </div>
            </div>

            <LaunchCodePanel payload={liveCandidate} />
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

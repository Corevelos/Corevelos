import {
  DEFAULT_LIMITS,
  VolumeMountListSchema,
  createRequestSchemas,
} from '@corevelos/contract'
import { useConsoleNavigate } from '../../runtime/console-link'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Clock,
  Code2,
  Cpu,
  Globe,
  HardDrive,
  HeartPulse,
  Infinity as InfinityIcon,
  Info,
  Lock,
  PauseCircle,
  Play,
  RotateCw,
  Shuffle,
  Terminal,
  Zap,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Field, Label } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Kbd } from '../../components/ui/kbd'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { TemplatePicker } from './template-picker'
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
import { templateName } from '../../lib/templates'
import { cn } from '../../lib/utils'
import {
  DEFAULT_VM_SIZE_ID,
  VM_SIZES,
  buildCreateSandboxPayload,
  buildDurationPresets,
  convertDurationUnit,
  evaluateTemplateSizing,
  formatCompactDuration,
  formatTemplateBaseSpec,
  generateMachineName,
  getVmSize,
  initialDurationState,
  parseDurationToSeconds,
  redactSandboxPayloadForPreview,
  resolveSizeChoiceForTemplate,
  type DurationUnit,
  type VmSizeChoice,
} from '../../lib/vm-creation'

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

const RESTART_OPTIONS: readonly {
  value: MachineRestartPolicy
  label: string
  detail: string
}[] = [
  {
    value: 'Always',
    label: 'Always restart',
    detail: 'Best for continuous apps & APIs',
  },
  {
    value: 'OnFailure',
    label: 'Restart on failure',
    detail: 'Recover automatically after crashes',
  },
  {
    value: 'Never',
    label: 'Never restart',
    detail: 'Run once for jobs & short sessions',
  },
]

const PROBE_OPTIONS: readonly {
  value: 'none' | 'tcp' | 'http'
  label: string
  detail: string
}[] = [
  {
    value: 'none',
    label: 'No health check',
    detail: 'Skip active liveness probing',
  },
  {
    value: 'tcp',
    label: 'TCP port check',
    detail: 'Verify a guest port accepts connections',
  },
  {
    value: 'http',
    label: 'HTTP GET probe',
    detail: 'Poll an HTTP endpoint for 2xx responses',
  },
]

function ComputeCapacityBars({
  level,
  active,
}: {
  level: number
  active: boolean
}) {
  return (
    <div className="flex items-center gap-1" aria-hidden>
      {[1, 2, 3, 4, 5].map((step) => {
        const lit = step <= level
        return (
          <span
            key={step}
            className={cn(
              'h-1 flex-1 rounded-full transition-colors duration-150',
              lit
                ? active
                  ? 'bg-primary'
                  : 'bg-text-muted/35 group-hover:bg-tone-brand/70'
                : 'bg-border-subtle',
            )}
          />
        )
      })}
    </div>
  )
}

/**
 * Dedicated full-page workflow for creating a VM microVM.
 *
 * Mirrors DeployApplicationView and DeployCatalogView so every item inside `+ Create new`
 * opens an expansive, structured workspace rather than a nested scrolling modal.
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
  const navigate = useConsoleNavigate()
  const formRef = useRef<HTMLFormElement>(null)
  const { limits } = useLimits()
  const CreateSandboxBodySchema = useMemo(
    () => createRequestSchemas(limits).CreateSandboxBodySchema,
    [limits],
  )
  const durationPresets = useMemo(
    () => buildDurationPresets(limits.maxSandboxTimeoutSeconds),
    [limits.maxSandboxTimeoutSeconds],
  )

  const initialDuration = initialDurationState(
    initialPreset?.timeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds,
  )

  const [name, setName] = useState(initialPreset?.name ?? '')
  const [template, setTemplate] = useState(initialPreset?.template ?? '')
  const [sizeChoice, setSizeChoice] = useState<VmSizeChoice>(
    initialPreset?.size ?? DEFAULT_VM_SIZE_ID,
  )
  const [userChoseTemplateDefault, setUserChoseTemplateDefault] = useState(
    initialPreset?.size === 'template',
  )
  const [durationDraft, setDurationDraft] = useState(initialDuration.value)
  const [durationUnit, setDurationUnit] = useState<DurationUnit>(initialDuration.unit)
  const [runMode, setRunMode] = useState<MachineRunMode | undefined>(initialPreset?.runMode)
  const [envsText, setEnvsText] = useState('')
  const [mounts, setMounts] = useState<readonly MountDraft[]>([])
  const [autoPause, setAutoPause] = useState(initialPreset?.autoPause ?? true)
  const [autoResume, setAutoResume] = useState(false)
  const [restartOverride, setRestartOverride] = useState<MachineRestartPolicy>()
  const [probeKind, setProbeKind] = useState<'none' | 'tcp' | 'http'>(
    initialPreset?.probeKind ?? 'none',
  )
  const [probePort, setProbePort] = useState(initialPreset?.probePort ?? '')
  const [probePath, setProbePath] = useState(initialPreset?.probePath ?? '')
  const [publicExposure, setPublicExposure] = useState(initialPreset?.publicExposure ?? false)
  const [envOpen, setEnvOpen] = useState(false)
  const [volumesOpen, setVolumesOpen] = useState(false)
  const [payloadOpen, setPayloadOpen] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})

  const active = useActiveProject()
  const templates = useTemplates({ kind: 'template' })
  const envs = parseKeyValues(envsText)
  const environmentCount = Object.keys(envs.values ?? {}).length
  const { unlimited, restartPolicy } = machineLifecycle(runMode, restartOverride)
  const creationProjectId = projectId ?? active.activeProjectId ?? undefined
  const projectName =
    suppliedProjectName ?? active.projects.find((project) => project.id === creationProjectId)?.name
  const livenessEnabled = restartPolicy !== 'Never' && probeKind !== 'none'

  const resolvedSeconds = parseDurationToSeconds(durationDraft, durationUnit)
  const effectiveTimeoutValue = resolvedSeconds ?? durationDraft.trim()

  const matchedTemplate = template
    ? templates.data?.find(
        (item) => item.templateId === template || item.aliases.includes(template),
      )
    : templates.data?.find((item) => item.isDefault)
  const activeTemplateId = matchedTemplate?.templateId ?? (template.trim() || null)
  const templateDetail = useTemplate(activeTemplateId, { enabled: activeTemplateId !== null })
  const sizing = useMemo(
    () => evaluateTemplateSizing(templateDetail.data),
    [templateDetail.data],
  )
  const effectiveSizeChoice = resolveSizeChoiceForTemplate(sizeChoice, sizing, {
    userChoseTemplateDefault,
  })
  const selectedSize =
    effectiveSizeChoice === 'template' ? undefined : getVmSize(effectiveSizeChoice)
  const templateBaseSpec = formatTemplateBaseSpec(templateDetail.data)

  const templateSummary = template
    ? matchedTemplate
      ? templateName(matchedTemplate)
      : template
    : matchedTemplate
      ? `${templateName(matchedTemplate)} (default)`
      : 'Base template (default)'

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

  const resetCreate = create.reset
  useEffect(() => {
    const nextDuration = initialDurationState(
      initialPreset?.timeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds,
    )
    setName(initialPreset?.name ?? '')
    setTemplate(initialPreset?.template ?? '')
    setSizeChoice(initialPreset?.size ?? DEFAULT_VM_SIZE_ID)
    setUserChoseTemplateDefault(initialPreset?.size === 'template')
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
    setEnvOpen(false)
    setVolumesOpen(false)
    setErrors({})
    resetCreate()
  }, [initialPreset, resetCreate])

  useEffect(() => {
    if (sizing.known && effectiveSizeChoice !== sizeChoice) {
      setSizeChoice(effectiveSizeChoice)
    }
  }, [sizing.known, effectiveSizeChoice, sizeChoice])

  function clearFieldError(field: string) {
    setErrors((previous) => {
      if (previous[field] === undefined) return previous
      const next = { ...previous }
      delete next[field]
      return next
    })
  }

  const volumeMountsPayload = useMemo(
    () =>
      mounts.map((mount) => ({
        name: mount.name,
        path: mount.path,
        readOnly: mount.readOnly,
      })),
    [mounts],
  )

  const liveCandidate = useMemo(
    () =>
      buildCreateSandboxPayload({
        name,
        template,
        sizeChoice: effectiveSizeChoice,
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

  const previewJson = useMemo(
    () => JSON.stringify(redactSandboxPayloadForPreview(liveCandidate), null, 2),
    [liveCandidate],
  )

  function handleSubmit() {
    if (create.isPending) return

    const parsedMounts = VolumeMountListSchema.safeParse(volumeMountsPayload)
    const fieldErrors: Record<string, string> = {}
    if (!name.trim()) fieldErrors.name = 'Give your machine a name.'
    if (name.trim().length > 128) fieldErrors.name = 'Use 128 characters or fewer.'
    if (envs.error !== undefined) fieldErrors.envs = envs.error
    if (!unlimited) {
      if (resolvedSeconds === undefined) {
        fieldErrors.timeoutSeconds = `Enter a whole number of ${durationUnit === 'min' ? 'minutes' : 'seconds'}.`
      } else if (resolvedSeconds > limits.maxSandboxTimeoutSeconds) {
        fieldErrors.timeoutSeconds = `Maximum duration is ${formatCompactDuration(limits.maxSandboxTimeoutSeconds)} (${limits.maxSandboxTimeoutSeconds}s).`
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

    if (fieldErrors.envs) setEnvOpen(true)
    if (fieldErrors.volumeMounts) setVolumesOpen(true)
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
  const formError = errors.projectId

  const durationSummaryText = unlimited
    ? 'Always on'
    : resolvedSeconds !== undefined
      ? formatCompactDuration(resolvedSeconds)
      : 'Custom'

  const restartSummaryLabel =
    RESTART_OPTIONS.find((item) => item.value === restartPolicy)?.label ?? restartPolicy
  const probeSummaryLabel =
    PROBE_OPTIONS.find((item) => item.value === probeKind)?.label ?? 'No health check'

  return (
    <PageShell>
      <PageHeader className="py-3">
        <div className="min-w-0">
          <button
            type="button"
            disabled={create.isPending}
            onClick={onClose}
            className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary disabled:opacity-50"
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
              'Choose an image, pick a compute size, and launch an isolated microVM in seconds.'}
          </p>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-6xl">
        <form
          id={formId}
          ref={formRef}
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_18.5rem] lg:items-start"
          onKeyDown={(event) => {
            if (
              (event.metaKey || event.ctrlKey) &&
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              handleSubmit()
            }
          }}
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          <div className="min-w-0 space-y-4">
            {/* 1. Identity, Base Template & 5-Box VM Compute Selector */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Identity &amp; Image</h2>
                <span className="text-xs text-text-faint">Name, base template &amp; VM size</span>
              </div>

              <fieldset disabled={create.isPending} className="space-y-4 p-4">
                {/* Machine name + Base template */}
                <div className="grid gap-3.5 sm:grid-cols-2 sm:items-start">
                  <div className="relative min-w-0">
                    <button
                      type="button"
                      onClick={() => {
                        setName(generateMachineName())
                        clearFieldError('name')
                      }}
                      className="absolute -top-0.5 right-0 inline-flex cursor-pointer items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-secondary-bg-hover hover:text-text-primary disabled:pointer-events-none disabled:opacity-50"
                      aria-label="Generate random machine name"
                    >
                      <Shuffle className="size-3" aria-hidden />
                      Generate
                    </button>
                    <Field label="Machine name" required error={errors.name}>
                      {(control) => (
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
                          enterKeyHint="next"
                        />
                      )}
                    </Field>
                  </div>

                  <TemplatePicker
                    value={template}
                    onChange={(next) => {
                      setTemplate(next)
                      setUserChoseTemplateDefault(false)
                      clearFieldError('template')
                    }}
                    error={errors.template}
                  />
                </div>

                {/* 5-Box VM Size Selector directly below Name & Base Template */}
                <fieldset className="space-y-2.5 border-t border-border-subtle pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <legend className="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                      <Cpu className="size-3.5 text-text-muted" aria-hidden />
                      <span>Machine size</span>
                    </legend>
                    <div className="flex flex-wrap items-center gap-2">
                      {sizing.known && !sizing.supportsHotplug ? (
                        <Badge variant="outline" size="sm">
                          Fixed{templateBaseSpec ? ` · ${templateBaseSpec}` : ' template'}
                        </Badge>
                      ) : effectiveSizeChoice === 'template' ? (
                        <Badge variant="outline" size="sm">
                          Inherits template spec
                        </Badge>
                      ) : (
                        <>
                          {sizing.known && sizing.supportsHotplug ? (
                            <span className="text-[11px] text-text-faint">
                              Dynamic resize · {sizing.supportedCount}/{VM_SIZES.length} tiers
                            </span>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => {
                              setSizeChoice('template')
                              setUserChoseTemplateDefault(true)
                              clearFieldError('cpu')
                              clearFieldError('memory')
                            }}
                            className="cursor-pointer rounded-sm px-1.5 py-0.5 text-[11px] text-text-faint transition-colors hover:bg-secondary-bg-hover hover:text-text-secondary"
                          >
                            Use template default
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-5">
                    {VM_SIZES.map((tier) => {
                      const tierStatus = sizing.tiers[tier.id]
                      const unsupported = !tierStatus.supported
                      const selected = effectiveSizeChoice === tier.id && !unsupported
                      return (
                        <label
                          key={tier.id}
                          data-vm-size-card
                          data-unavailable={unsupported ? 'true' : undefined}
                          title={tierStatus.reason}
                          className={cn(
                            'group relative flex flex-col overflow-hidden rounded-lg border px-3 py-2.5 select-none',
                            'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus-ring',
                            unsupported
                              ? 'cursor-not-allowed border-border-subtle/70 bg-surface-sunken/35 opacity-50'
                              : selected
                                ? 'cursor-pointer border-border-brand bg-surface-selected has-disabled:cursor-not-allowed has-disabled:opacity-60'
                                : 'cursor-pointer border-border-default/80 bg-secondary-bg/45 hover:border-border-strong hover:bg-secondary-bg-hover has-disabled:cursor-not-allowed has-disabled:opacity-60',
                          )}
                        >
                          <input
                            type="radio"
                            name="vm-size"
                            value={tier.id}
                            checked={selected}
                            disabled={unsupported}
                            onChange={() => {
                              setSizeChoice(tier.id)
                              setUserChoseTemplateDefault(false)
                              clearFieldError('cpu')
                              clearFieldError('memory')
                            }}
                            className="sr-only"
                          />

                          {/* Top selection hairline (compositor-only scaleX, zero layout shift) */}
                          <span
                            aria-hidden
                            className={cn(
                              'pointer-events-none absolute inset-x-0 top-0 h-0.5 origin-left bg-primary motion-safe:transition-[transform,opacity] motion-safe:duration-200 motion-safe:ease-out',
                              selected ? 'scale-x-100 opacity-100' : 'scale-x-0 opacity-0',
                            )}
                          />

                          {/* Header: Size emblem + non-color check indicator */}
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex items-center gap-1.5">
                              <span className="text-base font-semibold tracking-tight text-text-primary">
                                {tier.label}
                              </span>
                              {tierStatus.isBaseline && sizing.supportsHotplug ? (
                                <span className="rounded-xs bg-surface-hover px-1 py-0.5 text-[10px] font-medium text-text-muted">
                                  Base
                                </span>
                              ) : null}
                            </span>
                            <span
                              aria-hidden
                              className={cn(
                                'flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-150',
                                unsupported
                                  ? 'border-border-subtle bg-transparent'
                                  : selected
                                    ? 'border-primary bg-primary text-text-on-brand'
                                    : 'border-border-strong bg-transparent group-hover:border-text-muted',
                              )}
                            >
                              <Check
                                className={cn(
                                  'size-2.5 stroke-[3] motion-safe:transition-[transform,opacity] motion-safe:duration-150',
                                  selected ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
                                )}
                              />
                            </span>
                          </div>

                          {/* Visual 5-segment hardware scale bar */}
                          <div className="mt-2">
                            <ComputeCapacityBars level={tier.level} active={selected} />
                          </div>

                          {/* Exact VM resource specification */}
                          <span
                            data-numeric
                            className={cn(
                              'mt-2.5 flex flex-wrap items-baseline gap-x-1 text-[11.5px] font-medium leading-snug',
                              unsupported
                                ? 'text-text-muted'
                                : selected
                                  ? 'text-text-primary'
                                  : 'text-text-secondary',
                            )}
                          >
                            <span className="whitespace-nowrap">{tier.vcpu} vCPU</span>
                            <span className="text-text-faint">/</span>
                            <span className="whitespace-nowrap">{tier.ramGb} GB RAM</span>
                          </span>

                          {/* Plain-English workload cue or unavailability reason */}
                          <span
                            className={cn(
                              'mt-1 text-[11px] leading-tight',
                              selected ? 'text-text-secondary' : 'text-text-faint',
                            )}
                          >
                            {unsupported && tierStatus.shortReason
                              ? tierStatus.shortReason
                              : tier.tagline}
                          </span>
                        </label>
                      )
                    })}
                  </div>

                  {/* Contextual readout bar speaking to both non-technical & engineering users */}
                  <div
                    key={`${effectiveSizeChoice}:${activeTemplateId ?? 'default'}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-secondary-bg/60 px-3 py-2 text-xs motion-safe:animate-[velos-status-in_150ms_ease-out]"
                  >
                    {selectedSize ? (
                      <>
                        <p className="min-w-0 text-text-secondary">
                          <span className="font-medium text-text-primary">
                            {selectedSize.label} ({selectedSize.spec})
                          </span>
                          <span className="text-text-muted"> — {selectedSize.description}</span>
                        </p>
                        <span
                          data-numeric
                          className="shrink-0 font-mono text-[11px] text-text-faint"
                        >
                          {selectedSize.cpuMilli.toLocaleString()} mCPU ·{' '}
                          {selectedSize.memoryMib.toLocaleString()} MiB
                        </span>
                      </>
                    ) : sizing.known && !sizing.supportsHotplug && sizing.supportedCount === 0 ? (
                      <p className="text-text-muted">
                        <span className="font-medium text-text-primary">
                          Template default{templateBaseSpec ? ` (${templateBaseSpec})` : ''}
                        </span>{' '}
                        — This template was built with fixed resources (no hotplug ceilings). Rebuild
                        with <code className="font-mono text-text-secondary">maxCpu</code> and{' '}
                        <code className="font-mono text-text-secondary">maxMemory</code> to enable
                        S–XXL sizing.
                      </p>
                    ) : (
                      <p className="text-text-muted">
                        <span className="font-medium text-text-primary">
                          Template default{templateBaseSpec ? ` (${templateBaseSpec})` : ''}
                        </span>{' '}
                        — Uses the exact CPU and memory baked into the selected base template.
                      </p>
                    )}
                  </div>

                  {errors.cpu || errors.memory ? (
                    <p role="alert" className="text-xs text-state-error">
                      {errors.cpu ?? errors.memory}
                    </p>
                  ) : null}
                </fieldset>
              </fieldset>
            </section>

            {/* 2. Runtime & Lifecycle — space-optimized duration bar + policy grid */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Runtime &amp; Lifecycle</h2>
                <span className="text-xs text-text-faint">Duration, recovery &amp; previews</span>
              </div>

              <fieldset disabled={create.isPending} className="space-y-3.5 p-4">
                {/* Space-optimized single-row duration & run-mode bar */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-secondary-bg/45 p-2">
                    {/* Compact segmented run-mode control */}
                    <div
                      role="radiogroup"
                      aria-label="VM duration mode"
                      className="inline-flex shrink-0 items-center rounded-md border border-border-subtle bg-surface-sunken p-0.5"
                    >
                      {(
                        [
                          { value: 'always-on', label: 'Always on', Icon: InfinityIcon },
                          { value: 'timed', label: 'Timed', Icon: Clock },
                        ] as const
                      ).map(({ value, label, Icon }) => {
                        const activeMode = (unlimited ? 'always-on' : 'timed') === value
                        return (
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={activeMode}
                            onClick={() => {
                              setRunMode(value)
                              clearFieldError('timeoutSeconds')
                            }}
                            className={cn(
                              'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-sm px-2.5 text-xs font-medium transition-colors',
                              activeMode
                                ? 'bg-surface-selected text-text-primary'
                                : 'text-text-muted hover:bg-secondary-bg-hover hover:text-text-primary',
                            )}
                          >
                            <Icon
                              className={cn(
                                'size-3.5 shrink-0',
                                activeMode ? 'text-tone-brand' : 'text-text-muted',
                              )}
                              aria-hidden
                            />
                            <span>{label}</span>
                          </button>
                        )
                      })}
                    </div>

                    {unlimited ? (
                      <p className="min-w-0 flex-1 px-1 text-xs text-text-muted">
                        Stays running with no expiry until you pause or delete it.
                      </p>
                    ) : (
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 motion-safe:animate-[velos-status-in_150ms_ease-out]">
                        <span
                          className="hidden h-5 w-px shrink-0 bg-border-subtle sm:block"
                          aria-hidden
                        />

                        {/* Quick duration chips */}
                        <div
                          className="flex flex-wrap items-center gap-1"
                          role="group"
                          aria-label="Quick duration presets"
                        >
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
                                  'h-7 cursor-pointer rounded-md border px-2 text-xs font-medium tabular-nums transition-colors',
                                  matched
                                    ? 'border-border-brand bg-surface-selected text-text-primary'
                                    : 'border-border-subtle bg-transparent text-text-secondary hover:border-border-default hover:bg-secondary-bg-hover hover:text-text-primary',
                                )}
                              >
                                {preset.label}
                              </button>
                            )
                          })}
                        </div>

                        {/* Single-border custom duration input + min/sec unit toggle */}
                        <div className="ml-auto flex items-center gap-2">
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
                              value={durationDraft}
                              onChange={(event) => {
                                const cleaned = event.target.value.replace(/[^\d]/g, '')
                                setDurationDraft(cleaned)
                                clearFieldError('timeoutSeconds')
                              }}
                              placeholder="10"
                              className="h-full w-14 bg-transparent px-2 text-right font-mono text-xs tabular-nums text-text-primary placeholder:text-text-faint focus:outline-none"
                            />
                            <span className="h-4 w-px bg-border-subtle" aria-hidden />
                            <button
                              type="button"
                              onClick={() => {
                                const nextUnit: DurationUnit =
                                  durationUnit === 'min' ? 'sec' : 'min'
                                setDurationDraft((current) =>
                                  convertDurationUnit(current, durationUnit, nextUnit),
                                )
                                setDurationUnit(nextUnit)
                                clearFieldError('timeoutSeconds')
                              }}
                              aria-label={`Duration unit: ${durationUnit === 'min' ? 'minutes' : 'seconds'}. Click to switch.`}
                              title="Switch between minutes and seconds"
                              className="h-full cursor-pointer rounded-r-[5px] px-2 text-xs font-medium text-text-muted transition-colors hover:bg-secondary-bg-hover hover:text-text-primary"
                            >
                              {durationUnit}
                            </button>
                          </div>
                          <span
                            data-numeric
                            className="hidden text-[11px] whitespace-nowrap text-text-faint xl:inline"
                          >
                            max {formatCompactDuration(limits.maxSandboxTimeoutSeconds)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  {errors.timeoutSeconds ? (
                    <p role="alert" className="px-1 text-xs text-state-error">
                      {errors.timeoutSeconds}
                    </p>
                  ) : null}
                </div>

                {/* Compact 3-column lifecycle & exposure toggles */}
                <div className="grid gap-2 sm:grid-cols-3">
                  <div
                    className={cn(
                      'flex items-start justify-between gap-2.5 rounded-md border border-border-subtle px-3 py-2.5 transition-colors hover:bg-secondary-bg-hover/60',
                      unlimited && 'opacity-80',
                    )}
                  >
                    <div className="min-w-0">
                      <Label htmlFor="auto-pause" className="text-text-primary">
                        <PauseCircle className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                        Pause on expiry
                      </Label>
                      <p id="auto-pause-hint" className="mt-1 text-[11px] leading-snug text-text-muted">
                        {unlimited
                          ? 'Applies if a timeout is added later.'
                          : autoPause
                            ? 'Keep RAM & disk when timed out.'
                            : 'Delete VM when timeout expires.'}
                      </p>
                    </div>
                    <Switch
                      id="auto-pause"
                      checked={autoPause}
                      aria-describedby="auto-pause-hint"
                      aria-invalid={errors.autoPause ? true : undefined}
                      onCheckedChange={(next) => {
                        setAutoPause(next)
                        if (!next) setAutoResume(false)
                      }}
                    />
                  </div>

                  <div
                    className={cn(
                      'flex items-start justify-between gap-2.5 rounded-md border border-border-subtle px-3 py-2.5 transition-colors',
                      autoPause ? 'hover:bg-secondary-bg-hover/60' : 'opacity-55',
                    )}
                  >
                    <div className="min-w-0">
                      <Label htmlFor="auto-resume" className="text-text-primary">
                        <Zap className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                        Auto-resume
                      </Label>
                      <p id="auto-resume-hint" className="mt-1 text-[11px] leading-snug text-text-muted">
                        {autoPause
                          ? 'Wake paused VM on preview traffic.'
                          : 'Turn on Pause on expiry first.'}
                      </p>
                    </div>
                    <Switch
                      id="auto-resume"
                      checked={autoResume}
                      disabled={!autoPause}
                      onCheckedChange={setAutoResume}
                      aria-describedby="auto-resume-hint"
                      aria-invalid={errors.autoResume ? true : undefined}
                    />
                  </div>

                  <div className="flex items-start justify-between gap-2.5 rounded-md border border-border-subtle px-3 py-2.5 transition-colors hover:bg-secondary-bg-hover/60">
                    <div className="min-w-0">
                      <Label htmlFor="public-exposure" className="text-text-primary">
                        {publicExposure ? (
                          <Globe className="size-3.5 shrink-0 text-tone-brand" aria-hidden />
                        ) : (
                          <Lock className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                        )}
                        Public previews
                      </Label>
                      <p
                        id="public-exposure-hint"
                        className="mt-1 text-[11px] leading-snug text-text-muted"
                      >
                        {publicExposure
                          ? 'Open ports reachable via public links.'
                          : 'Gated behind your traffic token.'}
                      </p>
                    </div>
                    <Switch
                      id="public-exposure"
                      checked={publicExposure}
                      onCheckedChange={setPublicExposure}
                      aria-describedby="public-exposure-hint"
                    />
                  </div>
                </div>

                {errors.autoPause || errors.autoResume ? (
                  <p role="alert" className="text-xs text-state-error">
                    {errors.autoPause ?? errors.autoResume}
                  </p>
                ) : null}

                {/* Recovery & Liveness Check (Radix Selects) */}
                <div className="grid gap-3 border-t border-border-subtle pt-3.5 sm:grid-cols-2">
                  <Field
                    label={
                      <span className="inline-flex items-center gap-1.5">
                        <RotateCw className="size-3 text-text-muted" aria-hidden />
                        Restart policy
                      </span>
                    }
                  >
                    {(control) => (
                      <Select
                        value={restartPolicy}
                        onValueChange={(value) =>
                          setRestartOverride(value as MachineRestartPolicy)
                        }
                      >
                        <SelectTrigger
                          id={control.id}
                          aria-describedby={control['aria-describedby']}
                          aria-invalid={control['aria-invalid']}
                          className="h-9 cursor-pointer text-sm hover:bg-secondary-bg-hover data-[state=open]:bg-secondary-bg-hover"
                        >
                          <SelectValue>{restartSummaryLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectContent className="bg-secondary-bg">
                          {RESTART_OPTIONS.map((option) => (
                            <SelectItem
                              key={option.value}
                              value={option.value}
                              className="data-highlighted:bg-secondary-bg-hover"
                            >
                              <span className="flex flex-col">
                                <span className="text-xs font-medium text-text-primary">
                                  {option.label}
                                </span>
                                <span className="text-[11px] text-text-faint">{option.detail}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>

                  {restartPolicy !== 'Never' ? (
                    <Field
                      label={
                        <span className="inline-flex items-center gap-1.5">
                          <HeartPulse className="size-3 text-text-muted" aria-hidden />
                          Health check (liveness probe)
                        </span>
                      }
                    >
                      {(control) => (
                        <Select
                          value={probeKind}
                          onValueChange={(value) => {
                            setProbeKind(value as typeof probeKind)
                            clearFieldError('probePort')
                            clearFieldError('probePath')
                          }}
                        >
                          <SelectTrigger
                            id={control.id}
                            aria-describedby={control['aria-describedby']}
                            aria-invalid={control['aria-invalid']}
                            className="h-9 cursor-pointer text-sm hover:bg-secondary-bg-hover data-[state=open]:bg-secondary-bg-hover"
                          >
                            <SelectValue>{probeSummaryLabel}</SelectValue>
                          </SelectTrigger>
                          <SelectContent className="bg-secondary-bg">
                            {PROBE_OPTIONS.map((option) => (
                              <SelectItem
                                key={option.value}
                                value={option.value}
                                className="data-highlighted:bg-secondary-bg-hover"
                              >
                                <span className="flex flex-col">
                                  <span className="text-xs font-medium text-text-primary">
                                    {option.label}
                                  </span>
                                  <span className="text-[11px] text-text-faint">
                                    {option.detail}
                                  </span>
                                </span>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </Field>
                  ) : null}
                </div>

                {livenessEnabled ? (
                  <div className="grid gap-3.5 rounded-md border border-border-subtle bg-secondary-bg/40 p-3 sm:grid-cols-2 motion-safe:animate-[velos-status-in_150ms_ease-out]">
                    <Field label="Guest port" error={errors.probePort} required>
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
                        />
                      )}
                    </Field>
                    {probeKind === 'http' ? (
                      <Field label="HTTP path" error={errors.probePath}>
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
                          />
                        )}
                      </Field>
                    ) : null}
                  </div>
                ) : null}
              </fieldset>
            </section>

            {/* 3. Environment & Persistent Storage — progressive disclosure */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">
                  Environment &amp; Persistent Storage
                </h2>
                <span className="text-xs text-text-faint">Optional variables &amp; volumes</span>
              </div>

              <fieldset disabled={create.isPending} className="divide-y divide-border-subtle">
                {/* Environment variables disclosure */}
                <details
                  data-vm-disclosure
                  open={envOpen}
                  onToggle={(event) => {
                    const next = event.currentTarget.open
                    if (next !== envOpen) setEnvOpen(next)
                  }}
                  className="group"
                >
                  <summary
                    onClick={(event) => {
                      event.preventDefault()
                      setEnvOpen((open) => !open)
                    }}
                    className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-secondary-bg-hover select-none"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ChevronRight
                        className={cn(
                          'size-3.5 shrink-0 text-text-muted motion-safe:transition-transform motion-safe:duration-150',
                          envOpen && 'rotate-90',
                        )}
                        aria-hidden
                      />
                      <Terminal className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                      <span className="text-xs font-medium text-text-primary">
                        Environment variables
                      </span>
                      <span className="hidden truncate text-xs text-text-faint sm:inline">
                        — Export KEY=value pairs into guest commands
                      </span>
                    </span>
                    <span className="shrink-0">
                      {errors.envs ? (
                        <Badge variant="error" size="sm">
                          Check format
                        </Badge>
                      ) : environmentCount > 0 ? (
                        <Badge variant="brand" size="sm">
                          {environmentCount} {environmentCount === 1 ? 'var' : 'vars'}
                        </Badge>
                      ) : (
                        <span className="text-xs text-text-faint">Optional</span>
                      )}
                    </span>
                  </summary>

                  <div className="relative border-t border-border-subtle/70 px-4 py-3.5">
                    {envsText.trim() ? (
                      <button
                        type="button"
                        onClick={() => {
                          setEnvsText('')
                          clearFieldError('envs')
                        }}
                        className="absolute top-3 right-4 cursor-pointer rounded-sm px-1.5 py-0.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-secondary-bg-hover hover:text-text-primary disabled:pointer-events-none disabled:opacity-50"
                      >
                        Clear
                      </button>
                    ) : null}
                    <Field
                      label="KEY=value pairs"
                      hint="One KEY=value per line. Paste a .env block directly; lines starting with # are ignored."
                      error={errors.envs}
                    >
                      {(control) => (
                        <Textarea
                          {...control}
                          name="envs"
                          value={envsText}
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
                          className="min-h-20 bg-surface-sunken text-xs leading-relaxed"
                        />
                      )}
                    </Field>
                  </div>
                </details>

                {/* Persistent volumes disclosure */}
                <details
                  data-vm-disclosure
                  open={volumesOpen}
                  onToggle={(event) => {
                    const next = event.currentTarget.open
                    if (next !== volumesOpen) setVolumesOpen(next)
                  }}
                  className="group"
                >
                  <summary
                    onClick={(event) => {
                      event.preventDefault()
                      setVolumesOpen((open) => !open)
                    }}
                    className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-secondary-bg-hover select-none"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ChevronRight
                        className={cn(
                          'size-3.5 shrink-0 text-text-muted motion-safe:transition-transform motion-safe:duration-150',
                          volumesOpen && 'rotate-90',
                        )}
                        aria-hidden
                      />
                      <HardDrive className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                      <span className="text-xs font-medium text-text-primary">
                        Persistent volumes
                      </span>
                      <span className="hidden truncate text-xs text-text-faint sm:inline">
                        — Keep files across restarts and deletion
                      </span>
                    </span>
                    <span className="shrink-0">
                      {errors.volumeMounts ? (
                        <Badge variant="error" size="sm">
                          Check mounts
                        </Badge>
                      ) : mounts.length > 0 ? (
                        <Badge variant="brand" size="sm">
                          {mounts.length} {mounts.length === 1 ? 'mount' : 'mounts'}
                        </Badge>
                      ) : (
                        <span className="text-xs text-text-faint">Ephemeral only</span>
                      )}
                    </span>
                  </summary>

                  <div className="border-t border-border-subtle/70 px-4 py-3.5">
                    <VolumeMountsField
                      mounts={mounts}
                      onChange={(next) => {
                        setMounts(next)
                        clearFieldError('volumeMounts')
                      }}
                      error={errors.volumeMounts}
                    />
                  </div>
                </details>
              </fieldset>
            </section>
          </div>

          {/* Right sticky VM Summary column — selective documented dark secondary-bg */}
          <aside className="lg:sticky lg:top-4">
            <div className="rounded-lg border border-border-default bg-secondary-bg p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-text-primary">VM summary</h2>
                  <p className="mt-0.5 text-xs text-text-muted">Live launch configuration</p>
                </div>
                {selectedSize ? (
                  <Badge variant="brand" size="sm">
                    {selectedSize.label}
                  </Badge>
                ) : (
                  <Badge variant="outline" size="sm">
                    Default
                  </Badge>
                )}
              </div>

              {/* Mini compute hardware card inside summary */}
              <div className="mt-3 rounded-md border border-border-subtle bg-surface-base/75 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-text-primary">
                    {selectedSize
                      ? `${selectedSize.label} · ${selectedSize.spec}`
                      : templateBaseSpec ?? 'Template default'}
                  </span>
                  <span className="text-[11px] text-text-faint">
                    {selectedSize ? selectedSize.tagline : 'Template default'}
                  </span>
                </div>
                <div className="mt-2">
                  <ComputeCapacityBars
                    level={selectedSize?.level ?? 1}
                    active={selectedSize !== undefined}
                  />
                </div>
              </div>

              <dl className="mt-3 divide-y divide-border-subtle text-xs">
                {projectName ? (
                  <div className="flex items-center justify-between gap-2 py-2 first:pt-0">
                    <dt className="text-text-faint">Project</dt>
                    <dd className="font-medium text-text-primary">{projectName}</dd>
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-2 py-2 first:pt-0">
                  <dt className="text-text-faint">Name</dt>
                  <dd
                    className={cn(
                      'truncate font-medium',
                      name.trim() ? 'text-text-primary' : 'text-text-faint',
                    )}
                  >
                    {name.trim() || initialPreset?.namePlaceholder || 'Unset'}
                  </dd>
                </div>
                <div className="flex items-start justify-between gap-2 py-2">
                  <dt className="text-text-faint">Template</dt>
                  <dd className="min-w-0 break-all text-right font-mono text-text-secondary">
                    {templateSummary}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Duration</dt>
                  <dd data-numeric className="text-text-secondary">
                    {durationSummaryText}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Recovery</dt>
                  <dd className="text-right text-text-secondary">
                    {restartSummaryLabel}
                    {livenessEnabled && probePort.trim()
                      ? ` · ${probeKind.toUpperCase()} :${probePort.trim()}`
                      : ''}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">On expiry</dt>
                  <dd className="text-text-secondary">
                    {unlimited
                      ? 'No expiry'
                      : autoPause
                        ? autoResume
                          ? 'Pause + auto-resume'
                          : 'Pause & keep RAM'
                        : 'Delete VM'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Previews</dt>
                  <dd className="text-text-secondary">
                    {publicExposure ? 'Public URLs' : 'Token-gated'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Environment</dt>
                  <dd className="text-text-secondary">
                    {environmentCount === 0
                      ? 'None'
                      : `${environmentCount} ${environmentCount === 1 ? 'var' : 'vars'}`}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2 last:pb-0">
                  <dt className="text-text-faint">Volumes</dt>
                  <dd className="text-text-secondary">
                    {mounts.length === 0
                      ? 'Ephemeral only'
                      : `${mounts.length} ${mounts.length === 1 ? 'mount' : 'mounts'}`}
                  </dd>
                </div>
              </dl>

              {/* Engineering power-user API payload preview (env values redacted) */}
              <details
                data-vm-disclosure
                open={payloadOpen}
                onToggle={(event) => {
                  const next = event.currentTarget.open
                  if (next !== payloadOpen) setPayloadOpen(next)
                }}
                className="mt-3 border-t border-border-subtle pt-2.5"
              >
                <summary
                  onClick={(event) => {
                    event.preventDefault()
                    setPayloadOpen((open) => !open)
                  }}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-xs text-text-muted transition-colors hover:bg-secondary-bg-hover hover:text-text-primary select-none"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Code2 className="size-3.5" aria-hidden />
                    <span>API payload</span>
                  </span>
                  <ChevronRight
                    className={cn(
                      'size-3.5 text-text-faint motion-safe:transition-transform motion-safe:duration-150',
                      payloadOpen && 'rotate-90',
                    )}
                    aria-hidden
                  />
                </summary>
                <div className="mt-2 overflow-hidden rounded-md border border-border-subtle bg-surface-sunken">
                  <div className="flex items-center justify-between border-b border-border-subtle px-2.5 py-1">
                    <span className="font-mono text-[10.5px] text-text-faint">
                      POST /api/v1/sandboxes
                    </span>
                    <CopyButton
                      value={previewJson}
                      label="API payload JSON"
                      size="icon-xs"
                      className="size-6 hover:bg-secondary-bg-hover"
                    />
                  </div>
                  <pre className="max-h-44 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-text-secondary">
                    {previewJson}
                  </pre>
                </div>
              </details>

              {capacityError && failure ? (
                <div
                  role="alert"
                  className="mt-3 flex gap-2 rounded-md border border-border-subtle bg-surface-sunken p-2.5 text-xs"
                >
                  <Info className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                  <div>
                    <p className="font-medium text-text-primary">{failure.title}</p>
                    {failure.hint ? (
                      <p className="mt-0.5 text-text-muted">{failure.hint}</p>
                    ) : null}
                  </div>
                </div>
              ) : failure || formError ? (
                <p role="alert" className="mt-3 text-xs text-state-error">
                  {failure
                    ? `${failure.title}${failure.hint ? ` ${failure.hint}` : ''}`
                    : formError}
                </p>
              ) : null}

              <p className="mt-3 border-t border-border-subtle pt-3 text-[11px] leading-relaxed text-text-faint">
                Restart, probe &amp; preview exposure settings lock at boot.
              </p>

              <div className="mt-3 flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="flex-1 justify-center hover:bg-secondary-bg-hover"
                  disabled={create.isPending}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  className="flex-[1.6] justify-center"
                  loading={create.isPending}
                >
                  {create.isPending ? (
                    'Creating…'
                  ) : (
                    <>
                      <Play className="size-3.5 fill-current" aria-hidden />
                      <span>
                        {capacityError && apiError?.retryAfterMs ? 'Retry' : 'Create VM'}
                      </span>
                      <Kbd className="ml-0.5 hidden bg-text-on-brand/12 text-text-on-brand ring-text-on-brand/20 sm:inline-flex">
                        ⌘↵
                      </Kbd>
                    </>
                  )}
                </Button>
              </div>
            </div>
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

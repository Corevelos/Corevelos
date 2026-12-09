import {
  DEFAULT_LIMITS,
  NEVER_TIMEOUT,
  type CreateSandboxBodyInput,
  type TemplateDetail,
} from '@corevelos/contract'

import type { MachineRestartPolicy } from './machine-lifecycle'

export type VmSizeId = 'S' | 'M' | 'L' | 'XL' | 'XXL'
export type VmSizeChoice = VmSizeId | 'template'
export type DurationUnit = 'min' | 'sec'

/** Hotplug memory alignment step required by CubeMaster ACPI DIMM hotplug (128 MiB). */
export const MEMORY_HOTPLUG_STEP_MIB = 128

export type TemplateResourceBounds = Pick<
  TemplateDetail,
  'cpu' | 'memory' | 'maxCpu' | 'maxMemory'
>

export interface VmSizeCompatibility {
  readonly supported: boolean
  readonly isBaseline: boolean
  readonly shortReason?: string
  readonly reason?: string
}

export interface TemplateSizingEvaluation {
  /** False while template details have not loaded or carry no resource metadata. */
  readonly known: boolean
  /** True when the template declares a hotplug ceiling above its baseline boot spec. */
  readonly supportsHotplug: boolean
  readonly baseCpuMilli?: number
  readonly baseMemoryMib?: number
  readonly maxCpuMilli?: number
  readonly maxMemoryMib?: number
  readonly supportedCount: number
  readonly defaultChoice: VmSizeChoice
  readonly tiers: Readonly<Record<VmSizeId, VmSizeCompatibility>>
}

export interface VmSizeSpec {
  readonly id: VmSizeId
  readonly label: VmSizeId
  readonly vcpu: number
  readonly ramGb: number
  /** Exact human-readable spec string displayed inside the size box and summary. */
  readonly spec: string
  /** Post-restore CPU override in millicores (whole vCPU multiple). */
  readonly cpuMilli: number
  /** Post-restore memory override in MiB (128 MiB ACPI DIMM step). */
  readonly memoryMib: number
  /** 1..5 relative scale used by the hardware capacity bar. */
  readonly level: 1 | 2 | 3 | 4 | 5
  /** Short plain-English label for quick scanning by non-technical users. */
  readonly tagline: string
  /** Contextual guidance shown beneath the 5-box selector. */
  readonly description: string
}

export const VM_SIZES: readonly VmSizeSpec[] = [
  {
    id: 'S',
    label: 'S',
    vcpu: 1,
    ramGb: 2,
    spec: '1 vCPU / 2 GB RAM',
    cpuMilli: 1_000,
    memoryMib: 2_048,
    level: 1,
    tagline: 'Light & dev',
    description: 'Ideal for scripts, sandboxes, and lightweight services.',
  },
  {
    id: 'M',
    label: 'M',
    vcpu: 2,
    ramGb: 4,
    spec: '2 vCPU / 4 GB RAM',
    cpuMilli: 2_000,
    memoryMib: 4_096,
    level: 2,
    tagline: 'Web & APIs',
    description: 'Balanced compute for web apps, APIs, and everyday development.',
  },
  {
    id: 'L',
    label: 'L',
    vcpu: 4,
    ramGb: 8,
    spec: '4 vCPU / 8 GB RAM',
    cpuMilli: 4_000,
    memoryMib: 8_192,
    level: 3,
    tagline: 'Agents & builds',
    description: 'Fast parallel builds, AI coding agents, and multi-process stacks.',
  },
  {
    id: 'XL',
    label: 'XL',
    vcpu: 8,
    ramGb: 16,
    spec: '8 vCPU / 16 GB RAM',
    cpuMilli: 8_000,
    memoryMib: 16_384,
    level: 4,
    tagline: 'Heavy workloads',
    description: 'High-throughput compiles, data processing, and large test suites.',
  },
  {
    id: 'XXL',
    label: 'XXL',
    vcpu: 16,
    ramGb: 32,
    spec: '16 vCPU / 32 GB RAM',
    cpuMilli: 16_000,
    memoryMib: 32_768,
    level: 5,
    tagline: 'Max compute',
    description: 'Maximum dedicated compute for intensive workloads and parallel evals.',
  },
] as const

export const DEFAULT_VM_SIZE_ID: VmSizeId = 'S'

export function getVmSize(id: VmSizeId): VmSizeSpec {
  return VM_SIZES.find((tier) => tier.id === id) ?? VM_SIZES[0]!
}

export function formatCpuMilli(cpuMilli: number): string {
  const vcpu = cpuMilli / 1_000
  const formatted = Number.isInteger(vcpu) ? String(vcpu) : vcpu.toFixed(1).replace(/\.0$/, '')
  return `${formatted} vCPU`
}

export function formatMemoryMibLabel(memoryMib: number): string {
  if (memoryMib >= 1_024 && memoryMib % 1_024 === 0) {
    return `${memoryMib / 1_024} GB RAM`
  }
  return `${memoryMib.toLocaleString()} MiB RAM`
}

/** Human-readable template baseline label, e.g. `1 vCPU / 2 GB RAM` or `2 vCPU / 2,000 MiB RAM`. */
export function formatTemplateBaseSpec(
  bounds: TemplateResourceBounds | undefined,
): string | undefined {
  if (!bounds) return undefined
  const parts: string[] = []
  if (bounds.cpu !== undefined) parts.push(formatCpuMilli(bounds.cpu))
  if (bounds.memory !== undefined) parts.push(formatMemoryMibLabel(bounds.memory))
  return parts.length > 0 ? parts.join(' / ') : undefined
}

/**
 * Evaluates which of the 5 VM size boxes (S–XXL) a template supports under
 * CubeMaster's scale-up-only dynamic CPU/memory hotplug rules:
 * - `template.cpu <= cpu <= template.maxCpu` (when no `maxCpu`, capped at `template.cpu`)
 * - `template.memory <= memory <= template.maxMemory` (when no `maxMemory`, capped at `template.memory`)
 * - `(memory - template.memory) % 128 === 0` (ACPI DIMM hotplug step)
 */
export function evaluateTemplateSizing(
  bounds: TemplateResourceBounds | undefined,
): TemplateSizingEvaluation {
  const baseCpu = bounds?.cpu
  const baseMem = bounds?.memory
  const known = baseCpu !== undefined || baseMem !== undefined

  if (!known) {
    const tiers = Object.fromEntries(
      VM_SIZES.map((tier) => [tier.id, { supported: true, isBaseline: false }]),
    ) as Record<VmSizeId, VmSizeCompatibility>
    return {
      known: false,
      supportsHotplug: false,
      supportedCount: VM_SIZES.length,
      defaultChoice: DEFAULT_VM_SIZE_ID,
      tiers,
    }
  }

  const bootCpuCeil = baseCpu === undefined ? undefined : Math.ceil(baseCpu / 1_000) * 1_000
  const effectiveMaxCpu =
    bounds?.maxCpu !== undefined && bootCpuCeil !== undefined
      ? Math.max(bounds.maxCpu, bootCpuCeil)
      : bounds?.maxCpu ?? baseCpu
  const effectiveMaxMem =
    bounds?.maxMemory !== undefined && baseMem !== undefined
      ? Math.max(bounds.maxMemory, baseMem)
      : bounds?.maxMemory ?? baseMem

  const hasCpuHotplug =
    bounds?.maxCpu !== undefined && baseCpu !== undefined && bounds.maxCpu > baseCpu
  const hasMemHotplug =
    bounds?.maxMemory !== undefined && baseMem !== undefined && bounds.maxMemory > baseMem
  const supportsHotplug = hasCpuHotplug || hasMemHotplug

  const entries: [VmSizeId, VmSizeCompatibility][] = []
  let firstSupported: VmSizeId | undefined
  let supportedCount = 0

  for (const tier of VM_SIZES) {
    const isBaseline =
      (baseCpu === undefined || tier.cpuMilli === baseCpu) &&
      (baseMem === undefined || tier.memoryMib === baseMem)

    let supported = true
    let shortReason: string | undefined
    let reason: string | undefined

    if (baseCpu !== undefined && tier.cpuMilli < baseCpu) {
      supported = false
      shortReason = 'Below base'
      reason = `Below template base (${formatCpuMilli(baseCpu)}). Hotplug only scales up.`
    } else if (effectiveMaxCpu !== undefined && tier.cpuMilli > effectiveMaxCpu) {
      supported = false
      shortReason = supportsHotplug ? 'Above max' : 'Fixed template'
      reason = supportsHotplug
        ? `Exceeds template max (${formatCpuMilli(effectiveMaxCpu)}).`
        : `Template is fixed at ${formatTemplateBaseSpec(bounds) ?? formatCpuMilli(effectiveMaxCpu)} (no hotplug ceiling).`
    } else if (baseMem !== undefined && tier.memoryMib < baseMem) {
      supported = false
      shortReason = 'Below base'
      reason = `Below template base (${formatMemoryMibLabel(baseMem)}). Hotplug only scales up.`
    } else if (effectiveMaxMem !== undefined && tier.memoryMib > effectiveMaxMem) {
      supported = false
      shortReason = supportsHotplug ? 'Above max' : 'Fixed template'
      reason = supportsHotplug
        ? `Exceeds template max (${formatMemoryMibLabel(effectiveMaxMem)}).`
        : `Template is fixed at ${formatTemplateBaseSpec(bounds) ?? formatMemoryMibLabel(effectiveMaxMem)} (no hotplug ceiling).`
    } else if (
      baseMem !== undefined &&
      tier.memoryMib !== baseMem &&
      (tier.memoryMib - baseMem) % MEMORY_HOTPLUG_STEP_MIB !== 0
    ) {
      supported = false
      shortReason = 'Step mismatch'
      reason = `Memory growth from ${formatMemoryMibLabel(baseMem)} must be a ${MEMORY_HOTPLUG_STEP_MIB} MiB multiple.`
    }

    if (supported) {
      supportedCount += 1
      if (firstSupported === undefined) firstSupported = tier.id
    }

    entries.push([
      tier.id,
      {
        supported,
        isBaseline,
        ...(shortReason ? { shortReason } : {}),
        ...(reason ? { reason } : {}),
      },
    ])
  }

  return {
    known: true,
    supportsHotplug,
    ...(baseCpu === undefined ? {} : { baseCpuMilli: baseCpu }),
    ...(baseMem === undefined ? {} : { baseMemoryMib: baseMem }),
    ...(effectiveMaxCpu === undefined ? {} : { maxCpuMilli: effectiveMaxCpu }),
    ...(effectiveMaxMem === undefined ? {} : { maxMemoryMib: effectiveMaxMem }),
    supportedCount,
    defaultChoice: firstSupported ?? 'template',
    tiers: Object.fromEntries(entries) as Record<VmSizeId, VmSizeCompatibility>,
  }
}

/**
 * Reconciles the current VM size choice when a template's resource bounds load
 * or change, preserving valid user picks while gracefully falling back to
 * `'template'` on fixed/legacy templates (and restoring a supported box when
 * switching back to a hotplug-enabled template).
 */
export function resolveSizeChoiceForTemplate(
  current: VmSizeChoice,
  evaluation: TemplateSizingEvaluation,
  options: { userChoseTemplateDefault?: boolean } = {},
): VmSizeChoice {
  if (!evaluation.known) return current
  if (current === 'template') {
    if (options.userChoseTemplateDefault) return 'template'
    return evaluation.defaultChoice
  }
  return evaluation.tiers[current].supported ? current : evaluation.defaultChoice
}

export interface DurationPreset {
  readonly label: string
  readonly seconds: number
}

const DURATION_CANDIDATES: readonly DurationPreset[] = [
  { label: '5m', seconds: 300 },
  { label: '15m', seconds: 900 },
  { label: '30m', seconds: 1_800 },
  { label: '1h', seconds: 3_600 },
  { label: '4h', seconds: 14_400 },
  { label: '12h', seconds: 43_200 },
  { label: '24h', seconds: 86_400 },
]

/**
 * Picks up to 4 compact quick-select duration chips that stay within the
 * deployment's served `maxSandboxTimeoutSeconds` ceiling.
 */
export function buildDurationPresets(
  maxSeconds = DEFAULT_LIMITS.maxSandboxTimeoutSeconds,
): readonly DurationPreset[] {
  const safeMax = Number.isFinite(maxSeconds) && maxSeconds > 0
    ? Math.floor(maxSeconds)
    : DEFAULT_LIMITS.maxSandboxTimeoutSeconds

  if (safeMax < 300) {
    const short = [60, 120, 180, safeMax]
      .filter((value, index, list) => value > 0 && value <= safeMax && list.indexOf(value) === index)
      .sort((a, b) => a - b)
    return short.map((seconds) => ({
      label: seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`,
      seconds,
    }))
  }

  const eligible = DURATION_CANDIDATES.filter((preset) => preset.seconds <= safeMax)
  if (eligible.length <= 4) return eligible
  // For deployments with higher ceilings (e.g. 24h), spread choices across the range.
  return [
    eligible[1]!, // 15m
    eligible[3]!, // 1h
    eligible[Math.min(4, eligible.length - 2)]!, // 4h
    eligible[eligible.length - 1]!, // top ceiling preset
  ].filter((preset, index, list) => list.findIndex((item) => item.seconds === preset.seconds) === index)
}

/** Human-friendly duration label for summaries and hints (e.g. `10 min`, `1 hr 30 min`, `45s`). */
export function formatCompactDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—'
  const whole = Math.round(seconds)
  if (whole < 60) return `${whole}s`
  const hours = Math.floor(whole / 3_600)
  const minutes = Math.floor((whole % 3_600) / 60)
  const remSeconds = whole % 60
  if (hours > 0) {
    if (minutes === 0 && remSeconds === 0) return `${hours} hr`
    if (remSeconds === 0) return `${hours} hr ${minutes} min`
    return `${hours} hr ${minutes} min ${remSeconds}s`
  }
  if (remSeconds === 0) return `${minutes} min`
  return `${minutes} min ${remSeconds}s`
}

/** Splits an initial timeout-in-seconds string into a friendly draft value and unit. */
export function initialDurationState(timeoutSeconds: string | number): {
  value: string
  unit: DurationUnit
} {
  const parsed = typeof timeoutSeconds === 'number' ? timeoutSeconds : Number(String(timeoutSeconds).trim())
  if (Number.isInteger(parsed) && parsed > 0 && parsed % 60 === 0) {
    return { value: String(parsed / 60), unit: 'min' }
  }
  return {
    value: typeof timeoutSeconds === 'number' ? String(timeoutSeconds) : timeoutSeconds,
    unit: 'sec',
  }
}

/** Converts a typed duration draft + unit into whole seconds, or `undefined` when empty/non-numeric. */
export function parseDurationToSeconds(draft: string, unit: DurationUnit): number | undefined {
  const trimmed = draft.trim()
  if (trimmed === '' || !/^\d+$/.test(trimmed)) return undefined
  const numeric = Number(trimmed)
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return undefined
  return unit === 'min' ? numeric * 60 : numeric
}

/** Converts an active duration draft cleanly when toggling between `min` and `sec`. */
export function convertDurationUnit(
  draft: string,
  fromUnit: DurationUnit,
  toUnit: DurationUnit,
): string {
  if (fromUnit === toUnit) return draft
  const seconds = parseDurationToSeconds(draft, fromUnit)
  if (seconds === undefined) return draft
  if (toUnit === 'sec') return String(seconds)
  return String(Math.max(1, Math.round(seconds / 60)))
}

const NAME_ADJECTIVES = [
  'amber',
  'brisk',
  'cedar',
  'clear',
  'coral',
  'crisp',
  'frost',
  'lunar',
  'maple',
  'north',
  'pine',
  'rapid',
  'river',
  'slate',
  'solar',
  'swift',
] as const

const NAME_NOUNS = [
  'anvil',
  'atlas',
  'beacon',
  'canyon',
  'forge',
  'harbor',
  'kernel',
  'meadow',
  'orbit',
  'ridge',
  'runner',
  'spark',
  'summit',
  'timber',
  'vector',
  'worker',
] as const

/** Generates a readable, DNS-friendly slug for users who want a quick default machine name. */
export function generateMachineName(random: () => number = Math.random): string {
  const pick = <T,>(items: readonly T[]): T =>
    items[Math.min(items.length - 1, Math.max(0, Math.floor(random() * items.length)))]!
  const suffix = String(Math.min(99, Math.max(10, Math.floor(random() * 90) + 10)))
  return `${pick(NAME_ADJECTIVES)}-${pick(NAME_NOUNS)}-${suffix}`
}

export interface CreateSandboxDraftInput {
  readonly name: string
  readonly template: string
  readonly sizeChoice: VmSizeChoice
  readonly unlimited: boolean
  readonly timeoutSeconds: string | number
  readonly projectId?: string
  readonly autoPause: boolean
  readonly autoResume: boolean
  readonly restartPolicy: MachineRestartPolicy
  readonly probeKind: 'none' | 'tcp' | 'http'
  readonly probePort: string
  readonly probePath: string
  readonly publicExposure: boolean
  readonly envs?: Record<string, string>
  readonly volumeMounts: readonly { name: string; path: string; readOnly: boolean }[]
}

/** Builds the canonical `POST /api/v1/sandboxes` payload from form state. */
export function buildCreateSandboxPayload(input: CreateSandboxDraftInput): CreateSandboxBodyInput {
  const livenessEnabled = input.restartPolicy !== 'Never' && input.probeKind !== 'none'
  const port = Number(input.probePort.trim())
  const livenessProbe = !livenessEnabled
    ? undefined
    : input.probeKind === 'tcp'
      ? { tcpSocket: { port } }
      : {
          httpGet: {
            port,
            ...(input.probePath.trim() ? { path: input.probePath.trim() } : {}),
          },
        }

  const sizeSpec = input.sizeChoice === 'template' ? undefined : getVmSize(input.sizeChoice)
  const trimmedTemplate = input.template.trim()
  const trimmedName = input.name.trim()

  return {
    ...(trimmedTemplate === '' ? {} : { template: trimmedTemplate }),
    ...(sizeSpec === undefined ? {} : { cpu: sizeSpec.cpuMilli, memory: sizeSpec.memoryMib }),
    timeoutSeconds: input.unlimited ? NEVER_TIMEOUT : input.timeoutSeconds,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    autoPause: input.autoPause,
    ...(input.autoPause ? { autoResume: input.autoResume } : {}),
    ...(input.restartPolicy === 'Never' ? {} : { restartPolicy: input.restartPolicy }),
    ...(livenessProbe === undefined ? {} : { livenessProbe }),
    exposure: input.publicExposure ? 'public' : 'restricted',
    ...(input.envs === undefined ? {} : { envs: input.envs }),
    ...(input.volumeMounts.length === 0 ? {} : { volumeMounts: [...input.volumeMounts] }),
    ...(trimmedName === '' ? {} : { metadata: { name: trimmedName } }),
  }
}

/**
 * Produces a secret-safe view of the outgoing API payload for the engineering preview drawer.
 * Environment variable values are always masked so credentials are never shown or copied in plaintext.
 */
export function redactSandboxPayloadForPreview(
  payload: CreateSandboxBodyInput,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue
    if (key === 'envs' && value && typeof value === 'object') {
      out.envs = Object.fromEntries(Object.keys(value).map((envKey) => [envKey, '•••']))
    } else {
      out[key] = value
    }
  }
  return out
}

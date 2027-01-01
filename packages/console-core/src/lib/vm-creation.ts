import { stripTrailingSlashes } from './text-normalize'
import {
  DEFAULT_LIMITS,
  NEVER_TIMEOUT,
  formatRootfsSizeMib,
  parseRootfsSizeMib,
  type CreateSandboxBodyInput,
  type TemplateDetail,
} from '@corevelos/contract'

import type { MachineRestartPolicy } from './machine-lifecycle'

export type VmSizeId = 'S' | 'M' | 'L' | 'XL' | 'XXL'
export type VmSizeChoice = VmSizeId | 'template'
export type DurationUnit = 'min' | 'sec'

/** Hotplug memory alignment step required by CubeMaster ACPI DIMM hotplug (128 MiB). */
export const MEMORY_HOTPLUG_STEP_MIB = 128

/** Root disk quick-select presets (in GiB, displayed as GB) matching VM_SIZES tiers. */
export const ROOT_DISK_PRESETS_GB = [10, 20, 50, 100, 200] as const

/** Bounds for custom root disk overrides entered in whole GiB (all exact 512 MiB multiples). */
export const MIN_CUSTOM_DISK_GB = 1
export const MAX_CUSTOM_DISK_GB = 1024

export type TemplateResourceBounds = Pick<
  TemplateDetail,
  'cpu' | 'memory' | 'maxCpu' | 'maxMemory' | 'diskMib'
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
  /** Baseline writable rootfs size built into the template, when known (scale-up floor). */
  readonly baseDiskMib?: number
  readonly supportedCount: number
  readonly defaultChoice: VmSizeChoice
  readonly tiers: Readonly<Record<VmSizeId, VmSizeCompatibility>>
}

export interface VmSizeSpec {
  readonly id: VmSizeId
  readonly label: VmSizeId
  /** Plain-English size name for people who do not think in vCPUs. */
  readonly name: string
  readonly vcpu: number
  readonly ramGb: number
  /** Packed thin-provisioned root disk capacity in GiB (displayed as GB). */
  readonly diskGb: number
  /** Packed thin-provisioned root disk capacity in MiB (exact 512 MiB multiple). */
  readonly diskMib: number
  /** Canonical Kubernetes binary quantity sent in `rootfsSize` (e.g. `"10Gi"`). */
  readonly rootfsSize: string
  /** Exact human-readable spec string displayed inside summaries and docs. */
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
    name: 'Small',
    vcpu: 1,
    ramGb: 2,
    diskGb: 10,
    diskMib: 10_240,
    rootfsSize: '10Gi',
    spec: '1 vCPU / 2 GB RAM / 10 GB disk',
    cpuMilli: 1_000,
    memoryMib: 2_048,
    level: 1,
    tagline: 'Light & dev',
    description: 'Ideal for scripts, sandboxes, and lightweight services.',
  },
  {
    id: 'M',
    label: 'M',
    name: 'Medium',
    vcpu: 2,
    ramGb: 4,
    diskGb: 20,
    diskMib: 20_480,
    rootfsSize: '20Gi',
    spec: '2 vCPU / 4 GB RAM / 20 GB disk',
    cpuMilli: 2_000,
    memoryMib: 4_096,
    level: 2,
    tagline: 'Web & APIs',
    description: 'Balanced compute for web apps, APIs, and everyday development.',
  },
  {
    id: 'L',
    label: 'L',
    name: 'Large',
    vcpu: 4,
    ramGb: 8,
    diskGb: 50,
    diskMib: 51_200,
    rootfsSize: '50Gi',
    spec: '4 vCPU / 8 GB RAM / 50 GB disk',
    cpuMilli: 4_000,
    memoryMib: 8_192,
    level: 3,
    tagline: 'Agents & builds',
    description: 'Fast parallel builds, AI coding agents, and multi-process stacks.',
  },
  {
    id: 'XL',
    label: 'XL',
    name: 'X-Large',
    vcpu: 8,
    ramGb: 16,
    diskGb: 100,
    diskMib: 102_400,
    rootfsSize: '100Gi',
    spec: '8 vCPU / 16 GB RAM / 100 GB disk',
    cpuMilli: 8_000,
    memoryMib: 16_384,
    level: 4,
    tagline: 'Heavy workloads',
    description: 'High-throughput compiles, data processing, and large test suites.',
  },
  {
    id: 'XXL',
    label: 'XXL',
    name: '2X-Large',
    vcpu: 16,
    ramGb: 32,
    diskGb: 200,
    diskMib: 204_800,
    rootfsSize: '200Gi',
    spec: '16 vCPU / 32 GB RAM / 200 GB disk',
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

/** Human-readable disk capacity label (e.g. `10 GB`, `2,560 MiB`). */
export function formatDiskMibLabel(diskMib: number): string {
  if (diskMib >= 1_024 && diskMib % 1_024 === 0) {
    return `${diskMib / 1_024} GB`
  }
  return `${diskMib.toLocaleString()} MiB`
}

/** Disk capacity label with noun (e.g. `10 GB disk`, `2,560 MiB disk`). */
export function formatDiskSpec(diskMib: number): string {
  return `${formatDiskMibLabel(diskMib)} disk`
}

/**
 * Effective root disk capacity (MiB) for a size tier given an optional template
 * baseline disk floor. CubeSandbox rootfs resize is scale-up only, so a size
 * card never displays or requests less disk than the template already carries.
 */
export function effectiveTierDiskMib(
  tier: Pick<VmSizeSpec, 'diskMib'>,
  baseDiskMib?: number,
): number {
  if (baseDiskMib !== undefined && baseDiskMib > tier.diskMib) return baseDiskMib
  return tier.diskMib
}

/**
 * Resolves the effective root disk size (MiB) from an optional custom override,
 * selected VM size tier, and template baseline floor.
 */
export function resolveEffectiveDiskMib(options: {
  selectedSize?: Pick<VmSizeSpec, 'diskMib'>
  customDiskMib?: number
  baseDiskMib?: number
}): number | undefined {
  const { selectedSize, customDiskMib, baseDiskMib } = options
  if (customDiskMib !== undefined) {
    return baseDiskMib !== undefined && customDiskMib < baseDiskMib ? baseDiskMib : customDiskMib
  }
  if (selectedSize !== undefined) {
    return effectiveTierDiskMib(selectedSize, baseDiskMib)
  }
  return baseDiskMib
}

/**
 * Converts a resolved disk size into the outgoing `rootfsSize` API field.
 * Omits the field when no resize is needed (effective size equals or is below
 * the known template baseline) so CubeSandbox skips unnecessary ext4 resize.
 */
export function resolveRootfsSizeForPayload(
  effectiveDiskMib: number | undefined,
  baseDiskMib?: number,
): string | undefined {
  if (effectiveDiskMib === undefined || !Number.isFinite(effectiveDiskMib) || effectiveDiskMib < 512) {
    return undefined
  }
  if (baseDiskMib !== undefined && effectiveDiskMib <= baseDiskMib) {
    return undefined
  }
  return formatRootfsSizeMib(effectiveDiskMib)
}

/** Parses a typed whole-GB disk input into MiB (`1..1024 GB`), or `undefined` when invalid. */
export function parseCustomDiskGbToMib(draft: string): number | undefined {
  const trimmed = draft.trim()
  if (trimmed === '' || !/^\d+$/.test(trimmed)) return undefined
  const gb = Number(trimmed)
  if (!Number.isSafeInteger(gb) || gb < MIN_CUSTOM_DISK_GB || gb > MAX_CUSTOM_DISK_GB) return undefined
  return gb * 1_024
}

/** Human-readable template baseline label, e.g. `1 vCPU / 2 GB RAM` or `1 vCPU / 2 GB RAM / 6 GB disk`. */
export function formatTemplateBaseSpec(
  bounds: TemplateResourceBounds | undefined,
): string | undefined {
  if (!bounds) return undefined
  const parts: string[] = []
  if (bounds.cpu !== undefined) parts.push(formatCpuMilli(bounds.cpu))
  if (bounds.memory !== undefined) parts.push(formatMemoryMibLabel(bounds.memory))
  if (bounds.diskMib !== undefined) parts.push(formatDiskSpec(bounds.diskMib))
  return parts.length > 0 ? parts.join(' / ') : undefined
}

/** Matches explicit CPU millicores & memory MiB to one of the 5 VM size cards (or `'template'`). */
export function matchVmSizeChoice(
  cpuMilli: number | null | undefined,
  memoryMib: number | null | undefined,
): VmSizeChoice {
  if (cpuMilli == null || memoryMib == null) return 'template'
  const found = VM_SIZES.find((tier) => tier.cpuMilli === cpuMilli && tier.memoryMib === memoryMib)
  return found ? found.id : 'template'
}

/** Compact compute label for release rows, headers, and summaries (e.g. `2 vCPU · 4 GB · 20 GB disk`). */
export function formatCompactCompute(
  cpuMilli: number | null | undefined,
  memoryMib: number | null | undefined,
  rootfsSizeOrMib?: string | number | null,
): string | undefined {
  const parts: string[] = []
  if (cpuMilli != null && cpuMilli > 0) parts.push(formatCpuMilli(cpuMilli))
  if (memoryMib != null && memoryMib > 0) {
    parts.push(memoryMib >= 1_024 && memoryMib % 1_024 === 0 ? `${memoryMib / 1_024} GB` : `${memoryMib} MiB`)
  }
  const diskMib =
    typeof rootfsSizeOrMib === 'number'
      ? rootfsSizeOrMib
      : typeof rootfsSizeOrMib === 'string'
        ? parseRootfsSizeMib(rootfsSizeOrMib)
        : undefined
  if (diskMib != null && diskMib > 0) {
    parts.push(formatDiskSpec(diskMib))
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/**
 * Evaluates VM size tiers against template hotplug bounds PLUS optional
 * application minimum resource requirements (e.g. OpenClaw's 2 vCPU / 4 GB floor).
 */
export function evaluateAppSizing(
  bounds: TemplateResourceBounds | undefined,
  minimums?: {
    minCpuMilli?: number
    minMemoryMib?: number
    appName?: string
  },
): TemplateSizingEvaluation {
  const base = evaluateTemplateSizing(bounds)
  const minCpu = minimums?.minCpuMilli
  const minMem = minimums?.minMemoryMib
  if (minCpu === undefined && minMem === undefined) return base

  const appLabel = minimums?.appName ?? 'this app'
  const entries: [VmSizeId, VmSizeCompatibility][] = []
  let firstSupported: VmSizeId | undefined
  let supportedCount = 0

  for (const tier of VM_SIZES) {
    const existing = base.tiers[tier.id]
    if (!existing.supported) {
      entries.push([tier.id, existing])
      continue
    }
    if (
      (minCpu !== undefined && tier.cpuMilli < minCpu) ||
      (minMem !== undefined && tier.memoryMib < minMem)
    ) {
      const reqLabel = formatTemplateBaseSpec({ cpu: minCpu, memory: minMem }) ?? 'higher resources'
      entries.push([
        tier.id,
        {
          supported: false,
          isBaseline: existing.isBaseline,
          shortReason: 'Below minimum',
          reason: `Requires at least ${reqLabel} for ${appLabel}.`,
        },
      ])
      continue
    }
    supportedCount += 1
    if (firstSupported === undefined) firstSupported = tier.id
    entries.push([tier.id, existing])
  }

  return {
    ...base,
    supportedCount,
    defaultChoice: firstSupported ?? 'template',
    tiers: Object.fromEntries(entries) as Record<VmSizeId, VmSizeCompatibility>,
  }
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
  const baseDisk = bounds?.diskMib
  const known = baseCpu !== undefined || baseMem !== undefined

  if (!known) {
    const tiers = Object.fromEntries(
      VM_SIZES.map((tier) => [tier.id, { supported: true, isBaseline: false }]),
    ) as Record<VmSizeId, VmSizeCompatibility>
    return {
      known: false,
      supportsHotplug: false,
      ...(baseDisk === undefined ? {} : { baseDiskMib: baseDisk }),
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
    ...(baseDisk === undefined ? {} : { baseDiskMib: baseDisk }),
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
  /**
   * Optional root disk override in Kubernetes binary quantity syntax (e.g. `"20Gi"`).
   * - `undefined`: automatically packs the selected VM size's `rootfsSize` (omitted on `'template'`).
   * - `null`: explicitly omits `rootfsSize` (e.g. when the target matches the template baseline).
   * - `string`: sends this explicit `rootfsSize`.
   */
  readonly rootfsSize?: string | null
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
  const trimmedPort = input.probePort.trim()
  const parsedPort = /^\d+$/.test(trimmedPort) ? Number(trimmedPort) : Number.NaN
  const hasValidPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535
  const livenessProbe = !livenessEnabled || !hasValidPort
    ? undefined
    : input.probeKind === 'tcp'
      ? { tcpSocket: { port: parsedPort } }
      : {
          httpGet: {
            port: parsedPort,
            ...(input.probePath.trim() ? { path: input.probePath.trim() } : {}),
          },
        }

  const sizeSpec = input.sizeChoice === 'template' ? undefined : getVmSize(input.sizeChoice)
  const resolvedRootfsSize =
    input.rootfsSize === null
      ? undefined
      : input.rootfsSize !== undefined
        ? input.rootfsSize
        : sizeSpec?.rootfsSize
  const trimmedTemplate = input.template.trim()
  const trimmedName = input.name.trim()

  return {
    ...(trimmedTemplate === '' ? {} : { template: trimmedTemplate }),
    ...(sizeSpec === undefined ? {} : { cpu: sizeSpec.cpuMilli, memory: sizeSpec.memoryMib }),
    ...(resolvedRootfsSize === undefined ? {} : { rootfsSize: resolvedRootfsSize }),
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

/** Compact compute spec used in cards and summaries, e.g. `1 vCPU · 2 GB`. */
export function formatSizeSpec(size: Pick<VmSizeSpec, 'vcpu' | 'ramGb'>): string {
  return `${size.vcpu} vCPU · ${size.ramGb} GB`
}

/** Full machine spec including root disk, e.g. `1 vCPU · 2 GB · 10 GB disk`. */
export function formatFullSizeSpec(
  size: Pick<VmSizeSpec, 'vcpu' | 'ramGb' | 'diskMib'>,
  effectiveDiskMib?: number,
): string {
  return `${formatSizeSpec(size)} · ${formatDiskSpec(effectiveDiskMib ?? size.diskMib)}`
}

export interface LifetimeDescriptionInput {
  readonly unlimited: boolean
  readonly seconds: number | undefined
  readonly autoPause: boolean
  readonly autoResume: boolean
}

/**
 * One plain-English sentence describing what happens to the machine over time,
 * shared by the lifetime section and the launch summary so both always agree.
 */
export function describeLifetime(input: LifetimeDescriptionInput): string {
  if (input.unlimited) return 'Runs until you stop or delete it'
  const after = input.seconds === undefined ? 'a set time' : formatCompactDuration(input.seconds)
  if (!input.autoPause) return `Deleted after ${after}`
  return input.autoResume
    ? `Pauses after ${after}, wakes on preview traffic`
    : `Pauses after ${after}, resume any time`
}

/** First sentence of a template guide, so gallery cards stay scannable. */
export function summarizeTemplateDescription(description: string | undefined): string | undefined {
  const text = description?.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  const end = text.search(/[.!?](\s|$)/)
  return end === -1 ? text : text.slice(0, end + 1)
}

export type LaunchSnippetLanguage = 'curl' | 'javascript' | 'python'

export const LAUNCH_SNIPPET_LANGUAGES: readonly { id: LaunchSnippetLanguage; label: string }[] = [
  { id: 'curl', label: 'cURL' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'python', label: 'Python' },
]

/** Placeholder written instead of environment variable values in shareable code. */
export const REDACTED_ENV_VALUE = '<redacted>'

function redactSandboxPayloadForCode(payload: CreateSandboxBodyInput): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue
    out[key] = key === 'envs' && value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).map((envKey) => [envKey, REDACTED_ENV_VALUE]))
      : value
  }
  return out
}

function indentLines(text: string, prefix: string): string {
  return text.split('\n').map((line, index) => (index === 0 ? line : `${prefix}${line}`)).join('\n')
}

/** Serialises JSON-compatible data as a Python literal (`True`/`False`/`None`). */
export function toPythonLiteral(value: unknown, depth = 0): string {
  const pad = '    '.repeat(depth + 1)
  const closePad = '    '.repeat(depth)
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return `[\n${value.map((item) => `${pad}${toPythonLiteral(item, depth + 1)},`).join('\n')}\n${closePad}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
    if (entries.length === 0) return '{}'
    return `{\n${entries
      .map(([key, item]) => `${pad}${JSON.stringify(key)}: ${toPythonLiteral(item, depth + 1)},`)
      .join('\n')}\n${closePad}}`
  }
  return 'None'
}

/**
 * Runnable, secret-safe equivalents of the console launch. Every snippet calls the
 * same documented `POST /api/v1/sandboxes` endpoint with the exact body the
 * console sends, reads the API key from `COREVELOS_API_KEY`, and never embeds
 * environment variable values.
 */
export function buildLaunchSnippets(
  apiUrl: string,
  payload: CreateSandboxBodyInput,
): Record<LaunchSnippetLanguage, string> {
  const endpoint = `${stripTrailingSlashes(apiUrl)}/api/v1/sandboxes`
  const body = redactSandboxPayloadForCode(payload)
  const hasSecrets = body.envs !== undefined
  const json = JSON.stringify(body, null, 2)
  const shellJson = json.replace(/'/g, `'\\''`)

  const curl = [
    ...(hasSecrets ? ['# Replace <redacted> with your environment variable values.'] : []),
    `curl -X POST '${endpoint}' \\`,
    `  -H "Authorization: Bearer $COREVELOS_API_KEY" \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '${shellJson}'`,
  ].join('\n')

  const javascript = [
    ...(hasSecrets ? ['// Replace <redacted> with your environment variable values.'] : []),
    `const response = await fetch(${JSON.stringify(endpoint)}, {`,
    `  method: 'POST',`,
    `  headers: {`,
    '    Authorization: `Bearer ${process.env.COREVELOS_API_KEY}`,',
    `    'Content-Type': 'application/json',`,
    `  },`,
    `  body: JSON.stringify(${indentLines(json, '  ')}),`,
    `})`,
    `if (!response.ok) throw new Error(\`Create failed: \${response.status}\`)`,
    `const sandbox = await response.json()`,
    `console.log(sandbox.sandboxId)`,
  ].join('\n')

  const python = [
    'import os',
    '',
    'import requests',
    '',
    ...(hasSecrets ? ['# Replace <redacted> with your environment variable values.'] : []),
    'response = requests.post(',
    `    ${JSON.stringify(endpoint)},`,
    `    headers={"Authorization": f"Bearer {os.environ['COREVELOS_API_KEY']}"},`,
    `    json=${toPythonLiteral(body, 1)},`,
    '    timeout=60,',
    ')',
    'response.raise_for_status()',
    'sandbox = response.json()',
    'print(sandbox["sandboxId"])',
  ].join('\n')

  return { curl, javascript, python }
}

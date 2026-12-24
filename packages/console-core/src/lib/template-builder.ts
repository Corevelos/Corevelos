import {
  SetTemplateAliasBodySchema,
  type SandboxDto,
  type TemplateBuildLogEvent,
  type TemplateBuildLogs,
  type TemplateBuildState,
  type TemplateDetail,
} from '@corevelos/contract'

/** Target build VM size matching hosted source builds (2 vCPU / 6 GiB RAM / 20 min max). */
export const TEMPLATE_BUILD_TARGET_CPU_MILLI = 2_000
export const TEMPLATE_BUILD_TARGET_MEMORY_MIB = 6_144
export const TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS = 20 * 60
const MEMORY_STEP_MIB = 128

export type TemplateBuildMode = 'recipe' | 'docker' | 'capture' | 'oci'

export interface TemplateBuildCapabilities {
  sandboxCapture: boolean
  ociImport: boolean
  ociGuestAgentInjection?: boolean
  capturePreservesMemory: true
}

export interface StarterRecipe {
  id: string
  label: string
  description: string
  suggestedName: string
  setupScript: string
  verifyCommand: string
}

export const STARTER_RECIPES: readonly StarterRecipe[] = [
  {
    id: 'python-uv',
    label: 'Python + uv',
    description: 'Fast Python package manager with common scientific/HTTP tooling.',
    suggestedName: 'Python + uv runtime',
    setupScript: [
      'set -euo pipefail',
      'curl -LsSf https://astral.sh/uv/install.sh | sh',
      'install -m 0755 "$HOME/.local/bin/uv" /usr/local/bin/uv',
      'install -m 0755 "$HOME/.local/bin/uvx" /usr/local/bin/uvx',
      'rm -rf "$HOME/.cache/uv"',
    ].join('\n'),
    verifyCommand: 'uv --version && python3 --version',
  },
  {
    id: 'node-pnpm',
    label: 'Node.js 22 + pnpm',
    description: 'Node.js LTS runtime with pnpm preinstalled for JS/TS agents.',
    suggestedName: 'Node 22 + pnpm runtime',
    setupScript: [
      'set -euo pipefail',
      'export DEBIAN_FRONTEND=noninteractive',
      'apt-get update -qq',
      'apt-get install -y -qq --no-install-recommends curl ca-certificates gnupg',
      'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -',
      'apt-get install -y -qq --no-install-recommends nodejs',
      'npm install -g pnpm',
      'apt-get clean && rm -rf /var/lib/apt/lists/* /root/.npm',
    ].join('\n'),
    verifyCommand: 'node --version && pnpm --version',
  },
  {
    id: 'media-cli',
    label: 'CLI & Media Tools',
    description: 'Adds jq, ripgrep, ffmpeg, and sqlite3 to the base environment.',
    suggestedName: 'CLI & Media toolkit',
    setupScript: [
      'set -euo pipefail',
      'export DEBIAN_FRONTEND=noninteractive',
      'apt-get update -qq',
      'apt-get install -y -qq --no-install-recommends jq ripgrep ffmpeg sqlite3',
      'apt-get clean && rm -rf /var/lib/apt/lists/*',
    ].join('\n'),
    verifyCommand: 'jq --version && rg --version && ffmpeg -version | head -n 1',
  },
  {
    id: 'custom',
    label: 'Blank script',
    description: 'Write your own bash installation commands from scratch.',
    suggestedName: '',
    setupScript: 'set -euo pipefail\n# Install packages or tools below\n',
    verifyCommand: '',
  },
]

export function resolveDefaultBuildMode(
  capabilities: TemplateBuildCapabilities | undefined,
): TemplateBuildMode {
  if (!capabilities) return 'recipe'
  if (capabilities.sandboxCapture) return 'recipe'
  if (capabilities.ociImport || capabilities.ociGuestAgentInjection) return 'oci'
  return 'recipe'
}

/**
 * Sandboxes eligible for `POST /api/v1/templates/from-sandbox`:
 * running, tagged with `corevelos.templateBuild=true`, no Velos session,
 * no hosted-release metadata, and no customer persistent volume mounts.
 */
export function eligibleCaptureSandboxes(sandboxes: readonly SandboxDto[]): SandboxDto[] {
  return sandboxes.filter((sandbox) => {
    if (sandbox.state !== 'running') return false
    const metadata = sandbox.metadata ?? {}
    if (metadata['corevelos.templateBuild'] !== 'true') return false
    if (metadata['velos.conversation']) return false
    if (metadata.corevelosHostedRelease) return false
    if (sandbox.volumeMounts && sandbox.volumeMounts.length > 0) return false
    return true
  })
}

export interface BuildPhaseStep {
  id: 'queued' | 'preparing' | 'snapshotting' | 'ready'
  label: string
  status: 'complete' | 'active' | 'pending' | 'failed'
}

/**
 * Translates raw upstream build state + phase text into a calm 4-stage pipeline.
 */
export function buildPhaseSteps(
  state: TemplateBuildState,
  message?: string,
  progress = 0,
): readonly BuildPhaseStep[] {
  const upper = (message ?? '').toUpperCase()
  const isFailed = state === 'failed'
  const isReady = state === 'ready'

  let activeIndex = 0
  if (isReady) {
    activeIndex = 3
  } else if (
    upper.includes('SNAPSHOT') ||
    upper.includes('CREATING_TEMPLATE') ||
    upper.includes('BUILDING_EXT4') ||
    upper.includes('GENERATING_JSON') ||
    upper.includes('DISTRIBUTING') ||
    upper.includes('REGISTERING') ||
    upper.includes('COMMIT') ||
    progress >= 75
  ) {
    activeIndex = 2
  } else if (
    state === 'building' ||
    upper.includes('PULL') ||
    upper.includes('UNPACK') ||
    upper.includes('EXTRACT') ||
    progress > 0
  ) {
    activeIndex = 1
  }

  const labels: readonly { id: BuildPhaseStep['id']; label: string }[] = [
    { id: 'queued', label: 'Queued' },
    { id: 'preparing', label: 'Preparing' },
    { id: 'snapshotting', label: 'Snapshotting' },
    { id: 'ready', label: 'Ready' },
  ]

  return labels.map((step, index) => {
    if (isReady) return { ...step, status: 'complete' }
    if (isFailed) {
      if (index < activeIndex) return { ...step, status: 'complete' }
      if (index === activeIndex) return { ...step, status: 'failed' }
      return { ...step, status: 'pending' }
    }
    if (index < activeIndex) return { ...step, status: 'complete' }
    if (index === activeIndex) return { ...step, status: 'active' }
    return { ...step, status: 'pending' }
  })
}

/**
 * Format one structured build log event as a readable line.
 *
 * Follows CubeMaster's own `lines` layout (`[level] [component] [phase] node
 * message`), falling back to just `message` when a field is absent, so events
 * look the same as the formatted lines an older runtime would send.
 */
export function formatBuildLogEvent(event: TemplateBuildLogEvent): string {
  const node = [event.nodeID, event.nodeIP]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
  const meta = [
    event.level ? `[${event.level}]` : undefined,
    event.component ? `[${event.component}]` : undefined,
    event.phase ? `[${event.phase}]` : undefined,
    node || undefined,
  ].filter((part): part is string => part !== undefined)
  return [...meta, event.message].join(' ')
}

/**
 * Lines the BuildMonitor should show for one logs page.
 *
 * Prefers structured `events`/`live` (v0.9.1+) so nothing is lost to
 * pre-formatting; falls back to `lines` for older runtimes that send only phase
 * progress. Never returns the two views together, which would duplicate every
 * event.
 */
export function buildLogDisplayLines(
  logs: Pick<TemplateBuildLogs, 'events' | 'live' | 'lines'> | undefined,
): string[] {
  if (!logs) return []
  const events = [...(logs.events ?? []), ...(logs.live ?? [])]
  if (events.length > 0) return events.map(formatBuildLogEvent)
  return logs.lines ?? []
}

export function formatBinarySize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
}

export function validateOptionalAlias(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('corevelos-') || trimmed.startsWith('tpl-') || trimmed.startsWith('snap-')) {
    return 'Aliases cannot start with corevelos-, tpl-, or snap-.'
  }
  const parsed = SetTemplateAliasBodySchema.safeParse({ alias: trimmed })
  if (!parsed.success) {
    return 'Use lowercase letters, digits, and hyphens (max 64 chars).'
  }
  return undefined
}

/**
 * Wraps a customer setup script with fail-fast semantics and explicit `sync`
 * before capture. Returns an executable bash payload for the temporary build VM.
 */
export function buildRecipeExecutionCommand(setupScript: string, verifyCommand?: string): string {
  const cleanedSetup = setupScript.trim()
  const cleanedVerify = (verifyCommand ?? '').trim()
  const parts = [
    'set -euo pipefail',
    cleanedSetup,
    ...(cleanedVerify ? ['echo "=== Running verification check ==="', cleanedVerify] : []),
    'sync',
  ]
  const payload = `${parts.join('\n')}\n`
  return `bash -lc ${"'" + payload.replaceAll("'", "'\\''") + "'"}`
}

export type TemplateBuildSizingProfile = 'base' | 'performance'

/**
 * Resolves safe CPU/memory overrides for a temporary template-build VM.
 *
 * Cloud Hypervisor VM snapshots preserve the build VM's live CPU and memory as
 * the captured template's permanent minimum boot floor (later launches can
 * hotplug UP, never down). The default `'base'` profile therefore keeps the
 * base template's native size (e.g. 1 vCPU / 2 GiB on corevelos-base and
 * corevelos-docker) so Free Trial workspaces can immediately boot their
 * captured template and retained snapshot storage stays minimal.
 *
 * Callers that want Railpack-sized build performance (up to 2 vCPU / 6 GiB RAM)
 * can select `'performance'`, which emits hotplug overrides only when the base
 * template advertises `maxCpu`/`maxMemory` ceilings above its baseline, aligned
 * to whole vCPUs and 128 MiB memory steps.
 */
export function resolveTemplateBuildSizing(
  detail?: Pick<TemplateDetail, 'cpu' | 'memory' | 'maxCpu' | 'maxMemory'>,
  profile: TemplateBuildSizingProfile = 'base',
): { cpu?: number; memory?: number } {
  if (!detail || profile === 'base') return {}
  const result: { cpu?: number; memory?: number } = {}
  if (
    detail.cpu !== undefined &&
    detail.maxCpu !== undefined &&
    detail.maxCpu > detail.cpu &&
    TEMPLATE_BUILD_TARGET_CPU_MILLI > detail.cpu
  ) {
    const clamped = Math.min(detail.maxCpu, TEMPLATE_BUILD_TARGET_CPU_MILLI)
    const stepped = Math.floor(clamped / 1_000) * 1_000
    if (stepped >= detail.cpu && stepped <= detail.maxCpu && stepped !== detail.cpu) {
      result.cpu = stepped
    }
  }
  if (
    detail.memory !== undefined &&
    detail.maxMemory !== undefined &&
    detail.maxMemory > detail.memory &&
    TEMPLATE_BUILD_TARGET_MEMORY_MIB > detail.memory
  ) {
    const clamped = Math.min(detail.maxMemory, TEMPLATE_BUILD_TARGET_MEMORY_MIB)
    const stepped = Math.floor(clamped / MEMORY_STEP_MIB) * MEMORY_STEP_MIB
    if (stepped >= detail.memory && stepped <= detail.maxMemory && stepped !== detail.memory) {
      result.memory = stepped
    }
  }
  return result
}

export interface BuildQueueWaitInfo {
  retryAfterSeconds: number
  scope: 'workspace' | 'node'
}

/**
 * Recognizes a retryable `429` template-build queue response so the Build Image
 * Studio can display a calm queued state and retry automatically.
 */
export function parseBuildQueueBusyError(cause: unknown): BuildQueueWaitInfo | null {
  if (!cause || typeof cause !== 'object') return null
  const err = cause as { status?: unknown; retryAfterSeconds?: unknown; details?: unknown }
  if (err.status !== 429) return null
  const details = err.details as { reason?: unknown; scope?: unknown } | undefined
  if (details?.reason !== 'template_build_queue') return null
  const retryAfterSeconds =
    typeof err.retryAfterSeconds === 'number' && Number.isFinite(err.retryAfterSeconds) && err.retryAfterSeconds > 0
      ? Math.min(30, Math.max(1, Math.round(err.retryAfterSeconds)))
      : 5
  const scope = details.scope === 'workspace' ? 'workspace' : 'node'
  return { retryAfterSeconds, scope }
}

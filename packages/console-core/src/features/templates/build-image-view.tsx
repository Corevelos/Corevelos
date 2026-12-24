import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  ArrowRight,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Container,
  ExternalLink,
  FileArchive,
  FolderOpen,
  HardDrive,
  Play,
  RefreshCw,
  Server,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { z } from 'zod'

import {
  CreateTemplateBodySchema,
  CreateTemplateFromSandboxBodySchema,
  DOCKER_TEMPLATE_INPUT_ROOT,
  DOCKER_TEMPLATE_MAX_BYTES,
  PrepareDockerTemplateBodySchema,
  TemplateBuildJobSchema,
  type PrepareDockerTemplateBody,
  type TemplateBuildJob,
  type TemplateBuildStatus,
  type TemplateSummary,
} from '@corevelos/contract'

import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Spinner } from '../../components/ui/spinner'
import { Switch } from '../../components/ui/switch'
import { ChoiceCard, FormSection, SegmentedControl } from '../sandboxes/create-vm/form-primitives'
import { useActiveProject, useCurrentWorkspaceId } from '../workspace/workspace-state'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { useSandboxes, useTemplateBuildCapabilities, useTemplates } from '../../lib/api/core-hooks'
import { describeError, isApiError, isNotFound, isRetryable } from '../../lib/api/errors'
import { dockerContextFiles, dockerInputManifest, type DockerInputFile } from '../../lib/docker-template-inputs'
import { truncateId } from '../../lib/format'
import { parseKeyValues, parseLines, parsePorts } from '../../lib/key-values'
import {
  STARTER_RECIPES,
  TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS,
  buildPhaseSteps,
  buildRecipeExecutionCommand,
  eligibleCaptureSandboxes,
  formatBinarySize,
  parseBuildQueueBusyError,
  resolveDefaultBuildMode,
  resolveTemplateBuildSizing,
  validateOptionalAlias,
  type TemplateBuildMode,
  type TemplateBuildSizingProfile,
} from '../../lib/template-builder'
import { sandboxDefaultTemplate, templateName } from '../../lib/templates'
import { cn } from '../../lib/utils'
import { ConsoleLink } from '../../runtime/console-link'

const DockerRecoverySchema = z.object({
  buildId: z.uuid(),
  createKey: z.uuid(),
  captureKey: z.uuid(),
  name: z.string(),
  alias: z.string().optional(),
  sandboxId: z.string().optional(),
  manifest: PrepareDockerTemplateBodySchema.optional(),
  templateId: z.string().optional(),
  cpu: z.number().int().positive().optional(),
  memory: z.number().int().positive().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
  stage: z.enum(['uploading', 'building', 'prepared', 'capturing', 'complete']),
  job: TemplateBuildJobSchema.optional(),
})
type DockerRecovery = z.infer<typeof DockerRecoverySchema>

function readDockerRecovery(key: string): DockerRecovery | null {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
    const parsed = DockerRecoverySchema.safeParse(JSON.parse(raw ?? 'null'))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function optionalNumber(text: string): number | undefined {
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : Number(trimmed)
}

function optionalText(text: string): string | undefined {
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

interface ActiveExecution {
  mode: TemplateBuildMode
  sandboxId?: string
  stage:
    | 'queued'
    | 'creating-vm'
    | 'running-script'
    | 'uploading'
    | 'preparing-docker'
    | 'awaiting-capture'
    | 'capturing'
    | 'polling'
    | 'aliasing'
    | 'cleaning'
    | 'ready'
    | 'failed'
  summary: string
  log: string
  job?: TemplateBuildJob
  buildStatus?: TemplateBuildStatus
  appliedAlias?: string
  cleanedUp?: boolean
  error?: string
}

export function BuildImageView({
  onClose,
  onStarted,
  onCreateVm,
}: {
  onClose: () => void
  onStarted: (job: TemplateBuildJob) => void
  onCreateVm: (templateId: string) => void
}) {
  const formId = useId()
  const workspace = useCurrentWorkspaceId()
  const activeProject = useActiveProject()
  const project = activeProject.activeProject
  const projectId = activeProject.activeProjectId
  const queryClient = useQueryClient()

  const capabilities = useTemplateBuildCapabilities(true)
  const allTemplates = useTemplates({ kind: 'template', source: 'all' })
  const runningSandboxes = useSandboxes(
    { state: 'running', ...(projectId ? { projectId } : {}) },
    { enabled: true },
  )

  const readyTemplates = useMemo(
    () => (allTemplates.data ?? []).filter((tpl) => tpl.status.toUpperCase() === 'READY'),
    [allTemplates.data],
  )
  const defaultBase = useMemo(
    () => sandboxDefaultTemplate(readyTemplates) ?? readyTemplates[0],
    [readyTemplates],
  )
  const dockerBase = useMemo(
    () =>
      readyTemplates.find(
        (tpl) => tpl.source === 'platform' && tpl.aliases.includes('corevelos-docker'),
      ),
    [readyTemplates],
  )
  const eligibleBuildVms = useMemo(
    () => eligibleCaptureSandboxes(runningSandboxes.data ?? []),
    [runningSandboxes.data],
  )

  const dockerStorageKey = `corevelos.docker-template.v1:${workspace}:${projectId}`
  const [dockerRecovery, setDockerRecovery] = useState<DockerRecovery | null>(() =>
    readDockerRecovery(dockerStorageKey),
  )
  const dockerRecoveryRef = useRef(dockerRecovery)

  const [mode, setMode] = useState<TemplateBuildMode>(() =>
    dockerRecovery ? 'docker' : resolveDefaultBuildMode(capabilities.data),
  )
  const modePickedRef = useRef(Boolean(dockerRecovery))

  useEffect(() => {
    if (!modePickedRef.current && capabilities.data) {
      setMode(resolveDefaultBuildMode(capabilities.data))
    }
  }, [capabilities.data])

  // ── Shared identity fields ───────────────────────────────────────────────
  const [templateNameInput, setTemplateNameInput] = useState(dockerRecovery?.name ?? '')
  const [aliasInput, setAliasInput] = useState(dockerRecovery?.alias ?? '')
  const [autoCleanup, setAutoCleanup] = useState(true)
  const [buildSizeProfile, setBuildSizeProfile] = useState<TemplateBuildSizingProfile>('base')

  // ── Recipe mode (Base + Setup Script) ────────────────────────────────────
  const [recipeBaseId, setRecipeBaseId] = useState('')
  const [selectedPresetId, setSelectedPresetId] = useState('python-uv')
  const [setupScript, setSetupScript] = useState(STARTER_RECIPES[0]!.setupScript)
  const [verifyCommand, setVerifyCommand] = useState(STARTER_RECIPES[0]!.verifyCommand)
  const [recipeAttested, setRecipeAttested] = useState(false)

  useEffect(() => {
    if (!recipeBaseId && defaultBase) {
      setRecipeBaseId(defaultBase.templateId)
    }
  }, [recipeBaseId, defaultBase])

  // ── Docker mode ──────────────────────────────────────────────────────────
  const [dockerSource, setDockerSource] = useState<PrepareDockerTemplateBody['source']>(
    dockerRecovery?.manifest?.source ?? 'context',
  )
  const [dockerFiles, setDockerFiles] = useState<DockerInputFile[]>([])
  const [dockerExcluded, setDockerExcluded] = useState<string[]>([])
  const [dockerImageRef, setDockerImageRef] = useState(dockerRecovery?.manifest?.image ?? '')
  const [dockerfilePath, setDockerfilePath] = useState(
    dockerRecovery?.manifest?.dockerfile ?? 'Dockerfile',
  )
  const [dockerReviewed, setDockerReviewed] = useState(false)
  const [dockerPreparedConfirm, setDockerPreparedConfirm] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)

  // ── Capture existing VM mode ─────────────────────────────────────────────
  const [captureSandboxId, setCaptureSandboxId] = useState('')
  const [capturePrepared, setCapturePrepared] = useState(false)
  const [captureKey, setCaptureKey] = useState(() => crypto.randomUUID())

  useEffect(() => {
    setCaptureKey(crypto.randomUUID())
  }, [captureSandboxId, templateNameInput])
  const [launchingBuildVm, setLaunchingBuildVm] = useState(false)
  const [launchBuildVmError, setLaunchBuildVmError] = useState('')
  const [showManualSandboxId, setShowManualSandboxId] = useState(false)

  // ── Direct OCI Import mode ───────────────────────────────────────────────
  const [ociImage, setOciImage] = useState('')
  const [ociInjectEnvd, setOciInjectEnvd] = useState(false)
  const [ociCpu, setOciCpu] = useState('')
  const [ociMemory, setOciMemory] = useState('')
  const [ociMaxCpu, setOciMaxCpu] = useState('')
  const [ociMaxMemory, setOciMaxMemory] = useState('')
  const [ociLayer, setOciLayer] = useState('1G')
  const [ociEnvText, setOciEnvText] = useState('')
  const [ociCommandText, setOciCommandText] = useState('')
  const [ociArgsText, setOciArgsText] = useState('')
  const [ociPortsText, setOciPortsText] = useState('')
  const [ociProbePort, setOciProbePort] = useState('')
  const [ociProbePath, setOciProbePath] = useState('')
  const [ociInternet, setOciInternet] = useState(true)
  const [ociRegistryUsername, setOciRegistryUsername] = useState('')
  const [ociRegistryPassword, setOciRegistryPassword] = useState('')
  const [ociAdvancedOpen, setOciAdvancedOpen] = useState(false)
  const [ociFieldErrors, setOciFieldErrors] = useState<Record<string, string>>({})

  useEffect(() => {
    if (capabilities.data?.ociGuestAgentInjection && !capabilities.data?.ociImport) {
      setOciInjectEnvd(true)
    }
  }, [capabilities.data])

  // ── Live execution state ─────────────────────────────────────────────────
  const [execution, setExecution] = useState<ActiveExecution | null>(null)
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const abortRef = useRef<AbortController | null>(null)

  const saveDockerRecovery = (next: DockerRecovery | null) => {
    if (typeof localStorage !== 'undefined') {
      if (next) localStorage.setItem(dockerStorageKey, JSON.stringify(next))
      else localStorage.removeItem(dockerStorageKey)
    }
    dockerRecoveryRef.current = next
    setDockerRecovery(next)
  }

  useEffect(() => {
    const next = readDockerRecovery(dockerStorageKey)
    dockerRecoveryRef.current = next
    setDockerRecovery(next)
    setDockerFiles([])
    setDockerExcluded([])
    setDockerReviewed(false)
    setDockerPreparedConfirm(false)
    if (next) {
      setDockerSource(next.manifest?.source ?? 'context')
      setDockerImageRef(next.manifest?.image ?? '')
      setDockerfilePath(next.manifest?.dockerfile ?? 'Dockerfile')
      setTemplateNameInput(next.name)
      setAliasInput(next.alias ?? '')
    }
    return () => abortRef.current?.abort()
  }, [dockerStorageKey])

  useEffect(() => () => abortRef.current?.abort(), [])

  const dockerPreparation = useQuery({
    queryKey: [
      'docker-template-preparation',
      workspace,
      projectId,
      dockerRecovery?.sandboxId,
      dockerRecovery?.buildId,
    ],
    queryFn: ({ signal }) =>
      api.dockerTemplatePreparation(dockerRecovery!.sandboxId!, dockerRecovery!.buildId, signal),
    enabled:
      mode === 'docker' &&
      Boolean(dockerRecovery?.sandboxId) &&
      ['building', 'prepared'].includes(dockerRecovery?.stage ?? ''),
    refetchInterval: (query) =>
      query.state.data?.state === 'ready' || query.state.data?.state === 'failed' ? false : 3000,
    retry: false,
  })

  useEffect(() => {
    if (dockerPreparation.data?.state === 'ready') {
      if (dockerRecovery?.stage === 'building') {
        saveDockerRecovery({ ...dockerRecovery, stage: 'prepared' })
      }
      setExecution((prev) =>
        prev && prev.mode === 'docker' && prev.stage === 'preparing-docker'
          ? {
              ...prev,
              stage: 'awaiting-capture',
              summary: 'Docker image prepared. Verify and capture below.',
              log: dockerPreparation.data?.log || prev.log,
            }
          : prev,
      )
    } else if (dockerPreparation.data?.state === 'failed') {
      setExecution((prev) =>
        prev && prev.mode === 'docker' && prev.stage === 'preparing-docker'
          ? {
              ...prev,
              stage: 'failed',
              summary: 'Docker image preparation failed.',
              log: dockerPreparation.data?.log || prev.log,
              error: dockerPreparation.data?.message ?? 'Docker preparation failed inside the build VM.',
            }
          : prev,
      )
    }
  }, [dockerPreparation.data, dockerRecovery]) // eslint-disable-line react-hooks/exhaustive-deps

  const canCapture = capabilities.data?.sandboxCapture === true
  const canOciDirect = capabilities.data?.ociImport === true
  const canOciInject = capabilities.data?.ociGuestAgentInjection === true
  const canOci = canOciDirect || canOciInject
  const archived = Boolean(project?.archivedAt)
  const aliasValidationError = validateOptionalAlias(aliasInput)

  const formatErr = (cause: unknown): string => {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      return 'Stopped waiting. Any allocated temporary build VM is retained until you clean it up.'
    }
    if (cause instanceof Error && !isApiError(cause)) return cause.message
    const detail = describeError(cause)
    return [detail.title, detail.hint].filter(Boolean).join(' ')
  }

  /** Polls a template build job until ready or failed, optionally aliasing and cleaning up the temp VM. */
  const pollAndFinalizeBuild = async (params: {
    mode: TemplateBuildMode
    job: TemplateBuildJob
    tempSandboxId?: string
    alias?: string
    cleanupTempVm: boolean
    priorLog: string
    signal: AbortSignal
  }) => {
    let lastStatus: TemplateBuildStatus | undefined
    let consecutiveErrors = 0
    let consecutiveUnknown = 0
    while (true) {
      params.signal.throwIfAborted()
      let status: TemplateBuildStatus
      try {
        status = await api.templateBuildStatus(params.job.templateId, params.job.buildId, params.signal)
        consecutiveErrors = 0
      } catch (pollCause) {
        params.signal.throwIfAborted()
        consecutiveErrors += 1
        if (!isRetryable(pollCause) || consecutiveErrors > 3) throw pollCause
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 3500)
          params.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(new DOMException('Aborted', 'AbortError'))
            },
            { once: true },
          )
        })
        continue
      }
      lastStatus = status
      if (status.state === 'unknown') {
        consecutiveUnknown += 1
        if (consecutiveUnknown >= 5) {
          setExecution((prev) =>
            prev
              ? {
                  ...prev,
                  stage: 'failed',
                  job: params.job,
                  buildStatus: status,
                  summary: 'Build status could not be confirmed.',
                  error:
                    status.message ??
                    'The runtime reported an unrecognised build state. Check status on the Templates page before deleting the build VM.',
                }
              : prev,
          )
          return
        }
      } else {
        consecutiveUnknown = 0
      }
      setExecution((prev) =>
        prev
          ? {
              ...prev,
              stage: status.state === 'failed' ? 'failed' : 'polling',
              job: params.job,
              buildStatus: status,
              summary:
                status.state === 'ready'
                  ? 'Snapshot ready.'
                  : status.state === 'failed'
                    ? 'Template build failed.'
                    : `Building template (${status.progress}%) — ${status.message ?? status.status}`,
              error: status.state === 'failed' ? (status.message ?? 'Upstream reported build failure.') : undefined,
            }
          : prev,
      )
      if (status.state === 'ready') break
      if (status.state === 'failed') {
        const logs = await api
          .templateBuildLogs(params.job.templateId, params.job.buildId, params.signal)
          .catch(() => undefined)
        const logTail = logs?.lines.length
          ? `${params.priorLog}${params.priorLog ? '\n' : ''}${logs.lines.join('\n')}`
          : params.priorLog
        const failureMessage =
          status.diagnostics?.cause ?? status.message ?? 'Template build failed on the runtime.'
        const failureHint = status.diagnostics?.hint
        setExecution((prev) =>
          prev
            ? {
                ...prev,
                stage: 'failed',
                log: logTail,
                error: failureHint ? `${failureMessage} (${failureHint})` : failureMessage,
              }
            : prev,
        )
        return
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 3500)
        params.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      })
    }

    let appliedAlias: string | undefined
    const trimmedAlias = params.alias?.trim()
    if (trimmedAlias) {
      setExecution((prev) =>
        prev ? { ...prev, stage: 'aliasing', summary: `Assigning alias "${trimmedAlias}"…` } : prev,
      )
      try {
        await api.setTemplateAlias(params.job.templateId, { alias: trimmedAlias }, params.signal)
        appliedAlias = trimmedAlias
      } catch (aliasCause) {
        // Build itself succeeded — surface alias issue cleanly without losing template.
        setExecution((prev) =>
          prev
            ? {
                ...prev,
                error: `Template is ready, but alias "${trimmedAlias}" could not be assigned: ${formatErr(aliasCause)}`,
              }
            : prev,
        )
      }
    }

    let cleanedUp = false
    if (params.tempSandboxId && params.cleanupTempVm) {
      setExecution((prev) =>
        prev ? { ...prev, stage: 'cleaning', summary: 'Cleaning up temporary build VM…' } : prev,
      )
      try {
        await api.deleteSandbox(params.tempSandboxId)
        cleanedUp = true
      } catch (cleanupCause) {
        if (isNotFound(cleanupCause)) cleanedUp = true
      }
    }

    void queryClient.invalidateQueries({ queryKey: ['templates'] })
    void queryClient.invalidateQueries({ queryKey: ['sandboxes'] })

    setExecution((prev) =>
      prev
        ? {
            ...prev,
            stage: 'ready',
            buildStatus: lastStatus,
            appliedAlias,
            cleanedUp,
            summary: cleanedUp
              ? 'Template is ready and the temporary build VM was cleaned up.'
              : 'Template is ready in your catalog.',
          }
        : prev,
    )
  }

  /**
   * Allocates a temporary template-build VM (20-minute bounded lifetime).
   * Defaults to the base template's native size so captured snapshots stay
   * bootable on Free Trial (1 vCPU / 2 GiB) and can scale up via hotplug at
   * launch; when `buildSizeProfile === 'performance'`, scales up to Railpack's
   * 2 vCPU / 6 GiB build size on hotplug-enabled templates. Automatically waits
   * and retries when the build queue reports a retryable `429` queue slot wait.
   */
  const createBuildVmWithQueue = async (
    params: {
      template: string
      projectId?: string
      timeoutSeconds: number
      idempotencyKey: string
      sizingOverride?: { cpu?: number; memory?: number }
      signal?: AbortSignal
      onQueued?: (attempt: number, retryAfterSeconds: number, scope: 'workspace' | 'node') => void
    },
  ) => {
    const sizing =
      params.sizingOverride ??
      resolveTemplateBuildSizing(
        buildSizeProfile === 'performance'
          ? await api.getTemplate(params.template, params.signal).catch(() => undefined)
          : undefined,
        buildSizeProfile,
      )
    const maxAttempts = 24
    for (let attempt = 1; ; attempt++) {
      try {
        return await api.createSandbox(
          {
            template: params.template,
            ...(params.projectId ? { projectId: params.projectId } : {}),
            ...sizing,
            timeoutSeconds: params.timeoutSeconds,
            autoPause: false,
            exposure: 'restricted',
            metadata: { 'corevelos.templateBuild': 'true' },
          },
          params.signal,
          params.idempotencyKey,
        )
      } catch (cause) {
        const queued = parseBuildQueueBusyError(cause)
        if (!queued || attempt >= maxAttempts) throw cause
        params.onQueued?.(attempt, queued.retryAfterSeconds, queued.scope)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, queued.retryAfterSeconds * 1000)
          params.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(new DOMException('Aborted', 'AbortError'))
            },
            { once: true },
          )
        })
      }
    }
  }

  // ── Mode 1 handler: Base + Setup Script ──────────────────────────────────
  const runRecipeBuild = async () => {
    if (busy || !canCapture || archived || !recipeBaseId || !recipeAttested || aliasValidationError) return
    if (!setupScript.trim()) {
      setFormError('Enter at least one setup command before building.')
      return
    }
    setFormError('')
    setBusy(true)
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal
    let tempSandboxId: string | undefined
    let accumulatedLog = ''

    try {
      const limits = await api.limits(signal)
      const timeoutSeconds = Math.min(TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS, limits.maxSandboxTimeoutSeconds)
      setExecution({
        mode: 'recipe',
        stage: 'creating-vm',
        summary: 'Starting isolated temporary build VM…',
        log:
          buildSizeProfile === 'performance'
            ? '==> Allocating temporary build VM (corevelos.templateBuild=true, build boost up to 2 vCPU / 6 GiB)\n'
            : '==> Allocating temporary build VM (corevelos.templateBuild=true, base template size)\n',
      })
      const created = await createBuildVmWithQueue({
        template: recipeBaseId,
        ...(projectId ? { projectId } : {}),
        timeoutSeconds,
        idempotencyKey: crypto.randomUUID(),
        signal,
        onQueued: (attempt, waitSec, scope) => {
          setExecution((prev) => ({
            mode: 'recipe',
            stage: 'queued',
            summary:
              scope === 'workspace'
                ? `Queued — waiting for this workspace’s active build slot to clear (retrying in ${waitSec}s, attempt ${attempt})…`
                : `Queued — waiting for a build slot on the cluster (retrying in ${waitSec}s, attempt ${attempt})…`,
            log: `${prev?.log ?? ''}==> Build slot busy (${scope}); waiting ${waitSec}s…\n`,
          }))
        },
      })
      tempSandboxId = created.sandboxId
      accumulatedLog = `==> Build VM ready: ${tempSandboxId}\n==> Running setup script…\n`
      setExecution({
        mode: 'recipe',
        sandboxId: tempSandboxId,
        stage: 'running-script',
        summary: 'Running setup & verification commands inside build VM…',
        log: accumulatedLog,
      })

      const command = buildRecipeExecutionCommand(setupScript, verifyCommand)
      const cmdResult = await api.runCommand(
        tempSandboxId,
        {
          command,
          timeoutMs: Math.min(300_000, limits.maxCommandTimeoutMs),
        },
        signal,
      )
      const output = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n').trim()
      accumulatedLog += `${output || '(no output)'}\n==> Exit code: ${cmdResult.exitCode}\n`
      if (cmdResult.exitCode !== 0) {
        setExecution({
          mode: 'recipe',
          sandboxId: tempSandboxId,
          stage: 'failed',
          summary: `Setup script exited with code ${cmdResult.exitCode}.`,
          log: accumulatedLog,
          error: `Setup script failed with exit code ${cmdResult.exitCode}. Open the temporary build VM to inspect, or delete it below.`,
        })
        return
      }

      accumulatedLog += '==> Committing build VM snapshot to private template…\n'
      setExecution({
        mode: 'recipe',
        sandboxId: tempSandboxId,
        stage: 'capturing',
        summary: 'Submitting template snapshot capture…',
        log: accumulatedLog,
      })

      const job = await api.captureTemplate(
        {
          sandboxId: tempSandboxId,
          ...(optionalText(templateNameInput) ? { name: optionalText(templateNameInput) } : {}),
          prepared: true,
        },
        crypto.randomUUID(),
        signal,
      )
      accumulatedLog += `==> Capture job accepted: ${job.templateId} (build ${job.buildId})\n`
      setExecution({
        mode: 'recipe',
        sandboxId: tempSandboxId,
        stage: 'polling',
        job,
        summary: 'Snapshotting template…',
        log: accumulatedLog,
      })

      await pollAndFinalizeBuild({
        mode: 'recipe',
        job,
        tempSandboxId,
        alias: aliasInput,
        cleanupTempVm: autoCleanup,
        priorLog: accumulatedLog,
        signal,
      })
    } catch (cause) {
      setExecution((prev) => ({
        mode: 'recipe',
        sandboxId: tempSandboxId ?? prev?.sandboxId,
        stage: 'failed',
        summary: 'Build interrupted.',
        log: prev?.log ?? accumulatedLog,
        job: prev?.job,
        error: formatErr(cause),
      }))
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  // ── Mode 2 handlers: Docker / Dockerfile ─────────────────────────────────
  const selectDockerFiles = (selected: FileList | null, folder: boolean) => {
    if (!selected || selected.length === 0) return
    try {
      const incoming = Array.from(selected)
      const selection =
        dockerSource === 'archive'
          ? { paths: incoming.map((file) => file.name), excluded: [] }
          : dockerContextFiles(incoming, folder)
      const byPath = new Map(
        incoming.map((file) => {
          const original = folder ? (file.webkitRelativePath || file.name) : file.name
          const key = folder && original.includes('/') ? original.slice(original.indexOf('/') + 1) : original
          return [key, file]
        }),
      )
      setDockerFiles(
        selection.paths.map((path) => ({
          path,
          file: byPath.get(path)!,
          executable:
            dockerRecoveryRef.current?.manifest?.files.find((file) => file.path === path)?.executable ??
            false,
        })),
      )
      setDockerExcluded(selection.excluded)
      setDockerReviewed(false)
      setFormError('')
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : 'Invalid file selection.')
    }
  }

  const runDockerPrepare = async () => {
    if (busy || !dockerReviewed || !dockerBase || !canCapture || !workspace || aliasValidationError) {
      return
    }
    setBusy(true)
    setFormError('')
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal

    try {
      const limits = await api.limits(signal)
      setExecution({
        mode: 'docker',
        stage: 'uploading',
        summary: 'Validating & hashing inputs…',
        log: '==> Hashing selected inputs…\n',
      })
      const manifest = await dockerInputManifest(dockerSource, dockerFiles, {
        image: dockerImageRef,
        dockerfile: dockerfilePath,
        chunkBytes: limits.maxUploadBytes,
        signal,
        progress: (bytes, total) =>
          setExecution((prev) =>
            prev
              ? {
                  ...prev,
                  summary: `Verifying inputs (${Math.round((bytes / Math.max(1, total)) * 100)}%)…`,
                }
              : prev,
          ),
      })
      if (new TextEncoder().encode(JSON.stringify(manifest)).byteLength > limits.bodyLimitBytes) {
        throw new Error('The file manifest exceeds this deployment’s JSON request limit. Select fewer files.')
      }

      const existingRecord = dockerRecoveryRef.current
      const resolvedSizing = existingRecord
        ? {
            ...(existingRecord.cpu === undefined ? {} : { cpu: existingRecord.cpu }),
            ...(existingRecord.memory === undefined ? {} : { memory: existingRecord.memory }),
          }
        : resolveTemplateBuildSizing(
            buildSizeProfile === 'performance'
              ? await api.getTemplate(dockerBase.templateId, signal).catch(() => undefined)
              : undefined,
            buildSizeProfile,
          )
      let record: DockerRecovery = existingRecord ?? {
        buildId: crypto.randomUUID(),
        createKey: crypto.randomUUID(),
        captureKey: crypto.randomUUID(),
        name: templateNameInput.trim(),
        ...(aliasInput.trim() ? { alias: aliasInput.trim() } : {}),
        templateId: dockerBase.templateId,
        ...resolvedSizing,
        timeoutSeconds: Math.min(TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS, limits.maxSandboxTimeoutSeconds),
        stage: 'uploading',
      }
      if (record.manifest && JSON.stringify(record.manifest) !== JSON.stringify(manifest)) {
        throw new Error(
          'Reselect the original files and settings to continue this upload, or delete the build VM and start again.',
        )
      }
      record = { ...record, manifest }
      saveDockerRecovery(record)

      if (!record.sandboxId) {
        setExecution({
          mode: 'docker',
          stage: 'creating-vm',
          summary: 'Starting temporary Docker build VM…',
          log:
            buildSizeProfile === 'performance'
              ? '==> Allocating temporary Docker build VM (build boost up to 2 vCPU / 6 GiB)…\n'
              : '==> Allocating temporary Docker build VM (base template size)…\n',
        })
        const sandbox = await createBuildVmWithQueue({
          template: record.templateId ?? dockerBase.templateId,
          ...(projectId ? { projectId } : {}),
          timeoutSeconds: Math.min(record.timeoutSeconds ?? TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS, TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS),
          idempotencyKey: record.createKey,
          sizingOverride: resolvedSizing,
          signal,
          onQueued: (attempt, waitSec, scope) => {
            setExecution((prev) => ({
              mode: 'docker',
              stage: 'queued',
              summary:
                scope === 'workspace'
                  ? `Queued — waiting for this workspace’s active build slot to clear (retrying in ${waitSec}s, attempt ${attempt})…`
                  : `Queued — waiting for a build slot on the cluster (retrying in ${waitSec}s, attempt ${attempt})…`,
              log: `${prev?.log ?? ''}==> Build slot busy (${scope}); waiting ${waitSec}s…\n`,
            }))
          },
        })
        record = { ...record, sandboxId: sandbox.sandboxId }
        saveDockerRecovery(record)
      }

      const id = record.sandboxId!
      if (dockerFiles.length > 0) {
        await api.makeDirectory(id, { path: `${DOCKER_TEMPLATE_INPUT_ROOT}/${record.buildId}` }, signal)
        let sent = 0
        const total = dockerFiles.reduce((sum, file) => sum + file.file.size, 0)
        for (let i = 0; i < dockerFiles.length; i++) {
          let offset = 0
          for (let part = 0; part < manifest.files[i]!.chunks.length; part++) {
            const chunk = manifest.files[i]!.chunks[part]!
            await api.uploadFile(
              id,
              `${DOCKER_TEMPLATE_INPUT_ROOT}/${record.buildId}/${i}-${part}`,
              dockerFiles[i]!.file.slice(offset, offset + chunk.bytes),
              {
                signal,
                onProgress: (p) =>
                  setExecution((prev) =>
                    prev
                      ? {
                          ...prev,
                          sandboxId: id,
                          stage: 'uploading',
                          summary: `Uploading context (${Math.round(((sent + p.loaded) / Math.max(1, total)) * 100)}%)…`,
                        }
                      : prev,
                  ),
              },
            )
            offset += chunk.bytes
            sent += chunk.bytes
          }
        }
      }

      saveDockerRecovery({ ...record, stage: 'building' })
      setExecution({
        mode: 'docker',
        sandboxId: id,
        stage: 'preparing-docker',
        summary: 'Building / pulling Docker image inside temporary build VM…',
        log: `==> Build VM: ${id}\n==> Starting isolated Docker image preparation…\n`,
      })
      await api.prepareDockerTemplate(id, record.buildId, manifest, signal)
      await dockerPreparation.refetch()
    } catch (cause) {
      const msg = formatErr(cause)
      setFormError(msg)
      setExecution((prev) =>
        prev
          ? { ...prev, stage: 'failed', error: msg }
          : { mode: 'docker', stage: 'failed', summary: 'Preparation failed.', log: '', error: msg },
      )
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  const runDockerCapture = async () => {
    const record = dockerRecoveryRef.current
    if (!record?.sandboxId || busy || (!dockerPreparedConfirm && record.stage !== 'capturing')) return
    setBusy(true)
    setFormError('')
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal

    try {
      saveDockerRecovery({ ...record, stage: 'capturing' })
      setExecution({
        mode: 'docker',
        sandboxId: record.sandboxId,
        stage: 'capturing',
        summary: 'Stopping Docker daemon cleanly and capturing template snapshot…',
        log: dockerPreparation.data?.log ?? '',
      })
      const job = await api.captureTemplate(
        {
          sandboxId: record.sandboxId,
          dockerBuildId: record.buildId,
          ...(record.name ? { name: record.name } : {}),
          prepared: true,
        },
        record.captureKey,
        signal,
      )
      signal.throwIfAborted()
      saveDockerRecovery({ ...record, stage: 'complete', job })

      await pollAndFinalizeBuild({
        mode: 'docker',
        job,
        tempSandboxId: record.sandboxId,
        alias: record.alias || aliasInput,
        cleanupTempVm: autoCleanup,
        priorLog: dockerPreparation.data?.log ?? '',
        signal,
      })

      if (autoCleanup) {
        saveDockerRecovery(null)
        setDockerFiles([])
        setDockerPreparedConfirm(false)
      }
    } catch (cause) {
      if (isApiError(cause) && cause.code === 'template_source_invalid') {
        saveDockerRecovery({ ...record, stage: 'prepared' })
        setDockerPreparedConfirm(false)
      }
      const msg = formatErr(cause)
      setFormError(msg)
      setExecution((prev) =>
        prev ? { ...prev, stage: 'failed', error: msg } : null,
      )
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  const removeDockerBuildVm = async () => {
    const record = dockerRecoveryRef.current
    if (busy || record?.stage === 'capturing') return
    setBusy(true)
    setFormError('')
    try {
      if (record?.job) {
        const status = await api.templateBuildStatus(record.job.templateId, record.job.buildId)
        if (!['ready', 'failed'].includes(status.state)) {
          throw new Error('Keep the temporary build VM running until template capture finishes.')
        }
      }
      let sourceId = record?.sandboxId
      if (record && !sourceId && record.templateId) {
        try {
          const source = await api.createSandbox(
            {
              template: record.templateId,
              ...(projectId ? { projectId } : {}),
              ...(record.cpu === undefined ? {} : { cpu: record.cpu }),
              ...(record.memory === undefined ? {} : { memory: record.memory }),
              timeoutSeconds: Math.min(record.timeoutSeconds ?? TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS, TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS),
              autoPause: false,
              exposure: 'restricted',
              metadata: { 'corevelos.templateBuild': 'true' },
            },
            undefined,
            record.createKey,
          )
          sourceId = source.sandboxId
          saveDockerRecovery({ ...record, sandboxId: sourceId })
        } catch (reconcileCause) {
          // If creation was rejected before allocating a VM (e.g. quota, policy, validation),
          // allow clearing the local recovery record rather than trapping the user forever.
          if (isApiError(reconcileCause) && [400, 402, 403, 404, 409, 422, 429].includes(reconcileCause.status)) {
            sourceId = undefined
          } else {
            throw reconcileCause
          }
        }
      }
      if (sourceId) {
        try {
          await api.deleteSandbox(sourceId)
        } catch (cause) {
          if (!isNotFound(cause)) throw cause
        }
      }
      saveDockerRecovery(null)
      setDockerFiles([])
      setDockerPreparedConfirm(false)
      setExecution(null)
      void queryClient.invalidateQueries({ queryKey: ['sandboxes'] })
    } catch (cause) {
      setFormError(formatErr(cause))
    } finally {
      setBusy(false)
    }
  }

  // ── Mode 3 handlers: Capture existing build VM ───────────────────────────
  const launchInteractiveBuildVm = async () => {
    if (launchingBuildVm || !defaultBase || archived) return
    setLaunchingBuildVm(true)
    setLaunchBuildVmError('')
    try {
      const limits = await api.limits()
      const created = await createBuildVmWithQueue({
        template: recipeBaseId || defaultBase.templateId,
        ...(projectId ? { projectId } : {}),
        timeoutSeconds: Math.min(TEMPLATE_BUILD_MAX_TIMEOUT_SECONDS, limits.maxSandboxTimeoutSeconds),
        idempotencyKey: crypto.randomUUID(),
      })
      setCaptureSandboxId(created.sandboxId)
      setCapturePrepared(false)
      void queryClient.invalidateQueries({ queryKey: ['sandboxes'] })
    } catch (cause) {
      setLaunchBuildVmError(formatErr(cause))
    } finally {
      setLaunchingBuildVm(false)
    }
  }

  const runCaptureExisting = async () => {
    if (busy || !canCapture || !capturePrepared || aliasValidationError) return
    setFormError('')
    const parsed = CreateTemplateFromSandboxBodySchema.safeParse({
      sandboxId: captureSandboxId.trim(),
      name: optionalText(templateNameInput),
      prepared: capturePrepared,
    })
    if (!parsed.success) {
      setFormError(
        parsed.error.issues[0]?.message ?? 'Select a running build machine and confirm preparation.',
      )
      return
    }
    setBusy(true)
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal

    try {
      setExecution({
        mode: 'capture',
        sandboxId: parsed.data.sandboxId,
        stage: 'capturing',
        summary: 'Submitting template capture from running build machine…',
        log: `==> Capturing build machine ${parsed.data.sandboxId}…\n`,
      })
      const job = await api.captureTemplate(parsed.data, captureKey, signal)
      setCaptureKey(crypto.randomUUID())
      await pollAndFinalizeBuild({
        mode: 'capture',
        job,
        tempSandboxId: parsed.data.sandboxId,
        alias: aliasInput,
        cleanupTempVm: autoCleanup,
        priorLog: `==> Capture job accepted: ${job.templateId} (build ${job.buildId})\n`,
        signal,
      })
    } catch (cause) {
      const msg = formatErr(cause)
      setFormError(msg)
      setExecution((prev) =>
        prev ? { ...prev, stage: 'failed', error: msg } : null,
      )
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  // ── Mode 4 handler: Direct OCI Import ────────────────────────────────────
  const runOciImport = async () => {
    if (busy || !canOci || aliasValidationError) return
    setFormError('')
    const env = parseKeyValues(ociEnvText)
    const ports = parsePorts(ociPortsText)
    const fieldErrors: Record<string, string> = {}
    if (env.error !== undefined) fieldErrors.env = env.error
    if (ports.error !== undefined) fieldErrors.exposedPorts = ports.error

    const command = parseLines(ociCommandText)
    const args = parseLines(ociArgsText)
    const body = {
      projectId: projectId ?? undefined,
      image: ociImage.trim(),
      ...(ociInjectEnvd ? { injectGuestAgent: true } : {}),
      name: optionalText(templateNameInput),
      cpu: optionalNumber(ociCpu),
      memory: optionalNumber(ociMemory),
      maxCpu: optionalNumber(ociMaxCpu),
      maxMemory: optionalNumber(ociMaxMemory),
      writableLayerSize: ociLayer.trim(),
      env: env.values,
      command: command.length === 0 ? undefined : command,
      args: args.length === 0 ? undefined : args,
      exposedPorts: ports.ports,
      probePort: optionalNumber(ociProbePort),
      probePath: optionalText(ociProbePath),
      allowInternetAccess: ociInternet,
      registryUsername: optionalText(ociRegistryUsername),
      registryPassword: optionalText(ociRegistryPassword),
    }

    const parsed = CreateTemplateBodySchema.safeParse(body)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
    }
    setOciFieldErrors(fieldErrors)
    const advancedOciFields = [
      'maxCpu',
      'maxMemory',
      'env',
      'command',
      'args',
      'exposedPorts',
      'probePort',
      'probePath',
      'registryUsername',
      'registryPassword',
    ]
    if (advancedOciFields.some((field) => fieldErrors[field] !== undefined)) {
      setOciAdvancedOpen(true)
    }
    if (Object.keys(fieldErrors).length > 0 || !parsed.success) return

    setBusy(true)
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal

    try {
      setExecution({
        mode: 'oci',
        stage: 'capturing',
        summary: ociInjectEnvd
          ? 'Submitting OCI import with automatic guest-agent (envd) injection…'
          : 'Submitting direct OCI template build…',
        log: `==> Importing OCI image: ${parsed.data.image}\n`,
      })
      const job = await api.createTemplate(parsed.data, signal)
      await pollAndFinalizeBuild({
        mode: 'oci',
        job,
        alias: aliasInput,
        cleanupTempVm: false,
        priorLog: `==> OCI build job accepted: ${job.templateId} (build ${job.buildId})\n`,
        signal,
      })
    } catch (cause) {
      const msg = formatErr(cause)
      setFormError(msg)
      setExecution((prev) => (prev ? { ...prev, stage: 'failed', error: msg } : null))
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  const cleanupFailedTempVm = async () => {
    const id = execution?.sandboxId
    if (!id || busy) return
    setBusy(true)
    setFormError('')
    try {
      if (execution?.job) {
        const status = await api.templateBuildStatus(execution.job.templateId, execution.job.buildId)
        if (!['ready', 'failed'].includes(status.state)) {
          throw new Error('Keep the temporary build VM running until template capture finishes.')
        }
      }
      try {
        await api.deleteSandbox(id)
      } catch (cause) {
        if (!isNotFound(cause)) throw cause
      }
      setExecution((prev) =>
        prev
          ? {
              ...prev,
              cleanedUp: true,
              summary: 'Temporary build VM deleted.',
              log: `${prev.log}\n==> Deleted temporary build VM ${id}\n`,
            }
          : prev,
      )
      void queryClient.invalidateQueries({ queryKey: ['sandboxes'] })
    } catch (cause) {
      setFormError(formatErr(cause))
    } finally {
      setBusy(false)
    }
  }

  const dockerTotalBytes = dockerFiles.reduce((sum, entry) => sum + entry.file.size, 0)
  const dockerQuotaPct = Math.min(100, Math.round((dockerTotalBytes / DOCKER_TEMPLATE_MAX_BYTES) * 100))

  const liveJob = execution?.job ?? dockerRecovery?.job
  const liveSteps = execution?.buildStatus
    ? buildPhaseSteps(
        execution.buildStatus.state,
        execution.buildStatus.message,
        execution.buildStatus.progress,
      )
    : execution?.stage === 'ready'
      ? buildPhaseSteps('ready', 'READY', 100)
      : execution?.stage === 'failed'
        ? buildPhaseSteps('failed', execution.error, 0)
        : undefined

  return (
    <PageShell>
      <PageHeader>
        <div className="min-w-0 flex-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onClose}
            disabled={busy}
            className="-ml-2 mb-1.5 text-text-muted"
          >
            <ArrowLeft className="size-3.5" aria-hidden /> Templates
          </Button>
          <h1>Build a machine image</h1>
          <p>
            Build a reusable private template inside an isolated temporary MicroVM or import a
            compatible container image.
          </p>
        </div>
        {liveJob && !busy ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => onStarted(liveJob)}
          >
            Watch on Templates page <ArrowRight className="size-3.5" aria-hidden />
          </Button>
        ) : null}
      </PageHeader>

      <PageBody contentClassName="max-w-6xl">
        {archived ? (
          <Alert variant="warn" title="This project is archived">
            Switch to an active project in the workspace switcher before building a template.
          </Alert>
        ) : null}

        {capabilities.isError ? (
          <Alert variant="warn" title="Could not read template build capabilities">
            {describeError(capabilities.error).hint ??
              'Retry loading capabilities before allocating temporary build resources.'}
            <div className="mt-2">
              <Button type="button" variant="secondary" size="xs" onClick={() => void capabilities.refetch()}>
                <RefreshCw className="size-3.5" aria-hidden /> Retry check
              </Button>
            </div>
          </Alert>
        ) : !capabilities.isPending && !canCapture && !canOci ? (
          <Alert variant="warn" title="Template capture is not enabled on this deployment">
            <p className="text-xs leading-relaxed">
              This deployment currently reports <code className="font-mono">sandboxCapture: false</code>{' '}
              and <code className="font-mono">ociImport: false</code>. To enable private template
              builds in production, set{' '}
              <code className="font-mono">CUBE_TEMPLATE_CAPTURE_MODE=api</code> (with CubeAPI{' '}
              <code className="font-mono">/sandboxes/:id/commit</code>) or{' '}
              <code className="font-mono">CUBE_TEMPLATE_CAPTURE_MODE=master</code> on the API
              service. Published templates remain available for launching machines.
            </p>
          </Alert>
        ) : null}

        {formError ? (
          <Alert variant="danger" title="Build needs attention">
            {formError}
          </Alert>
        ) : null}

        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          {/* ── Left column: Cohesive numbered studio form ───────────────── */}
          <div className="divide-y divide-border-subtle rounded-lg border border-border-default bg-secondary-bg">
            {/* Step 1: Choose build method */}
            <FormSection
              step={1}
              labelledBy={`${formId}-method`}
              title="Choose how to build"
              description="Custom recipes and Docker builds run inside a temporary isolated build VM, freeze a snapshot, and clean up automatically."
            >
              <div role="radiogroup" aria-label="Template build method" className="grid gap-2.5 sm:grid-cols-2">
                <ChoiceCard
                  name={`${formId}-mode`}
                  value="recipe"
                  checked={mode === 'recipe'}
                  disabled={busy}
                  onSelect={() => {
                    modePickedRef.current = true
                    setMode('recipe')
                    setFormError('')
                  }}
                  icon={Terminal}
                  title="Base + setup script"
                  badge={canCapture ? <Badge variant="brand" size="sm">Recommended</Badge> : undefined}
                  description="Start from a ready base image, run setup commands in a temporary VM, and capture a fast-boot template."
                />
                <ChoiceCard
                  name={`${formId}-mode`}
                  value="docker"
                  checked={mode === 'docker'}
                  disabled={busy}
                  onSelect={() => {
                    modePickedRef.current = true
                    setMode('docker')
                    setFormError('')
                  }}
                  icon={Container}
                  title="Docker / Dockerfile"
                  badge={
                    dockerRecovery ? (
                      <Badge variant="info" size="sm">In progress</Badge>
                    ) : undefined
                  }
                  description="Upload a Dockerfile & folder, pull a public image, or load a docker save .tar inside a Docker build VM."
                />
                <ChoiceCard
                  name={`${formId}-mode`}
                  value="capture"
                  checked={mode === 'capture'}
                  disabled={busy}
                  onSelect={() => {
                    modePickedRef.current = true
                    setMode('capture')
                    setFormError('')
                  }}
                  icon={Server}
                  title="Capture build machine"
                  badge={
                    eligibleBuildVms.length > 0 ? (
                      <Badge variant="running" size="sm">{eligibleBuildVms.length} ready</Badge>
                    ) : undefined
                  }
                  description="Save a running build machine customized interactively via Terminal or autonomously by Velos Agent."
                />
                <ChoiceCard
                  name={`${formId}-mode`}
                  value="oci"
                  checked={mode === 'oci'}
                  disabled={busy || !canOci}
                  onSelect={() => {
                    modePickedRef.current = true
                    setMode('oci')
                    setFormError('')
                  }}
                  icon={CloudDownload}
                  title="Direct OCI import"
                  badge={
                    canOciInject ? (
                      <Badge variant="cyan" size="sm">Auto envd</Badge>
                    ) : !canOci ? (
                      <Badge variant="neutral" size="sm">Operator only</Badge>
                    ) : undefined
                  }
                  description={
                    canOci
                      ? 'Pull an OCI image directly into the template engine with optional automatic guest-agent injection.'
                      : 'Direct registry import is disabled on this deployment; use Base + setup script or Docker build instead.'
                  }
                />
              </div>
            </FormSection>

            {/* Step 2: Identity & Alias */}
            <FormSection
              step={2}
              labelledBy={`${formId}-identity`}
              title="Name and alias"
              description="Give this private template a readable label and an optional stable workspace alias."
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Template name"
                  hint="Shown in your Templates catalog. Private to this workspace/project."
                >
                  {(control) => (
                    <Input
                      {...control}
                      value={templateNameInput}
                      disabled={busy || Boolean(mode === 'docker' && dockerRecovery)}
                      maxLength={128}
                      placeholder="e.g. Python 3.12 + uv"
                      onChange={(event) => setTemplateNameInput(event.target.value)}
                    />
                  )}
                </Field>
                <Field
                  label="Private alias (optional)"
                  hint="Lowercase letters, digits, hyphens. Auto-assigned once Ready."
                  error={aliasValidationError}
                >
                  {(control) => (
                    <Input
                      {...control}
                      value={aliasInput}
                      disabled={busy}
                      spellCheck={false}
                      maxLength={64}
                      placeholder="e.g. python-uv-dev"
                      onChange={(event) => setAliasInput(event.target.value)}
                    />
                  )}
                </Field>
              </div>
              {mode !== 'oci' ? (
                <div className="mt-4 space-y-2 border-t border-border-subtle pt-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-xs font-medium text-text-primary">
                      Build VM &amp; template minimum size
                    </span>
                    <span className="text-[0.7rem] text-text-muted">
                      Snapshots preserve this size as the minimum boot floor (can scale up later).
                    </span>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="Build VM size profile"
                    className="grid gap-2.5 sm:grid-cols-2"
                  >
                    <button
                      type="button"
                      disabled={busy || Boolean(mode === 'docker' && dockerRecovery?.sandboxId)}
                      aria-pressed={buildSizeProfile === 'base'}
                      onClick={() => setBuildSizeProfile('base')}
                      className={cn(
                        'flex cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                        buildSizeProfile === 'base'
                          ? 'border-border-brand bg-surface-selected text-text-primary'
                          : 'border-border-default bg-surface-base text-text-secondary hover:bg-secondary-bg-hover hover:text-text-primary',
                      )}
                    >
                      <span className="flex items-center justify-between gap-2 font-medium text-text-primary">
                        <span>Base size (1 vCPU / 2 GiB)</span>
                        <Badge variant="brand" size="sm">Recommended</Badge>
                      </span>
                      <span className="text-[0.72rem] leading-snug text-text-muted">
                        Bootable on Free Trial &amp; all plans. Scale up to 16 vCPU / 32 GiB at launch with lowest snapshot storage.
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={busy || Boolean(mode === 'docker' && dockerRecovery?.sandboxId)}
                      aria-pressed={buildSizeProfile === 'performance'}
                      onClick={() => setBuildSizeProfile('performance')}
                      className={cn(
                        'flex cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                        buildSizeProfile === 'performance'
                          ? 'border-border-brand bg-surface-selected text-text-primary'
                          : 'border-border-default bg-surface-base text-text-secondary hover:bg-secondary-bg-hover hover:text-text-primary',
                      )}
                    >
                      <span className="flex items-center justify-between gap-2 font-medium text-text-primary">
                        <span>Build boost (2 vCPU / 6 GiB)</span>
                        <Badge variant="neutral" size="sm">Paid launch</Badge>
                      </span>
                      <span className="text-[0.72rem] leading-snug text-text-muted">
                        Faster heavy builds &amp; compiles. Permanently sets 2 vCPU / 6 GiB as the template’s minimum size.
                      </span>
                    </button>
                  </div>
                </div>
              ) : null}
            </FormSection>

            {/* Step 3: Mode-specific source configuration */}
            {mode === 'recipe' ? (
              <FormSection
                step={3}
                labelledBy={`${formId}-recipe`}
                title="Base template and setup script"
                description="Corevelos boots a clean disposable build VM, runs your script with set -euo pipefail, verifies it, and captures RAM + disk."
              >
                <div className="space-y-4">
                  <Field
                    label="Base template"
                    hint="Start from any Ready image in your catalog."
                    required
                  >
                    {() => (
                      <div className="grid max-h-64 gap-2 overflow-y-auto pr-0.5 sm:grid-cols-2">
                        {readyTemplates.map((tpl: TemplateSummary) => {
                          const selected = recipeBaseId === tpl.templateId
                          return (
                            <button
                              key={tpl.templateId}
                              type="button"
                              disabled={busy}
                              aria-pressed={selected}
                              onClick={() => setRecipeBaseId(tpl.templateId)}
                              className={cn(
                                'flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left text-xs transition-colors',
                                selected
                                  ? 'border-border-brand bg-surface-selected text-text-primary'
                                  : 'border-border-default bg-surface-base text-text-secondary hover:bg-secondary-bg-hover hover:text-text-primary',
                              )}
                            >
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-text-primary">
                                  {templateName(tpl)}
                                </span>
                                <span className="block truncate font-mono text-[0.7rem] text-text-faint">
                                  {tpl.aliases[0] ?? truncateId(tpl.templateId, 14, 4)}
                                </span>
                              </span>
                              {tpl.isDefault ? (
                                <Badge variant="neutral" size="sm">Default</Badge>
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </Field>

                  <div className="space-y-2">
                    <p className="text-xs font-medium text-text-secondary">Starter presets</p>
                    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Setup script presets">
                      {STARTER_RECIPES.map((preset) => {
                        const active = selectedPresetId === preset.id
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            disabled={busy}
                            aria-pressed={active}
                            onClick={() => {
                              setSelectedPresetId(preset.id)
                              setSetupScript(preset.setupScript)
                              setVerifyCommand(preset.verifyCommand)
                              if (preset.suggestedName && !templateNameInput.trim()) {
                                setTemplateNameInput(preset.suggestedName)
                              }
                            }}
                            className={cn(
                              'h-7 cursor-pointer rounded-md border px-2.5 text-xs font-medium transition-colors',
                              active
                                ? 'border-border-brand bg-surface-selected text-text-primary'
                                : 'border-border-default bg-surface-base text-text-secondary hover:bg-secondary-bg-hover hover:text-text-primary',
                            )}
                          >
                            {preset.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <Field
                    label="Setup commands (bash)"
                    hint="Clean caches before exiting. Never embed API keys or private credentials — snapshots preserve disk and memory."
                    required
                  >
                    {(control) => (
                      <Textarea
                        {...control}
                        rows={7}
                        spellCheck={false}
                        disabled={busy}
                        value={setupScript}
                        className="font-mono text-xs leading-5"
                        onChange={(event) => {
                          setSelectedPresetId('custom')
                          setSetupScript(event.target.value)
                        }}
                      />
                    )}
                  </Field>

                  <Field
                    label="Verification command (optional)"
                    hint="Runs right before capture; non-zero exit aborts capture before saving a broken template."
                  >
                    {(control) => (
                      <Input
                        {...control}
                        spellCheck={false}
                        disabled={busy}
                        value={verifyCommand}
                        className="font-mono text-xs"
                        placeholder="e.g. uv --version && python3 -c 'import httpx'"
                        onChange={(event) => setVerifyCommand(event.target.value)}
                      />
                    )}
                  </Field>

                  <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-base p-3.5">
                    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-text-secondary">
                      <span>
                        <span className="block font-medium text-text-primary">
                          Auto-delete temporary build VM after capture
                        </span>
                        <span className="text-text-muted">
                          Reclaims temporary compute as soon as the template reaches Ready.
                        </span>
                      </span>
                      <Switch checked={autoCleanup} disabled={busy} onCheckedChange={setAutoCleanup} />
                    </label>
                    <label className="flex cursor-pointer items-start gap-2.5 border-t border-border-subtle pt-3 text-xs text-text-secondary">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-3.5 accent-primary"
                        checked={recipeAttested}
                        disabled={busy}
                        onChange={(event) => setRecipeAttested(event.target.checked)}
                      />
                      <span>
                        I confirm this setup script contains no private credentials or customer data
                        and understand that template capture saves both disk and memory.
                      </span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    {busy ? (
                      <Button type="button" variant="secondary" size="sm" onClick={() => abortRef.current?.abort()}>
                        Stop waiting
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={busy}
                      disabled={
                        !canCapture ||
                        archived ||
                        !recipeBaseId ||
                        !recipeAttested ||
                        !setupScript.trim() ||
                        Boolean(aliasValidationError)
                      }
                      onClick={() => void runRecipeBuild()}
                    >
                      <Play className="size-3.5" aria-hidden />
                      Build & capture image
                    </Button>
                  </div>
                </div>
              </FormSection>
            ) : mode === 'docker' ? (
              <FormSection
                step={3}
                labelledBy={`${formId}-docker`}
                title="Docker image source"
                description="Prepared inside a dedicated temporary Docker MicroVM using sparse ext4 overlay2 storage. Start images inside resulting VMs with corevelos-image run."
              >
                <div className="space-y-4">
                  {!dockerBase && !allTemplates.isPending ? (
                    <Alert variant="warn" title="Published Docker template required">
                      A Ready platform template with alias <code className="font-mono">corevelos-docker</code>{' '}
                      is needed to run isolated Docker builds.
                    </Alert>
                  ) : null}

                  {dockerRecovery ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-default bg-surface-base px-3.5 py-2.5 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium text-text-primary">
                          {dockerRecovery.sandboxId ? (
                            <>
                              Active Docker build VM:{' '}
                              <code className="font-mono select-all text-tone-brand">
                                {dockerRecovery.sandboxId}
                              </code>
                            </>
                          ) : (
                            'Pending Docker build session'
                          )}
                        </p>
                        <p className="text-text-muted">
                          Stage: <span className="font-medium text-text-secondary">{dockerRecovery.stage}</span>
                          {dockerRecovery.sandboxId
                            ? ` · ${(dockerRecovery.timeoutSeconds ?? 1200) / 60}m lifetime from creation`
                            : ' · Continue with the same files or discard to start fresh'}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {dockerRecovery.sandboxId ? (
                          <ConsoleLink
                            to="/machines/$sandboxId"
                            params={{ sandboxId: dockerRecovery.sandboxId }}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 rounded-md border border-border-default px-2.5 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-secondary-bg-hover"
                          >
                            Open VM <ExternalLink className="size-3" aria-hidden />
                          </ConsoleLink>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy || dockerRecovery.stage === 'capturing'}
                          onClick={() => void removeDockerBuildVm()}
                        >
                          <Trash2 className="size-3.5" aria-hidden />{' '}
                          {dockerRecovery.sandboxId ? 'Delete VM' : 'Discard pending build'}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {!dockerRecovery || dockerRecovery.stage === 'uploading' ? (
                    <>
                      <SegmentedControl
                        label="Docker input source"
                        value={dockerSource}
                        disabled={busy}
                        options={[
                          { value: 'context', label: 'Dockerfile & files' },
                          { value: 'registry', label: 'Public registry' },
                          { value: 'archive', label: 'Saved .tar archive' },
                        ]}
                        onChange={(next) => {
                          setDockerSource(next)
                          setDockerFiles([])
                          setDockerExcluded([])
                          setDockerReviewed(false)
                          setFormError('')
                        }}
                      />

                      {dockerSource === 'context' || dockerSource === 'archive' ? (
                        <div
                          onDragOver={(event) => {
                            event.preventDefault()
                            if (!busy) setDragOver(true)
                          }}
                          onDragLeave={() => setDragOver(false)}
                          onDrop={(event) => {
                            event.preventDefault()
                            setDragOver(false)
                            if (!busy && event.dataTransfer.files.length > 0) {
                              selectDockerFiles(event.dataTransfer.files, false)
                            }
                          }}
                          className={cn(
                            'flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed p-5 text-center transition-colors',
                            dragOver
                              ? 'border-border-brand bg-surface-selected'
                              : 'border-border-default bg-surface-base',
                          )}
                        >
                          {dockerSource === 'archive' ? (
                            <FileArchive className="size-6 text-text-muted" aria-hidden />
                          ) : (
                            <Upload className="size-6 text-text-muted" aria-hidden />
                          )}
                          <div className="space-y-1">
                            <p className="text-sm font-medium text-text-primary">
                              {dockerSource === 'archive'
                                ? 'Drop a docker save archive (.tar, .tar.gz, .zst)'
                                : 'Drop your Dockerfile and build files here'}
                            </p>
                            <p className="text-xs text-text-muted">
                              {dockerSource === 'archive'
                                ? 'Export with docker save -o image.tar my-image:tag (not docker export).'
                                : 'Up to 2 GiB and 2,000 files. Sensitive paths (.env, .git, .ssh, node_modules) are automatically excluded.'}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                            <input
                              ref={fileInputRef}
                              type="file"
                              className="sr-only"
                              disabled={busy}
                              multiple={dockerSource === 'context'}
                              accept={
                                dockerSource === 'archive'
                                  ? '.tar,.gz,.tgz,.bz2,.xz,.zst'
                                  : undefined
                              }
                              onChange={(event) => {
                                selectDockerFiles(event.target.files, false)
                                event.target.value = ''
                              }}
                            />
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              onClick={() => fileInputRef.current?.click()}
                            >
                              <Upload className="size-3.5" aria-hidden />
                              {dockerSource === 'archive' ? 'Choose archive' : 'Choose files'}
                            </Button>
                            {dockerSource === 'context' ? (
                              <>
                                <input
                                  ref={(node) => {
                                    folderInputRef.current = node
                                    if (node) node.setAttribute('webkitdirectory', '')
                                  }}
                                  type="file"
                                  className="sr-only"
                                  disabled={busy}
                                  multiple
                                  onChange={(event) => {
                                    selectDockerFiles(event.target.files, true)
                                    event.target.value = ''
                                  }}
                                />
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  disabled={busy}
                                  onClick={() => folderInputRef.current?.click()}
                                >
                                  <FolderOpen className="size-3.5" aria-hidden />
                                  Choose folder
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </div>
                      ) : null}

                      {dockerSource === 'context' ? (
                        <Field
                          label="Dockerfile path"
                          hint="Relative path inside the selected files/folder. Mark executable scripts below."
                        >
                          {(control) => (
                            <Input
                              {...control}
                              value={dockerfilePath}
                              disabled={busy}
                              spellCheck={false}
                              onChange={(event) => setDockerfilePath(event.target.value)}
                            />
                          )}
                        </Field>
                      ) : (
                        <Field
                          label={
                            dockerSource === 'registry'
                              ? 'Public image reference'
                              : 'Image tag or ID (optional)'
                          }
                          hint={
                            dockerSource === 'registry'
                              ? 'Public Linux image matching the build VM architecture. Pin a digest for repeatability.'
                              : 'Only needed when the archive contains multiple images.'
                          }
                          required={dockerSource === 'registry'}
                        >
                          {(control) => (
                            <Input
                              {...control}
                              value={dockerImageRef}
                              disabled={busy}
                              spellCheck={false}
                              placeholder={
                                dockerSource === 'registry'
                                  ? 'e.g. python:3.12-slim or ghcr.io/org/app:v1'
                                  : 'my-image:tag'
                              }
                              onChange={(event) => setDockerImageRef(event.target.value)}
                            />
                          )}
                        </Field>
                      )}

                      {dockerFiles.length > 0 ? (
                        <div className="space-y-2 rounded-lg border border-border-subtle bg-surface-base p-3">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium text-text-primary">
                              {dockerFiles.length} {dockerFiles.length === 1 ? 'file' : 'files'} ·{' '}
                              {formatBinarySize(dockerTotalBytes)}
                            </span>
                            <span className="tabular-nums text-text-muted">{dockerQuotaPct}% of 2 GiB cap</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
                            <div
                              className="h-full rounded-full bg-primary transition-[width]"
                              style={{ width: `${Math.max(2, dockerQuotaPct)}%` }}
                            />
                          </div>
                          <ul className="max-h-36 divide-y divide-border-subtle overflow-y-auto pt-1">
                            {dockerFiles.map((file) => (
                              <li
                                key={file.path}
                                className="flex items-center justify-between gap-2 py-1.5 font-mono text-xs text-text-secondary"
                              >
                                <span className="truncate" title={file.path}>
                                  {file.path}
                                </span>
                                <span className="flex shrink-0 items-center gap-3">
                                  <span className="text-[0.7rem] text-text-faint">
                                    {formatBinarySize(file.file.size)}
                                  </span>
                                  {dockerSource === 'context' ? (
                                    <label className="flex cursor-pointer items-center gap-1 font-sans text-xs text-text-muted">
                                      <input
                                        type="checkbox"
                                        className="size-3 accent-primary"
                                        disabled={busy}
                                        checked={file.executable ?? false}
                                        onChange={(event) => {
                                          setDockerFiles((prev) =>
                                            prev.map((item) =>
                                              item.path === file.path
                                                ? { ...item, executable: event.target.checked }
                                                : item,
                                            ),
                                          )
                                          setDockerReviewed(false)
                                        }}
                                      />
                                      +x
                                    </label>
                                  ) : null}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      {dockerExcluded.length > 0 ? (
                        <p className="text-xs text-text-muted">
                          Automatically skipped {dockerExcluded.length} credential, VCS, or dependency
                          files (.env, .git, node_modules). Docker also honors your .dockerignore.
                        </p>
                      ) : null}

                      <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border-subtle bg-surface-base p-3 text-xs text-text-secondary">
                        <input
                          type="checkbox"
                          className="mt-0.5 size-3.5 accent-primary"
                          checked={dockerReviewed}
                          disabled={busy}
                          onChange={(event) => setDockerReviewed(event.target.checked)}
                        />
                        <span>
                          I reviewed these inputs and image layers and removed any credentials or
                          private data that must not be saved in a reusable template.
                        </span>
                      </label>

                      <div className="flex justify-end gap-2">
                        {busy ? (
                          <Button type="button" variant="secondary" size="sm" onClick={() => abortRef.current?.abort()}>
                            Stop waiting
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          loading={busy}
                          disabled={
                            !dockerReviewed ||
                            !canCapture ||
                            !dockerBase ||
                            archived ||
                            Boolean(aliasValidationError) ||
                            (dockerSource === 'registry' && !dockerImageRef.trim()) ||
                            (dockerSource !== 'registry' && dockerFiles.length === 0)
                          }
                          onClick={() => void runDockerPrepare()}
                        >
                          <Upload className="size-3.5" aria-hidden />
                          {dockerRecovery ? 'Continue upload' : 'Prepare Docker image'}
                        </Button>
                      </div>
                    </>
                  ) : null}

                  {dockerRecovery && ['building', 'prepared', 'capturing'].includes(dockerRecovery.stage) ? (
                    <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-base p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {dockerPreparation.data?.state === 'ready' ? (
                            <CheckCircle2 className="size-4 text-state-running" aria-hidden />
                          ) : dockerPreparation.data?.state === 'failed' ? (
                            <XCircle className="size-4 text-state-error" aria-hidden />
                          ) : (
                            <Spinner className="size-4" />
                          )}
                          <span className="text-sm font-medium text-text-primary">
                            {dockerPreparation.data?.phase ?? 'Preparing Docker image…'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => void dockerPreparation.refetch()}
                          >
                            <RefreshCw className="size-3.5" aria-hidden /> Refresh status
                          </Button>
                          {dockerPreparation.error && dockerRecovery.manifest ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={busy}
                              onClick={() => {
                                setBusy(true)
                                void api
                                  .prepareDockerTemplate(
                                    dockerRecovery.sandboxId!,
                                    dockerRecovery.buildId,
                                    dockerRecovery.manifest!,
                                  )
                                  .then(() => dockerPreparation.refetch())
                                  .catch((cause) => setFormError(formatErr(cause)))
                                  .finally(() => setBusy(false))
                              }}
                            >
                              Reconnect
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {dockerPreparation.data?.imageId ? (
                        <p className="font-mono text-xs text-text-muted">
                          Verified image ID: {truncateId(dockerPreparation.data.imageId, 20, 8)}
                        </p>
                      ) : null}

                      {dockerPreparation.data?.message ? (
                        <Alert variant="warn" title="Preparation message">
                          {dockerPreparation.data.message}
                        </Alert>
                      ) : null}

                      {dockerPreparation.error ? (
                        <Alert variant="warn" title="Status check failed">
                          {describeError(dockerPreparation.error).title} Preserve the build VM and retry.
                        </Alert>
                      ) : null}

                      {dockerPreparation.data?.log ? (
                        <details open className="text-xs">
                          <summary className="cursor-pointer select-none font-medium text-text-muted">
                            Docker build log
                          </summary>
                          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-sunken p-3 font-mono text-[0.72rem] leading-5 text-text-secondary">
                            {dockerPreparation.data.log}
                          </pre>
                        </details>
                      ) : null}

                      {dockerRecovery.stage === 'prepared' || dockerRecovery.stage === 'capturing' ? (
                        <div className="space-y-3 border-t border-border-subtle pt-3">
                          <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-text-secondary">
                            <span>
                              <span className="block font-medium text-text-primary">
                                Auto-delete temporary build VM after capture
                              </span>
                              <span className="text-text-muted">
                                Stops charging for the build VM once the template reaches Ready.
                              </span>
                            </span>
                            <Switch checked={autoCleanup} disabled={busy} onCheckedChange={setAutoCleanup} />
                          </label>
                          <label className="flex cursor-pointer items-start gap-2.5 text-xs text-text-secondary">
                            <input
                              type="checkbox"
                              className="mt-0.5 size-3.5 accent-primary"
                              checked={dockerPreparedConfirm}
                              disabled={busy}
                              onChange={(event) => setDockerPreparedConfirm(event.target.checked)}
                            />
                            <span>
                              Image is verified and contains no credentials or customer data. Capture
                              stops the managed Docker daemon and saves disk + memory.
                            </span>
                          </label>
                          <div className="flex justify-end">
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              loading={busy}
                              disabled={!dockerPreparedConfirm && dockerRecovery.stage !== 'capturing'}
                              onClick={() => void runDockerCapture()}
                            >
                              Capture private template
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </FormSection>
            ) : mode === 'capture' ? (
              <FormSection
                step={3}
                labelledBy={`${formId}-capture`}
                title="Select or launch a build machine"
                description="Only running disposable sandboxes tagged corevelos.templateBuild=true (without volumes or Velos sessions) can be captured."
              >
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface-base p-3.5">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-text-primary">
                        Need an interactive build machine?
                      </p>
                      <p className="text-xs text-text-muted">
                        Launches a clean, properly tagged build VM so you can install tools in its
                        Terminal, then capture it right here.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      loading={launchingBuildVm}
                      disabled={!defaultBase || archived || !canCapture || busy}
                      onClick={() => void launchInteractiveBuildVm()}
                    >
                      <Sparkles className="size-3.5" aria-hidden />
                      Launch build machine
                    </Button>
                  </div>

                  {launchBuildVmError ? (
                    <Alert variant="danger" title="Could not launch build machine">
                      {launchBuildVmError}
                    </Alert>
                  ) : null}

                  {eligibleBuildVms.length > 0 ? (
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-text-secondary">
                        Eligible running build machines ({eligibleBuildVms.length})
                      </p>
                      <ul className="divide-y divide-border-subtle rounded-lg border border-border-default bg-surface-base">
                        {eligibleBuildVms.map((vm) => {
                          const selected = captureSandboxId === vm.sandboxId
                          return (
                            <li key={vm.sandboxId}>
                              <div
                                className={cn(
                                  'flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 transition-colors',
                                  selected
                                    ? 'bg-surface-selected'
                                    : 'hover:bg-secondary-bg-hover',
                                )}
                              >
                                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                                  <input
                                    type="radio"
                                    name={`${formId}-capture-vm`}
                                    className="size-3.5 accent-primary"
                                    checked={selected}
                                    disabled={busy}
                                    onChange={() => setCaptureSandboxId(vm.sandboxId)}
                                  />
                                  <span className="min-w-0">
                                    <span className="block truncate font-mono text-xs font-medium text-text-primary">
                                      {vm.sandboxId}
                                    </span>
                                    <span className="block truncate text-[0.72rem] text-text-muted">
                                      From {vm.template}
                                    </span>
                                  </span>
                                </label>
                                <ConsoleLink
                                  to="/machines/$sandboxId"
                                  params={{ sandboxId: vm.sandboxId }}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border-default px-2 py-1 text-xs text-text-secondary hover:bg-secondary-bg-hover hover:text-text-primary"
                                >
                                  Open Terminal <ExternalLink className="size-3" aria-hidden />
                                </ConsoleLink>
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-dashed border-border-default bg-surface-base p-4 text-xs text-text-muted">
                      No running build machines found in this project. Click{' '}
                      <strong className="font-medium text-text-primary">Launch build machine</strong>{' '}
                      above, or ask Velos Agent to prepare one for you.
                    </div>
                  )}

                  <div>
                    <button
                      type="button"
                      onClick={() => setShowManualSandboxId((prev) => !prev)}
                      className="inline-flex cursor-pointer items-center gap-1 text-xs text-text-muted hover:text-text-primary"
                    >
                      {showManualSandboxId ? (
                        <ChevronDown className="size-3.5" aria-hidden />
                      ) : (
                        <ChevronRight className="size-3.5" aria-hidden />
                      )}
                      Enter machine ID manually
                    </button>
                    {showManualSandboxId ? (
                      <div className="mt-2">
                        <Field label="Build machine ID" required>
                          {(control) => (
                            <Input
                              {...control}
                              value={captureSandboxId}
                              disabled={busy}
                              spellCheck={false}
                              placeholder="sbx_..."
                              onChange={(event) => setCaptureSandboxId(event.target.value)}
                            />
                          )}
                        </Field>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-base p-3.5">
                    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-text-secondary">
                      <span>
                        <span className="block font-medium text-text-primary">
                          Delete build machine once capture finishes
                        </span>
                        <span className="text-text-muted">
                          Keeps it running during capture, then deletes it when Ready.
                        </span>
                      </span>
                      <Switch checked={autoCleanup} disabled={busy} onCheckedChange={setAutoCleanup} />
                    </label>
                    <label className="flex cursor-pointer items-start gap-2.5 border-t border-border-subtle pt-3 text-xs text-text-secondary">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-3.5 accent-primary"
                        checked={capturePrepared}
                        disabled={busy}
                        onChange={(event) => setCapturePrepared(event.target.checked)}
                      />
                      <span>
                        I finished installing & verifying tools, removed credentials/secrets, stopped
                        temporary services, ran <code className="font-mono">sync</code>, and
                        understand capture preserves both disk and memory.
                      </span>
                    </label>
                  </div>

                  <div className="flex justify-end gap-2">
                    {busy ? (
                      <Button type="button" variant="secondary" size="sm" onClick={() => abortRef.current?.abort()}>
                        Stop waiting
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={busy}
                      disabled={
                        !canCapture ||
                        archived ||
                        !captureSandboxId.trim() ||
                        !capturePrepared ||
                        Boolean(aliasValidationError)
                      }
                      onClick={() => void runCaptureExisting()}
                    >
                      Capture template
                    </Button>
                  </div>
                </div>
              </FormSection>
            ) : (
              <FormSection
                step={3}
                labelledBy={`${formId}-oci`}
                title="OCI image specification"
                description="Pulls a pre-built container image directly into the MicroVM template engine, boots it once, and captures a warm snapshot."
              >
                <div className="space-y-4">
                  <Field
                    label="OCI image reference"
                    hint="Pin an immutable digest (@sha256:...) for reproducible builds."
                    error={ociFieldErrors.image}
                    required
                  >
                    {(control) => (
                      <Input
                        {...control}
                        value={ociImage}
                        disabled={busy}
                        spellCheck={false}
                        placeholder="e.g. ghcr.io/org/custom-runtime:v1 or python:3.12-slim"
                        onChange={(event) => setOciImage(event.target.value)}
                      />
                    )}
                  </Field>

                  {canOciInject ? (
                    <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border-default bg-surface-base p-3.5 text-xs">
                      <span className="min-w-0">
                        <span className="block font-medium text-text-primary">
                          Automatically inject Corevelos guest agent (envd)
                        </span>
                        <span className="text-text-muted">
                          Enables native commands, files, and PTY directly in standard Docker images
                          without modifying the Dockerfile.
                        </span>
                      </span>
                      <Switch
                        checked={ociInjectEnvd}
                        disabled={busy || !canOciDirect}
                        onCheckedChange={setOciInjectEnvd}
                      />
                    </label>
                  ) : (
                    <Alert variant="info" title="Guest agent required">
                      Images imported without automatic injection must already include{' '}
                      <code className="font-mono">envd</code> on port 49983 so commands, files, and
                      Terminal work.
                    </Alert>
                  )}

                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label="CPU (millicores)" hint="1000 = 1 vCPU" error={ociFieldErrors.cpu}>
                      {(control) => (
                        <Input
                          {...control}
                          value={ociCpu}
                          disabled={busy}
                          inputMode="numeric"
                          placeholder="1000"
                          onChange={(event) => setOciCpu(event.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="Memory (MiB)" hint="e.g. 2048" error={ociFieldErrors.memory}>
                      {(control) => (
                        <Input
                          {...control}
                          value={ociMemory}
                          disabled={busy}
                          inputMode="numeric"
                          placeholder="2048"
                          onChange={(event) => setOciMemory(event.target.value)}
                        />
                      )}
                    </Field>
                    <Field
                      label="Writable layer"
                      hint="e.g. 2G or 10G"
                      error={ociFieldErrors.writableLayerSize}
                      required
                    >
                      {(control) => (
                        <Input
                          {...control}
                          value={ociLayer}
                          disabled={busy}
                          spellCheck={false}
                          onChange={(event) => setOciLayer(event.target.value)}
                        />
                      )}
                    </Field>
                  </div>

                  <div>
                    <button
                      type="button"
                      onClick={() => setOciAdvancedOpen((prev) => !prev)}
                      className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-text-muted hover:text-text-primary"
                    >
                      {ociAdvancedOpen ? (
                        <ChevronDown className="size-3.5" aria-hidden />
                      ) : (
                        <ChevronRight className="size-3.5" aria-hidden />
                      )}
                      Advanced runtime, hotplug ceilings, health probe & private registry
                    </button>

                    {ociAdvancedOpen ? (
                      <div className="mt-3 space-y-4 rounded-lg border border-border-subtle bg-surface-base p-4">
                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="Max CPU ceiling (millicores)" error={ociFieldErrors.maxCpu}>
                            {(control) => (
                              <Input
                                {...control}
                                value={ociMaxCpu}
                                disabled={busy}
                                inputMode="numeric"
                                placeholder="16000"
                                onChange={(event) => setOciMaxCpu(event.target.value)}
                              />
                            )}
                          </Field>
                          <Field label="Max memory ceiling (MiB)" error={ociFieldErrors.maxMemory}>
                            {(control) => (
                              <Input
                                {...control}
                                value={ociMaxMemory}
                                disabled={busy}
                                inputMode="numeric"
                                placeholder="32768"
                                onChange={(event) => setOciMaxMemory(event.target.value)}
                              />
                            )}
                          </Field>
                        </div>

                        <Field
                          label="Init environment (KEY=value per line)"
                          hint="Reaches PID 1 only. Pass runtime env vars on sandbox create for shell commands."
                          error={ociFieldErrors.env}
                        >
                          {(control) => (
                            <Textarea
                              {...control}
                              rows={3}
                              disabled={busy}
                              value={ociEnvText}
                              className="font-mono text-xs"
                              onChange={(event) => setOciEnvText(event.target.value)}
                            />
                          )}
                        </Field>

                        <div className="grid gap-4 sm:grid-cols-2">
                          <Field label="Entrypoint override (1 arg/line)" error={ociFieldErrors.command}>
                            {(control) => (
                              <Textarea
                                {...control}
                                rows={2}
                                disabled={busy}
                                value={ociCommandText}
                                className="font-mono text-xs"
                                onChange={(event) => setOciCommandText(event.target.value)}
                              />
                            )}
                          </Field>
                          <Field label="CMD arguments (1 arg/line)" error={ociFieldErrors.args}>
                            {(control) => (
                              <Textarea
                                {...control}
                                rows={2}
                                disabled={busy}
                                value={ociArgsText}
                                className="font-mono text-xs"
                                onChange={(event) => setOciArgsText(event.target.value)}
                              />
                            )}
                          </Field>
                        </div>

                        <div className="grid gap-4 sm:grid-cols-3">
                          <Field label="Exposed ports" hint="e.g. 8080, 5173" error={ociFieldErrors.exposedPorts}>
                            {(control) => (
                              <Input
                                {...control}
                                value={ociPortsText}
                                disabled={busy}
                                placeholder="8080"
                                onChange={(event) => setOciPortsText(event.target.value)}
                              />
                            )}
                          </Field>
                          <Field label="Build probe port" error={ociFieldErrors.probePort}>
                            {(control) => (
                              <Input
                                {...control}
                                value={ociProbePort}
                                disabled={busy}
                                inputMode="numeric"
                                placeholder="none"
                                onChange={(event) => setOciProbePort(event.target.value)}
                              />
                            )}
                          </Field>
                          <Field label="Build probe path" error={ociFieldErrors.probePath}>
                            {(control) => (
                              <Input
                                {...control}
                                value={ociProbePath}
                                disabled={busy}
                                placeholder="/health"
                                onChange={(event) => setOciProbePath(event.target.value)}
                              />
                            )}
                          </Field>
                        </div>

                        <label className="flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
                          <Switch checked={ociInternet} disabled={busy} onCheckedChange={setOciInternet} />
                          Allow public internet access by default
                        </label>

                        <div className="grid gap-4 border-t border-border-subtle pt-3 sm:grid-cols-2">
                          <Field label="Registry username" error={ociFieldErrors.registryUsername}>
                            {(control) => (
                              <Input
                                {...control}
                                value={ociRegistryUsername}
                                disabled={busy}
                                autoComplete="off"
                                onChange={(event) => setOciRegistryUsername(event.target.value)}
                              />
                            )}
                          </Field>
                          <Field label="Registry password (write-only)" error={ociFieldErrors.registryPassword}>
                            {(control) => (
                              <Input
                                {...control}
                                type="password"
                                value={ociRegistryPassword}
                                disabled={busy}
                                autoComplete="off"
                                onChange={(event) => setOciRegistryPassword(event.target.value)}
                              />
                            )}
                          </Field>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={busy}
                      disabled={!canOci || archived || !ociImage.trim() || Boolean(aliasValidationError)}
                      onClick={() => void runOciImport()}
                    >
                      <CloudDownload className="size-3.5" aria-hidden />
                      Start OCI import
                    </Button>
                  </div>
                </div>
              </FormSection>
            )}
          </div>

          {/* ── Right sticky rail: Live Pipeline, Architecture, Capabilities ── */}
          <aside aria-label="Build pipeline and deployment capabilities" className="space-y-4 lg:sticky lg:top-6">
            {execution ? (
              <section className="space-y-3 rounded-lg border border-border-default bg-secondary-bg p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {execution.stage === 'ready' ? (
                      <CheckCircle2 className="size-4 text-state-running" aria-hidden />
                    ) : execution.stage === 'failed' ? (
                      <XCircle className="size-4 text-state-error" aria-hidden />
                    ) : (
                      <Spinner className="size-4" />
                    )}
                    <h2 className="text-sm font-semibold text-text-primary">
                      {execution.stage === 'ready'
                        ? 'Image ready'
                        : execution.stage === 'failed'
                          ? 'Build stopped'
                          : 'Build in progress'}
                    </h2>
                  </div>
                  {execution.buildStatus ? (
                    <span className="font-mono text-xs tabular-nums text-text-muted">
                      {execution.buildStatus.progress}%
                    </span>
                  ) : null}
                </div>

                <p className="text-xs leading-relaxed text-text-secondary">{execution.summary}</p>

                {liveSteps ? (
                  <ol className="grid grid-cols-4 gap-1.5" aria-label="Build stages">
                    {liveSteps.map((step) => (
                      <li key={step.id} className="space-y-1">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
                          <div
                            className={cn(
                              'h-full rounded-full transition-all',
                              step.status === 'complete' && 'w-full bg-state-running',
                              step.status === 'active' && 'w-2/3 bg-primary motion-safe:animate-pulse',
                              step.status === 'failed' && 'w-full bg-state-error',
                              step.status === 'pending' && 'w-0',
                            )}
                          />
                        </div>
                        <span className="block truncate text-[0.68rem] text-text-muted">{step.label}</span>
                      </li>
                    ))}
                  </ol>
                ) : null}

                {execution.sandboxId && !execution.cleanedUp ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-base px-2.5 py-2 text-xs">
                    <span className="truncate font-mono text-text-secondary" title={execution.sandboxId}>
                      VM: {truncateId(execution.sandboxId, 12, 4)}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <ConsoleLink
                        to="/machines/$sandboxId"
                        params={{ sandboxId: execution.sandboxId }}
                        target="_blank"
                        rel="noreferrer"
                        className="text-text-link underline underline-offset-2"
                      >
                        Open
                      </ConsoleLink>
                      {execution.stage === 'failed' ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() => void cleanupFailedTempVm()}
                        >
                          <Trash2 className="size-3" aria-hidden /> Clean up
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {execution.job ? (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-base px-2.5 py-1.5 text-xs">
                    <span className="truncate font-mono text-text-primary" title={execution.job.templateId}>
                      {truncateId(execution.job.templateId, 16, 6)}
                    </span>
                    <CopyButton value={execution.job.templateId} label="template ID" />
                  </div>
                ) : null}

                {execution.appliedAlias ? (
                  <div className="flex items-center gap-1.5 text-xs text-state-running">
                    <Check className="size-3.5 shrink-0" aria-hidden />
                    <span>
                      Alias <code className="font-mono">{execution.appliedAlias}</code> ready
                    </span>
                  </div>
                ) : null}

                {execution.error ? (
                  <Alert variant="danger" title="Error">
                    <span className="text-xs">{execution.error}</span>
                  </Alert>
                ) : null}

                {execution.log ? (
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-sunken p-2.5 font-mono text-[0.7rem] leading-4.5 text-text-secondary">
                    {execution.log}
                  </pre>
                ) : null}

                {execution.stage === 'ready' && execution.job ? (
                  <div className="flex flex-col gap-2 pt-1">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={() => onCreateVm(execution.job!.templateId)}
                    >
                      Create VM from image <ArrowRight className="size-3.5" aria-hidden />
                    </Button>
                    <Button type="button" variant="secondary" size="sm" onClick={onClose}>
                      Back to Templates
                    </Button>
                  </div>
                ) : null}
              </section>
            ) : null}

            {/* How template building works */}
            <section className="space-y-3 rounded-lg border border-border-default bg-secondary-bg p-4">
              <div className="flex items-center gap-2">
                <Box className="size-4 text-tone-brand" aria-hidden />
                <h2 className="text-sm font-semibold text-text-primary">How image builds work</h2>
              </div>
              <ol className="space-y-2.5 text-xs leading-relaxed text-text-secondary">
                <li className="flex gap-2">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-surface-hover font-mono text-[0.65rem] text-text-primary">
                    1
                  </span>
                  <span>
                    <strong className="font-medium text-text-primary">Isolated temporary VM:</strong>{' '}
                    Just like GitHub deploys, setup scripts and Docker builds run inside a metered,
                    queued disposable MicroVM (up to 2 vCPU / 6 GiB RAM, 20-minute cap) — never on
                    shared host infrastructure.
                  </span>
                </li>
                <li className="flex gap-2">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-surface-hover font-mono text-[0.65rem] text-text-primary">
                    2
                  </span>
                  <span>
                    <strong className="font-medium text-text-primary">Warm snapshot capture:</strong>{' '}
                    Cube commits the prepared VM’s disk and memory into a private template so new
                    machines boot in ~1 second.
                  </span>
                </li>
                <li className="flex gap-2">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-surface-hover font-mono text-[0.65rem] text-text-primary">
                    3
                  </span>
                  <span>
                    <strong className="font-medium text-text-primary">Automatic cleanup:</strong>{' '}
                    Once the snapshot reaches Ready, the temporary build VM can be deleted
                    automatically so it never lingers.
                  </span>
                </li>
              </ol>
            </section>

            {/* Deployment capabilities */}
            <section className="space-y-2.5 rounded-lg border border-border-default bg-secondary-bg p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HardDrive className="size-4 text-text-muted" aria-hidden />
                  <h2 className="text-sm font-semibold text-text-primary">Build capabilities</h2>
                </div>
                {capabilities.isPending ? <Spinner className="size-3.5" /> : null}
              </div>
              <dl className="space-y-1.5 text-xs">
                <CapabilityRow
                  label="Sandbox capture"
                  ready={canCapture}
                  pending={capabilities.isPending}
                />
                <CapabilityRow
                  label="Docker builder"
                  ready={canCapture && Boolean(dockerBase)}
                  pending={capabilities.isPending || allTemplates.isPending}
                />
                <CapabilityRow
                  label="Auto envd injection"
                  ready={canOciInject}
                  pending={capabilities.isPending}
                />
                <CapabilityRow
                  label="Direct OCI import"
                  ready={canOciDirect}
                  pending={capabilities.isPending}
                />
              </dl>
              <div className="flex items-start gap-2 border-t border-border-subtle pt-2.5 text-[0.72rem] text-text-muted">
                <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-text-faint" aria-hidden />
                <span>
                  Templates are private to your workspace/project. Never bake secrets or API keys
                  into captured images — inject them per machine at launch.
                </span>
              </div>
            </section>
          </aside>
        </div>
      </PageBody>
    </PageShell>
  )
}

function CapabilityRow({
  label,
  ready,
  pending,
}: {
  label: string
  ready: boolean
  pending: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt className="text-text-secondary">{label}</dt>
      <dd>
        {pending ? (
          <span className="text-text-faint">Checking…</span>
        ) : ready ? (
          <Badge variant="running" size="sm">Available</Badge>
        ) : (
          <Badge variant="neutral" size="sm">Disabled</Badge>
        )}
      </dd>
    </div>
  )
}

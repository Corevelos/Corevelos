import type {
  AgentHarness,
  SwarmIntegrationResult,
  SwarmTask,
  SwarmTaskStatus,
} from '@corevelos/contract'
import {
  ArrowLeft,
  FileText,
  GitBranch,
  Layers,
  RefreshCw,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card'
import { CodeBlock } from '../../components/ui/code-block'
import { CopyButton } from '../../components/ui/copy-button'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Skeleton } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table'
import { Textarea } from '../../components/ui/input'
import { formatAbsolute, formatBytes, formatRelative } from '../../lib/format'
import { ConsoleLink } from '../../runtime/console-link'
import {
  SWARM_ACTIVE_STATUSES,
  swarmStatusMeta,
  swarmTaskStatusMeta,
  useCancelSwarm,
  useCollectSwarm,
  useDeleteSwarm,
  useInterruptSwarmTask,
  useSteerSwarmTask,
  useSwarm,
  useSwarmTaskPatch,
} from './api'
import { HARNESS_LABELS } from './create-swarm-dialog'
import { SwarmEventFeed } from './swarm-event-feed'
import { useSwarmEventStream } from './use-swarm-event-stream'

const TASK_ACTIVE_STATUSES: ReadonlySet<SwarmTaskStatus> = new Set([
  'queued',
  'provisioning',
  'running',
])

function harnessLabel(harness: AgentHarness | null | undefined): string {
  return harness === null || harness === undefined ? 'Sandbox default' : HARNESS_LABELS[harness]
}

function taskDisplayTitle(task: SwarmTask): string {
  const title = task.title.trim()
  return title.length > 0 ? title : `Task ${task.index + 1}`
}

function relativeOrAbsolute(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return '—'
  return formatRelative(iso) ?? formatAbsolute(iso)
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[0.7rem] text-text-faint">{label}</dt>
      <dd className="min-w-0 break-words text-xs text-text-secondary">{children}</dd>
    </div>
  )
}

function IntegrationResultCard({
  result,
  taskLabels,
}: {
  result: SwarmIntegrationResult
  taskLabels: ReadonlyMap<string, string>
}) {
  const previewPath = result.previewPath
  const previewIsHttp = previewPath !== null && /^https?:\/\//i.test(previewPath)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
          <GitBranch className="size-4 text-tone-brand" aria-hidden />
          Integration result
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <dl className="grid gap-3 sm:grid-cols-3">
          <DetailRow label="Base sandbox">
            {result.sandboxId === null ? (
              <span className="text-text-faint">None</span>
            ) : (
              <span className="flex flex-wrap items-center gap-1.5">
                <ConsoleLink
                  to="/machines/$sandboxId"
                  params={{ sandboxId: result.sandboxId }}
                  className="font-mono text-text-link underline-offset-2 hover:underline"
                >
                  {result.sandboxId}
                </ConsoleLink>
                {result.baseSource === null ? null : (
                  <Badge variant="outline" size="sm">
                    {result.baseSource}
                  </Badge>
                )}
              </span>
            )}
          </DetailRow>
          <DetailRow label="Working directory">
            <span className="font-mono">{result.cwd}</span>
          </DetailRow>
          <DetailRow label="Finished">
            <span title={formatAbsolute(result.finishedAt)}>
              {relativeOrAbsolute(result.finishedAt)}
            </span>
          </DetailRow>
        </dl>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-medium text-text-secondary">
              Applied patches ({result.applied.length})
            </p>
            {result.applied.length === 0 ? (
              <p className="text-xs text-text-muted">No worker patches were applied.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {result.applied.map((entry) => (
                  <li
                    key={entry.taskId}
                    className="flex flex-wrap items-baseline gap-2 rounded-md bg-surface-sunken/60 px-2.5 py-1.5 text-xs"
                  >
                    <Badge variant={entry.ok ? 'running' : 'error'} size="sm">
                      {entry.ok ? 'applied' : 'failed'}
                    </Badge>
                    <span className="text-text-secondary">
                      {taskLabels.get(entry.taskId) ?? entry.taskId}
                    </span>
                    <span className="font-mono text-[0.68rem] text-text-faint">{entry.taskId}</span>
                    {entry.error === null ? null : (
                      <span className="break-words text-tone-danger">{entry.error}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-medium text-text-secondary">
              Skipped patches ({result.skipped.length})
            </p>
            {result.skipped.length === 0 ? (
              <p className="text-xs text-text-muted">No worker patches were skipped.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {result.skipped.map((entry) => (
                  <li
                    key={entry.taskId}
                    className="flex flex-wrap items-baseline gap-2 rounded-md bg-surface-sunken/60 px-2.5 py-1.5 text-xs"
                  >
                    <Badge variant="neutral" size="sm">
                      skipped
                    </Badge>
                    <span className="text-text-secondary">
                      {taskLabels.get(entry.taskId) ?? entry.taskId}
                    </span>
                    <span className="font-mono text-[0.68rem] text-text-faint">{entry.taskId}</span>
                    <span className="break-words text-text-muted">{entry.reason}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-text-secondary">Verification</p>
          {result.verify === null ? (
            <p className="text-xs text-text-muted">No verify command was configured.</p>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant={result.verify.exitCode === 0 ? 'running' : 'error'} size="sm">
                  exit {result.verify.exitCode ?? 'unknown'}
                </Badge>
                <span className="text-text-muted">
                  {result.verify.exitCode === 0 ? 'Verify command passed.' : 'Verify command failed.'}
                </span>
              </div>
              {result.verify.stdout.trim().length > 0 ? (
                <div className="max-h-64 overflow-y-auto rounded-md">
                  <CodeBlock label="stdout" copyValue={result.verify.stdout} wrap>
                    {result.verify.stdout}
                  </CodeBlock>
                </div>
              ) : null}
              {result.verify.stderr.trim().length > 0 ? (
                <div className="max-h-64 overflow-y-auto rounded-md">
                  <CodeBlock label="stderr" copyValue={result.verify.stderr} wrap>
                    {result.verify.stderr}
                  </CodeBlock>
                </div>
              ) : null}
              {result.verify.stdout.trim().length === 0 && result.verify.stderr.trim().length === 0 ? (
                <p className="text-xs text-text-muted">The verify command produced no output.</p>
              ) : null}
            </div>
          )}
        </div>

        {result.previewPort === null && previewPath === null ? null : (
          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-medium text-text-secondary">Preview</p>
            <div className="flex flex-wrap items-center gap-2 rounded-md bg-surface-sunken/60 px-3 py-2 text-xs">
              {result.previewPort === null ? null : (
                <Badge variant="cyan" size="sm">
                  port {result.previewPort}
                </Badge>
              )}
              {previewPath === null ? null : previewIsHttp ? (
                <a
                  href={previewPath}
                  target="_blank"
                  rel="noreferrer"
                  className="break-all font-mono text-text-link underline-offset-2 hover:underline"
                >
                  {previewPath}
                </a>
              ) : (
                <span className="break-all font-mono text-text-secondary">{previewPath}</span>
              )}
              {previewPath === null ? null : (
                <CopyButton className="shrink-0" value={previewPath} label="preview path" />
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function TaskPatchPanel({
  swarmId,
  task,
  open,
}: {
  swarmId: string
  task: SwarmTask
  open: boolean
}) {
  const query = useSwarmTaskPatch(swarmId, open ? task.id : null)
  if (!open) return null
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-secondary-bg p-3">
      <div className="flex flex-wrap items-center gap-2">
        <FileText className="size-4 text-tone-brand" aria-hidden />
        <p className="text-xs font-medium text-text-primary">Collected patch</p>
        {task.diffStat === null ? null : (
          <Badge variant="outline" size="sm">
            {task.diffStat.split('\n').slice(-1)[0]}
          </Badge>
        )}
      </div>
      {query.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : query.isError ? (
        <ErrorAlert error={query.error} title="Could not load the task patch" />
      ) : query.data.patch === null || query.data.patch.length === 0 ? (
        <p className="text-xs text-text-muted">
          No patch has been captured for this task. If the worker completed with changes, run
          “Collect patches” on the swarm and try again.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
            <span>{formatBytes(query.data.bytes)}</span>
            {query.data.diffStat ? (
              <span className="whitespace-pre-wrap font-mono text-[0.7rem]">
                {query.data.diffStat}
              </span>
            ) : null}
            {query.data.patchTruncated ? (
              <Badge variant="paused" size="sm">
                truncated
              </Badge>
            ) : null}
            <CopyButton className="ml-auto" value={query.data.patch} label="patch" />
          </div>
          <div className="max-h-96 overflow-auto rounded-md">
            <CodeBlock wrap>{query.data.patch}</CodeBlock>
          </div>
        </div>
      )}
    </div>
  )
}

export function SwarmDetailView({
  swarmId,
  onBack,
}: {
  swarmId: string
  onBack: () => void
}) {
  const query = useSwarm(swarmId)
  const detail = query.data
  const swarm = detail?.swarm
  const tasks = useMemo(
    () => [...(detail?.tasks ?? [])].sort((left, right) => left.index - right.index),
    [detail?.tasks],
  )
  const taskLabels = useMemo(
    () => new Map(tasks.map((task) => [task.id, taskDisplayTitle(task)])),
    [tasks],
  )

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [patchTaskId, setPatchTaskId] = useState<string | null>(null)
  const [steerText, setSteerText] = useState('')
  const [steerError, setSteerError] = useState<string | undefined>(undefined)
  const [taskError, setTaskError] = useState<{ title: string; error: unknown } | undefined>(undefined)
  const [actionError, setActionError] = useState<{ title: string; error: unknown } | undefined>(
    undefined,
  )
  const [cancelOpen, setCancelOpen] = useState(false)
  const [killSandboxes, setKillSandboxes] = useState(true)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const collect = useCollectSwarm()
  const cancel = useCancelSwarm()
  const remove = useDeleteSwarm()
  const steer = useSteerSwarmTask()
  const interrupt = useInterruptSwarmTask()

  const swarmActive = swarm !== undefined && SWARM_ACTIVE_STATUSES.has(swarm.status)
  const selectedTask =
    selectedTaskId === null ? undefined : tasks.find((task) => task.id === selectedTaskId)

  useEffect(() => {
    setSelectedTaskId(null)
    setPatchTaskId(null)
    setSteerText('')
    setSteerError(undefined)
    setTaskError(undefined)
    setActionError(undefined)
    setCancelOpen(false)
    setDeleteOpen(false)
  }, [swarmId])

  useEffect(() => {
    if (selectedTaskId !== null && detail !== undefined && selectedTask === undefined) {
      setSelectedTaskId(null)
      setPatchTaskId(null)
    }
  }, [detail, selectedTask, selectedTaskId])

  useEffect(() => {
    if (selectedTaskId === null) return
    if (typeof document === 'undefined') return
    document.getElementById('swarm-task-panel')?.scrollIntoView({ block: 'nearest' })
  }, [selectedTaskId])

  const stream = useSwarmEventStream(swarmId, {
    enabled: detail !== undefined,
    taskId: selectedTaskId ?? undefined,
    active: swarmActive,
  })

  const toggleTask = (taskId: string) => {
    setTaskError(undefined)
    setSteerError(undefined)
    setSteerText('')
    setPatchTaskId(null)
    setSelectedTaskId((previous) => (previous === taskId ? null : taskId))
  }

  const togglePatch = (taskId: string) => {
    setTaskError(undefined)
    if (selectedTaskId !== taskId) {
      setSteerError(undefined)
      setSteerText('')
    }
    setSelectedTaskId(taskId)
    setPatchTaskId((previous) => (previous === taskId ? null : taskId))
  }

  const submitSteer = () => {
    if (selectedTask === undefined) return
    const prompt = steerText.trim()
    if (prompt.length === 0) {
      setSteerError('Enter a prompt to steer this task.')
      return
    }
    setSteerError(undefined)
    setTaskError(undefined)
    steer.mutate(
      { swarmId, taskId: selectedTask.id, prompt },
      {
        onSuccess: () => {
          setSteerText('')
          toast.success('Steer prompt queued for the running task.')
          stream.refresh()
        },
        onError: (error) => setTaskError({ title: 'Could not steer the task', error }),
      },
    )
  }

  const interruptTask = (task: SwarmTask) => {
    setTaskError(undefined)
    interrupt.mutate(
      { swarmId, taskId: task.id },
      {
        onSuccess: () => {
          toast.success(`Interrupt requested for ${taskDisplayTitle(task)}.`)
          stream.refresh()
        },
        onError: (error) => setTaskError({ title: 'Could not interrupt the task', error }),
      },
    )
  }

  const collectPatches = () => {
    setActionError(undefined)
    collect.mutate(swarmId, {
      onSuccess: (updated) => {
        toast.success(
          updated.swarm.integrationResult === null
            ? 'Worker patches collected.'
            : 'Patches collected and integration finished.',
        )
        stream.refresh()
      },
      onError: (error) => setActionError({ title: 'Could not collect patches', error }),
    })
  }

  const confirmCancel = () => {
    setActionError(undefined)
    cancel.mutate(
      { swarmId, killSandboxes },
      {
        onSuccess: () => {
          setCancelOpen(false)
          toast.success('Swarm cancelled.')
          stream.refresh()
        },
        onError: (error) => {
          setCancelOpen(false)
          setActionError({ title: 'Could not cancel the swarm', error })
        },
      },
    )
  }

  const confirmDelete = () => {
    setActionError(undefined)
    remove.mutate(swarmId, {
      onSuccess: () => {
        setDeleteOpen(false)
        toast.success('Swarm deleted.')
        onBack()
      },
      onError: (error) => {
        setDeleteOpen(false)
        setActionError({ title: 'Could not delete the swarm', error })
      },
    })
  }

  const backButton = (
    <Button variant="ghost" size="sm" className="self-start" onClick={onBack}>
      <ArrowLeft className="size-3.5" aria-hidden />
      All swarms
    </Button>
  )

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-4">
        {backButton}
        <Skeleton className="h-36 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    )
  }

  if (query.isError && detail === undefined) {
    return (
      <div className="flex flex-col gap-4">
        {backButton}
        <ErrorAlert error={query.error} title="Could not load the swarm" />
      </div>
    )
  }

  if (swarm === undefined) {
    return (
      <div className="flex flex-col gap-4">
        {backButton}
        <ErrorAlert title="Could not load the swarm" error={new Error('The swarm is unavailable.')} />
      </div>
    )
  }

  const statusMeta = swarmStatusMeta(swarm.status)
  const completedTasks = tasks.filter((task) => task.status === 'completed')
  const patchTask = patchTaskId === null ? undefined : tasks.find((task) => task.id === patchTaskId)
  const interruptVariables = interrupt.isPending ? interrupt.variables : undefined
  const interruptPendingFor = interruptVariables?.taskId ?? null
  const metadataEntries = Object.entries(swarm.metadata).filter(([, value]) => value.length > 0)

  return (
    <div className="flex flex-col gap-4">
      {backButton}

      {query.isError ? (
        <ErrorAlert error={query.error} title="Could not refresh the swarm" />
      ) : null}
      {actionError === undefined ? null : (
        <ErrorAlert error={actionError.error} title={actionError.title} />
      )}

      <Card>
        <CardHeader className="flex-wrap items-start gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="break-words">{swarm.name}</CardTitle>
              <Badge variant={statusMeta.variant} size="sm">
                {statusMeta.label}
              </Badge>
              <Badge variant="outline" size="sm">
                {swarm.mode === 'fork' ? 'Fork' : 'Template'}
              </Badge>
            </div>
            <p className="flex items-center gap-1.5 pt-1 font-mono text-xs text-text-faint">
              <span>{swarm.id}</span>
              <CopyButton value={swarm.id} label="swarm ID" />
            </p>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                void query.refetch()
                stream.refresh()
              }}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              Refresh
            </Button>
            {completedTasks.length > 0 ? (
              <Button
                variant="secondary"
                size="sm"
                loading={collect.isPending}
                onClick={collectPatches}
              >
                <Layers className="size-3.5" aria-hidden />
                Collect patches
              </Button>
            ) : null}
            {swarmActive ? (
              <Button
                variant="outline"
                size="sm"
                className="text-tone-danger"
                onClick={() => {
                  setKillSandboxes(true)
                  setCancelOpen(true)
                }}
              >
                <Square className="size-3.5" aria-hidden />
                Cancel swarm
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              className="text-tone-danger"
              onClick={() => setDeleteOpen(true)}
            >
              <Trash2 className="size-3.5" aria-hidden />
              Delete
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {swarm.error === null ? null : (
            <Alert variant="danger" title="Swarm error">
              <span className="break-words whitespace-pre-wrap">{swarm.error}</span>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="running" size="sm">
              {swarm.completedCount}/{swarm.taskCount} completed
            </Badge>
            {swarm.failedCount > 0 ? (
              <Badge variant="error" size="sm">
                {swarm.failedCount} failed
              </Badge>
            ) : null}
            {swarm.runningCount > 0 ? (
              <Badge variant="info" size="sm">
                {swarm.runningCount} running
              </Badge>
            ) : null}
            <Badge variant={swarm.integrationEnabled ? 'brand' : 'neutral'} size="sm">
              {swarm.integrationEnabled
                ? swarm.integrationResult === null
                  ? 'Integration enabled'
                  : 'Integration finished'
                : 'Integration off'}
            </Badge>
          </div>

          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <DetailRow label="Source">
              {swarm.mode === 'fork' ? (
                swarm.sourceSandboxId === null ? (
                  'Fork'
                ) : (
                  <span className="flex flex-wrap items-center gap-1.5">
                    Fork of{' '}
                    <ConsoleLink
                      to="/machines/$sandboxId"
                      params={{ sandboxId: swarm.sourceSandboxId }}
                      className="font-mono text-text-link underline-offset-2 hover:underline"
                    >
                      {swarm.sourceSandboxId}
                    </ConsoleLink>
                  </span>
                )
              ) : (
                <span className="font-mono">{swarm.template ?? 'Deployment default'}</span>
              )}
            </DetailRow>
            <DetailRow label="Harness / model">
              {harnessLabel(swarm.harness)}
              {swarm.model ? ` · ${swarm.model}` : ''}
            </DetailRow>
            <DetailRow label="Working directory">
              <span className="font-mono">{swarm.cwd}</span>
            </DetailRow>
            <DetailRow label="Concurrency">{swarm.concurrency} at a time</DetailRow>
            <DetailRow label="Worker timeout">{swarm.timeoutSeconds}s</DetailRow>
            <DetailRow label="Prompt timeout">{swarm.promptTimeoutSeconds}s</DetailRow>
            <DetailRow label="Auto-cleanup">
              {swarm.autoCleanup ? 'Workers cleaned on completion' : 'Workers kept for inspection'}
            </DetailRow>
            <DetailRow label="Created">
              <span title={formatAbsolute(swarm.createdAt)}>
                {relativeOrAbsolute(swarm.createdAt)}
              </span>
            </DetailRow>
            <DetailRow label="Started">
              <span title={swarm.startedAt ? formatAbsolute(swarm.startedAt) : undefined}>
                {relativeOrAbsolute(swarm.startedAt)}
              </span>
            </DetailRow>
            <DetailRow label="Finished">
              <span title={swarm.finishedAt ? formatAbsolute(swarm.finishedAt) : undefined}>
                {relativeOrAbsolute(swarm.finishedAt)}
              </span>
            </DetailRow>
            {metadataEntries.length > 0 ? (
              <div className="sm:col-span-2 lg:col-span-4">
                <DetailRow label="Metadata">
                  <span className="flex flex-wrap gap-1.5">
                    {metadataEntries.map(([key, value]) => (
                      <Badge key={key} variant="outline" size="sm">
                        {key}: {value}
                      </Badge>
                    ))}
                  </span>
                </DetailRow>
              </div>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      {swarm.integrationResult === null ? null : (
        <IntegrationResultCard result={swarm.integrationResult} taskLabels={taskLabels} />
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Layers className="size-4 text-tone-brand" aria-hidden />
            Tasks
            <span className="font-normal text-text-faint">({tasks.length})</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {tasks.length === 0 ? (
            <p className="text-xs text-text-muted">This swarm has no tasks.</p>
          ) : (
            <TableContainer aria-label="Swarm tasks">
              <Table className="min-w-[64rem]">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12">#</TableHead>
                    <TableHead>Task</TableHead>
                    <TableHead className="w-36">Status</TableHead>
                    <TableHead className="w-44">Worker</TableHead>
                    <TableHead className="w-44">Harness</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="w-64">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tasks.map((task) => {
                    const meta = swarmTaskStatusMeta(task.status)
                    const selected = task.id === selectedTaskId
                    const active = TASK_ACTIVE_STATUSES.has(task.status)
                    const hasPatch = task.diffStat !== null || task.patchBytes > 0
                    return (
                      <TableRow
                        key={task.id}
                        className={selected ? 'bg-surface-selected' : undefined}
                      >
                        <TableCell className="font-mono text-xs text-text-faint">
                          {task.index + 1}
                        </TableCell>
                        <TableCell className="max-w-sm whitespace-normal">
                          <p className="font-medium text-text-primary">
                            {taskDisplayTitle(task)}
                          </p>
                          <p className="line-clamp-2 pt-0.5 text-xs text-text-muted" title={task.prompt}>
                            {task.prompt}
                          </p>
                          <p className="pt-0.5 font-mono text-[0.68rem] text-text-faint">
                            {task.id}
                          </p>
                        </TableCell>
                        <TableCell>
                          <Badge variant={meta.variant} size="sm">
                            {meta.label}
                          </Badge>
                          {task.exitCode === null ? null : (
                            <p className="pt-1 font-mono text-[0.7rem] text-text-faint">
                              exit {task.exitCode}
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          {task.sandboxId === null ? (
                            <span className="text-text-faint">—</span>
                          ) : (
                            <span className="font-mono text-xs text-text-muted">
                              {task.sandboxId}
                            </span>
                          )}
                          {task.agentPromptId === null ? null : (
                            <p className="pt-0.5 font-mono text-[0.68rem] text-text-faint">
                              prompt {task.agentPromptId}
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-normal text-xs text-text-muted">
                          <p>{harnessLabel(task.harness ?? swarm.harness)}</p>
                          <p className="font-mono text-[0.68rem] text-text-faint">
                            {task.model ?? swarm.model ?? 'default model'}
                          </p>
                        </TableCell>
                        <TableCell className="max-w-xs whitespace-normal">
                          {task.summary ? (
                            <p className="line-clamp-3 text-xs text-text-secondary" title={task.summary}>
                              {task.summary}
                            </p>
                          ) : null}
                          {task.error ? (
                            <p className="line-clamp-3 text-xs text-tone-danger" title={task.error}>
                              {task.error}
                            </p>
                          ) : null}
                          {!task.summary && !task.error ? (
                            <span className="text-xs text-text-faint">—</span>
                          ) : null}
                          {task.diffStat || task.patchBytes > 0 ? (
                            <p className="pt-1 font-mono text-[0.68rem] text-text-faint">
                              {task.diffStat ? task.diffStat.split('\n').slice(-1)[0] : `${formatBytes(task.patchBytes)} patch`}
                              {task.patchTruncated ? ' (truncated)' : ''}
                            </p>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              variant={selected ? 'secondary' : 'outline'}
                              size="xs"
                              onClick={() => toggleTask(task.id)}
                            >
                              {selected ? 'Hide details' : 'Details'}
                            </Button>
                            {hasPatch || task.status === 'completed' ? (
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => togglePatch(task.id)}
                              >
                                <FileText className="size-3.5" aria-hidden />
                                {patchTaskId === task.id ? 'Hide patch' : 'Patch'}
                              </Button>
                            ) : null}
                            {task.status === 'running' ? (
                              <Button
                                variant="ghost"
                                size="xs"
                                loading={interruptPendingFor === task.id}
                                onClick={() => interruptTask(task)}
                              >
                                <Square className="size-3.5" aria-hidden />
                                Interrupt
                              </Button>
                            ) : null}
                            {active && task.sandboxId !== null && (!swarm.autoCleanup || task.status === 'running') ? (
                              <ConsoleLink
                                to="/agents"
                                search={{
                                  sandbox: task.sandboxId,
                                  ...(task.conversationId === null
                                    ? {}
                                    : { conversation: task.conversationId }),
                                }}
                                className="inline-flex min-h-7 items-center rounded-md px-2.5 py-1 text-xs font-medium text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                              >
                                Agent
                              </ConsoleLink>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </TableContainer>
          )}

          {selectedTask === undefined ? null : (
            <section
              id="swarm-task-panel"
              aria-label={`${taskDisplayTitle(selectedTask)} details`}
              className="flex flex-col gap-4 rounded-lg border border-border-default bg-secondary-bg p-4"
            >
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-text-primary">
                      {taskDisplayTitle(selectedTask)}
                    </h3>
                    <Badge variant={swarmTaskStatusMeta(selectedTask.status).variant} size="sm">
                      {swarmTaskStatusMeta(selectedTask.status).label}
                    </Badge>
                    <Badge variant="outline" size="sm">
                      Task {selectedTask.index + 1}
                    </Badge>
                  </div>
                  <p className="flex items-center gap-1.5 pt-0.5 font-mono text-xs text-text-faint">
                    <span>{selectedTask.id}</span>
                    <CopyButton value={selectedTask.id} label="task ID" />
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto"
                  aria-label="Close task details"
                  onClick={() => {
                    setSelectedTaskId(null)
                    setPatchTaskId(null)
                    setTaskError(undefined)
                    setSteerError(undefined)
                    setSteerText('')
                  }}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              </div>

              <p className="rounded-md bg-surface-base px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-text-secondary ring-1 ring-border-subtle ring-inset">
                {selectedTask.prompt}
              </p>

              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <DetailRow label="Harness / model">
                  {harnessLabel(selectedTask.harness ?? swarm.harness)}
                  {' · '}
                  {selectedTask.model ?? swarm.model ?? 'default model'}
                </DetailRow>
                <DetailRow label="Working directory">
                  <span className="font-mono">{selectedTask.cwd}</span>
                </DetailRow>
                <DetailRow label="Worker sandbox">
                  {selectedTask.sandboxId === null ? (
                    <span className="text-text-faint">None</span>
                  ) : (
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono">{selectedTask.sandboxId}</span>
                      {!swarm.autoCleanup || TASK_ACTIVE_STATUSES.has(selectedTask.status) ? (
                        <ConsoleLink
                          to="/agents"
                          search={{
                            sandbox: selectedTask.sandboxId,
                            ...(selectedTask.conversationId === null
                              ? {}
                              : { conversation: selectedTask.conversationId }),
                          }}
                          className="text-text-link underline-offset-2 hover:underline"
                        >
                          Open agent
                        </ConsoleLink>
                      ) : null}
                    </span>
                  )}
                </DetailRow>
                <DetailRow label="Conversation">
                  <span className="font-mono">{selectedTask.conversationId ?? '—'}</span>
                </DetailRow>
                <DetailRow label="Started">
                  <span title={selectedTask.startedAt ? formatAbsolute(selectedTask.startedAt) : undefined}>
                    {relativeOrAbsolute(selectedTask.startedAt)}
                  </span>
                </DetailRow>
                <DetailRow label="Finished">
                  <span title={selectedTask.finishedAt ? formatAbsolute(selectedTask.finishedAt) : undefined}>
                    {relativeOrAbsolute(selectedTask.finishedAt)}
                  </span>
                </DetailRow>
                <DetailRow label="Patch">
                  {selectedTask.patchBytes > 0
                    ? `${formatBytes(selectedTask.patchBytes)}${selectedTask.patchTruncated ? ' (truncated)' : ''}`
                    : 'No patch captured'}
                </DetailRow>
                <DetailRow label="Exit code">
                  {selectedTask.exitCode === null ? '—' : selectedTask.exitCode}
                </DetailRow>
              </dl>

              {selectedTask.summary === null || selectedTask.summary.length === 0 ? null : (
                <div className="flex flex-col gap-1">
                  <p className="text-xs font-medium text-text-secondary">Summary</p>
                  <p className="max-h-60 overflow-y-auto rounded-md bg-surface-base px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-text-secondary ring-1 ring-border-subtle ring-inset">
                    {selectedTask.summary}
                  </p>
                </div>
              )}

              {selectedTask.error === null || selectedTask.error.length === 0 ? null : (
                <Alert variant="danger" title="Task error">
                  <span className="break-words whitespace-pre-wrap">{selectedTask.error}</span>
                </Alert>
              )}

              {selectedTask.status === 'running' ? (
                <div className="flex flex-col gap-2 rounded-md bg-surface-base p-3 ring-1 ring-border-subtle ring-inset">
                  <Field
                    label="Steer this task"
                    hint="Interrupts the task's current turn and immediately queues this prompt in the same conversation, preserving its history."
                    error={steerError}
                  >
                    {(control) => (
                      <Textarea
                        {...control}
                        value={steerText}
                        onChange={(event) => {
                          setSteerText(event.target.value)
                          setSteerError(undefined)
                        }}
                        placeholder="Also update the tests for the new endpoint."
                        className="min-h-16"
                        autoComplete="off"
                      />
                    )}
                  </Field>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      loading={steer.isPending}
                      onClick={submitSteer}
                    >
                      <Send className="size-3.5" aria-hidden />
                      Steer task
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      loading={interruptPendingFor === selectedTask.id}
                      onClick={() => interruptTask(selectedTask)}
                    >
                      <Square className="size-3.5" aria-hidden />
                      Interrupt turn
                    </Button>
                  </div>
                </div>
              ) : null}

              {taskError === undefined ? null : (
                <ErrorAlert error={taskError.error} title={taskError.title} />
              )}

              {patchTask !== undefined && patchTaskId === selectedTask.id ? (
                <TaskPatchPanel swarmId={swarmId} task={patchTask} open />
              ) : null}
            </section>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-wrap items-center gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <ShieldCheck className="size-4 text-tone-brand" aria-hidden />
            {selectedTask === undefined
              ? 'Swarm events'
              : `Events for ${taskDisplayTitle(selectedTask)}`}
          </CardTitle>
          {stream.loading ? (
            <span className="text-xs text-text-faint">Loading…</span>
          ) : (
            <span className="text-xs text-text-faint">
              {stream.events.length} event{stream.events.length === 1 ? '' : 's'}
              {swarmActive ? ' · live' : ''}
            </span>
          )}
        </CardHeader>
        <CardContent>
          <SwarmEventFeed
            events={stream.events}
            loading={stream.loading}
            streaming={
              swarmActive &&
              (selectedTask === undefined || TASK_ACTIVE_STATUSES.has(selectedTask.status))
            }
            error={stream.error}
            onRetry={stream.refresh}
            taskLabels={taskLabels}
            emptyLabel={
              selectedTask === undefined
                ? 'Events appear as soon as the swarm starts provisioning workers.'
                : 'No events for this task yet.'
            }
          />
        </CardContent>
      </Card>

      <ConfirmDialog
        open={cancelOpen}
        onOpenChange={(open) => {
          if (!cancel.isPending) setCancelOpen(open)
        }}
        title="Cancel this swarm?"
        description={
          <span className="flex flex-col gap-2">
            <span>
              Running workers are interrupted and all non-terminal tasks are marked cancelled. This
              cannot be resumed.
            </span>
            <span className="flex items-start justify-between gap-3 rounded-md bg-surface-sunken/60 px-3 py-2 text-xs">
              <span className="min-w-0">
                <span className="block font-medium text-text-primary">Kill worker sandboxes</span>
                <span className="block text-text-muted">
                  Also kills worker sandboxes and deletes fork snapshots. Turn off to keep them for
                  inspection.
                </span>
              </span>
              <Switch
                aria-label="Kill worker sandboxes"
                checked={killSandboxes}
                onCheckedChange={setKillSandboxes}
              />
            </span>
          </span>
        }
        confirmLabel="Cancel swarm"
        busy={cancel.isPending}
        onConfirm={confirmCancel}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!remove.isPending) setDeleteOpen(open)
        }}
        title="Delete this swarm?"
        description="Any active workers are cancelled and their sandboxes are killed, then the swarm and its event log are permanently deleted. Collected patches and integration results are removed with it."
        confirmLabel="Delete swarm"
        busy={remove.isPending}
        onConfirm={confirmDelete}
      />
    </div>
  )
}

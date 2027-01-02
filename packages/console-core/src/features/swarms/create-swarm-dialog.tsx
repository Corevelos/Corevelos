import {
  AGENT_HARNESSES,
  CreateSwarmBodySchema,
  type AgentHarness,
  type SwarmDetail,
} from '@corevelos/contract'
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'

import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { useSandboxes, useTemplates } from '../../lib/api/core-hooks'
import { machineDisplayName } from '../../lib/hosting'
import { useAgentCredentialProfiles } from '../credentials/api'
import { useActiveProject } from '../workspace/workspace-state'
import { newSwarmIdempotencyKey, useCreateSwarm } from './api'

export const HARNESS_LABELS: Record<AgentHarness, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
}

const SOURCE_DEFAULT = 'default'
const SOURCE_TEMPLATE = 'template'
const SOURCE_FORK = 'fork'
const PROFILE_DEFAULT = '__default__'
const PROFILE_NONE = 'none'
const HARNESS_DEFAULT = '__default__'
const NONE = '__none__'

type SourceKind = typeof SOURCE_DEFAULT | typeof SOURCE_TEMPLATE | typeof SOURCE_FORK

interface TaskDraft {
  key: number
  title: string
  prompt: string
  harness: string
  model: string
  cwd: string
  timeoutSeconds: string
  envText: string
}

function parseKeyValueLines(
  value: string,
  kind: 'env' | 'metadata',
): { ok: true; entries: Record<string, string> } | { ok: false; error: string } {
  const entries: Record<string, string> = {}
  for (const rawLine of value.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const equals = line.indexOf('=')
    if (equals <= 0) {
      return { ok: false, error: `Line “${line}” must use KEY=value syntax.` }
    }
    const key = line.slice(0, equals).trim()
    if (key.length === 0 || /\s/.test(key)) {
      return {
        ok: false,
        error: `${kind === 'env' ? 'Environment' : 'Metadata'} name “${key}” cannot be empty or contain spaces.`,
      }
    }
    entries[key] = line.slice(equals + 1)
  }
  return { ok: true, entries }
}

function optionalText(value: string): string | undefined {
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function Section({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-secondary-bg p-3.5">
      <div>
        <h3 className="text-sm font-medium text-text-primary">{title}</h3>
        {description === undefined ? null : (
          <p className="pt-0.5 text-xs text-text-muted">{description}</p>
        )}
      </div>
      {children}
    </section>
  )
}

function ToggleRow({
  label,
  description,
  checked,
  onCheckedChange,
}: {
  label: string
  description: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-md bg-surface-sunken/50 px-3 py-2 ring-1 ring-border-subtle ring-inset">
      <div className="min-w-0">
        <p className="text-xs font-medium text-text-primary">{label}</p>
        <p className="pt-0.5 text-[0.7rem] leading-relaxed text-text-muted">{description}</p>
      </div>
      <Switch aria-label={label} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  )
}

export function CreateSwarmDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (detail: SwarmDetail) => void
}) {
  const templatesQuery = useTemplates({}, { enabled: open })
  const sandboxesQuery = useSandboxes({}, { enabled: open })
  const profilesQuery = useAgentCredentialProfiles(open)
  const activeProject = useActiveProject()
  const mutation = useCreateSwarm()

  const templates = (templatesQuery.data ?? []).filter((template) => template.kind === 'template')
  const runningSandboxes = (sandboxesQuery.data ?? []).filter(
    (sandbox) => sandbox.state === 'running',
  )
  const profiles = profilesQuery.data ?? []

  const nextTaskKey = useRef(1)
  const idempotency = useRef<{ fingerprint: string; key: string } | null>(null)

  const [name, setName] = useState('')
  const [sourceKind, setSourceKind] = useState<SourceKind>(SOURCE_DEFAULT)
  const [templateId, setTemplateId] = useState('')
  const [sourceSandboxId, setSourceSandboxId] = useState('')
  const [harness, setHarness] = useState(HARNESS_DEFAULT)
  const [model, setModel] = useState('')
  const [credentialProfile, setCredentialProfile] = useState(PROFILE_DEFAULT)
  const [cwd, setCwd] = useState('/workspace')
  const [concurrency, setConcurrency] = useState('4')
  const [timeoutSeconds, setTimeoutSeconds] = useState('3600')
  const [promptTimeoutSeconds, setPromptTimeoutSeconds] = useState('3600')
  const [promptPrefix, setPromptPrefix] = useState('')
  const [setupCommand, setSetupCommand] = useState('')
  const [envText, setEnvText] = useState('')
  const [metadataText, setMetadataText] = useState('')
  const [autoCleanup, setAutoCleanup] = useState(false)
  const [tasks, setTasks] = useState<TaskDraft[]>([])

  const [integrationEnabled, setIntegrationEnabled] = useState(true)
  const [collectPatches, setCollectPatches] = useState(true)
  const [applyPatches, setApplyPatches] = useState(true)
  const [keepBase, setKeepBase] = useState(true)
  const [integrationCwd, setIntegrationCwd] = useState('')
  const [baseSandboxId, setBaseSandboxId] = useState(NONE)
  const [integrationTemplate, setIntegrationTemplate] = useState(NONE)
  const [verifyCommand, setVerifyCommand] = useState('')
  const [previewPort, setPreviewPort] = useState('')

  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | undefined>(undefined)

  const blankTask = (): TaskDraft => ({
    key: nextTaskKey.current++,
    title: '',
    prompt: '',
    harness: HARNESS_DEFAULT,
    model: '',
    cwd: '',
    timeoutSeconds: '',
    envText: '',
  })

  useEffect(() => {
    if (!open) return
    setName('')
    setSourceKind(SOURCE_DEFAULT)
    setTemplateId('')
    setSourceSandboxId('')
    setHarness(HARNESS_DEFAULT)
    setModel('')
    setCredentialProfile(PROFILE_DEFAULT)
    setCwd('/workspace')
    setConcurrency('4')
    setTimeoutSeconds('3600')
    setPromptTimeoutSeconds('3600')
    setPromptPrefix('')
    setSetupCommand('')
    setEnvText('')
    setMetadataText('')
    setAutoCleanup(false)
    setTasks([blankTask()])
    setIntegrationEnabled(true)
    setCollectPatches(true)
    setApplyPatches(true)
    setKeepBase(true)
    setIntegrationCwd('')
    setBaseSandboxId(NONE)
    setIntegrationTemplate(NONE)
    setVerifyCommand('')
    setPreviewPort('')
    setErrors({})
    setFormError(undefined)
    idempotency.current = null
    mutation.reset()
    // Reset the form only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Keep selects valid when their option sources load or disappear.
  useEffect(() => {
    if (!open) return
    if (templateId !== '' && templates.some((template) => template.templateId === templateId)) return
    if (templateId !== '') setTemplateId('')
  }, [open, templates, templateId])

  useEffect(() => {
    if (!open) return
    if (
      sourceSandboxId !== '' &&
      runningSandboxes.some((sandbox) => sandbox.sandboxId === sourceSandboxId)
    ) {
      return
    }
    if (sourceSandboxId !== '') setSourceSandboxId('')
  }, [open, runningSandboxes, sourceSandboxId])

  useEffect(() => {
    if (!open) return
    if (
      credentialProfile === PROFILE_DEFAULT ||
      credentialProfile === PROFILE_NONE ||
      profiles.some((profile) => profile.id === credentialProfile)
    ) {
      return
    }
    setCredentialProfile(PROFILE_DEFAULT)
  }, [open, profiles, credentialProfile])

  const clearError = (key: string) => {
    setErrors((previous) => {
      if (!(key in previous)) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
  }

  const updateTask = (index: number, patch: Partial<TaskDraft>) => {
    setTasks((previous) => previous.map((task, i) => (i === index ? { ...task, ...patch } : task)))
    for (const key of Object.keys(patch)) {
      clearError(`tasks.${index}.${key === 'envText' ? 'env' : key}`)
    }
    if ('prompt' in patch) clearError(`tasks.${index}.prompt`)
  }

  const addTask = () => {
    if (tasks.length >= 64) {
      setFormError('A swarm can contain at most 64 tasks.')
      return
    }
    setTasks((previous) => [...previous, blankTask()])
  }

  const removeTask = (index: number) => {
    setTasks((previous) => (previous.length <= 1 ? previous : previous.filter((_, i) => i !== index)))
    setErrors({})
  }

  const requestClose = (next: boolean) => {
    if (mutation.isPending) return
    if (!next) {
      setFormError(undefined)
      setErrors({})
    }
    onOpenChange(next)
  }

  const submit = () => {
    const nextErrors: Record<string, string> = {}
    if (sourceKind === SOURCE_TEMPLATE && templateId === '') {
      nextErrors.source = 'Choose a template for worker sandboxes.'
    }
    if (sourceKind === SOURCE_FORK && sourceSandboxId === '') {
      nextErrors.source = 'Choose a running sandbox to fork workers from.'
    }

    const parsedEnv = parseKeyValueLines(envText, 'env')
    if (!parsedEnv.ok) nextErrors.env = parsedEnv.error
    const parsedMetadata = parseKeyValueLines(metadataText, 'metadata')
    if (!parsedMetadata.ok) nextErrors.metadata = parsedMetadata.error

    const taskInputs = tasks.map((task, index) => {
      if (task.prompt.trim().length === 0) {
        nextErrors[`tasks.${index}.prompt`] = 'Enter a prompt for this task.'
      }
      if (task.envText.trim().length > 0) {
        const parsedTaskEnv = parseKeyValueLines(task.envText, 'env')
        if (!parsedTaskEnv.ok) nextErrors[`tasks.${index}.env`] = parsedTaskEnv.error
      }
      const taskEnv =
        task.envText.trim().length === 0 ? undefined : parseKeyValueLines(task.envText, 'env')
      return {
        ...(optionalText(task.title) === undefined ? {} : { title: optionalText(task.title) }),
        prompt: task.prompt,
        ...(task.harness === HARNESS_DEFAULT ? {} : { harness: task.harness as AgentHarness }),
        ...(optionalText(task.model) === undefined ? {} : { model: optionalText(task.model) }),
        ...(optionalText(task.cwd) === undefined ? {} : { cwd: optionalText(task.cwd) }),
        ...(task.timeoutSeconds.trim() === ''
          ? {}
          : { timeoutSeconds: Number(task.timeoutSeconds) }),
        ...(taskEnv !== undefined && taskEnv.ok && Object.keys(taskEnv.entries).length > 0
          ? { env: taskEnv.entries }
          : {}),
      }
    })

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      setFormError('Check the highlighted fields.')
      return
    }

    const integration = integrationEnabled
      ? {
          enabled: true,
          ...(optionalText(integrationCwd) === undefined
            ? {}
            : { cwd: optionalText(integrationCwd) }),
          ...(baseSandboxId === NONE ? {} : { baseSandboxId }),
          ...(integrationTemplate === NONE ? {} : { template: integrationTemplate }),
          collectPatches,
          applyPatches,
          ...(optionalText(verifyCommand) === undefined
            ? {}
            : { verifyCommand: verifyCommand }),
          ...(previewPort.trim() === '' ? {} : { previewPort: Number(previewPort) }),
          keepBase,
        }
      : { enabled: false }

    const rawBody = {
      ...(optionalText(name) === undefined ? {} : { name: optionalText(name) }),
      ...(sourceKind === SOURCE_TEMPLATE ? { template: templateId } : {}),
      ...(sourceKind === SOURCE_FORK ? { sourceSandboxId } : {}),
      ...(harness === HARNESS_DEFAULT ? {} : { harness: harness as AgentHarness }),
      ...(optionalText(model) === undefined ? {} : { model: optionalText(model) }),
      ...(credentialProfile === PROFILE_DEFAULT ? {} : { credentialProfile }),
      cwd: optionalText(cwd) ?? '/workspace',
      ...(optionalText(promptPrefix) === undefined
        ? {}
        : { promptPrefix: promptPrefix }),
      ...(optionalText(setupCommand) === undefined
        ? {}
        : { setupCommand: setupCommand }),
      ...(parsedEnv.ok && Object.keys(parsedEnv.entries).length > 0
        ? { env: parsedEnv.entries }
        : {}),
      ...(concurrency.trim() === '' ? {} : { concurrency: Number(concurrency) }),
      ...(timeoutSeconds.trim() === '' ? {} : { timeoutSeconds: Number(timeoutSeconds) }),
      ...(promptTimeoutSeconds.trim() === ''
        ? {}
        : { promptTimeoutSeconds: Number(promptTimeoutSeconds) }),
      tasks: taskInputs,
      integration,
      autoCleanup,
      ...(parsedMetadata.ok && Object.keys(parsedMetadata.entries).length > 0
        ? { metadata: parsedMetadata.entries }
        : {}),
      ...(activeProject.activeProjectId === null ? {} : { projectId: activeProject.activeProjectId }),
    }

    const parsed = CreateSwarmBodySchema.safeParse(rawBody)
    if (!parsed.success) {
      const mapped: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const path = issue.path.join('.')
        const mappedPath =
          path.startsWith('integration.') || path === 'integration'
            ? path
            : path === 'template' || path === 'sourceSandboxId'
              ? 'source'
              : path
        if (!(mappedPath in mapped)) {
          mapped[mappedPath] = issue.message
        }
      }
      setErrors(mapped)
      setFormError(parsed.error.issues[0]?.message ?? 'Check the swarm configuration.')
      return
    }

    setErrors({})
    setFormError(undefined)
    const fingerprint = JSON.stringify(parsed.data)
    if (idempotency.current === null || idempotency.current.fingerprint !== fingerprint) {
      idempotency.current = { fingerprint, key: newSwarmIdempotencyKey() }
    }
    mutation.mutate(
      { body: parsed.data, idempotencyKey: idempotency.current.key },
      {
        onSuccess: (detail) => {
          toast.success(`Swarm “${detail.swarm.name}” created with ${detail.swarm.taskCount} task${detail.swarm.taskCount === 1 ? '' : 's'}.`)
          idempotency.current = null
          onOpenChange(false)
          onCreated(detail)
        },
      },
    )
  }

  const defaultProfile = profiles.find((profile) => profile.isDefault)

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New agent swarm</DialogTitle>
          <DialogDescription>
            Fan out coding-agent tasks across fresh template sandboxes or forks of a running
            sandbox. Workers run concurrently; each task gets its own sandbox and conversation.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <Section
            title="Swarm source"
            description={
              activeProject.activeProject === null
                ? undefined
                : `Created in project “${activeProject.activeProject.name}”.`
            }
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name" hint="Optional; defaults to a name with the task count.">
                {(control) => (
                  <Input
                    {...control}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Refactor billing flow"
                    autoComplete="off"
                  />
                )}
              </Field>
              <Field label="Worker source" required error={errors.source}>
                {(control) => (
                  <Select
                    value={sourceKind}
                    onValueChange={(value) => {
                      setSourceKind(value as SourceKind)
                      clearError('source')
                      setFormError(undefined)
                    }}
                  >
                    <SelectTrigger id={control.id} aria-label="Worker source">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SOURCE_DEFAULT}>Deployment default template</SelectItem>
                      <SelectItem value={SOURCE_TEMPLATE}>Template</SelectItem>
                      <SelectItem value={SOURCE_FORK}>Fork running sandbox</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>

            {sourceKind === SOURCE_TEMPLATE ? (
              <Field
                label="Template"
                required
                error={errors.source}
                hint={
                  templatesQuery.isPending
                    ? 'Loading templates…'
                    : templates.length === 0
                      ? 'No templates are available to this workspace.'
                      : 'One fresh sandbox is created from this template per task.'
                }
              >
                {(control) => (
                  <Select
                    value={templateId}
                    onValueChange={(value) => {
                      setTemplateId(value)
                      clearError('source')
                    }}
                  >
                    <SelectTrigger id={control.id} aria-label="Worker template">
                      <SelectValue placeholder="Select a template" />
                    </SelectTrigger>
                    <SelectContent>
                      {templates.map((template) => (
                        <SelectItem key={template.templateId} value={template.templateId}>
                          {template.name ? `${template.name} (${template.templateId})` : template.templateId}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            ) : null}

            {sourceKind === SOURCE_FORK ? (
              <Field
                label="Source sandbox"
                required
                error={errors.source}
                hint={
                  sandboxesQuery.isPending
                    ? 'Loading running sandboxes…'
                    : runningSandboxes.length === 0
                      ? 'Start a running sandbox first; workers are forked from its disk and workspace state.'
                      : 'Each worker gets its own copy of this running sandbox.'
                }
              >
                {(control) => (
                  <Select
                    value={sourceSandboxId}
                    onValueChange={(value) => {
                      setSourceSandboxId(value)
                      clearError('source')
                    }}
                  >
                    <SelectTrigger id={control.id} aria-label="Source sandbox">
                      <SelectValue placeholder="Select a running sandbox" />
                    </SelectTrigger>
                    <SelectContent>
                      {runningSandboxes.map((sandbox) => (
                        <SelectItem key={sandbox.sandboxId} value={sandbox.sandboxId}>
                          {machineDisplayName(sandbox)} ({sandbox.sandboxId})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Harness" hint="Applies unless a task overrides it.">
                {(control) => (
                  <Select value={harness} onValueChange={setHarness}>
                    <SelectTrigger id={control.id} aria-label="Harness">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={HARNESS_DEFAULT}>Default for sandbox</SelectItem>
                      {AGENT_HARNESSES.map((entry) => (
                        <SelectItem key={entry} value={entry}>
                          {HARNESS_LABELS[entry]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label="Model" hint="Optional; harness default when empty.">
                {(control) => (
                  <Input
                    {...control}
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                    placeholder="claude-sonnet-5-6"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                )}
              </Field>
              <Field
                label="Credential profile"
                hint="Supplies API keys or subscription logins to every worker."
              >
                {(control) => (
                  <Select value={credentialProfile} onValueChange={setCredentialProfile}>
                    <SelectTrigger id={control.id} aria-label="Credential profile">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={PROFILE_DEFAULT}>
                        {defaultProfile ? `Default profile (${defaultProfile.name})` : 'Default profile'}
                      </SelectItem>
                      <SelectItem value={PROFILE_NONE}>None (no managed credentials)</SelectItem>
                      {profiles.map((profile) => (
                        <SelectItem key={profile.id} value={profile.id}>
                          {profile.name}
                          {profile.isDefault ? ' (default)' : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>

            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Working directory" error={errors.cwd}>
                {(control) => (
                  <Input
                    {...control}
                    value={cwd}
                    onChange={(event) => {
                      setCwd(event.target.value)
                      clearError('cwd')
                    }}
                    placeholder="/workspace"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                )}
              </Field>
              <Field label="Concurrency" error={errors.concurrency}>
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={1}
                    max={64}
                    value={concurrency}
                    onChange={(event) => {
                      setConcurrency(event.target.value)
                      clearError('concurrency')
                    }}
                  />
                )}
              </Field>
              <Field label="Worker timeout (s)" error={errors.timeoutSeconds}>
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={30}
                    max={86400}
                    value={timeoutSeconds}
                    onChange={(event) => {
                      setTimeoutSeconds(event.target.value)
                      clearError('timeoutSeconds')
                    }}
                  />
                )}
              </Field>
              <Field label="Prompt timeout (s)" error={errors.promptTimeoutSeconds}>
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={1}
                    max={86400}
                    value={promptTimeoutSeconds}
                    onChange={(event) => {
                      setPromptTimeoutSeconds(event.target.value)
                      clearError('promptTimeoutSeconds')
                    }}
                  />
                )}
              </Field>
            </div>

            <Field
              label="Shared prompt prefix"
              hint="Optional repository context or rules prepended to every task prompt."
            >
              {(control) => (
                <Textarea
                  {...control}
                  value={promptPrefix}
                  onChange={(event) => setPromptPrefix(event.target.value)}
                  placeholder="You are working in a TypeScript monorepo. Keep changes minimal and run the existing tests."
                  className="min-h-16"
                  autoComplete="off"
                />
              )}
            </Field>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label="Setup command"
                hint="Run once per worker before the agent prompt, e.g. npm ci."
              >
                {(control) => (
                  <Input
                    {...control}
                    value={setupCommand}
                    onChange={(event) => setSetupCommand(event.target.value)}
                    placeholder="npm ci"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                )}
              </Field>
              <Field
                label="Worker environment"
                hint="KEY=value per line. Write-only; never returned in swarm responses."
                error={errors.env}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    value={envText}
                    onChange={(event) => {
                      setEnvText(event.target.value)
                      clearError('env')
                    }}
                    placeholder="NODE_ENV=test"
                    className="min-h-16 font-mono text-xs"
                    autoComplete="off"
                    spellCheck={false}
                  />
                )}
              </Field>
            </div>
          </Section>

          <Section
            title={`Tasks (${tasks.length})`}
            description="Each task runs in its own worker sandbox. Tasks can override harness, model, working directory, timeout, and environment."
          >
            {errors.tasks === undefined ? null : (
              <p className="text-xs text-tone-danger">{errors.tasks}</p>
            )}
            <div className="flex flex-col gap-3">
              {tasks.map((task, index) => (
                <div
                  key={task.key}
                  className="flex flex-col gap-3 rounded-lg bg-surface-base p-3 ring-1 ring-border-subtle ring-inset"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-xs font-medium text-text-secondary">
                      Task {index + 1}
                      {task.title.trim().length > 0 ? (
                        <Badge variant="outline" size="sm">
                          {task.title.trim()}
                        </Badge>
                      ) : null}
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-tone-danger"
                      disabled={tasks.length <= 1}
                      onClick={() => removeTask(index)}
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                      Remove
                    </Button>
                  </div>

                  <Field label="Title" hint="Optional short label shown in the task list.">
                    {(control) => (
                      <Input
                        {...control}
                        value={task.title}
                        onChange={(event) => updateTask(index, { title: event.target.value })}
                        placeholder="Fix failing auth tests"
                        autoComplete="off"
                      />
                    )}
                  </Field>

                  <Field
                    label="Prompt"
                    required
                    error={errors[`tasks.${index}.prompt`] ?? errors[`tasks.${index}.tasks`]}
                  >
                    {(control) => (
                      <Textarea
                        {...control}
                        value={task.prompt}
                        onChange={(event) => updateTask(index, { prompt: event.target.value })}
                        placeholder="Describe the concrete change this worker should make and how to verify it."
                        className="min-h-20"
                        autoComplete="off"
                      />
                    )}
                  </Field>

                  <div className="grid gap-3 sm:grid-cols-4">
                    <Field label="Harness">
                      {(control) => (
                        <Select
                          value={task.harness}
                          onValueChange={(value) => updateTask(index, { harness: value })}
                        >
                          <SelectTrigger id={control.id} aria-label={`Task ${index + 1} harness`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={HARNESS_DEFAULT}>Swarm default</SelectItem>
                            {AGENT_HARNESSES.map((entry) => (
                              <SelectItem key={entry} value={entry}>
                                {HARNESS_LABELS[entry]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </Field>
                    <Field label="Model" error={errors[`tasks.${index}.model`]}>
                      {(control) => (
                        <Input
                          {...control}
                          value={task.model}
                          onChange={(event) => updateTask(index, { model: event.target.value })}
                          placeholder="swarm default"
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono text-xs"
                        />
                      )}
                    </Field>
                    <Field label="Working directory" error={errors[`tasks.${index}.cwd`]}>
                      {(control) => (
                        <Input
                          {...control}
                          value={task.cwd}
                          onChange={(event) => updateTask(index, { cwd: event.target.value })}
                          placeholder={optionalText(cwd) ?? '/workspace'}
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono text-xs"
                        />
                      )}
                    </Field>
                    <Field label="Timeout (s)" error={errors[`tasks.${index}.timeoutSeconds`]}>
                      {(control) => (
                        <Input
                          {...control}
                          type="number"
                          min={1}
                          max={86400}
                          value={task.timeoutSeconds}
                          onChange={(event) =>
                            updateTask(index, { timeoutSeconds: event.target.value })
                          }
                          placeholder={promptTimeoutSeconds || '3600'}
                        />
                      )}
                    </Field>
                  </div>

                  <details className="text-xs text-text-muted">
                    <summary className="cursor-pointer select-none text-text-faint">
                      Task environment and advanced options
                    </summary>
                    <div className="pt-2">
                      <Field
                        label="Task environment"
                        hint="KEY=value per line. Overrides worker environment for this task only."
                        error={errors[`tasks.${index}.env`]}
                      >
                        {(control) => (
                          <Textarea
                            {...control}
                            value={task.envText}
                            onChange={(event) => updateTask(index, { envText: event.target.value })}
                            placeholder="DEBUG=1"
                            className="min-h-14 font-mono text-xs"
                            autoComplete="off"
                            spellCheck={false}
                          />
                        )}
                      </Field>
                    </div>
                  </details>
                </div>
              ))}
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="self-start"
              disabled={tasks.length >= 64}
              onClick={addTask}
            >
              <Plus className="size-3.5" aria-hidden />
              Add task
            </Button>
          </Section>

          <Section
            title="Integration and cleanup"
            description="After workers finish, collect their git patches and optionally merge them into a base sandbox, run a verify command, and expose a preview port."
          >
            <ToggleRow
              label="Integrate worker patches"
              description="Collect each completed worker's diff, apply it to a base sandbox, and optionally verify and preview."
              checked={integrationEnabled}
              onCheckedChange={setIntegrationEnabled}
            />

            {integrationEnabled ? (
              <div className="flex flex-col gap-3">
                <div className="grid gap-2 sm:grid-cols-3">
                  <ToggleRow
                    label="Collect patches"
                    description="Capture git diffs from completed workers."
                    checked={collectPatches}
                    onCheckedChange={setCollectPatches}
                  />
                  <ToggleRow
                    label="Apply patches"
                    description="Apply collected patches to the base sandbox."
                    checked={applyPatches}
                    onCheckedChange={setApplyPatches}
                  />
                  <ToggleRow
                    label="Keep base sandbox"
                    description="Leave an automatically created integration sandbox running for inspection."
                    checked={keepBase}
                    onCheckedChange={setKeepBase}
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    label="Base sandbox"
                    hint="Existing running sandbox to merge into. Leave unset to merge into the source or an automatically created sandbox."
                    error={errors['integration.baseSandboxId']}
                  >
                    {(control) => (
                      <Select
                        value={baseSandboxId}
                        onValueChange={(value) => {
                          setBaseSandboxId(value)
                          clearError('integration.baseSandboxId')
                        }}
                      >
                        <SelectTrigger id={control.id} aria-label="Integration base sandbox">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Automatic</SelectItem>
                          {runningSandboxes.map((sandbox) => (
                            <SelectItem key={sandbox.sandboxId} value={sandbox.sandboxId}>
                              {machineDisplayName(sandbox)} ({sandbox.sandboxId})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                  <Field
                    label="Integration template"
                    hint="Template for an automatic base sandbox when no base sandbox is chosen."
                    error={errors['integration.template']}
                  >
                    {(control) => (
                      <Select
                        value={integrationTemplate}
                        onValueChange={(value) => {
                          setIntegrationTemplate(value)
                          clearError('integration.template')
                        }}
                      >
                        <SelectTrigger id={control.id} aria-label="Integration template">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>Same as swarm / deployment default</SelectItem>
                          {templates.map((template) => (
                            <SelectItem key={template.templateId} value={template.templateId}>
                              {template.name ? `${template.name} (${template.templateId})` : template.templateId}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  <Field
                    label="Integration working directory"
                    hint="Optional; defaults to the swarm working directory."
                    error={errors['integration.cwd']}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        value={integrationCwd}
                        onChange={(event) => {
                          setIntegrationCwd(event.target.value)
                          clearError('integration.cwd')
                        }}
                        placeholder="/workspace"
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono text-xs"
                      />
                    )}
                  </Field>
                  <Field
                    label="Verify command"
                    hint="Run on the base sandbox after patches are applied."
                    error={errors['integration.verifyCommand']}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        value={verifyCommand}
                        onChange={(event) => {
                          setVerifyCommand(event.target.value)
                          clearError('integration.verifyCommand')
                        }}
                        placeholder="npm test"
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono text-xs"
                      />
                    )}
                  </Field>
                  <Field
                    label="Preview port"
                    hint="Optional port to expose from the base sandbox after integration."
                    error={errors['integration.previewPort']}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        type="number"
                        min={1}
                        max={65535}
                        value={previewPort}
                        onChange={(event) => {
                          setPreviewPort(event.target.value)
                          clearError('integration.previewPort')
                        }}
                        placeholder="3000"
                      />
                    )}
                  </Field>
                </div>
              </div>
            ) : null}

            <ToggleRow
              label="Auto-cleanup workers"
              description="Kill worker sandboxes and delete fork snapshots automatically when each task completes. Collected patches remain available."
              checked={autoCleanup}
              onCheckedChange={setAutoCleanup}
            />
          </Section>

          <details className="rounded-lg border border-border-subtle bg-secondary-bg px-3.5 py-3 text-xs text-text-muted">
            <summary className="cursor-pointer text-sm font-medium text-text-primary">
              Metadata
            </summary>
            <div className="pt-3">
              <Field
                label="Swarm metadata"
                hint="Optional KEY=value pairs stored with the swarm and returned in responses."
                error={errors.metadata}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    value={metadataText}
                    onChange={(event) => {
                      setMetadataText(event.target.value)
                      clearError('metadata')
                    }}
                    placeholder="ticket=ENG-123"
                    className="min-h-14 font-mono text-xs"
                    autoComplete="off"
                    spellCheck={false}
                  />
                )}
              </Field>
            </div>
          </details>

          {formError === undefined ? null : (
            <p className="text-xs text-tone-danger" role="alert">
              {formError}
            </p>
          )}
          {mutation.isError ? (
            <ErrorAlert error={mutation.error} title="Could not create the swarm" />
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={mutation.isPending}
              onClick={() => requestClose(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={mutation.isPending}>
              Create swarm
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

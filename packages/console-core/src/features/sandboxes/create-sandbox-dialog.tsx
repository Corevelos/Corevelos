import { DEFAULT_LIMITS, NEVER_TIMEOUT, defaultRequestSchemas, VolumeMountListSchema } from '@corevelos/contract'
import { useConsoleNavigate } from '../../runtime/console-link'
import {
  ArrowLeft,
  Clock,
  HardDrive,
  Infinity as InfinityIcon,
  Info,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Field, Label } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { TemplatePicker } from './template-picker'
import { VolumeMountsField, type MountDraft } from './volume-mounts-field'
import { useActiveProject } from '../workspace/workspace-state'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError, isApiError } from '../../lib/api/errors'
import { useTemplates } from '../../lib/api/core-hooks'
import { parseKeyValues } from '../../lib/key-values'
import { machineLifecycle, type MachineRunMode, type MachineRestartPolicy } from '../../lib/machine-lifecycle'
import { templateName } from '../../lib/templates'
import { cn } from '../../lib/utils'

const { CreateSandboxBodySchema } = defaultRequestSchemas

export interface CreateSandboxInitialPreset {
  id: string
  title?: string
  description?: string
  name?: string
  namePlaceholder?: string
  template?: string
  runMode?: MachineRunMode
  timeoutSeconds?: string
  autoPause?: boolean
  publicExposure?: boolean
  probeKind?: 'none' | 'tcp' | 'http'
  probePort?: string
  probePath?: string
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
  const [name, setName] = useState(initialPreset?.name ?? '')
  const [template, setTemplate] = useState(initialPreset?.template ?? '')
  const [timeout, setTimeoutValue] = useState(
    initialPreset?.timeoutSeconds ?? String(DEFAULT_LIMITS.defaultSandboxTimeoutSeconds),
  )
  const [runMode, setRunMode] = useState<MachineRunMode | undefined>(initialPreset?.runMode)
  const [envsText, setEnvsText] = useState('')
  const [mounts, setMounts] = useState<readonly MountDraft[]>([])
  const [autoPause, setAutoPause] = useState(initialPreset?.autoPause ?? true)
  const [autoResume, setAutoResume] = useState(false)
  const [restartOverride, setRestartOverride] = useState<MachineRestartPolicy>()
  const [probeKind, setProbeKind] = useState<'none' | 'tcp' | 'http'>(initialPreset?.probeKind ?? 'none')
  const [probePort, setProbePort] = useState(initialPreset?.probePort ?? '')
  const [probePath, setProbePath] = useState(initialPreset?.probePath ?? '')
  const [publicExposure, setPublicExposure] = useState(initialPreset?.publicExposure ?? false)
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

  const matchedTemplate = template
    ? templates.data?.find(
        (item) => item.templateId === template || item.aliases.includes(template),
      )
    : templates.data?.find((item) => item.isDefault)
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
    setName(initialPreset?.name ?? '')
    setTemplate(initialPreset?.template ?? '')
    setTimeoutValue(
      initialPreset?.timeoutSeconds ?? String(DEFAULT_LIMITS.defaultSandboxTimeoutSeconds),
    )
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
    setErrors({})
    resetCreate()
  }, [initialPreset, resetCreate])

  function handleSubmit() {
    if (create.isPending) return

    const volumeMounts = mounts.map((mount) => ({
      name: mount.name,
      path: mount.path,
      readOnly: mount.readOnly,
    }))
    const parsedMounts = VolumeMountListSchema.safeParse(volumeMounts)
    const fieldErrors: Record<string, string> = {}
    if (!name.trim()) fieldErrors.name = 'Give your machine a name.'
    if (name.trim().length > 128) fieldErrors.name = 'Use 128 characters or fewer.'
    if (envs.error !== undefined) fieldErrors.envs = envs.error
    if (!parsedMounts.success) {
      const issue = parsedMounts.error.issues[0]
      const index = issue?.path[0]
      const field = issue?.path[1]
      const message =
        field === 'name' && typeof index === 'number' && !volumeMounts[index]?.name
          ? 'Select a volume.'
          : field === 'path' && typeof index === 'number' && !volumeMounts[index]?.path
            ? 'Enter a mount path, such as /mnt/data.'
            : issue?.message ?? 'Check the volume mounts.'
      fieldErrors.volumeMounts =
        typeof index === 'number' ? `Mount ${index + 1}: ${message}` : message
    }

    const port = Number(probePort.trim())
    const livenessProbe = !livenessEnabled
      ? undefined
      : probeKind === 'tcp'
        ? { tcpSocket: { port } }
        : { httpGet: { port, ...(probePath.trim() ? { path: probePath.trim() } : {}) } }
    const candidate = {
      volumeMounts: volumeMounts.length === 0 ? undefined : volumeMounts,
      template: template.trim() === '' ? undefined : template.trim(),
      timeoutSeconds: unlimited ? NEVER_TIMEOUT : timeout.trim(),
      projectId: creationProjectId,
      autoPause,
      restartPolicy: restartPolicy === 'Never' ? undefined : restartPolicy,
      livenessProbe,
      // A deleted sandbox cannot wake on traffic. Omit the dependent flag.
      autoResume: autoPause ? autoResume : undefined,
      exposure: publicExposure ? ('public' as const) : ('restricted' as const),
      envs: envs.values,
      metadata: name.trim() ? { name: name.trim() } : undefined,
    }

    const parsed = CreateSandboxBodySchema.safeParse(candidate)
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

    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0) {
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      )
      return
    }

    create.mutate(candidate)
  }

  const failure = create.isError ? describeError(create.error) : undefined
  const apiError = isApiError(create.error) ? create.error : undefined
  const capacityError = apiError?.code === 'cluster_at_capacity'
  const formError = errors.projectId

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
              'Configure microVM template, runtime lifecycle, environment, and storage.'}
          </p>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-5xl">
        <form
          id={formId}
          ref={formRef}
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_17.5rem] lg:items-start"
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          <div className="min-w-0 space-y-4">
            {/* 1. Identity & Template */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Identity &amp; Image</h2>
                <span className="text-xs text-text-faint">MicroVM root filesystem</span>
              </div>
              <fieldset disabled={create.isPending} className="space-y-3 p-4">
                <div className="grid gap-3.5 sm:grid-cols-2 sm:items-start">
                  <Field label="Machine name" required error={errors.name}>
                    {(control) => (
                      <Input
                        {...control}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        maxLength={128}
                        placeholder={initialPreset?.namePlaceholder ?? 'production-api'}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    )}
                  </Field>

                  <TemplatePicker value={template} onChange={setTemplate} error={errors.template} />
                </div>

                <p className="text-xs text-text-faint">
                  Templates pin CPU, memory, and runtime tooling. Customize templates under Templates.
                </p>
              </fieldset>
            </section>

            {/* 2. Runtime, Restart Policy & Lifecycle */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Runtime &amp; Lifecycle</h2>
                <span className="text-xs text-text-faint">Schedule, restart, and previews</span>
              </div>
              <fieldset disabled={create.isPending} className="divide-y divide-border-subtle">
                <div className="space-y-3 p-4">
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {(
                      [
                        {
                          value: 'always-on',
                          label: 'Always on',
                          description: 'Persistent apps, APIs, and daemons with no expiry.',
                          Icon: InfinityIcon,
                        },
                        {
                          value: 'timed',
                          label: 'Timed session',
                          description: 'Auto-stops after timeout for jobs and agent runs.',
                          Icon: Clock,
                        },
                      ] as const
                    ).map(({ value, label, description, Icon }) => {
                      const selected = (unlimited ? 'always-on' : 'timed') === value
                      return (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setRunMode(value)}
                          className={cn(
                            'flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                            selected
                              ? 'border-border-brand bg-surface-selected'
                              : 'border-border-subtle bg-transparent hover:border-border-default hover:bg-surface-hover',
                          )}
                        >
                          <Icon
                            className={cn(
                              'mt-0.5 size-3.5 shrink-0',
                              selected ? 'text-tone-brand' : 'text-text-muted',
                            )}
                            aria-hidden
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium text-text-primary">{label}</span>
                            <span className="mt-0.5 block text-xs leading-snug text-text-muted">
                              {description}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>

                  {!unlimited ? (
                    <div className="max-w-xs">
                      <Field
                        label="Runtime limit"
                        error={errors.timeoutSeconds}
                        hint="Duration from launch until auto-pause or deletion."
                      >
                        {(control) => (
                          <div className="relative">
                            <Input
                              {...control}
                              type="number"
                              min={1}
                              max={DEFAULT_LIMITS.maxSandboxTimeoutSeconds}
                              required
                              value={timeout}
                              onChange={(event) => setTimeoutValue(event.target.value)}
                              className="pr-16"
                            />
                            <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-text-faint">
                              seconds
                            </span>
                          </div>
                        )}
                      </Field>
                    </div>
                  ) : null}

                  <div className="grid gap-3.5 pt-1 sm:grid-cols-2">
                    <Field label="Restart policy">
                      {(control) => (
                        <select
                          {...control}
                          value={restartPolicy}
                          onChange={(event) =>
                            setRestartOverride(event.target.value as MachineRestartPolicy)
                          }
                          className="h-9 w-full rounded-md border border-border-default bg-surface-control px-3 text-sm text-text-primary focus:outline-none"
                        >
                          <option value="Always">Always restart</option>
                          <option value="OnFailure">Restart on failure</option>
                          <option value="Never">Never restart</option>
                        </select>
                      )}
                    </Field>

                    {restartPolicy !== 'Never' ? (
                      <Field label="Liveness check">
                        {(control) => (
                          <select
                            {...control}
                            value={probeKind}
                            onChange={(event) =>
                              setProbeKind(event.target.value as typeof probeKind)
                            }
                            className="h-9 w-full rounded-md border border-border-default bg-surface-control px-3 text-sm text-text-primary focus:outline-none"
                          >
                            <option value="none">None</option>
                            <option value="tcp">TCP connection</option>
                            <option value="http">HTTP GET</option>
                          </select>
                        )}
                      </Field>
                    ) : null}
                  </div>

                  {livenessEnabled ? (
                    <div className="grid gap-3.5 border-t border-border-subtle pt-3 sm:grid-cols-2">
                      <Field label="Guest port" error={errors.probePort} required>
                        {(control) => (
                          <Input
                            {...control}
                            inputMode="numeric"
                            value={probePort}
                            onChange={(event) => setProbePort(event.target.value)}
                            placeholder="8080"
                          />
                        )}
                      </Field>
                      {probeKind === 'http' ? (
                        <Field label="HTTP path" error={errors.probePath}>
                          {(control) => (
                            <Input
                              {...control}
                              value={probePath}
                              onChange={(event) => setProbePath(event.target.value)}
                              placeholder="/health"
                            />
                          )}
                        </Field>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-4 px-4 py-2.5">
                  <div className="min-w-0">
                    <Label htmlFor="auto-pause">Pause on expiry</Label>
                    <p id="auto-pause-hint" className="text-xs text-text-muted">
                      {unlimited
                        ? 'Used only if a timeout limit is added later.'
                        : autoPause
                          ? 'Preserves RAM & filesystem when timeout expires.'
                          : 'Deletes VM when lifetime expires.'}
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

                <div className="flex items-center justify-between gap-4 px-4 py-2.5">
                  <div className="min-w-0">
                    <Label htmlFor="auto-resume">Auto-resume on preview traffic</Label>
                    <p id="auto-resume-hint" className="text-xs text-text-muted">
                      {autoPause
                        ? 'Wakes paused VM automatically on incoming preview HTTP traffic.'
                        : 'Enable Pause on expiry to use auto-resume.'}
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

                <div className="flex items-center justify-between gap-4 px-4 py-2.5">
                  <div className="min-w-0">
                    <Label htmlFor="public-exposure">Public preview URLs</Label>
                    <p id="public-exposure-hint" className="text-xs text-text-muted">
                      {publicExposure
                        ? 'Open machine ports reachable via public preview links.'
                        : 'Preview links stay gated behind your traffic token.'}
                    </p>
                  </div>
                  <Switch
                    id="public-exposure"
                    checked={publicExposure}
                    onCheckedChange={setPublicExposure}
                    aria-describedby="public-exposure-hint"
                  />
                </div>

                {errors.autoPause || errors.autoResume ? (
                  <div className="px-4 py-2.5">
                    <p role="alert" className="text-xs text-state-error">
                      {errors.autoPause ?? errors.autoResume}
                    </p>
                  </div>
                ) : null}
              </fieldset>
            </section>

            {/* 3. Environment & Persistent Volumes */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">
                  Environment &amp; Persistent Storage
                </h2>
                <span className="text-xs text-text-faint">Variables &amp; mounts</span>
              </div>
              <fieldset disabled={create.isPending} className="divide-y divide-border-subtle">
                <div className="p-4">
                  <Field
                    label="Environment variables"
                    hint="KEY=value per line. Exported to commands executed inside the VM."
                    error={errors.envs}
                  >
                    {(control) => (
                      <Textarea
                        {...control}
                        value={envsText}
                        onChange={(event) => setEnvsText(event.target.value)}
                        rows={3}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoComplete="off"
                        placeholder={'NODE_ENV=production\nLOG_LEVEL=info'}
                        className="min-h-18 bg-surface-sunken text-xs leading-relaxed"
                      />
                    )}
                  </Field>
                </div>

                <div className="space-y-2.5 p-4">
                  <div className="flex items-center gap-2">
                    <HardDrive className="size-3.5 text-text-muted" aria-hidden />
                    <span className="text-xs font-medium text-text-primary">Persistent volumes</span>
                  </div>
                  <VolumeMountsField
                    mounts={mounts}
                    onChange={setMounts}
                    error={errors.volumeMounts}
                  />
                </div>
              </fieldset>
            </section>
          </div>

          {/* Right sticky VM Summary column — selective documented dark secondary-bg */}
          <aside className="lg:sticky lg:top-4">
            <div className="rounded-lg border border-border-default bg-secondary-bg p-4">
              <h2 className="text-sm font-semibold text-text-primary">VM summary</h2>
              <p className="mt-0.5 text-xs text-text-muted">Configuration overview</p>

              <dl className="mt-3 divide-y divide-border-subtle text-xs">
                {projectName ? (
                  <div className="flex items-center justify-between gap-2 py-2 first:pt-0">
                    <dt className="text-text-faint">Project</dt>
                    <dd className="font-medium text-text-primary">{projectName}</dd>
                  </div>
                ) : null}
                <div className="flex items-center justify-between gap-2 py-2 first:pt-0">
                  <dt className="text-text-faint">Name</dt>
                  <dd className="truncate font-medium text-text-primary">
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
                  <dt className="text-text-faint">Run mode</dt>
                  <dd className="text-text-secondary">
                    {unlimited ? 'Always on' : `Timed (${timeout || '—'}s)`}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Restart</dt>
                  <dd className="text-text-secondary">{restartPolicy}</dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Previews</dt>
                  <dd className="text-text-secondary">
                    {publicExposure ? 'Public' : 'Token-gated'}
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

              {capacityError && failure ? (
                <div
                  role="alert"
                  className="mt-3 flex gap-2 rounded-md border border-border-subtle bg-surface-sunken p-2.5 text-xs"
                >
                  <Info className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                  <div>
                    <p className="font-medium text-text-primary">{failure.title}</p>
                    {failure.hint ? <p className="mt-0.5 text-text-muted">{failure.hint}</p> : null}
                  </div>
                </div>
              ) : failure || formError ? (
                <p role="alert" className="mt-3 text-xs text-state-error">
                  {failure ? `${failure.title}${failure.hint ? ` ${failure.hint}` : ''}` : formError}
                </p>
              ) : null}

              <p className="mt-3 border-t border-border-subtle pt-3 text-xs leading-relaxed text-text-faint">
                {unlimited
                  ? 'Always-on VM (no expiry)'
                  : `Stops after ${timeout || '—'}s (${autoPause ? 'pauses on expiry' : 'deletes on expiry'})`}
                . Restart &amp; probe settings lock at boot.
              </p>

              <div className="mt-3 flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="flex-1 justify-center"
                  disabled={create.isPending}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  className="flex-[1.5] justify-center"
                  loading={create.isPending}
                >
                  {capacityError && apiError?.retryAfterMs ? 'Retry' : 'Create VM'}
                </Button>
              </div>
            </div>
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

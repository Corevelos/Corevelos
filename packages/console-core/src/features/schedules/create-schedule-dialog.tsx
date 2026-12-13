import { useMemo, useState } from 'react'

import {
  DEFAULT_LIMITS,
  NEVER_TIMEOUT,
  createRequestSchemas,
  type Schedule,
} from '@corevelos/contract'

import { ErrorAlert } from '../../components/ui/error-alert'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { useLimits } from '../../lib/api/core-hooks'
import { describeError } from '../../lib/api/errors'
import { CRON_DIALECT_HINT, cronStructureError } from '../../lib/schedules'
import { formatCompactDuration } from '../../lib/vm-creation'
import { useConsoleFeatures } from '../../runtime/console-context'
import { useActiveProject } from '../workspace/workspace-state'

/**
 * Register a schedule — a cron expression plus the create body it fires.
 *
 * The sandbox half deliberately exposes only the fields a standing create
 * plausibly wants (template, timeout, envs) rather than the whole create
 * dialog: everything else (volumes, network policy, exposure) changes rarely
 * enough that the SDK's wholesale body replace is the better tool, and a form
 * that half-editable-half-silent about a stored body is how a field gets
 * wiped by accident.
 */
export function CreateScheduleDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (schedule: Schedule) => void
}) {
  const [name, setName] = useState('')
  const [cron, setCron] = useState('')
  const [template, setTemplate] = useState('')
  const [timeout, setTimeoutValue] = useState('')
  const [envsText, setEnvsText] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)
  const features = useConsoleFeatures()
  const { limits } = useLimits()
  const allowUnlimited = limits.allowUnlimitedSandboxTimeout !== false
  const hardMax = limits.hardMaxSandboxLifetimeSeconds ?? null
  const maxTimeoutSeconds =
    hardMax !== null && hardMax > 0
      ? Math.min(limits.maxSandboxTimeoutSeconds, hardMax)
      : limits.maxSandboxTimeoutSeconds
  const { CreateScheduleBodySchema, CreateSandboxBodySchema } = useMemo(
    () =>
      createRequestSchemas({
        ...limits,
        maxSandboxTimeoutSeconds: maxTimeoutSeconds,
      }),
    [limits, maxTimeoutSeconds],
  )
  // Fired sandboxes belong to the schedule's project; bind it to the active one
  // so a console-created schedule lands where the operator is working.
  const active = useActiveProject()

  const create = useAction('schedule.create', {
    notifyErrors: false,
    onSuccess: (response) => {
      reset()
      onOpenChange(false)
      onCreated(response)
    },
    onError: (error) => setFailure(describeError(error)),
  })

  const reset = () => {
    setName('')
    setCron('')
    setTemplate('')
    setTimeoutValue('')
    setEnvsText('')
    setErrors({})
    setFailure(undefined)
  }

  const requestClose = (next: boolean) => {
    if (create.isPending) return
    if (!next) reset()
    onOpenChange(next)
  }

  /** `K=V` lines into the envs record — the same shape the sandbox dialog uses. */
  const parseEnvs = (text: string): Record<string, string> | string => {
    const envs: Record<string, string> = {}
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const equals = trimmed.indexOf('=')
      if (equals <= 0) return `Env lines must look like KEY=value — "${trimmed}" does not.`
      envs[trimmed.slice(0, equals)] = trimmed.slice(equals + 1)
    }
    return envs
  }

  const submit = () => {
    // Structure first, in the browser, with the contract's own check — a
    // round trip to learn the dialect is spelled wrong is a waste of the
    // shared request budget. Semantics (ranges, the day OR rule,
    // never-fires) stay with the service, which is the only place that has
    // to agree with itself about what a field means.
    const structural = cronStructureError(cron.trim())
    if (structural !== undefined) {
      setErrors({ cron: structural })
      return
    }
    const envs = parseEnvs(envsText)
    if (typeof envs === 'string') {
      setErrors({ envs: envs })
      return
    }

    const parsedTimeout = timeout.trim().length === 0 ? undefined : Number(timeout.trim())
    if (parsedTimeout === NEVER_TIMEOUT && !allowUnlimited) {
      setErrors({
        timeoutSeconds: features.billing
          ? `Unlimited lifetime requires paid credits. Enter up to ${maxTimeoutSeconds}s.`
          : `Unlimited lifetime is disabled by workspace policy. Enter up to ${maxTimeoutSeconds}s.`,
      })
      return
    }

    // The sandbox body parses through the contract's own create schema, so
    // what this schedule stores is exactly what a live create would send —
    // defaults applied, bounds enforced, `envs: {}` dropped entirely.
    const sandbox = CreateSandboxBodySchema.safeParse({
      ...(template.trim().length === 0 ? {} : { template: template.trim() }),
      ...(parsedTimeout === undefined ? {} : { timeoutSeconds: parsedTimeout }),
      ...(Object.keys(envs).length === 0 ? {} : { envs }),
      ...(active.activeProjectId === null ? {} : { projectId: active.activeProjectId }),
    })
    if (!sandbox.success) {
      const fieldErrors: Record<string, string> = {}
      for (const issue of sandbox.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
      setErrors(fieldErrors)
      return
    }

    const parsed = CreateScheduleBodySchema.safeParse({
      cron: cron.trim(),
      sandbox: sandbox.data,
      ...(name.trim().length === 0 ? {} : { name: name.trim() }),
    })
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
      setErrors(fieldErrors)
      return
    }
    setErrors({})
    setFailure(undefined)
    create.mutate(parsed.data)
  }

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New schedule</DialogTitle>
          <DialogDescription>
            A schedule is a stored create body plus a cron expression: when the expression comes
            due, Corevelos performs that create — same quota and spend gates, billed to this
            account — and POSTs the outcome to your webhook endpoints. What runs inside the
            machine is your automation responding to that event.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <Field label="Cron expression (UTC)" hint={CRON_DIALECT_HINT} error={errors.cron}>
            {(control) => (
              <Input
                {...control}
                value={cron}
                spellCheck={false}
                autoComplete="off"
                placeholder="0 9 * * *"
                onChange={(event) => setCron(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Name (optional)"
            hint="A human label for the listing, such as the job this schedule feeds."
            error={errors.name}
          >
            {(control) => (
              <Input
                {...control}
                value={name}
                spellCheck={false}
                autoComplete="off"
                placeholder="nightly-report"
                onChange={(event) => setName(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Template (optional)"
            hint="Omitted means the deployment default."
            error={errors.template}
          >
            {(control) => (
              <Input
                {...control}
                value={template}
                spellCheck={false}
                autoComplete="off"
                placeholder="default"
                onChange={(event) => setTemplate(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Timeout seconds (optional)"
            hint={
              allowUnlimited
                ? `Wall-clock lifetime of each fired machine. Use -1 for unlimited while funded; each run continues billing until paused or deleted. Omitted means the deployment default (${limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds}s).`
                : features.billing
                  ? `Wall-clock lifetime of each fired machine (up to ${formatCompactDuration(maxTimeoutSeconds)}). Unlimited lifetime requires paid credits. Omitted means ${limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds}s.`
                  : `Wall-clock lifetime of each fired machine (up to ${formatCompactDuration(maxTimeoutSeconds)}). Omitted means ${limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds}s.`
            }
            error={errors.timeoutSeconds}
          >
            {(control) => (
              <Input
                {...control}
                value={timeout}
                inputMode="numeric"
                autoComplete="off"
                placeholder={String(Math.min(limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds, maxTimeoutSeconds))}
                onChange={(event) => setTimeoutValue(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Environment (optional)"
            hint="One KEY=value per line — applied to every execution in every fired machine."
            error={errors.envs}
          >
            {(control) => (
              <Textarea
                {...control}
                value={envsText}
                rows={3}
                spellCheck={false}
                placeholder={'TASK=nightly\nREGION=eu'}
                onChange={(event) => setEnvsText(event.target.value)}
              />
            )}
          </Field>

          {failure === undefined ? null : (
            <ErrorAlert failure={failure} />
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={create.isPending} onClick={() => requestClose(false)}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={create.isPending} onClick={submit}>
            Create schedule
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

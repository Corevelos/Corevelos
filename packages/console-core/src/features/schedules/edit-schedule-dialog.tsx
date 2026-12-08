import { useEffect, useState } from 'react'

import { defaultRequestSchemas, type Schedule } from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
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
import { Input } from '../../components/ui/input'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { CRON_DIALECT_HINT, cronStructureError } from '../../lib/schedules'

const { UpdateScheduleBodySchema } = defaultRequestSchemas

/**
 * Rename or reschedule. The stored create body is deliberately not editable
 * here: the service replaces it wholesale, so a form that showed it would let
 * one cleared field silently drop an env the schedule depends on. The SDK is
 * the wholesale tool; this dialog is for the two fields that change safely.
 *
 * Enable/disable lives in the table row, not here — it is a one-word action
 * with an immediate, visible effect, and burying it in a form would make the
 * common case (pause a misbehaving cron) take three clicks.
 */
export function EditScheduleDialog({
  schedule,
  onOpenChange,
}: {
  schedule: Schedule | null
  onOpenChange: (open: boolean) => void
}) {
  const [name, setName] = useState('')
  const [cron, setCron] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)

  // Re-seed from the row each time the dialog opens, not on every render —
  // otherwise typing would fight the query's background refetch.
  useEffect(() => {
    if (schedule !== null) {
      setName(schedule.name ?? '')
      setCron(schedule.cron)
      setErrors({})
      setFailure(undefined)
    }
  }, [schedule])

  const update = useAction('schedule.update', {
    notifyErrors: false,
    onSuccess: () => onOpenChange(false),
    onError: (error) => setFailure(describeError(error)),
  })

  const submit = () => {
    const structural = cronStructureError(cron.trim())
    if (structural !== undefined) {
      setErrors({ cron: structural })
      return
    }
    // Only what actually changed: the service treats an absent field as
    // "leave alone", and an empty diff has nothing to update.
    const changes: { name?: string; cron?: string } = {
      ...(name.trim() === (schedule?.name ?? '') ? {} : { name: name.trim() }),
      ...(cron.trim() === schedule?.cron ? {} : { cron: cron.trim() }),
    }
    if (Object.keys(changes).length === 0) {
      onOpenChange(false)
      return
    }
    const parsed = UpdateScheduleBodySchema.safeParse(changes)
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
    update.mutate({ scheduleId: schedule?.scheduleId ?? '', ...parsed.data })
  }

  return (
    <Dialog open={schedule !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Edit schedule</DialogTitle>
          <DialogDescription>
            A new cron expression is validated like a new schedule's, and the next run is
            recomputed from the change — not from the backlog of runs the old expression missed.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <Field
            label="Name"
            hint="The human label for the listing. A label, once set, cannot be unset — only changed."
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

          {failure === undefined ? null : (
            <Alert variant="danger" title={failure.title}>
              {failure.hint}
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={update.isPending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={update.isPending} onClick={submit}>
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

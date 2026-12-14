import { useEffect, useState } from 'react'

import { CreateVolumeBodySchema, type VolumeDetail } from '@corevelos/contract'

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
import { Input } from '../../components/ui/input'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useActiveProject } from '../workspace/workspace-state'

/**
 * Create a persistent volume.
 *
 * Two upstream facts drive the whole form. A volume's name *is* its id, so a name
 * already taken comes back as a conflict rather than as a second volume — which is
 * why the failure stays on the form instead of becoming a toast the operator reads
 * after the dialog has closed. And the driver is a Controller Hook Plugin chosen by
 * the deployment, so a wrong value is a 400 rather than a fallback: blank is the
 * right answer unless someone knows which plugins this deployment has.
 */
export function CreateVolumeDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (volume: VolumeDetail) => void
}) {
  const [name, setName] = useState('')
  const [driver, setDriver] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)
  const active = useActiveProject()

  useEffect(() => {
    if (!open) {
      setErrors({})
      setFailure(undefined)
    }
  }, [open])

  const create = useAction('volume.create', {
    notifyErrors: false,
    successMessage: (volume) => `Volume ${volume.name} created.`,
    onSuccess: (volume) => {
      onCreated(volume)
      onOpenChange(false)
      setName('')
      setDriver('')
      setFailure(undefined)
    },
    onError: (error) => setFailure(describeError(error)),
  })

  const submit = () => {
    const body = {
      name: name.trim() === '' ? undefined : name.trim(),
      driver: driver.trim() === '' ? undefined : driver.trim(),
      // Attributed to the active project; omitted lets the service use the workspace default.
      projectId: active.activeProjectId ?? undefined,
    }
    const parsed = CreateVolumeBodySchema.safeParse(body)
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
    <Dialog open={open} onOpenChange={create.isPending ? undefined : onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New volume</DialogTitle>
          <DialogDescription>
            A virtiofs export that outlives any single machine. Work written under its mount point is
            still there for the next one.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <Field
            label="Name"
            hint="Also the volume's id. Letters, digits, underscore and dash. Blank gets a generated UUID for both."
            error={errors.name}
          >
            {(control) => (
              <Input
                {...control}
                value={name}
                spellCheck={false}
                autoComplete="off"
                placeholder="build-cache"
                onChange={(event) => setName(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Driver"
            hint="The storage plugin behind the volume, such as nfs or cos. Blank uses the deployment default; an unknown name is refused."
            error={errors.driver}
          >
            {(control) => (
              <Input
                {...control}
                value={driver}
                spellCheck={false}
                autoComplete="off"
                placeholder="deployment default"
                onChange={(event) => setDriver(event.target.value)}
              />
            )}
          </Field>

          {failure === undefined ? null : (
            <ErrorAlert failure={failure} />
          )}
        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            disabled={create.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={create.isPending} onClick={submit}>
            Create volume
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

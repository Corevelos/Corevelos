import type { SandboxDto } from '@corevelos/contract'
import { useEffect, useState } from 'react'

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
import {
  initialResizeValues,
  validateResizeValues,
  type ResizeSandboxErrors,
  type ResizeSandboxValues,
} from '../../lib/sandbox-resize'

export function ResizeSandboxDialog({
  sandbox,
  open,
  onOpenChange,
}: {
  sandbox: SandboxDto
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [values, setValues] = useState<ResizeSandboxValues>(() =>
    initialResizeValues(sandbox),
  )
  const [errors, setErrors] = useState<ResizeSandboxErrors>({})

  useEffect(() => {
    if (!open) return
    setValues(initialResizeValues(sandbox))
    setErrors({})
  }, [open, sandbox.sandboxId, sandbox.cpuCount, sandbox.memoryMB])

  const resize = useAction('sandbox.resize', {
    onSuccess: () => onOpenChange(false),
    successMessage: (result) =>
      `Resized to ${result.cpuCount} vCPU and ${result.memoryMB} MiB.`,
  })

  const busy = resize.isPending
  const cpuHint =
    sandbox.cpuCount === undefined
      ? 'Whole vCPUs; scale-up only.'
      : `Current: ${sandbox.cpuCount} vCPU. Whole vCPUs; scale-up only.`
  const memoryHint =
    sandbox.memoryMB === undefined
      ? 'MiB in 128 MiB steps; scale-up only.'
      : `Current: ${sandbox.memoryMB} MiB. MiB in 128 MiB steps; scale-up only.`

  const update = (field: keyof ResizeSandboxValues, value: string) => {
    setValues((previous) => ({ ...previous, [field]: value }))
    setErrors((previous) => ({ ...previous, [field]: undefined, form: undefined }))
  }

  const submit = () => {
    const checked = validateResizeValues(
      { cpuCount: sandbox.cpuCount, memoryMB: sandbox.memoryMB },
      values,
    )
    setErrors(checked.errors)
    if (checked.body === undefined) return
    resize.mutate({ sandboxId: sandbox.sandboxId, ...checked.body })
  }

  return (
    <Dialog open={open} onOpenChange={busy ? undefined : onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Resize CPU and memory</DialogTitle>
          <DialogDescription>
            Scale up this running machine in place. It stays running and its root disk is not
            resized. Leave a field at its current value to keep it unchanged; the template
            ceiling and node capacity still apply.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <Field label="CPU target (vCPU)" error={errors.cpu} hint={cpuHint}>
            {(control) => (
              <Input
                {...control}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={values.cpu}
                onChange={(event) => update('cpu', event.target.value)}
              />
            )}
          </Field>
          <Field label="Memory target (MiB)" error={errors.memory} hint={memoryHint}>
            {(control) => (
              <Input
                {...control}
                type="number"
                min={128}
                step={128}
                inputMode="numeric"
                value={values.memory}
                onChange={(event) => update('memory', event.target.value)}
              />
            )}
          </Field>

          {errors.form === undefined ? null : (
            <Alert variant="warn" title="Cannot resize">
              {errors.form}
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={busy} onClick={submit}>
            Apply resize
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

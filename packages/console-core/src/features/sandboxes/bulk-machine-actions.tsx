import { CirclePause, CirclePlay, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import type { BulkSandboxAction, SandboxDto } from '@corevelos/contract'

import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Tooltip } from '../../components/ui/tooltip'
import { describeError } from '../../lib/api/errors'
import { useBulkSandboxAction } from '../../lib/api/core-hooks'
import { truncateId } from '../../lib/format'

/** Which lifecycle actions apply to a mixed selection of machines. */
export interface BulkSelectionSummary {
  pauseIds: string[]
  resumeIds: string[]
  deleteIds: string[]
}

/**
 * Pause only applies to running VMs and resume only to paused ones, so a mixed
 * selection acts on the eligible subset and leaves the rest untouched.
 */
export function summarizeBulkSelection(machines: readonly SandboxDto[]): BulkSelectionSummary {
  return {
    pauseIds: machines.filter(machine => machine.state === 'running').map(machine => machine.sandboxId),
    resumeIds: machines.filter(machine => machine.state === 'paused').map(machine => machine.sandboxId),
    deleteIds: machines.map(machine => machine.sandboxId),
  }
}

function plural(count: number, noun = 'machine'): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

const VERB: Record<BulkSandboxAction, { past: string; failed: string }> = {
  pause: { past: 'Paused', failed: 'Could not pause' },
  resume: { past: 'Resumed', failed: 'Could not resume' },
  delete: { past: 'Deleted', failed: 'Could not delete' },
}

export interface BulkMachineActionsProps {
  selectedMachines: readonly SandboxDto[]
  projectId?: string
  /** Remove IDs that no longer need to stay selected (succeeded or already gone). */
  onRemoveSelection: (sandboxIds: readonly string[]) => void
  onClearSelection: () => void
}

/**
 * Contextual toolbar shown above the fleet table while machines are selected.
 *
 * Pause and resume apply only to the selected VMs that can accept them; delete is
 * the one destructive verb, so it alone asks for confirmation (matching the
 * single-machine menu, which confirms delete and not pause). Failed rows stay
 * selected for retry, and the toast repeats exactly how many of the batch made it.
 */
export function BulkMachineActions({
  selectedMachines,
  projectId,
  onRemoveSelection,
  onClearSelection,
}: BulkMachineActionsProps) {
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const bulkAction = useBulkSandboxAction()
  const summary = useMemo(() => summarizeBulkSelection(selectedMachines), [selectedMachines])
  const total = selectedMachines.length
  const pendingAction = bulkAction.isPending ? bulkAction.variables?.action : undefined
  const busy = bulkAction.isPending

  const execute = async (action: BulkSandboxAction, sandboxIds: readonly string[]) => {
    if (sandboxIds.length === 0 || busy) return
    try {
      const result = await bulkAction.mutateAsync({
        action,
        sandboxIds: [...sandboxIds],
        ...(projectId === undefined ? {} : { projectId }),
      })
      // Succeeded rows are done; rows the server says no longer exist cannot be
      // retried either. Conflicts and upstream errors stay selected.
      const goneIds = result.failed
        .filter(failure => failure.code === 'sandbox_not_found')
        .map(failure => failure.sandboxId)
      onRemoveSelection([...result.succeededIds, ...goneIds])

      const verb = VERB[action]
      const firstError = result.failed[0]?.message
      if (result.failed.length === 0) {
        toast.success(`${verb.past} ${plural(result.succeeded)}`)
      } else if (result.succeeded === 0) {
        toast.error(`${verb.failed} ${plural(sandboxIds.length)}`, firstError ? { description: firstError } : undefined)
      } else {
        toast.warning(
          `${verb.past} ${result.succeeded} of ${plural(sandboxIds.length)}`,
          firstError ? { description: firstError } : undefined,
        )
      }
    } catch (error) {
      const desc = describeError(error)
      toast.error(desc.title, desc.hint ? { description: desc.hint } : undefined)
    }
  }

  const pauseHint = summary.pauseIds.length === 0
    ? 'Only running machines can be paused.'
    : summary.pauseIds.length < total
      ? `Pauses ${plural(summary.pauseIds.length)}; ${plural(total - summary.pauseIds.length)} skipped.`
      : `Pause ${plural(summary.pauseIds.length)}.`
  const resumeHint = summary.resumeIds.length === 0
    ? 'Only paused machines can be resumed.'
    : summary.resumeIds.length < total
      ? `Resumes ${plural(summary.resumeIds.length)}; ${plural(total - summary.resumeIds.length)} skipped.`
      : `Resume ${plural(summary.resumeIds.length)}.`
  const deleteHint = `Delete ${plural(total)}. This cannot be undone.`

  const handleConfirmDelete = async () => {
    await execute('delete', summary.deleteIds)
    setConfirmDeleteOpen(false)
  }

  return (
    <>
      <div
        role="toolbar"
        aria-label="Bulk machine actions"
        className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border-subtle bg-surface-selected/40 px-4 py-2 text-xs"
      >
        <span role="status" aria-live="polite" className="font-medium text-text-primary tabular-nums">
          {total} selected
        </span>
        <span className="mx-0.5 hidden h-4 w-px bg-border-default sm:block" aria-hidden />

        <Tooltip content={pauseHint}>
          <span className="inline-flex">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={busy || summary.pauseIds.length === 0}
              loading={pendingAction === 'pause'}
              aria-label={summary.pauseIds.length === 0 ? `Pause (${pauseHint})` : `Pause ${plural(summary.pauseIds.length)}`}
              onClick={() => void execute('pause', summary.pauseIds)}
            >
              {pendingAction !== 'pause' ? <CirclePause className="size-3.5" aria-hidden /> : null}
              Pause ({summary.pauseIds.length})
            </Button>
          </span>
        </Tooltip>

        <Tooltip content={resumeHint}>
          <span className="inline-flex">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={busy || summary.resumeIds.length === 0}
              loading={pendingAction === 'resume'}
              aria-label={summary.resumeIds.length === 0 ? `Resume (${resumeHint})` : `Resume ${plural(summary.resumeIds.length)}`}
              onClick={() => void execute('resume', summary.resumeIds)}
            >
              {pendingAction !== 'resume' ? <CirclePlay className="size-3.5" aria-hidden /> : null}
              Resume ({summary.resumeIds.length})
            </Button>
          </span>
        </Tooltip>

        <Tooltip content={deleteHint}>
          <span className="inline-flex">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-tone-danger hover:bg-danger-500/10 hover:text-tone-danger"
              disabled={busy || total === 0}
              loading={pendingAction === 'delete'}
              onClick={() => setConfirmDeleteOpen(true)}
            >
              {pendingAction !== 'delete' ? <Trash2 className="size-3.5" aria-hidden /> : null}
              Delete ({total})
            </Button>
          </span>
        </Tooltip>

        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="ml-auto"
          disabled={busy}
          onClick={onClearSelection}
        >
          <X className="size-3.5" aria-hidden />
          Clear
        </Button>
      </div>

      <Dialog
        open={confirmDeleteOpen}
        onOpenChange={(open) => {
          if (!busy) setConfirmDeleteOpen(open)
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {plural(total)}?</DialogTitle>
            <DialogDescription>
              {total === 1
                ? 'The machine and its writable disk are deleted. Attached volumes remain. Application addresses stay reserved. Traffic to this machine stops.'
                : 'The machines and their writable disks are deleted. Attached volumes remain. Application addresses stay reserved. Traffic to these machines stops.'}
            </DialogDescription>
          </DialogHeader>
          {total > 0 ? (
            <ul
              aria-label="Machines to delete"
              className="max-h-32 space-y-1 overflow-y-auto rounded-md border border-border-subtle bg-surface-base p-2 text-xs"
            >
              {selectedMachines.map((machine) => {
                const name = machine.metadata.name?.trim()
                return (
                  <li key={machine.sandboxId} className="flex min-w-0 items-center justify-between gap-2">
                    <span className={name ? 'truncate font-medium text-text-primary' : 'truncate font-mono text-text-primary'}>
                      {name || truncateId(machine.sandboxId)}
                    </span>
                    {name ? (
                      <span className="shrink-0 font-mono text-text-faint">{truncateId(machine.sandboxId)}</span>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmDeleteOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={pendingAction === 'delete'}
              disabled={busy || total === 0}
              onClick={() => void handleConfirmDelete()}
            >
              {pendingAction === 'delete' ? 'Deleting…' : `Delete ${plural(total)}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

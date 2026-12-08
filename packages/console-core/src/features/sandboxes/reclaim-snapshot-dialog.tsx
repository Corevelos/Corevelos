import { Alert } from '../../components/ui/alert'
import { ConfirmDialog } from '../../components/confirm-dialog'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError, isNotFound } from '../../lib/api/errors'
import { useState } from 'react'

/**
 * Reclaiming a snapshot.
 *
 * Its own component because both surfaces that list snapshots need it - the catalogue
 * page and a sandbox's panel - and the one thing worth getting right is shared: a 404
 * here does not mean "gone". The control plane answers the same way for a snapshot
 * that never existed, one already reclaimed, and one that belongs to another tenant,
 * so the dialog says all three rather than guessing which.
 *
 * The dialog stays open on failure. A snapshot an operator believes they deleted, and
 * did not, is the kind of mistake that shows up later as a storage bill.
 */
export function ReclaimSnapshotDialog({
  snapshotId,
  onClose,
}: {
  snapshotId: string | null
  onClose: () => void
}) {
  const [failure, setFailure] = useState<{ title: string; hint?: string }>()

  const reclaim = useAction('snapshot.delete', {
    notifyErrors: false,
    successMessage: () => 'Snapshot reclaimed.',
    onSuccess: () => {
      setFailure(undefined)
      onClose()
    },
    onError: (error) =>
      setFailure(
        isNotFound(error)
          ? {
              title: 'Not found under this tenant',
              hint: 'It was already reclaimed, or it belongs to someone else. The API answers the same way for both on purpose, so nothing here can tell you which.',
            }
          : describeError(error),
      ),
  })

  return (
    <ConfirmDialog
      open={snapshotId !== null}
      onOpenChange={(open) => {
        if (!open) {
          setFailure(undefined)
          onClose()
        }
      }}
      title="Reclaim this snapshot?"
      confirmLabel="Reclaim snapshot"
      busy={reclaim.isPending}
      description={
        <span className="flex flex-col gap-2">
          <span>
            <span className="font-mono text-text-primary">{snapshotId}</span> goes from the
            catalogue and the copy-on-write artifact behind it is freed on the host. No machine can
            be rolled back to this moment afterwards, and nothing else keeps a copy.
          </span>
          {failure === undefined ? null : (
            <Alert variant="danger" title={failure.title}>
              {failure.hint}
            </Alert>
          )}
        </span>
      }
      onConfirm={() => {
        if (snapshotId !== null) reclaim.mutate({ snapshotId })
      }}
    />
  )
}

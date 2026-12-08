import { ConsoleLink } from '../../runtime/console-link'
import { KeyRound, Trash2, X } from 'lucide-react'
import { useState } from 'react'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Skeleton } from '../../components/ui/skeleton'
import { Tooltip } from '../../components/ui/tooltip'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useVolume } from '../../lib/api/core-hooks'

/**
 * One volume, read from the single-volume route rather than the list.
 *
 * The list cannot answer the two questions that matter before deleting: which
 * sandboxes currently mount it, and whether the driver issued an auth token. Both
 * come from the detail route, so this card exists rather than an expanded row.
 *
 * Delete is gated on `mountedBy` here as well as upstream. A refusal after the click
 * would be correct and useless — the operator would still have to go and find which
 * sandbox is holding it, so the card names them and links to each one.
 */
export function VolumeDetailCard({
  volumeId,
  onClose,
  onDeleted,
}: {
  volumeId: string
  onClose: () => void
  onDeleted: () => void
}) {
  const detail = useVolume(volumeId)
  const [confirming, setConfirming] = useState(false)
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)

  const remove = useAction('volume.delete', {
    notifyErrors: false,
    successMessage: () => 'Volume deleted.',
    onSuccess: () => {
      setConfirming(false)
      setFailure(undefined)
      onDeleted()
    },
    onError: (error) => setFailure(describeError(error)),
  })

  const volume = detail.data
  const mountedBy = volume?.mountedBy ?? []
  const inUse = mountedBy.length > 0

  return (
    <section className="rounded-lg border border-border-subtle bg-surface-raised">
      <header className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
        <h2 className="font-mono text-sm text-text-primary">{volumeId}</h2>
        <CopyButton value={volumeId} />
        <div className="ml-auto flex items-center gap-1">
          {inUse ? (
            <Tooltip content="A volume cannot be deleted while a running or paused machine references it. Delete those machines first.">
              <span className="text-xs text-text-faint">in use</span>
            </Tooltip>
          ) : null}
          <Button
            variant="ghost"
            size="xs"
            disabled={detail.isPending || detail.isError || volume === undefined || inUse}
            onClick={() => setConfirming(true)}
          >
            <Trash2 className="size-3.5" aria-hidden />
            Delete
          </Button>
          <Button variant="ghost" size="icon-xs" aria-label="Close details" onClick={onClose}>
            <X className="size-3.5" aria-hidden />
          </Button>
        </div>
      </header>

      <div className="flex flex-col gap-3 p-3">
        {detail.isError ? (
          <Alert variant="danger" title={describeError(detail.error).title}>
            {describeError(detail.error).hint}
          </Alert>
        ) : detail.isPending ? (
          <Skeleton className="h-20 w-full" />
        ) : volume === undefined ? null : (
          <>
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-xs text-text-faint">Name</dt>
                <dd className="font-mono text-xs text-text-secondary">{volume.name}</dd>
              </div>
              <div>
                <dt className="text-xs text-text-faint">Driver</dt>
                <dd className="font-mono text-xs text-text-secondary">
                  {volume.driver ?? <span className="font-sans text-text-faint">not recorded</span>}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-text-faint">Created</dt>
                <dd className="font-mono text-xs text-text-secondary">
                  {volume.createdAt ?? <span className="font-sans text-text-faint">not recorded</span>}
                </dd>
              </div>
            </dl>

            <p className="text-xs text-text-faint">
              Driver and creation time come from this control plane's own registry, not from the
              machine service. They survive API restarts; older imported volumes may have no
              recorded metadata.
            </p>

            <div className="flex items-center gap-2">
              <KeyRound className="size-3.5 text-text-faint" aria-hidden />
              <Badge variant={volume.hasToken ? 'info' : 'neutral'}>
                {volume.hasToken ? 'driver token issued' : 'no driver token'}
              </Badge>
              <span className="text-xs text-text-muted">
                The token is never returned: it talks to the storage backend directly and would
                bypass this control plane entirely.
              </span>
            </div>

            <div className="flex flex-col gap-1.5">
              <p className="text-xs font-medium text-text-secondary">
                Mounted by {mountedBy.length} machine{mountedBy.length === 1 ? '' : 's'}
              </p>
              {inUse ? (
                <ul className="flex flex-wrap gap-1.5">
                  {mountedBy.map((sandboxId) => (
                    <li key={sandboxId}>
                      <ConsoleLink
                        to="/machines/$sandboxId"
                        params={{ sandboxId }}
                        className="inline-flex rounded-md bg-surface-sunken px-2 py-1 font-mono text-xs text-text-link hover:bg-surface-hover"
                      >
                        {sandboxId}
                      </ConsoleLink>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-text-faint">
                  No accessible machines reference this volume. Deletion also checks holders
                  outside your project access, including paused machines.
                </p>
              )}
            </div>
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open) {
            setConfirming(false)
            setFailure(undefined)
          }
        }}
        title={`Delete volume ${volumeId}?`}
        description={
          <div className="flex flex-col gap-2">
            <p>
              Everything written to this volume goes with it. Unlike a machine, a volume is where work
              was kept deliberately, and there is no snapshot of it to roll back to.
            </p>
            {failure === undefined ? null : (
              <Alert variant="danger" title={failure.title}>
                {failure.hint}
              </Alert>
            )}
          </div>
        }
        confirmLabel="Delete volume"
        busy={remove.isPending}
        onConfirm={() => remove.mutate({ volumeId })}
      />
    </section>
  )
}

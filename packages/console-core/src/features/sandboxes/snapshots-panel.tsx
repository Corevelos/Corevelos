import type { SandboxDto, SnapshotListItem } from '@corevelos/contract'
import { ConsoleLink } from '../../runtime/console-link'
import { Camera, ExternalLink, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { CopyButton } from '../../components/ui/copy-button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { EmptyState } from '../../components/ui/empty-state'
import { Skeleton } from '../../components/ui/skeleton'
import { Tooltip } from '../../components/ui/tooltip'
import { ReclaimSnapshotDialog } from './reclaim-snapshot-dialog'
import { SnapshotStatusBadge } from './snapshot-status'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { flattenSnapshots, useSnapshotPages } from '../../lib/api/core-hooks'
import { formatAbsolute, formatRelative, truncateId } from '../../lib/format'

import { workspaceToolbarClassName } from './workspace-styles'

/**
 * This sandbox's snapshots, and the way back to one.
 *
 * Rollback is the most destructive operation the console exposes — more so than
 * delete, which at least leaves nothing behind to be confused about. It restores the
 * VM's memory and disk in place, so every unsaved file, every running process and the
 * kernel's whole state are replaced by whatever the snapshot holds, with no undo. So
 * it confirms, the dialog names the snapshot rather than saying "this one", and the
 * button says `Roll back` rather than `Restore`, which sounds recoverable.
 *
 * The catalogue is filtered server-side by `sandboxId`; the shared page at
 * `/snapshots` is linked rather than duplicated.
 */

function isSnapshotReady(status: string): boolean {
  const normalized = status.toLowerCase()
  return normalized === 'ready' || normalized === 'available' || normalized === 'completed'
}

function RollbackDialog({
  sandbox,
  snapshot,
  onClose,
}: {
  sandbox: SandboxDto
  snapshot: SnapshotListItem | null
  onClose: () => void
}) {
  const rollback = useAction('sandbox.rollback', {
    successMessage: () => 'Machine restored from snapshot.',
    onSuccess: onClose,
  })

  return (
    <Dialog
      open={snapshot !== null}
      onOpenChange={(open) => {
        if (!open && !rollback.isPending) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Roll back this machine?</DialogTitle>
          <DialogDescription>
            {snapshot === null
              ? null
              : `Restores ${sandbox.sandboxId} from ${snapshot.snapshotId} in place. Memory, processes and disk are replaced by the snapshot's contents. Anything not saved outside the machine is lost, and this cannot be undone.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={rollback.isPending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={rollback.isPending}
            onClick={() => {
              if (snapshot === null) return
              rollback.mutate({ sandboxId: sandbox.sandboxId, snapshotId: snapshot.snapshotId })
            }}
          >
            <RotateCcw />
            Roll back
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function SnapshotCard({
  snapshot,
  disabled,
  onRollback,
  onReclaim,
}: {
  snapshot: SnapshotListItem
  disabled: boolean
  onRollback: () => void
  onReclaim: () => void
}) {
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-md bg-surface-sunken p-2.5 ring-1 ring-border-subtle ring-inset">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-1.5">
          <Tooltip content={snapshot.snapshotId}>
            <span className="truncate font-mono text-xs text-text-primary">
              {truncateId(snapshot.snapshotId, 14, 6)}
            </span>
          </Tooltip>
          <CopyButton value={snapshot.snapshotId} label="snapshot id" />
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-xs text-text-faint">
          <span title={formatAbsolute(snapshot.createdAt)}>
            {formatRelative(snapshot.createdAt) ?? 'time unknown'}
          </span>
          {snapshot.names.length === 0 ? null : <span>· {snapshot.names.join(', ')}</span>}
          {snapshot.backend === undefined ? null : <span>· {snapshot.backend}</span>}
          <span>· {snapshot.mode === 'fs-only' ? 'Filesystem only' : 'Memory and filesystem'}</span>
        </span>
      </div>

      <SnapshotStatusBadge status={snapshot.status} />

      <Button
        variant="outline"
        size="xs"
        disabled={disabled || snapshot.mode === 'fs-only' || !isSnapshotReady(snapshot.status)}
        onClick={onRollback}
        title={
          snapshot.mode === 'fs-only'
            ? 'Filesystem-only snapshots create new VMs with a cold boot'
            : !isSnapshotReady(snapshot.status)
              ? `Snapshot status is "${snapshot.status}" — wait until it is ready before rolling back.`
              : undefined
        }
      >
        <RotateCcw />
        Roll back
      </Button>

      <Button
        variant="ghost"
        size="xs"
        disabled={disabled}
        onClick={onReclaim}
        aria-label={`Reclaim ${snapshot.snapshotId}`}
      >
        <Trash2 />
      </Button>
    </li>
  )
}

export function SnapshotsPanel({ sandbox }: { sandbox: SandboxDto }) {
  const [mode, setMode] = useState<'full' | 'fs-only'>('full')
  const [target, setTarget] = useState<SnapshotListItem | null>(null)
  const [reclaiming, setReclaiming] = useState<string | null>(null)
  const query = useSnapshotPages({ sandboxId: sandbox.sandboxId })
  const snapshots = flattenSnapshots(query.data)

  const snapshot = useAction('sandbox.snapshot', {
    successMessage: (result) => `Snapshot ${truncateId(result.snapshotId, 12, 4)} created.`,
  })

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className={workspaceToolbarClassName}>
        <p className="text-xs text-text-secondary">
          {snapshots.length} snapshot{snapshots.length === 1 ? '' : 's'} of this machine
        </p>

        <select aria-label="Snapshot contents" value={mode}
          onChange={(event) => setMode(event.target.value as 'full' | 'fs-only')}
          className={toolbarControlClassName}>
          <option value="full">Memory and filesystem</option>
          <option value="fs-only">Filesystem only</option>
        </select>
        <Button
          variant="primary"
          size="xs"
          className="ml-auto"
          loading={snapshot.isPending}
          onClick={() => snapshot.mutate({ sandboxId: sandbox.sandboxId, mode })}
        >
          <Camera />
          Take snapshot
        </Button>

        <Button variant="ghost" size="xs" className={toolbarControlClassName} asChild>
          <ConsoleLink to="/snapshots" search={{ sandboxId: sandbox.sandboxId }}>
            <ExternalLink />
            Full catalogue
          </ConsoleLink>
        </Button>
      </div>

      <div className="flex flex-col gap-3 p-3">
        {query.isError ? (
          <div className="flex items-start gap-2">
            <Alert variant="danger" title={describeError(query.error).title} className="min-w-0 flex-1">
              {describeError(query.error).hint}
            </Alert>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {query.isPending ? (
          <ul className="flex flex-col gap-2">
            {Array.from({ length: 3 }, (_, index) => (
              <li key={index}>
                <Skeleton className="h-14 w-full" />
              </li>
            ))}
          </ul>
        ) : query.isError && query.data === undefined ? null : snapshots.length === 0 ? (
          <EmptyState
            icon={Camera}
            title="No snapshots yet"
            description="Capture memory and filesystem for rollback, or filesystem only to cold boot a new machine."
            action={
              <Button
                variant="secondary"
                size="sm"
                loading={snapshot.isPending}
                onClick={() => snapshot.mutate({ sandboxId: sandbox.sandboxId, mode })}
              >
                <Camera />
                Take the first snapshot
              </Button>
            }
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {snapshots.map((item) => (
              <SnapshotCard
                key={item.snapshotId}
                snapshot={item}
                disabled={snapshot.isPending}
                onRollback={() => setTarget(item)}
                onReclaim={() => setReclaiming(item.snapshotId)}
              />
            ))}
          </ul>
        )}

        {query.hasNextPage === true ? (
          <Button
            variant="ghost"
            size="sm"
            className="self-center"
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            Load more
          </Button>
        ) : null}

      </div>

      <RollbackDialog sandbox={sandbox} snapshot={target} onClose={() => setTarget(null)} />
      <ReclaimSnapshotDialog snapshotId={reclaiming} onClose={() => setReclaiming(null)} />
    </div>
  )
}

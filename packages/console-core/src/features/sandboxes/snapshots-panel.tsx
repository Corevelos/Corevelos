import type { SandboxDto, SnapshotListItem } from '@corevelos/contract'
import { useUsageGuard } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import { Camera, ExternalLink, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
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
import { SnapshotContentsSelect, snapshotContentsLabel, type SnapshotContentsMode } from './snapshot-contents-select'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { flattenSnapshots, useSnapshotPages } from '../../lib/api/core-hooks'
import { formatAbsolute, formatRelative, truncateId } from '../../lib/format'
import { cn } from '../../lib/utils'

import { workspaceSelectClassName, workspaceToolbarClassName } from './workspace-styles'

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
  const ready = isSnapshotReady(snapshot.status)
  const rollbackDisabled = disabled || snapshot.mode === 'fs-only' || !ready
  const rollbackHint =
    snapshot.mode === 'fs-only'
      ? 'Filesystem-only snapshots create new VMs with a cold boot'
      : !ready
        ? `Snapshot status is "${snapshot.status}" — wait until it is ready before rolling back.`
        : undefined
  const reclaimHint = disabled ? 'Wait for the current snapshot action to finish' : 'Reclaim snapshot'

  return (
    <li className="flex flex-col gap-3 rounded-lg border border-border-default bg-secondary-bg p-3 transition-colors hover:border-border-strong sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-base text-text-muted"
          aria-hidden
        >
          <Camera className="size-4" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Tooltip content={snapshot.snapshotId}>
              <span className="truncate font-mono text-xs font-medium text-text-primary">
                {truncateId(snapshot.snapshotId, 16, 6)}
              </span>
            </Tooltip>
            <CopyButton value={snapshot.snapshotId} label="snapshot id" />
            <SnapshotStatusBadge status={snapshot.status} />
          </div>

          {snapshot.names.length === 0 ? null : (
            <p className="mt-1 truncate text-xs text-text-secondary">{snapshot.names.join(', ')}</p>
          )}

          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-text-muted">
            <span
              title={
                snapshot.createdAt === undefined
                  ? undefined
                  : formatAbsolute(snapshot.createdAt)
              }
            >
              {formatRelative(snapshot.createdAt) ?? 'time unknown'}
            </span>
            <span aria-hidden>·</span>
            <span>{snapshotContentsLabel(snapshot.mode)}</span>
            {snapshot.backend === undefined ? null : (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono">{snapshot.backend}</span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1 pl-11 sm:pl-0">
        <Tooltip content={rollbackHint}>
          <span className="inline-flex">
            <Button
              variant="secondary"
              size="xs"
              disabled={rollbackDisabled}
              onClick={onRollback}
              title={rollbackHint}
            >
              <RotateCcw />
              Roll back
            </Button>
          </span>
        </Tooltip>

        <Tooltip content={reclaimHint}>
          <span className="inline-flex">
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              onClick={onReclaim}
              aria-label={`Reclaim ${snapshot.snapshotId}`}
              className="text-text-muted hover:text-state-error"
            >
              <Trash2 />
            </Button>
          </span>
        </Tooltip>
      </div>
    </li>
  )
}

export function SnapshotsPanel({ sandbox }: { sandbox: SandboxDto }) {
  const guardUsage = useUsageGuard()
  const [mode, setMode] = useState<SnapshotContentsMode>('full')
  const [target, setTarget] = useState<SnapshotListItem | null>(null)
  const [reclaiming, setReclaiming] = useState<string | null>(null)
  const query = useSnapshotPages({ sandboxId: sandbox.sandboxId })
  const snapshots = flattenSnapshots(query.data)

  const snapshot = useAction('sandbox.snapshot', {
    successMessage: (result) => `Snapshot ${truncateId(result.snapshotId, 12, 4)} created.`,
  })

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn(workspaceToolbarClassName, 'gap-2 px-4 py-2')}>
        <p className="text-xs text-text-secondary">
          <span className="font-medium text-text-primary">{snapshots.length}</span>{' '}
          snapshot{snapshots.length === 1 ? '' : 's'} of this machine
        </p>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SnapshotContentsSelect
            value={mode}
            onValueChange={setMode}
            disabled={snapshot.isPending}
            aria-label="Snapshot contents"
            className={cn(workspaceSelectClassName, 'h-8 w-48 text-xs')}
          />

          <Button variant="secondary" size="sm" asChild>
            <ConsoleLink to="/snapshots" search={{ sandboxId: sandbox.sandboxId }}>
              <ExternalLink />
              Full catalogue
            </ConsoleLink>
          </Button>

          <Button
            variant="primary"
            size="sm"
            loading={snapshot.isPending}
            onClick={() => {
              if (!guardUsage('create-snapshot')) return
              snapshot.mutate({ sandboxId: sandbox.sandboxId, mode })
            }}
          >
            <Camera />
            Take snapshot
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 p-4 sm:p-5">
          {query.isError ? (
            <div className="flex items-start gap-2">
              <Alert variant="danger" title={describeError(query.error).title} className="min-w-0 flex-1">
                {describeError(query.error).hint}
              </Alert>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                Retry
              </Button>
            </div>
          ) : null}

          {query.isPending ? (
            <ul className="flex flex-col gap-2.5">
              {Array.from({ length: 3 }, (_, index) => (
                <li key={index}>
                  <Skeleton className="h-16 w-full" />
                </li>
              ))}
            </ul>
          ) : query.isError && query.data === undefined ? null : snapshots.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border-default bg-secondary-bg/50">
              <EmptyState
                icon={Camera}
                title="No snapshots yet"
                description="Capture memory and filesystem for rollback, or filesystem only for a fresh boot."
              />
            </div>
          ) : (
            <ul className="flex flex-col gap-2.5">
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
              variant="secondary"
              size="sm"
              className="self-center"
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              Load more
            </Button>
          ) : null}
        </div>
      </div>

      <RollbackDialog sandbox={sandbox} snapshot={target} onClose={() => setTarget(null)} />
      <ReclaimSnapshotDialog snapshotId={reclaiming} onClose={() => setReclaiming(null)} />
    </div>
  )
}

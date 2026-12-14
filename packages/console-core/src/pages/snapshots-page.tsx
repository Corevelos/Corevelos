import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { ConsoleLink as Link } from '../runtime/console-link'
import { Camera, Copy, HardDrive, RotateCcw, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { z } from 'zod'

import { ErrorAlert } from '../components/ui/error-alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { CopyButton } from '../components/ui/copy-button'
import { EmptyState, ResourceEmptyState } from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import { TableContainer, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table'
import { Tooltip } from '../components/ui/tooltip'
import { ReclaimSnapshotDialog } from '../features/sandboxes/reclaim-snapshot-dialog'
import { SnapshotStatusBadge } from '../features/sandboxes/snapshot-status'
import { flattenSnapshots, useSnapshotPages } from '../lib/api/core-hooks'
import { formatAbsolute, formatRelative, truncateId } from '../lib/format'

/**
 * The snapshot catalogue.
 *
 * Every snapshot leaves a copy-on-write artifact on the host, so reclaiming one is a
 * storage decision rather than a tidying-up, and it is offered here where the whole
 * catalogue is visible. `?sandboxId=` is a real search param so "the snapshots of this
 * sandbox" is a link an operator can share.
 */

export const SnapshotsSearchSchema = z.object({
  sandboxId: z.string().min(1).max(128).optional().catch(undefined),
})

export function SnapshotsPage({ sandboxId }: { sandboxId?: string }) {
  const query = useSnapshotPages(sandboxId === undefined ? {} : { sandboxId })
  const snapshots = flattenSnapshots(query.data)
  const [reclaiming, setReclaiming] = useState<string | null>(null)

  return (
    <PageShell>
      <PageHeader>
        <div className="flex min-w-0 flex-col">
          <h1>Snapshots</h1>
          <p className="max-w-[70ch]">
            Saved machine states you can restore or use to start a new machine.
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          {sandboxId === undefined ? null : (
            <Badge variant="outline">
              <span className="font-mono">{truncateId(sandboxId, 10, 4)}</span>
              <Link to="/snapshots" aria-label="Clear the machine filter" className="ml-0.5">
                <X className="size-3" />
              </Link>
            </Badge>
          )}
          <span className="text-xs text-text-faint">
            {query.isPending
              ? 'Loading…'
              : query.isError && query.data === undefined
                ? 'Unavailable'
                : `${snapshots.length}${query.hasNextPage ? '+' : ''} snapshot${snapshots.length === 1 ? '' : 's'}`}
          </span>
        </div>
      </PageHeader>

      <PageBody aria-label="Snapshots content">
        {query.isError ? (
          <div className="flex items-start gap-2">
            <ErrorAlert error={query.error} className="min-w-0 flex-1" />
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
          <div className="flex flex-col gap-2">
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} className="h-11 w-full" />
            ))}
          </div>
        ) : query.isError && query.data === undefined ? null : snapshots.length === 0 ? (
          sandboxId === undefined ? (
            <ResourceEmptyState
              icon={Camera}
              title="No snapshots yet"
              description="Capture a machine’s exact memory and disk state to restore or clone later."
              action={
                <Button variant="primary" size="sm" asChild>
                  <Link to="/machines">Go to machines</Link>
                </Button>
              }
              highlights={[
                {
                  icon: Camera,
                  title: 'Point-in-time capture',
                  description: 'Save running memory and filesystem state from any machine workspace.',
                },
                {
                  icon: Copy,
                  title: 'Boot ready-to-run clones',
                  description: 'Launch new machines directly from a snapshot with environment intact.',
                },
                {
                  icon: HardDrive,
                  title: 'Explicit storage control',
                  description: 'Inspect snapshot contents and reclaim unused artifacts anytime.',
                },
              ]}
            />
          ) : (
            <EmptyState
              className="rounded-lg border border-border-subtle bg-secondary-bg"
              icon={Camera}
              title="No snapshots for this machine"
              description="No snapshots exist for this machine yet."
              action={
                <Button variant="ghost" size="sm" asChild>
                  <Link to="/snapshots">Show every snapshot</Link>
                </Button>
              }
            />
          )
        ) : (
          <TableContainer aria-label="Snapshots list">
            <Table className="min-w-[52rem]">
              <TableHeader>
                <TableRow>
                  <TableHead>Snapshot</TableHead>
                  <TableHead className="w-32">Status</TableHead>
                  <TableHead className="w-44">Origin machine</TableHead>
                  <TableHead className="w-36">Created</TableHead>
                  <TableHead className="w-40">Contents</TableHead>
                  <TableHead className="w-28">Backend</TableHead>
                  <TableHead className="w-12" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {snapshots.map((snapshot) => (
                  <TableRow key={snapshot.snapshotId}>
                    <TableCell>
                      <div className="flex items-center gap-1.5">
                        <span
                          className="truncate font-mono text-text-primary"
                          title={snapshot.snapshotId}
                        >
                          {truncateId(snapshot.snapshotId, 16, 6)}
                        </span>
                        <CopyButton value={snapshot.snapshotId} label="snapshot id" />
                      </div>
                      {snapshot.names.length === 0 ? null : (
                        <p className="truncate text-xs text-text-faint">
                          {snapshot.names.join(', ')}
                        </p>
                      )}
                    </TableCell>

                    <TableCell>
                      <SnapshotStatusBadge status={snapshot.status} />
                      {snapshot.remoteStatus === undefined ||
                      snapshot.remoteStatus === snapshot.status ? null : (
                        <p className="pt-1 text-xs text-text-faint">
                          upstream: {snapshot.remoteStatus}
                        </p>
                      )}
                    </TableCell>

                    <TableCell>
                      {snapshot.originSandboxId === undefined ? (
                        <span className="text-text-faint">unknown</span>
                      ) : (
                        <Link
                          to="/machines/$sandboxId"
                          params={{ sandboxId: snapshot.originSandboxId }}
                          search={{ tab: 'snapshots' }}
                          className="flex items-center gap-1.5 font-mono text-text-link hover:underline"
                        >
                          <RotateCcw className="size-3 shrink-0" aria-hidden />
                          {truncateId(snapshot.originSandboxId, 10, 4)}
                        </Link>
                      )}
                    </TableCell>

                    <TableCell>
                      {snapshot.createdAt === undefined ? (
                        <span className="text-text-faint">—</span>
                      ) : (
                        <Tooltip content={formatAbsolute(snapshot.createdAt)}>
                          <span className="text-text-secondary">
                            {formatRelative(snapshot.createdAt) ?? 'just now'}
                          </span>
                        </Tooltip>
                      )}
                    </TableCell>

                    <TableCell>{snapshot.mode === 'fs-only' ? 'Filesystem only' : 'Memory and filesystem'}</TableCell>
                    <TableCell className="font-mono text-text-muted">
                      {snapshot.backend ?? '—'}
                    </TableCell>

                    <TableCell>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Reclaim ${snapshot.snapshotId}`}
                        onClick={() => setReclaiming(snapshot.snapshotId)}
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}

        {query.hasNextPage ? (
          <div className="flex justify-center">
            <Button
              variant="secondary"
              size="sm"
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              Load more
            </Button>
          </div>
        ) : null}
      </PageBody>

      <ReclaimSnapshotDialog snapshotId={reclaiming} onClose={() => setReclaiming(null)} />
    </PageShell>
  )
}

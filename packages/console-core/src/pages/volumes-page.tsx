import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { useUsageGuard } from '../runtime/console-context'
import { useConsoleNavigate } from '../runtime/console-link'
import { FolderOpen, HardDrive, Layers, Plus, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { z } from 'zod'

import { ErrorAlert } from '../components/ui/error-alert'
import { Button } from '../components/ui/button'
import { CopyButton } from '../components/ui/copy-button'
import { ResourceEmptyState } from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import {
  Table,
  TableContainer,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table'
import { CreateVolumeDialog } from '../features/volumes/create-volume-dialog'
import { VolumeDetailCard } from '../features/volumes/volume-detail-card'
import { useVolumes } from '../lib/api/core-hooks'

/**
 * Persistent volumes.
 *
 * A sandbox's writable layer dies with the MicroVM; a volume is the only thing on
 * this platform that does not. That makes deletion the operation to be careful with,
 * which is why it lives in the detail card behind the list of sandboxes still holding
 * the volume rather than in a row menu.
 *
 * The list is unpaginated and unfiltered upstream, so there is no cursor and no
 * filter here — inventing either would imply a query the service cannot run. It is
 * also not polled: a volume appears when someone creates one, and that invalidates
 * the key directly.
 *
 * `?volume=` is a real search param because a volume id is stable: unlike a pid, a
 * link to one still means the same thing tomorrow.
 */

export const VolumesSearchSchema = z.object({
  volume: z.string().min(1).max(128).optional().catch(undefined),
})

export function VolumesPage({ inspected }: { inspected?: string }) {
  const navigate = useConsoleNavigate()
  const guardUsage = useUsageGuard()
  const [createOpen, setCreateOpen] = useState(false)
  const query = useVolumes()
  const volumes = query.data ?? []

  const inspect = (volumeId: string | undefined) =>
    void navigate({ search: { volume: volumeId }, replace: true })

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Volumes</h1>
          <p className="max-w-[70ch]">
            Persistent storage for files and build caches across machines.
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-text-faint">
            {query.isPending
              ? 'Loading...'
              : query.isError && query.data === undefined
                ? 'Unavailable'
                : `${volumes.length} volume${volumes.length === 1 ? '' : 's'}`}
          </span>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              if (!guardUsage('create-volume')) return
              setCreateOpen(true)
            }}
          >
            <Plus className="size-3.5" aria-hidden />
            New volume
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Volumes content">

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

        {inspected === undefined ? null : (
          <VolumeDetailCard
            volumeId={inspected}
            onClose={() => inspect(undefined)}
            onDeleted={() => inspect(undefined)}
          />
        )}

        {query.isPending ? (
          <Skeleton className="h-32 w-full" />
        ) : query.isError && query.data === undefined ? null : volumes.length === 0 ? (
          <ResourceEmptyState
            icon={HardDrive}
            title="No volumes yet"
            description="Attach persistent storage that outlives individual machines."
            highlights={[
              {
                icon: ShieldCheck,
                title: 'Survives restarts & deletes',
                description: 'Data stays intact after a machine stops or is terminated.',
              },
              {
                icon: FolderOpen,
                title: 'Mount at any path',
                description: 'Attach read-write or read-only mounts when launching a VM.',
              },
              {
                icon: Layers,
                title: 'Fast caches & datasets',
                description: 'Reuse dependencies, build artifacts, and model weights across runs.',
              },
            ]}
          />
        ) : (
          <TableContainer aria-label="Volumes list">
            <Table className="min-w-[48rem]">
              <TableHeader>
                <TableRow>
                  <TableHead>Volume</TableHead>
                  <TableHead className="w-40">Driver</TableHead>
                  <TableHead className="w-56">Created</TableHead>
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {volumes.map((volume) => (
                  <TableRow
                    key={volume.volumeId}
                    className={volume.volumeId === inspected ? 'bg-surface-selected' : undefined}
                  >
                    <TableCell>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-text-primary">{volume.name}</span>
                        <CopyButton value={volume.volumeId} />
                      </div>
                      {volume.volumeId === volume.name ? null : (
                        <p className="pt-0.5 font-mono text-xs text-text-faint">
                          id {volume.volumeId}
                        </p>
                      )}
                    </TableCell>

                    <TableCell className="font-mono text-text-muted">
                      {volume.driver ?? <span className="font-sans text-text-faint">default</span>}
                    </TableCell>

                    <TableCell className="font-mono text-text-muted">
                      {volume.createdAt ?? (
                        <span className="font-sans text-text-faint">not recorded</span>
                      )}
                    </TableCell>

                    <TableCell>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          inspect(volume.volumeId === inspected ? undefined : volume.volumeId)
                        }
                      >
                        {volume.volumeId === inspected ? 'Hide' : 'Details'}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </PageBody>

      <CreateVolumeDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(volume) => inspect(volume.volumeId)}
      />
    </PageShell>
  )
}

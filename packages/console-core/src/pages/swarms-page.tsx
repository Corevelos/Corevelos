import {
  SwarmStatusSchema,
  type Swarm,
  type SwarmStatus,
} from '@corevelos/contract'
import { z } from 'zod'
import {
  GitBranch,
  Layers,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { useMemo, useState } from 'react'

import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { CopyButton } from '../components/ui/copy-button'
import { EmptyState, ResourceEmptyState } from '../components/ui/empty-state'
import { ErrorAlert } from '../components/ui/error-alert'
import { FilterSelect } from '../components/ui/filter-select'
import { Skeleton } from '../components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table'
import {
  swarmStatusMeta,
  useSwarms,
} from '../features/swarms/api'
import { CreateSwarmDialog, HARNESS_LABELS } from '../features/swarms/create-swarm-dialog'
import { SwarmDetailView } from '../features/swarms/swarm-detail'
import { formatAbsolute, formatRelative } from '../lib/format'
import { useConsoleNavigate } from '../runtime/console-link'

export const SwarmsSearchSchema = z.object({
  swarm: z.string().trim().min(1).max(100).optional(),
  status: SwarmStatusSchema.optional(),
})

const STATUS_OPTIONS: readonly { value: SwarmStatus; label: string }[] = [
  { value: 'queued', label: 'Queued' },
  { value: 'provisioning', label: 'Provisioning' },
  { value: 'running', label: 'Running' },
  { value: 'integrating', label: 'Integrating' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
]

function swarmIntegrationLabel(swarm: Swarm): string {
  if (!swarm.integrationEnabled) return 'Off'
  const result = swarm.integrationResult
  if (result === null) return 'Enabled'
  const failed = result.applied.filter((entry) => !entry.ok).length
  if (failed > 0) return `${failed} patch failed`
  if (result.verify !== null && result.verify.exitCode !== 0) return 'Verify failed'
  return 'Integrated'
}

/**
 * Agent swarms: fan out coding-agent tasks across worker sandboxes, follow
 * their progress and event streams, steer workers, and inspect merged patches.
 */
export function SwarmsPage({
  swarm,
  status,
}: {
  swarm?: string
  status?: SwarmStatus
}) {
  const navigate = useConsoleNavigate()
  const [createOpen, setCreateOpen] = useState(false)

  const listQuery = useSwarms(status, { enabled: swarm === undefined })
  const swarms = useMemo(() => {
    const byId = new Map<string, Swarm>()
    for (const page of listQuery.data?.pages ?? []) {
      for (const item of page.swarms) byId.set(item.id, item)
    }
    return [...byId.values()]
  }, [listQuery.data])

  const setSearch = (patch: { swarm?: string; status?: SwarmStatus }) =>
    void navigate({
      search: (previous) => ({ ...previous, ...patch }),
      replace: true,
    })

  const selected = swarm !== undefined
  const countLabel = listQuery.isPending
    ? 'Loading...'
    : `${swarms.length}${listQuery.hasNextPage ? '+' : ''} swarm${swarms.length === 1 ? '' : 's'}`

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Agent swarms</h1>
          <p className="max-w-[70ch]">
            Run 1–64 coding-agent tasks in parallel across worker sandboxes. Workers use fresh
            template sandboxes or forks of one prepared sandbox, receive credentials by profile,
            and can merge their patches into a base sandbox with verification and a preview.
          </p>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {selected ? null : <span className="text-xs text-text-faint">{countLabel}</span>}
          <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden />
            New swarm
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Agent swarms content" className="flex flex-col gap-4">
        {swarm !== undefined ? (
          <SwarmDetailView swarmId={swarm} onBack={() => setSearch({ swarm: undefined })} />
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-4">
              <FilterSelect<SwarmStatus>
                label="Status"
                value={status}
                options={STATUS_OPTIONS}
                onChange={(value) => setSearch({ status: value })}
              />
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                onClick={() => void listQuery.refetch()}
              >
                <RefreshCw className="size-3.5" aria-hidden />
                Refresh
              </Button>
            </div>

            {listQuery.isError ? <ErrorAlert error={listQuery.error} /> : null}

            {listQuery.isPending ? (
              <Skeleton className="h-56 w-full" />
            ) : listQuery.isError && listQuery.data === undefined ? null : swarms.length === 0 ? (
              status !== undefined ? (
                <EmptyState
                  className="rounded-lg border border-border-subtle bg-secondary-bg"
                  icon={Layers}
                  title="No swarms with that status"
                  description="No agent swarms match the selected status filter."
                  action={
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setSearch({ status: undefined })}
                    >
                      Clear filter
                    </Button>
                  }
                />
              ) : (
                <ResourceEmptyState
                  icon={Layers}
                  title="No agent swarms yet"
                  description="Fan out coding-agent work across sandboxes, watch every worker live, and integrate their patches in one place."
                  action={
                    <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                      <Plus className="size-3.5" aria-hidden />
                      New swarm
                    </Button>
                  }
                  highlights={[
                    {
                      icon: GitBranch,
                      title: 'Template or fork workers',
                      description:
                        'Create one fresh sandbox per task from a template, or fork a prepared running sandbox.',
                    },
                    {
                      icon: ShieldCheck,
                      title: 'Credential profiles',
                      description:
                        'API keys and subscription sign-ins are delivered per turn without writing secrets to disk.',
                    },
                    {
                      icon: Terminal,
                      title: 'Patch integration',
                      description:
                        'Collect worker diffs, merge into a base sandbox, run a verify command, and expose a preview port.',
                    },
                  ]}
                />
              )
            ) : (
              <div className="flex flex-col gap-3">
                <TableContainer aria-label="Agent swarms list">
                  <Table className="min-w-[62rem]">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Swarm</TableHead>
                        <TableHead className="w-32">Status</TableHead>
                        <TableHead className="w-36">Tasks</TableHead>
                        <TableHead className="w-48">Source</TableHead>
                        <TableHead className="w-40">Harness</TableHead>
                        <TableHead className="w-32">Integration</TableHead>
                        <TableHead className="w-36">Created</TableHead>
                        <TableHead className="w-20" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {swarms.map((item) => {
                        const meta = swarmStatusMeta(item.status)
                        const created = formatRelative(item.createdAt)
                        return (
                          <TableRow key={item.id}>
                            <TableCell className="max-w-xs whitespace-normal">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className="min-w-0 truncate font-medium text-text-primary"
                                  title={item.name}
                                >
                                  {item.name}
                                </span>
                                <CopyButton
                                  className="shrink-0"
                                  value={item.id}
                                  label="swarm ID"
                                />
                              </div>
                              <p className="pt-0.5 font-mono text-xs text-text-faint">{item.id}</p>
                            </TableCell>
                            <TableCell>
                              <Badge variant={meta.variant} size="sm">
                                {meta.label}
                              </Badge>
                            </TableCell>
                            <TableCell className="whitespace-normal text-xs">
                              <span className="text-text-secondary">
                                {item.completedCount}/{item.taskCount} completed
                              </span>
                              {item.failedCount > 0 ? (
                                <span className="block text-tone-danger">
                                  {item.failedCount} failed
                                </span>
                              ) : null}
                              {item.runningCount > 0 ? (
                                <span className="block text-tone-info">
                                  {item.runningCount} running
                                </span>
                              ) : null}
                            </TableCell>
                            <TableCell className="whitespace-normal text-xs text-text-muted">
                              {item.mode === 'fork' ? (
                                <>
                                  <span>Fork</span>
                                  {item.sourceSandboxId === null ? null : (
                                    <span className="block truncate font-mono text-[0.7rem] text-text-faint">
                                      {item.sourceSandboxId}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <>
                                  <span>Template</span>
                                  <span className="block truncate font-mono text-[0.7rem] text-text-faint">
                                    {item.template ?? 'deployment default'}
                                  </span>
                                </>
                              )}
                            </TableCell>
                            <TableCell className="whitespace-normal text-xs text-text-muted">
                              <span>
                                {item.harness === null
                                  ? 'Sandbox default'
                                  : HARNESS_LABELS[item.harness]}
                              </span>
                              <span className="block truncate font-mono text-[0.7rem] text-text-faint">
                                {item.model ?? 'default model'}
                              </span>
                            </TableCell>
                            <TableCell className="whitespace-normal text-xs text-text-muted">
                              {swarmIntegrationLabel(item)}
                            </TableCell>
                            <TableCell className="whitespace-normal text-xs text-text-muted">
                              <span title={formatAbsolute(item.createdAt)}>{created ?? '—'}</span>
                            </TableCell>
                            <TableCell>
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => setSearch({ swarm: item.id })}
                              >
                                Open
                              </Button>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </TableContainer>

                {listQuery.hasNextPage ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="self-center"
                    loading={listQuery.isFetchingNextPage}
                    onClick={() => void listQuery.fetchNextPage()}
                  >
                    Load older swarms
                  </Button>
                ) : null}
              </div>
            )}
          </>
        )}
      </PageBody>

      <CreateSwarmDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(detail) => setSearch({ swarm: detail.swarm.id })}
      />
    </PageShell>
  )
}

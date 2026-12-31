import { Layers, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import type { SandboxGroupSummary } from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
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
import { describeError } from '../../lib/api/errors'
import { useBulkKillSandboxes, useSandboxGroups } from '../../lib/api/core-hooks'
import { useConsoleFeatures } from '../../runtime/console-context'

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  if (mins < 60) return `${mins}m ${secs}s`
  const hours = Math.floor(mins / 60)
  return `${hours}h ${mins % 60}m`
}

function formatUsd(micros: number): string {
  const dollars = micros / 1_000_000
  if (dollars === 0) return '$0.00'
  if (dollars < 0.01) return `$${dollars.toFixed(4)}`
  return `$${dollars.toFixed(2)}`
}

/** The metadata key that unlocks the Runs & Metadata inventory view. */
export const RUN_METADATA_KEY = 'run_id'

const PRESET_KEYS = [RUN_METADATA_KEY, 'tenant_id'] as const

export interface RunsGroupTableProps {
  projectId?: string
  onInspectGroup: (groupKey: string, groupValue: string) => void
}

/**
 * Grouped Runs / Metadata view backed by `GET /api/v1/sandboxes/groups` with
 * infra counts, elapsed time, estimated cost so far, burn rate, and one-click
 * bulk kill (`POST /api/v1/sandboxes/bulk-kill`).
 */
export function RunsGroupTable({ projectId, onInspectGroup }: RunsGroupTableProps) {
  const features = useConsoleFeatures()
  const [groupBy, setGroupBy] = useState<string>(RUN_METADATA_KEY)
  const [confirmTarget, setConfirmTarget] = useState<SandboxGroupSummary | null>(null)
  const groupsQuery = useSandboxGroups({ groupBy, ...(projectId ? { projectId } : {}), limit: 100 })
  const bulkKill = useBulkKillSandboxes()

  const selectableKeys = Array.from(
    new Set([...PRESET_KEYS, groupBy, ...(groupsQuery.data?.availableKeys ?? [])]),
  )

  const handleConfirmKill = async () => {
    if (!confirmTarget || bulkKill.isPending) return
    const target = confirmTarget
    try {
      const result = await bulkKill.mutateAsync({
        metadata: { [target.groupKey]: target.groupValue },
        ...(projectId ? { projectId } : {}),
      })
      setConfirmTarget(null)
      const label = `${target.groupKey}=${target.groupValue}`
      const firstError = result.failed[0]?.message
      if (result.failed.length === 0) {
        toast.success(
          `Killed ${result.killed} of ${result.matched} sandbox${result.matched === 1 ? '' : 'es'} in ${label}`,
        )
      } else if (result.killed === 0) {
        toast.error(
          `Could not kill ${result.failed.length} sandbox${result.failed.length === 1 ? '' : 'es'} in ${label}`,
          firstError ? { description: firstError } : undefined,
        )
      } else {
        toast.warning(
          `Killed ${result.killed} of ${result.matched} sandboxes in ${label} (${result.failed.length} failed)`,
          firstError ? { description: firstError } : undefined,
        )
      }
    } catch (error) {
      const desc = describeError(error)
      toast.error(desc.title, desc.hint ? { description: desc.hint } : undefined)
    }
  }

  return (
    <div className="divide-y divide-border-subtle">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-text-muted">Group by metadata key:</span>
          {selectableKeys.map((key) => (
            <Button
              key={key}
              type="button"
              size="xs"
              variant={groupBy === key ? 'secondary' : 'ghost'}
              onClick={() => setGroupBy(key)}
            >
              {key}
            </Button>
          ))}
        </div>
        {groupsQuery.data ? (
          <span className="tabular-nums text-text-muted">
            {groupsQuery.data.groups.length} group{groupsQuery.data.groups.length === 1 ? '' : 's'} · {groupsQuery.data.totalSandboxes} total sandboxes
          </span>
        ) : null}
      </div>

      {groupsQuery.error ? (
        <div className="p-3">
          <Alert variant="danger" title="Could not load metadata groups">
            {describeError(groupsQuery.error).hint ?? describeError(groupsQuery.error).title}
          </Alert>
        </div>
      ) : groupsQuery.isPending ? (
        <div className="space-y-2 px-4 py-3">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
        </div>
      ) : groupsQuery.data.groups.length === 0 ? (
        <EmptyState
          icon={Layers}
          title={`No sandboxes tagged with "${groupBy}"`}
          description={`Pass metadata: { "${groupBy}": "..." } when creating sandboxes via the SDK or CLI to group parallel runs or tenants here.`}
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border-subtle bg-surface-sunken/40 text-text-muted">
              <tr>
                <th className="px-4 py-2 font-medium">{groupBy}</th>
                <th className="px-3 py-2 font-medium">Infra counts</th>
                <th className="px-3 py-2 font-medium">Elapsed</th>
                {features.billing ? <th className="px-3 py-2 font-medium">Est. cost / burn</th> : null}
                <th className="px-4 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {groupsQuery.data.groups.map((group) => (
                <tr key={`${group.groupKey}:${group.groupValue}`} className="hover:bg-surface-sunken/30">
                  <td className="px-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => onInspectGroup(group.groupKey, group.groupValue)}
                      className="font-mono text-xs font-medium text-text-primary underline-offset-2 hover:underline"
                    >
                      {group.groupValue}
                    </button>
                  </td>
                  <td className="px-3 py-2.5 tabular-nums">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="running">{group.running} running</Badge>
                      {group.paused > 0 ? <Badge variant="paused">{group.paused} paused</Badge> : null}
                      {group.pausing > 0 ? <Badge variant="pausing">{group.pausing} pausing</Badge> : null}
                      <span className="text-text-faint">({group.total} total)</span>
                    </div>
                  </td>
                  <td className="px-3 py-2.5 tabular-nums text-text-secondary">
                    {formatDuration(group.elapsedSeconds)}
                  </td>
                  {features.billing ? (
                    <td className="px-3 py-2.5 tabular-nums text-text-secondary">
                      <span className="font-medium text-text-primary">{formatUsd(group.estimatedCostMicros)}</span>
                      {group.burnRateMicrosPerHour > 0 ? (
                        <span className="ml-1.5 text-text-muted">({formatUsd(group.burnRateMicrosPerHour)}/hr)</span>
                      ) : null}
                    </td>
                  ) : null}
                  <td className="px-4 py-2.5 text-right">
                    <div className="inline-flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => onInspectGroup(group.groupKey, group.groupValue)}
                      >
                        Filter
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="danger"
                        disabled={bulkKill.isPending}
                        onClick={() => setConfirmTarget(group)}
                      >
                        <Trash2 className="size-3" />
                        Bulk kill
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open && !bulkKill.isPending) setConfirmTarget(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Bulk kill sandboxes?</DialogTitle>
            <DialogDescription>
              {confirmTarget
                ? `This will immediately terminate all ${confirmTarget.total} non-hosted sandbox${confirmTarget.total === 1 ? '' : 'es'} tagged ${confirmTarget.groupKey}=${confirmTarget.groupValue}. Running processes and ephemeral guest files will be destroyed.`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirmTarget(null)} disabled={bulkKill.isPending}>
              Cancel
            </Button>
            <Button type="button" variant="danger" onClick={() => void handleConfirmKill()} disabled={bulkKill.isPending}>
              {bulkKill.isPending ? 'Killing…' : `Kill ${confirmTarget?.total ?? 0} sandboxes`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

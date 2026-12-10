import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { useConsoleNavigate } from '../runtime/console-link'
import { useState } from 'react'
import { z } from 'zod'

import type { Schedule } from '@corevelos/contract'
import { Activity, CalendarClock, Plus, SlidersHorizontal } from 'lucide-react'

import { ConfirmDialog } from '../components/confirm-dialog'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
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
import { CreateScheduleDialog } from '../features/schedules/create-schedule-dialog'
import { EditScheduleDialog } from '../features/schedules/edit-schedule-dialog'
import { ScheduleDetailPanel } from '../features/schedules/schedule-detail-panel'
import { useCoreAction as useAction } from '../lib/actions/core-use-action'
import { describeError } from '../lib/api/errors'
import { useSchedules } from '../lib/api/core-hooks'
import { formatAbsolute } from '../lib/format'
import { scheduleRunStatusMeta } from '../lib/schedules'

/**
 * Scheduled sandbox creates: the cron expressions this account lives by.
 *
 * The list is polled, not merely invalidated, because rows move without anyone
 * here acting — a tick stamps `lastRunStatus` and advances `nextRunAt` — and
 * the one thing an operator must never misread is whether a cron last fired or
 * last failed. `?schedule=` is the deep link; the panel below the table shows
 * the stored create body, which is the thing you check before trusting a
 * schedule someone else registered.
 */

export const SchedulesSearchSchema = z.object({
  schedule: z.string().min(1).max(64).optional(),
})

export function SchedulesPage({ selected }: { selected?: string }) {
  const navigate = useConsoleNavigate()
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<Schedule | null>(null)
  const [deleting, setDeleting] = useState<Schedule | null>(null)

  const query = useSchedules()
  const schedules = query.data ?? []

  const select = (scheduleId: string | undefined) =>
    void navigate({ search: (previous) => ({ ...previous, schedule: scheduleId }), replace: true })

  const selectedRecord = schedules.find((schedule) => schedule.scheduleId === selected)

  /** Enable/disable is one reversible word, not a form — see the edit dialog. */
  const toggle = useAction('schedule.update', {
    successMessage: (result) =>
      result.enabled
        ? `Schedule enabled — next run ${result.nextRunAt === null ? 'pending' : formatAbsolute(result.nextRunAt)}.`
        : 'Schedule disabled. Re-enabling schedules from that moment, never the backlog.',
  })

  const remove = useAction('schedule.delete', {
    onSuccess: (_result, input) => {
      setDeleting(null)
      if (input.scheduleId === selected) select(undefined)
    },
  })

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Schedules</h1>
          <p className="max-w-[70ch]">
            Run machine workloads on a recurring schedule.
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-text-faint">
            {query.isPending
              ? 'Loading...'
              : `${schedules.length} schedule${schedules.length === 1 ? '' : 's'}`}
          </span>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden />
            New schedule
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Schedules content">

        {query.isError ? (
          <Alert variant="danger" title={describeError(query.error).title}>
            {describeError(query.error).hint}
          </Alert>
        ) : null}

        {selectedRecord !== undefined ? (
          <ScheduleDetailPanel schedule={selectedRecord} onClose={() => select(undefined)} />
        ) : null}

        {query.isPending ? (
          <Skeleton className="h-32 w-full" />
        ) : schedules.length === 0 ? (
          <ResourceEmptyState
            icon={CalendarClock}
            title="No schedules yet"
            description="Launch machines automatically on a recurring UTC cron schedule."
            action={
              <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" aria-hidden />
                New schedule
              </Button>
            }
            highlights={[
              {
                icon: CalendarClock,
                title: 'Standard UTC cron',
                description: 'Run nightly evals, periodic syncs, or batch jobs without external cron.',
              },
              {
                icon: SlidersHorizontal,
                title: 'Repeatable launch spec',
                description: 'Stores the exact machine payload so every run starts identically.',
              },
              {
                icon: Activity,
                title: 'Auditable run status',
                description: 'Track next fire time, last outcome, and emit webhook events on runs.',
              },
            ]}
          />
        ) : (
          <TableContainer aria-label="Schedules list">
            <Table className="min-w-[48rem]">
              <TableHeader>
                <TableRow>
                  <TableHead>Schedule</TableHead>
                  <TableHead className="w-40">Cron (UTC)</TableHead>
                  <TableHead className="w-44">Next run</TableHead>
                  <TableHead className="w-44">Last run</TableHead>
                  <TableHead className="w-64" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {schedules.map((schedule) => {
                  const run =
                    schedule.lastRunStatus === null ? null : scheduleRunStatusMeta(schedule.lastRunStatus)
                  return (
                    <TableRow
                      key={schedule.scheduleId}
                      className={schedule.scheduleId === selected ? 'bg-surface-selected' : undefined}
                    >
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-text-primary">
                            {schedule.name ?? 'Untitled'}
                          </span>
                          <Badge variant={schedule.enabled ? 'running' : 'neutral'} size="sm">
                            {schedule.enabled ? 'Enabled' : 'Disabled'}
                          </Badge>
                        </div>
                        <p className="pt-0.5 font-mono text-xs text-text-faint">
                          {schedule.scheduleId}
                        </p>
                      </TableCell>

                      <TableCell>
                        <span className="font-mono text-xs text-text-primary">{schedule.cron}</span>
                      </TableCell>

                      <TableCell className="text-text-muted">
                        {schedule.nextRunAt === null ? '—' : formatAbsolute(schedule.nextRunAt)}
                      </TableCell>

                      <TableCell>
                        {schedule.lastRunAt === null ? (
                          <span className="text-text-faint">Not yet fired</span>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <Badge variant={run?.variant ?? 'neutral'} size="sm">
                              {schedule.lastRunStatus}
                            </Badge>
                            <span className="text-xs text-text-muted">
                              {formatAbsolute(schedule.lastRunAt)}
                            </span>
                          </div>
                        )}
                      </TableCell>

                      <TableCell>
                        <div className="flex justify-end gap-1.5">
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() =>
                              select(schedule.scheduleId === selected ? undefined : schedule.scheduleId)
                            }
                          >
                            {schedule.scheduleId === selected ? 'Hide' : 'Detail'}
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            loading={
                              toggle.isPending &&
                              toggle.variables?.scheduleId === schedule.scheduleId
                            }
                            onClick={() =>
                              toggle.mutate({
                                scheduleId: schedule.scheduleId,
                                enabled: !schedule.enabled,
                              })
                            }
                          >
                            {schedule.enabled ? 'Disable' : 'Enable'}
                          </Button>
                          <Button variant="outline" size="xs" onClick={() => setEditing(schedule)}>
                            Edit
                          </Button>
                          <Button variant="ghost" size="xs" onClick={() => setDeleting(schedule)}>
                            Delete
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </PageBody>

      <CreateScheduleDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(created) => select(created.scheduleId)}
      />

      <EditScheduleDialog schedule={editing} onOpenChange={(open) => !open && setEditing(null)} />

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        title={`Delete schedule ${deleting?.name ?? deleting?.scheduleId ?? ''}?`}
        description={
          <div className="flex flex-col gap-2">
            <p>
              The cron stops firing immediately. Machines past fires created are ordinary machines
              — they keep running and keep billing until they are killed or time out, so if the
              intent was to stop the work, not just the schedule, kill those first.
            </p>
            <p>
              Deleting is forever: the stored create body, the run history, and the next fire are
              gone together, and registering the same cron again starts with no memory of this one.
            </p>
          </div>
        }
        confirmLabel="Delete schedule"
        busy={remove.isPending}
        onConfirm={() => deleting !== null && remove.mutate({ scheduleId: deleting.scheduleId })}
      />
    </PageShell>
  )
}

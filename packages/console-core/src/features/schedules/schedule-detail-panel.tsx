import type { Schedule } from '@corevelos/contract'

import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card'
import { CodeBlock } from '../../components/ui/code-block'
import { useActiveProject } from '../workspace/workspace-state'
import { formatAbsolute } from '../../lib/format'
import { scheduleRunStatusMeta } from '../../lib/schedules'

/**
 * One schedule's full record: the run state the table summarizes, plus the
 * stored create body verbatim — the body is the owner's own data round-tripped
 * by the service, so it is rendered as what it is (the create this schedule
 * fires) rather than re-described field by field, where a new create option
 * would need a matching edit here just to be visible.
 */
export function ScheduleDetailPanel({
  schedule,
  onClose,
}: {
  schedule: Schedule
  onClose: () => void
}) {
  const lastRun =
    schedule.lastRunAt === null ? null : scheduleRunStatusMeta(schedule.lastRunStatus ?? 'fired')
  const active = useActiveProject()
  const projectName =
    schedule.projectId === null
      ? null
      : (active.projects.find((project) => project.id === schedule.projectId)?.name ?? schedule.projectId)

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div className="min-w-0">
          <CardTitle>{schedule.name ?? 'Untitled schedule'}</CardTitle>
          <p className="pt-0.5 font-mono text-xs text-text-faint">
            {schedule.scheduleId} · created {formatAbsolute(schedule.createdAt)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={schedule.enabled ? 'running' : 'neutral'} size="sm">
            {schedule.enabled ? 'Enabled' : 'Disabled'}
          </Badge>
          <Button variant="ghost" size="xs" onClick={onClose}>
            Close
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 pb-4 sm:grid-cols-2">
          <div>
            <dt className="text-xs uppercase tracking-wide text-text-faint">Cron (UTC)</dt>
            <dd className="font-mono text-xs text-text-primary">{schedule.cron}</dd>
          </div>
          {projectName === null ? null : (
            <div>
              <dt className="text-xs uppercase tracking-wide text-text-faint">Project</dt>
              <dd className="text-xs text-text-primary">{projectName}</dd>
            </div>
          )}
          <div>
            <dt className="text-xs uppercase tracking-wide text-text-faint">Next run</dt>
            <dd className="text-xs text-text-primary">
              {schedule.nextRunAt === null
                ? '— (disabled; re-enabling schedules from that moment)'
                : formatAbsolute(schedule.nextRunAt)}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-text-faint">Last run</dt>
            <dd className="flex flex-wrap items-center gap-1.5 text-xs text-text-primary">
              {schedule.lastRunAt === null ? (
                <span className="text-text-faint">Not yet fired</span>
              ) : (
                <>
                  <Badge variant={lastRun?.variant ?? 'neutral'} size="sm">
                    {schedule.lastRunStatus ?? 'fired'}
                  </Badge>
                  <span>{formatAbsolute(schedule.lastRunAt)}</span>
                </>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-text-faint">Updated</dt>
            <dd className="text-xs text-text-primary">{formatAbsolute(schedule.updatedAt)}</dd>
          </div>
        </dl>

        {schedule.lastRunError === null ? null : (
          <p className="pb-3 text-xs text-text-muted">
            Last failure: <span className="text-text-primary">{schedule.lastRunError}</span> — the
            schedule stays enabled for its next run.
          </p>
        )}

        <p className="pb-1.5 text-xs uppercase tracking-wide text-text-faint">
          The create body this schedule fires
        </p>
        <CodeBlock
          label="Stored create body"
          copyValue={JSON.stringify(schedule.sandbox, null, 2)}
          className="p-3 text-xs"
        >
          {JSON.stringify(schedule.sandbox, null, 2)}
        </CodeBlock>
      </CardContent>
    </Card>
  )
}

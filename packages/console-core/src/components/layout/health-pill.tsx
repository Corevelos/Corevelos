import { Activity, CircleCheck, CircleSlash, TriangleAlert } from 'lucide-react'

import { Tooltip } from '../ui/tooltip'
import { useHealth } from '../../lib/api/core-hooks'
import { describeError } from '../../lib/api/errors'
import { formatDuration } from '../../lib/format'
import { cn } from '../../lib/utils'

/**
 * Whether the control plane — and through it Cube — is answering.
 *
 * Reads the public `/health` route, which reports the driver's own reachability, so
 * a green pill here means the API is up *and* it can see the sandbox daemon. The
 * failure text is the same `describeError` string the rest of the console shows, so
 * an operator sees one explanation, not two competing ones.
 */
export function HealthPill() {
  const health = useHealth()

  if (health.isPending) {
    return (
      <span className="flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-xs text-text-faint">
        <Activity className="size-3.5 animate-pulse" />
        Checking…
      </span>
    )
  }

  if (health.isError) {
    const { title, hint } = describeError(health.error)
    return (
      <Tooltip content={hint ?? title} side="right">
        <span className="flex min-h-7 items-center gap-2 rounded-md bg-state-error-bg px-2 py-1 text-xs text-state-error">
          <CircleSlash className="size-3.5 shrink-0" />
          <span className="truncate">Unreachable</span>
        </span>
      </Tooltip>
    )
  }

  const data = health.data
  if (data === undefined) return null

  const degraded = data.status !== 'ok' || !data.cube.reachable
  const detail = [
    data.cube.reachable
      ? `Cube reachable${data.cube.latencyMs === undefined ? '' : ` in ${formatDuration(data.cube.latencyMs)}`}`
      : `Cube unreachable at ${data.cube.apiUrl}${data.cube.error === undefined ? '' : ` — ${data.cube.error}`}`,
    `${data.service} ${data.version}, up ${formatDuration(data.uptimeSeconds * 1000)}`,
  ].join('\n')

  return (
    <Tooltip content={detail} side="right">
      <span
        className={cn(
          'flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-xs',
          degraded ? 'bg-state-paused-bg text-state-paused' : 'text-text-muted',
        )}
      >
        {degraded ? (
          <TriangleAlert className="size-3.5 shrink-0" />
        ) : (
          <CircleCheck className="size-3.5 shrink-0 text-state-running" />
        )}
        <span className="truncate">
          {degraded ? (data.cube.reachable ? 'Degraded' : 'Cube unreachable') : 'Control plane ready'}
        </span>
      </span>
    </Tooltip>
  )
}

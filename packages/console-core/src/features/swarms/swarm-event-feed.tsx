import {
  AgentEventSchema,
  type AgentEvent,
  type SwarmEvent,
  type SwarmEventType,
} from '@corevelos/contract'
import { LoaderCircle } from 'lucide-react'
import { useMemo } from 'react'

import { Badge, type BadgeProps } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { ErrorAlert } from '../../components/ui/error-alert'
import { formatAbsolute } from '../../lib/format'
import { AgentEventList } from '../agents/agent-event-list'

const MAX_AGENT_EVENTS_RENDERED = 400
const MAX_LIFECYCLE_EVENTS_RENDERED = 150

function textField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numericField(data: Record<string, unknown>, key: string): number | undefined {
  const value = data[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Normalize a swarm `agent` event back into the agent event shape it wraps.
 * Returns null when the payload does not carry the required agent fields.
 */
export function swarmAgentEvent(event: SwarmEvent): AgentEvent | null {
  if (event.type !== 'agent') return null
  const parsed = AgentEventSchema.safeParse({
    ...event.data,
    cursor: event.cursor,
    at: event.at,
  })
  return parsed.success ? parsed.data : null
}

function eventVariant(type: SwarmEventType): BadgeProps['variant'] {
  switch (type) {
    case 'swarm':
      return 'brand'
    case 'integration':
      return 'cyan'
    case 'error':
      return 'error'
    case 'task':
    case 'agent':
    default:
      return 'neutral'
  }
}

function lifecycleSummary(event: SwarmEvent): string {
  const data = event.data
  switch (event.type) {
    case 'swarm': {
      const status = textField(data, 'status')
      const parts: string[] = []
      if (status !== undefined) parts.push(`Status → ${status}`)
      const taskCount = numericField(data, 'taskCount')
      if (taskCount !== undefined) parts.push(`${taskCount} task${taskCount === 1 ? '' : 's'}`)
      const completed = numericField(data, 'completed')
      if (completed !== undefined) {
        const failed = numericField(data, 'failed') ?? 0
        const cancelled = numericField(data, 'cancelled') ?? 0
        const count = numericField(data, 'taskCount')
        parts.push(
          `${completed}${count === undefined ? '' : `/${count}`} completed${
            failed > 0 ? `, ${failed} failed` : ''
          }${cancelled > 0 ? `, ${cancelled} cancelled` : ''}`,
        )
      }
      const error = textField(data, 'error')
      if (error !== undefined) parts.push(error)
      return parts.length > 0 ? parts.join(' · ') : JSON.stringify(data)
    }
    case 'task': {
      if (data.steered === true) {
        return 'Task steered with a new prompt'
      }
      if (data.patchCollected === true) {
        const bytes = numericField(data, 'patchBytes')
        const truncated = data.patchTruncated === true ? ' (truncated)' : ''
        return `Patch collected${bytes === undefined ? '' : ` · ${bytes} bytes`}${truncated}`
      }
      const status = textField(data, 'status')
      const parts: string[] = []
      if (status !== undefined) parts.push(`Status → ${status}`)
      if (data.recovered === true) parts.push('recovered after restart')
      if (data.retry !== undefined) parts.push(`retry ${String(data.retry)}`)
      const error = textField(data, 'error')
      if (error !== undefined) parts.push(error)
      const diffStat = textField(data, 'diffStat')
      if (diffStat !== undefined) parts.push(diffStat.split('\n').slice(-1)[0] ?? diffStat)
      return parts.length > 0 ? parts.join(' · ') : JSON.stringify(data)
    }
    case 'integration': {
      const action = textField(data, 'action')
      if (action === 'apply_patch') {
        const ok = data.ok === true
        const error = textField(data, 'error')
        return ok ? 'Patch applied' : `Patch failed${error === undefined ? '' : `: ${error}`}`
      }
      if (action === 'verify') {
        const exitCode = numericField(data, 'exitCode')
        return `Verification ran${exitCode === undefined ? '' : ` · exit ${exitCode}`}`
      }
      if (action === 'complete') {
        const applied = numericField(data, 'applied') ?? 0
        const failed = numericField(data, 'failedApplies') ?? 0
        const skipped = numericField(data, 'skipped') ?? 0
        const exit = numericField(data, 'verifyExitCode')
        return `Integration complete · ${applied} applied, ${failed} failed, ${skipped} skipped${
          exit === undefined ? '' : ` · verify exit ${exit}`
        }`
      }
      return JSON.stringify(data)
    }
    case 'error': {
      const stage = textField(data, 'stage')
      const message = textField(data, 'message') ?? JSON.stringify(data)
      return stage === undefined ? message : `[${stage}] ${message}`
    }
    default:
      return JSON.stringify(data)
  }
}

export function SwarmEventFeed({
  events,
  loading,
  streaming,
  error,
  onRetry,
  taskLabels,
  emptyLabel = 'No swarm events yet.',
}: {
  events: readonly SwarmEvent[]
  loading: boolean
  streaming: boolean
  error: unknown
  onRetry: () => void
  taskLabels?: ReadonlyMap<string, string>
  emptyLabel?: string
}) {
  const { agentEvents, lifecycleEvents } = useMemo(() => {
    const agent: AgentEvent[] = []
    const lifecycle: SwarmEvent[] = []
    for (const event of events) {
      if (event.type === 'agent') {
        const normalized = swarmAgentEvent(event)
        if (normalized !== null) {
          agent.push(normalized)
          continue
        }
      }
      lifecycle.push(event)
    }
    return { agentEvents: agent, lifecycleEvents: lifecycle }
  }, [events])

  const recentAgent = agentEvents.slice(-MAX_AGENT_EVENTS_RENDERED)
  const recentLifecycle = lifecycleEvents.slice(-MAX_LIFECYCLE_EVENTS_RENDERED)

  if (error !== undefined && error !== null) {
    return (
      <div className="flex flex-col gap-2">
        <ErrorAlert error={error} title="Could not load swarm events" />
        <Button variant="secondary" size="xs" className="self-start" onClick={onRetry}>
          Retry events
        </Button>
      </div>
    )
  }

  if (loading && events.length === 0) {
    return (
      <div className="flex items-center gap-2 text-xs text-text-muted" role="status">
        <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
        Loading swarm events…
      </div>
    )
  }

  if (events.length === 0) {
    return <p className="text-xs text-text-muted">{emptyLabel}</p>
  }

  return (
    <div className="flex flex-col gap-4">
      {recentLifecycle.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-text-secondary">Lifecycle</p>
          {lifecycleEvents.length > MAX_LIFECYCLE_EVENTS_RENDERED ? (
            <p className="text-[0.7rem] text-text-faint">
              Showing the latest {MAX_LIFECYCLE_EVENTS_RENDERED} of {lifecycleEvents.length}{' '}
              lifecycle events.
            </p>
          ) : null}
          <div className="flex max-h-72 flex-col gap-1 overflow-y-auto pr-1">
            {recentLifecycle.map((event) => {
              const taskLabel =
                event.taskId === null
                  ? undefined
                  : (taskLabels?.get(event.taskId) ?? event.taskId)
              return (
                <div
                  key={event.cursor}
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md bg-surface-sunken/60 px-2.5 py-1.5 text-xs ring-1 ring-border-subtle ring-inset"
                >
                  <Badge variant={eventVariant(event.type)} size="sm">
                    {event.type}
                  </Badge>
                  {taskLabel === undefined ? null : (
                    <span className="max-w-52 truncate text-text-faint" title={taskLabel}>
                      {taskLabel}
                    </span>
                  )}
                  <span className="min-w-0 break-words whitespace-pre-wrap text-text-secondary">
                    {lifecycleSummary(event)}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[0.68rem] text-text-faint">
                    {formatAbsolute(event.at)}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <p className="text-xs font-medium text-text-secondary">Agent output</p>
        {agentEvents.length > MAX_AGENT_EVENTS_RENDERED ? (
          <p className="text-[0.7rem] text-text-faint">
            Showing the latest {MAX_AGENT_EVENTS_RENDERED} of {agentEvents.length} agent events.
          </p>
        ) : null}
        <div className="max-h-[28rem] overflow-y-auto rounded-lg bg-surface-sunken/30 p-2 ring-1 ring-border-subtle ring-inset">
          <AgentEventList
            events={recentAgent}
            streaming={streaming}
            emptyLabel="Agent events appear once a worker starts its turn."
          />
        </div>
      </div>
    </div>
  )
}

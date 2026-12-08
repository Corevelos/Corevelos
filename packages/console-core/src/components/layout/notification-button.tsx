import { Bell, CircleCheck, CircleX, LoaderCircle } from 'lucide-react'

import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Separator } from '../ui/separator'
import { useActivityStore, type ActivityEvent } from '../../lib/activity'
import { formatAbsolute, formatDuration, formatRelative, truncateId } from '../../lib/format'
import { cn } from '../../lib/utils'

function StatusIcon({ status }: { status: ActivityEvent['status'] }) {
  if (status === 'pending') return <LoaderCircle className="size-3.5 shrink-0 animate-spin text-text-muted" aria-hidden />
  if (status === 'succeeded') return <CircleCheck className="size-3.5 shrink-0 text-state-running" aria-hidden />
  return <CircleX className="size-3.5 shrink-0 text-state-error" aria-hidden />
}

function NotificationRow({ event }: { event: ActivityEvent }) {
  const at = new Date(event.atMs).toISOString()

  return (
    <li className="flex gap-2.5 px-1 py-1.5">
      <span className="mt-0.5">
        <StatusIcon status={event.status} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="truncate text-xs text-text-primary">{event.label}</p>
        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-faint">
          <span title={formatAbsolute(at)}>{formatRelative(at) ?? 'just now'}</span>
          {event.durationMs === undefined ? null : <span>· {formatDuration(event.durationMs)}</span>}
          {event.sandboxId === undefined ? null : <span>· {truncateId(event.sandboxId, 8, 4)}</span>}
        </p>
        {event.error === undefined ? null : (
          <p className="text-xs break-words text-state-error">
            {event.error.code}: {event.error.message}
          </p>
        )}
      </div>
    </li>
  )
}

/** Pure panel view for session activity and upcoming workspace notifications. */
export function NotificationFeedView({
  events,
  onClear,
}: {
  events: readonly ActivityEvent[]
  onClear: () => void
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
        <p className="text-xs font-medium text-text-primary">Notifications</p>
        {events.length === 0 ? (
          <Badge variant="neutral" size="sm">
            Preview
          </Badge>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-surface-hover"
            onClick={onClear}
          >
            Clear
          </Button>
        )}
      </div>
      <Separator />

      {events.length === 0 ? (
        <div className="flex flex-col items-center gap-1.5 px-3 py-6 text-center">
          <span
            className="flex size-8 items-center justify-center rounded-md bg-surface-hover text-text-faint"
            aria-hidden
          >
            <Bell className="size-4" />
          </span>
          <p className="text-xs font-medium text-text-primary">No activity yet</p>
          <p className="text-xs text-text-muted">
            Actions you run in this tab appear here. Workspace alerts are coming soon.
          </p>
        </div>
      ) : (
        <ul className={cn('max-h-72 overflow-y-auto', 'divide-y divide-border-subtle')}>
          {events.map((event) => (
            <NotificationRow key={event.id} event={event} />
          ))}
        </ul>
      )}

      <Separator />
      <p className="px-1 pt-1.5 text-xs text-text-faint">
        This tab only — clears on reload. Workspace alerts coming soon.
      </p>
    </>
  )
}

/**
 * Sidebar footer notification trigger.
 *
 * Carries the tab's live in-memory `useActivityStore` action feed today and holds
 * the dedicated slot for server-side workspace notifications next.
 */
export function NotificationButton({ className }: { className?: string }) {
  const events = useActivityStore((state) => state.events)
  const clear = useActivityStore((state) => state.clear)
  const pending = events.some((event) => event.status === 'pending')

  const label = pending
    ? 'Notifications (action in progress)'
    : events.length > 0
      ? `Notifications (${events.length})`
      : 'Notifications'

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          title="Notifications"
          className={cn(
            'relative ml-auto shrink-0 text-text-muted outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-surface-hover hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary',
            className,
          )}
        >
          <Bell className="size-4" aria-hidden />
          {pending ? (
            <span
              className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-brand-400 animate-pulse-state"
              aria-hidden
            />
          ) : null}
        </Button>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        className="w-80 max-w-[calc(100vw-1rem)] p-2 sm:w-96"
      >
        <NotificationFeedView events={events} onClear={clear} />
      </PopoverContent>
    </Popover>
  )
}

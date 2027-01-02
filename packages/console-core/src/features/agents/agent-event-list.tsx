/**
 * Presentational renderer for the normalized agent event log.
 *
 * Purely derived from the API events — no placeholder rows and no terminal PTY
 * state. Consecutive text deltas are grouped into one readable block so token
 * streaming does not become a stack of tiny paragraphs; tool calls and results
 * render collapsible payloads with explicit error styling.
 */
import type { AgentEvent, AgentPromptStatus } from '@corevelos/contract'
import {
  CircleAlert,
  CircleCheck,
  CirclePlay,
  CircleSlash,
  LoaderCircle,
  MessageSquare,
  Terminal,
  TriangleAlert,
} from 'lucide-react'
import type { ReactNode } from 'react'

import { Badge, type BadgeProps } from '../../components/ui/badge'
import { cn } from '../../lib/utils'

const MAX_PAYLOAD_CHARS = 12_000

function payloadText(value: unknown): string | null {
  if (value === undefined || value === null) return null
  let text: string
  if (typeof value === 'string') {
    text = value
  } else {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value)
    } catch {
      text = String(value)
    }
  }
  if (text.length === 0) return null
  return text.length > MAX_PAYLOAD_CHARS
    ? `${text.slice(0, MAX_PAYLOAD_CHARS)}\n… (${text.length - MAX_PAYLOAD_CHARS} more characters)`
    : text
}

function statusTone(status: AgentPromptStatus | undefined): BadgeProps['variant'] {
  switch (status) {
    case 'completed':
      return 'running'
    case 'failed':
      return 'error'
    case 'interrupted':
      return 'paused'
    case 'running':
    case 'queued':
      return 'info'
    case 'cancelled':
      return 'neutral'
    default:
      return 'neutral'
  }
}

function StatusBadge({ status }: { status: AgentPromptStatus | undefined }) {
  const label = status ?? 'event'
  return (
    <Badge variant={statusTone(status)} size="sm">
      {label}
    </Badge>
  )
}

function ToolPayload({ label, value }: { label: string; value: unknown }) {
  const text = payloadText(value)
  if (text === null) return null
  return (
    <details className="mt-1.5 rounded-md bg-surface-sunken ring-1 ring-border-subtle ring-inset">
      <summary className="cursor-pointer px-2.5 py-1.5 text-xs text-text-muted select-none hover:text-text-primary">
        {label}
      </summary>
      <pre className="max-h-80 overflow-auto border-t border-border-subtle p-2.5 font-mono text-[0.7rem] leading-relaxed whitespace-pre-wrap break-words text-text-secondary">
        {text}
      </pre>
    </details>
  )
}

type EventRow =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'event'; key: string; event: AgentEvent }

/** Group adjacent text deltas so streamed answers render as one paragraph block. */
export function groupAgentEvents(events: readonly AgentEvent[]): EventRow[] {
  const rows: EventRow[] = []
  let textBuffer = ''
  let firstTextKey = ''
  let textCount = 0
  const flushText = () => {
    if (textBuffer.length === 0) return
    rows.push({ kind: 'text', key: `text-${firstTextKey}`, text: textBuffer })
    textBuffer = ''
    textCount = 0
  }
  for (const event of events) {
    if (event.type === 'text' && event.text !== undefined) {
      if (textCount === 0) firstTextKey = String(event.cursor)
      textBuffer += event.text
      textCount += 1
      continue
    }
    flushText()
    rows.push({ kind: 'event', key: `event-${event.cursor}`, event })
  }
  flushText()
  return rows
}

function renderEventContent(event: AgentEvent): ReactNode {
  switch (event.type) {
    case 'prompt':
      return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
          <MessageSquare className="size-3.5 shrink-0" aria-hidden />
          <span className="font-medium text-text-secondary">Prompt</span>
          {event.status === undefined ? null : <StatusBadge status={event.status} />}
          <span className="font-mono text-[0.7rem] text-text-faint">{event.promptId}</span>
        </div>
      )
    case 'session':
      return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
          <CirclePlay className="size-3.5 shrink-0" aria-hidden />
          <span className="font-medium text-text-secondary">Session</span>
          {event.sessionId === undefined ? null : (
            <span className="font-mono text-[0.7rem] text-text-faint">{event.sessionId}</span>
          )}
        </div>
      )
    case 'tool_start':
      return (
        <div className="rounded-md bg-surface-sunken px-3 py-2 ring-1 ring-border-subtle ring-inset">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Terminal className="size-3.5 shrink-0 text-text-muted" aria-hidden />
            <span className="font-medium text-text-secondary">
              {event.tool?.name ?? 'Tool'}
            </span>
            <Badge variant="info" size="sm">running</Badge>
          </div>
          <ToolPayload label="Tool input" value={event.tool?.input} />
        </div>
      )
    case 'tool_result':
      return (
        <div
          className={cn(
            'rounded-md px-3 py-2 ring-1 ring-inset',
            event.tool?.isError === true
              ? 'bg-state-error-bg/40 ring-state-error/30'
              : 'bg-surface-sunken ring-border-subtle',
          )}
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Terminal className="size-3.5 shrink-0 text-text-muted" aria-hidden />
            <span className="font-medium text-text-secondary">
              {event.tool?.name ?? 'Tool'}
            </span>
            <Badge variant={event.tool?.isError === true ? 'error' : 'running'} size="sm">
              {event.tool?.isError === true ? 'error' : 'done'}
            </Badge>
          </div>
          <ToolPayload label="Tool output" value={event.tool?.output} />
        </div>
      )
    case 'error':
      return (
        <div className="flex items-start gap-2 rounded-md bg-state-error-bg/50 px-3 py-2 text-xs text-state-error ring-1 ring-state-error/25 ring-inset">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="break-words whitespace-pre-wrap">{event.error ?? 'Agent error'}</span>
        </div>
      )
    case 'turn_end':
      return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
          {event.status === 'completed' ? (
            <CircleCheck className="size-3.5 shrink-0 text-state-running" aria-hidden />
          ) : event.status === 'failed' ? (
            <TriangleAlert className="size-3.5 shrink-0 text-state-error" aria-hidden />
          ) : event.status === 'cancelled' ? (
            <CircleSlash className="size-3.5 shrink-0" aria-hidden />
          ) : (
            <CirclePlay className="size-3.5 shrink-0" aria-hidden />
          )}
          <span className="font-medium text-text-secondary">Turn ended</span>
          <StatusBadge status={event.status} />
          {typeof event.exitCode === 'number' ? (
            <span className="font-mono text-[0.7rem] text-text-faint">exit {event.exitCode}</span>
          ) : null}
          {event.summary ? (
            <span className="basis-full text-text-muted whitespace-pre-wrap">{event.summary}</span>
          ) : null}
        </div>
      )
    default:
      return (
        <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
          <span className="font-medium text-text-secondary">{event.type}</span>
          {event.text ? <span>{event.text}</span> : null}
        </div>
      )
  }
}

export function AgentEventList({
  events,
  streaming = false,
  emptyLabel = 'No agent events yet.',
  className,
}: {
  events: readonly AgentEvent[]
  streaming?: boolean
  emptyLabel?: string
  className?: string
}) {
  if (events.length === 0) {
    return (
      <div
        className={cn(
          'rounded-lg border border-dashed border-border-default px-4 py-8 text-center text-sm text-text-muted',
          className,
        )}
        role="status"
      >
        {streaming ? (
          <span className="inline-flex items-center gap-2">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
            Waiting for the agent to start…
          </span>
        ) : (
          emptyLabel
        )}
      </div>
    )
  }
  const rows = groupAgentEvents(events)
  return (
    <div className={cn('flex flex-col gap-2', className)} aria-live="polite">
      <ol className="flex flex-col gap-2" aria-label="Agent events">
        {rows.map((row) =>
          row.kind === 'text' ? (
            <li
              key={row.key}
              className="rounded-lg bg-surface-base px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words text-text-primary ring-1 ring-border-subtle ring-inset"
            >
              {row.text}
            </li>
          ) : (
            <li key={row.key}>{renderEventContent(row.event)}</li>
          ),
        )}
      </ol>
      {streaming ? (
        <div className="flex items-center gap-2 pt-1 text-xs text-text-muted" role="status">
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
          Agent is working…
        </div>
      ) : null}
    </div>
  )
}

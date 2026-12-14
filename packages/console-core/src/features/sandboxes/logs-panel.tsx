import { useVirtualizer } from '@tanstack/react-virtual'
import { CircleAlert, RefreshCw, ScrollText } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'

import { DEFAULT_LOG_LIMIT, MAX_LOG_LIMIT, type LogLevel, type SandboxLogEntry } from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { CopyButton } from '../../components/ui/copy-button'
import { EmptyState } from '../../components/ui/empty-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { Tooltip } from '../../components/ui/tooltip'
import { describeError, isNotFound } from '../../lib/api/errors'
import { useSandboxLogs } from '../../lib/api/core-hooks'
import { formatAbsolute, formatDuration } from '../../lib/format'
import { cn } from '../../lib/utils'

import { workspaceSelectClassName, workspaceToolbarClassName } from './workspace-styles'

import { useSandboxLogStream } from './use-log-stream'

/**
 * Cubelet's lifecycle record for one sandbox.
 *
 * Three things about this panel are honest rather than convenient.
 *
 * **It streams, and says so.** While following, the panel holds one
 * server-sent-event connection and renders what it pushes — a `snapshot`, then
 * one event per new line. The header names which mode is live, because a tail
 * that pretends to be live is the one that gets trusted during an incident.
 *
 * **It falls back rather than blanking.** A control plane that predates the
 * stream route, a proxy that will not carry event streams, a connection that
 * drops mid-flight: the panel re-asks on the REST read's interval and keeps
 * showing lines, with the header saying it is polling. The fallback is why a
 * failed stream open is not an error state.
 *
 * **The level filter is applied here.** The route takes no level, so filtering is
 * client-side over the window that came back - which means a level filter narrows what
 * is shown, never what was fetched, and the counts say both numbers. A line whose
 * severity upstream did not report keeps no level at all and is shown as unlabelled,
 * because relabelling an unknown severity as routine is the one mistake a log viewer
 * must not make.
 */

const POLL_MS = 3_000
const LIMITS: readonly number[] = [100, DEFAULT_LOG_LIMIT, 500, MAX_LOG_LIMIT]
const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']

type LevelFilter = 'all' | LogLevel

/**
 * Severity as text, never as colour alone: these lines are read on a projector, in a
 * screenshot, and by people who do not see the hue.
 */
const LEVEL_STYLE: Record<LogLevel, string> = {
  debug: 'text-text-faint',
  info: 'text-text-secondary',
  warn: 'text-tone-warning',
  error: 'text-state-error',
}

/** Wall clock at second precision; the full timestamp is one hover away. */
function clockOf(timestamp: string): string {
  const parsed = Date.parse(timestamp)
  if (!Number.isFinite(parsed)) return '--:--:--'
  return new Date(parsed).toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/** What lands on the clipboard: the filtered window, as it reads on screen. */
function asText(entries: readonly SandboxLogEntry[]): string {
  return entries
    .map((entry) => {
      const fields = Object.entries(entry.fields ?? {})
        .map(([key, value]) => ` ${key}=${value}`)
        .join('')
      return `${entry.timestamp} ${entry.level ?? '-'} ${entry.message}${fields}`
    })
    .join('\n')
}

export function LogsPanel({
  sandboxId,
  follow,
  level,
  onSearchChange,
}: {
  sandboxId: string
  follow: boolean
  level: LevelFilter
  onSearchChange: (next: { follow?: boolean; level?: LevelFilter }) => void
}) {
  const [limit, setLimit] = useState(DEFAULT_LOG_LIMIT)
  const followId = useId()
  const scrollRef = useRef<HTMLDivElement>(null)
  /**
   * Whether the operator is reading the tail or has scrolled back into history.
   * Following must not yank the viewport away from a line someone is looking at.
   */
  const pinnedRef = useRef(true)

  const stream = useSandboxLogStream(sandboxId, { limit, follow })
  /**
   * `usingStream` covers `gone` too: the stream's lines are the newest the
   * console has, and a dead sandbox's record should not blank to a REST read
   * that would only answer 404. `isLive` is true only while frames are actively
   * arriving so a dead sandbox never displays "streaming live".
   */
  const isLive = follow && stream.status === 'live'
  const usingStream = follow && (stream.status === 'live' || stream.status === 'gone')

  // The REST query stays mounted as the paused view and the fallback; it polls
  // only while following *and* the stream is not carrying the feed.
  const query = useSandboxLogs(sandboxId, { limit }, { follow: follow && !usingStream, intervalMs: POLL_MS })

  const all = usingStream ? stream.logs : (query.data?.logs ?? [])
  const lines = useMemo(
    () => (level === 'all' ? all : all.filter((entry) => entry.level === level)),
    [all, level],
  )
  const gone = usingStream ? stream.status === 'gone' : isNotFound(query.error)
  const total = usingStream ? stream.total : (query.data?.total ?? 0)
  const truncated = usingStream ? stream.truncated : query.data?.truncated === true
  const tailEntry = lines[lines.length - 1]
  const tailSignature = tailEntry === undefined ? '' : `${tailEntry.timestamp}:${tailEntry.message}`

  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    // Measured after mount: a long message wraps, and a fixed row height would either
    // clip it or leave a gap under every short line.
    estimateSize: () => 20,
    overscan: 20,
  })

  const onScroll = useCallback(() => {
    const element = scrollRef.current
    if (element === null) return
    pinnedRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
  }, [])

  useEffect(() => {
    if (!follow || lines.length === 0 || !pinnedRef.current) return
    virtualizer.scrollToIndex(lines.length - 1, { align: 'end' })
  }, [follow, lines.length, total, tailSignature, virtualizer])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn(workspaceToolbarClassName, 'gap-3')}>
        <div className="flex items-center gap-2">
          <Switch
            id={followId}
            checked={follow}
            disabled={gone}
            onCheckedChange={(next) => onSearchChange({ follow: next })}
          />
          <label htmlFor={followId} className="text-xs text-text-secondary">
            Follow
          </label>
        </div>

        <Select value={level} onValueChange={(next) => onSearchChange({ level: next as LevelFilter })}>
          <SelectTrigger className={cn(workspaceSelectClassName, 'h-8 w-32 text-xs')} aria-label="Severity filter">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-secondary-bg">
            <SelectItem value="all" className="data-highlighted:bg-secondary-bg-hover">every level</SelectItem>
            {LEVELS.map((value) => (
              <SelectItem key={value} value={value} className="data-highlighted:bg-secondary-bg-hover">
                {value} only
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={String(limit)} onValueChange={(next) => setLimit(Number(next))}>
          <SelectTrigger className={cn(workspaceSelectClassName, 'h-8 w-32 text-xs')} aria-label="Lines to fetch">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-secondary-bg">
            {LIMITS.map((value) => (
              <SelectItem key={value} value={String(value)} className="data-highlighted:bg-secondary-bg-hover">
                last {value} lines
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="ml-auto flex items-center gap-1">
          <Tooltip
            content={
              isLive
                ? 'One event-stream connection, pushed as the control plane reads new lines.'
                : gone
                  ? 'The machine is gone; showing the last log lines received.'
                  : 'The stream could not carry the feed, so following asks again on an interval.'
            }
          >
            <p className="text-xs text-text-faint">
              {level === 'all'
                ? `${lines.length} of ${total} lines`
                : `${lines.length} ${level} of ${all.length} shown, ${total} held`}
              {isLive
                ? ' · streaming live'
                : gone
                  ? ' · ended'
                  : follow
                    ? ` · polling every ${formatDuration(POLL_MS)}${stream.status === 'dropped' ? ' (stream unavailable)' : ''}`
                    : ' · paused'}
            </p>
          </Tooltip>
          <CopyButton value={asText(lines)} label="log lines" className={toolbarControlClassName} />
          <Tooltip content={isLive ? 'Live — the stream is the refresh' : 'Fetch now'}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Refresh logs"
              className={toolbarControlClassName}
              disabled={query.isFetching || gone || isLive}
              onClick={() => {
                void query.refetch()
              }}
            >
              <RefreshCw className={cn(query.isFetching && !usingStream && 'animate-spin')} aria-hidden />
            </Button>
          </Tooltip>
        </div>
      </div>

      {truncated && (
        <div className="shrink-0 border-b border-border-subtle px-3 py-1.5">
          <p className="text-xs text-text-faint">
            Older lines were dropped: this machine holds {total} and the window asked for {limit}.
            Raise the window to see further back.
          </p>
        </div>
      )}

      {!usingStream && query.isError ? (
        <div className="p-3">
          <Alert variant={gone ? 'warn' : 'danger'} title={describeError(query.error).title}>
            {gone
              ? 'Logs live inside the machine and are gone with it. There is no post-mortem record to read.'
              : describeError(query.error).hint}
          </Alert>
        </div>
      ) : lines.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState
            icon={query.isPending ? undefined : level === 'all' ? ScrollText : CircleAlert}
            title={
              query.isPending
                ? 'Reading the record'
                : level === 'all'
                  ? 'No lines yet'
                  : `No ${level} lines in this window`
            }
            description={
              query.isPending
                ? undefined
                : level === 'all'
                  ? 'Cubelet writes here on boot and on each lifecycle event.'
                  : `${all.length} lines came back at other levels. Widen the filter to see them.`
            }
          />
        </div>
      ) : (
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="min-h-0 flex-1 overflow-auto px-1 py-1 font-mono text-xs"
          role="log"
          aria-label="Machine lifecycle log"
          aria-live="off"
        >
          <div
            role="presentation"
            className="relative w-full"
            style={{ height: `${String(virtualizer.getTotalSize())}px` }}
          >
            {virtualizer.getVirtualItems().map((item) => {
              const entry = lines[item.index]
              if (entry === undefined) return null
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${String(item.start)}px)`,
                  }}
                  className="flex gap-2 px-2 py-0.5 hover:bg-surface-hover"
                >
                  <Tooltip content={formatAbsolute(entry.timestamp)}>
                    <span className="shrink-0 tabular-nums text-text-faint">
                      {clockOf(entry.timestamp)}
                    </span>
                  </Tooltip>
                  <span
                    className={cn(
                      'w-10 shrink-0 uppercase',
                      entry.level === undefined ? 'text-text-faint' : LEVEL_STYLE[entry.level],
                    )}
                  >
                    {entry.level ?? '--'}
                  </span>
                  <span className="min-w-0 flex-1 break-words whitespace-pre-wrap text-text-primary">
                    {entry.message}
                    {entry.fields !== undefined &&
                      Object.entries(entry.fields).map(([key, value]) => (
                        <span key={key} className="ml-2 text-text-faint">
                          {key}={value}
                        </span>
                      ))}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

import { Info, RefreshCw } from 'lucide-react'
import { useId, useState } from 'react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { controlGroupClassName, toolbarControlClassName } from '../../components/ui/control-styles'
import { Tooltip } from '../../components/ui/tooltip'
import { describeError } from '../../lib/api/errors'
import { useResourceSeries, type ResourceSeries } from '../../lib/api/core-hooks'
import { formatMiB } from '../../lib/format'
import { resourceChartPoints, type ResourceChartPoint } from '../../lib/resource-history'
import { DEFAULT_METRICS_INTERVAL_MS } from '../../lib/core-url-state'
import { cn } from '../../lib/utils'

import { workspaceToolbarClassName } from './workspace-styles'

/** Runtime-metered CPU/memory only. Missing readings stay unknown; collection gaps stay gaps. */
const CHART_HEIGHT = 208

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour12: false })
}

function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(1)}%`
}

function Series({
  points,
  dataKey,
  colour,
  gradientId,
  label,
}: {
  points: ResourceChartPoint[]
  dataKey: 'cpu' | 'memory'
  colour: string
  gradientId: string
  label: string
}) {
  const oneReading = points.filter(point => point[dataKey] !== null).length === 1
  return (
    <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
      <AreaChart data={points} margin={{ top: 8, right: 16, bottom: 0, left: 0 }} accessibilityLayer>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={colour} stopOpacity={0.2} />
            <stop offset="100%" stopColor={colour} stopOpacity={0.01} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke="var(--border-subtle)" strokeDasharray="2 4" vertical={false} />
        <XAxis
          dataKey="at"
          type="number"
          domain={['dataMin', 'dataMax']}
          tickFormatter={clock}
          tick={{ fill: 'var(--text-faint)', fontSize: 12 }}
          axisLine={false}
          tickLine={false}
          minTickGap={36}
        />
        <YAxis
          domain={[0, 100]}
          ticks={[0, 25, 50, 75, 100]}
          tickFormatter={(value: number) => `${value}%`}
          tick={{ fill: 'var(--text-faint)', fontSize: 12 }}
          axisLine={false}
          tickLine={false}
          width={44}
        />
        <RechartsTooltip
          contentStyle={{
            background: 'var(--secondary-bg)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-md)',
            fontSize: 13,
          }}
          labelStyle={{ color: 'var(--text-muted)' }}
          labelFormatter={value => typeof value === 'number' ? clock(value) : value}
          formatter={value => [typeof value === 'number' ? percent(value) : 'Unavailable', label]}
        />
        <Area
          type="linear"
          dataKey={dataKey}
          name={label}
          stroke={colour}
          strokeWidth={2}
          fill={`url(#${gradientId})`}
          connectNulls={false}
          isAnimationActive={false}
          dot={oneReading ? { r: 3, fill: colour, strokeWidth: 0 } : false}
          activeDot={{ r: 4, strokeWidth: 0 }}
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}

function ResourceCard({
  label, help, value, detail, emptyMessage, points, dataKey, colour, gradientId,
}: {
  label: string
  help: string
  value: string
  detail: string | undefined
  emptyMessage: string
  points: ResourceChartPoint[]
  dataKey: 'cpu' | 'memory'
  colour: string
  gradientId: string
}) {
  const hasHistory = points.some(point => point[dataKey] !== null)
  return (
    <section aria-label={label} className={cn(controlGroupClassName, 'min-w-0 bg-secondary-bg')}>
      <header className="px-4 pt-4 pb-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-sm font-medium text-text-secondary">{label}</h2>
          <Tooltip content={help}>
            <Button variant="ghost" size="icon-xs" className={cn(toolbarControlClassName, 'size-6 text-text-faint')} aria-label={`About ${label.toLowerCase()}`}>
              <Info className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
        <p className="mt-2 text-3xl leading-10 font-semibold tracking-tight text-text-primary tabular-nums">{value}</p>
        <p className="min-h-5 text-xs leading-5 text-text-muted">{detail}</p>
      </header>
      <div className="pb-3">
        {hasHistory ? (
          <Series points={points} dataKey={dataKey} colour={colour} gradientId={gradientId} label={label} />
        ) : (
          <div className="flex items-center justify-center px-6 text-center text-xs text-text-muted" style={{ height: CHART_HEIGHT }}>
            {emptyMessage}
          </div>
        )}
      </div>
    </section>
  )
}

interface MetricsPanelProps {
  sandboxId: string
  paused: boolean
}

export function MetricsPanel(props: MetricsPanelProps) {
  const [source, setSource] = useState<'host' | 'guest-workload'>('host')
  const series = useResourceSeries(props.sandboxId, {
    enabled: !props.paused, intervalMs: DEFAULT_METRICS_INTERVAL_MS, source,
  })
  return <div className="flex h-full min-h-0 flex-col">
    <label className="flex items-center gap-2 px-4 py-2 text-xs text-text-muted">
      Measurement
      <select value={source} onChange={(event) => setSource(event.target.value as typeof source)}
        className={toolbarControlClassName}>
        <option value="host">Host allocation</option>
        <option value="guest-workload">Guest workload</option>
      </select>
    </label>
    <MetricsView {...props} series={series} source={source} />
  </div>
}

/** Kept separate from collection so loading, stale and partial readings share one UI. */
export function MetricsView({
  paused, series, source = 'host',
}: Omit<MetricsPanelProps, 'sandboxId'> & { series: ResourceSeries; source?: 'host' | 'guest-workload' }) {
  const gradientBase = useId().replace(/:/g, '')
  const latest = series.latest
  const points = resourceChartPoints(series.samples)
  const error = series.error ? describeError(series.error) : null
  const cpuCount = latest?.cpuCount
  const memoryDetail = latest?.memUsedMiB !== undefined && latest.memTotalMiB !== undefined
    ? `${formatMiB(latest.memUsedMiB)} of ${formatMiB(latest.memTotalMiB)}`
    : latest?.memTotalMiB !== undefined ? `${formatMiB(latest.memTotalMiB)} allocated` : undefined

  function emptyMessage(resource: 'CPU' | 'Memory'): string {
    if (paused) return 'Resume the machine to view usage.'
    if (error) return 'Use Retry to load usage.'
    if (!latest) return series.isFetching ? 'Loading usage…' : 'Use Refresh to view usage.'
    if (resource === 'CPU' && series.samples.length === 1 && latest.memUsedMiB !== undefined) {
      return 'CPU usage will appear after the next update.'
    }
    if (resource === 'Memory' && latest.memUsedMiB !== undefined) return 'Memory percentage isn’t available.'
    return `${resource} usage is unavailable.`
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className={cn(workspaceToolbarClassName, 'gap-3')}>
        <span className="text-xs text-text-muted">{paused ? 'Updates paused' : 'Updates every 5s'}</span>
        <Button variant="ghost" size="sm" className={toolbarControlClassName}
          disabled={paused || series.isFetching} onClick={() => { if (!paused) series.refresh() }}>
          <RefreshCw className={cn(series.isFetching && 'animate-spin')} aria-hidden />
          {error ? 'Retry' : 'Refresh'}
        </Button>
        <div className="ml-auto text-xs text-text-muted">
          {latest ? (
            <time dateTime={new Date(latest.atMs).toISOString()}>Last updated {clock(latest.atMs)}</time>
          ) : series.isFetching ? <span role="status">Loading metrics…</span> : 'Not updated yet'}
        </div>
      </div>

      <div className="flex flex-col gap-4 p-4">
        {paused ? <p className="text-xs text-text-muted">Machine paused. Resume it to update metrics.</p> : null}
        {error && !paused ? (
          <Alert variant="warn" title="Couldn’t update metrics">
            {error.title}{latest ? ' Your last readings are still shown.' : ''}
          </Alert>
        ) : null}
        <div className="grid gap-4 lg:grid-cols-2">
          <ResourceCard label="CPU usage" help="Usage across the machine’s allocated vCPUs."
            value={percent(latest?.cpuPercent)}
            detail={cpuCount === undefined ? undefined : `${cpuCount} ${cpuCount === 1 ? 'vCPU' : 'vCPUs'} allocated`}
            emptyMessage={emptyMessage('CPU')} points={points} dataKey="cpu"
            colour="var(--chart-1)" gradientId={`cpu-${gradientBase}`} />
          <ResourceCard label="Memory usage" help={source === 'host' ? 'Host-reported memory use, including the virtual machine runtime.' : 'Guest workload cgroup memory, excluding the management agent. Missing measurements remain unavailable.'}
            value={latest?.memPercent === undefined ? formatMiB(latest?.memUsedMiB) : percent(latest.memPercent)}
            detail={memoryDetail} emptyMessage={emptyMessage('Memory')} points={points} dataKey="memory"
            colour="var(--chart-2)" gradientId={`memory-${gradientBase}`} />
        </div>
        {series.samples.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-faint">
            <span>History from this visit</span>
            {series.samples.length > 1 ? <span className="tabular-nums">{clock(series.samples[0]!.atMs)} – {clock(latest!.atMs)}</span> : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

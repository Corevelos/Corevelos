import { Cpu, Info, MemoryStick, RefreshCw } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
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
import { toolbarControlClassName } from '../../components/ui/control-styles'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Spinner } from '../../components/ui/spinner'
import { Tooltip } from '../../components/ui/tooltip'
import { useResourceSeries, type ResourceSeries } from '../../lib/api/core-hooks'
import { describeError } from '../../lib/api/errors'
import { tokenHex } from '../../lib/colour'
import { DEFAULT_METRICS_INTERVAL_MS } from '../../lib/core-url-state'
import { formatMiB } from '../../lib/format'
import { usePreferences } from '../../lib/preferences'
import { resourceChartPoints, type ResourceChartPoint } from '../../lib/resource-history'
import { cn } from '../../lib/utils'

import { workspaceSelectClassName, workspaceToolbarClassName } from './workspace-styles'

/** Runtime-metered CPU/memory only. Missing readings stay unknown; collection gaps stay gaps. */
const CHART_HEIGHT = 240

type MetricState = 'ready' | 'loading' | 'waiting' | 'unavailable' | 'paused' | 'error'

interface ChartPalette {
  cpu: string
  memory: string
  grid: string
  axis: string
  tooltipBackground: string
  tooltipBorder: string
  tooltipLabel: string
  tooltipText: string
}

/**
 * Nice, readable Y-axis ticks for the observed values instead of a fixed 0–100%
 * scale that flattens idle usage against the bottom of the chart.
 */
export function nicePercentScale(values: readonly number[]): { max: number; ticks: number[] } {
  const dataMax = values.length > 0 ? Math.max(...values) : 0
  const target = Math.max(dataMax * 1.25, 1)
  const roughStep = target / 4
  const magnitude = 10 ** Math.floor(Math.log10(roughStep))
  const residual = roughStep / magnitude
  const factor = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10
  const step = factor * magnitude
  const computedMax = Math.ceil(target / step - 1e-9) * step
  if (computedMax >= 100) {
    return { max: 100, ticks: [0, 25, 50, 75, 100] }
  }
  const max = Number(computedMax.toFixed(6))
  const ticks: number[] = []
  for (let value = 0; value <= max + step / 2; value += step) {
    ticks.push(Number(value.toFixed(6)))
  }
  return { max, ticks }
}

/**
 * Recharts writes colours into SVG attributes, where `var(--token)` is not reliably
 * resolved. Read the live tokens into literal colours instead; the theme subscription
 * keeps them in step with light/dark switches.
 */
function resolvedToken(token: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback
  return tokenHex(token) ?? fallback
}

function readChartPalette(): ChartPalette {
  return {
    cpu: resolvedToken('--chart-1', '#36DFB3'),
    memory: resolvedToken('--chart-2', '#379AB5'),
    grid: resolvedToken('--border-subtle', 'rgba(255, 255, 255, 0.08)'),
    axis: resolvedToken('--text-faint', '#87938f'),
    tooltipBackground: resolvedToken('--secondary-bg', '#111b19'),
    tooltipBorder: resolvedToken('--border-default', 'rgba(255, 255, 255, 0.12)'),
    tooltipLabel: resolvedToken('--text-muted', '#9aa6a3'),
    tooltipText: resolvedToken('--text-primary', '#e8eeec'),
  }
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour12: false })
}

function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(1)}%`
}

function ticksFormatter(ticks: readonly number[]): (value: number) => string {
  const step = ticks.length > 1 ? (ticks[1] ?? 1) - (ticks[0] ?? 0) : 1
  const decimals = Number.isInteger(step) ? 0 : Number.isInteger(step * 10) ? 1 : 2
  return (value: number) => `${value.toFixed(decimals).replace(/\.0+$/, '')}%`
}

function Series({
  points,
  dataKey,
  colour,
  gradientId,
  label,
  palette,
  scale,
}: {
  points: ResourceChartPoint[]
  dataKey: 'cpu' | 'memory'
  colour: string
  gradientId: string
  label: string
  palette: ChartPalette
  scale: { max: number; ticks: number[] }
}) {
  // Trim only the leading/trailing missing readings so the available history uses
  // the chart width while internal collection gaps still stay gaps.
  let firstReading = -1
  let lastReading = -1
  for (let index = 0; index < points.length; index += 1) {
    if (points[index]?.[dataKey] !== null) {
      if (firstReading === -1) firstReading = index
      lastReading = index
    }
  }
  const visiblePoints = firstReading === -1 ? points : points.slice(firstReading, lastReading + 1)
  const readings = points.filter((point) => point[dataKey] !== null).length
  const oneReading = readings === 1
  const formatTick = ticksFormatter(scale.ticks)
  return (
    <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
      <AreaChart data={visiblePoints} margin={{ top: 10, right: 12, bottom: 2, left: -4 }} accessibilityLayer>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={colour} stopOpacity={0.22} />
            <stop offset="100%" stopColor={colour} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke={palette.grid} strokeDasharray="3 5" vertical={false} />
        <XAxis
          dataKey="at"
          type="number"
          domain={[(dataMin: number) => dataMin - 1000, (dataMax: number) => dataMax + 1000]}
          tickFormatter={clock}
          tick={{ fill: palette.axis, fontSize: 12 }}
          tickMargin={8}
          axisLine={false}
          tickLine={false}
          minTickGap={48}
        />
        <YAxis
          domain={[0, scale.max]}
          ticks={scale.ticks}
          interval={0}
          tickFormatter={formatTick}
          tick={{ fill: palette.axis, fontSize: 12 }}
          axisLine={false}
          tickLine={false}
          width={46}
        />
        <RechartsTooltip
          contentStyle={{
            background: palette.tooltipBackground,
            border: `1px solid ${palette.tooltipBorder}`,
            borderRadius: 10,
            boxShadow: '0 10px 28px rgba(0, 0, 0, 0.32)',
            fontSize: 12,
            padding: '10px 12px',
          }}
          wrapperStyle={{ outline: 'none' }}
          labelStyle={{ color: palette.tooltipLabel, marginBottom: 4, fontWeight: 500 }}
          itemStyle={{ color: palette.tooltipText, padding: 0 }}
          labelFormatter={(value) => (typeof value === 'number' ? clock(value) : value)}
          formatter={(value) => [typeof value === 'number' ? percent(value) : 'No reading', label]}
          cursor={{ stroke: palette.tooltipBorder, strokeWidth: 1, strokeDasharray: '3 3' }}
        />
        <Area
          // Linear interpolation is the monitoring standard for continuous gauges:
          // it only draws between sampled values instead of implying smooth movement.
          type="linear"
          dataKey={dataKey}
          name={label}
          stroke={colour}
          strokeWidth={2.5}
          fill={`url(#${gradientId})`}
          connectNulls={false}
          isAnimationActive={false}
          dot={oneReading ? { r: 3.5, fill: colour, strokeWidth: 0 } : false}
          activeDot={{ r: 5, strokeWidth: 2, stroke: palette.tooltipBackground, fill: colour }}
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}

function ResourceCard({
  label,
  icon,
  help,
  value,
  detail,
  state,
  emptyMessage,
  points,
  dataKey,
  colour,
  gradientId,
  palette,
}: {
  label: string
  icon: ReactNode
  help: string
  value: string | undefined
  detail: string | undefined
  state: MetricState
  emptyMessage: string
  points: ResourceChartPoint[]
  dataKey: 'cpu' | 'memory'
  colour: string
  gradientId: string
  palette: ChartPalette
}) {
  const waiting = state === 'loading' || state === 'waiting'
  const hasHistory = points.some((point) => point[dataKey] !== null)
  const values = points
    .map((point) => point[dataKey])
    .filter((reading): reading is number => reading !== null)
  const average = values.length > 0 ? values.reduce((sum, reading) => sum + reading, 0) / values.length : undefined
  const peak = values.length > 0 ? Math.max(...values) : undefined
  const scale = nicePercentScale(values)

  return (
    <section aria-label={label} className="min-w-0 overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
      <header className="flex flex-wrap items-start justify-between gap-x-5 gap-y-3 px-5 pt-5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-base text-text-muted"
            aria-hidden
          >
            {icon}
          </span>
          <h2 className="text-sm font-medium text-text-secondary">{label}</h2>
          <Tooltip content={help}>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(toolbarControlClassName, 'size-6 text-text-faint')}
              aria-label={`About ${label.toLowerCase()}`}
            >
              <Info className="size-3.5" />
            </Button>
          </Tooltip>
        </div>

        {values.length > 0 ? (
          <dl className="flex shrink-0 items-center gap-6 text-right">
            <div>
              <dt className="text-[11px] text-text-faint">Average</dt>
              <dd className="mt-0.5 font-mono text-sm font-medium tabular-nums text-text-primary">
                {percent(average)}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] text-text-faint">Peak</dt>
              <dd className="mt-0.5 font-mono text-sm font-medium tabular-nums text-text-primary">
                {percent(peak)}
              </dd>
            </div>
          </dl>
        ) : null}
      </header>

      <div className="px-5 pt-3 pb-4">
        <p className="min-h-10 text-[2.125rem] leading-10 font-semibold tracking-tight text-text-primary tabular-nums">
          {waiting ? null : state === 'ready' && value !== undefined ? value : '—'}
        </p>

        <p className="mt-2 min-h-5 text-xs leading-5 text-text-muted">
          {state === 'paused'
            ? 'Machine paused'
            : state === 'unavailable'
              ? 'Not reported by the runtime'
              : detail}
        </p>
      </div>

      <div className="border-t border-border-subtle px-2 pt-3 pb-2">
        {hasHistory ? (
          <Series
            points={points}
            dataKey={dataKey}
            colour={colour}
            gradientId={gradientId}
            label={label}
            palette={palette}
            scale={scale}
          />
        ) : (
          <div
            role={waiting ? 'status' : undefined}
            aria-label={waiting ? `Loading ${label.toLowerCase()}` : undefined}
            className="flex flex-col items-center justify-center gap-2 px-6 text-center text-xs text-text-muted"
            style={{ height: CHART_HEIGHT }}
          >
            {waiting ? <Spinner /> : null}
            <span>{emptyMessage}</span>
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
    enabled: !props.paused,
    intervalMs: DEFAULT_METRICS_INTERVAL_MS,
    source,
  })
  return <MetricsView {...props} series={series} source={source} onSourceChange={setSource} />
}

/** Kept separate from collection so loading, stale and partial readings share one UI. */
export function MetricsView({
  paused,
  series,
  source = 'host',
  onSourceChange,
}: Omit<MetricsPanelProps, 'sandboxId'> & {
  series: ResourceSeries
  source?: 'host' | 'guest-workload'
  onSourceChange?: (source: 'host' | 'guest-workload') => void
}) {
  const gradientBase = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  // Subscribe so resolved chart colours are re-read when the theme switches.
  usePreferences((state) => state.resolved)
  const palette = readChartPalette()

  const latest = series.latest
  const points = resourceChartPoints(series.samples)
  const error = series.error ? describeError(series.error) : null
  const cpuCount = latest?.cpuCount
  const cpuHasValue = latest?.cpuPercent !== null && latest?.cpuPercent !== undefined
  const memoryHasValue = latest?.memPercent !== undefined || latest?.memUsedMiB !== undefined
  const initialLoading =
    latest === undefined && error === null && !paused && (series.isFetching || series.samples.length === 0)
  const firstSampleAt = series.samples[0]?.atMs
  // A just-opened panel has no CPU rate until the runtime produces its next
  // collection sample; keep showing the loading state for a short grace period
  // instead of flashing "unavailable" while the first readings arrive.
  const warming =
    !paused &&
    error === null &&
    latest !== undefined &&
    firstSampleAt !== undefined &&
    Date.now() - firstSampleAt < 15_000
  // A sample with no window yet cannot produce a CPU rate; the next update will.
  const awaitingFirstRate =
    latest !== undefined && latest.cpuPercent === null && latest.sampleWindowMs === 0

  function metricState(hasValue: boolean, resource: 'CPU' | 'Memory'): MetricState {
    if (hasValue) return 'ready'
    if (paused) return 'paused'
    if (error !== null && latest === undefined) return 'error'
    if (initialLoading) return 'loading'
    if (warming || (resource === 'CPU' && awaitingFirstRate)) return 'waiting'
    return 'unavailable'
  }

  function emptyMessage(resource: 'CPU' | 'Memory', state: MetricState): string {
    if (state === 'paused') return 'Resume the machine to view usage.'
    if (state === 'error') return 'Use Retry to load usage.'
    if (state === 'loading') return `Loading ${resource === 'CPU' ? 'CPU' : 'memory'} usage…`
    if (state === 'waiting') {
      return resource === 'CPU'
        ? 'CPU usage appears after the next update.'
        : 'Waiting for the runtime to report memory.'
    }
    if (resource === 'Memory' && memoryHasValue) return 'Memory percentage isn’t available.'
    return `${resource} usage is unavailable.`
  }

  const cpuState = metricState(cpuHasValue, 'CPU')
  const memoryState = metricState(memoryHasValue, 'Memory')
  const memoryDetail =
    latest?.memUsedMiB !== undefined && latest.memTotalMiB !== undefined
      ? `${formatMiB(latest.memUsedMiB)} of ${formatMiB(latest.memTotalMiB)}`
      : latest?.memTotalMiB !== undefined
        ? `${formatMiB(latest.memTotalMiB)} allocated`
        : undefined
  const memoryValue =
    latest?.memPercent !== undefined
      ? percent(latest.memPercent)
      : latest?.memUsedMiB !== undefined
        ? formatMiB(latest.memUsedMiB)
        : undefined

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn(workspaceToolbarClassName, 'flex-wrap gap-2 px-5 py-2.5')}>
        <span className="text-xs text-text-muted">Measurement</span>
        <Select
          value={source}
          disabled={paused || onSourceChange === undefined}
          onValueChange={(next) => onSourceChange?.(next as 'host' | 'guest-workload')}
        >
          <SelectTrigger
            className={cn(workspaceSelectClassName, 'h-8 w-44 text-xs')}
            aria-label="Measurement source"
          >
            <SelectValue>
              {source === 'host' ? 'Host allocation' : 'Guest workload'}
            </SelectValue>
          </SelectTrigger>
          <SelectContent className="bg-secondary-bg">
            <SelectItem value="host" className="data-highlighted:bg-secondary-bg-hover">
              Host allocation
            </SelectItem>
            <SelectItem value="guest-workload" className="data-highlighted:bg-secondary-bg-hover">
              Guest workload
            </SelectItem>
          </SelectContent>
        </Select>

        <Button
          variant="secondary"
          size="sm"
          disabled={paused || series.isFetching}
          onClick={() => {
            if (!paused) series.refresh()
          }}
        >
          <RefreshCw className={cn(series.isFetching && 'animate-spin')} aria-hidden />
          {error ? 'Retry' : 'Refresh'}
        </Button>

        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-text-muted">
          <span>{paused ? 'Updates paused' : 'Updates every 5s'}</span>
          <span aria-hidden>·</span>
          {latest ? (
            <time dateTime={new Date(latest.atMs).toISOString()}>
              Last updated {clock(latest.atMs)}
            </time>
          ) : initialLoading ? (
            <span role="status" className="inline-flex items-center gap-1.5">
              <Spinner className="size-3" />
              Loading metrics…
            </span>
          ) : (
            'Not updated yet'
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 p-5 sm:p-6">
          {paused ? (
            <p className="text-xs text-text-muted">Machine paused. Resume it to update metrics.</p>
          ) : null}

          {error && !paused ? (
            <Alert variant="warn" title="Couldn’t update metrics">
              {error.title}
              {latest ? ' Your last readings are still shown.' : ''}
            </Alert>
          ) : null}

          <div className="grid gap-5 lg:grid-cols-2">
            <ResourceCard
              label="CPU usage"
              icon={<Cpu className="size-4" />}
              help="Usage across the machine’s allocated vCPUs."
              value={percent(latest?.cpuPercent)}
              detail={cpuCount === undefined ? undefined : `${cpuCount} ${cpuCount === 1 ? 'vCPU' : 'vCPUs'} allocated`}
              state={cpuState}
              emptyMessage={emptyMessage('CPU', cpuState)}
              points={points}
              dataKey="cpu"
              colour={palette.cpu}
              gradientId={`cpu-${gradientBase}`}
              palette={palette}
            />
            <ResourceCard
              label="Memory usage"
              icon={<MemoryStick className="size-4" />}
              help={
                source === 'host'
                  ? 'Host-reported memory use, including the virtual machine runtime.'
                  : 'Guest workload cgroup memory, excluding the management agent. Missing measurements remain unavailable.'
              }
              value={memoryValue}
              detail={memoryDetail}
              state={memoryState}
              emptyMessage={emptyMessage('Memory', memoryState)}
              points={points}
              dataKey="memory"
              colour={palette.memory}
              gradientId={`memory-${gradientBase}`}
              palette={palette}
            />
          </div>

          {series.samples.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-faint">
              <span>
                History from this visit
                <span className="ml-1.5 tabular-nums">
                  · {series.samples.length} sample{series.samples.length === 1 ? '' : 's'}
                </span>
              </span>
              {series.samples.length > 1 ? (
                <span className="tabular-nums">
                  {clock(series.samples[0]!.atMs)} – {clock(latest!.atMs)}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

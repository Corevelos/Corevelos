import type { ResourceSample } from './transport/metrics'

export interface ResourceReading extends ResourceSample {
  /** A stopped or failed refresh must not become a fabricated line in the chart. */
  breakBefore: boolean
}

export function appendResourceReading(
  previous: readonly ResourceReading[],
  reading: ResourceSample,
  options: { limit: number; intervalMs: number; interrupted: boolean },
): readonly ResourceReading[] {
  const last = previous.at(-1)
  if (last && reading.atMs <= last.atMs) return previous
  const breakBefore = last !== undefined &&
    (options.interrupted || reading.atMs - last.atMs > options.intervalMs * 2.5)
  return [...previous, { ...reading, breakBefore }].slice(-Math.max(1, options.limit))
}

export interface ResourceChartPoint {
  at: number
  cpu: number | null
  memory: number | null
}

/** Numeric timestamps preserve elapsed time; explicit nulls preserve collection gaps. */
export function resourceChartPoints(readings: readonly ResourceReading[]): ResourceChartPoint[] {
  const points: ResourceChartPoint[] = []
  for (const reading of readings) {
    const previous = points.at(-1)
    if (reading.breakBefore && previous) {
      points.push({ at: (previous.at + reading.atMs) / 2, cpu: null, memory: null })
    }
    points.push({ at: reading.atMs, cpu: reading.cpuPercent, memory: reading.memPercent ?? null })
  }
  return points
}

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { MetricsView, nicePercentScale } from '@corevelos/console-core/features/sandboxes/metrics-panel'
import type { ResourceSeries } from '@corevelos/console-core/lib/api/core-hooks'
import type { ResourceSample } from '@corevelos/console-core/lib/transport/metrics'

function sample(overrides: Partial<ResourceSample> = {}): ResourceSample {
  return {
    atMs: 1_000,
    sampleWindowMs: 5_000,
    cpuPercent: 12.5,
    cpuCount: 2,
    memUsedMiB: 1024,
    memTotalMiB: 4096,
    memPercent: 25,
    diskPath: '/',
    diskUsedMiB: undefined,
    diskTotalMiB: undefined,
    diskPercent: undefined,
    loadAverage1m: undefined,
    processCount: undefined,
    uptimeSeconds: undefined,
    unavailable: [],
    ...overrides,
  }
}

function render(series: ResourceSeries, paused = false): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(MetricsView, { paused, series }),
    ),
  )
}

test('Y axis scales to the observed usage instead of flattening against 0–100%', () => {
  assert.deepEqual(nicePercentScale([7.3]), { max: 10, ticks: [0, 2.5, 5, 7.5, 10] })
  assert.deepEqual(nicePercentScale([2.6]), { max: 4, ticks: [0, 1, 2, 3, 4] })
  assert.deepEqual(nicePercentScale([0]), { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] })
  assert.deepEqual(nicePercentScale([82]), { max: 100, ticks: [0, 25, 50, 75, 100] })
})

test('metrics shows loading states instead of unavailable while the first reading is in flight', () => {
  const series: ResourceSeries = {
    samples: [],
    latest: undefined,
    isFetching: true,
    error: null,
    refresh: () => {},
  }
  const html = render(series)
  assert.match(html, /Loading metrics…/)
  assert.match(html, /aria-label="Loading cpu usage"/)
  assert.match(html, /aria-label="Loading memory usage"/)
  assert.equal((html.match(/aria-label="Loading cpu usage"/g) ?? []).length, 1)
  assert.equal((html.match(/Loading CPU usage…/g) ?? []).length, 1)
  assert.equal((html.match(/Loading memory usage…/g) ?? []).length, 1)
  assert.doesNotMatch(html, /usage is unavailable/)
})

test('metrics keeps CPU in a waiting state until the runtime produces a rate', () => {
  const latest = sample({
    atMs: Date.now(),
    cpuPercent: null,
    unavailable: ['cpu.usedPct'],
  })
  const series: ResourceSeries = {
    samples: [{ ...latest, breakBefore: false }],
    latest,
    isFetching: false,
    error: null,
    refresh: () => {},
  }
  const html = render(series)
  assert.match(html, /aria-label="Loading cpu usage"/)
  assert.match(html, /CPU usage appears after the next update\./)
  assert.match(html, />25\.0%</)
  assert.doesNotMatch(html, /usage is unavailable/)
})

test('metrics renders values and summary once readings arrive', () => {
  const first = sample({ atMs: Date.now() - 5_000, cpuPercent: 10, memPercent: 20 })
  const latest = sample({ atMs: Date.now(), cpuPercent: 30, memPercent: 40 })
  const series: ResourceSeries = {
    samples: [
      { ...first, breakBefore: false },
      { ...latest, breakBefore: false },
    ],
    latest,
    isFetching: false,
    error: null,
    refresh: () => {},
  }
  const html = render(series)
  assert.match(html, />30\.0%</)
  assert.match(html, />40\.0%</)
  assert.match(html, /Average/)
  assert.match(html, /Peak/)
  assert.match(html, /History from this visit/)
})

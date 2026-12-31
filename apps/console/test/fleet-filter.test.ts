import type { SandboxDto } from '@corevelos/contract'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { FleetFilterPanel, FleetFilters } from '@corevelos/console-core/features/sandboxes/fleet-filters'
import { buildFleetQuery, describeLabelEntry, describeLabelFilter, matchesSandbox, parseLabelFilters, serializeLabelFilters } from '@corevelos/console-core/lib/fleet-filter'
import { ListSandboxesQuerySchema } from '@corevelos/contract'

/**
 * Which filters reach the service, and what the page-local one does to what returns.
 *
 * The distinction is the whole point of the fleet page: `state` and `label` narrow the
 * fleet, `q` narrows the page in hand. A change that quietly sent `q` upstream — or
 * quietly stopped sending `label` — would look identical on screen for a small fleet
 * and be wrong for a large one, which is exactly the kind of bug a test has to hold.
 */

/** Only the three fields the matcher reads; the rest of a real DTO is irrelevant here. */
function sandbox(fields: {
  sandboxId: string
  template: string
  metadata?: Record<string, string>
}): SandboxDto {
  return { metadata: {}, ...fields } as unknown as SandboxDto
}

const row = sandbox({
  sandboxId: 'sbx-9f3c2a',
  template: 'python-data-science',
  metadata: { env: 'ci', owner: 'Payments' },
})

test('the page filter searches id, template and both halves of metadata', () => {
  assert.equal(matchesSandbox(row, '9f3c'), true)
  assert.equal(matchesSandbox(row, 'data-science'), true)
  assert.equal(matchesSandbox(row, 'env'), true)
  assert.equal(matchesSandbox(row, 'payments'), true)
  assert.equal(matchesSandbox(row, 'redis'), false)
})

test('a malformed label pair is described rather than sent', () => {
  assert.equal(describeLabelFilter('env=ci,team=core'), undefined)
  assert.equal(describeLabelFilter(''), undefined)
  assert.equal(describeLabelFilter('env=ci,'), undefined)
  assert.match(describeLabelFilter('env') ?? '', /not a key=value pair/)
  assert.match(describeLabelFilter('env=ci,broken') ?? '', /broken/)
  assert.match(describeLabelFilter('=ci') ?? '', /not a key=value pair/)
})

test('an empty URL asks for the whole fleet at the served page size', () => {
  assert.deepEqual(buildFleetQuery({}), {})
})

test('state, label and cursor are the three that reach the service', () => {
  assert.deepEqual(
    buildFleetQuery({ state: 'paused', label: 'env=ci', cursor: 'tok_2', q: 'redis' }),
    { state: 'paused', metadata: 'env=ci', nextToken: 'tok_2' },
  )
})

test('a label that failed validation is dropped, and the rest of the query still goes', () => {
  assert.deepEqual(buildFleetQuery({ state: 'running', label: 'env' }, 'bad pair'), {
    state: 'running',
  })
})

test('the page-local filter never becomes a query parameter', () => {
  assert.deepEqual(buildFleetQuery({ q: 'sbx-9f3c2a' }), {})
})

test('the project filter reaches the service as projectId, alongside the rest', () => {
  assert.deepEqual(buildFleetQuery({ project: 'proj_abc' }), { projectId: 'proj_abc' })
  assert.deepEqual(
    buildFleetQuery({ state: 'running', label: 'env=ci', cursor: 'tok_3', project: 'proj_abc' }),
    { state: 'running', metadata: 'env=ci', nextToken: 'tok_3', projectId: 'proj_abc' },
  )
})

test('label chips retain API semantics for duplicate keys, equals signs and empty values', () => {
  const input = 'env=ci,token=a=b,env=prod,empty=,'
  const labels = parseLabelFilters(input)
  assert.deepEqual(labels, [['env', 'prod'], ['token', 'a=b'], ['empty', '']])
  const serialized = serializeLabelFilters(labels)
  assert.deepEqual(ListSandboxesQuerySchema.parse({ metadata: serialized }).metadata,
    ListSandboxesQuerySchema.parse({ metadata: input }).metadata)
  assert.deepEqual(parseLabelFilters(undefined), [])
  assert.equal(serializeLabelFilters([]), undefined)
})

test('structured label fields reject characters that would change the requested filters', () => {
  assert.match(describeLabelEntry('', 'ci') ?? '', /key/)
  assert.match(describeLabelEntry('  ', 'ci') ?? '', /key/)
  assert.match(describeLabelEntry('env,team', 'ci') ?? '', /commas/)
  assert.match(describeLabelEntry('env=ci', 'ci') ?? '', /equals/)
  assert.match(describeLabelEntry('env', 'ci,team=core') ?? '', /commas/)
  assert.equal(describeLabelEntry('token', 'a=b'), undefined)
  assert.equal(describeLabelEntry('empty', ''), undefined)
  assert.equal(describeLabelEntry('名前', '開発'), undefined)
})

test('removing one label preserves the remaining exact filters and removing the last clears metadata', () => {
  const labels = parseLabelFilters('env=ci,team=core')
  const remaining = serializeLabelFilters(labels.filter(([key]) => key !== 'env'))
  assert.deepEqual(buildFleetQuery({ label: remaining, project: 'proj_abc', state: 'paused' }), {
    metadata: 'team=core', projectId: 'proj_abc', state: 'paused',
  })
  assert.deepEqual(buildFleetQuery({ label: serializeLabelFilters([]) }), {})
})

test('label builder length validation agrees with the request contract', () => {
  const atLimit = `x=${'a'.repeat(2046)}`
  assert.equal(describeLabelFilter(atLimit), undefined)
  assert.equal(ListSandboxesQuerySchema.safeParse({ metadata: atLimit }).success, true)
  assert.match(describeLabelFilter(`${atLimit}a`) ?? '', /2,048/)
  assert.equal(ListSandboxesQuerySchema.safeParse({ metadata: `${atLimit}a` }).success, false)
})

test('machines toolbar uses a single row with no project menu and an icon-only filter trigger', () => {
  const html = renderToStaticMarkup(
    createElement(FleetFilters, {
      search: {},
      labelError: undefined,
      workspace: false,
      activity: createElement('span', null, '2 machines running'),
      onChange: () => {},
    }),
  )
  assert.match(html, /Search apps and machines/)
  assert.match(html, /This page/)
  assert.match(html, /2 machines running/)
  assert.match(html, /aria-label="Filter machines by status and labels"/)
  assert.doesNotMatch(html, /<select|Project scope|Machine status|Machine labels|Active filters|Filtered by/)
})

test('toolbar summary renders beside the actions instead of creating its own row', () => {
  const html = renderToStaticMarkup(
    createElement(FleetFilters, {
      search: {},
      labelError: undefined,
      workspace: true,
      activity: createElement('span', null, 'Refresh inventory'),
      summary: '1 item',
      onChange: () => {},
    }),
  )
  assert.match(html, /Search machines[\s\S]*<span class="text-xs text-text-faint tabular-nums">1 item<\/span>[\s\S]*Refresh inventory/)
})

test('active status and label filters surface a combined count on the icon trigger and removable chips', () => {
  const html = renderToStaticMarkup(
    createElement(FleetFilters, {
      search: { q: 'web', state: 'running', label: 'env=ci,team=core' },
      labelError: undefined,
      workspace: false,
      activity: createElement('span', null, '2 machines running'),
      onChange: () => {},
    }),
  )
  assert.match(html, /aria-label="Filter machines \(status Running, 2 labels\)"/)
  assert.match(html, />3<\/span>/)
  assert.match(html, />Search: web<\/span>/)
  assert.match(html, />Status: Running<\/span>/)
  assert.match(html, />env=ci<\/span>/)
  assert.match(html, />team=core<\/span>/)
  assert.match(html, /Clear all/)
})

test('merged filter panel combines machine status radios and label builder controls', () => {
  const html = renderToStaticMarkup(
    createElement(FleetFilterPanel, {
      idPrefix: 'fleet-test',
      state: 'paused',
      label: 'env=prod',
      labelError: undefined,
      onStateChange: () => {},
      onLabelsChange: () => {},
      onReset: () => {},
    }),
  )
  assert.match(html, />Machine status<\/legend>/)
  assert.match(html, />All statuses<\/span>/)
  assert.match(html, />Running<\/span>/)
  assert.match(html, /type="radio"[^>]*checked=""[^>]*value="paused"/)
  assert.match(html, />Unknown<\/span>/)
  assert.match(html, />Machine labels<\/span>/)
  assert.match(html, />env=prod<\/span>/)
  assert.match(html, /Add label/)
  assert.match(html, />Reset<\/button>/)
})

test('invalid label query surfaces error indicator on the icon button and alert inside the panel', () => {
  const toolbarHtml = renderToStaticMarkup(
    createElement(FleetFilters, {
      search: { label: 'broken' },
      labelError: 'Invalid label pair',
      workspace: true,
      activity: createElement('span', null, '0 machines running'),
      onChange: () => {},
    }),
  )
  assert.match(toolbarHtml, /Search machines/)
  assert.match(toolbarHtml, /aria-label="Filter machines \(invalid label filter\)"/)
  assert.match(toolbarHtml, />!<\/span>/)
  assert.match(toolbarHtml, /Invalid labels · not applied/)

  const panelHtml = renderToStaticMarkup(
    createElement(FleetFilterPanel, {
      idPrefix: 'fleet-err',
      state: undefined,
      label: 'broken',
      labelError: 'Invalid label pair',
      onStateChange: () => {},
      onLabelsChange: () => {},
      onReset: () => {},
    }),
  )
  assert.match(panelHtml, /role="alert">Invalid label pair/)
  assert.match(panelHtml, /Clear invalid labels/)
})

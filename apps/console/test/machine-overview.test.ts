import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { SandboxDetailDto } from '@corevelos/contract'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { hostingKeys } from '@corevelos/console-core/features/networking/api'
import { MachineOverview } from '@corevelos/console-core/features/sandboxes/machine-overview'

const sandbox: SandboxDetailDto = {
  sandboxId: 'sbx_storage',
  template: 'tpl-test',
  alias: 'Base',
  state: 'running',
  startedAt: '2026-12-31T00:00:00Z',
  timeoutSeconds: -1,
  metadata: {},
  cpuCount: 2,
  memoryMB: 4096,
  diskSizeMB: 20_480,
}

async function renderOverview(
  overrides: Partial<SandboxDetailDto> = {},
  seed?: (queryClient: QueryClient) => void,
): Promise<string> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed?.(queryClient)
  const root = createRootRoute({
    component: () =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, createElement(MachineOverview, { sandbox: { ...sandbox, ...overrides } })),
      ),
  })
  const routes = ['/machines', '/machines/$sandboxId', '/volumes', '/billing'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
    isServer: true,
  })
  await router.load()
  try {
    return renderToStaticMarkup(createElement(RouterProvider, { router }))
  } finally {
    queryClient.clear()
  }
}

test('Machine overview explains that the root disk is temporary and separate from persistent volumes', async () => {
  const html = await renderOverview()
  assert.match(html, />Storage</)
  // Root disk is named consistently in the stat card and the Storage breakdown.
  assert.equal((html.match(/>Root disk</g) ?? []).length, 2)
  assert.match(html, />20\.0[\s\u00a0]GiB</)
  assert.match(html, />Temporary</)
  assert.match(html, /Deleted when this machine is deleted\./)
  assert.doesNotMatch(html, /Included with this machine\./)
  assert.match(html, />Persistent volumes</)
  assert.match(html, />No persistent volumes attached\.</)
  assert.match(html, /Volumes persist independently of the root disk\. Add one when creating a machine\./)
  // The overview stays lean: no redundant page title or old ambiguous storage wording.
  assert.doesNotMatch(html, />Machine overview</)
  assert.match(html, />Runtime</)
  assert.match(html, />Template</)
  assert.match(html, />Base</)
  assert.match(html, /font-mono text-xs">tpl-test</)
  assert.match(html, /Copy template ID/)
  assert.match(html, />Expiry status</)
  assert.match(html, />No expiry</)
  assert.match(html, />App URL</)
  assert.match(html, />Network</)
  // Summary actions stay lean: Open terminal and All details; the full inspector lives behind it.
  assert.match(html, />All details</)
  assert.match(html, />Open terminal</)
  const terminalLink = html.match(/<a[^>]*href="[^"]*tab=terminal[^"]*"[^>]*>(?:(?!<\/a>).)*Open terminal/s)?.[0] ?? ''
  assert.ok(terminalLink, 'expected Open terminal to link to the terminal tab')
  for (const label of ['Preview', 'Metrics', 'SSH', 'Snapshots', 'Desktop'])
    assert.doesNotMatch(html, new RegExp(`>${label}<`))
  assert.doesNotMatch(html, />Writable disk</)
  assert.doesNotMatch(html, /writable disk is removed/i)
  assert.doesNotMatch(html, /Restart policies restart the whole VM/i)
})

test('Machine overview lists attached persistent volumes alongside the temporary root disk', async () => {
  const html = await renderOverview({
    volumeMounts: [{ name: 'app-data', path: '/data', readOnly: false }],
  })
  assert.match(html, />Temporary</)
  assert.match(html, />Persistent volumes</)
  assert.match(html, /app-data/)
  assert.match(html, /\/data/)
  assert.match(html, />Read \/ write</)
  assert.doesNotMatch(html, />No persistent volumes attached\.</)
  assert.match(html, /Volumes persist independently of the root disk\./)
  assert.doesNotMatch(html, /Add one when creating a machine\./)
})

test('Overview gives App URL and Network prominent actions with concise setup copy', async () => {
  const projectId = `proj_${'a'.repeat(32)}`
  const html = await renderOverview({ projectId }, (queryClient) => {
    queryClient.setQueryData([...hostingKeys.all, projectId, undefined, undefined, undefined], {
      services: [],
      sharedOutboundIpv4: null,
      customDomainsAvailable: false,
      publicTcpAvailable: false,
    })
  })
  assert.match(html, />App URL</)
  assert.match(html, /Expose a web app or API at a public URL\./)
  const createUrl = html.match(/<button[^>]*>Create app URL<\/button>/)?.[0] ?? ''
  assert.ok(createUrl, 'expected a Create app URL action')
  assert.match(createUrl, /bg-primary/)
  const configureNetwork = html.match(/<button[^>]*>Configure network<\/button>/)?.[0] ?? ''
  assert.ok(configureNetwork, 'expected a Configure network action')
  assert.match(configureNetwork, /bg-surface-hover/)
  assert.doesNotMatch(html, /Set up app access/)
  assert.doesNotMatch(html, /Give a web app or API running on this machine a URL/)
  assert.doesNotMatch(html, />Configure<\/button>/)
})

test('Overview shows timed lifecycle choices and auto-resume without reopening details', async () => {
  const html = await renderOverview({ timeoutSeconds: 1800, autoPause: false, autoResume: true })
  assert.match(html, /Timed session/)
  assert.match(html, /When time expires/)
  assert.match(html, />Delete machine</)
  assert.match(html, /Resume on access/)
  assert.match(html, />Enabled</)
})

test('Overview displays live scheduled, urgent, and expired deadline states', async () => {
  const scheduled = await renderOverview({
    timeoutSeconds: 3600,
    endAt: '2099-01-01T00:00:00.000Z',
    autoPause: true,
  })
  assert.match(scheduled, />Scheduled</)
  assert.match(scheduled, /Pauses at deadline/)
  assert.match(scheduled, /<time dateTime="2099-01-01T00:00:00.000Z">/)

  const expired = await renderOverview({
    timeoutSeconds: 3600,
    endAt: '2000-01-01T00:00:00.000Z',
    autoPause: false,
  })
  assert.match(expired, />Expired</)
  assert.match(expired, /Deadline passed/)
  assert.match(expired, /Deletes at deadline/)
})

test('Overview renders shaped loading rows for App URL and Network', async () => {
  const html = await renderOverview({ projectId: `proj_${'a'.repeat(32)}` })
  assert.match(html, /role="status"[^>]*aria-label="Loading app URLs"/)
  assert.match(html, /role="status"[^>]*aria-label="Loading network settings"/)
})

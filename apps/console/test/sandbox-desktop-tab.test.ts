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

import { DEFAULT_OSS_FEATURES, ConsoleProvider } from '@corevelos/console-core/runtime/console-context'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { isDesktopCuaSandbox } from '@corevelos/console-core/lib/templates'
import { SandboxDetailPage } from '@corevelos/console-core/pages/sandbox-detail-page'

function sandbox(alias: string | undefined, template = 'tpl-cua', sandboxId = 'sbx-cua') {
  return {
    sandboxId,
    template,
    ...(alias === undefined ? {} : { alias }),
    state: 'running' as const,
    metadata: {},
    startedAt: '2026-01-01T00:00:00.000Z',
  }
}

async function renderDetail(record: ReturnType<typeof sandbox>): Promise<string> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  })
  queryClient.setQueryData(queryKeys.sandboxes.detail(record.sandboxId), record as never)
  const root = createRootRoute()
  const routes = ['/machines', '/billing'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const detail = createRoute({
    getParentRoute: () => root,
    path: '/machines/$sandboxId',
    component: () =>
      createElement(SandboxDetailPage, {
        sandboxId: record.sandboxId,
        search: { tab: 'overview' } as never,
      }),
  })
  const router = createRouter({
    routeTree: root.addChildren([...routes, detail]),
    history: createMemoryHistory({ initialEntries: [`/machines/${record.sandboxId}?tab=overview`] }),
    isServer: true,
  })
  await router.load()
  const html = renderToStaticMarkup(
    createElement(
      ConsoleProvider,
      { value: { edition: 'oss', features: DEFAULT_OSS_FEATURES } },
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, createElement(RouterProvider, { router })),
      ),
    ),
  )
  queryClient.clear()
  return html
}

test('only the CUA desktop template alias is recognized', () => {
  assert.equal(isDesktopCuaSandbox({ template: 'tpl-other' }), false)
  assert.equal(isDesktopCuaSandbox({ template: 'corevelos-base', alias: 'corevelos-base' }), false)
  assert.equal(isDesktopCuaSandbox({ template: 'tpl-other', alias: 'desktop-cua' }), false)
  assert.equal(isDesktopCuaSandbox({ template: 'tpl-other', alias: 'Linux Desktop (Computer-Use)' }), false)
  assert.equal(isDesktopCuaSandbox({ template: 'tpl-other', alias: 'corevelos-desktop-cua' }), true)
  assert.equal(isDesktopCuaSandbox({ template: 'corevelos-desktop-cua' }), true)
  assert.equal(isDesktopCuaSandbox({ template: 'tpl-other', alias: '  Corevelos-Desktop-CUA  ' }), true)
})

test('Sandbox detail shows the Desktop tab only for the CUA desktop template', async () => {
  const cuaHtml = await renderDetail(sandbox('corevelos-desktop-cua'))
  assert.match(cuaHtml, /Desktop<\/button>/)

  const baseHtml = await renderDetail(sandbox('corevelos-base', 'tpl-base', 'sbx-base'))
  assert.doesNotMatch(baseHtml, /Desktop<\/button>/)
  assert.match(baseHtml, /Terminal/)
  // Template details belong to Overview, not the persistent workspace header.
  assert.doesNotMatch(baseHtml, /tpl-base/)
})

test('Sandbox detail orders the workspace tabs with Overview and Terminal first', async () => {
  const html = await renderDetail(sandbox('corevelos-base', 'tpl-base', 'sbx-base'))
  const labels = [...html.matchAll(/<button[^>]*role="tab"[^>]*>.*?<\/button>/gs)].map((match) =>
    match[0].replace(/<[^>]*>/g, '').trim(),
  )
  assert.deepEqual(labels.slice(0, 8), [
    'Overview',
    'Terminal',
    'Files',
    'Snapshots',
    'Metrics',
    'Preview',
    'SSH',
    'Run code',
  ])
})

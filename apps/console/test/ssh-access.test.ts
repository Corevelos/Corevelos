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
import { WorkspaceSearchSchema } from '@corevelos/console-core/lib/core-url-state'
import { SandboxDetailPage } from '@corevelos/console-core/pages/sandbox-detail-page'

test('sandbox SSH tab is addressable and renders the SSH access panel with gateway data', async () => {
  assert.equal(WorkspaceSearchSchema.parse({ tab: 'ssh' }).tab, 'ssh')

  const sandboxId = 'sbx_ssh_ui'
  const now = '2026-12-26T00:00:00.000Z'
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  })
  queryClient.setQueryData(queryKeys.sandboxes.detail(sandboxId), {
    sandboxId,
    template: 'corevelos-ssh',
    state: 'running',
    metadata: {},
    startedAt: now,
  } as never)
  queryClient.setQueryData(queryKeys.sandboxes.sshTokens(sandboxId), {
    gateway: { host: 'ssh.example.test', port: 2222 },
    items: [
      {
        id: 'sshtok_ui',
        sandboxId,
        label: 'laptop',
        createdAt: now,
        expiresAt: now,
        revokedAt: null,
        lastUsedAt: null,
        active: true,
      },
    ],
  } as never)
  queryClient.setQueryData(queryKeys.sandboxes.sshKeys(sandboxId), {
    gateway: { host: 'ssh.example.test', port: 2222 },
    items: [
      {
        id: 'sshkey_ui',
        sandboxId,
        label: 'workstation',
        createdAt: now,
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: null,
        active: true,
        fingerprint: 'SHA256:test-ui-fingerprint',
      },
    ],
  } as never)

  const root = createRootRoute()
  const routes = ['/machines', '/billing'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const detail = createRoute({
    getParentRoute: () => root,
    path: '/machines/$sandboxId',
    component: () =>
      createElement(SandboxDetailPage, {
        sandboxId,
        search: { tab: 'ssh' } as never,
      }),
  })
  const router = createRouter({
    routeTree: root.addChildren([...routes, detail]),
    history: createMemoryHistory({ initialEntries: [`/machines/${sandboxId}?tab=ssh`] }),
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

  assert.match(html, /SSH<\/button>/)
  assert.match(html, /SSH through the Corevelos gateway/)
  assert.match(html, /ssh\.example\.test:2222/)
  assert.match(html, /SSH tokens/)
  assert.match(html, /laptop/)
  assert.match(html, /SHA256:test-ui-fingerprint/)
  assert.match(html, /Mint token/)
  assert.match(html, /Authorize key/)
})

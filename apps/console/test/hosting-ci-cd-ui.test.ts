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
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { HostedServiceSchema } from '@corevelos/contract'
import { DeployApplicationView } from '@corevelos/console-core/features/networking/deploy-application-dialog'
import { DeployHookPanel } from '@corevelos/console-core/features/networking/deploy-hook-panel'
import { buildDeploySnippets } from '@corevelos/console-core/features/networking/deploy/deploy-code-panel'
import { ReleasesPanel } from '@corevelos/console-core/features/networking/releases-panel'
import { formatReleaseTrigger } from '@corevelos/console-core/lib/hosting-display'

const PROJECT = `proj_${'b'.repeat(32)}`
const SERVICE_ID = `svc_${'a'.repeat(32)}`

function serviceWithSource(overrides: {
  waitForCi?: boolean
  cancelInProgress?: boolean
  buildPaths?: string[]
  ignoredPaths?: string[]
} = {}) {
  return HostedServiceSchema.parse({
    id: SERVICE_ID,
    projectId: PROJECT,
    name: 'storefront',
    mode: 'https',
    port: 3000,
    endpoint: 'https://storefront.hosted.example',
    sandboxId: null,
    pendingSandboxId: null,
    createdAt: '2026-12-10T10:00:00Z',
    sourceConfig: {
      installationId: 42,
      repository: 'acme/storefront',
      branch: 'main',
      directory: null,
      builder: 'railpack',
      dockerfile: null,
      readinessPath: '/health',
      command: null,
      autoDeploy: true,
      prPreviews: true,
      waitForCi: overrides.waitForCi ?? true,
      cancelInProgress: overrides.cancelInProgress ?? true,
      buildPaths: overrides.buildPaths ?? ['apps/web/**'],
      ignoredPaths: overrides.ignoredPaths ?? ['docs/**'],
      updatedAt: '2026-12-10T10:00:00Z',
    },
  })
}

function render(node: ReactNode): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, {
    client: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  }, node))
}

test('ReleasesPanel shows wait-for-CI, cancel-in-progress and build path filter controls', () => {
  const service = serviceWithSource()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['hosting-releases', PROJECT, SERVICE_ID, undefined, undefined], {
    pages: [{ releases: [], nextCursor: null }],
    pageParams: [null],
  })
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ReleasesPanel, { service })))

  assert.match(html, /Wait for GitHub checks/)
  assert.match(html, /Cancel in-progress on push/)
  assert.match(html, /Build path filters/)
  assert.match(html, /aria-label="Included build path filters"/)
  assert.match(html, /aria-label="Ignored build path filters"/)
  assert.match(html, /value="apps\/web\/\*\*"/)
  assert.match(html, /value="docs\/\*\*"/)
  assert.match(html, /Save path filters/)
  assert.match(html, /aria-label="Wait for GitHub checks"/)
  assert.match(html, /aria-label="Cancel in-progress deploy on push"/)

  // The switches reflect the source flags rather than rendering as unchecked.
  const checkedSwitches = html.match(/data-state="checked"/g) ?? []
  assert.ok(checkedSwitches.length >= 4, `expected auto-deploy, PR previews, wait-for-CI and cancel-in-progress checked, got ${checkedSwitches.length}`)
})

test('ReleasesPanel keeps build filter inputs empty when the source has no filters', () => {
  const service = serviceWithSource({ waitForCi: false, cancelInProgress: false, buildPaths: [], ignoredPaths: [] })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['hosting-releases', PROJECT, SERVICE_ID, undefined, undefined], {
    pages: [{ releases: [], nextCursor: null }],
    pageParams: [null],
  })
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(ReleasesPanel, { service })))
  assert.doesNotMatch(html, /value="apps\/web\/\*\*"/)
  assert.match(html, /placeholder="apps\/web\/\*\*, packages\/shared\/\*\*"/)
})

test('DeployHookPanel renders loading, empty and active states without ever showing a stored URL', () => {
  const service = serviceWithSource()
  const key = ['hosting-deploy-hook', SERVICE_ID]

  const pendingHtml = render(createElement(DeployHookPanel, { service }))
  assert.match(pendingHtml, /CI\/CD deploy hook/)
  assert.match(pendingHtml, /Loading deploy hook/)

  const emptyClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  emptyClient.setQueryData(key, { hook: null })
  const emptyHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: emptyClient },
    createElement(DeployHookPanel, { service })))
  assert.match(emptyHtml, /No deploy hook yet/)
  assert.match(emptyHtml, /Create deploy hook/)

  const activeClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  activeClient.setQueryData(key, {
    hook: {
      serviceId: SERVICE_ID,
      createdAt: '2026-12-10T10:00:00.000Z',
      rotatedAt: null,
      lastUsedAt: '2026-12-10T11:00:00.000Z',
    },
  })
  const activeHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: activeClient },
    createElement(DeployHookPanel, { service })))
  assert.match(activeHtml, /Hook active/)
  assert.match(activeHtml, /Rotate URL/)
  assert.match(activeHtml, /Revoke/)
  assert.doesNotMatch(activeHtml, /Create deploy hook/)
})

test('deploy_hook is a first-class release trigger label', () => {
  assert.equal(formatReleaseTrigger('deploy_hook'), 'Deploy hook trigger')
  // Existing trigger phrasing is unchanged.
  assert.equal(formatReleaseTrigger('push'), 'Triggered by push')
  assert.equal(formatReleaseTrigger(undefined), 'Manual deployment')
})

async function renderWithRouter(node: () => ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const routes = ['/machines', '/templates', '/machines/$sandboxId'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
    isServer: true,
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

test('initial Deploy application dialog surfaces configured CI/CD automation and filters in the summary', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const html = await renderWithRouter(() =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(DeployApplicationView, {
        projectId: PROJECT,
        projectName: 'Core API',
        service: serviceWithSource(),
        imageAvailable: true,
        githubAvailable: true,
        githubAppAvailable: true,
        releaseTargetPortsAvailable: true,
        buildRegistryManaged: true,
        initialSource: { kind: 'github', repository: 'acme/storefront', branch: 'main', installationId: 42 },
        backLabel: 'Machines',
        onClose: () => {},
        onDeployed: () => {},
      }),
    ),
  )
  assert.match(html, /Wait for GitHub checks/)
  assert.match(html, /Cancel in-progress on push/)
  assert.match(html, /Build path filters/)
  assert.match(html, /PR previews/)
})

test('deploy code snippets serialize wait-for-CI, cancel-in-progress and path filters', () => {
  const snippets = buildDeploySnippets('https://api.example.test', {
    serviceId: SERVICE_ID,
    environment: [],
    release: {
      spec: { source: { kind: 'github', repository: 'acme/storefront', ref: 'main' } },
      autoDeploy: true,
      prPreviews: true,
      waitForCi: true,
      cancelInProgress: true,
      buildPaths: ['apps/web/**'],
      ignoredPaths: ['docs/**'],
    },
  })
  for (const body of [snippets.curl, snippets.json]) {
    assert.match(body, /"waitForCi": true/)
    assert.match(body, /"cancelInProgress": true/)
    assert.match(body, /"buildPaths": \[\s*"apps\/web\/\*\*"\s*\]/)
    assert.match(body, /"ignoredPaths": \[\s*"docs\/\*\*"\s*\]/)
  }
  const json = JSON.parse(snippets.json) as { release: Record<string, unknown> }
  assert.equal(json.release.waitForCi, true)
  assert.equal(json.release.cancelInProgress, true)
  assert.deepEqual(json.release.buildPaths, ['apps/web/**'])
  assert.deepEqual(json.release.ignoredPaths, ['docs/**'])
})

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

import { MANAGED_DATABASE_STATES, type ManagedDatabaseDetail } from '@corevelos/contract'
import { CORE_NAV, NAV } from '@corevelos/console-core/components/layout/nav'
import { databaseKeys } from '@corevelos/console-core/features/databases/api'
import {
  databaseStateMeta,
  formatComputeLabel,
  formatIdleDuration,
  formatStorageMib,
} from '@corevelos/console-core/features/databases/database-state'
import { pageTitle } from '@corevelos/console-core/lib/document-title'
import { DatabaseDetailPage } from '@corevelos/console-core/pages/database-detail-page'
import { DatabasesPage } from '@corevelos/console-core/pages/databases-page'

async function renderWithRouter(node: () => ReactNode, initialPath = '/databases'): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const routes = ['/databases', '/databases/$databaseId', '/machines'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    isServer: true,
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

const sampleDb: ManagedDatabaseDetail = {
  id: 'db_abc12345678901',
  subjectId: 'local',
  projectId: null,
  name: 'prod-app',
  slug: 'prod-app-abc123',
  engine: 'postgres',
  version: '17',
  state: 'running',
  sandboxId: 'sbx-pg-001',
  parentDatabaseId: null,
  branchName: null,
  databaseName: 'app',
  username: 'corevelos_admin',
  cpuMilli: 1000,
  memoryMib: 1024,
  storageMib: 4096,
  diskUsedMib: 128,
  autoPause: true,
  idleTimeoutSeconds: 300,
  coldArchiveAfterPauseSeconds: 1800,
  publicAccess: true,
  poolingEnabled: true,
  ipAllowlist: [],
  activeConnections: 2,
  lastActivityAt: '2026-12-13T08:00:00.000Z',
  lastWakeLatencyMs: 312,
  pausedAt: null,
  archivedAt: null,
  lastBackupAt: '2026-12-13T07:30:00.000Z',
  pitrEnabled: true,
  pitrEarliestAt: '2026-12-13T06:00:00.000Z',
  pitrLatestAt: '2026-12-13T07:30:00.000Z',
  connection: {
    host: 'prod-app-abc123.db.corevelos.com',
    poolerHost: 'prod-app-abc123-pooler.db.corevelos.com',
    port: 5432,
    database: 'app',
    username: 'corevelos_admin',
    sslMode: 'require',
    directUriMasked: 'postgresql://corevelos_admin:********@prod-app-abc123.db.corevelos.com:5432/app?sslmode=require',
    poolerUriMasked:
      'postgresql://corevelos_admin:********@prod-app-abc123-pooler.db.corevelos.com:5432/app?sslmode=require',
  },
  lastError: null,
  createdAt: '2026-12-13T06:00:00.000Z',
  updatedAt: '2026-12-13T08:00:00.000Z',
  branchCount: 1,
  backupConfigured: true,
}

test('Databases navigation, page titles, and state metadata cover every database state', () => {
  assert.ok(CORE_NAV.some((item) => item.to === '/databases' && item.label === 'Databases'))
  assert.ok(NAV.some((item) => item.to === '/databases' && item.label === 'Databases'))
  assert.equal(pageTitle('/databases'), 'Databases')
  assert.ok(pageTitle('/databases/db_abc12345678901').startsWith('db_abc123456'))

  for (const state of MANAGED_DATABASE_STATES) {
    const meta = databaseStateMeta(state)
    assert.ok(meta.label.length > 0)
    assert.ok(meta.hint.length > 0)
  }

  assert.equal(formatComputeLabel(1000, 1024), '1 vCPU · 1 GiB')
  assert.equal(formatStorageMib(4096), '4 GiB')
  assert.equal(formatIdleDuration(300), '5m')
  assert.equal(formatIdleDuration(0), 'Off')
})

test('DatabasesPage renders fleet table with auto-pause metadata and Studio actions', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData([...databaseKeys.list(undefined), null, null], {
      databases: [sampleDb],
      policy: null,
      backupConfigured: true,
      proxyConfigured: true,
    })
    const html = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(DatabasesPage)),
    )
    assert.ok(html.includes('Databases'))
    assert.ok(html.includes('prod-app'))
    assert.ok(html.includes('PG 17'))
    assert.ok(html.includes('Running'))
    assert.ok(html.includes('Idle 5m'))
    assert.ok(html.includes('Studio'))
    assert.ok(!html.includes('surface-raised'))
  } finally {
    queryClient.clear()
  }
})

test('DatabaseDetailPage renders all Studio tabs, metrics, and masked connection strings', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData([...databaseKeys.detail(sampleDb.id), null, null], sampleDb)
    const html = await renderWithRouter(
      () =>
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DatabaseDetailPage, { databaseId: sampleDb.id, tab: 'overview' }),
        ),
      `/databases/${sampleDb.id}`,
    )
    for (const expected of [
      'prod-app',
      'PostgreSQL 17',
      'Overview',
      'Table Explorer',
      'SQL Editor',
      'Branches (1)',
      'Backups &amp; PITR',
      'Extensions',
      'Settings',
      'Connect to PostgreSQL',
      'prod-app-abc123-pooler.db.corevelos.com',
      'Last wake: 312 ms',
    ]) {
      assert.ok(html.includes(expected), `Expected Studio UI to contain: ${expected}`)
    }
  } finally {
    queryClient.clear()
  }
})

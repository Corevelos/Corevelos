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

import {
  CreateDatabaseBodySchema,
  DatabaseNameSchema,
  MANAGED_DATABASE_STATES,
  type DatabasePolicySummary,
  type ManagedDatabaseDetail,
} from '@corevelos/contract'
import { CORE_NAV, NAV } from '@corevelos/console-core/components/layout/nav'
import { databaseKeys } from '@corevelos/console-core/features/databases/api'
import { CreateDatabaseView } from '@corevelos/console-core/features/databases/create-database-dialog'
import {
  buildConnectionSnippets,
  buildCreateDatabasePayload,
  buildDatabaseApiSnippets,
  evaluateDatabaseSizing,
  generateDatabaseName,
  parseCustomDatabaseStorageGbToMib,
  parseIpAllowlistDraft,
} from '@corevelos/console-core/features/databases/database-creation'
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
    const listBetaMatch = html.match(/<h1>Databases<\/h1><span class="([^"]+)">Beta<\/span>/)
    assert.ok(listBetaMatch, 'Expected plain Beta text beside Databases page heading')
    assert.doesNotMatch(listBetaMatch[1]!, /\bbg-/, 'Databases Beta label must not have a background')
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

    const detailBetaMatch = html.match(/PostgreSQL 17<\/span><span class="([^"]+)">Beta<\/span>/)
    assert.ok(detailBetaMatch, 'Expected plain Beta text in DatabaseDetailPage header')
    assert.doesNotMatch(detailBetaMatch[1]!, /\bbg-/, 'DatabaseDetailPage Beta label must not have a background')

    const settingsHtml = await renderWithRouter(
      () =>
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DatabaseDetailPage, { databaseId: sampleDb.id, tab: 'settings' }),
        ),
      `/databases/${sampleDb.id}`,
    )
    for (const expected of [
      'Compute &amp; storage',
      'Apply resize',
      'Scale-to-zero &amp; networking',
      'Danger Zone',
    ]) {
      assert.ok(settingsHtml.includes(expected), `Expected Settings tab to contain: ${expected}`)
    }
  } finally {
    queryClient.clear()
  }
})

test('Database creation helpers generate valid schemas, policy bounds, and connection snippets', () => {
  for (let i = 0; i < 10; i += 1) {
    const generated = generateDatabaseName()
    assert.ok(DatabaseNameSchema.safeParse(generated).success, `Invalid generated DB name: ${generated}`)
  }

  const trialPolicy: DatabasePolicySummary = {
    tierName: 'Free Trial',
    maxDatabases: 1,
    maxBranchesPerDatabase: 1,
    maxCpuMilli: 1000,
    maxMemoryMib: 2048,
    maxStorageMib: 4096,
    defaultIdlePauseSeconds: 300,
    maxIdlePauseSeconds: 300,
    allowDisableAutoPause: false,
    defaultColdArchiveSeconds: 600,
    allowPublicEndpoint: true,
    allowPointInTimeRecovery: true,
    allowBranching: true,
  }
  const sizing = evaluateDatabaseSizing(trialPolicy)
  assert.equal(sizing.S.supported, true)
  assert.equal(sizing.M.supported, false)
  assert.equal(sizing.XXL.supported, false)

  assert.equal(parseCustomDatabaseStorageGbToMib('10', 20_480), 10_240)
  assert.equal(parseCustomDatabaseStorageGbToMib('50', 20_480), undefined)
  assert.equal(parseIpAllowlistDraft('203.0.113.10/32, 198.51.100.0/24').error, undefined)
  assert.ok(parseIpAllowlistDraft('not-an-ip').error)

  const payload = buildCreateDatabasePayload({
    name: 'my-ai-db',
    projectId: 'proj_1',
    databaseName: 'app',
    username: 'corevelos_admin',
    cpuMilli: 2000,
    memoryMib: 4096,
    storageMib: 10240,
    autoPause: true,
    idleTimeoutSeconds: 300,
    coldArchiveAfterPauseSeconds: 1800,
    publicAccess: true,
    poolingEnabled: true,
    ipAllowlist: ['203.0.113.10/32'],
    extensions: ['vector', 'pg_trgm', 'not-allowed-ext'],
  })
  const parsed = CreateDatabaseBodySchema.safeParse(payload)
  assert.equal(parsed.success, true)
  assert.deepEqual(payload.extensions, ['vector', 'pg_trgm'])

  const apiSnippets = buildDatabaseApiSnippets('https://api.corevelos.com', payload)
  assert.ok(apiSnippets.curl.includes('/api/v1/databases'))
  assert.ok(apiSnippets.json.includes('"my-ai-db"'))

  const connSnippets = buildConnectionSnippets(sampleDb.connection, { pooled: true })
  assert.ok(connSnippets.uri.includes('-pooler.db.corevelos.com'))
  assert.ok(connSnippets.env.includes('DATABASE_URL='))
  assert.ok(connSnippets.env.includes('DIRECT_URL='))
  assert.ok(connSnippets.prisma.includes('directUrl'))
  assert.ok(connSnippets.python.includes('psycopg.connect'))
})

test('CreateDatabaseView renders guided full-page launchpad matching Create VM & Deploy App craft', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const html = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(CreateDatabaseView, {
          projectName: 'Production',
          backupConfigured: true,
          onClose: () => {},
          onOpenStudio: () => {},
        }),
      ),
    )
    for (const expected of [
      'Create a database',
      'Production',
      'What are you building?',
      'General app',
      'AI &amp; Vector',
      'Geospatial',
      'How much power does it need?',
      'Storage limit',
      'How should it scale when idle?',
      'Scale to zero',
      'How will apps connect?',
      'PgBouncer connection pooling',
      'Advanced settings',
      'What happens next',
      'Ready to create',
      'Create with the API',
      'Create database',
    ]) {
      assert.ok(html.includes(expected), `Expected CreateDatabaseView to contain: ${expected}`)
    }
    const createBetaMatch = html.match(/<h1>Create a database<\/h1><span class="([^"]+)">Beta<\/span>/)
    assert.ok(createBetaMatch, 'Expected plain Beta text beside Create a database heading')
    assert.doesNotMatch(createBetaMatch[1]!, /\bbg-/, 'CreateDatabaseView Beta label must not have a background')
    assert.ok(!html.includes('surface-raised'))
  } finally {
    queryClient.clear()
  }
})

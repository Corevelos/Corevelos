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

import { HostedReleaseSchema, HostedServiceSchema, SandboxSchema } from '@corevelos/contract'
import { LiveQuotaHeader } from '@corevelos/console-core/components/layout/live-quota-header'
import { Card } from '@corevelos/console-core/components/ui/card'
import { TableContainer } from '@corevelos/console-core/components/ui/table'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { databaseKeys } from '@corevelos/console-core/features/databases/api'
import { ApplicationWorkspace } from '@corevelos/console-core/features/networking/applications'
import { hostingKeys } from '@corevelos/console-core/features/networking/api'
import { EnvironmentPanel } from '@corevelos/console-core/features/networking/environment-panel'
import { ReleasesPanel, releaseStatusMeta } from '@corevelos/console-core/features/networking/releases-panel'
import { SnapshotsPanel } from '@corevelos/console-core/features/sandboxes/snapshots-panel'
import { ApiError, describeBillingNoticeText, describeError } from '@corevelos/console-core/lib/api/errors'
import { summarizeReleaseFailure } from '@corevelos/console-core/lib/hosting-display'
import { SettingsPage } from '@corevelos/console-core/features/settings/settings-page'
import { WorkspaceHeader } from '@corevelos/console-core/features/velos/workspace-header'
import { queryKeys } from '@corevelos/console-core/lib/api/core-keys'
import { resolveVisiblePageSizes } from '@corevelos/console-core/lib/machine-inventory'
import { DEFAULT_THEME, readStoredTheme, resolveTheme } from '@corevelos/console-core/lib/preferences'
import { DatabasesPage } from '@corevelos/console-core/pages/databases-page'
import { MachinesPage } from '@corevelos/console-core/pages/machines-page'
import { TemplatesPage } from '@corevelos/console-core/pages/templates-page'
import { WebhooksPage } from '@corevelos/console-core/pages/webhooks-page'
import { KeysPage } from '@corevelos/console-core/pages/keys-page'
import { SchedulesPage } from '@corevelos/console-core/pages/schedules-page'
import { VolumesPage } from '@corevelos/console-core/pages/volumes-page'
import { SnapshotsPage } from '@corevelos/console-core/pages/snapshots-page'

async function renderWithRouter(node: () => ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => node() })
  const routes = ['/machines', '/machines/$sandboxId', '/templates', '/databases', '/databases/$databaseId', '/volumes', '/snapshots', '/keys', '/webhooks', '/schedules', '/velos-ai', '/settings'].map(
    (path) => createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
    isServer: true,
  })
  await router.load()
  return renderToStaticMarkup(createElement(RouterProvider, { router }))
}

test('resolveVisiblePageSizes hides rows-per-page when all machines fit and only shows relevant steps', () => {
  // Small fleets on default page size -> completely hidden
  assert.deepEqual(
    resolveVisiblePageSizes({ entryCount: 0, pageSize: 50, hasNextPage: false, isPaged: false }),
    [],
  )
  assert.deepEqual(
    resolveVisiblePageSizes({ entryCount: 12, pageSize: 50, hasNextPage: false, isPaged: false }),
    [],
  )
  assert.deepEqual(
    resolveVisiblePageSizes({ entryCount: 50, pageSize: 50, hasNextPage: false, isPaged: false }),
    [],
  )

  // >50 machines (next page exists) with ~65 total -> show up to 100, not 200
  assert.deepEqual(
    resolveVisiblePageSizes({ entryCount: 50, pageSize: 50, hasNextPage: true, isPaged: false, totalHint: 65 }),
    [25, 50, 100],
  )

  // >100 machines -> include 200
  assert.deepEqual(
    resolveVisiblePageSizes({ entryCount: 50, pageSize: 50, hasNextPage: true, isPaged: false, totalHint: 140 }),
    [25, 50, 100, 200],
  )

  // User narrowed pageSize to 25 with 40 total -> show 25 and 50 only
  assert.deepEqual(
    resolveVisiblePageSizes({ entryCount: 25, pageSize: 25, hasNextPage: true, isPaged: false, totalHint: 40 }),
    [25, 50],
  )
})

test('Machines inventory keeps a border-only container and hides the Runs & Metadata switcher until a run_id group exists', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const viewer = { userId: null, organizationId: null, role: null }
  try {
    queryClient.setQueryData(queryKeys.sandboxes.listForViewer({ limit: 50 }, viewer), {
      sandboxes: [SandboxSchema.parse({
        sandboxId: 'sbx_run_gate',
        template: 'python',
        state: 'running',
        metadata: { name: 'vm-1' },
        startedAt: '2026-12-31T00:00:00Z',
      })],
    })

    const groupsKey = queryKeys.sandboxes.groups({ groupBy: 'run_id', limit: 1 })
    queryClient.setQueryData(groupsKey, {
      groupBy: 'run_id',
      observedAt: '2026-12-31T00:00:00Z',
      availableKeys: [],
      groups: [],
      totalSandboxes: 1,
    })

    const renderMachines = () => renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, createElement(MachinesPage, { search: {} })),
      ),
    )

    const withoutRuns = await renderMachines()
    assert.match(withoutRuns, /id="applications"[^>]*class="min-w-0 scroll-mt-4 overflow-hidden rounded-xl border border-border-subtle"/)
    assert.doesNotMatch(withoutRuns, /id="applications"[^>]*bg-secondary-bg/)
    assert.doesNotMatch(withoutRuns, /role="tablist"/)
    assert.doesNotMatch(withoutRuns, /Runs &amp; Metadata/)
    // The inventory count lives in the filter toolbar next to refresh, not in an empty header row.
    assert.match(withoutRuns, /<section id="applications"[^>]*><div class="shrink-0 border-b border-border-subtle">/)
    assert.match(withoutRuns, /Search apps and machines[\s\S]*<span class="text-xs text-text-faint tabular-nums">1 item<\/span>[\s\S]*aria-label="Refresh inventory"/)

    queryClient.setQueryData(groupsKey, {
      groupBy: 'run_id',
      observedAt: '2026-12-31T00:00:00Z',
      availableKeys: ['run_id'],
      groups: [{
        groupKey: 'run_id',
        groupValue: 'eval-1',
        running: 1,
        paused: 0,
        pausing: 0,
        total: 1,
        earliestStartedAt: '2026-12-31T00:00:00Z',
        elapsedSeconds: 5,
        estimatedCostMicros: 0,
        burnRateMicrosPerHour: 0,
        projectIds: [],
      }],
      totalSandboxes: 1,
    })

    const withRuns = await renderMachines()
    assert.match(withRuns, /role="tablist"/)
    assert.match(withRuns, /Runs &amp; Metadata/)
  } finally {
    queryClient.clear()
  }
})

test('LiveQuotaHeader never uses yellow/amber highlight even when at capacity', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData(queryKeys.sandboxes.summary, {
      running: 10,
      pausing: 0,
      paused: 2,
      maxActiveMachines: 10,
      maxPausedMachines: 20,
      allocatedCpuMilli: 10_000,
      allocatedMemoryMib: 20_480,
      burnRateMicrosPerHour: 0,
    })
    const html = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(LiveQuotaHeader)),
    )
    assert.match(html, /10<\/strong>/)
    assert.match(html, /\/ 10 running/)
    assert.doesNotMatch(html, /amber|yellow/)
  } finally {
    queryClient.clear()
  }
})

test('ApplicationWorkspace omits status next to the main title and shows the accurate status only inside the deployments list', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const projectId = `proj_${'a'.repeat(32)}`
  const serviceId = `svc_${'b'.repeat(32)}`
  const deployingRelease = HostedReleaseSchema.parse({
    id: '00000000-0000-4000-8000-000000000099',
    serviceId,
    status: 'deploying',
    buildPhase: 'build',
    spec: {
      source: { kind: 'github', repository: 'acme/web', ref: 'main' },
      readinessTimeoutSeconds: 60,
    },
    resolvedPort: 3000,
    rollbackFrom: null,
    recoveryFrom: null,
    sandboxId: null,
    failure: null,
    activatedAt: null,
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:10Z',
  })
  const service = HostedServiceSchema.parse({
    id: serviceId,
    projectId,
    name: 'acme-web',
    mode: 'https',
    port: 3000,
    endpoint: 'https://acme-web.example.com',
    sandboxId: null,
    pendingSandboxId: null,
    createdAt: '2026-12-10T10:00:00Z',
    latestDeployment: {
      id: deployingRelease.id,
      status: 'deploying',
      createdAt: deployingRelease.createdAt,
    },
    sourceConfig: {
      installationId: 42,
      repository: 'acme/web',
      branch: 'main',
      directory: null,
      builder: 'railpack',
      dockerfile: 'Dockerfile',
      readinessPath: '/health',
      command: null,
      autoDeploy: true,
      prPreviews: false,
      waitForCi: false,
      cancelInProgress: false,
      buildPaths: [],
      ignoredPaths: [],
      updatedAt: '2026-12-10T10:00:00Z',
    },
  })

  try {
    queryClient.setQueryData([...hostingKeys.all, 'service', serviceId, undefined, null, undefined], service)
    queryClient.setQueryData([...hostingKeys.all, projectId, null, null, null], {
      services: [service],
      customDomainsAvailable: false,
      publicTcpAvailable: false,
      managedReleasesAvailable: true,
      environmentAvailable: true,
      githubReleasesAvailable: true,
      imageReleasesAvailable: true,
      buildRegistryManaged: true,
    })
    queryClient.setQueryData(['hosting-releases', projectId, serviceId, undefined, undefined], {
      pageParams: [null],
      pages: [{ releases: [deployingRelease], nextCursor: null }],
    })

    const workspaceHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ApplicationWorkspace, { id: serviceId, search: { project: projectId, service: serviceId, section: 'deployments' } }),
      ),
    )
    const panelHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ReleasesPanel, { service, onNewDeployment: () => {} }),
      ),
    )

    // Header must not display a status badge next to the main app title.
    assert.match(workspaceHtml, /<h1[^>]*>acme-web<\/h1>/)
    assert.doesNotMatch(workspaceHtml, /\bDeploying\b/i)
    assert.doesNotMatch(workspaceHtml, /\bDeploy failed\b/i)
    assert.doesNotMatch(workspaceHtml, />Open application</)

    // Status lives inside the Deployments container on the left side of owner/repo.
    assert.match(panelHtml, />Building<\/span><\/span><span[^>]*>acme\/web<\/span>/)
    assert.doesNotMatch(panelHtml, /\bDeploying\b/i)

    // Verify all release status mappings are accurate.
    assert.deepEqual(releaseStatusMeta({ status: 'queued' }), { label: 'Queued', tone: 'info' })
    assert.deepEqual(releaseStatusMeta({ status: 'deploying' }), { label: 'Deploying', tone: 'info' })
    assert.deepEqual(releaseStatusMeta({ status: 'deploying', buildPhase: 'checkout' }), { label: 'Checking out', tone: 'info' })
    assert.deepEqual(releaseStatusMeta({ status: 'deploying', buildPhase: 'build' }), { label: 'Building', tone: 'info' })
    assert.deepEqual(releaseStatusMeta({ status: 'deploying', buildPhase: 'publish' }), { label: 'Publishing', tone: 'info' })
    assert.deepEqual(releaseStatusMeta({ status: 'deploying', buildPhase: 'complete' }), { label: 'Starting runtime', tone: 'info' })
    assert.deepEqual(releaseStatusMeta({ status: 'deploying', buildPhase: 'failed' }), { label: 'Failed', tone: 'error' })
    assert.deepEqual(releaseStatusMeta({ status: 'active' }), { label: 'Active', tone: 'running' })
    assert.deepEqual(releaseStatusMeta({ status: 'failed' }), { label: 'Failed', tone: 'error' })
    assert.deepEqual(releaseStatusMeta({ status: 'cancelled' }), { label: 'Cancelled', tone: 'outline' })
    assert.deepEqual(releaseStatusMeta({ status: 'retired' }), { label: 'Previous', tone: 'neutral' })
  } finally {
    queryClient.clear()
  }
})

test('Shared containers and resource pages use brand dark secondary-bg instead of grey surface-raised', async () => {
  const cardHtml = renderToStaticMarkup(createElement(Card, null, 'body'))
  const tableHtml = renderToStaticMarkup(createElement(TableContainer, null, 'rows'))
  assert.match(cardHtml, /bg-secondary-bg/)
  assert.doesNotMatch(cardHtml, /bg-surface-raised/)
  assert.match(tableHtml, /bg-secondary-bg/)
  assert.doesNotMatch(tableHtml, /bg-surface-raised/)

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData(queryKeys.webhooks.listAll, { webhooks: [] })
    queryClient.setQueryData(queryKeys.keys.listAll, { keys: [] })
    queryClient.setQueryData(queryKeys.schedules.listAll, { schedules: [] })
    queryClient.setQueryData(queryKeys.volumes.listAll, { volumes: [] })
    queryClient.setQueryData(queryKeys.snapshots.list({}), {
      pageParams: [undefined],
      pages: [{ snapshots: [], nextToken: undefined }],
    })

    const webhooksHtml = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(WebhooksPage, {})),
    )
    const keysHtml = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(KeysPage, { search: { history: false } })),
    )
    const schedulesHtml = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(SchedulesPage, {})),
    )
    const volumesHtml = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(VolumesPage, {})),
    )
    const snapshotsHtml = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(SnapshotsPage, {})),
    )

    for (const [name, html] of [
      ['WebhooksPage', webhooksHtml],
      ['KeysPage', keysHtml],
      ['SchedulesPage', schedulesHtml],
      ['VolumesPage', volumesHtml],
      ['SnapshotsPage', snapshotsHtml],
    ] as const) {
      assert.match(html, /bg-secondary-bg/, `${name} should use bg-secondary-bg`)
      assert.doesNotMatch(html, /bg-surface-raised/, `${name} must not use grey bg-surface-raised`)
      assert.equal((html.match(/<dt\b/g) ?? []).length, 3, `${name} should render 3 structured capability highlights`)
    }
  } finally {
    queryClient.clear()
  }
})

test('Theme defaults to dark on all systems regardless of OS light mode, and Beta labels have no background', async () => {
  assert.equal(DEFAULT_THEME, 'dark')
  assert.equal(readStoredTheme({ getItem: () => null }), 'dark')
  assert.equal(readStoredTheme({ getItem: () => 'invalid' }), 'dark')
  assert.equal(
    readStoredTheme({
      getItem: () => {
        throw new Error('storage disabled')
      },
    }),
    'dark',
  )
  assert.equal(readStoredTheme({ getItem: () => 'light' }), 'light')
  assert.equal(readStoredTheme({ getItem: () => 'system' }), 'system')

  // Simulate an OS configured in light mode: default theme must still resolve to dark.
  const originalMatchMedia = globalThis.matchMedia
  globalThis.matchMedia = ((query: string) =>
    ({
      matches: query === '(prefers-color-scheme: light)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList)
  try {
    assert.equal(resolveTheme(readStoredTheme({ getItem: () => null })), 'dark')
    assert.equal(resolveTheme('system'), 'light')
    assert.equal(resolveTheme('light'), 'light')
  } finally {
    globalThis.matchMedia = originalMatchMedia
  }

  // Settings Light theme toggle includes plain "Beta" text without any bg-* utility.
  const settingsHtml = await renderWithRouter(() =>
    createElement(SettingsPage, { section: 'preferences' }),
  )
  const lightBetaMatch = settingsHtml.match(/<span>Light<\/span><span class="([^"]+)">Beta<\/span>/)
  assert.ok(lightBetaMatch, 'Expected plain Beta text next to Light theme toggle')
  assert.doesNotMatch(lightBetaMatch[1]!, /\bbg-/, 'Settings Light Beta label must not have a background')

  // Velos Agent workspace header/navbar includes plain "Beta" text without any bg-* utility.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const velosHeaderHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          TooltipProvider,
          null,
          createElement(WorkspaceHeader, { conversationId: null, onSelect: () => {} }),
        ),
      ),
    )
    const velosBetaMatch = velosHeaderHtml.match(
      /<h1[^>]*>Velos Agent<\/h1><span class="([^"]+)">Beta<\/span>/,
    )
    assert.ok(velosBetaMatch, 'Expected plain Beta text beside Velos Agent h1 in workspace header')
    assert.doesNotMatch(velosBetaMatch[1]!, /\bbg-/, 'Velos Agent Beta label must not have a background')
  } finally {
    queryClient.clear()
  }
})

test('Free Trial cleanup, deadline, and disk-cap messages render calm guidance and distinct badges', () => {
  const deadline = summarizeReleaseFailure('The free app reached its runtime deadline.')
  assert.equal(deadline.tone, 'warn')
  assert.equal(deadline.badgeLabel, 'Expired')
  assert.equal(deadline.showBillingCta, true)
  assert.match(deadline.headline, /Free Trial runtime window ended/i)
  assert.match(deadline.guidance ?? '', /1 hour/i)

  const trialEnd = summarizeReleaseFailure('The deployment was stopped because the free trial expired.')
  assert.equal(trialEnd.tone, 'warn')
  assert.equal(trialEnd.badgeLabel, 'Trial ended')
  assert.equal(trialEnd.showBillingCta, true)

  const imgExpired = summarizeReleaseFailure('This release image has expired. Build the source again to deploy it.')
  assert.equal(imgExpired.tone, 'warn')
  assert.equal(imgExpired.badgeLabel, 'Image expired')
  assert.equal(imgExpired.showBillingCta, false)

  assert.deepEqual(
    releaseStatusMeta({ status: 'retired', failure: 'The free app reached its runtime deadline.' }),
    { label: 'Expired', tone: 'paused' },
  )
  assert.deepEqual(
    releaseStatusMeta({ status: 'retired', failure: null }),
    { label: 'Previous', tone: 'neutral' },
  )

  const rootfsErr = describeError(
    new ApiError({
      status: 402,
      code: 'payment_required',
      message: 'Requested disk size (20 GiB) exceeds your Free Trial tier limit (10 GiB).',
      details: { entitlement: 'maxRootfsSize', tierId: 'trial' },
    }),
  )
  assert.match(rootfsErr.title, /10 GiB/)
  assert.match(rootfsErr.hint ?? '', /smaller machine disk size/i)

  const pauseLockedErr = describeError(
    new ApiError({
      status: 402,
      code: 'payment_required',
      message: 'Workspace is pause-locked.',
      details: { enforcementState: 'pause_locked' },
    }),
  )
  assert.match(pauseLockedErr.title, /pause-locked/i)
  assert.match(pauseLockedErr.hint ?? '', /grace window/i)

  const pausedCapErr = describeError(
    new ApiError({
      status: 429,
      code: 'quota_exceeded',
      message: 'Your Free Trial tier allows up to 2 paused workspaces.',
      details: { entitlement: 'maxPausedMachines' },
    }),
  )
  assert.match(pausedCapErr.hint ?? '', /automatic cleanup/i)
  assert.equal(pausedCapErr.tone, 'neutral')
  assert.equal(pausedCapErr.billingAction, true)

  const trialExpiredErr = describeError(
    new ApiError({
      status: 402,
      code: 'payment_required',
      message: 'Free trial ended. Add credits in Billing to continue.',
      details: { reason: 'trial_expired', trialExpired: true, enforcementState: 'pause_locked' },
    }),
  )
  assert.equal(trialExpiredErr.title, 'Free trial ended')
  assert.equal(trialExpiredErr.tone, 'neutral')
  assert.equal(trialExpiredErr.billingAction, true)

  const adminHoldErr = describeError(
    new ApiError({
      status: 402,
      code: 'payment_required',
      message: 'Workspace restricted.',
      details: { enforcementState: 'suspended', enforcementSource: 'admin' },
    }),
  )
  assert.equal(adminHoldErr.title, 'Workspace restricted')
  assert.equal(adminHoldErr.tone, 'warn')
  assert.equal(adminHoldErr.billingAction, undefined)

  const velosTrialText = describeBillingNoticeText('Your 14-day Free Trial has expired. Purchase a credit pack to continue.')
  assert.equal(velosTrialText?.title, 'Free trial ended')
  assert.equal(velosTrialText?.tone, 'neutral')
  assert.equal(velosTrialText?.billingAction, true)
})

test('All sidebar pages match /machines PageHeader text-xl heading size and avoid duplicate create CTAs when empty', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    queryClient.setQueryData([...databaseKeys.list(undefined), null, null], {
      databases: [],
      policy: null,
      backupConfigured: true,
      proxyConfigured: true,
    })
    queryClient.setQueryData(queryKeys.templates.list({ kind: 'template', source: 'all' }), {
      templates: [],
    })
    queryClient.setQueryData(['hosted-catalog'], [])
    queryClient.setQueryData(queryKeys.volumes.listAll, { volumes: [] })
    queryClient.setQueryData(queryKeys.snapshots.list({}), {
      pageParams: [undefined],
      pages: [{ snapshots: [], nextToken: undefined }],
    })
    queryClient.setQueryData(queryKeys.keys.listAll, { keys: [] })
    queryClient.setQueryData(queryKeys.webhooks.listAll, { webhooks: [] })
    queryClient.setQueryData(queryKeys.schedules.listAll, { schedules: [] })

    const pages: readonly { name: string; title: string; html: string; createPattern?: RegExp; forbidden?: RegExp }[] = [
      {
        name: 'MachinesPage',
        title: 'VMs',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(MachinesPage, { search: {} })),
        ),
      },
      {
        name: 'TemplatesPage',
        title: 'Templates',
        html: await renderWithRouter(() =>
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(TemplatesPage, { search: { type: 'images', source: 'all', kind: 'template' } }),
          ),
        ),
        createPattern: /Build image/g,
        forbidden: /Build an image/,
      },
      {
        name: 'DatabasesPage',
        title: 'Databases',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(DatabasesPage)),
        ),
        createPattern: /New database/g,
        forbidden: /Create database/,
      },
      {
        name: 'VolumesPage',
        title: 'Volumes',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(VolumesPage, {})),
        ),
        createPattern: /New volume/g,
      },
      {
        name: 'SnapshotsPage',
        title: 'Snapshots',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(SnapshotsPage, {})),
        ),
      },
      {
        name: 'KeysPage',
        title: 'API keys',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(KeysPage, { search: { history: false } })),
        ),
        createPattern: /New key/g,
      },
      {
        name: 'WebhooksPage',
        title: 'Webhooks',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(WebhooksPage, {})),
        ),
        createPattern: /New webhook/g,
      },
      {
        name: 'SchedulesPage',
        title: 'Schedules',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(SchedulesPage, {})),
        ),
        createPattern: /New schedule/g,
      },
      {
        name: 'WorkspaceHeader (Velos Agent)',
        title: 'Velos Agent',
        html: renderToStaticMarkup(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(TooltipProvider, null, createElement(WorkspaceHeader, { conversationId: null, onSelect: () => {} })),
          ),
        ),
      },
      {
        name: 'SettingsPage',
        title: 'Settings',
        html: await renderWithRouter(() =>
          createElement(QueryClientProvider, { client: queryClient }, createElement(SettingsPage, { section: 'account' })),
        ),
      },
    ]

    for (const page of pages) {
      const headerMatch = page.html.match(/<header\b[^>]*class="([^"]+)"[^>]*>[\s\S]*?<\/header>/)
      assert.ok(headerMatch, `${page.name} must render a PageHeader <header>`)
      assert.match(headerMatch[1]!, /\[(?:&|&amp;)_h1\]:text-xl/, `${page.name} header must apply PageHeader [&_h1]:text-xl`)
      const h1Match = headerMatch[0].match(/<h1\b([^>]*)>([^<]+)<\/h1>/)
      assert.ok(h1Match, `${page.name} header must render an <h1>`)
      assert.equal(h1Match[2], page.title, `${page.name} <h1> text mismatch`)
      assert.doesNotMatch(h1Match[1]!, /\btext-(?:xs|sm|base|lg|2xl|3xl)\b/, `${page.name} <h1> must not override PageHeader text-xl`)
      if (page.createPattern) {
        assert.equal(
          (page.html.match(page.createPattern) ?? []).length,
          1,
          `${page.name} must render exactly one create CTA when empty`,
        )
      }
      if (page.forbidden) {
        assert.doesNotMatch(page.html, page.forbidden, `${page.name} must not render a duplicate empty-state CTA`)
      }
    }
    assert.match(pages[0]!.html, /Virtual machines can run AI agents and host apps\./)

    // Inner panels also avoid duplicate empty-state create/deploy/snapshot buttons.
    const sandbox = SandboxSchema.parse({
      sandboxId: 'sbx_test123',
      template: 'base',
      state: 'running',
      startedAt: '2026-12-10T10:00:00Z',
      endAt: '2026-12-10T11:00:00Z',
      cpuCount: 1,
      memoryMB: 1024,
      metadata: {},
    })
    queryClient.setQueryData(queryKeys.snapshots.list({ sandboxId: sandbox.sandboxId }), {
      pageParams: [undefined],
      pages: [{ snapshots: [], nextToken: undefined }],
    })
    const snapshotsPanelHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TooltipProvider, null, createElement(SnapshotsPanel, { sandbox })),
      ),
    )
    assert.equal((snapshotsPanelHtml.match(/Take snapshot<\/button>/g) ?? []).length, 1)
    assert.doesNotMatch(snapshotsPanelHtml, /Take the first snapshot/)

    const service = HostedServiceSchema.parse({
      id: `svc_${'c'.repeat(32)}`,
      projectId: `proj_${'d'.repeat(32)}`,
      name: 'demo-api',
      mode: 'https',
      port: 3000,
      endpoint: 'https://demo-api.example.com',
      sandboxId: null,
      pendingSandboxId: null,
      createdAt: '2026-12-10T10:00:00Z',
    })
    queryClient.setQueryData(['hosting-environment', service.projectId, service.id, undefined, null, undefined], {
      canManage: true,
      activeReleaseId: null,
      activeRevision: null,
      draftRevision: null,
      latestRevoked: false,
      entries: [],
    })
    const envPanelHtml = await renderWithRouter(() =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(EnvironmentPanel, { service })),
    )
    assert.equal((envPanelHtml.match(/Add variable<\/button>/g) ?? []).length, 1)

    queryClient.setQueryData(['hosting-releases', service.projectId, service.id, undefined, undefined], {
      pageParams: [null],
      pages: [{ releases: [], nextCursor: null }],
    })
    const releasesPanelHtml = await renderWithRouter(() =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ReleasesPanel, { service, onNewDeployment: () => {} }),
      ),
    )
    assert.equal((releasesPanelHtml.match(/New deployment<\/button>/g) ?? []).length, 1)
    assert.doesNotMatch(releasesPanelHtml, /Deploy now/)
  } finally {
    queryClient.clear()
  }
})

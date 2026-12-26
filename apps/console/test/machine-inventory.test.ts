import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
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

import { HostedServiceSchema, type HostedService, type SandboxDto } from '@corevelos/contract'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { FleetTable } from '@corevelos/console-core/features/sandboxes/fleet-table'
import { FleetSearchSchema, type FleetSearch } from '@corevelos/console-core/lib/core-url-state'
import {
  buildMachineInventory,
  type InventoryEntry,
  type MachineAppRole,
} from '@corevelos/console-core/lib/machine-inventory'

const projectId = `proj_${'a'.repeat(32)}`

function app(
  serial: number,
  overrides: Partial<{
    name: string
    endpoint: string | null
    port: number | null
    mode: 'https' | 'private' | 'tcp' | 'worker'
    sandboxId: string | null
    pendingSandboxId: string | null
    createdAt: string
  }> = {},
): HostedService {
  const hex = serial.toString(16).padStart(32, '0')
  return HostedServiceSchema.parse({
    id: `svc_${hex}`,
    projectId,
    name: `api-${serial}`,
    mode: 'https',
    port: 8080,
    endpoint: `https://app-${serial}.example.com`,
    sandboxId: null,
    pendingSandboxId: null,
    createdAt: '2026-12-01T00:00:00Z',
    ...overrides,
  })
}

function machine(
  sandboxId: string,
  name: string,
  startedAt = '2026-11-25T00:00:00Z',
): SandboxDto {
  return {
    sandboxId,
    metadata: { name },
    template: 'python',
    startedAt,
    state: 'running',
  }
}

function attachment(appRecord: HostedService, role: MachineAppRole) {
  return { app: appRecord, role }
}

describe('buildMachineInventory machine-first grouping', () => {
  it('nests multiple apps under each machine and shows an app under both its current and pending machines', () => {
    const current = machine('machine-a', 'Current runtime', '2026-11-26T00:00:00Z')
    const pending = machine('machine-b', 'Replacement runtime', '2026-11-27T00:00:00Z')
    const standalone = machine('machine-c', 'Operations', '2026-11-25T00:00:00Z')
    const shared = app(1, { name: 'shared-app', sandboxId: current.sandboxId, pendingSandboxId: pending.sandboxId })
    const currentOnly = app(2, { name: 'current-only', sandboxId: current.sandboxId })
    const pendingOnly = app(3, { name: 'pending-only', sandboxId: pending.sandboxId })

    const entries = buildMachineInventory({
      apps: [shared, currentOnly, pendingOnly],
      machines: [current, pending, standalone],
      filterMachines: false,
    })

    assert.deepEqual(entries, [
      {
        kind: 'machine',
        id: pending.sandboxId,
        machine: pending,
        apps: [attachment(shared, 'pending'), attachment(pendingOnly, 'current')],
        expandForSearch: false,
      },
      {
        kind: 'machine',
        id: current.sandboxId,
        machine: current,
        apps: [attachment(shared, 'current'), attachment(currentOnly, 'current')],
        expandForSearch: false,
      },
      {
        kind: 'machine',
        id: standalone.sandboxId,
        machine: standalone,
        apps: [],
        expandForSearch: false,
      },
    ])
  })

  it('deduplicates the same current and pending machine and drops fully blank references', () => {
    const current = machine('machine-a', 'Current runtime')
    const same = app(1, { sandboxId: current.sandboxId, pendingSandboxId: current.sandboxId })
    const entries = buildMachineInventory({
      apps: [same],
      machines: [current],
      filterMachines: false,
    })
    assert.deepEqual(entries, [{
      kind: 'machine',
      id: current.sandboxId,
      machine: current,
      apps: [attachment(same, 'current')],
      expandForSearch: false,
    }])
  })

  it('matches machine searches against the machine row while app-only matches auto-expand and filter the child rows', () => {
    const payments = machine('machine-payments', 'Payments box', '2026-11-26T00:00:00Z')
    const spare = machine('machine-spare', 'Spare box', '2026-11-27T00:00:00Z')
    const billing = app(1, {
      name: 'billing',
      endpoint: 'https://billing.example.com',
      sandboxId: payments.sandboxId,
      pendingSandboxId: spare.sandboxId,
    })
    const reports = app(2, { name: 'reports', sandboxId: spare.sandboxId })

    assert.deepEqual(
      buildMachineInventory({ apps: [billing, reports], machines: [payments, spare], query: 'payments', filterMachines: false }),
      [{
        kind: 'machine',
        id: payments.sandboxId,
        machine: payments,
        apps: [attachment(billing, 'current')],
        expandForSearch: false,
      }],
    )

    assert.deepEqual(
      buildMachineInventory({ apps: [billing, reports], machines: [payments, spare], query: 'billing', filterMachines: false }),
      [
        {
          kind: 'machine',
          id: spare.sandboxId,
          machine: spare,
          apps: [attachment(billing, 'pending')],
          expandForSearch: true,
        },
        {
          kind: 'machine',
          id: payments.sandboxId,
          machine: payments,
          apps: [attachment(billing, 'current')],
          expandForSearch: true,
        },
      ],
    )

    assert.deepEqual(
      buildMachineInventory({ apps: [billing, reports], machines: [payments, spare], query: 'reports', filterMachines: false }),
      [{
        kind: 'machine',
        id: spare.sandboxId,
        machine: spare,
        apps: [attachment(reports, 'current')],
        expandForSearch: true,
      }],
    )
  })

  it('keeps off-page machine references discoverable and lists unattached apps last', () => {
    const remoteA = app(1, { name: 'remote-a', sandboxId: 'off-1', createdAt: '2026-12-01T00:00:00Z' })
    const loose = app(2, { name: 'loose', sandboxId: null, pendingSandboxId: null, createdAt: '2026-12-02T00:00:00Z' })
    const remoteB = app(3, { name: 'remote-b', sandboxId: 'off-2', createdAt: '2026-12-03T00:00:00Z' })
    const pendingC = app(4, { name: 'pending-c', sandboxId: null, pendingSandboxId: 'off-3', createdAt: '2026-12-04T00:00:00Z' })
    const switching = app(5, {
      name: 'switching',
      sandboxId: 'off-4',
      pendingSandboxId: 'off-5',
      createdAt: '2026-12-05T00:00:00Z',
    })

    const entries = buildMachineInventory({
      apps: [remoteA, loose, remoteB, pendingC, switching],
      machines: [],
      filterMachines: false,
    })
    assert.deepEqual(entries, [
      { kind: 'machine', id: 'off-4', machine: undefined, apps: [attachment(switching, 'current')], expandForSearch: false },
      { kind: 'machine', id: 'off-5', machine: undefined, apps: [attachment(switching, 'pending')], expandForSearch: false },
      { kind: 'machine', id: 'off-3', machine: undefined, apps: [attachment(pendingC, 'pending')], expandForSearch: false },
      { kind: 'machine', id: 'off-2', machine: undefined, apps: [attachment(remoteB, 'current')], expandForSearch: false },
      { kind: 'machine', id: 'off-1', machine: undefined, apps: [attachment(remoteA, 'current')], expandForSearch: false },
      { kind: 'application', app: loose },
    ])

    assert.deepEqual(
      buildMachineInventory({ apps: [remoteA, loose, remoteB, pendingC, switching], machines: [], query: 'loose', filterMachines: false }),
      [{ kind: 'application', app: loose }],
    )
    assert.deepEqual(
      buildMachineInventory({ apps: [remoteA, loose, remoteB, pendingC, switching], machines: [], query: 'remote-b', filterMachines: false }),
      [{ kind: 'machine', id: 'off-2', machine: undefined, apps: [attachment(remoteB, 'current')], expandForSearch: true }],
    )
    assert.deepEqual(
      buildMachineInventory({ apps: [remoteA, loose, remoteB, pendingC, switching], machines: [], query: 'off-3', filterMachines: false }),
      [{ kind: 'machine', id: 'off-3', machine: undefined, apps: [attachment(pendingC, 'pending')], expandForSearch: false }],
    )
  })

  it('honours machine-scoped filters by excluding off-page references and apps without a visible machine', () => {
    const current = machine('machine-a', 'Current runtime')
    const moving = app(1, { name: 'moving', sandboxId: current.sandboxId, pendingSandboxId: 'off-page' })
    const loose = app(2, { name: 'loose' })
    assert.deepEqual(
      buildMachineInventory({ apps: [moving, loose], machines: [current], filterMachines: true }),
      [{
        kind: 'machine',
        id: current.sandboxId,
        machine: current,
        apps: [attachment(moving, 'current')],
        expandForSearch: false,
      }],
    )
    assert.deepEqual(
      buildMachineInventory({ apps: [moving, loose], machines: [], filterMachines: true }),
      [],
    )
  })
})

async function renderFleetTable({
  entries,
  appsAvailable = true,
  workspace = false,
}: {
  entries: readonly InventoryEntry[]
  appsAvailable?: boolean
  workspace?: boolean
}): Promise<string> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  })
  const root = createRootRoute({
    component: () => createElement(FleetTable, {
      entries,
      search: FleetSearchSchema.parse({}) as FleetSearch,
      workspace,
      projectNames: new Map([[projectId, 'Payments']]),
      appsAvailable,
    }),
  })
  const routes = ['/machines', '/machines/$sandboxId', '/billing', '/templates', '/volumes'].map(
    path => createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ['/machines'] }),
    isServer: true,
  })
  await router.load()
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TooltipProvider, null, createElement(RouterProvider, { router })),
    ),
  )
  queryClient.clear()
  return html
}

describe('FleetTable machine-first rows', () => {
  it('renders machine rows with expandable app counts, empty machines, auto-expanded matches, and unattached apps', async () => {
    const collapsed = app(1, { name: 'collapsed-app', sandboxId: 'machine-build' })
    const expanded = app(2, { name: 'expanded-app', sandboxId: 'machine-search', port: 9090 })
    const loose = app(3, { name: 'loose-app' })
    const entries: InventoryEntry[] = [
      {
        kind: 'machine',
        id: 'machine-build',
        machine: machine('machine-build', 'Build box'),
        apps: [attachment(collapsed, 'current')],
        expandForSearch: false,
      },
      {
        kind: 'machine',
        id: 'machine-empty',
        machine: machine('machine-empty', 'Empty box'),
        apps: [],
        expandForSearch: false,
      },
      {
        kind: 'machine',
        id: 'machine-search',
        machine: machine('machine-search', 'Search box'),
        apps: [attachment(expanded, 'pending')],
        expandForSearch: true,
      },
      { kind: 'application', app: loose },
    ]
    const html = await renderFleetTable({ entries })
    assert.match(html, /Machine · machine-build · 1 app/)
    assert.match(html, /aria-label="Show apps on Build box"/)
    assert.match(html, /aria-label="Hide apps on Search box"[^>]*aria-expanded="true"/)
    assert.match(html, /expanded-app/)
    assert.match(html, /Application · Pending machine/)
    assert.match(html, /Port 9090/)
    assert.match(html, /loose-app/)
    assert.match(html, /Application · No machine/)
    assert.match(html, /Machine · machine-empty · No apps/)
    assert.doesNotMatch(html, /aria-label="Show apps on Empty box"/)
    assert.doesNotMatch(html, /collapsed-app/)
  })

  it('does not claim a machine has no apps when apps are not available for the current scope', async () => {
    const entry: InventoryEntry = {
      kind: 'machine',
      id: 'machine-empty',
      machine: machine('machine-empty', 'Empty box'),
      apps: [],
      expandForSearch: false,
    }
    const html = await renderFleetTable({ entries: [entry], appsAvailable: false, workspace: true })
    assert.match(html, /Empty box/)
    assert.doesNotMatch(html, /No apps/)
    assert.doesNotMatch(html, /aria-label="Show apps on Empty box"/)
  })
})

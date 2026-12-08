import type { HostedService, SandboxDto } from '@corevelos/contract'
import { matchesSandbox } from './fleet-filter'
import { SERVICE_ACCESS } from './hosting'

export type RuntimeMachine = {
  id: string
  role: 'current' | 'pending'
  machine?: SandboxDto
}

export type InventoryEntry =
  | { kind: 'application'; app: HostedService; runtimes: RuntimeMachine[]; expandForSearch: boolean }
  | { kind: 'machine'; machine: SandboxDto }

export function buildMachineInventory({
  apps,
  machines,
  query,
  filterMachines,
}: {
  apps: readonly HostedService[]
  machines: readonly SandboxDto[]
  query?: string
  filterMachines: boolean
}): InventoryEntry[] {
  const needle = query?.trim().toLowerCase() ?? ''
  const machinesById = new Map(machines.map(machine => [machine.sandboxId, machine]))
  const attachedIds = new Set<string>()
  const entries: InventoryEntry[] = []

  for (const app of apps) {
    const runtimes: RuntimeMachine[] = []
    if (app.sandboxId) {
      runtimes.push({ id: app.sandboxId, role: 'current', machine: machinesById.get(app.sandboxId) })
    }
    if (app.pendingSandboxId && app.pendingSandboxId !== app.sandboxId) {
      runtimes.push({ id: app.pendingSandboxId, role: 'pending', machine: machinesById.get(app.pendingSandboxId) })
    }
    for (const runtime of runtimes) attachedIds.add(runtime.id)

    const visibleRuntimes = filterMachines ? runtimes.filter(runtime => runtime.machine) : runtimes
    if (filterMachines && visibleRuntimes.length === 0) continue

    const matchesApp = [app.name, app.id, app.endpoint, String(app.port ?? ''), SERVICE_ACCESS[app.mode].label]
      .some(value => value?.toLowerCase().includes(needle))
    const matchingRuntimes = visibleRuntimes.filter(runtime => runtime.id.toLowerCase().includes(needle) ||
      (runtime.machine && matchesSandbox(runtime.machine, needle)))
    if (matchesApp || matchingRuntimes.length) {
      entries.push({
        kind: 'application',
        app,
        runtimes: visibleRuntimes,
        expandForSearch: !matchesApp && matchingRuntimes.length > 0,
      })
    }
  }

  for (const machine of machines) {
    if (!attachedIds.has(machine.sandboxId) && matchesSandbox(machine, needle)) {
      entries.push({ kind: 'machine', machine })
    }
  }

  const timestamp = (entry: InventoryEntry) =>
    entry.kind === 'application' ? entry.app.createdAt : entry.machine.startedAt
  return entries.sort((left, right) => Date.parse(timestamp(right)) - Date.parse(timestamp(left)))
}

/**
 * Decides whether `/machines` renders the Quickstart onboarding view or the fleet
 * inventory, and whether installation capability notices apply to the current view.
 */
export function resolveMachinePagePresentation({
  choosingProject,
  loading,
  hasPageData,
  entryCount,
  narrowed,
  quickstartRequested,
  onboardingSkipped,
  managedReleasesAvailable,
  hostingError,
}: {
  choosingProject: boolean
  loading: boolean
  hasPageData: boolean
  entryCount: number
  narrowed: boolean
  quickstartRequested: boolean
  onboardingSkipped: boolean
  managedReleasesAvailable: boolean | undefined
  hostingError: boolean
}): {
  isEmptyFleet: boolean
  showOnboarding: boolean
  showManagedDeploymentsDisabled: boolean
} {
  const isEmptyFleet = !choosingProject && !loading && hasPageData && entryCount === 0 && !narrowed
  const showOnboarding = (quickstartRequested && !narrowed) || (isEmptyFleet && !onboardingSkipped)
  const showManagedDeploymentsDisabled =
    !showOnboarding &&
    !loading &&
    !hostingError &&
    managedReleasesAvailable === false

  return { isEmptyFleet, showOnboarding, showManagedDeploymentsDisabled }
}

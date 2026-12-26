import type { HostedService, SandboxDto } from '@corevelos/contract'
import { matchesSandbox } from './fleet-filter'
import { SERVICE_ACCESS } from './hosting'

export type MachineAppRole = 'current' | 'pending'

export interface MachineApp {
  app: HostedService
  role: MachineAppRole
}

export interface MachineInventoryEntry {
  kind: 'machine'
  id: string
  /** Absent when an app references a machine that is not on this page. */
  machine: SandboxDto | undefined
  /** Applications bound to this machine as their current or pending runtime. */
  apps: MachineApp[]
  expandForSearch: boolean
}

export interface ApplicationInventoryEntry {
  kind: 'application'
  app: HostedService
}

export type InventoryEntry = MachineInventoryEntry | ApplicationInventoryEntry

function timestamp(value: string | undefined): number {
  const parsed = Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

function newestTimestamp(values: readonly (string | undefined)[]): number {
  return values.reduce((latest, value) => Math.max(latest, timestamp(value)), 0)
}

function referencedMachines(app: HostedService): { id: string; role: MachineAppRole }[] {
  const references: { id: string; role: MachineAppRole }[] = []
  if (app.sandboxId) references.push({ id: app.sandboxId, role: 'current' })
  if (app.pendingSandboxId && app.pendingSandboxId !== app.sandboxId) {
    references.push({ id: app.pendingSandboxId, role: 'pending' })
  }
  return references
}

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
  const hasQuery = needle.length > 0
  const appsByMachine = new Map<string, MachineApp[]>()
  for (const app of apps) {
    for (const { id, role } of referencedMachines(app)) {
      const attached = appsByMachine.get(id)
      if (attached) attached.push({ app, role })
      else appsByMachine.set(id, [{ app, role }])
    }
  }

  const machinesById = new Map<string, SandboxDto>()
  for (const machine of machines) {
    if (!machinesById.has(machine.sandboxId)) machinesById.set(machine.sandboxId, machine)
  }

  const matchesApplication = (app: HostedService) =>
    !hasQuery ||
    [app.name, app.id, app.endpoint, String(app.port ?? ''), SERVICE_ACCESS[app.mode].label]
      .some(value => value?.toLowerCase().includes(needle))
  const matchingApps = (attached: readonly MachineApp[]) =>
    attached.filter(({ app }) => matchesApplication(app))

  // Machine rows are the primary inventory. Every app bound to a machine is
  // nested under that machine, including an app switching from its current
  // machine to a pending replacement, so one app can appear under two machines.
  const realMachines: MachineInventoryEntry[] = []
  for (const machine of machinesById.values()) {
    const attached = appsByMachine.get(machine.sandboxId) ?? []
    const machineMatches = !hasQuery || matchesSandbox(machine, needle)
    const visibleApps = machineMatches ? attached : matchingApps(attached)
    if (!machineMatches && visibleApps.length === 0) continue
    realMachines.push({
      kind: 'machine',
      id: machine.sandboxId,
      machine,
      apps: visibleApps,
      expandForSearch: !machineMatches && visibleApps.length > 0,
    })
  }
  realMachines.sort((left, right) => timestamp(right.machine?.startedAt) - timestamp(left.machine?.startedAt))

  // An app can point at a machine outside this page (for example another
  // pagination page). Keep it discoverable under a clearly labelled machine
  // group so it is never silently dropped. Machine-scoped filters deliberately
  // exclude those off-page references, matching the filtered machine list.
  const offPageMachines: MachineInventoryEntry[] = []
  if (!filterMachines) {
    for (const [id, attached] of appsByMachine) {
      if (machinesById.has(id)) continue
      const machineMatches = !hasQuery || id.toLowerCase().includes(needle)
      const visibleApps = machineMatches ? attached : matchingApps(attached)
      if (!machineMatches && visibleApps.length === 0) continue
      offPageMachines.push({
        kind: 'machine',
        id,
        machine: undefined,
        apps: visibleApps,
        expandForSearch: !machineMatches && visibleApps.length > 0,
      })
    }
  }
  offPageMachines.sort((left, right) =>
    newestTimestamp(right.apps.map(({ app }) => app.createdAt)) -
    newestTimestamp(left.apps.map(({ app }) => app.createdAt)))

  // An app with no machine at all cannot sit under a machine row. Keep it
  // visible after the machine groups rather than hiding a real resource.
  const unattachedApps: ApplicationInventoryEntry[] = []
  if (!filterMachines) {
    for (const app of apps) {
      if (app.sandboxId || app.pendingSandboxId) continue
      if (!matchesApplication(app)) continue
      unattachedApps.push({ kind: 'application', app })
    }
  }
  unattachedApps.sort((left, right) => timestamp(right.app.createdAt) - timestamp(left.app.createdAt))

  return [...realMachines, ...offPageMachines, ...unattachedApps]
}

/**
 * Decides whether `/machines` renders the Quickstart onboarding view or the fleet
 * inventory, and whether installation capability notices apply to the current view.
 *
 * Auto-Quickstart is gated on monotonic user graduation (`onboardingGraduated`),
 * confirmed readiness (`onboardingReady` — fail-closed against auto-Quickstart
 * while loading or on error), and active-workspace maturity (`workspaceHasResources`).
 * Explicit `?quickstart=true` navigation always remains available on demand.
 */
export function resolveMachinePagePresentation({
  choosingProject,
  loading,
  hasPageData,
  entryCount,
  narrowed,
  quickstartRequested,
  onboardingSkipped,
  onboardingGraduated = false,
  onboardingReady = true,
  workspaceHasResources = false,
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
  onboardingGraduated?: boolean
  onboardingReady?: boolean
  workspaceHasResources?: boolean
  managedReleasesAvailable: boolean | undefined
  hostingError: boolean
}): {
  isEmptyFleet: boolean
  showOnboarding: boolean
  showManagedDeploymentsDisabled: boolean
} {
  const isEmptyFleet = !choosingProject && !loading && hasPageData && entryCount === 0 && !narrowed
  const canAutoShowOnboarding =
    isEmptyFleet &&
    onboardingReady &&
    !onboardingSkipped &&
    !onboardingGraduated &&
    !workspaceHasResources
  const showOnboarding = (quickstartRequested && !narrowed) || canAutoShowOnboarding
  const showManagedDeploymentsDisabled =
    !showOnboarding &&
    !loading &&
    !hostingError &&
    managedReleasesAvailable === false

  return { isEmptyFleet, showOnboarding, showManagedDeploymentsDisabled }
}

export const MACHINE_PAGE_SIZES = [25, 50, 100, 200] as const
export const DEFAULT_MACHINE_PAGE_SIZE = 50

/**
 * Returns only the page-size choices that make sense for the current inventory.
 * When everything already fits on a single default page, returns an empty list so
 * small fleets aren't cluttered with irrelevant 50 / 100 / 200 row pickers.
 */
export function resolveVisiblePageSizes({
  entryCount,
  pageSize,
  hasNextPage,
  isPaged,
  totalHint,
}: {
  entryCount: number
  pageSize: number
  hasNextPage: boolean
  isPaged: boolean
  totalHint?: number
}): number[] {
  const needsPagination =
    isPaged ||
    hasNextPage ||
    pageSize !== DEFAULT_MACHINE_PAGE_SIZE ||
    entryCount > DEFAULT_MACHINE_PAGE_SIZE

  if (!needsPagination) return []

  const minKnown = Math.max(
    entryCount,
    hasNextPage ? pageSize + 1 : entryCount,
    isPaged ? pageSize + 1 : 0,
    totalHint ?? 0,
  )

  const options: number[] = []
  let includedCoveringStep = false
  for (const size of MACHINE_PAGE_SIZES) {
    if (size <= pageSize || size < minKnown) {
      options.push(size)
      if (size >= minKnown) includedCoveringStep = true
    } else if (!includedCoveringStep) {
      options.push(size)
      includedCoveringStep = true
    }
  }
  return options.length > 1 ? options : []
}

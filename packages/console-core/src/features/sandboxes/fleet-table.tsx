import type { HostedService } from '@corevelos/contract'
import { ConsoleLink } from '../../runtime/console-link'
import { Boxes, ChevronRight, Cpu, MemoryStick, Server } from 'lucide-react'
import { Fragment, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Checkbox } from '../../components/ui/checkbox'
import { Tooltip } from '../../components/ui/tooltip'
import { QuietStatus } from '../networking/status-dot'
import { formatAbsolute, formatRelative, truncateId } from '../../lib/format'
import { applicationStatus, SERVICE_ACCESS } from '../../lib/hosting'
import type { InventoryEntry, MachineAppRole, MachineInventoryEntry } from '../../lib/machine-inventory'
import type { FleetSearch } from '../../lib/core-url-state'
import { cn } from '../../lib/utils'

import { SandboxActionsMenu } from './sandbox-actions'
import { Lifetime, StateBadge } from './sandbox-state'

const headerClass = 'px-3 py-2.5 text-left text-xs font-medium text-text-muted sm:px-4'
const cellClass = 'px-3 py-2.5 align-middle sm:px-4'
const desktopCell = cn(cellClass, 'hidden lg:table-cell')
const rowClass = 'border-t border-border-subtle hover:bg-surface-hover focus-within:bg-surface-hover'
const iconClass = 'flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-base text-text-secondary'

export interface FleetSelection {
  selectedIds: ReadonlySet<string>
  onToggle: (sandboxId: string, selected: boolean) => void
  onToggleAll: (selected: boolean) => void
}

export function FleetTable({
  entries,
  search,
  workspace,
  projectNames,
  appsAvailable,
  selection,
}: {
  entries: readonly InventoryEntry[]
  search: FleetSearch
  workspace: boolean
  projectNames: ReadonlyMap<string, string>
  appsAvailable: boolean
  /** Opt-in row selection for bulk actions; omitted callers keep the read-only table. */
  selection?: FleetSelection
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const selectableIds = entries.flatMap(entry =>
    entry.kind === 'machine' && entry.machine !== undefined ? [entry.id] : [],
  )
  const selectedCount = selection
    ? selectableIds.reduce((count, id) => count + (selection.selectedIds.has(id) ? 1 : 0), 0)
    : 0
  const allSelected = selectableIds.length > 0 && selectedCount === selectableIds.length
  const someSelected = selectedCount > 0 && !allSelected
  const hasSelectionColumn = selection !== undefined
  const selectAllLabel = allSelected
    ? 'Clear selection on this page'
    : `Select all ${selectableIds.length} machine${selectableIds.length === 1 ? '' : 's'} on this page`

  return (
    <table className="w-full table-fixed text-xs" aria-label={workspace ? 'Machines across projects' : 'Machines and applications'}>
      <thead className="bg-surface-base/60">
        <tr>
          {selection ? (
            <th scope="col" className="w-9 px-2 pl-3 sm:pl-4">
              {selectableIds.length > 0 ? (
                <Checkbox
                  checked={allSelected}
                  indeterminate={someSelected}
                  aria-label={selectAllLabel}
                  title={selectAllLabel}
                  onChange={event => selection.onToggleAll(event.target.checked)}
                />
              ) : null}
            </th>
          ) : null}
          <th scope="col" className={headerClass}>Name</th>
          <th scope="col" className={cn(headerClass, 'w-28 lg:w-36')}>Status</th>
          <th scope="col" className={cn(headerClass, 'hidden w-1/4 lg:table-cell')}>Address / template</th>
          <th scope="col" className={cn(headerClass, 'hidden w-44 lg:table-cell xl:w-52')}>Details</th>
          <th scope="col" className="w-12"><span className="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {entries.map(entry => {
          if (entry.kind === 'application') {
            return (
              <ApplicationRow
                key={`app:${entry.app.id}`}
                app={entry.app}
                search={search}
                hasSelectionColumn={hasSelectionColumn}
              />
            )
          }
          const hasApps = entry.apps.length > 0
          const open = hasApps && (expanded[entry.id] ?? entry.expandForSearch)
          const project = workspace && entry.machine?.projectId
            ? projectNames.get(entry.machine.projectId)
            : undefined
          const selected = selection?.selectedIds.has(entry.id) ?? false
          return (
            <Fragment key={`machine:${entry.id}`}>
              <MachineRow
                entry={entry}
                project={project}
                appsAvailable={appsAvailable}
                open={open}
                onToggle={() => setExpanded(previous => ({ ...previous, [entry.id]: !open }))}
                selection={selection}
                selected={selected}
              />
              {open ? entry.apps.map(({ app, role }) => (
                <ApplicationRow
                  key={`${entry.id}:${app.id}`}
                  app={app}
                  role={role}
                  nested
                  search={search}
                  hasSelectionColumn={hasSelectionColumn}
                />
              )) : null}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

function MachineRow({
  entry,
  project,
  appsAvailable,
  open,
  onToggle,
  selection,
  selected,
}: {
  entry: MachineInventoryEntry
  project?: string
  appsAvailable: boolean
  open: boolean
  onToggle: () => void
  selection?: FleetSelection
  selected: boolean
}) {
  const machine = entry.machine
  const name = machine?.metadata.name?.trim()
  const shortId = truncateId(entry.id, 14, 6)
  const displayName = name || shortId
  const hasApps = entry.apps.length > 0
  const metaParts = ['Machine']
  if (project) metaParts.push(project)
  else if (name) metaParts.push(shortId)
  if (!machine) metaParts.push('Not on this page')
  if (appsAvailable) {
    metaParts.push(hasApps ? `${entry.apps.length} ${entry.apps.length === 1 ? 'app' : 'apps'}` : 'No apps')
  }
  const meta = metaParts.join(' · ')
  return (
    <tr className={cn(rowClass, selected && 'bg-surface-selected hover:bg-surface-selected')}>
      {selection ? (
        <td className="w-9 px-2 pl-3 sm:pl-4">
          {machine ? (
            <Checkbox
              checked={selected}
              aria-label={`${selected ? 'Deselect' : 'Select'} ${displayName}`}
              onChange={event => selection.onToggle(entry.id, event.target.checked)}
            />
          ) : null}
        </td>
      ) : null}
      <td className={cellClass}>
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={!hasApps}
            aria-label={hasApps ? `${open ? 'Hide' : 'Show'} apps on ${displayName}` : undefined}
            aria-expanded={hasApps ? open : undefined}
            aria-hidden={!hasApps || undefined}
            tabIndex={hasApps ? undefined : -1}
            className={cn('shrink-0', !hasApps && 'invisible')}
            onClick={onToggle}
          >
            <ChevronRight className={cn('size-4 transition-transform motion-reduce:transition-none', open && 'rotate-90')} />
          </Button>
          <span className={cn(iconClass, 'hidden sm:flex')}><Server className="size-4" aria-hidden /></span>
          <div className="min-w-0">
            <ConsoleLink
              to="/machines/$sandboxId"
              params={{ sandboxId: entry.id }}
              search={{ tab: 'overview' }}
              className={cn('block truncate text-sm text-text-primary hover:text-text-link hover:underline', name ? 'font-medium' : 'font-mono')}
              title={name ? `${name} · ${entry.id}` : entry.id}
            >
              {displayName}
            </ConsoleLink>
            <span className="block truncate text-text-muted" title={meta}>{meta}</span>
            {machine ? <span className="block truncate text-text-faint lg:hidden" title={machine.template}>{machine.template}</span> : null}
          </div>
        </div>
      </td>
      <td className={cellClass}>
        {machine ? <StateBadge state={machine.state} /> : <span className="text-text-faint">—</span>}
      </td>
      <td className={desktopCell}>
        {machine ? <span className="block truncate font-mono text-text-secondary" title={machine.template}>{machine.template}</span> : <span className="text-text-faint">—</span>}
      </td>
      <td className={desktopCell}>
        {machine ? <>
          <div className="flex items-center gap-2 text-text-secondary tabular-nums">
            {machine.cpuCount === undefined ? null : <span className="inline-flex items-center gap-1" title="vCPUs"><Cpu className="size-3" aria-hidden />{machine.cpuCount}</span>}
            {machine.memoryMB === undefined ? null : <span className="inline-flex items-center gap-1" title="Memory"><MemoryStick className="size-3" aria-hidden />{machine.memoryMB >= 1024 ? `${(machine.memoryMB / 1024).toFixed(1)} GB` : `${machine.memoryMB} MB`}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-text-muted">
            <Lifetime sandbox={machine} />
            <Tooltip content={formatAbsolute(machine.startedAt)}>
              <span>Started {formatRelative(machine.startedAt) ?? 'just now'}</span>
            </Tooltip>
          </div>
        </> : <span className="text-text-faint">—</span>}
      </td>
      <td className="pr-2 text-right sm:pr-3">
        {machine ? <SandboxActionsMenu sandbox={machine} /> : null}
      </td>
    </tr>
  )
}

function ApplicationRow({
  app,
  role,
  nested = false,
  search,
  hasSelectionColumn,
}: {
  app: HostedService
  role?: MachineAppRole
  nested?: boolean
  search: FleetSearch
  hasSelectionColumn: boolean
}) {
  const status = applicationStatus(app)
  const target = {
    ...search,
    project: app.projectId,
    service: app.id,
    section: app.latestDeployment ? 'deployments' as const : 'access' as const,
  }
  const endpoint = app.endpoint ?? SERVICE_ACCESS[app.mode].label
  const bindingLabel = role === 'current' ? 'Current machine' : role === 'pending' ? 'Pending machine' : 'No machine'
  const meta = `Application · ${bindingLabel}`
  const detail = app.port != null ? `Port ${app.port}` : '—'
  return (
    <tr className={cn(rowClass, nested && 'bg-surface-base/40')}>
      {hasSelectionColumn ? <td className="w-9 px-2 pl-3 sm:pl-4" /> : null}
      <td className={cellClass}>
        <div className={cn('flex min-w-0 items-center gap-2', nested && 'pl-6 ml-3 border-l border-border-default pl-3 sm:ml-8')}>
          {!nested ? (
            <Button variant="ghost" size="icon-xs" disabled aria-hidden tabIndex={-1} className="invisible shrink-0">
              <ChevronRight className="size-4" />
            </Button>
          ) : null}
          <span className={cn(iconClass, 'hidden sm:flex')}><Boxes className="size-4" aria-hidden /></span>
          <div className="min-w-0">
            <ConsoleLink
              to="/machines"
              search={target}
              className="block truncate text-sm font-medium text-text-primary hover:text-text-link hover:underline"
              title={app.name}
            >
              {app.name}
            </ConsoleLink>
            <span className="block truncate text-text-muted" title={meta}>{meta}</span>
            <span className="block truncate text-text-faint lg:hidden" title={endpoint}>{endpoint}</span>
          </div>
        </div>
      </td>
      <td className={cellClass}><QuietStatus tone={status.variant}>{status.label}</QuietStatus></td>
      <td className={desktopCell}>
        <span className={cn('block truncate text-text-secondary', app.endpoint && 'font-mono')} title={endpoint}>{endpoint}</span>
      </td>
      <td className={desktopCell}>
        <span className={cn('font-mono tabular-nums', detail === '—' ? 'text-text-faint' : 'text-text-secondary')}>{detail}</span>
      </td>
      <td />
    </tr>
  )
}

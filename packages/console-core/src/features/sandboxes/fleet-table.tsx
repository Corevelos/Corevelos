import type { SandboxDto } from '@corevelos/contract'
import { ConsoleLink } from '../../runtime/console-link'
import { Boxes, ChevronRight, Cpu, MemoryStick, Server } from 'lucide-react'
import { Fragment, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Tooltip } from '../../components/ui/tooltip'
import { QuietStatus } from '../networking/status-dot'
import { formatAbsolute, formatRelative, truncateId } from '../../lib/format'
import { applicationStatus, SERVICE_ACCESS } from '../../lib/hosting'
import type { InventoryEntry } from '../../lib/machine-inventory'
import type { FleetSearch } from '../../lib/core-url-state'
import { cn } from '../../lib/utils'

import { SandboxActionsMenu } from './sandbox-actions'
import { Lifetime, StateBadge } from './sandbox-state'

const headerClass = 'px-3 py-2.5 text-left text-xs font-medium text-text-muted sm:px-4'
const cellClass = 'px-3 py-2.5 align-middle sm:px-4'
const desktopCell = cn(cellClass, 'hidden lg:table-cell')
const rowClass = 'border-t border-border-subtle hover:bg-surface-hover focus-within:bg-surface-hover'
const iconClass = 'flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-raised text-text-secondary'

export function FleetTable({
  entries,
  search,
  workspace,
  projectNames,
}: {
  entries: readonly InventoryEntry[]
  search: FleetSearch
  workspace: boolean
  projectNames: ReadonlyMap<string, string>
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  return (
    <table className="w-full table-fixed text-xs" aria-label={workspace ? 'Machines across projects' : 'Applications and machines'}>
      <thead className="bg-surface-raised/50">
        <tr>
          <th scope="col" className={headerClass}>Name</th>
          <th scope="col" className={cn(headerClass, 'w-28 lg:w-36')}>Status</th>
          <th scope="col" className={cn(headerClass, 'hidden w-1/4 lg:table-cell')}>Address / template</th>
          <th scope="col" className={cn(headerClass, 'hidden w-44 lg:table-cell xl:w-52')}>Details</th>
          <th scope="col" className="w-12"><span className="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {entries.map(entry => {
          if (entry.kind === 'machine') {
            const machine = entry.machine
            const project = workspace && machine.projectId ? projectNames.get(machine.projectId) : undefined
            return <MachineRow key={machine.sandboxId} id={machine.sandboxId} machine={machine} project={project} />
          }
          const { app, runtimes, expandForSearch } = entry
          const open = expanded[app.id] ?? expandForSearch
          const status = applicationStatus(app)
          const target = {
            ...search,
            project: app.projectId,
            service: app.id,
            section: app.latestDeployment ? 'deployments' as const : 'access' as const,
          }
          const endpoint = app.endpoint ?? SERVICE_ACCESS[app.mode].label
          const runtimeLabel = runtimes.length === 1
            ? runtimes[0]?.role === 'pending' ? 'Connecting machine' : '1 machine'
            : `${runtimes.length} machines`
          return (
            <Fragment key={app.id}>
              <tr className={rowClass}>
                <td className={cellClass}>
                  <div className="flex min-w-0 items-center gap-2">
                    <Button variant="ghost" size="icon-xs" disabled={!runtimes.length}
                      aria-label={`${open ? 'Hide' : 'Show'} machines for ${app.name}`} aria-expanded={open && runtimes.length > 0}
                      className={cn('shrink-0', !runtimes.length && 'invisible')}
                      onClick={() => setExpanded(previous => ({ ...previous, [app.id]: !open }))}>
                      <ChevronRight className={cn('size-4 transition-transform motion-reduce:transition-none', open && 'rotate-90')} />
                    </Button>
                    <span className={cn(iconClass, 'hidden sm:flex')}><Boxes className="size-4" aria-hidden /></span>
                    <div className="min-w-0">
                      <ConsoleLink to="/machines" search={target} className="block truncate text-sm font-medium text-text-primary hover:text-text-link hover:underline" title={app.name}>
                        {app.name}
                      </ConsoleLink>
                      <span className="block truncate text-text-muted">Application</span>
                      <span className="block truncate text-text-faint lg:hidden" title={endpoint}>{endpoint}</span>
                    </div>
                  </div>
                </td>
                <td className={cellClass}><QuietStatus tone={status.variant}>{status.label}</QuietStatus></td>
                <td className={desktopCell}>
                  <span className={cn('block truncate text-text-secondary', app.endpoint && 'font-mono')} title={endpoint}>{endpoint}</span>
                </td>
                <td className={desktopCell}>
                  <span className={runtimes.length ? 'text-text-secondary' : 'text-text-faint'}>
                    {runtimes.length ? runtimeLabel : 'No machine'}
                  </span>
                </td>
                <td />
              </tr>
              {open ? runtimes.map(runtime => (
                <MachineRow key={runtime.id} id={runtime.id} machine={runtime.machine} role={runtime.role} />
              )) : null}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

function MachineRow({ id, machine, role, project }: {
  id: string
  machine?: SandboxDto
  role?: 'current' | 'pending'
  project?: string
}) {
  const name = machine?.metadata.name?.trim()
  const shortId = truncateId(id, 14, 6)
  const label = role === 'current' ? 'Current machine' : role === 'pending' ? 'Pending machine' : 'Machine'
  return (
    <tr className={cn(rowClass, role && 'bg-surface-raised/40')}>
      <td className={cellClass}>
        <div className={cn('flex min-w-0 items-center gap-2 pl-6', role && 'ml-3 border-l border-border-default pl-3 sm:ml-8')}>
          <span className={cn(iconClass, 'hidden sm:flex')}><Server className="size-4" aria-hidden /></span>
          <div className="min-w-0">
            <ConsoleLink to="/machines/$sandboxId" params={{ sandboxId: id }} search={{ tab: 'overview' }}
              className={cn('block truncate text-sm text-text-primary hover:text-text-link hover:underline', name ? 'font-medium' : 'font-mono')}
              title={name ? `${name} · ${id}` : id}>{name || shortId}</ConsoleLink>
            <span className="block truncate text-text-muted" title={name ? id : undefined}>{label}{project ? ` · ${project}` : name ? ` · ${shortId}` : ''}</span>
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

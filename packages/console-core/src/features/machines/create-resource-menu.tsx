import { ChevronDown, GitBranch, Layers, LayoutGrid, Lock, Plus, Terminal, type LucideIcon } from 'lucide-react'

import { Button } from '../../components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { cn } from '../../lib/utils'

export interface CreateMenuAvailabilityInput {
  hasProject: boolean
  projectArchived: boolean
  hostingPending: boolean
  hostingError: boolean
  managedReleasesAvailable?: boolean
  githubReleasesAvailable?: boolean
}

export interface CreateMenuOptionState {
  disabled: boolean
  reason?: string
}

export interface CreateMenuAvailability {
  createVm: CreateMenuOptionState
  createVmFromTemplates: CreateMenuOptionState
  deployAppFromGithub: CreateMenuOptionState
  deployAppFromTemplates: CreateMenuOptionState
}

/**
 * Computes availability and inline lock reasons for every entry in `+ Create new`.
 *
 * Kept pure so the machines page and node tests share one source of truth across
 * archived projects, workspace scope, loading states, and disabled capabilities.
 */
export function resolveCreateMenuAvailability({
  hasProject,
  projectArchived,
  hostingPending,
  hostingError,
  managedReleasesAvailable,
  githubReleasesAvailable,
}: CreateMenuAvailabilityInput): CreateMenuAvailability {
  const vmState: CreateMenuOptionState = projectArchived
    ? { disabled: true, reason: 'Project is archived' }
    : { disabled: false }

  const deployBaseReason = projectArchived
    ? 'Project is archived'
    : !hasProject
      ? 'Select an active project first'
      : hostingPending
        ? 'Checking deployment availability…'
        : hostingError
          ? 'Could not check deployment availability'
          : !managedReleasesAvailable
            ? 'Managed deployments are disabled'
            : undefined

  const deployFromGithubReason =
    deployBaseReason ?? (!githubReleasesAvailable ? 'GitHub deployments are disabled' : undefined)

  return {
    createVm: vmState,
    createVmFromTemplates: vmState,
    deployAppFromGithub: deployFromGithubReason
      ? { disabled: true, reason: deployFromGithubReason }
      : { disabled: false },
    deployAppFromTemplates: deployBaseReason
      ? { disabled: true, reason: deployBaseReason }
      : { disabled: false },
  }
}

interface MenuOptionRowProps {
  icon: LucideIcon
  title: string
  description: string
  state: CreateMenuOptionState
  onSelect: () => void
}

function MenuOptionRow({ icon: Icon, title, description, state, onSelect }: MenuOptionRowProps) {
  return (
    <DropdownMenuItem
      disabled={state.disabled}
      onSelect={onSelect}
      className={cn(
        'group/create-item flex cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-2 outline-none focus:outline-none focus-visible:outline-none',
        'data-highlighted:bg-secondary-bg-hover data-highlighted:text-text-primary',
      )}
    >
      <span
        aria-hidden
        className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-transparent text-text-muted transition-colors group-data-highlighted/create-item:border-border-default group-data-highlighted/create-item:bg-secondary-bg group-data-highlighted/create-item:text-text-primary"
      >
        <Icon className="size-3.5 text-current" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm leading-snug font-medium text-text-primary">{title}</span>
        <span className="block text-xs leading-snug text-text-muted">
          {state.disabled && state.reason ? state.reason : description}
        </span>
      </span>
      {state.disabled ? (
        <Lock className="mt-1 size-3.5 shrink-0 text-text-faint" aria-hidden />
      ) : null}
    </DropdownMenuItem>
  )
}

export interface CreateResourceMenuItemsProps {
  availability: CreateMenuAvailability
  onCreateVm: () => void
  onCreateVmFromTemplates: () => void
  onDeployAppFromGithub: () => void
  onDeployAppFromTemplates: () => void
}

/** Grouped list items, exported cleanly so SSR tests can verify options directly. */
export function CreateResourceMenuItems({
  availability,
  onCreateVm,
  onCreateVmFromTemplates,
  onDeployAppFromGithub,
  onDeployAppFromTemplates,
}: CreateResourceMenuItemsProps) {
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="px-2.5 pt-1 pb-1 text-[0.75rem] font-medium tracking-wide text-text-faint uppercase">
          Virtual machines
        </DropdownMenuLabel>
        <MenuOptionRow
          icon={Terminal}
          title="Create a VM"
          description="Launch a blank microVM on the default image"
          state={availability.createVm}
          onSelect={onCreateVm}
        />
        <MenuOptionRow
          icon={Layers}
          title="Create a VM from templates"
          description="Start from agent images or saved snapshots"
          state={availability.createVmFromTemplates}
          onSelect={onCreateVmFromTemplates}
        />
      </DropdownMenuGroup>

      <DropdownMenuSeparator className="my-1.5" />

      <DropdownMenuGroup>
        <DropdownMenuLabel className="px-2.5 pt-1 pb-1 text-[0.75rem] font-medium tracking-wide text-text-faint uppercase">
          Applications
        </DropdownMenuLabel>
        <MenuOptionRow
          icon={GitBranch}
          title="Deploy app from GitHub"
          description="Build and host from a GitHub repository"
          state={availability.deployAppFromGithub}
          onSelect={onDeployAppFromGithub}
        />
        <MenuOptionRow
          icon={LayoutGrid}
          title="Deploy app from templates"
          description="One-click curated apps with managed HTTPS"
          state={availability.deployAppFromTemplates}
          onSelect={onDeployAppFromTemplates}
        />
      </DropdownMenuGroup>
    </>
  )
}

export function CreateResourceMenu({
  availability,
  onCreateVm,
  onCreateVmFromTemplates,
  onDeployAppFromGithub,
  onDeployAppFromTemplates,
}: CreateResourceMenuItemsProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="gap-1.5 outline-none focus:outline-none focus-visible:outline-none data-[state=open]:bg-primary-active"
          aria-label="Create new resource"
        >
          <Plus className="size-4 shrink-0" aria-hidden />
          <span>Create new</span>
          <ChevronDown className="size-3.5 shrink-0 opacity-85" aria-hidden />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="end"
        sideOffset={8}
        className="w-76 max-w-[calc(100vw-2rem)] rounded-lg border border-border-default bg-surface-base p-1.5 ring-0 outline-none focus:outline-none focus-visible:outline-none"
      >
        <CreateResourceMenuItems
          availability={availability}
          onCreateVm={onCreateVm}
          onCreateVmFromTemplates={onCreateVmFromTemplates}
          onDeployAppFromGithub={onDeployAppFromGithub}
          onDeployAppFromTemplates={onDeployAppFromTemplates}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

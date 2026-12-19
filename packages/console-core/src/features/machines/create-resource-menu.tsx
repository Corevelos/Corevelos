import { ArrowRight, ChevronDown, Lock, Plus, Terminal } from 'lucide-react'
import type { ComponentType, SVGProps } from 'react'

import { Button } from '../../components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { cn } from '../../lib/utils'
import { GitHubMark } from '../networking/deploy/github-mark'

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
  deployAppFromGithub: CreateMenuOptionState
}

/**
 * Computes availability and lock reasons for every entry in `+ Create new`.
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
    deployAppFromGithub: deployFromGithubReason
      ? { disabled: true, reason: deployFromGithubReason }
      : { disabled: false },
  }
}

type MenuIcon = ComponentType<SVGProps<SVGSVGElement>>

interface MenuOptionRowProps {
  icon: MenuIcon
  title: string
  state: CreateMenuOptionState
  onSelect: () => void
}

function MenuOptionRow({ icon: Icon, title, state, onSelect }: MenuOptionRowProps) {
  const item = (
    <DropdownMenuItem
      disabled={state.disabled}
      onSelect={onSelect}
      className={cn(
        'group/create-item flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 outline-none transition-colors focus:outline-none focus-visible:outline-none [&_svg]:text-current',
        'data-highlighted:bg-secondary-bg-hover data-highlighted:text-text-primary',
        'data-disabled:opacity-50',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex size-7 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-base text-text-muted transition-colors duration-150',
          'group-data-highlighted/create-item:border-border-default group-data-highlighted/create-item:text-tone-brand',
        )}
      >
        <Icon className="size-3.5" />
      </span>

      <span className="min-w-0 flex-1 whitespace-nowrap text-sm font-medium tracking-[-0.01em] text-text-primary">
        {title}
      </span>

      {state.disabled ? (
        <>
          <span aria-hidden className="ml-2 flex shrink-0 items-center text-text-faint">
            <Lock className="size-3.5" />
          </span>
          {state.reason ? <span className="sr-only"> — {state.reason}</span> : null}
        </>
      ) : (
        <span
          aria-hidden
          className="ml-2 flex shrink-0 -translate-x-0.5 items-center text-text-faint opacity-0 transition-all duration-150 motion-reduce:transition-none group-data-highlighted/create-item:translate-x-0 group-data-highlighted/create-item:text-text-secondary group-data-highlighted/create-item:opacity-100"
        >
          <ArrowRight className="size-3.5" />
        </span>
      )}
    </DropdownMenuItem>
  )

  if (state.disabled && state.reason) {
    return (
      <div className="cursor-not-allowed" title={state.reason}>
        {item}
      </div>
    )
  }

  return item
}

export interface CreateResourceMenuItemsProps {
  availability: CreateMenuAvailability
  onCreateVm: () => void
  onDeployAppFromGithub: () => void
}

/** Compact single-line action list, exported cleanly so SSR tests can verify options directly. */
export function CreateResourceMenuItems({
  availability,
  onCreateVm,
  onDeployAppFromGithub,
}: CreateResourceMenuItemsProps) {
  return (
    <div className="flex flex-col gap-1">
      <MenuOptionRow
        icon={Terminal}
        title="Create a VM"
        state={availability.createVm}
        onSelect={onCreateVm}
      />
      <MenuOptionRow
        icon={GitHubMark}
        title="Deploy app from GitHub"
        state={availability.deployAppFromGithub}
        onSelect={onDeployAppFromGithub}
      />
    </div>
  )
}

export function CreateResourceMenu({
  availability,
  onCreateVm,
  onDeployAppFromGithub,
}: CreateResourceMenuItemsProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="group/create-trigger gap-1.5 outline-none focus:outline-none focus-visible:outline-none data-[state=open]:bg-primary-active"
          aria-label="Create new resource"
        >
          <Plus className="size-4 shrink-0" aria-hidden />
          <span>Create new</span>
          <ChevronDown
            className="size-3.5 shrink-0 opacity-85 transition-transform duration-150 motion-reduce:transition-none group-data-[state=open]/create-trigger:rotate-180"
            aria-hidden
          />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="w-max min-w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-border-default bg-secondary-bg p-1.5 shadow-overlay ring-0 outline-none focus:outline-none focus-visible:outline-none"
      >
        <CreateResourceMenuItems
          availability={availability}
          onCreateVm={onCreateVm}
          onDeployAppFromGithub={onDeployAppFromGithub}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

import { Check, ChevronDown, FolderKanban, Plus } from 'lucide-react'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { useConsoleNavigate } from '../../runtime/console-link'

import { useActiveProject } from './workspace-state'

/**
 * Lightweight single-workspace project picker for self-hosted OSS deployments.
 * Lets operators switch active project (or jump to Settings -> Projects) without
 * multi-organization switcher chrome.
 */
export function ProjectPicker() {
  const navigate = useConsoleNavigate()
  const { projects, activeProject, activeProjectId, isLoading, select } = useActiveProject()
  const selectable = projects.filter((project) => project.archivedAt === null)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Select active project"
          className="flex min-h-8 max-w-48 items-center gap-1.5 rounded-md bg-surface-control px-2.5 py-1 text-xs font-medium text-text-primary ring-1 ring-border-subtle ring-inset transition-colors hover:bg-surface-hover hover:ring-border-default"
        >
          <FolderKanban className="size-3.5 shrink-0 text-text-muted" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-left">
            {isLoading ? 'Loading…' : (activeProject?.name ?? 'Default')}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-text-muted" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel className="text-[11px] font-medium uppercase tracking-wider text-text-muted">
          Projects
        </DropdownMenuLabel>
        {selectable.length === 0 ? (
          <DropdownMenuItem disabled>Default</DropdownMenuItem>
        ) : (
          selectable.map((project) => (
            <DropdownMenuItem
              key={project.id}
              onSelect={() => select(project.id)}
              className="flex items-center justify-between gap-2"
            >
              <span className="truncate">{project.name}</span>
              {project.id === activeProjectId ? (
                <Check className="size-3.5 shrink-0 text-brand-500" aria-hidden />
              ) : null}
            </DropdownMenuItem>
          ))
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => navigate({ to: '/settings', search: { section: 'projects', create: '1' } })}
        >
          <Plus className="size-3.5" aria-hidden />
          Manage projects
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

import { Link } from '@tanstack/react-router'
import { ChevronsUpDown, UserRound } from 'lucide-react'
import { useState } from 'react'
import type { LocalAuthMode } from '@corevelos/contract'

import { Button } from '@corevelos/console-core/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@corevelos/console-core/components/ui/dropdown-menu'
import { useUiStore } from '@corevelos/console-core/lib/ui-store'
import { useLocalAuthStore } from '@/lib/local-auth'

const COREVELOS_DOCS_URL = 'https://corevelos.com/docs'
const menuRowClass = 'min-h-8 cursor-pointer rounded-md px-2.5 py-1.5 text-xs'

function formatAuthModeLabel(mode: LocalAuthMode): string {
  if (mode === 'none') return 'No auth (local)'
  if (mode === 'api-key') return 'API key'
  return 'Local account'
}

function deriveInitials(identity: string): string | undefined {
  const localPart = identity.split('@')[0]?.trim() ?? ''
  const segments = localPart.split(/[.\s_-]+/).filter(Boolean)
  if (segments.length >= 2) {
    return `${segments[0]![0]}${segments[segments.length - 1]![0]}`.toUpperCase()
  }
  const first = localPart[0] ?? identity[0]
  return first ? first.toUpperCase() : undefined
}

/**
 * Self-hosted sidebar footer account trigger and upward menu.
 *
 * Sits directly inside `NavRail`'s single-row footer beside `NotificationButton`
 * (which already owns the full-width `border-t` divider), using `min-w-0 flex-1`
 * so long operator emails truncate cleanly without clipping the notification bell.
 */
export function LocalAccountMenu({ onNavigate }: { onNavigate?: () => void }) {
  const [open, setOpen] = useState(false)
  const mode = useLocalAuthStore((s) => s.mode)
  const user = useLocalAuthStore((s) => s.user)
  const signOut = useLocalAuthStore((s) => s.signOut)
  const shortcutsOpen = useUiStore((s) => s.shortcutsOpen)
  const setShortcutsOpen = useUiStore((s) => s.setShortcutsOpen)

  return (
    <LocalAccountMenuView
      mode={mode}
      email={user?.email ?? null}
      open={open}
      suppressReturnFocus={shortcutsOpen}
      onOpenChange={setOpen}
      onOpenShortcuts={() => setShortcutsOpen(true)}
      onSignOut={() => {
        onNavigate?.()
        void signOut()
      }}
      onNavigate={onNavigate}
    />
  )
}

export function LocalAccountMenuView({
  mode,
  email,
  open,
  suppressReturnFocus = false,
  onOpenChange,
  onOpenShortcuts,
  onSignOut,
  onNavigate,
}: {
  mode: LocalAuthMode
  email: string | null
  open: boolean
  suppressReturnFocus?: boolean
  onOpenChange: (open: boolean) => void
  onOpenShortcuts: () => void
  onSignOut: () => void
  onNavigate?: () => void
}) {
  const identity = email?.trim() || 'Local operator'
  const modeLabel = formatAuthModeLabel(mode)
  const initials = email?.trim() ? deriveInitials(email.trim()) : undefined

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="group min-h-10 min-w-0 flex-1 justify-start gap-2 rounded-md px-1.5 py-1 text-left text-text-primary outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-surface-hover hover:bg-surface-hover active:bg-surface-active data-[state=open]:bg-surface-active"
          aria-label={`Account menu for ${identity}`}
        >
          <span
            aria-hidden
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-selected text-[0.75rem] font-semibold text-brand-500 ring-1 ring-border-brand/30"
          >
            {initials ?? <UserRound className="size-3.5" />}
          </span>
          <span className="min-w-0 flex-1">
            <span
              className="block truncate text-xs leading-snug font-medium text-text-primary"
              title={identity}
            >
              {identity}
            </span>
            <span className="block truncate text-[0.75rem] leading-snug text-text-muted">
              {modeLabel}
            </span>
          </span>
          <ChevronsUpDown
            className="size-3.5 shrink-0 text-text-faint transition-colors group-hover:text-text-secondary"
            aria-hidden
          />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={8}
        onCloseAutoFocus={(event) => {
          if (suppressReturnFocus) event.preventDefault()
        }}
        className="w-60 max-w-[calc(100vw-1rem)] rounded-lg p-1.5 outline-none focus:outline-none focus-visible:outline-none"
      >
        <div className="px-2.5 py-2">
          <p className="truncate text-sm leading-snug font-semibold text-text-primary">
            {identity}
          </p>
          <p className="mt-0.5 truncate text-xs leading-snug text-text-muted">
            {modeLabel}
          </p>
        </div>

        <DropdownMenuSeparator className="my-1" />

        <DropdownMenuItem asChild className={menuRowClass}>
          <Link to="/settings" search={{ section: 'account' }} onClick={onNavigate}>
            Settings
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem className={menuRowClass} onSelect={onOpenShortcuts}>
          <span>Keyboard shortcuts</span>
          <span
            aria-hidden
            className="ml-auto inline-flex min-h-4.5 min-w-4.5 items-center justify-center rounded-xs bg-surface-hover px-1 font-mono text-[0.75rem] text-text-faint ring-1 ring-border-subtle ring-inset"
          >
            ?
          </span>
        </DropdownMenuItem>

        <DropdownMenuSeparator className="my-1" />

        <DropdownMenuItem asChild className={menuRowClass}>
          <a
            href={COREVELOS_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onNavigate}
          >
            <span>Docs</span>
            <span aria-hidden className="ml-auto text-xs text-text-faint">
              ↗
            </span>
          </a>
        </DropdownMenuItem>

        {mode !== 'none' ? (
          <>
            <DropdownMenuSeparator className="my-1" />
            <DropdownMenuItem variant="danger" className={menuRowClass} onSelect={onSignOut}>
              Sign out
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

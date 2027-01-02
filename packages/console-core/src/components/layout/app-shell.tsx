import { Menu, Search } from 'lucide-react'
import type { ReactNode } from 'react'

import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { CreateKeyDialog } from '../../features/keys/create-key-dialog'
import { BuildTemplateDialog } from '../../features/templates/build-template-dialog'
import { CreateVolumeDialog } from '../../features/volumes/create-volume-dialog'
import { useUiStore } from '../../lib/ui-store'
import { useHotkey, useLeaderSequence } from '../../lib/use-hotkey'
import { useConsoleRuntime } from '../../runtime/console-context'
import { useConsoleNavigate } from '../../runtime/console-link'

import { CommandPalette } from './command-palette'
import { LiveQuotaHeader } from './live-quota-header'
import { NavRail } from './nav-rail'
import { KeySequence, ShortcutsDialog } from './shortcuts-dialog'

/**
 * The console frame: navigation, a utility bar, and a scrollable content column.
 *
 * The rail is fixed from `lg` up and becomes a drawer below it. Same component either
 * way — one navigation, rendered in two places — because a phone-sized console that
 * offers a subset of the sections is a different product with the same colours.
 *
 * The keyboard layer is bound here, once, for the whole app: the shell outlives every
 * route, so a shortcut bound here cannot be lost by navigating. Everything it binds is
 * listed in `SHORTCUTS` and drawn by the shortcuts dialog.
 *
 * The creation dialogs are mounted here rather than only on their own pages so the
 * palette can open the *same* dialog from anywhere. Radix mounts nothing while closed,
 * so the pickers inside them cost nothing until they are opened.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const runtime = useConsoleRuntime()
  const navOpen = useUiStore((state) => state.navOpen)
  const setNavOpen = useUiStore((state) => state.setNavOpen)
  const setPaletteOpen = useUiStore((state) => state.setPaletteOpen)
  const togglePalette = useUiStore((state) => state.togglePalette)
  const shortcutsOpen = useUiStore((state) => state.shortcutsOpen)
  const setShortcutsOpen = useUiStore((state) => state.setShortcutsOpen)
  const dialog = useUiStore((state) => state.dialog)
  const closeDialog = useUiStore((state) => state.closeDialog)

  const navigate = useConsoleNavigate()

  // Not `allowWhileTyping`: `mod+k` is a real line-kill inside a shell, and the terminal
  // counts as a typing target. Losing the palette while the terminal has focus is the
  // right trade — the console must never eat a keystroke the guest was meant to see.
  useHotkey('mod+k', () => togglePalette())
  useHotkey('?', () => setShortcutsOpen(true))
  useHotkey('mod+shift+n', () => {
    setPaletteOpen(false)
    setNavOpen(false)
    if (runtime.guardUsageAction && !runtime.guardUsageAction('create-vm')) return
    navigate({ to: '/machines', search: { create: 'vm' } })
  })
  useLeaderSequence('g', {
    m: () => navigate({ to: '/machines' }),
    s: () => navigate({ to: '/machines' }),
    t: () => navigate({ to: '/templates' }),
    k: () => navigate({ to: '/keys' }),
    w: () => navigate({ to: '/webhooks' }),
    c: () => navigate({ to: '/schedules' }),
    a: () => navigate({ to: '/agents' }),
    r: () => navigate({ to: '/swarms' }),
    d: () => navigate({ to: '/credentials' }),
    ...(runtime.features.billing ? { b: () => navigate({ to: '/billing' }) } : {}),
    ...runtime.extraLeaderShortcuts,
  })

  const topBanner = runtime.slots?.topBanner ?? null
  const headerWorkspace = runtime.slots?.headerWorkspace ?? null

  const dismiss = (open: boolean) => {
    if (!open) closeDialog()
  }

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* First tab stop on every page: keyboard users skip the rail, screen readers
          get a landmark shortcut, and it is invisible until focused. */}
      <a
        href="#console-main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-100 focus:rounded-md focus:bg-surface-overlay focus:px-3 focus:py-1.5 focus:text-sm focus:text-text-primary focus:ring-1 focus:ring-border-default"
      >
        Skip to content
      </a>

      <div className="hidden w-56 shrink-0 border-r border-border-subtle bg-surface-sunken lg:block">
        <NavRail />
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {topBanner}

        <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border-subtle bg-surface-base px-3">
          <Button
            variant="ghost"
            size="icon-sm"
            className="lg:hidden"
            aria-label="Open navigation"
            onClick={() => setNavOpen(true)}
          >
            <Menu className="size-4" />
          </Button>

          {headerWorkspace}

          {/* A button that reads as a search field. It is not an input, because typing
              happens in the palette's own input a keystroke later, and a fake field you
              can type into that then throws the first character away is worse than
              honest affordance. */}
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="flex min-h-8 w-full max-w-64 items-center gap-2 rounded-md bg-surface-control px-2.5 py-1 text-xs text-text-faint ring-1 ring-border-subtle ring-inset transition-colors hover:text-text-secondary hover:ring-border-default"
          >
            <Search className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-left">Search or run a command</span>
            <KeySequence keys={['mod', 'K']} />
          </button>

          <LiveQuotaHeader />
        </header>

        {/* `min-h-0` so a child that scrolls does so inside this column, not the page. */}
        <main id="console-main" className="min-h-0 flex-1 overflow-hidden">
          {children}
        </main>
      </div>

      <Dialog open={navOpen} onOpenChange={setNavOpen}>
        <DialogContent
          showClose={false}
          aria-describedby={undefined}
          className="top-0 left-0 h-dvh max-h-dvh w-64 max-w-[85vw] translate-x-0 translate-y-0 gap-0 rounded-none bg-surface-sunken p-0 data-[state=closed]:slide-out-to-left-8 data-[state=open]:slide-in-from-left-8 lg:hidden"
        >
          <DialogTitle className="sr-only">Console sections</DialogTitle>
          <NavRail onNavigate={() => setNavOpen(false)} />
        </DialogContent>
      </Dialog>

      <CommandPalette />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />

      <BuildTemplateDialog
        open={dialog === 'build-template'}
        onOpenChange={dismiss}
        onStarted={(job) => {
          closeDialog()
          // The catalogue watches builds through the URL, so handing it the ids is the
          // same as landing on the page that was already watching this build.
          void navigate({
            to: '/templates',
            search: { kind: 'template', template: job.templateId, build: job.buildId },
          })
        }}
      />
      <CreateVolumeDialog
        open={dialog === 'create-volume'}
        onOpenChange={dismiss}
        onCreated={(volume) => {
          closeDialog()
          void navigate({ to: '/volumes', search: { volume: volume.volumeId } })
        }}
      />
      <CreateKeyDialog
        open={dialog === 'create-key'}
        onOpenChange={dismiss}
        onCreated={(created) => {
          closeDialog()
          // Landing on the keys page with the new key selected: the panel is where
          // the operator confirms the key exists and sees what it will cost.
          void navigate({ to: '/keys', search: { key: created.keyId } })
        }}
      />
    </div>
  )
}

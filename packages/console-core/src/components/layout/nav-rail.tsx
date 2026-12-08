import { CONSOLE_HOME_PATH } from '../../lib/console-home'
import { BrandMark } from '../brand-mark'
import { Badge } from '../ui/badge'
import { useConsoleRuntime } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'

import { CORE_NAV, NAV } from './nav'
import { NotificationButton } from './notification-button'

/**
 * The navigation list itself, independent of where it is shown.
 *
 * Rendered twice: fixed at `lg` and above, and inside a drawer below it. Real `<Link>`s
 * either way, so middle-click and copy-link keep working and the browser's history stays
 * authoritative — the mobile version is the same navigation, not a lesser one.
 */
export function NavRail({ onNavigate }: { onNavigate?: () => void }) {
  const runtime = useConsoleRuntime()
  const items = runtime.navItems ?? (runtime.edition === 'oss' ? CORE_NAV : NAV)
  const accountMenuSlot = runtime.slots?.accountMenu
  const accountMenu =
    typeof accountMenuSlot === 'function' ? accountMenuSlot({ onNavigate }) : (accountMenuSlot ?? null)

  return (
    <nav
      aria-label="Console sections"
      className="flex h-full flex-col px-2 py-3"
    >
      <ConsoleLink
        to={CONSOLE_HOME_PATH}
        onClick={onNavigate}
        className="mb-3 flex shrink-0 items-center gap-2 px-2"
        aria-label="Corevelos console"
      >
        <BrandMark className="size-6 shrink-0" id="rail" />
        <span className="text-base font-semibold tracking-tight text-text-primary">Corevelos</span>
      </ConsoleLink>

      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
        {items.map(({ to, label, icon: Icon, badge }) => (
          <ConsoleLink
            key={to}
            to={to}
            onClick={onNavigate}
            // Keep the parent section active while one of its child routes is open.
            activeOptions={{ exact: false }}
            className="group flex min-h-8.5 shrink-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-text-secondary ring-1 ring-transparent ring-inset transition-colors hover:bg-surface-hover hover:text-text-primary aria-[current=page]:bg-surface-active aria-[current=page]:font-medium aria-[current=page]:text-text-primary aria-[current=page]:ring-border-default"
          >
            <Icon className="size-4 shrink-0 text-text-muted group-aria-[current=page]:text-brand-500" />
            <span className="truncate">{label}</span>
            {badge === undefined ? null : (
              <Badge variant="agent" className="ml-auto">
                {badge}
              </Badge>
            )}
          </ConsoleLink>
        ))}
      </div>

      <div className="mt-2 flex shrink-0 items-center justify-between gap-1 border-t border-border-subtle pt-2">
        {accountMenu}
        <NotificationButton />
      </div>
    </nav>
  )
}

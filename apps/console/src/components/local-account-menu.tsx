import { LogOut, Settings, Shield } from 'lucide-react'

import { Button } from '@corevelos/console-core/components/ui/button'
import { ConsoleLink } from '@corevelos/console-core/runtime/console-link'
import { useLocalAuthStore } from '@/lib/local-auth'

export function LocalAccountMenu({ onNavigate }: { onNavigate?: () => void }) {
  const mode = useLocalAuthStore((s) => s.mode)
  const user = useLocalAuthStore((s) => s.user)
  const signOut = useLocalAuthStore((s) => s.signOut)

  return (
    <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5">
      <div className="flex items-center gap-2 px-2 py-1 text-xs text-text-secondary">
        <Shield className="size-3.5 shrink-0 text-text-faint" aria-hidden />
        <span className="truncate font-medium" title={user?.email ?? 'Local operator'}>
          {user?.email ?? 'Local operator'}
        </span>
      </div>
      <div className="flex items-center gap-1 px-1">
        <Button variant="ghost" size="xs" className="flex-1 justify-start" asChild>
          <ConsoleLink to="/settings" onClick={onNavigate}>
            <Settings className="size-3.5" aria-hidden />
            Settings
          </ConsoleLink>
        </Button>
        {mode !== 'none' ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              onNavigate?.()
              void signOut()
            }}
            aria-label="Sign out"
            title="Sign out"
          >
            <LogOut className="size-3.5" aria-hidden />
          </Button>
        ) : null}
      </div>
    </div>
  )
}

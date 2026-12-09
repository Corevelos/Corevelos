import type { QueryClient } from '@tanstack/react-query'
import {
  createRootRouteWithContext,
  Link,
  Outlet,
  useRouterState,
} from '@tanstack/react-router'
import { useEffect, useMemo } from 'react'

import { AppShell } from '@corevelos/console-core/components/layout/app-shell'
import { CORE_NAV } from '@corevelos/console-core/components/layout/nav'
import { Alert } from '@corevelos/console-core/components/ui/alert'
import { Button } from '@corevelos/console-core/components/ui/button'
import { EmptyState } from '@corevelos/console-core/components/ui/empty-state'
import { ProjectPicker } from '@corevelos/console-core/features/workspace/project-picker'
import { describeError } from '@corevelos/console-core/lib/api/errors'
import { CONSOLE_HOME_PATH } from '@corevelos/console-core/lib/console-home'
import { documentTitle } from '@corevelos/console-core/lib/document-title'
import {
  ConsoleProvider,
  DEFAULT_OSS_FEATURES,
  type ConsoleRuntimeConfig,
} from '@corevelos/console-core/runtime/console-context'
import { LocalAccountMenu } from '@/components/local-account-menu'
import { OssRuntimeBanner } from '@/components/oss-runtime-banner'
import { LocalAuthScreen } from '@/features/auth/local-auth-screen'
import { useLocalAuthStore } from '@/lib/local-auth'

export interface RouterContext {
  queryClient: QueryClient
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: OssRootLayout,
  errorComponent: RouteError,
  notFoundComponent: RouteNotFound,
})

function OssRootLayout() {
  const hydrated = useLocalAuthStore((s) => s.hydrated)
  const authenticated = useLocalAuthStore((s) => s.authenticated)
  const user = useLocalAuthStore((s) => s.user)
  const signOut = useLocalAuthStore((s) => s.signOut)
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  useEffect(() => {
    document.title = documentTitle(pathname)
  }, [pathname])

  const consoleRuntime = useMemo<ConsoleRuntimeConfig>(
    () => ({
      edition: 'oss',
      features: DEFAULT_OSS_FEATURES,
      navItems: CORE_NAV,
      session: {
        authenticated,
        scopeId: user?.id ?? null,
        actorLabel: user?.email ?? null,
        signOut: () => {
          void signOut()
        },
      },
      slots: {
        topBanner: <OssRuntimeBanner />,
        headerWorkspace: <ProjectPicker />,
        accountMenu: ({ onNavigate }) => <LocalAccountMenu onNavigate={onNavigate} />,
      },
    }),
    [authenticated, user?.id, user?.email, signOut],
  )

  if (!hydrated) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-surface-base text-sm text-text-muted" role="status">
        Checking session…
      </div>
    )
  }

  if (!authenticated) {
    return <LocalAuthScreen />
  }

  return (
    <ConsoleProvider value={consoleRuntime}>
      <AppShell>
        <Outlet />
      </AppShell>
    </ConsoleProvider>
  )
}

function RouteError({ error, reset }: { error: Error; reset: () => void }) {
  const { title, hint } = describeError(error)
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="flex w-full max-w-md flex-col gap-3">
        <Alert variant="danger" title={title}>
          {hint ?? 'The view could not be rendered.'}
        </Alert>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={reset}>
            Try again
          </Button>
          <Button variant="ghost" size="sm" asChild>
            <Link to={CONSOLE_HOME_PATH} search={{}}>Back to machines</Link>
          </Button>
        </div>
      </div>
    </div>
  )
}

function RouteNotFound() {
  return (
    <div className="flex h-full items-center justify-center p-8">
      <EmptyState
        title="No such page"
        description="That URL does not match any console route."
        action={
          <Button variant="secondary" size="sm" asChild>
            <Link to={CONSOLE_HOME_PATH} search={{}}>Back to machines</Link>
          </Button>
        }
      />
    </div>
  )
}

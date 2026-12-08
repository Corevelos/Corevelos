import { QueryClientProvider } from '@tanstack/react-query'
import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { BrandLockup } from '@corevelos/console-core/components/brand-mark'
import { Toaster } from '@corevelos/console-core/components/ui/toaster'
import { TooltipProvider } from '@corevelos/console-core/components/ui/tooltip'
import { bindVelosSession } from '@corevelos/console-core/features/velos/lifecycle'
import { describeError } from '@corevelos/console-core/lib/api/errors'
import { createQueryClient } from '@corevelos/console-core/lib/api/query-client'
import { initTheme } from '@corevelos/console-core/lib/preferences'
import { useConsoleSessionStore } from '@corevelos/console-core/runtime/session-bridge'
import { initOssConsoleRuntime, useLocalAuthStore } from '@/lib/local-auth'

import { routeTree } from './routeTree.gen'
import './styles/global.css'

initOssConsoleRuntime()

const queryClient = createQueryClient((error) => {
  const { title } = describeError(error)
  void useLocalAuthStore.getState().signOut(title)
})
bindVelosSession(queryClient, useConsoleSessionStore)

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPendingMs: 300,
  defaultPendingMinMs: 400,
  trailingSlash: 'never',
  scrollRestoration: true,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

const container = document.getElementById('root')
if (container === null) throw new Error('index.html is missing #root')

initTheme()
const root = createRoot(container)

function BootstrapScreen() {
  return (
    <main
      className="flex min-h-[100dvh] items-center justify-center bg-surface-base px-6"
      aria-busy="true"
    >
      <div className="flex flex-col items-center gap-5" aria-hidden="true">
        <BrandLockup />
        <span className="size-5 animate-spin rounded-full border-2 border-border-default border-t-brand-500 motion-reduce:animate-none" />
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        Loading Corevelos console
      </span>
    </main>
  )
}

root.render(<BootstrapScreen />)
void useLocalAuthStore
  .getState()
  .hydrate()
  .finally(() => {
    root.render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <RouterProvider router={router} />
            <Toaster />
          </TooltipProvider>
        </QueryClientProvider>
      </StrictMode>,
    )
  })

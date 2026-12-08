import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import type { AnchorHTMLAttributes, ReactNode } from 'react'

import { useConsoleRuntime, type ConsoleNavigateOptions } from './console-context'

export interface ConsoleLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string
  params?: Record<string, string>
  search?: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>)
  hash?: string
  replace?: boolean
  activeOptions?: { exact?: boolean; includeSearch?: boolean; includeHash?: boolean }
  children?: ReactNode
}

/**
 * Shell-agnostic navigation link used inside shared core console components.
 * Binds cleanly to TanStack Router's `<Link>` in both OSS and Cloud shells
 * without coupling core components to any shell's generated `routeTree.gen.ts`.
 */
export function ConsoleLink({
  to,
  params,
  search,
  hash,
  replace,
  activeOptions,
  children,
  ...rest
}: ConsoleLinkProps) {
  return (
    <Link
      to={to as never}
      {...(params === undefined ? {} : { params: params as never })}
      {...(search === undefined ? {} : { search: search as never })}
      {...(hash === undefined ? {} : { hash })}
      {...(replace === undefined ? {} : { replace })}
      {...(activeOptions === undefined ? {} : { activeOptions })}
      {...rest}
    >
      {children}
    </Link>
  )
}

/**
 * Shell-agnostic imperative navigator for shared core console components.
 * Uses `<ConsoleProvider>`'s `navigate` override when provided, else TanStack Router.
 */
export function useConsoleNavigate() {
  const runtime = useConsoleRuntime()
  const routerNavigate = useNavigate()

  return (options: ConsoleNavigateOptions): Promise<void> => {
    if (runtime.navigate) {
      runtime.navigate(options)
      return Promise.resolve()
    }
    return Promise.resolve(
      routerNavigate({
        ...(options.to === undefined ? {} : { to: options.to }),
        ...(options.params === undefined ? {} : { params: options.params }),
        ...(options.search === undefined ? {} : { search: options.search }),
        ...(options.hash === undefined ? {} : { hash: options.hash }),
        ...(options.replace === undefined ? {} : { replace: options.replace }),
      } as never),
    )
  }
}

/** Shell-agnostic search params reader for shared core components. */
export function useConsoleSearch<T extends Record<string, unknown> = Record<string, unknown>>(): T {
  return useSearch({ strict: false } as never) as unknown as T
}

import * as TabsPrimitive from '@radix-ui/react-tabs'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * Tabs.
 *
 * The workspace drives these from a URL search param (`?tab=`) rather than internal
 * state, so a tab is deep-linkable — console guardrail 2. That means passing `value`
 * and `onValueChange`, not `defaultValue`.
 *
 * `forceMount` on a `TabsContent` is the one thing worth knowing here: the terminal
 * panel must keep its xterm instance and scrollback alive while another tab is
 * shown, so it stays mounted and is hidden with CSS instead.
 */
export const Tabs = TabsPrimitive.Root

export function TabsList({
  className,
  variant = 'default',
  ...props
}: ComponentPropsWithRef<typeof TabsPrimitive.List> & { variant?: 'default' | 'workspace' }) {
  return (
    <TabsPrimitive.List
      className={cn(
        variant === 'workspace'
          ? 'inline-flex min-w-max items-center gap-1 bg-surface-base'
          : 'inline-flex min-h-8 items-center gap-0.5 rounded-md bg-surface-sunken p-0.5 ring-1 ring-border-subtle ring-inset',
        className,
      )}
      {...props}
    />
  )
}

export function TabsTrigger({
  className,
  variant = 'default',
  ...props
}: ComponentPropsWithRef<typeof TabsPrimitive.Trigger> & { variant?: 'default' | 'workspace' }) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'inline-flex items-center font-medium whitespace-nowrap text-text-muted transition-colors hover:text-text-primary disabled:pointer-events-none disabled:opacity-50 data-[state=active]:text-text-primary [&_svg:not([class*=size-])]:size-3.5',
        variant === 'workspace'
          ? 'min-h-9 gap-2 rounded-lg border border-transparent px-3 py-1.5 text-sm hover:bg-secondary-bg-hover focus-visible:bg-secondary-bg-hover data-[state=active]:border-border-default data-[state=active]:bg-secondary-bg data-[state=active]:hover:bg-secondary-bg-hover'
          : 'min-h-7 gap-1.5 rounded-sm px-2.5 py-1 text-xs data-[state=active]:bg-surface-raised data-[state=active]:shadow-sm',
        className,
      )}
      {...props}
    />
  )
}

export function TabsContent({
  className,
  ...props
}: ComponentPropsWithRef<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      className={cn('min-h-0 flex-1 outline-hidden data-[state=inactive]:hidden', className)}
      {...props}
    />
  )
}

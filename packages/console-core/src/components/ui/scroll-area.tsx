import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A scroll region with a styled scrollbar.
 *
 * Not for the virtualized lists. `@tanstack/react-virtual` measures a real scrolling
 * element, and Radix's viewport wraps the content in an extra div whose size it
 * controls — pointing a virtualizer at it produces wrong offsets. Use a plain
 * `overflow-auto` element there; the global scrollbar styling already applies.
 */
export function ScrollArea({
  className,
  children,
  viewportClassName,
  orientation = 'vertical',
  ...props
}: ComponentPropsWithRef<typeof ScrollAreaPrimitive.Root> & {
  viewportClassName?: string
  orientation?: 'vertical' | 'horizontal' | 'both'
}) {
  return (
    <ScrollAreaPrimitive.Root
      className={cn('relative overflow-hidden', className)}
      scrollHideDelay={400}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        className={cn('size-full [&>div]:!block', viewportClassName)}
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      {orientation !== 'horizontal' ? <ScrollBar orientation="vertical" /> : null}
      {orientation !== 'vertical' ? <ScrollBar orientation="horizontal" /> : null}
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  )
}

export function ScrollBar({
  className,
  orientation = 'vertical',
  ...props
}: ComponentPropsWithRef<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>) {
  return (
    <ScrollAreaPrimitive.ScrollAreaScrollbar
      orientation={orientation}
      className={cn(
        'flex touch-none p-0.5 transition-opacity select-none data-[state=hidden]:opacity-0',
        orientation === 'vertical' ? 'h-full w-2.5' : 'h-2.5 w-full flex-col',
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.ScrollAreaThumb className="relative flex-1 rounded-full bg-border-strong hover:bg-text-faint" />
    </ScrollAreaPrimitive.ScrollAreaScrollbar>
  )
}

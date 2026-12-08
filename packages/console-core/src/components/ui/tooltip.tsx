import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import type { ComponentPropsWithRef, ReactNode } from 'react'
import { Fragment, isValidElement } from 'react'

import { cn } from '../../lib/utils'

/**
 * Hover and focus hints.
 *
 * `TooltipProvider` is mounted once at the app root, so the delay is consistent and
 * moving between two icon buttons does not re-wait — Radix skips the delay while a
 * tooltip is already open in the same provider.
 *
 * A tooltip must never be the only place information lives: it is unreachable on
 * touch and invisible to a mouse user who does not hover. Icon-only buttons still
 * need an `aria-label` of their own.
 */
export const TooltipProvider = TooltipPrimitive.Provider
export const TooltipRoot = TooltipPrimitive.Root
export const TooltipTrigger = TooltipPrimitive.Trigger

export function TooltipContent({
  className,
  sideOffset = 6,
  children,
  ...props
}: ComponentPropsWithRef<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        sideOffset={sideOffset}
        className={cn(
          'z-50 max-w-64 origin-(--radix-tooltip-content-transform-origin) rounded-md bg-surface-inverted px-2 py-1 text-xs text-text-inverted shadow-overlay',
          'data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95',
          'data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
          className,
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="fill-surface-inverted" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

/** The whole pattern in one element, for the common case. */
export function Tooltip({
  content,
  children,
  side,
  align,
}: {
  content: ReactNode
  children: ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
}) {
  if (content === null || content === undefined || content === '') return <>{children}</>

  /**
   * The trigger slings its props onto the child with `asChild`, so the child has
   * to be exactly one element Radix's Slot can merge into. A string ("5 minutes
   * ago"), an array, a conditional that can render null — any of these once
   * crashed the whole view with "Primitive.button failed to slot onto its
   * children". Anything that is not one plain element gets a `<span>` to carry
   * it; a Fragment is an element but not one Slot can merge into, so it gets
   * the span too.
   */
  const trigger = isValidElement(children) && children.type !== Fragment
    ? children
    : <span>{children}</span>

  return (
    <TooltipRoot>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side={side} align={align}>
        {content}
      </TooltipContent>
    </TooltipRoot>
  )
}

import * as PopoverPrimitive from '@radix-ui/react-popover'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A floating panel that takes focus — filters, the timeout picker.
 *
 * Use this when the contents are interactive. A tooltip is for text that must not
 * trap focus, and a dropdown menu is for a list of commands; picking the wrong one
 * of the three is what makes keyboard navigation feel broken.
 */
export const Popover = PopoverPrimitive.Root
export const PopoverTrigger = PopoverPrimitive.Trigger
export const PopoverAnchor = PopoverPrimitive.Anchor
export const PopoverClose = PopoverPrimitive.Close

export function PopoverContent({
  className,
  align = 'start',
  sideOffset = 6,
  ...props
}: ComponentPropsWithRef<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        align={align}
        sideOffset={sideOffset}
        className={cn(
          'z-50 w-72 origin-(--radix-popover-content-transform-origin) rounded-md bg-surface-control p-3 shadow-overlay ring-1 ring-border-default outline-none focus:outline-none focus-visible:outline-none',
          'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
          'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}

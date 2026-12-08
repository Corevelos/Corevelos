import * as SwitchPrimitive from '@radix-ui/react-switch'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * An on/off toggle that takes effect immediately — metrics sampling, log follow.
 *
 * For anything that needs a submit step, use a checkbox pattern instead: a switch
 * that does not act until you press Save misreports the current state.
 */
export function Switch({
  className,
  ...props
}: ComponentPropsWithRef<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        'peer inline-flex h-5 w-9 shrink-0 items-center rounded-full ring-1 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        'data-[state=unchecked]:bg-surface-active data-[state=unchecked]:ring-control-border',
        'data-[state=checked]:bg-brand-500 data-[state=checked]:ring-brand-500',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          'pointer-events-none block size-4 rounded-full bg-ink-50 shadow-sm transition-transform',
          'data-[state=unchecked]:translate-x-0.5 data-[state=checked]:translate-x-[1.125rem]',
        )}
      />
    </SwitchPrimitive.Root>
  )
}

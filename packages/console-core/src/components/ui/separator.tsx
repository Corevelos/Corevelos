import * as SeparatorPrimitive from '@radix-ui/react-separator'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A rule. Defaults to decorative, which removes it from the accessibility tree —
 * correct for a line between toolbar buttons. Pass `decorative={false}` only when
 * the line is the sole thing marking a boundary between groups.
 */
export function Separator({
  className,
  orientation = 'horizontal',
  decorative = true,
  ...props
}: ComponentPropsWithRef<typeof SeparatorPrimitive.Root>) {
  return (
    <SeparatorPrimitive.Root
      orientation={orientation}
      decorative={decorative}
      className={cn(
        'shrink-0 bg-border-subtle',
        orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px',
        className,
      )}
      {...props}
    />
  )
}

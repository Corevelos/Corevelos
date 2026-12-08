import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A keyboard key. `<kbd>` because that is what it is — the element already carries
 * the meaning, so no ARIA is needed on top.
 */
export function Kbd({ className, ...props }: ComponentPropsWithRef<'kbd'>) {
  return (
    <kbd
      className={cn(
        'inline-flex min-h-5.5 min-w-5.5 items-center justify-center rounded-xs bg-surface-hover px-1.5 font-mono text-[0.75rem] text-text-muted ring-1 ring-border-default ring-inset',
        className,
      )}
      {...props}
    />
  )
}

import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A placeholder for content that is on its way.
 *
 * Only worth using where the real layout is already known — a table row, a metric
 * tile. For an unknown shape a spinner is more honest than a rectangle that turns
 * out to be the wrong size.
 */
export function Skeleton({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return (
    <div
      className={cn('animate-pulse rounded-md bg-surface-hover', className)}
      aria-hidden
      {...props}
    />
  )
}

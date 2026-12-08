import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { cn } from '../../lib/utils'

/**
 * What a list shows when it is empty.
 *
 * Deliberately distinguishes "nothing here yet" from "nothing matches your filter":
 * the first wants a create button, the second wants a clear-filters button, and
 * showing the wrong one is how an operator concludes the fleet is gone.
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon
  title: string
  description?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 px-6 py-12 text-center',
        className,
      )}
    >
      {Icon === undefined ? null : (
        <span
          className="flex size-10 items-center justify-center rounded-lg bg-surface-hover text-text-faint"
          aria-hidden
        >
          <Icon className="size-5" />
        </span>
      )}
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-sm font-medium text-text-primary">{title}</p>
        {description === undefined ? null : (
          <p className="text-sm text-text-muted">{description}</p>
        )}
      </div>
      {action}
    </div>
  )
}

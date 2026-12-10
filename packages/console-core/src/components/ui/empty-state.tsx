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

export interface ResourceEmptyHighlight {
  icon: LucideIcon
  title: string
  description: string
}

/**
 * Enterprise zero-data onboarding card for primary resource pages (Volumes,
 * Snapshots, API keys, Schedules, Webhooks). Replaces cramped centered prose
 * with a left-aligned summary + action header and a 3-column capability strip.
 */
export function ResourceEmptyState({
  icon: Icon,
  title,
  description,
  action,
  highlights,
  className,
}: {
  icon: LucideIcon
  title: string
  description: ReactNode
  action?: ReactNode
  highlights: readonly ResourceEmptyHighlight[]
  className?: string
}) {
  return (
    <section
      aria-label={title}
      className={cn(
        'overflow-hidden rounded-xl border border-border-default bg-secondary-bg',
        className,
      )}
    >
      <div className="flex flex-col gap-4 px-5 py-6 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-7">
        <div className="flex min-w-0 items-start gap-3.5">
          <span
            className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-surface-base text-tone-brand"
            aria-hidden
          >
            <Icon className="size-5" />
          </span>
          <div className="min-w-0 space-y-1">
            <h2 className="text-base font-semibold tracking-tight text-text-primary">{title}</h2>
            <p className="max-w-xl text-sm leading-relaxed text-text-muted">{description}</p>
          </div>
        </div>
        {action ? <div className="shrink-0 sm:pl-4">{action}</div> : null}
      </div>

      {highlights.length > 0 ? (
        <dl className="grid divide-y divide-border-subtle border-t border-border-subtle bg-surface-base/40 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {highlights.map(({ icon: HighlightIcon, title: itemTitle, description: itemDesc }) => (
            <div key={itemTitle} className="flex flex-col gap-1.5 px-5 py-4 sm:px-6">
              <dt className="flex items-center gap-2 text-xs font-medium text-text-primary">
                <HighlightIcon className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                <span>{itemTitle}</span>
              </dt>
              <dd className="text-xs leading-relaxed text-text-muted">{itemDesc}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  )
}

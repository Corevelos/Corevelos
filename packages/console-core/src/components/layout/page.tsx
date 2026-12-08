import type { ComponentPropsWithRef } from 'react'
import { cn } from '../../lib/utils'

/** The page plane stays quiet; raised surfaces belong to related content. */
export function PageShell({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return <div className={cn('flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface-base', className)} {...props} />
}

/** First slot: heading and description. Remaining slots: page-level actions. */
export function PageHeader({ className, ...props }: ComponentPropsWithRef<'header'>) {
  return <header className={cn(
    'flex shrink-0 flex-wrap items-center gap-3 border-b border-border-subtle bg-surface-base px-4 py-4 sm:px-5',
    '[&>div:first-child]:min-w-0 [&>div:first-child]:flex-1 [&>div:first-child]:gap-0 [&_h1]:text-xl [&_h1]:font-semibold [&_h1]:tracking-tight [&_h1]:text-text-primary [&_p]:mt-1 [&_p]:text-sm [&_p]:text-text-muted [&_p]:leading-normal',
    className,
  )} {...props} />
}

/**
 * One bounded scroller with normal block flow inside. Panels and tables must
 * contribute their full height, rather than shrinking and clipping long lists.
 * Constrain content width for forms/charts without changing the page frame.
 */
export function PageBody({ className, contentClassName, children, ...props }: ComponentPropsWithRef<'section'> & { contentClassName?: string }) {
  return <section tabIndex={0} aria-label="Page content" className={cn('min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]', className)} {...props}>
    <div className={cn('mx-auto w-full space-y-4 p-4 sm:p-5', contentClassName)}>{children}</div>
  </section>
}

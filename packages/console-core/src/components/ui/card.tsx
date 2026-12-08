import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A raised panel.
 *
 * Cards stay in the page plane. A quiet edge separates them from the base
 * surface; shadows are reserved for menus and dialogs that truly overlay content.
 */
export function Card({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col rounded-lg bg-surface-raised ring-1 ring-border-subtle',
        className,
      )}
      {...props}
    />
  )
}

export function CardHeader({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return (
    <div
      className={cn('flex items-start justify-between gap-3 px-4 pt-4 pb-3', className)}
      {...props}
    />
  )
}

export function CardTitle({ className, ...props }: ComponentPropsWithRef<'h3'>) {
  return <h3 className={cn('text-base font-semibold text-text-primary', className)} {...props} />
}

export function CardDescription({ className, ...props }: ComponentPropsWithRef<'p'>) {
  return <p className={cn('max-w-[70ch] text-sm text-text-muted', className)} {...props} />
}

export function CardContent({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return <div className={cn('px-4 pb-4', className)} {...props} />
}

export function CardFooter({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return (
    <div
      className={cn(
        'mt-auto flex items-center gap-2 border-t border-border-subtle px-4 py-3',
        className,
      )}
      {...props}
    />
  )
}

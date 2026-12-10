import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A plain data table, for the lists that are bounded — snapshots, templates, an
 * activity feed page. The fleet table is virtualized and built from divs instead,
 * because a virtualizer needs to control row positioning itself.
 *
 * `<table>` and not a grid of divs: the header/cell relationship is what lets a
 * screen reader read "State, running" instead of just "running".
 */
/** Secondary-surface table container; horizontal overflow never clips table rows. */
export function TableContainer({ className, ...props }: ComponentPropsWithRef<'div'>) {
  return <div role="region" aria-label="Scrollable table" tabIndex={0}
    className={cn('max-w-full min-w-0 overflow-x-auto rounded-lg border border-border-subtle bg-secondary-bg', className)} {...props} />
}

export function Table({ className, ...props }: ComponentPropsWithRef<'table'>) {
  return (
    <table
      className={cn('w-full caption-bottom border-collapse text-sm', className)}
      {...props}
    />
  )
}

export function TableHeader({ className, ...props }: ComponentPropsWithRef<'thead'>) {
  return <thead className={cn('bg-surface-base/50 [&_tr]:border-b [&_tr]:border-border-subtle', className)} {...props} />
}

export function TableBody({ className, ...props }: ComponentPropsWithRef<'tbody'>) {
  return (
    <tbody
      className={cn('[&_tr:not(:last-child)]:border-b [&_tr]:border-border-subtle', className)}
      {...props}
    />
  )
}

export function TableRow({ className, ...props }: ComponentPropsWithRef<'tr'>) {
  return (
    <tr
      className={cn(
        'transition-colors hover:bg-surface-hover data-[state=selected]:bg-surface-selected',
        className,
      )}
      {...props}
    />
  )
}

export function TableHead({ className, ...props }: ComponentPropsWithRef<'th'>) {
  return (
    <th
      className={cn(
        'min-h-9 px-3 py-2 text-left align-middle text-xs font-medium whitespace-nowrap text-text-faint',
        className,
      )}
      {...props}
    />
  )
}

export function TableCell({ className, ...props }: ComponentPropsWithRef<'td'>) {
  return (
    <td className={cn('px-3 py-2.5 align-middle text-text-secondary', className)} {...props} />
  )
}

export function TableCaption({ className, ...props }: ComponentPropsWithRef<'caption'>) {
  return <caption className={cn('mt-3 text-xs text-text-muted', className)} {...props} />
}

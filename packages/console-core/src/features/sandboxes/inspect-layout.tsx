import type { ReactNode } from 'react'

import { controlGroupClassName } from '../../components/ui/control-styles'
import { cn } from '../../lib/utils'

export function InspectSection({ title, action, children, className }: {
  title: string
  action?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cn(controlGroupClassName, 'min-w-0 bg-secondary-bg', className)} aria-label={title}>
      <header className="flex min-h-12 items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
        <h2 className="text-sm font-semibold text-text-primary">{title}</h2>
        {action}
      </header>
      <div className="p-4">{children}</div>
    </section>
  )
}

export function InspectRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 first:pt-0 last:pb-0 sm:grid-cols-[8.5rem_minmax(0,1fr)] sm:gap-4">
      <dt className="min-w-0 text-xs leading-5 break-words text-text-muted">{label}</dt>
      <dd className="min-w-0 text-sm leading-5 break-words text-text-secondary">{children}</dd>
    </div>
  )
}

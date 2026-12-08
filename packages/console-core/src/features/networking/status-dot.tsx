import type { ReactNode } from 'react'

import type { QuietStatusTone } from '../../lib/hosting-display'
import { cn } from '../../lib/utils'

const DOT_STYLES: Record<QuietStatusTone, { dot: string; text: string }> = {
  running: { dot: 'bg-state-running', text: 'text-state-running' },
  brand: { dot: 'bg-state-running', text: 'text-state-running' },
  error: { dot: 'bg-state-error', text: 'text-state-error' },
  info: { dot: 'bg-state-pausing animate-pulse motion-reduce:animate-none', text: 'text-state-pausing' },
  pausing: { dot: 'bg-state-pausing animate-pulse motion-reduce:animate-none', text: 'text-state-pausing' },
  paused: { dot: 'bg-state-paused', text: 'text-state-paused' },
  neutral: { dot: 'bg-text-muted', text: 'text-text-secondary' },
  outline: { dot: 'bg-text-faint', text: 'text-text-muted' },
  unknown: { dot: 'bg-text-faint', text: 'text-text-muted' },
}

/**
 * Minimal quiet-by-default status indicator using a 6px semantic dot and plain text
 * instead of heavy bordered pill badges.
 */
export function QuietStatus({
  tone,
  children,
  className,
}: {
  tone: QuietStatusTone
  children: ReactNode
  className?: string
}) {
  const style = DOT_STYLES[tone] ?? DOT_STYLES.neutral
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap', style.text, className)}>
      <span className={cn('size-1.5 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
      <span>{children}</span>
    </span>
  )
}

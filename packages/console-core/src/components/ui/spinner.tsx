import { cn } from '../../lib/utils'

/**
 * Indeterminate progress.
 *
 * A rotating ring rather than a pulsing dot, because it has to read as "working"
 * at 14px inside a button. `aria-hidden` by default: the accessible name for the
 * wait belongs to whatever contains the spinner — a button says "Creating…", the
 * table says "Loading sandboxes" — so announcing it twice is worse than not at all.
 */
export function Spinner({
  className,
  label,
}: {
  className?: string
  /** Set only when the spinner is the sole indication that something is happening. */
  label?: string
}) {
  return (
    <span
      className={cn(
        'inline-block size-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent',
        className,
      )}
      role={label === undefined ? undefined : 'status'}
      aria-hidden={label === undefined ? true : undefined}
      aria-label={label}
    />
  )
}

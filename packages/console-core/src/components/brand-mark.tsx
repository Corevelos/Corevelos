import { cn } from '../lib/utils'

const COREVELOS_LOGO_SRC = '/corevelos-logo.png'

/**
 * The Corevelos mark.
 *
 * The source is kept in `public` so the same production asset is used by the
 * dashboard, auth screens, callback screen, and favicon.
 */
export function BrandMark({
  className,
  id = 'app',
  title,
}: {
  className?: string
  id?: string
  /** Set when the mark stands alone; omit when a wordmark next to it names it. */
  title?: string
}) {
  return (
    <img
      src={COREVELOS_LOGO_SRC}
      className={cn('object-contain', className)}
      data-logo-instance={id}
      alt={title ?? ''}
      aria-hidden={title === undefined ? true : undefined}
      draggable={false}
    />
  )
}

/** The mark plus the name, for the sidebar header and the sign-in card. */
export function BrandLockup({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center gap-2', className)}>
      <BrandMark className="size-8 shrink-0" id="lockup" />
      <span className="text-xl font-semibold tracking-[-0.02em] text-text-primary">Corevelos</span>
    </span>
  )
}

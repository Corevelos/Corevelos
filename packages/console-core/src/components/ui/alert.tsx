import { cva, type VariantProps } from 'class-variance-authority'
import { CircleAlert, Info, Sparkles, TriangleAlert } from 'lucide-react'
import type { ComponentPropsWithRef, ReactNode } from 'react'

import { cn } from '../../lib/utils'

/**
 * An inline notice that stays on screen — a degraded capability, an upstream
 * failure, a warning before a destructive step.
 *
 * Toasts are for things that just happened; this is for a condition that is still
 * true. Each variant ships a default glyph, so the meaning survives for a reader who
 * cannot distinguish amber from rose.
 */
const alertVariants = cva('flex gap-3 rounded-md p-3 text-sm ring-1 ring-inset', {
  variants: {
    variant: {
      info: 'bg-info-500/10 text-tone-info ring-info-500/25',
      warn: 'bg-warn-500/10 text-tone-warning ring-warn-500/25',
      danger: 'bg-state-error-bg text-tone-danger ring-danger-500/25',
      neutral: 'bg-surface-hover text-text-secondary ring-border-subtle',
      /** For the sandbox-building agent's own surfaces, later. */
      agent: 'bg-agent-500/10 text-tone-agent ring-agent-500/25',
    },
  },
  defaultVariants: { variant: 'info' },
})

const defaultIcons = {
  info: Info,
  warn: TriangleAlert,
  danger: CircleAlert,
  neutral: Info,
  agent: Sparkles,
} as const

export interface AlertProps
  extends Omit<ComponentPropsWithRef<'div'>, 'title'>,
    VariantProps<typeof alertVariants> {
  /** Renders as the notice's heading. Shadows the DOM `title` attribute on purpose. */
  title?: ReactNode
  /** Pass `null` to drop the glyph, for a notice that is already inside one. */
  icon?: ReactNode | null
}

export function Alert({
  className,
  variant = 'info',
  title,
  icon,
  children,
  ...props
}: AlertProps) {
  const Fallback = defaultIcons[variant ?? 'info']

  return (
    <div
      // `alert` is assertive and interrupts; these are usually rendered as part of
      // the page, so `status` is the correct politeness for all but a live failure.
      role="status"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    >
      {icon === null ? null : (
        <span className="mt-px shrink-0" aria-hidden>
          {icon ?? <Fallback className="size-4" />}
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {title === undefined ? null : <p className="font-medium">{title}</p>}
        {children === undefined ? null : (
          <div className="text-text-secondary [&_a]:text-text-link [&_a]:underline">{children}</div>
        )}
      </div>
    </div>
  )
}

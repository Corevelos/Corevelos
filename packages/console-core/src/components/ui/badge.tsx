import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

/**
 * A small label for a status or a count.
 *
 * The `state` variants are tinted fills rather than solid ones so a table row full
 * of them stays readable. Colour is never the only signal — callers pair these with
 * a glyph and a word (WCAG 1.4.1), which is why there is no icon baked in here.
 */
export const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center gap-1.5 rounded-sm font-medium whitespace-nowrap [&_svg:not([class*=size-])]:size-3',
  {
    variants: {
      variant: {
        neutral: 'bg-surface-hover text-text-secondary ring-1 ring-border-subtle ring-inset',
        outline: 'text-text-muted ring-1 ring-border-default ring-inset',
        brand: 'bg-brand-500/14 text-tone-brand ring-1 ring-brand-500/30 ring-inset',
        running: 'bg-state-running-bg text-state-running ring-1 ring-state-running/25 ring-inset',
        paused: 'bg-state-paused-bg text-state-paused ring-1 ring-state-paused/25 ring-inset',
        pausing: 'border border-secondary-border bg-secondary-tint text-secondary-luminous hover:bg-secondary-hover',
        cyan: 'border border-secondary-border bg-secondary-tint text-secondary-luminous hover:bg-secondary-hover',
        error: 'bg-state-error-bg text-state-error ring-1 ring-state-error/25 ring-inset',
        unknown: 'bg-state-unknown-bg text-state-unknown ring-1 ring-border-subtle ring-inset',
        info: 'bg-info-500/14 text-tone-info ring-1 ring-info-500/30 ring-inset',
        /** Reserved for the future sandbox-building agent's surfaces. */
        agent: 'bg-agent-500/14 text-tone-agent ring-1 ring-agent-500/30 ring-inset',
      },
      size: {
        sm: 'min-h-5.5 px-2 py-0.5 text-[0.75rem]',
        md: 'min-h-6.5 px-2.5 py-0.5 text-xs',
      },
    },
    defaultVariants: { variant: 'neutral', size: 'sm' },
  },
)

export interface BadgeProps
  extends ComponentPropsWithRef<'span'>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, size, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant, size }), className)} {...props} />
}

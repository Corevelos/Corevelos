import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

import { Spinner } from './spinner'

/**
 * The console's button.
 *
 * No focus styling here: `global.css` gives every `:focus-visible` element the same
 * ring, so per-component rings would only drift apart. Adding one back is a
 * regression, not an improvement.
 *
 * `loading` exists because almost every button in this app fires a mutation. It
 * disables the button, swaps a spinner in for the leading icon, and marks the
 * element `aria-busy`, so the "in flight" state cannot be forgotten at a call site.
 */
export const buttonVariants = cva(
  'inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*=size-])]:size-4',
  {
    variants: {
      variant: {
        primary: 'bg-primary text-text-on-brand font-semibold tracking-[-0.01em] hover:bg-primary-hover active:bg-primary-active',
        cyan: 'border border-secondary-border bg-secondary-tint text-secondary-luminous hover:bg-secondary-hover',
        secondary:
          'bg-surface-hover text-text-primary ring-1 ring-border-default ring-inset hover:bg-surface-active active:bg-surface-selected',
        outline:
          'text-text-secondary ring-1 ring-border-strong ring-inset hover:bg-surface-hover hover:text-text-primary active:bg-surface-active',
        ghost:
          'text-text-secondary hover:bg-surface-hover hover:text-text-primary active:bg-surface-active',
        /** Reserved for the irreversible ones: delete, rollback. */
        danger:
          'bg-danger-600 text-ink-50 hover:bg-danger-500 active:bg-danger-900',
        link: 'text-text-link underline-offset-4 hover:underline',
      },
      size: {
        xs: 'min-h-7 gap-1.5 px-2.5 py-1 text-xs',
        sm: 'min-h-8 px-3 py-1.5 text-sm',
        md: 'min-h-9 px-4 py-2 text-sm',
        lg: 'min-h-10 px-5 py-2 text-base',
        icon: 'size-9',
        'icon-sm': 'size-8',
        'icon-xs': 'size-7',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'md' },
  },
)

export interface ButtonProps
  extends ComponentPropsWithRef<'button'>,
    VariantProps<typeof buttonVariants> {
  /** Renders the child as the button, for router links and menu triggers. */
  asChild?: boolean
  loading?: boolean
}

export function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  /*
   * `asChild` and `loading` are mutually exclusive in practice: a Slot has exactly
   * one child, so injecting a spinner alongside it would throw. A link that needs a
   * pending state should render a Button with an icon instead.
   */
  if (asChild) {
    return (
      <Slot className={cn(buttonVariants({ variant, size }), className)} {...props}>
        {children}
      </Slot>
    )
  }

  return (
    <button
      // Defaults to `button`: a stray submit inside the create dialog's form is a
      // far more likely bug than a forgotten `type="submit"`, which fails loudly.
      type="button"
      className={cn(buttonVariants({ variant, size }), className)}
      disabled={disabled === true || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  )
}

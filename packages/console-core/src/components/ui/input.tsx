import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

import { dialogTextFieldClassName } from './control-styles'

/**
 * Text and number inputs.
 *
 * `aria-invalid` drives the error styling rather than a boolean prop, so the visual
 * state and the state announced to a screen reader cannot disagree.
 * Keep the resting border and background unchanged on focus; suppress only
 * the extra outline. Do not introduce a focus background or glow.
 */
export const inputClassName =
  'flex min-h-9 w-full min-w-0 rounded-md bg-surface-control px-3 py-1.5 text-sm max-md:text-base text-text-primary shadow-none ring-1 ring-control-border ring-inset transition-colors placeholder:text-text-muted hover:ring-control-border-hover focus:outline-none focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:ring-danger-500'

export function Input({ className, type = 'text', ...props }: ComponentPropsWithRef<'input'>) {
  return <input type={type} className={cn(inputClassName, dialogTextFieldClassName, className)} {...props} />
}

export function Textarea({ className, ...props }: ComponentPropsWithRef<'textarea'>) {
  return (
    <textarea
      className={cn(inputClassName, dialogTextFieldClassName, 'h-auto min-h-20 resize-y py-2 font-mono', className)}
      {...props}
    />
  )
}

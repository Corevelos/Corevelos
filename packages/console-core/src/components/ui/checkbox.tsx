import { Check, Minus } from 'lucide-react'
import type { ComponentPropsWithRef } from 'react'

import { cn } from '../../lib/utils'

export interface CheckboxProps extends Omit<ComponentPropsWithRef<'input'>, 'type'> {
  /** Shows the mixed mark; the native input's `indeterminate` flag is kept in sync too. */
  indeterminate?: boolean
}

/**
 * Native checkbox styled with the console's surfaces.
 *
 * The real `<input type="checkbox">` stays in the DOM so keyboard toggling and
 * screen-reader semantics belong to the browser; the check and mixed marks are
 * our own so they read the same in dark and light themes instead of inheriting
 * OS chrome. Rows and toolbars use this for bulk selection, not for forms that
 * need a submit step.
 */
export function Checkbox({ className, indeterminate = false, checked, ...props }: CheckboxProps) {
  const { ref, ...inputProps } = props
  const active = checked === true || indeterminate
  return (
    <span
      data-state={indeterminate ? 'indeterminate' : checked === true ? 'checked' : 'unchecked'}
      className={cn('relative inline-flex size-4 shrink-0 items-center justify-center', className)}
    >
      <input
        ref={(node) => {
          if (node) node.indeterminate = indeterminate
          if (typeof ref === 'function') ref(node)
          else if (ref) ref.current = node
        }}
        type="checkbox"
        checked={checked}
        className={cn(
          'size-4 cursor-pointer appearance-none rounded-[4px] border border-border-strong bg-surface-base transition-colors',
          'hover:border-text-muted',
          'checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary',
          'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-border-strong',
        )}
        {...inputProps}
      />
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0 flex items-center justify-center text-text-on-brand transition-opacity',
          active ? 'opacity-100' : 'opacity-0',
        )}
      >
        {indeterminate
          ? <Minus className="size-3" strokeWidth={3} />
          : <Check className="size-3" strokeWidth={3} />}
      </span>
    </span>
  )
}

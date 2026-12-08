import * as LabelPrimitive from '@radix-ui/react-label'
import { useId, type ComponentPropsWithRef, type ReactNode } from 'react'

import { cn } from '../../lib/utils'

export function Label({
  className,
  ...props
}: ComponentPropsWithRef<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      className={cn(
        'flex items-center gap-1.5 text-xs font-medium text-text-secondary select-none',
        className,
      )}
      {...props}
    />
  )
}

/** What a `Field` hands to its control. Spread it; do not pick pieces out of it. */
export interface FieldControlProps {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': true | undefined
  required: boolean | undefined
}

export interface FieldProps {
  /** Stable field identity for native forms and password managers. Defaults to React's generated id. */
  id?: string
  label: ReactNode
  /** Static guidance. Stays visible next to an error rather than being replaced. */
  hint?: ReactNode
  error?: string
  required?: boolean
  className?: string
  children: (control: FieldControlProps) => ReactNode
}

/**
 * A labelled control with its description and error wired up.
 *
 * Takes a render function rather than a plain child: the ids have to reach the
 * control itself, and threading them through `cloneElement` guesses at the child's
 * prop names. This way the compiler checks that the control actually accepted them.
 */
export function Field({
  id: suppliedId,
  label,
  hint,
  error,
  required,
  className,
  children,
}: FieldProps) {
  const generatedId = useId()
  const id = suppliedId ?? generatedId
  const hintId = `${id}-hint`
  const errorId = `${id}-error`

  const describedBy = [hint === undefined ? null : hintId, error === undefined ? null : errorId]
    .filter((value): value is string => value !== null)
    .join(' ')

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <Label htmlFor={id}>
        {label}
        {required === true ? (
          <span className="text-state-error" aria-hidden>
            *
          </span>
        ) : null}
      </Label>

      {children({
        id,
        'aria-describedby': describedBy === '' ? undefined : describedBy,
        'aria-invalid': error === undefined ? undefined : true,
        required,
      })}

      {hint === undefined ? null : (
        <p id={hintId} className="text-xs text-text-muted">
          {hint}
        </p>
      )}
      {error === undefined ? null : (
        /*
         * `alert` rather than a silent update: a validation failure that appears
         * after a submit attempt is off-screen for anyone using magnification.
         */
        <p id={errorId} role="alert" className="text-xs text-state-error">
          {error}
        </p>
      )}
    </div>
  )
}

import { ArrowRight } from 'lucide-react'
import type { ReactNode } from 'react'

import { describeError, type ErrorDescription } from '../../lib/api/errors'
import { useConsoleFeatures } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import { Alert } from './alert'

export interface ErrorAlertProps {
  /** Raw thrown error — passed through `describeError` when `failure` is not supplied. */
  error?: unknown
  /** Pre-described error from `describeError`. */
  failure?: ErrorDescription
  /** Optional title override (e.g. "Could not refresh machines"). */
  title?: ReactNode
  /** Extra trailing context rendered after the hint. */
  children?: ReactNode
  className?: string
  /** Optional explicit ARIA role; defaults to `alert` for danger and `status` for neutral/warn. */
  role?: 'alert' | 'status'
}

/**
 * Standardised, graceful inline error / plan-limit notice.
 *
 * Uses `failure.tone` so expected workspace states (trial ended, out of credits,
 * spend cap, tier limits) render calmly in neutral styling with a direct link to
 * Billing instead of alarming red error boxes.
 */
export function ErrorAlert({
  error,
  failure,
  title,
  children,
  className,
  role,
}: ErrorAlertProps) {
  const features = useConsoleFeatures()
  const desc = failure ?? (error !== undefined && error !== null ? describeError(error) : undefined)
  if (!desc) return null

  const variant = desc.tone ?? 'danger'
  const showBillingLink = Boolean(desc.billingAction && features.billing)

  return (
    <Alert
      variant={variant}
      title={title ?? desc.title}
      role={role ?? (variant === 'danger' ? 'alert' : 'status')}
      className={className}
    >
      {desc.hint || children || showBillingLink ? (
        <div className="space-y-1.5">
          {desc.hint || children ? (
            <p className="text-xs leading-relaxed">
              {desc.hint}
              {desc.hint && children ? ' ' : null}
              {children}
            </p>
          ) : null}
          {showBillingLink ? (
            <ConsoleLink
              to="/billing"
              className="inline-flex items-center gap-1 text-xs font-medium text-text-link no-underline hover:underline"
            >
              Open Billing
              <ArrowRight className="size-3" aria-hidden />
            </ConsoleLink>
          ) : null}
        </div>
      ) : null}
    </Alert>
  )
}

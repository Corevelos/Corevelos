import { useId } from 'react'

import { cn } from '../../../lib/utils'
import {
  VM_SIZES,
  effectiveTierDiskMib,
  formatDiskSpec,
  formatSizeSpec,
  type TemplateSizingEvaluation,
  type VmSizeChoice,
  type VmSizeId,
} from '../../../lib/vm-creation'
import { SelectionDot, choiceCardClassName } from './form-primitives'

/**
 * Five fixed sizes with a human name and exact compute + packed root disk spec.
 * Sizes the selected template cannot boot at stay visible (so the scale is
 * learnable) but are disabled with the reason on hover.
 */
export function SizePicker({
  value,
  sizing,
  disabled,
  onChange,
}: {
  value: VmSizeChoice
  sizing: TemplateSizingEvaluation
  disabled?: boolean
  onChange: (id: VmSizeId) => void
}) {
  const groupName = useId()
  return (
    <div role="radiogroup" aria-label="Machine size" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
      {VM_SIZES.map((tier) => {
        const status = sizing.tiers[tier.id]
        const unavailable = !status.supported
        const checked = value === tier.id && !unavailable
        const diskMib = effectiveTierDiskMib(tier, sizing.baseDiskMib)
        return (
          <label
            key={tier.id}
            data-vm-size-card
            data-unavailable={unavailable ? 'true' : undefined}
            title={status.reason}
            className={cn(choiceCardClassName(checked, unavailable || disabled), 'flex-col p-3')}
          >
            <input
              type="radio"
              name={groupName}
              value={tier.id}
              checked={checked}
              disabled={unavailable || disabled}
              onChange={() => onChange(tier.id)}
              className="sr-only"
            />
            <span className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold tracking-tight text-text-primary">{tier.name}</span>
              <SelectionDot selected={checked} disabled={unavailable} />
            </span>
            <span
              data-numeric
              className={cn(
                'mt-1.5 text-xs font-medium whitespace-nowrap tabular-nums',
                checked ? 'text-text-primary' : 'text-text-secondary',
              )}
            >
              {formatSizeSpec(tier)}
            </span>
            {unavailable ? (
              <span className="mt-0.5 text-xs text-text-muted">Not available</span>
            ) : (
              <span
                data-numeric
                className={cn(
                  'mt-0.5 text-[0.7rem] whitespace-nowrap tabular-nums',
                  checked ? 'text-text-secondary' : 'text-text-muted',
                )}
              >
                {formatDiskSpec(diskMib)}
              </span>
            )}
          </label>
        )
      })}
    </div>
  )
}

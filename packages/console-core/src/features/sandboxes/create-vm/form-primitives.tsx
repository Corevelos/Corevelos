import { Check } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'

import { cn } from '../../../lib/utils'

/**
 * One numbered decision on the launch form. Sections are separated by hairlines
 * inside a single surface, never boxed individually, so the page reads as one
 * calm document instead of a stack of cards.
 */
export function FormSection({
  step,
  title,
  description,
  action,
  children,
  className,
  labelledBy,
}: {
  step?: number
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  children: ReactNode
  className?: string
  labelledBy: string
}) {
  return (
    <section aria-labelledby={labelledBy} className={cn('px-5 py-5 sm:px-6', className)}>
      <div className="mb-3.5 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-start gap-3">
          {step !== undefined ? (
            <span
              aria-hidden
              className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-hover text-[0.6875rem] font-semibold text-text-secondary ring-1 ring-border-default ring-inset tabular-nums"
            >
              {step}
            </span>
          ) : null}
          <div className="min-w-0">
            <h2 id={labelledBy} className="text-sm font-semibold tracking-tight text-text-primary">
              {title}
            </h2>
            {description ? (
              <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{description}</p>
            ) : null}
          </div>
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      <div className={cn(step !== undefined && 'sm:pl-8')}>{children}</div>
    </section>
  )
}

/** Visual radio indicator shared by every selectable card on the page. */
export function SelectionDot({ selected, disabled }: { selected: boolean; disabled?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-150',
        disabled
          ? 'border-border-subtle'
          : selected
            ? 'border-primary bg-primary text-text-on-brand'
            : 'border-border-strong group-hover:border-text-muted',
      )}
    >
      <Check
        className={cn(
          'size-2.5 stroke-[3] motion-safe:transition-[transform,opacity] motion-safe:duration-150',
          selected ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
        )}
      />
    </span>
  )
}

export const choiceCardClassName = (selected: boolean, disabled = false) =>
  cn(
    'group relative flex cursor-pointer rounded-lg border text-left select-none transition-[border-color,background-color,box-shadow] duration-150',
    'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus-ring',
    disabled
      ? 'cursor-not-allowed border-border-subtle bg-transparent opacity-50'
      : selected
        ? 'border-border-brand bg-surface-selected shadow-[inset_0_0_0_1px_var(--color-border-brand)]'
        : 'border-border-default bg-surface-base hover:border-border-strong hover:bg-surface-hover',
  )

/**
 * A native radio wrapped in a card. The input stays real (keyboard arrows, form
 * semantics, screen readers) and only its presentation is replaced.
 */
export function ChoiceCard({
  name,
  value,
  checked,
  disabled,
  onSelect,
  icon: Icon,
  title,
  badge,
  description,
  className,
  tooltip,
}: {
  name: string
  value: string
  checked: boolean
  disabled?: boolean
  onSelect: () => void
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  title: ReactNode
  badge?: ReactNode
  description?: ReactNode
  className?: string
  tooltip?: string
}) {
  const compact = description === undefined || description === null || description === false
  return (
    <label
      title={tooltip}
      className={cn(
        choiceCardClassName(checked, disabled),
        compact ? 'min-h-11 items-center gap-2.5 px-3 py-2.5' : 'items-start gap-3 p-3.5',
        className,
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
        className="sr-only"
      />
      {Icon ? (
        <span
          aria-hidden
          className={cn(
            'flex shrink-0 items-center justify-center rounded-md ring-1 ring-inset transition-colors',
            compact ? 'size-7' : 'size-8',
            checked
              ? 'bg-brand-500/14 text-tone-brand ring-brand-500/30'
              : 'bg-surface-hover text-text-muted ring-border-subtle',
          )}
        >
          <Icon className={compact ? 'size-3.5' : 'size-4'} aria-hidden />
        </span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium text-text-primary">{title}</span>
          {badge}
        </span>
        {!compact ? (
          <span className="mt-1 block text-xs leading-relaxed text-text-muted">{description}</span>
        ) : null}
      </span>
      <SelectionDot selected={checked} disabled={disabled} />
    </label>
  )
}

/** Compact single-choice control for short, closely related options. */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
}: {
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
  label: string
  disabled?: boolean
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-md bg-surface-sunken p-0.5 ring-1 ring-border-subtle ring-inset"
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex min-h-7 cursor-pointer items-center rounded-sm px-3 text-xs font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50',
              active
                ? 'bg-secondary-bg text-text-primary shadow-sm ring-1 ring-border-default ring-inset'
                : 'text-text-muted hover:text-text-primary',
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** Left label / right control row used inside Advanced settings. */
export function SettingRow({
  title,
  description,
  children,
  htmlFor,
}: {
  title: ReactNode
  description?: ReactNode
  children: ReactNode
  htmlFor?: string
}) {
  return (
    <div className="grid gap-3 px-5 py-4 sm:px-6 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-6">
      <div className="min-w-0">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-sm font-medium text-text-primary">
            {title}
          </label>
        ) : (
          <p className="text-sm font-medium text-text-primary">{title}</p>
        )}
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{description}</p>
        ) : null}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  )
}

import type { DatabasePolicySummary } from '@corevelos/contract'
import { HardDrive } from 'lucide-react'
import { useId, useState } from 'react'

import { cn } from '../../lib/utils'
import { SelectionDot, choiceCardClassName } from '../sandboxes/create-vm/form-primitives'
import {
  DATABASE_SIZES,
  DATABASE_STORAGE_PRESETS_GB,
  MAX_DATABASE_STORAGE_GB,
  MIN_DATABASE_STORAGE_GB,
  clampStorageMibForPolicy,
  evaluateDatabaseSizing,
  formatDatabaseStorageGb,
  getDatabaseSize,
  parseCustomDatabaseStorageGbToMib,
  type DatabaseSizeId,
} from './database-creation'

/**
 * Five-tier PostgreSQL compute selector matching Corevelos's VM/App `SizePicker`
 * visual grammar. Tiers above the workspace's active tier remain visible so the
 * full scale is learnable, with clear hover tooltips explaining the cap.
 */
export function DatabaseSizePicker({
  value,
  policy,
  disabled,
  onChange,
}: {
  value: DatabaseSizeId
  policy?: DatabasePolicySummary | null
  disabled?: boolean
  onChange: (id: DatabaseSizeId) => void
}) {
  const groupName = useId()
  const availability = evaluateDatabaseSizing(policy)

  return (
    <div
      role="radiogroup"
      aria-label="Database compute size"
      className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5"
    >
      {DATABASE_SIZES.map((tier) => {
        const status = availability[tier.id]
        const unavailable = !status.supported
        const checked = value === tier.id && !unavailable
        const defaultDisk = clampStorageMibForPolicy(tier.defaultStorageMib, policy)
        return (
          <label
            key={tier.id}
            data-db-size-card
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
              {tier.vcpu} vCPU · {tier.ramGb} GB
            </span>
            {unavailable ? (
              <span className="mt-0.5 text-xs text-text-muted">Higher plan</span>
            ) : (
              <span
                data-numeric
                className={cn(
                  'mt-0.5 text-[0.7rem] whitespace-nowrap tabular-nums',
                  checked ? 'text-text-secondary' : 'text-text-muted',
                )}
              >
                {formatDatabaseStorageGb(defaultDisk)} cap
              </span>
            )}
          </label>
        )
      })}
    </div>
  )
}

/**
 * Compact whole-GB storage capacity selector paired with `DatabaseSizePicker`,
 * mirroring `RootDiskPicker` so users never have to think in raw MiB.
 */
export function DatabaseStoragePicker({
  storageMib,
  sizeId,
  minMib = 512,
  policy,
  disabled,
  note,
  onChange,
}: {
  storageMib: number
  sizeId?: DatabaseSizeId
  minMib?: number
  policy?: DatabasePolicySummary | null
  disabled?: boolean
  note?: string
  onChange: (nextMib: number) => void
}) {
  const hintId = useId()
  const [customDraft, setCustomDraft] = useState<string | null>(null)

  const maxMib = policy?.maxStorageMib ?? MAX_DATABASE_STORAGE_GB * 1_024
  const maxGb = Math.max(MIN_DATABASE_STORAGE_GB, Math.floor(maxMib / 1_024))
  const minGb = Math.max(MIN_DATABASE_STORAGE_GB, Math.ceil(minMib / 1_024))
  const sizeSpec = sizeId ? getDatabaseSize(sizeId) : undefined
  const defaultMib = sizeSpec ? clampStorageMibForPolicy(sizeSpec.defaultStorageMib, policy) : undefined
  const isCustom = defaultMib !== undefined && storageMib !== defaultMib

  const effectiveGb =
    storageMib % 1_024 === 0 ? String(storageMib / 1_024) : String(Math.max(1, Math.round(storageMib / 1_024)))
  const inputValue = customDraft ?? effectiveGb

  let localError: string | undefined
  if (customDraft !== null && customDraft.trim() !== '') {
    const parsedMib = parseCustomDatabaseStorageGbToMib(customDraft, maxMib)
    if (parsedMib === undefined) {
      localError = `Enter a whole number between ${minGb} and ${maxGb} GB.`
    } else if (parsedMib < minMib) {
      localError = `Must be at least ${formatDatabaseStorageGb(minMib)}.`
    }
  }

  return (
    <div
      data-db-storage-picker
      className="mt-3 space-y-2.5 rounded-lg bg-surface-sunken/60 p-3.5 ring-1 ring-border-subtle ring-inset"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <HardDrive className="size-3.5 shrink-0 text-text-muted" aria-hidden />
          <span className="text-xs font-medium text-text-secondary">Storage limit</span>
          <span data-numeric className="font-mono text-xs font-medium tabular-nums text-text-primary">
            {formatDatabaseStorageGb(storageMib)}
          </span>
          {!isCustom && sizeSpec ? (
            <span className="text-xs text-text-faint">· Default for {sizeSpec.name}</span>
          ) : isCustom ? (
            <span className="text-xs text-tone-brand">· Custom</span>
          ) : null}
        </div>
        {isCustom && defaultMib !== undefined ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setCustomDraft(null)
              onChange(defaultMib)
            }}
            className="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
          >
            Reset to {formatDatabaseStorageGb(defaultMib)}
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Storage size presets">
          {DATABASE_STORAGE_PRESETS_GB.map((gb) => {
            const presetMib = gb * 1_024
            const outOfBounds = presetMib > maxMib || presetMib < minMib
            const matched = storageMib === presetMib
            return (
              <button
                key={gb}
                type="button"
                disabled={disabled || outOfBounds}
                aria-pressed={matched}
                title={
                  presetMib > maxMib
                    ? `Exceeds ${policy?.tierName ?? 'plan'} limit (${formatDatabaseStorageGb(maxMib)}).`
                    : presetMib < minMib
                      ? `Storage cannot shrink below ${formatDatabaseStorageGb(minMib)}.`
                      : undefined
                }
                onClick={() => {
                  setCustomDraft(null)
                  onChange(presetMib)
                }}
                className={cn(
                  'h-8 min-w-12 cursor-pointer rounded-md px-2.5 text-xs font-medium tabular-nums ring-1 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                  matched
                    ? 'bg-surface-selected text-text-primary ring-border-brand'
                    : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                )}
              >
                {gb} GB
              </button>
            )
          })}
        </div>

        <span className="text-xs text-text-faint">or</span>

        <div
          className={cn(
            'inline-flex h-8 items-center rounded-md border bg-surface-control transition-colors',
            localError
              ? 'border-danger-500'
              : 'border-control-border hover:border-control-border-hover',
          )}
        >
          <input
            type="text"
            name="database-storage-gb"
            inputMode="numeric"
            disabled={disabled}
            aria-label="Custom database storage cap in GB"
            aria-invalid={localError ? true : undefined}
            aria-describedby={hintId}
            value={inputValue}
            onChange={(event) => {
              const cleaned = event.target.value.replace(/[^\d]/g, '')
              setCustomDraft(cleaned)
              if (cleaned === '') return
              const parsedMib = parseCustomDatabaseStorageGbToMib(cleaned, maxMib)
              if (parsedMib !== undefined && parsedMib >= minMib) {
                onChange(parsedMib)
              }
            }}
            onBlur={() => {
              if (customDraft === null) return
              const parsedMib = parseCustomDatabaseStorageGbToMib(customDraft, maxMib)
              if (parsedMib === undefined || parsedMib < minMib) {
                setCustomDraft(null)
              }
            }}
            placeholder={String(minGb)}
            className="h-full w-14 bg-transparent px-2 text-right font-mono text-xs tabular-nums text-text-primary placeholder:text-text-faint focus:outline-none disabled:opacity-50"
          />
          <span className="h-4 w-px bg-border-subtle" aria-hidden />
          <span className="px-2 text-xs font-medium text-text-muted select-none">GB</span>
        </div>
      </div>

      {localError ? (
        <p role="alert" className="text-xs text-state-error">
          {localError}
        </p>
      ) : null}

      {note ? (
        <p id={hintId} className="text-xs leading-relaxed text-text-muted">
          {note}
        </p>
      ) : null}
    </div>
  )
}

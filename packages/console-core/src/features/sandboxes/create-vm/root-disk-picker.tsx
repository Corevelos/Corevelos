import { HardDrive } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import { cn } from '../../../lib/utils'
import {
  MAX_CUSTOM_DISK_GB,
  MIN_CUSTOM_DISK_GB,
  ROOT_DISK_PRESETS_GB,
  formatDiskMibLabel,
  parseCustomDiskGbToMib,
} from '../../../lib/vm-creation'

/**
 * Compact root disk selector paired with `SizePicker`.
 *
 * Each VM size packs a sensible default root disk (10–200 GB). Users can keep
 * the packed disk with zero extra clicks, pick another quick preset, or type a
 * custom whole-GB size (all whole GiB values are exact 512 MiB multiples for
 * CubeSandbox's create-time online rootfs resize). Options below the template's
 * baseline rootfs are disabled because root disk resize is scale-up only.
 */
export function RootDiskPicker({
  effectiveDiskMib,
  sizeDefaultDiskMib,
  sizeName,
  baseDiskMib,
  isCustom,
  disabled,
  error,
  note,
  onChange,
  onDraftErrorChange,
}: {
  effectiveDiskMib: number | undefined
  sizeDefaultDiskMib: number | undefined
  sizeName?: string
  baseDiskMib: number | undefined
  isCustom: boolean
  disabled?: boolean
  error?: string
  note?: string
  onChange: (diskMib: number | undefined) => void
  onDraftErrorChange?: (error: string | undefined) => void
}) {
  const hintId = useId()
  const [customDraft, setCustomDraft] = useState<string | null>(null)
  const prevResetDepsRef = useRef({ sizeDefaultDiskMib, baseDiskMib, isCustom })

  useEffect(() => {
    const prev = prevResetDepsRef.current
    if (
      prev.sizeDefaultDiskMib !== sizeDefaultDiskMib ||
      prev.baseDiskMib !== baseDiskMib ||
      (prev.isCustom && !isCustom)
    ) {
      setCustomDraft(null)
    }
    prevResetDepsRef.current = { sizeDefaultDiskMib, baseDiskMib, isCustom }
  }, [sizeDefaultDiskMib, baseDiskMib, isCustom])

  const minAllowedMib = baseDiskMib ?? MIN_CUSTOM_DISK_GB * 1_024
  const minAllowedGb = Math.max(MIN_CUSTOM_DISK_GB, Math.ceil(minAllowedMib / 1_024))
  const effectiveGb =
    effectiveDiskMib !== undefined && effectiveDiskMib % 1_024 === 0
      ? String(effectiveDiskMib / 1_024)
      : effectiveDiskMib !== undefined
        ? String(Math.ceil(effectiveDiskMib / 1_024))
        : ''
  const inputValue = customDraft ?? effectiveGb

  let localError: string | undefined
  if (customDraft !== null) {
    if (customDraft.trim() === '') {
      localError = `Enter a whole number between ${minAllowedGb} and ${MAX_CUSTOM_DISK_GB} GB.`
    } else {
      const parsedMib = parseCustomDiskGbToMib(customDraft)
      if (parsedMib === undefined) {
        localError = `Enter a whole number between ${minAllowedGb} and ${MAX_CUSTOM_DISK_GB} GB.`
      } else if (baseDiskMib !== undefined && parsedMib < baseDiskMib) {
        localError = `Must be at least ${formatDiskMibLabel(baseDiskMib)} (template baseline).`
      }
    }
  }
  const activeError = error ?? localError

  useEffect(() => {
    onDraftErrorChange?.(localError)
    return () => {
      onDraftErrorChange?.(undefined)
    }
  }, [localError, onDraftErrorChange])

  const currentLabel =
    effectiveDiskMib !== undefined ? formatDiskMibLabel(effectiveDiskMib) : 'Template default'

  return (
    <div
      data-root-disk-picker
      className="mt-2.5 space-y-2 rounded-lg border border-border-subtle bg-secondary-bg px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <HardDrive className="size-3.5 shrink-0 text-text-muted" aria-hidden />
          <span className="text-xs font-medium text-text-primary">Root disk</span>
          <span data-numeric className="font-mono text-xs font-medium tabular-nums text-text-secondary">
            {currentLabel}
          </span>
          {!isCustom && sizeName && sizeDefaultDiskMib !== undefined ? (
            <span className="text-xs text-text-faint">
              · Included with {sizeName}
            </span>
          ) : isCustom ? (
            <span className="text-xs text-tone-brand">· Custom</span>
          ) : null}
        </div>
        {isCustom && sizeDefaultDiskMib !== undefined ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setCustomDraft(null)
              onChange(undefined)
            }}
            className="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
          >
            Reset to {formatDiskMibLabel(sizeDefaultDiskMib)}
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Root disk presets">
          {ROOT_DISK_PRESETS_GB.map((gb) => {
            const presetMib = gb * 1_024
            const belowBase = baseDiskMib !== undefined && presetMib < baseDiskMib
            const matched = effectiveDiskMib === presetMib
            return (
              <button
                key={gb}
                type="button"
                disabled={disabled || belowBase}
                aria-pressed={matched}
                title={
                  belowBase && baseDiskMib !== undefined
                    ? `Below template baseline (${formatDiskMibLabel(baseDiskMib)}). Root disk only scales up.`
                    : undefined
                }
                onClick={() => {
                  setCustomDraft(null)
                  onChange(sizeDefaultDiskMib === presetMib ? undefined : presetMib)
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
            activeError
              ? 'border-danger-500'
              : 'border-control-border hover:border-control-border-hover',
          )}
        >
          <input
            type="text"
            name="root-disk-gb"
            inputMode="numeric"
            disabled={disabled}
            aria-label="Custom root disk size in GB"
            aria-invalid={activeError ? true : undefined}
            aria-describedby={note ? hintId : undefined}
            value={inputValue}
            onChange={(event) => {
              const cleaned = event.target.value.replace(/[^\d]/g, '')
              setCustomDraft(cleaned)
              if (cleaned === '') return
              const parsedMib = parseCustomDiskGbToMib(cleaned)
              if (parsedMib !== undefined && (baseDiskMib === undefined || parsedMib >= baseDiskMib)) {
                onChange(sizeDefaultDiskMib === parsedMib ? undefined : parsedMib)
              }
            }}
            onBlur={() => {
              if (customDraft === null) return
              if (customDraft.trim() === '') {
                setCustomDraft(null)
                return
              }
              const parsedMib = parseCustomDiskGbToMib(customDraft)
              if (parsedMib !== undefined && (baseDiskMib === undefined || parsedMib >= baseDiskMib)) {
                setCustomDraft(null)
              }
            }}
            placeholder={String(minAllowedGb)}
            className="h-full w-14 bg-transparent px-2 text-right font-mono text-xs tabular-nums text-text-primary placeholder:text-text-faint focus:outline-none disabled:opacity-50"
          />
          <span className="h-4 w-px bg-border-subtle" aria-hidden />
          <span className="px-2 text-xs font-medium text-text-muted select-none">GB</span>
        </div>
      </div>

      {activeError ? (
        <p role="alert" className="text-xs text-state-error">
          {activeError}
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

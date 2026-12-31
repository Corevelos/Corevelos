import { Plus, Search, SlidersHorizontal, X } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'

import { Button } from '../../components/ui/button'
import { controlGroupClassName } from '../../components/ui/control-styles'
import { Input } from '../../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { describeLabelEntry, describeLabelFilter, parseLabelFilters, serializeLabelFilters } from '../../lib/fleet-filter'
import type { FleetSearch } from '../../lib/core-url-state'
import { cn } from '../../lib/utils'

type MachineStateOption = {
  value: FleetSearch['state']
  label: string
  dotClass: string
}

const BASE_STATES: readonly MachineStateOption[] = [
  { value: undefined, label: 'All statuses', dotClass: 'bg-text-faint/50 ring-1 ring-border-strong' },
  { value: 'running', label: 'Running', dotClass: 'bg-state-running' },
  { value: 'paused', label: 'Paused', dotClass: 'bg-state-paused' },
  { value: 'unknown', label: 'Unknown', dotClass: 'bg-state-unknown' },
]

const STATE_LABELS: Record<NonNullable<FleetSearch['state']>, string> = {
  running: 'Running',
  paused: 'Paused',
  pausing: 'Pausing',
  unknown: 'Unknown',
}

type FilterChange = (update: (previous: FleetSearch) => FleetSearch) => void

/** Single-row search and structured status/label filters for the Machines inventory. */
export function FleetFilters({
  search,
  labelError,
  workspace,
  activity,
  summary,
  onChange,
}: {
  search: FleetSearch
  labelError: string | undefined
  workspace: boolean
  activity: ReactNode
  /** Compact result count rendered beside the toolbar actions. */
  summary?: ReactNode
  onChange: FilterChange
}) {
  const labels = labelError === undefined ? parseLabelFilters(search.label) : []
  const hasFilters = search.state !== undefined || search.label !== undefined || Boolean(search.q)
  const scopeId = useId()

  const setLabels = (value: string | undefined) => onChange(previous => ({ ...previous, label: value, cursor: undefined }))

  return (
    <div className="shrink-0 border-b border-border-subtle">
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 sm:px-4">
        <div
          className={cn(
            controlGroupClassName,
            'flex h-9 min-w-[min(100%,15rem)] flex-1 items-center bg-surface-control transition-colors focus-within:border-border-strong sm:max-w-md',
          )}
        >
          <div className="relative flex h-full min-w-0 flex-1 items-center">
            <Search aria-hidden className="ml-3 size-3.5 shrink-0 text-text-faint" />
            <Input
              type="search"
              value={search.q ?? ''}
              maxLength={128}
              onChange={event => {
                const value = event.target.value
                onChange(previous => ({ ...previous, q: value === '' ? undefined : value }))
              }}
              placeholder={workspace ? 'Search machines…' : 'Search apps and machines…'}
              aria-label={workspace ? 'Search machines on this page' : 'Search apps and machines on this page'}
              aria-describedby={scopeId}
              spellCheck={false}
              className="h-full flex-1 rounded-none bg-transparent pl-2 pr-1.5 text-xs shadow-none ring-0 hover:ring-0 focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
            />
            <span id={scopeId} className="mr-2 hidden shrink-0 select-none text-xs text-text-faint sm:inline">
              This page
            </span>
            {search.q ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="mr-1 shrink-0 text-text-muted hover:text-text-primary"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => onChange(previous => ({ ...previous, q: undefined }))}
              >
                <X aria-hidden className="size-3.5" />
              </Button>
            ) : null}
          </div>

          <span className="h-4 w-px shrink-0 bg-border-subtle" aria-hidden />

          <MachineFilterPopover
            state={search.state}
            label={search.label}
            labelError={labelError}
            onStateChange={state => onChange(previous => ({ ...previous, state, cursor: undefined }))}
            onLabelsChange={setLabels}
            onReset={() => onChange(previous => ({ ...previous, state: undefined, label: undefined, cursor: undefined }))}
          />
        </div>

        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
          {summary ? (
            <span className="text-xs text-text-faint tabular-nums">{summary}</span>
          ) : null}
          {activity}
        </div>
      </div>

      {hasFilters ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle px-3 py-2 sm:px-4" aria-label="Active filters">
          <span className="text-xs text-text-faint">Filtered by</span>
          {search.q ? (
            <FilterChip label={`Search: ${search.q}`} onRemove={() => onChange(previous => ({ ...previous, q: undefined }))} />
          ) : null}
          {search.state ? (
            <FilterChip
              label={`Status: ${STATE_LABELS[search.state] ?? search.state}`}
              onRemove={() => onChange(previous => ({ ...previous, state: undefined, cursor: undefined }))}
            />
          ) : null}
          {labels.map(([key, value]) => (
            <FilterChip
              key={key}
              label={`${key}=${value}`}
              onRemove={() => setLabels(serializeLabelFilters(labels.filter(([labelKey]) => labelKey !== key)))}
            />
          ))}
          {labelError ? <FilterChip label="Invalid labels · not applied" onRemove={() => setLabels(undefined)} /> : null}
          {search.label !== undefined && labels.length === 0 && labelError === undefined ? (
            <FilterChip label="Empty label filter" onRemove={() => setLabels(undefined)} />
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-auto text-text-muted"
            onClick={() => onChange(previous => ({ ...previous, q: undefined, state: undefined, label: undefined, cursor: undefined }))}
          >
            Clear all
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function FilterChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={`Remove filter ${label}`}
      title={`Remove filter ${label}`}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md bg-surface-hover px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-surface-active hover:text-text-primary"
    >
      <span className="truncate">{label}</span>
      <X aria-hidden className="size-3 shrink-0" />
    </button>
  )
}

function MachineFilterPopover({
  state,
  label,
  labelError,
  onStateChange,
  onLabelsChange,
  onReset,
}: {
  state: FleetSearch['state']
  label: string | undefined
  labelError: string | undefined
  onStateChange: (state: FleetSearch['state']) => void
  onLabelsChange: (value: string | undefined) => void
  onReset: () => void
}) {
  const [open, setOpen] = useState(false)
  const id = useId()

  const labels = labelError === undefined ? parseLabelFilters(label) : []
  const activeCount = (state ? 1 : 0) + labels.length
  const hasIssue = Boolean(labelError)
  const emptyLabelFilter = label !== undefined && labels.length === 0 && labelError === undefined
  const hasAnyFilter = activeCount > 0 || hasIssue || emptyLabelFilter

  const summaryParts = [
    state ? `status ${STATE_LABELS[state] ?? state}` : undefined,
    labels.length > 0 ? `${labels.length} ${labels.length === 1 ? 'label' : 'labels'}` : undefined,
    hasIssue ? 'invalid label filter' : emptyLabelFilter ? 'empty label filter' : undefined,
  ].filter(Boolean)

  const triggerLabel = summaryParts.length > 0
    ? `Filter machines (${summaryParts.join(', ')})`
    : 'Filter machines by status and labels'

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={triggerLabel}
          title={triggerLabel}
          className={cn(
            'h-full min-w-9 shrink-0 gap-1.5 rounded-none rounded-r-[calc(var(--radius-lg)-1px)] px-2.5 text-xs outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-surface-hover',
            hasAnyFilter
              ? 'bg-surface-selected/60 text-text-primary hover:bg-surface-selected data-[state=open]:bg-surface-selected'
              : 'text-text-muted hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-hover data-[state=open]:text-text-primary',
          )}
        >
          <SlidersHorizontal
            aria-hidden
            className={cn(
              'size-3.5 shrink-0',
              hasIssue ? 'text-danger-500' : hasAnyFilter ? 'text-tone-brand' : undefined,
            )}
          />
          {hasIssue ? (
            <span className="inline-flex min-h-4.5 min-w-4.5 items-center justify-center rounded-full bg-danger-500/15 px-1 font-mono text-[0.75rem] leading-none font-semibold text-danger-400">
              !
            </span>
          ) : activeCount > 0 ? (
            <span className="inline-flex min-h-4.5 min-w-4.5 items-center justify-center rounded-full bg-surface-selected px-1 font-mono text-[0.75rem] leading-none font-medium text-tone-brand ring-1 ring-border-brand/40 tabular-nums">
              {activeCount}
            </span>
          ) : emptyLabelFilter ? (
            <span className="size-1.5 rounded-full bg-tone-warning" aria-hidden />
          ) : null}
        </Button>
      </PopoverTrigger>

      <PopoverContent
        data-dialog-content=""
        align="end"
        className="w-[min(22rem,calc(100vw-2rem))] overflow-hidden rounded-lg border border-border-default bg-surface-base p-0 ring-0 [--secondary-bg:var(--surface-base)]"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-description`}
      >
        <FleetFilterPanel
          idPrefix={id}
          state={state}
          label={label}
          labelError={labelError}
          onStateChange={onStateChange}
          onLabelsChange={onLabelsChange}
          onReset={onReset}
        />
      </PopoverContent>
    </Popover>
  )
}

/** Merged status + metadata label controls rendered inside the filter popover. */
export function FleetFilterPanel({
  idPrefix,
  state,
  label,
  labelError,
  onStateChange,
  onLabelsChange,
  onReset,
}: {
  idPrefix: string
  state: FleetSearch['state']
  label: string | undefined
  labelError: string | undefined
  onStateChange: (state: FleetSearch['state']) => void
  onLabelsChange: (value: string | undefined) => void
  onReset: () => void
}) {
  const [key, setKey] = useState('')
  const [labelValue, setLabelValue] = useState('')
  const [entryError, setEntryError] = useState<string>()

  const labels = labelError === undefined ? parseLabelFilters(label) : []
  const states: readonly MachineStateOption[] = state === 'pausing'
    ? [...BASE_STATES, { value: 'pausing', label: 'Pausing', dotClass: 'bg-state-pausing' }]
    : BASE_STATES
  const hasAnyFilter = state !== undefined || label !== undefined

  return (
    <>
      <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-3.5 py-2.5">
        <div className="min-w-0">
          <h2 id={`${idPrefix}-title`} className="text-xs font-semibold text-text-primary">
            Filters
          </h2>
          <p id={`${idPrefix}-description`} className="mt-0.5 text-xs leading-snug text-text-muted">
            Applies to machines across all pages.
          </p>
        </div>
        {hasAnyFilter ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 text-text-muted hover:text-text-primary"
            onClick={onReset}
          >
            Reset
          </Button>
        ) : null}
      </div>

      <fieldset className="space-y-2 px-3.5 py-3">
        <legend className="text-xs font-medium text-text-secondary">
          Machine status
        </legend>
        <div className="grid grid-cols-2 gap-1.5">
          {states.map(option => {
            const selected = state === option.value
            return (
              <label
                key={option.label}
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors',
                  'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-focus-ring',
                  selected
                    ? 'border-border-brand bg-surface-selected font-medium text-text-primary'
                    : 'border-border-subtle bg-surface-control/60 text-text-secondary hover:border-border-default hover:bg-surface-hover hover:text-text-primary',
                )}
              >
                <input
                  type="radio"
                  name={`${idPrefix}-status`}
                  value={option.value ?? ''}
                  checked={selected}
                  onChange={() => onStateChange(option.value)}
                  className="sr-only"
                />
                <span aria-hidden className={cn('size-2 shrink-0 rounded-full', option.dotClass)} />
                <span className="truncate">{option.label}</span>
              </label>
            )
          })}
        </div>
      </fieldset>

      <div className="space-y-2.5 border-t border-border-subtle px-3.5 py-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs font-medium text-text-secondary">Machine labels</span>
          <span className="text-xs text-text-faint">Exact key=value · all match</span>
        </div>

        {labelError ? (
          <div className="space-y-2 text-xs text-text-muted">
            <p role="alert">{labelError} Clear the invalid filter to add labels.</p>
            <Button type="button" variant="secondary" size="xs" onClick={() => onLabelsChange(undefined)}>
              Clear invalid labels
            </Button>
          </div>
        ) : (
          <>
            {labels.length > 0 ? (
              <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto" aria-label="Applied labels">
                {labels.map(([labelKey, value]) => (
                  <FilterChip
                    key={labelKey}
                    label={`${labelKey}=${value}`}
                    onRemove={() => onLabelsChange(serializeLabelFilters(labels.filter(([itemKey]) => itemKey !== labelKey)))}
                  />
                ))}
              </div>
            ) : null}

            <form
              className="space-y-2.5"
              onSubmit={event => {
                event.preventDefault()
                const nextKey = key.trim()
                const invalid = describeLabelEntry(nextKey, labelValue)
                if (invalid) {
                  setEntryError(invalid)
                  return
                }
                const nextLabels = new Map(labels)
                nextLabels.set(nextKey, labelValue)
                const next = serializeLabelFilters([...nextLabels])
                const invalidFilter = describeLabelFilter(next ?? '')
                if (invalidFilter) {
                  setEntryError(invalidFilter)
                  return
                }
                onLabelsChange(next)
                setKey('')
                setLabelValue('')
                setEntryError(undefined)
              }}
            >
              <div className="grid grid-cols-2 items-start gap-2">
                <label className="flex min-w-0 flex-col gap-1 text-xs text-text-secondary" htmlFor={`${idPrefix}-key`}>
                  <span className="block text-xs leading-snug text-text-muted">Key</span>
                  <Input
                    id={`${idPrefix}-key`}
                    placeholder="e.g. env"
                    value={key}
                    onChange={event => {
                      setKey(event.target.value)
                      setEntryError(undefined)
                    }}
                    maxLength={2048}
                    className="h-8 text-xs"
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={entryError ? true : undefined}
                    aria-describedby={entryError ? `${idPrefix}-error` : undefined}
                  />
                </label>
                <label className="flex min-w-0 flex-col gap-1 text-xs text-text-secondary" htmlFor={`${idPrefix}-value`}>
                  <span className="block text-xs leading-snug text-text-muted">Value</span>
                  <Input
                    id={`${idPrefix}-value`}
                    placeholder="e.g. ci"
                    value={labelValue}
                    onChange={event => {
                      setLabelValue(event.target.value)
                      setEntryError(undefined)
                    }}
                    maxLength={2048}
                    className="h-8 text-xs"
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={entryError ? true : undefined}
                    aria-describedby={entryError ? `${idPrefix}-error` : undefined}
                  />
                </label>
              </div>
              {entryError ? (
                <p id={`${idPrefix}-error`} role="alert" className="text-xs text-danger-500">
                  {entryError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={labels.length === 0}
                  onClick={() => onLabelsChange(undefined)}
                >
                  Clear labels
                </Button>
                <Button type="submit" variant="primary" size="xs">
                  <Plus aria-hidden className="size-3" />
                  {labels.some(([labelKey]) => labelKey === key.trim()) ? 'Update label' : 'Add label'}
                </Button>
              </div>
            </form>
          </>
        )}
      </div>
    </>
  )
}

import { CalendarDays, ChevronDown } from 'lucide-react'
import { useState } from 'react'

import { Button } from './button'
import { Calendar, type DateRange } from './calendar'
import { Popover, PopoverContent, PopoverTrigger } from './popover'
import { cn } from '../../lib/utils'

export interface DateRangePreset {
  id: string
  label: string
  selected: boolean
  onSelect: () => void
}

export interface DateRangePickerProps {
  value: DateRange | undefined
  /** Receives inclusive calendar dates. API boundary conversion belongs to the caller. */
  onChange: (range: { from: Date; to: Date }) => void
  label: string
  ariaLabel?: string
  title?: string
  timeZone?: string
  presets?: readonly DateRangePreset[]
  /** Restore the caller's default range and discard any unfinished selection. */
  onReset?: () => void
  resetLabel?: string
  className?: string
}

/** Reusable range picker with staged selection, presets and shared theme styling. */
export function DateRangePicker({ value, onChange, label, ariaLabel = 'Date range', title, timeZone = 'UTC', presets = [], onReset, resetLabel = 'Reset to default date range', className }: DateRangePickerProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<DateRange | undefined>(value)
  const complete = draft?.from !== undefined && draft.to !== undefined &&
    Number.isFinite(draft.from.getTime()) && Number.isFinite(draft.to.getTime()) && draft.from <= draft.to
  const formatDate = (date: Date) => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone })
  const description = draft?.from
    ? draft.to ? `${formatDate(draft.from)} – ${formatDate(draft.to)}` : `${formatDate(draft.from)} · Choose an end date`
    : 'Choose a start and end date'

  return <div className={cn('max-w-full', className)}>
    <Popover open={open} onOpenChange={(next) => {
      if (next) {
        setDraft(value)
      }
      setOpen(next)
    }}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" className="max-w-full" aria-label={`${ariaLabel}: ${label}`} title={title}>
          <CalendarDays /><span className="truncate">{label}</span><ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={`Choose ${ariaLabel.toLowerCase()}`} className="w-72 max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw_-_2rem)] overflow-y-auto">
        <div className="flex flex-col gap-3">
          {presets.length > 0 && <div className="flex flex-wrap gap-1 border-b border-border-subtle pb-3" role="group" aria-label="Quick date ranges">
            {presets.map((preset) => <Button key={preset.id} variant="ghost" size="xs" className={cn(preset.selected && 'bg-surface-selected text-tone-brand')} aria-pressed={preset.selected} onClick={() => { preset.onSelect(); setOpen(false) }}>{preset.label}</Button>)}
          </div>}
          <div className="min-w-0">
            <div className="flex justify-center"><Calendar mode="range" timeZone={timeZone} selected={draft} onSelect={setDraft} defaultMonth={draft?.from} resetOnSelect aria-label={`${ariaLabel} calendar`} /></div>
            <p className="mt-2 text-xs text-text-secondary" role="status" aria-live="polite">{description}</p>
            <p className="mt-1 text-xs text-text-muted">Inclusive · {timeZone}</p>
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-border-subtle pt-3">
              {onReset ? <Button variant="ghost" size="sm" aria-label={resetLabel} title={resetLabel} onClick={() => { onReset(); setOpen(false) }}>Reset</Button> : <span />}
              <div className="flex gap-1">
                <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
                <Button variant="primary" size="sm" disabled={!complete} onClick={() => {
                  if (!complete || !draft?.from || !draft.to) return
                  onChange({ from: draft.from, to: draft.to })
                  setOpen(false)
                }}>Apply</Button>
              </div>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  </div>
}

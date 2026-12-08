import { Boxes, Layers, LayoutGrid } from 'lucide-react'

import type { TemplateTypeFilter } from '../../lib/unified-templates'
import { cn } from '../../lib/utils'

const CATEGORY_OPTIONS: readonly {
  value: TemplateTypeFilter
  label: string
  icon: typeof Layers
}[] = [
  { value: 'all', label: 'All', icon: LayoutGrid },
  { value: 'images', label: 'Images', icon: Layers },
  { value: 'apps', label: 'Apps', icon: Boxes },
]

/**
 * Unified segmented filter for the Templates catalog.
 *
 * Uses the same 34px outer border and control surface as the search bar beside it,
 * with inset 28px pill buttons so the active selection stays clear without edge-border
 * collision in either dark or light mode.
 */
export function TemplateCategoryBar({
  value,
  counts,
  imagesLoaded,
  appsLoaded,
  onChange,
}: {
  value: TemplateTypeFilter
  counts: { all: number; images: number; apps: number }
  imagesLoaded: boolean
  appsLoaded: boolean
  onChange: (next: TemplateTypeFilter) => void
}) {
  return (
    <div
      role="group"
      aria-label="Template category"
      className="inline-flex h-[34px] shrink-0 items-center gap-0.5 rounded-md border border-border-default bg-surface-control p-0.5"
    >
      {CATEGORY_OPTIONS.map((option) => {
        const selected = value === option.value
        const Icon = option.icon
        const count = counts[option.value]
        const showCount =
          option.value === 'all'
            ? imagesLoaded && appsLoaded
            : option.value === 'images'
              ? imagesLoaded
              : appsLoaded

        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[calc(var(--radius-md)-2px)] px-2.5 text-xs font-medium whitespace-nowrap transition-colors',
              selected
                ? 'bg-surface-selected text-text-primary ring-1 ring-border-brand ring-inset'
                : 'text-text-muted hover:bg-surface-hover hover:text-text-primary',
            )}
          >
            <Icon className={cn('size-3.5 shrink-0', selected ? 'text-tone-brand' : 'text-text-faint')} aria-hidden />
            <span>{option.label}</span>
            {showCount ? (
              <span
                className={cn(
                  'font-mono text-xs tabular-nums',
                  selected ? 'text-tone-brand' : 'text-text-faint',
                )}
              >
                {count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

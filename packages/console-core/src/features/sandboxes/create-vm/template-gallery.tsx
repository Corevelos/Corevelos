import type { TemplateSummary } from '@corevelos/contract'
import { Check, ChevronDown, Info, Search, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { Button } from '../../../components/ui/button'
import { Field } from '../../../components/ui/field'
import { Input } from '../../../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover'
import { Skeleton } from '../../../components/ui/skeleton'
import { useTemplates } from '../../../lib/api/core-hooks'
import { templateGuide } from '../../../lib/template-guides'
import { resolveTemplateIconId, type TemplateIconId } from '../../../lib/template-icons'
import { sandboxDefaultTemplate, sandboxTemplateChoices, templateName, templateSourceLabel } from '../../../lib/templates'
import { cn } from '../../../lib/utils'
import { summarizeTemplateDescription } from '../../../lib/vm-creation'
import { TemplateIconTile } from '../../templates/template-icons'
import { choiceCardClassName } from './form-primitives'

const COLLAPSED_COUNT = 9

export interface TemplateCardModel {
  id: string
  title: string
  description: string
  fullDescription: string
  sourceLabel: string
  alias?: string
  tag?: 'Default' | 'Private' | 'Snapshot'
  monogram: string
  iconId: TemplateIconId
}

export function templateCardModel(template: TemplateSummary, defaultId: string | undefined): TemplateCardModel {
  const guide = templateGuide(template)
  const title = guide?.title ?? templateName(template)
  const sourceLabel = templateSourceLabel(template)
  const tag = template.templateId === defaultId
    ? 'Default'
    : template.kind === 'snapshot' || template.source === 'snapshot'
      ? 'Snapshot'
      : template.source === 'user'
        ? 'Private'
        : undefined
  return {
    id: template.templateId,
    title,
    description: summarizeTemplateDescription(guide?.description) ?? sourceLabel,
    fullDescription: guide?.description?.trim() || sourceLabel,
    sourceLabel,
    ...(template.aliases[0] ? { alias: template.aliases[0] } : {}),
    ...(tag ? { tag } : {}),
    monogram: (title.match(/[a-z0-9]/i)?.[0] ?? '#').toUpperCase(),
    iconId: resolveTemplateIconId(template),
  }
}

/** Default first, then the workspace's own templates, then the platform catalogue. */
export function orderTemplatesForGallery(
  templates: readonly TemplateSummary[],
  defaultId: string | undefined,
): TemplateSummary[] {
  const rank = (template: TemplateSummary) =>
    template.templateId === defaultId ? 0 : template.source === 'platform' ? 2 : 1
  return templates
    .map((template, index) => ({ template, index }))
    .sort((a, b) => rank(a.template) - rank(b.template) || a.index - b.index)
    .map(({ template }) => template)
}

/**
 * Compact hover-and-click info popover for a template tile.
 * Hovering opens a preview (with a short leave grace period so pointer users
 * can move onto the popover safely per WCAG 1.4.13); clicking pins it open for
 * touch, keyboard, or careful reading until dismissed.
 */
function TemplateInfoButton({ card }: { card: TemplateCardModel }) {
  const [hoverOpen, setHoverOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const open = pinned || hoverOpen

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const scheduleClose = () => {
    if (pinned) return
    cancelClose()
    closeTimer.current = setTimeout(() => {
      setHoverOpen(false)
      closeTimer.current = null
    }, 140)
  }

  useEffect(() => () => cancelClose(), [])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        cancelClose()
        if (!next) {
          setPinned(false)
          setHoverOpen(false)
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-template-info={card.id}
          aria-label={`Details for ${card.title}`}
          aria-expanded={open}
          onMouseEnter={() => {
            cancelClose()
            setHoverOpen(true)
          }}
          onMouseLeave={scheduleClose}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            cancelClose()
            setPinned((prev) => {
              const next = !prev
              if (!next) setHoverOpen(false)
              return next
            })
          }}
          className={cn(
            'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-text-faint transition-colors',
            'hover:bg-secondary-bg-hover hover:text-text-primary',
            'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
            open && 'bg-secondary-bg-hover text-text-primary',
          )}
        >
          <Info className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-72 rounded-lg border border-border-default bg-secondary-bg p-3 text-xs shadow-overlay ring-0"
      >
        <div className="flex items-start gap-2.5">
          <TemplateIconTile
            id={card.iconId}
            size="sm"
            tone={card.tag === 'Snapshot' ? 'snapshot' : 'image'}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <p className="font-semibold text-text-primary">{card.title}</p>
              {card.tag ? (
                <span className="shrink-0 rounded-xs bg-surface-hover px-1.5 py-px text-[0.6875rem] font-medium text-text-muted ring-1 ring-border-subtle ring-inset">
                  {card.tag}
                </span>
              ) : null}
            </div>
            <p className="mt-1.5 leading-relaxed text-text-secondary">{card.fullDescription}</p>
          </div>
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border-subtle pt-2 text-[0.7rem] text-text-faint">
          <span className="truncate font-mono" title={card.alias ?? card.id}>
            {card.alias ?? card.id}
          </span>
          <span className="shrink-0">{card.sourceLabel}</span>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * "What should it run?" — compact scannable template chips showing the name and
 * an info button that reveals full template details on hover or click.
 */
export function TemplateGallery({
  value,
  onChange,
  error,
  disabled,
}: {
  value: string
  onChange: (value: string) => void
  error?: string
  disabled?: boolean
}) {
  const templates = useTemplates({ kind: 'template' })
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [customRequested, setCustomRequested] = useState(false)
  const customRef = useRef<HTMLInputElement>(null)
  const groupName = useId()

  const all = templates.data ?? []
  const defaultTemplate = sandboxDefaultTemplate(all)
  const ready = useMemo(
    () => orderTemplatesForGallery(sandboxTemplateChoices(all, query), defaultTemplate?.templateId),
    [all, query, defaultTemplate?.templateId],
  )
  const totalReady = useMemo(() => sandboxTemplateChoices(all).length, [all])

  // An empty value is deliberately omitted from the API payload so the server keeps
  // owning the deployment default; resolve it here only to highlight the real card.
  const selected = value === ''
    ? defaultTemplate
    : all.find((template) => template.templateId === value || template.aliases.includes(value))
  const customActive = customRequested || (value !== '' && templates.isSuccess && selected === undefined)

  const searching = query.trim() !== ''
  let visible = ready
  if (!expanded && !searching && ready.length > COLLAPSED_COUNT) {
    visible = ready.slice(0, COLLAPSED_COUNT)
    // Never hide the active choice behind "Show all".
    if (selected && !visible.some((template) => template.templateId === selected.templateId)) {
      visible = [...visible.slice(0, COLLAPSED_COUNT - 1), selected]
    }
  }
  const hiddenCount = ready.length - visible.length
  const showSearch = totalReady > COLLAPSED_COUNT

  return (
    <div className="space-y-3">
      {showSearch ? (
        <div className="relative max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
          <Input
            type="search"
            aria-label="Search templates"
            placeholder={`Search ${totalReady} templates…`}
            value={query}
            disabled={disabled}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault()
            }}
            autoComplete="off"
            spellCheck={false}
            className="h-8 pl-8 text-xs"
          />
        </div>
      ) : null}

      {templates.isPending ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-3" role="status" aria-label="Loading templates">
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-9 rounded-lg" />
          ))}
        </div>
      ) : templates.isError ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle px-3.5 py-3">
          <p role="status" className="text-xs text-text-muted">
            Templates could not load. The deployment default will be used unless you enter an ID.
          </p>
          <Button size="xs" variant="outline" loading={templates.isFetching} onClick={() => void templates.refetch()}>
            Retry
          </Button>
        </div>
      ) : ready.length === 0 ? (
        <p role="status" className="rounded-lg border border-dashed border-border-default px-3.5 py-4 text-center text-xs text-text-muted">
          {searching
            ? `No templates match “${query.trim()}”.`
            : 'No ready templates yet. The deployment default image will be used.'}
        </p>
      ) : (
        <div role="radiogroup" aria-label="Template" className="grid gap-2 sm:grid-cols-2 md:grid-cols-3">
          {visible.map((template) => {
            const card = templateCardModel(template, defaultTemplate?.templateId)
            const checked = !customActive && selected?.templateId === template.templateId
            return (
              <div
                key={card.id}
                data-template-card
                className={cn(
                  choiceCardClassName(checked, disabled),
                  'h-[2.375rem] min-w-0 items-center gap-1 pr-1.5 pl-1.5',
                )}
              >
                <label className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name={groupName}
                    value={card.id}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => {
                      setCustomRequested(false)
                      onChange(card.id)
                    }}
                    className="sr-only"
                  />
                  <span className="relative shrink-0">
                    <TemplateIconTile
                      id={card.iconId}
                      size="xs"
                      tone={template.kind === 'snapshot' ? 'snapshot' : 'image'}
                      selected={checked}
                    />
                    <span
                      aria-hidden="true"
                      className={cn(
                        'pointer-events-none absolute -right-1 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full bg-primary text-text-on-brand ring-[1.5px] ring-surface-base motion-safe:transition-[transform,opacity] motion-safe:duration-150',
                        checked ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
                      )}
                    >
                      <Check className="size-2 stroke-[3.5]" />
                    </span>
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-text-primary">
                    {card.title}
                  </span>
                </label>
                <TemplateInfoButton card={card} />
              </div>
            )
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        {hiddenCount > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="-ml-2.5"
            onClick={() => setExpanded(true)}
          >
            <ChevronDown className="size-3.5" aria-hidden />
            Show all {ready.length} templates
          </Button>
        ) : expanded && !searching && ready.length > COLLAPSED_COUNT ? (
          <Button type="button" size="xs" variant="ghost" className="-ml-2.5" onClick={() => setExpanded(false)}>
            <ChevronDown className="size-3.5 rotate-180" aria-hidden />
            Show fewer
          </Button>
        ) : (
          <span />
        )}
        {!customActive ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="-mr-2.5 text-text-muted"
            disabled={disabled}
            onClick={() => {
              setCustomRequested(true)
              // Start from the current choice so its exact ID is visible and editable.
              if (selected) onChange(selected.templateId)
              requestAnimationFrame(() => customRef.current?.select())
            }}
          >
            Use a template ID or alias
          </Button>
        ) : null}
      </div>

      {customActive ? (
        <div className="space-y-1.5">
          <Field
            label="Template ID or alias"
            hint="Any ready template ID, snapshot ID, or workspace alias you can access."
            error={error}
            required
          >
            {(control) => (
              <Input
                {...control}
                ref={customRef}
                value={value}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value)}
                placeholder="tpl-…, snap-…, or alias"
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                className="h-9 font-mono text-xs"
              />
            )}
          </Field>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="-ml-2.5 text-text-muted"
            onClick={() => {
              setCustomRequested(false)
              if (selected === undefined) onChange('')
            }}
          >
            <X className="size-3.5" aria-hidden />
            Choose from the list instead
          </Button>
        </div>
      ) : error ? (
        <p role="alert" className="text-xs text-state-error">{error}</p>
      ) : null}
    </div>
  )
}

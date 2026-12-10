import type { TemplateSummary } from '@corevelos/contract'
import { ChevronDown, Search, X } from 'lucide-react'
import { useId, useMemo, useRef, useState } from 'react'

import { Button } from '../../../components/ui/button'
import { Field } from '../../../components/ui/field'
import { Input } from '../../../components/ui/input'
import { Skeleton } from '../../../components/ui/skeleton'
import { useTemplates } from '../../../lib/api/core-hooks'
import { templateGuide } from '../../../lib/template-guides'
import { sandboxDefaultTemplate, sandboxTemplateChoices, templateName, templateSourceLabel } from '../../../lib/templates'
import { cn } from '../../../lib/utils'
import { summarizeTemplateDescription } from '../../../lib/vm-creation'
import { SelectionDot, choiceCardClassName } from './form-primitives'

const COLLAPSED_COUNT = 6

export interface TemplateCardModel {
  id: string
  title: string
  description: string
  tag?: 'Default' | 'Private' | 'Snapshot'
  monogram: string
}

export function templateCardModel(template: TemplateSummary, defaultId: string | undefined): TemplateCardModel {
  const guide = templateGuide(template)
  const title = guide?.title ?? templateName(template)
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
    description: summarizeTemplateDescription(guide?.description) ?? templateSourceLabel(template),
    ...(tag ? { tag } : {}),
    monogram: (title.match(/[a-z0-9]/i)?.[0] ?? '#').toUpperCase(),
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
 * "What should it run?" — the most consequential launch decision, shown as
 * scannable cards with a plain description instead of a bare dropdown. Power
 * users can still search the full catalogue or paste a template ID / alias.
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
        <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3" role="status" aria-label="Loading templates">
          {Array.from({ length: 3 }, (_, index) => (
            <Skeleton key={index} className="h-[4.75rem] rounded-lg" />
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
        <div role="radiogroup" aria-label="Template" className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {visible.map((template) => {
            const card = templateCardModel(template, defaultTemplate?.templateId)
            const checked = !customActive && selected?.templateId === template.templateId
            return (
              <label
                key={card.id}
                data-template-card
                className={cn(choiceCardClassName(checked, disabled), 'min-w-0 items-start gap-3 p-3')}
              >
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
                <span
                  aria-hidden
                  className={cn(
                    'flex size-9 shrink-0 items-center justify-center rounded-md text-sm font-semibold ring-1 ring-inset transition-colors',
                    checked
                      ? 'bg-brand-500/14 text-tone-brand ring-brand-500/30'
                      : 'bg-surface-hover text-text-secondary ring-border-subtle',
                  )}
                >
                  {card.monogram}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-text-primary" title={card.title}>
                      {card.title}
                    </span>
                    {card.tag ? (
                      <span className="shrink-0 rounded-xs bg-surface-hover px-1.5 py-px text-[0.6875rem] font-medium text-text-muted ring-1 ring-border-subtle ring-inset">
                        {card.tag}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-text-muted" title={card.description}>
                    {card.description}
                  </span>
                </span>
                <SelectionDot selected={checked} disabled={disabled} />
              </label>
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

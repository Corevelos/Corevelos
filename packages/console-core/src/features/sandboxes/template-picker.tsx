import { Check, ChevronDown, Layers, Search } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import { Button } from '../../components/ui/button'
import { dialogTextFieldClassName } from '../../components/ui/control-styles'
import { Field } from '../../components/ui/field'
import { Input, inputClassName } from '../../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { useTemplates } from '../../lib/api/core-hooks'
import { sandboxDefaultTemplate, sandboxTemplateChoices, templateName } from '../../lib/templates'
import { cn } from '../../lib/utils'

export function TemplatePicker({
  value,
  onChange,
  error,
  label = 'Base template',
}: {
  value: string
  onChange: (value: string) => void
  error?: string
  label?: string
}) {
  const templates = useTemplates({ kind: 'template' })
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const customRef = useRef<HTMLInputElement>(null)
  const focusCustom = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const defaultTemplate = sandboxDefaultTemplate(templates.data ?? [])
  // An empty value deliberately remains an omitted API field, so the server still
  // owns the deployment default. Resolve it here only to show its real catalog name.
  const selected = value === ''
    ? defaultTemplate
    : templates.data?.find((template) => template.templateId === value || template.aliases.includes(value))
  const customSelected = custom || (value !== '' && selected === undefined)
  const available = sandboxTemplateChoices(templates.data ?? [], query)
  const options = available.map((template) => ({
    id: template.templateId,
    name: templateName(template),
    private: template.source === 'user' || template.source === 'snapshot',
  }))
  const activeIndex = options.length === 0 ? -1 : Math.min(active, options.length - 1)

  useEffect(() => {
    if (open && activeIndex >= 0) {
      listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activeIndex, query])

  function changeOpen(next: boolean) {
    setOpen(next)
    if (next) {
      setQuery('')
      const selectedIndex = sandboxTemplateChoices(templates.data ?? [])
        .findIndex((template) => template.templateId === selected?.templateId)
      setActive(Math.max(0, selectedIndex))
    }
  }

  function choose(index: number) {
    const option = options[index]
    if (option === undefined) return
    setCustom(false)
    onChange(option.id)
    setOpen(false)
  }

  const selectedTag = customSelected
    ? 'Custom'
    : selected?.source === 'user' || selected?.source === 'snapshot'
      ? 'Private'
      : selected?.isDefault || value === ''
        ? 'Default'
        : undefined

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Field label={label} className="min-w-0" error={customSelected ? undefined : error}>
        {(control) => (
          <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger
              {...control}
              aria-haspopup="listbox"
              aria-controls={open ? listId : undefined}
              className={cn(
                inputClassName,
                dialogTextFieldClassName,
                'h-9 cursor-pointer items-center justify-between gap-2 text-left text-sm shadow-none hover:bg-secondary-bg-hover data-[state=open]:bg-secondary-bg-hover',
              )}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <Layers className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                <span className="min-w-0 truncate text-text-primary">
                  {customSelected ? 'Custom template' : selected ? templateName(selected) : 'Base template'}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {selectedTag ? (
                  <span className="rounded-sm bg-surface-hover px-1.5 py-0.5 text-[11px] font-medium text-text-muted">
                    {selectedTag}
                  </span>
                ) : null}
                <ChevronDown
                  className={cn(
                    'size-3.5 shrink-0 text-text-muted motion-safe:transition-transform motion-safe:duration-150',
                    open && 'rotate-180',
                  )}
                  aria-hidden
                />
              </span>
            </PopoverTrigger>
            <PopoverContent
              className="flex max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) min-w-64 max-w-[calc(100vw-3rem)] flex-col overflow-hidden bg-secondary-bg p-0"
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                searchRef.current?.focus()
              }}
              onCloseAutoFocus={(event) => {
                if (focusCustom.current) {
                  event.preventDefault()
                  focusCustom.current = false
                  requestAnimationFrame(() => customRef.current?.focus())
                }
              }}
              onWheel={(event) => {
                if (event.ctrlKey || event.deltaY === 0) return
                const list = listRef.current
                if (!list) return

                // The dialog's scroll lock blocks native wheel scrolling on this portal.
                const delta = event.deltaMode === 1
                  ? event.deltaY * 16
                  : event.deltaMode === 2
                    ? event.deltaY * list.clientHeight
                    : event.deltaY
                event.preventDefault()
                list.scrollTop += delta
              }}
            >
              <div className="relative shrink-0 border-b border-border-subtle p-2">
                <Search className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
                <Input
                  ref={searchRef}
                  type="search"
                  role="combobox"
                  aria-label="Search templates"
                  aria-expanded={open}
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={activeIndex < 0 ? undefined : `${listId}-${activeIndex}`}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder="Search templates…"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value)
                    setActive(0)
                  }}
                  onKeyDown={(event) => {
                    // Keep text editing keys native; only list navigation consumes them.
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                      event.preventDefault()
                      const step = event.key === 'ArrowDown' ? 1 : -1
                      setActive(options.length === 0 ? 0 : (activeIndex + step + options.length) % options.length)
                    } else if (event.key === 'Enter') {
                      event.preventDefault()
                      if (!event.nativeEvent.isComposing) choose(activeIndex)
                    }
                  }}
                  className="h-9 bg-surface-control pl-8 text-xs shadow-none ring-0 hover:ring-0 focus:outline-none"
                />
              </div>
              <div ref={listRef} id={listId} role="listbox" aria-label="Templates" className="min-h-0 max-h-56 overflow-y-auto overscroll-contain p-1.5">
                {options.map((option, index) => (
                  <div
                    key={option.id}
                    id={`${listId}-${index}`}
                    data-index={index}
                    role="option"
                    aria-selected={!customSelected && option.id === selected?.templateId}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(index)}
                    className={cn(
                      'mx-0.5 my-0.5 flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-xs text-text-secondary transition-colors hover:bg-secondary-bg-hover hover:text-text-primary',
                      index === activeIndex && 'bg-secondary-bg-hover text-text-primary',
                    )}
                  >
                    <Check
                      className={cn(
                        'size-3.5 shrink-0',
                        customSelected || option.id !== selected?.templateId ? 'invisible' : 'text-text-primary',
                      )}
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1 truncate" title={option.name}>{option.name}</span>
                    {option.private ? (
                      <span className="shrink-0 text-[0.75rem] text-text-faint">Private</span>
                    ) : option.id === defaultTemplate?.templateId ? (
                      <span className="shrink-0 text-[0.75rem] text-text-faint">Default</span>
                    ) : null}
                  </div>
                ))}
              </div>
              {templates.isPending ? <p role="status" className="px-3 py-2 text-xs text-text-faint">Loading templates…</p> : null}
              {!templates.isPending && !templates.isError && options.length === 0 ? (
                <p role="status" className="px-2 py-3 text-center text-xs text-text-muted">No matching templates.</p>
              ) : null}
              {templates.isError ? (
                <div className="flex items-center justify-between gap-2 px-2 py-1">
                  <span role="status" className="text-xs text-text-muted">Templates could not load.</span>
                  <Button size="xs" variant="ghost" className="hover:bg-secondary-bg-hover" loading={templates.isFetching} onClick={() => void templates.refetch()}>Retry</Button>
                </div>
              ) : null}
              <div className="shrink-0 border-t border-border-subtle p-1">
                <Button
                  size="xs"
                  variant="ghost"
                  className="w-full justify-start px-2 hover:bg-secondary-bg-hover"
                  onClick={() => {
                    focusCustom.current = true
                    setCustom(true)
                    if (!customSelected) onChange(query.trim())
                    setOpen(false)
                  }}
                >
                  Enter ID or alias…
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        )}
      </Field>
      {customSelected ? (
        <Field label="Template ID or alias" error={error} required>
          {(control) => (
            <Input
              {...control}
              ref={customRef}
              value={value}
              onChange={(event) => onChange(event.target.value)}
              placeholder="tpl-… , snap-… , or workspace alias"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              className="h-9 font-mono text-xs"
            />
          )}
        </Field>
      ) : null}
    </div>
  )
}

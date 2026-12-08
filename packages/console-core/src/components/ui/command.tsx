import type { LucideIcon } from 'lucide-react'
import { Search } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { Dialog, DialogContent, DialogTitle } from './dialog'
import { Kbd } from './kbd'
import { filterEntries } from '../../lib/palette'
import { cn } from '../../lib/utils'

/**
 * The command palette's shell: a filtered, keyboard-driven list in a dialog.
 *
 * Written here rather than pulled in as a dependency because the behaviour is small and
 * the accessibility contract is the part that matters: the input keeps focus the whole
 * time and announces the active option through `aria-activedescendant`, so the list is
 * navigable by keyboard and legible to a screen reader without the focus ring ever
 * leaving the text field. A roving `tabIndex` would break the search-as-you-type
 * interaction that is the entire reason a palette exists.
 *
 * Mouse hover moves the selection too, so Enter always commits what the eye is on.
 */

export interface CommandEntry {
  id: string
  label: string
  group: string
  keywords?: readonly string[]
  icon?: LucideIcon
  /** Right-aligned context: a shortcut, a state, a subtitle. */
  hint?: ReactNode
  /** Rendered muted under the label. Kept short — this is a list, not a form. */
  detail?: string
  destructive?: boolean
  run: () => void
}

export function CommandPaletteDialog({
  open,
  onOpenChange,
  entries,
  placeholder = 'Search commands, machines, pages…',
  footer,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  entries: readonly CommandEntry[]
  placeholder?: string
  footer?: ReactNode
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const listRef = useRef<HTMLDivElement | null>(null)

  const matches = useMemo(() => filterEntries(entries, query), [entries, query])

  // A new query invalidates the old cursor position, and an empty list has no cursor.
  useEffect(() => {
    setActive(0)
  }, [query])

  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  useEffect(() => {
    const element = listRef.current?.querySelector(`[data-index="${active}"]`)
    element?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const groups = useMemo(() => {
    const order: string[] = []
    const byGroup = new Map<string, { entry: CommandEntry; index: number }[]>()
    matches.forEach((entry, index) => {
      const bucket = byGroup.get(entry.group)
      if (bucket === undefined) {
        order.push(entry.group)
        byGroup.set(entry.group, [{ entry, index }])
      } else {
        bucket.push({ entry, index })
      }
    })
    return order.map((group) => ({ group, rows: byGroup.get(group) ?? [] }))
  }, [matches])

  const commit = (index: number) => {
    const entry = matches[index]
    if (entry === undefined) return
    onOpenChange(false)
    // After the dialog's own close handling, so a command that opens another dialog
    // does not race this one's focus restoration.
    queueMicrotask(() => entry.run())
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showClose={false}
        className="top-[12%] max-w-xl translate-y-0 gap-0 bg-surface-control p-0"
        aria-describedby={undefined}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setActive((current) => (matches.length === 0 ? 0 : (current + 1) % matches.length))
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            setActive((current) =>
              matches.length === 0 ? 0 : (current - 1 + matches.length) % matches.length,
            )
          } else if (event.key === 'Home') {
            event.preventDefault()
            setActive(0)
          } else if (event.key === 'End') {
            event.preventDefault()
            setActive(Math.max(0, matches.length - 1))
          } else if (event.key === 'Enter') {
            event.preventDefault()
            commit(active)
          }
        }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>

        <div className="flex items-center gap-2 border-b border-border-subtle bg-surface-control px-3">
          <Search className="size-4 shrink-0 text-text-faint" aria-hidden />
          {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the palette exists to be typed into */}
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-autocomplete="list"
            aria-label="Search commands"
            aria-activedescendant={
              matches[active] === undefined ? undefined : `${listId}-${active}`
            }
            className="min-h-11 min-w-0 flex-1 bg-surface-control py-2 text-sm max-md:text-base text-text-primary outline-none placeholder:text-text-faint"
          />
        </div>

        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Commands"
          className="max-h-[min(60dvh,26rem)] overflow-y-auto p-1.5"
        >
          {matches.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-text-muted">
              Nothing matches “{query}”.
            </p>
          ) : (
            groups.map(({ group, rows }) => (
              <div key={group} className="mb-1 last:mb-0">
                <p className="px-2 py-1 text-xs font-medium tracking-wide text-text-faint uppercase">
                  {group}
                </p>
                {rows.map(({ entry, index }) => {
                  const Icon = entry.icon
                  const selected = index === active
                  return (
                    <div
                      key={entry.id}
                      id={`${listId}-${index}`}
                      data-index={index}
                      role="option"
                      aria-selected={selected}
                      onMouseMove={() => setActive(index)}
                      onClick={() => commit(index)}
                      className={cn(
                        'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm',
                        selected ? 'bg-surface-selected' : 'bg-transparent',
                        entry.destructive === true ? 'text-state-error' : 'text-text-secondary',
                        selected && entry.destructive !== true && 'text-text-primary',
                      )}
                    >
                      {Icon === undefined ? (
                        <span className="size-4 shrink-0" aria-hidden />
                      ) : (
                        <Icon
                          className={cn(
                            'size-4 shrink-0',
                            entry.destructive === true ? 'text-state-error' : 'text-text-muted',
                          )}
                          aria-hidden
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {entry.label}
                        {entry.detail === undefined ? null : (
                          <span className="ml-2 text-xs text-text-faint">{entry.detail}</span>
                        )}
                      </span>
                      {entry.hint === undefined ? null : (
                        <span className="shrink-0 text-xs text-text-faint">{entry.hint}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-border-subtle px-3 py-2 text-xs text-text-faint">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            to move
          </span>
          <span className="flex items-center gap-1">
            <Kbd>↵</Kbd>
            to run
          </span>
          <span className="flex items-center gap-1">
            <Kbd>esc</Kbd>
            to close
          </span>
          {footer === undefined ? null : <span className="ml-auto">{footer}</span>}
        </div>
      </DialogContent>
    </Dialog>
  )
}

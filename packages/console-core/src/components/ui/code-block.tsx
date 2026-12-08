import type { ReactNode } from 'react'

import { cn } from '../../lib/utils'

import { CopyButton } from './copy-button'

/**
 * A monospace block for command output, a snippet, or an error body.
 *
 * Content goes in as a text node — never `dangerouslySetInnerHTML`. Everything shown
 * here comes from inside a sandbox, so it is attacker-controlled by definition, and
 * React escaping it is the whole defence.
 *
 * No syntax highlighting: Monaco covers editing, and a second highlighter would be a
 * large dependency to make already-legible output slightly prettier.
 */
export function CodeBlock({
  children,
  className,
  copyValue,
  label,
  wrap = false,
}: {
  children: string
  className?: string
  /** Shows a copy button. Usually the same string as `children`. */
  copyValue?: string
  label?: ReactNode
  wrap?: boolean
}) {
  return (
    <div
      className={cn(
        'group relative overflow-hidden rounded-md bg-surface-sunken ring-1 ring-border-subtle ring-inset',
        className,
      )}
    >
      {label === undefined ? null : (
        <div className="flex min-h-8 items-center border-b border-border-subtle px-3 py-1.5 text-xs text-text-faint">
          {label}
        </div>
      )}
      {copyValue === undefined ? null : (
        <CopyButton
          value={copyValue}
          label="snippet"
          className="absolute top-1.5 right-1.5 bg-surface-raised opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        />
      )}
      <pre
        className={cn(
          'overflow-x-auto p-3 font-mono text-xs leading-relaxed text-text-secondary',
          wrap && 'whitespace-pre-wrap break-words',
        )}
      >
        <code>{children}</code>
      </pre>
    </div>
  )
}

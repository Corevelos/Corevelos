/** Typed agent parts keep prose, reasoning and tool output on separate paths. */
import { memo, useMemo, useState, type ReactNode } from 'react'
import { ChevronRight, FileText } from 'lucide-react'

import { CodeBlock } from '../../components/ui/code-block'
import { cn } from '../../lib/utils'
import type { VelosPart } from './store'
import { StreamingText } from './streaming-text'
import { Markdown, StreamingMarkdown } from './markdown'
import { CompleteContent } from './complete-content'

export { Markdown, StreamingMarkdown } from './markdown'

function Collapsible({ summary, children, defaultOpen = false }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean }): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-w-0 items-center gap-1.5 py-0.5 font-sans text-xs leading-5 text-left text-text-muted transition hover:text-text-secondary"
      >
        <ChevronRight className={cn('size-3 shrink-0 text-text-faint transition-transform', open && 'rotate-90')} />
        {summary}
      </button>
      {open ? <div className="mt-1 border-l border-border-subtle pl-3">{children}</div> : null}
    </div>
  )
}

/**
 * A tool call renders as a quiet, borderless one-line row — a chevron followed
 * by the tool name and its target on one text baseline — so a run reads as an activity
 * list, not a stack of heavy boxes. The noisy output (shell stdout, a file's
 * contents, a tool's JSON, a loaded skill's body) is collapsed by default and
 * revealed on click, indented under a thin rule. Errors open themselves — a
 * failure is the one output worth seeing without a click.
 */
const PRETTY_LIMIT = 20_000

/** JSON output is pretty-printed when it parses; everything else is shown raw. */
function formatOutput(output: string): string {
  if (output.length > PRETTY_LIMIT) return output.slice(0, PRETTY_LIMIT)
  const trimmed = output.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      /* not JSON — fall through to raw */
    }
  }
  return output
}

interface PartContext { conversationId?: string; messageId?: string }
const renderCompleteMarkdown = (text: string) => <Markdown text={text} />
const renderCompleteOutput = (text: string) => <CodeBlock wrap>{text.length <= PRETTY_LIMIT ? formatOutput(text) : text}</CodeBlock>

function contentRevision(total: number, snippet: string | undefined): string {
  const text = snippet ?? ''
  if (text.length <= 128) return `${total}:${text.length}:${text}`
  return `${total}:${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`
}

function CompletePart({ context, part, field, streaming, preview }: { context: PartContext; part: VelosPart; field: 'text' | 'output'; streaming: boolean; preview: ReactNode }): ReactNode {
  const total = (field === 'text' ? part.preview?.textChars : part.preview?.outputChars) ?? 0
  const snippet = field === 'text' ? part.text : part.state?.output
  const size = snippet?.length ?? 0
  if (total <= size || !context.conversationId || !context.messageId) return preview
  return <CompleteContent address={{ conversationId: context.conversationId, messageId: context.messageId, partId: part.id, partOffset: part.sourceIndex ?? 0, field }} revision={contentRevision(total, snippet)} streaming={streaming} preview={preview} render={field === 'text' ? renderCompleteMarkdown : renderCompleteOutput} />
}

function ToolPart({ part, context, interrupted = false }: { part: VelosPart; context: PartContext; interrupted?: boolean }): ReactNode {
  // `open` follows the error state reactively until the user clicks, then their
  // choice sticks — so a tool that streams from running→error still auto-opens.
  const [override, setOverride] = useState<boolean | null>(null)
  const status = part.state?.status ?? 'pending'
  const input = part.state?.input ?? {}
  const output = part.state?.output
  const hasOutput = (typeof output === 'string' && output.trim().length > 0) || (part.preview?.outputChars ?? 0) > (output?.length ?? 0)
  const label = part.tool ?? 'tool'
  const rawTitle =
    part.state?.title ??
    (typeof input.command === 'string'
      ? input.command
      : typeof input.filePath === 'string'
        ? input.filePath
        : typeof input.path === 'string'
          ? input.path
          : '')
  const title = rawTitle && rawTitle !== label ? rawTitle : ''
  const stopped = interrupted && ['running', 'pending', 'error'].includes(status)
  const running = !stopped && (status === 'running' || status === 'pending')
  const errored = !stopped && status === 'error'
  const open = (override ?? errored) && hasOutput
  const body = useMemo(() => open && hasOutput ? running ? (output ?? '').slice(0, PRETTY_LIMIT) : formatOutput(output ?? '') : '', [open, hasOutput, output, running])
  return (
    <div className="text-xs">
      <button
        type="button"
        aria-expanded={hasOutput ? open : undefined}
        title={title ? `${label}: ${title}` : label}
        onClick={() => hasOutput && setOverride(!open)}
        className={cn(
          'flex w-full min-w-0 items-center gap-1.5 py-0.5 font-sans text-xs leading-5 text-left transition',
          hasOutput ? 'cursor-pointer hover:text-text-secondary' : 'cursor-default',
        )}
      >
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-text-faint transition-transform',
            open && 'rotate-90',
            !hasOutput && 'invisible',
          )}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate">
          <span className={cn('font-medium', errored ? 'text-state-error' : 'text-text-secondary')}>{label}</span>
          {title ? <span className="ml-2 font-normal text-text-muted">{title}</span> : null}
        </span>
        {running || errored || stopped ? <span className={cn('shrink-0 pl-2 font-normal', stopped ? 'text-text-muted' : running ? 'text-tone-brand' : 'text-state-error')}>
          {stopped ? 'stopped' : running ? 'running' : 'failed'}
        </span> : null}
      </button>
      {open ? (
        <div className="mt-1 mb-1 border-l border-border-subtle pl-3">
          <CompletePart context={context} part={part} field="output" streaming={running} preview={<CodeBlock wrap>{body}</CodeBlock>} />
        </div>
      ) : null}
    </div>
  )
}

export const MessagePart = memo(function MessagePart({ part, streaming = false, interrupted = false, conversationId, messageId }: { part: VelosPart; streaming?: boolean; interrupted?: boolean } & PartContext): ReactNode {
  const context = { conversationId, messageId }
  switch (part.type) {
    case 'text':
      return typeof part.text === 'string' && (part.text.length > 0 || (part.preview?.textChars ?? 0) > 0) ? <CompletePart context={context} part={part} field="text" streaming={streaming} preview={streaming ? <StreamingMarkdown text={part.text} /> : <Markdown text={part.text} />} /> : null
    case 'reasoning':
      return typeof part.text === 'string' && (part.text.trim().length > 0 || (part.preview?.textChars ?? 0) > part.text.length) ? (
        <Collapsible summary="Reasoning">
          <div className="text-xs italic text-text-muted">
            <CompletePart context={context} part={part} field="text" streaming={streaming} preview={streaming ? <StreamingText text={part.text} className="whitespace-pre-wrap break-words" /> : <Markdown text={part.text} />} />
          </div>
        </Collapsible>
      ) : null
    case 'tool':
      return <ToolPart part={part} context={context} interrupted={interrupted} />
    case 'file':
      return (
        <div className="flex items-center gap-1.5 text-xs text-text-muted">
          <FileText className="size-3.5" aria-hidden />
          {String((part as { filename?: string }).filename ?? (part as { path?: string }).path ?? 'file')}
        </div>
      )
    case 'step-start':
    case 'step-finish':
      return null
    default:
      return null
  }
})

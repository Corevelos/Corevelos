import { KeyRound, Plus } from 'lucide-react'
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react'

import { Button } from '../../components/ui/button'
import { CopyButton, copyText } from '../../components/ui/copy-button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { cn } from '../../lib/utils'
import { useConsoleRuntime } from '../../runtime/console-context'
import { CreateKeyDialog } from '../keys/create-key-dialog'
import { resolveCodingAgentEndpoints } from '../onboarding/onboarding-config'
import {
  CREATE_VM_METHODS,
  buildVmMethodAgentPrompt,
  buildVmMethodSnippets,
  tokenizeCodeSnippet,
  type CodeLanguage,
  type CreateVmMethodId,
  type SyntaxTokenKind,
} from './vm-methods-config'

const AGENT_LOGOS = [
  { id: 'claude', name: 'Claude Code', src: '/coding-agents/claude.webp', lightFilter: '' },
  {
    id: 'codex',
    name: 'Codex',
    src: '/coding-agents/codex.webp',
    lightFilter: '[[data-theme=light]_&]:brightness-75 [[data-theme=light]_&]:saturate-150',
  },
  { id: 'cursor', name: 'Cursor', src: '/coding-agents/cursor.webp', lightFilter: '[[data-theme=light]_&]:invert' },
] as const

const SYNTAX_TOKEN_CLASS: Record<SyntaxTokenKind, string> = {
  plain: 'text-text-secondary',
  keyword: 'text-agent-300 [[data-theme=light]_&]:text-agent-600',
  command: 'text-accent-300 [[data-theme=light]_&]:text-accent-600',
  string: 'text-brand-300 [[data-theme=light]_&]:text-brand-700',
  property: 'text-info-300 [[data-theme=light]_&]:text-info-600',
  number: 'text-warn-300 [[data-theme=light]_&]:text-warn-600',
  punctuation: 'text-text-faint',
}

interface MethodRow {
  readonly label: string
  readonly code: string
  readonly language: CodeLanguage
  readonly copyLabel: string
}

function HighlightedCode({ code, language }: { code: string; language: CodeLanguage }) {
  const lines = useMemo(() => tokenizeCodeSnippet(code, language), [code, language])
  return (
    <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] leading-[1.65]">
      <code>
        {lines.map((tokens, lineIdx) => (
          <Fragment key={lineIdx}>
            {lineIdx > 0 ? '\n' : null}
            {tokens.map((token, tokenIdx) => (
              <span key={tokenIdx} className={SYNTAX_TOKEN_CLASS[token.kind]}>
                {token.text}
              </span>
            ))}
          </Fragment>
        ))}
      </code>
    </pre>
  )
}

function MethodTable({ rows }: { rows: readonly MethodRow[] }) {
  return (
    <div className="flex flex-1 flex-col divide-y divide-border-subtle">
      {rows.map((row) => (
        <div
          key={row.label}
          className="grid grid-cols-1 last:flex-1 sm:grid-cols-[9.5rem_minmax(0,1fr)] sm:divide-x sm:divide-border-subtle"
        >
          <div className="flex items-start px-5 pt-3.5 pb-1 text-xs font-medium text-text-primary sm:py-3.5">
            {row.label}
          </div>
          <div className="flex min-w-0 items-start gap-3 bg-surface-sunken/55 px-5 py-3.5">
            <HighlightedCode code={row.code} language={row.language} />
            <CopyButton
              value={row.code}
              label={row.copyLabel}
              variant="ghost"
              size="icon-xs"
              className="mt-0.5 shrink-0 text-text-muted hover:bg-secondary-bg-hover hover:text-text-primary focus-visible:outline-none"
            />
          </div>
        </div>
      ))}
    </div>
  )
}

export interface CreateVmMethodsPanelProps {
  /** `inline` renders a balanced centered table box in the empty `/machines` panel; `dialog` sits inside a modal. */
  variant?: 'inline' | 'dialog'
  /** Initial active tab (defaults to `'cli'`). */
  defaultMethod?: CreateVmMethodId
  projectId?: string
  projectName?: string
  className?: string
}

/**
 * Table-structured "Other ways to create VMs" card (CLI default, Python, JS,
 * MCP) with IDE syntax-highlighted commands and a shared coding-agent footer.
 */
export function CreateVmMethodsPanel({
  variant = 'inline',
  defaultMethod = 'cli',
  projectId,
  projectName,
  className,
}: CreateVmMethodsPanelProps) {
  const runtime = useConsoleRuntime()
  const [method, setMethod] = useState<CreateVmMethodId>(defaultMethod)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied'>('idle')
  const [createKeyOpen, setCreateKeyOpen] = useState(false)
  const [manualPromptOpen, setManualPromptOpen] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const timerRef = useRef<number | undefined>(undefined)
  const lastAnnouncementRef = useRef('')
  const headingId = useId()

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const { apiUrl, consoleKeysUrl } = useMemo(
    () => resolveCodingAgentEndpoints({ edition: runtime.edition }),
    [runtime.edition],
  )
  const snippets = useMemo(
    () => buildVmMethodSnippets({ apiUrl, edition: runtime.edition, projectId }),
    [apiUrl, runtime.edition, projectId],
  )
  const agentPrompt = useMemo(
    () =>
      buildVmMethodAgentPrompt({
        method,
        apiUrl,
        consoleKeysUrl,
        edition: runtime.edition,
        projectId,
        projectName,
      }),
    [method, apiUrl, consoleKeysUrl, runtime.edition, projectId, projectName],
  )
  const activeMeta = CREATE_VM_METHODS.find((item) => item.id === method) ?? CREATE_VM_METHODS[0]!

  const rowsByMethod: Record<CreateVmMethodId, readonly MethodRow[]> = useMemo(
    () => ({
      cli: [
        { label: 'Install', code: snippets.cli.install, language: 'bash', copyLabel: 'CLI install command' },
        {
          label: snippets.cli.authLabel,
          code: snippets.cli.auth,
          language: 'bash',
          copyLabel: snippets.cli.supportsBrowserAuth ? 'CLI browser sign-in command' : 'CLI configure commands',
        },
        { label: 'Create VM', code: snippets.cli.create, language: 'bash', copyLabel: 'CLI create VM command' },
      ],
      python: [
        { label: 'Install', code: snippets.python.install, language: 'bash', copyLabel: 'Python install command' },
        { label: 'Create VM', code: snippets.python.create, language: 'python', copyLabel: 'Python SDK snippet' },
      ],
      javascript: [
        { label: 'Install', code: snippets.javascript.install, language: 'bash', copyLabel: 'JS install command' },
        { label: 'Create VM', code: snippets.javascript.create, language: 'typescript', copyLabel: 'JS SDK snippet' },
      ],
      mcp: [
        { label: 'Hosted URL', code: snippets.mcp.hostedUrl, language: 'url', copyLabel: 'Hosted MCP URL' },
        { label: 'Hosted JSON', code: snippets.mcp.hostedConfig, language: 'json', copyLabel: 'Hosted MCP JSON config' },
        { label: 'Local MCP', code: snippets.mcp.localInstall, language: 'bash', copyLabel: 'Local MCP CLI commands' },
      ],
    }),
    [snippets],
  )

  const handleCopyPrompt = async () => {
    const ok = await copyText(agentPrompt)
    window.clearTimeout(timerRef.current)
    let nextMessage = ok
      ? `${activeMeta.label} coding-agent prompt copied.`
      : 'Clipboard access blocked. Copy the prompt from the dialog.'
    if (nextMessage === lastAnnouncementRef.current) nextMessage += '\u00A0'
    lastAnnouncementRef.current = nextMessage
    setAnnouncement(nextMessage)
    if (!ok) {
      setCopyStatus('idle')
      setManualPromptOpen(true)
      return
    }
    setCopyStatus('copied')
    timerRef.current = window.setTimeout(() => {
      setCopyStatus('idle')
      setAnnouncement('')
    }, 2400)
  }

  const isInline = variant === 'inline'

  return (
    <div
      aria-labelledby={isInline ? headingId : undefined}
      className={cn(
        isInline && 'mx-auto w-full max-w-[52rem] overflow-hidden rounded-xl border border-border-default bg-surface-base',
        className,
      )}
    >
      <Tabs
        value={method}
        onValueChange={(next) => {
          setMethod(next as CreateVmMethodId)
          setCopyStatus('idle')
        }}
      >
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5',
            !isInline && 'bg-surface-base/40',
          )}
        >
          {isInline ? (
            <h2
              id={headingId}
              className="text-sm font-semibold tracking-tight text-text-primary"
            >
              Other ways to create VMs
            </h2>
          ) : null}

          <div className="overflow-x-auto">
            <TabsList
              aria-label="Other ways to create VMs"
              className="inline-flex min-w-max items-center gap-1 rounded-lg border border-border-subtle bg-surface-sunken p-0.5 ring-0"
            >
              {CREATE_VM_METHODS.map((item) => (
                <TabsTrigger
                  key={item.id}
                  value={item.id}
                  className="min-h-8 cursor-pointer rounded-md border border-transparent px-3.5 py-1 text-xs font-medium text-text-muted transition-colors hover:bg-secondary-bg-hover hover:text-text-primary focus-visible:outline-none data-[state=active]:border-border-default data-[state=active]:bg-secondary-bg data-[state=active]:text-text-primary data-[state=active]:shadow-none"
                >
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
        </div>

        {/* All 4 panels share one CSS grid cell so container height stays identical across every tab */}
        <div className="grid">
          {CREATE_VM_METHODS.map((item) => {
            const inactive = method !== item.id
            return (
              <TabsContent
                key={item.id}
                value={item.id}
                forceMount
                inert={inactive || undefined}
                aria-hidden={inactive || undefined}
                className="col-start-1 row-start-1 mt-0 flex flex-col data-[state=inactive]:pointer-events-none data-[state=inactive]:invisible data-[state=inactive]:flex data-[state=inactive]:select-none"
              >
                <MethodTable rows={rowsByMethod[item.id]} />
                {item.id === 'cli' && snippets.cli.supportsBrowserAuth ? (
                  <p className="mt-auto border-t border-border-subtle px-5 py-3 text-xs text-text-muted">
                    Authentication opens in your browser and uses your Console account.
                  </p>
                ) : item.id === 'cli' || item.id === 'python' || item.id === 'javascript' ? (
                  <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-5 py-2.5">
                    <p className="text-xs text-text-muted">
                      Set{' '}
                      <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[12px] text-info-300 ring-1 ring-border-subtle ring-inset [[data-theme=light]_&]:text-info-600">
                        COREVELOS_API_KEY
                      </code>
                      {item.id !== 'cli' && !snippets.usesDefaultApiUrl ? (
                        <>
                          {' '}and{' '}
                          <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[12px] text-info-300 ring-1 ring-border-subtle ring-inset [[data-theme=light]_&]:text-info-600">
                            COREVELOS_API_URL
                          </code>
                        </>
                      ) : null}{' '}
                      in your environment.
                    </p>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => setCreateKeyOpen(true)}
                      className="h-7 shrink-0 gap-1.5 px-2.5 text-xs"
                    >
                      <KeyRound className="size-3.5" aria-hidden />
                      <span>Create key</span>
                    </Button>
                  </div>
                ) : null}
              </TabsContent>
            )
          })}
        </div>
      </Tabs>

      {/* Common footer bar across CLI, Python, JS, and MCP */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle bg-secondary-bg/45 px-5 py-3.5">
        <div className="flex items-center gap-2.5">
          <div
            className="flex shrink-0 items-center gap-1.5"
            role="group"
            aria-label="Claude Code, Codex, Cursor, and other coding agents"
          >
            {AGENT_LOGOS.map((agent) => (
              <img
                key={agent.id}
                src={agent.src}
                alt={agent.name}
                title={agent.name}
                width={15}
                height={15}
                className={cn('size-3.5 shrink-0 object-contain', agent.lightFilter)}
              />
            ))}
            <Plus className="size-3 shrink-0 text-text-faint" aria-hidden />
          </div>
          <span className="text-xs font-medium text-text-primary">Coding agent</span>
        </div>

        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={() => void handleCopyPrompt()}
          className="h-8 shrink-0 px-3 text-xs"
        >
          {copyStatus === 'copied' ? 'Copied' : 'Copy prompt'}
        </Button>
        <span role="status" aria-live="polite" className="sr-only">
          {announcement}
        </span>
      </div>

      {createKeyOpen ? (
        <CreateKeyDialog
          open={createKeyOpen}
          onOpenChange={setCreateKeyOpen}
          onCreated={() => {}}
        />
      ) : null}

      <Dialog open={manualPromptOpen} onOpenChange={setManualPromptOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base">Coding agent prompt ({activeMeta.label})</DialogTitle>
          </DialogHeader>
          <textarea
            aria-label="Coding agent prompt for manual copy"
            readOnly
            rows={7}
            value={agentPrompt}
            onFocus={(event) => event.currentTarget.select()}
            className="w-full resize-none rounded-lg border border-border-default bg-surface-sunken p-3 font-mono text-xs leading-5 text-text-secondary focus:outline-none"
          />
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function CreateVmMethodsDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId?: string
  projectName?: string
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[52rem] gap-0 p-0">
        <DialogHeader className="border-b border-border-subtle px-5 py-3.5">
          <DialogTitle className="text-sm font-semibold">Other ways to create VMs</DialogTitle>
        </DialogHeader>
        <CreateVmMethodsPanel
          variant="dialog"
          projectId={projectId}
          projectName={projectName}
        />
      </DialogContent>
    </Dialog>
  )
}

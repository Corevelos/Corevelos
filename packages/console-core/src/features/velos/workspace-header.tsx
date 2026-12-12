import { lazy, memo, Suspense, useEffect, useRef, useState } from 'react'
import { ExternalLink, FolderOpen, History, MoreHorizontal, Pencil, Plus, Square, Terminal } from 'lucide-react'
import type { VelosConversation } from '@corevelos/contract'
import { toast } from 'sonner'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { Tooltip } from '../../components/ui/tooltip'
import { Input } from '../../components/ui/input'
import { cn } from '../../lib/utils'
import { ConsoleLink } from '../../runtime/console-link'
import { useCreateConversation, useStopConversation, useUpdateConversation, useVelosConversation } from './api'
import { useVelosStore } from './store'
import { newConversationDefaults } from './workspace-model'

const FileBrowser = lazy(() => import('./file-browser'))
const ConversationHistory = lazy(() => import('./conversation-history'))
const TerminalPanel = lazy(() => import('../sandboxes/terminal-panel').then(module => ({ default: module.TerminalPanel })))

const WorkspaceFiles = memo(function WorkspaceFiles({ conversation }: { conversation: VelosConversation }) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <Tooltip content="Workspace files"><DialogTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Workspace files"><FolderOpen aria-hidden /></Button></DialogTrigger></Tooltip>
    <DialogContent className="h-[85dvh] max-h-[85dvh] w-[calc(100%_-_1rem)] max-w-5xl gap-3 overflow-hidden sm:w-[calc(100%_-_3rem)]">
      <DialogHeader><DialogTitle>Workspace files</DialogTitle><DialogDescription>Browse files in this agent’s workspace. Previews are read-only.</DialogDescription></DialogHeader>
      {open ? conversation.state === 'active' && conversation.sandboxId ? <Suspense fallback={<p role="status" className="p-4 text-sm text-text-muted">Opening files…</p>}><FileBrowser key={conversation.sandboxId} conversationId={conversation.id} sandboxId={conversation.sandboxId} /></Suspense>
        : <p className="p-4 text-sm text-text-muted">Files are available while the agent is running. Send a message to start or resume it.</p> : null}
    </DialogContent>
  </Dialog>
})

const WorkspaceTerminal = memo(function WorkspaceTerminal({ conversation }: { conversation: VelosConversation }) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <Tooltip content="Workspace terminal"><DialogTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Workspace terminal"><Terminal aria-hidden /></Button></DialogTrigger></Tooltip>
    <DialogContent className="h-[80dvh] max-h-[80dvh] w-[calc(100%_-_1rem)] max-w-5xl gap-3 overflow-hidden sm:w-[calc(100%_-_3rem)]">
      <DialogHeader><DialogTitle>Workspace terminal</DialogTitle><DialogDescription>Interactive shell inside this agent’s running machine.</DialogDescription></DialogHeader>
      {open ? conversation.state === 'active' && conversation.sandboxId ? <div className="min-h-0 flex-1 overflow-hidden rounded-md border border-border-subtle"><Suspense fallback={<p role="status" className="p-4 text-sm text-text-muted">Opening terminal…</p>}><TerminalPanel key={conversation.sandboxId} sandboxId={conversation.sandboxId} paused={false} /></Suspense></div>
        : <p className="p-4 text-sm text-text-muted">Terminal is available while the agent is running. Send a message to start or resume it.</p> : null}
    </DialogContent>
  </Dialog>
})

function SandboxActions({ conversation }: { conversation: VelosConversation }) {
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rename, setRename] = useState<string | null>(null)
  const stop = useStopConversation(conversation.id)
  const update = useUpdateConversation(conversation.id)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  return <>
    <DropdownMenu>
      <Tooltip content="Conversation actions"><DropdownMenuTrigger asChild><Button ref={triggerRef} variant="ghost" size="icon-sm" aria-label="Conversation actions"><MoreHorizontal aria-hidden /></Button></DropdownMenuTrigger></Tooltip>
      <DropdownMenuContent onCloseAutoFocus={event => { if (confirm || rename !== null) event.preventDefault() }}>
        <DropdownMenuItem onSelect={() => { setError(null); setRename(conversation.title) }}><Pencil aria-hidden />Rename conversation</DropdownMenuItem>
        {conversation.sandboxId ? <DropdownMenuItem asChild><ConsoleLink to="/machines/$sandboxId" params={{ sandboxId: conversation.sandboxId }}><ExternalLink aria-hidden />Open machine</ConsoleLink></DropdownMenuItem> : null}
        <DropdownMenuItem disabled={!['active', 'starting', 'paused'].includes(conversation.state)} onSelect={() => { setError(null); setConfirm(true) }}><Square aria-hidden />Stop machine</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={confirm} onOpenChange={open => { if (!stop.isPending) setConfirm(open) }}>
      <DialogContent className="w-[calc(100%_-_2rem)] max-w-md" showClose={!stop.isPending} onOpenAutoFocus={event => { event.preventDefault(); cancelRef.current?.focus() }} onCloseAutoFocus={event => { event.preventDefault(); triggerRef.current?.focus() }}>
        <DialogHeader><DialogTitle>Stop this machine?</DialogTitle><DialogDescription>The current task will stop and workspace files will be removed. Your saved conversation stays in history. Sending another message starts a new machine.</DialogDescription></DialogHeader>
        {error ? <p role="alert" className="text-sm text-state-error">{error}</p> : null}
        <DialogFooter><Button ref={cancelRef} variant="ghost" size="sm" disabled={stop.isPending} onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" size="sm" loading={stop.isPending} onClick={() => void stop.mutateAsync().then(() => { useVelosStore.getState().cancelTurn(conversation.id); setConfirm(false) }).catch(cause => setError(cause instanceof Error ? cause.message : 'Could not stop the machine. Try again.'))}>Stop machine</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={rename !== null} onOpenChange={open => { if (!open && !update.isPending) setRename(null) }}>
      <DialogContent className="w-[calc(100%_-_2rem)] max-w-md" showClose={!update.isPending} onCloseAutoFocus={event => { event.preventDefault(); triggerRef.current?.focus() }}>
        <DialogHeader><DialogTitle>Rename conversation</DialogTitle><DialogDescription>Give this conversation a name you can find in history.</DialogDescription></DialogHeader>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); if (!rename?.trim() || update.isPending) return; void update.mutateAsync({ title: rename.trim() }).then(() => setRename(null)).catch(cause => setError(cause instanceof Error ? cause.message : 'Could not rename the conversation. Try again.')) }}>
          <Input aria-label="Conversation name" value={rename ?? ''} maxLength={200} disabled={update.isPending} onChange={event => { setRename(event.target.value); setError(null) }} />
          {error ? <p role="alert" className="text-sm text-state-error">{error}</p> : null}
          <DialogFooter><Button variant="ghost" size="sm" disabled={update.isPending} onClick={() => setRename(null)}>Cancel</Button><Button type="submit" variant="primary" size="sm" loading={update.isPending} disabled={!rename?.trim()}>Save name</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </>
}

const status: Record<VelosConversation['state'], { label: string; compact: string; dot: string }> = {
  draft: { label: 'Ready', compact: 'Ready', dot: 'bg-ink-500' }, active: { label: 'Machine running', compact: 'Running', dot: 'bg-state-running' },
  starting: { label: 'Starting machine', compact: 'Starting', dot: 'bg-state-paused' }, paused: { label: 'Machine paused', compact: 'Paused', dot: 'bg-state-paused' },
  stopped: { label: 'Machine stopped', compact: 'Stopped', dot: 'bg-ink-500' }, error: { label: 'Needs attention', compact: 'Attention', dot: 'bg-state-error' },
}

/** Kept outside ChatPanel so token updates do not render navigation or dialogs. */
export const WorkspaceHeader = memo(function WorkspaceHeader({ conversationId, onSelect, entryPending = false }: { conversationId: string | null; onSelect: (id: string | null) => void; entryPending?: boolean }) {
  // ChatPanel owns the metadata polling clock. This observer shares its cache.
  const query = useVelosConversation(conversationId, false)
  const conversation = query.data
  const create = useCreateConversation()
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [historyOpen, setHistoryOpen] = useState(false)
  const newConversation = async () => {
    const epoch = useVelosStore.getState().epoch
    try {
      const defaults = newConversationDefaults()
      const created = await create.mutateAsync(defaults)
      if (!mounted.current || epoch !== useVelosStore.getState().epoch) return
      onSelect(created.id)
    } catch (error) { toast.error('Could not create a conversation', { description: error instanceof Error ? error.message : 'Please try again.' }) }
  }
  const meta = conversation ? status[conversation.state] : undefined

  return <header className="z-10 flex min-h-16 shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-base px-3 py-2.5 sm:gap-3 sm:px-5">
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-2"><span className="truncate text-sm font-semibold tracking-tight text-text-primary">Velos Agent</span><span className="shrink-0 text-xs font-medium tracking-wide text-tone-brand">Beta</span>{meta ? <span className={cn('size-1.5 shrink-0 rounded-full', meta.dot)} aria-hidden /> : null}</div>
      <p className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-text-muted">{meta ? <><span className="shrink-0" aria-label={meta.label} title={meta.label}>{meta.compact}</span><span aria-hidden>·</span></> : null}<span className="truncate" title={conversation?.title}>{conversation?.title ?? (query.isError ? 'Conversation unavailable' : conversationId ? 'Opening conversation…' : 'Your coding workspace')}</span></p>
    </div>
    <nav aria-label="Agent workspace" className="flex shrink-0 items-center gap-0.5 sm:gap-1">
      {conversation ? <WorkspaceFiles conversation={conversation} /> : null}
      {conversation ? <WorkspaceTerminal conversation={conversation} /> : null}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <Tooltip content="Conversation history"><DialogTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Conversation history"><History aria-hidden /></Button></DialogTrigger></Tooltip>
        <DialogContent className="h-[min(80dvh,40rem)] w-[calc(100%_-_2rem)] max-w-xl gap-4 overflow-hidden rounded-xl">
          <DialogHeader><DialogTitle>Conversation history</DialogTitle><DialogDescription>Pick up where you left off.</DialogDescription></DialogHeader>
          {historyOpen ? <Suspense fallback={<p role="status" className="py-8 text-sm text-text-muted">Opening history…</p>}><ConversationHistory activeId={conversationId} onSelect={onSelect} onClose={() => setHistoryOpen(false)} /></Suspense> : null}
        </DialogContent>
      </Dialog>
      <Tooltip content="New conversation"><Button variant="ghost" size="icon-sm" aria-label="New conversation" disabled={entryPending} loading={create.isPending} onClick={() => void newConversation()} className="hover:bg-brand-500/10 hover:text-brand-400">{create.isPending ? null : <Plus aria-hidden />}</Button></Tooltip>
      {conversation ? <SandboxActions key={conversation.id} conversation={conversation} /> : null}
    </nav>
  </header>
})

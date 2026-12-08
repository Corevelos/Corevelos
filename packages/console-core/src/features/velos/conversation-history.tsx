import { useMemo, useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, MessageSquare, Search, Trash2 } from 'lucide-react'
import type { VelosConversation } from '@corevelos/contract'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { cn } from '../../lib/utils'
import { useDeleteConversation, useVelosConversations } from './api'
import { conversationHistoryPage } from './workspace-model'

const stateLabels: Record<VelosConversation['state'], string> = { draft: 'Ready', starting: 'Starting', active: 'Machine running', paused: 'Paused', stopped: 'Stopped', error: 'Needs attention' }

export function HistoryRows({ groups, activeId, onSelect, onDelete }: {
  groups: ReturnType<typeof conversationHistoryPage>['groups']
  activeId: string | null
  onSelect: (id: string) => void
  onDelete: (conversation: VelosConversation, button: HTMLButtonElement) => void
}) {
  return <div className="space-y-4">
    {groups.map(group => <section key={group.label} aria-label={group.label}>
      <h3 className="mb-1 px-3 text-xs font-medium tracking-wide text-text-muted">{group.label}</h3>
      <ul className="space-y-1">
        {group.conversations.map(conversation => {
          const selected = conversation.id === activeId
          return <li key={conversation.id} className={cn('group flex min-w-0 items-center gap-1 rounded-lg border transition-colors', selected ? 'border-brand-500/25 bg-brand-500/8' : 'border-transparent hover:bg-surface-hover focus-within:bg-surface-hover')}>
            <button type="button" onClick={() => onSelect(conversation.id)} aria-current={selected ? 'page' : undefined} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-3 text-left">
              <MessageSquare className={cn('size-4 shrink-0', selected ? 'text-brand-400' : 'text-text-faint')} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-text-primary">{conversation.title}</span>
                <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-text-muted">
                  <span className="shrink-0">{stateLabels[conversation.state]}</span>
                  {conversation.modelId ? <><span aria-hidden>·</span><span className="truncate">{conversation.modelId}</span></> : null}
                </span>
              </span>
              {selected ? <><Check className="size-3.5 shrink-0 text-brand-400" aria-hidden /><span className="sr-only">Current conversation</span></> : null}
            </button>
            <Button variant="ghost" size="icon-sm" className="mr-1 shrink-0 text-text-muted hover:text-state-error" aria-label={`Delete conversation: ${conversation.title}`} onClick={event => onDelete(conversation, event.currentTarget)}><Trash2 aria-hidden /></Button>
          </li>
        })}
      </ul>
    </section>)}
  </div>
}

/** Mounted only inside the open modal. Rows and metadata queries release on close. */
export default function ConversationHistory({ activeId, onSelect, onClose }: { activeId: string | null; onSelect: (id: string | null) => void; onClose: () => void }) {
  const query = useVelosConversations()
  const remove = useDeleteConversation()
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [deleting, setDeleting] = useState<VelosConversation | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const deleteTrigger = useRef<HTMLButtonElement | null>(null)
  const result = useMemo(() => conversationHistoryPage(query.data ?? [], search, page), [query.data, search, page])
  const listRef = useRef<HTMLDivElement>(null)
  const select = (id: string) => { onSelect(id); onClose() }
  const changePage = (next: number) => { setPage(next); listRef.current?.scrollTo({ top: 0 }) }
  const confirmDelete = async () => {
    if (!deleting) return
    try {
      await remove.mutateAsync(deleting.id)
      if (deleting.id === activeId) onSelect(null)
      deleteTrigger.current = null // Restore to Search even if a stale row is still mounted.
      setDeleting(null)
    } catch (error) { setDeleteError(error instanceof Error ? error.message : 'Could not delete this conversation. Try again.') }
  }

  return <>
    <div className="relative shrink-0">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
      <Input ref={searchRef} aria-label="Search conversations" placeholder="Search by title, model or provider…" value={search} maxLength={200} onChange={event => { setSearch(event.target.value); setPage(0); listRef.current?.scrollTo({ top: 0 }) }} className="h-10 pl-9" />
    </div>
    <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1" aria-busy={query.isFetching}>
      {query.isPending ? <div role="status" className="space-y-2 py-2"><span className="sr-only">Loading conversations…</span>{[0, 1, 2, 3].map(i => <div key={i} className="h-16 animate-pulse rounded-lg bg-surface-hover motion-reduce:animate-none" />)}</div>
        : query.isError ? <div role="alert" className="flex flex-col items-center gap-3 px-4 py-12 text-center text-sm text-text-muted"><p>Could not load conversation history.</p><Button size="sm" variant="outline" loading={query.isFetching} onClick={() => void query.refetch()}>Try again</Button></div>
        : result.total === 0 ? <div role="status" className="flex flex-col items-center gap-2 px-4 py-14 text-center"><MessageSquare className="mb-2 size-7 text-text-faint" aria-hidden /><p className="text-sm font-medium text-text-primary">{search.trim() ? 'No matching conversations' : 'Your history starts here'}</p><p className="max-w-xs text-sm text-text-muted">{search.trim() ? 'Try another title, provider or model.' : 'Use the + button in the header to start your first conversation.'}</p></div>
        : <HistoryRows groups={result.groups} activeId={activeId} onSelect={select} onDelete={(conversation, button) => { deleteTrigger.current = button; setDeleteError(null); setDeleting(conversation) }} />}
    </div>
    {!query.isError && !query.isPending ? <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border-subtle pt-3 text-xs text-text-muted">
      <span role="status" aria-live="polite">{result.total ? `${result.first}–${result.last} of ${result.total}` : '0 conversations'}</span>
      <div className="flex gap-1"><Button variant="ghost" size="icon-sm" aria-label="Previous conversations page" disabled={result.page === 0} onClick={() => changePage(result.page - 1)}><ChevronLeft aria-hidden /></Button><Button variant="ghost" size="icon-sm" aria-label="Next conversations page" disabled={result.page + 1 >= result.pages} onClick={() => changePage(result.page + 1)}><ChevronRight aria-hidden /></Button></div>
    </footer> : null}
    <Dialog open={deleting !== null} onOpenChange={open => { if (!open && !remove.isPending) setDeleting(null) }}>
      <DialogContent className="w-[calc(100%_-_2rem)] max-w-md" showClose={!remove.isPending} onOpenAutoFocus={event => { event.preventDefault(); cancelRef.current?.focus() }} onCloseAutoFocus={event => { event.preventDefault(); (deleteTrigger.current?.isConnected ? deleteTrigger.current : searchRef.current)?.focus() }}>
        <DialogHeader><DialogTitle>Delete conversation?</DialogTitle><DialogDescription>“{deleting?.title}” and its saved messages will be permanently deleted. Its machine will also stop.</DialogDescription></DialogHeader>
        {deleteError ? <p role="alert" className="text-sm text-state-error">{deleteError}</p> : null}
        <DialogFooter><Button ref={cancelRef} variant="ghost" size="sm" disabled={remove.isPending} onClick={() => setDeleting(null)}>Cancel</Button><Button variant="danger" size="sm" loading={remove.isPending} onClick={() => void confirmDelete()}>Delete conversation</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}

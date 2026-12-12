import { Component, lazy, memo, Suspense, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Download, File, Folder, FolderOpen, Link, RefreshCw } from 'lucide-react'
import { VELOS_FILE_PREVIEW_BYTES, type VelosFileNode } from '@corevelos/contract'

import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { formatBytes } from '../../lib/format'
import { cn } from '../../lib/utils'
import { createFolderBudget, FILE_BROWSER_MAX_DEPTH, fileBrowserKey, workspaceDirectoryQuery, workspacePreviewQuery } from './file-browser-state'

const FilePreview = lazy(() => import('./file-preview'))
interface Context { conversationId: string; sandboxId: string; selected: string | null; select(path: string): void; budget: ReturnType<typeof createFolderBudget> }
const message = (error: unknown) => error instanceof Error ? error.message : 'The workspace could not be loaded.'

function FileNode({ node, context, depth }: { node: VelosFileNode; context: Context; depth: number }) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string>()
  const childrenId = useId()
  useEffect(() => () => context.budget.release(node.path), [context.budget, node.path])
  const folder = node.type === 'directory'
  const unavailable = node.type === 'symlink' || node.type === 'other'
  const Icon = unavailable ? Link : folder ? open ? FolderOpen : Folder : File
  const toggle = () => {
    setError(undefined)
    if (!folder) { context.select(node.path); return }
    if (open) { context.budget.release(node.path); setOpen(false); return }
    if (depth >= FILE_BROWSER_MAX_DEPTH) { setError('Open a shallower folder to continue browsing.'); return }
    if (!context.budget.acquire(node.path)) { setError('Close another folder before opening more.'); return }
    setOpen(true)
  }
  return <li className="min-w-0">
    <Button variant="ghost" size="sm" onClick={toggle} disabled={unavailable}
      aria-expanded={folder ? open : undefined} aria-controls={folder ? childrenId : undefined}
      aria-current={!folder && context.selected === node.path ? 'true' : undefined}
      title={unavailable ? `${node.name} — symbolic links and special files are unavailable` : node.path}
      className={cn('w-full justify-start gap-1.5 px-1.5 text-left text-xs', context.selected === node.path && 'bg-surface-selected text-text-primary')}>
      {folder ? <ChevronRight aria-hidden className={cn('size-3 shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')} /> : <span className="w-3 shrink-0" />}
      <Icon aria-hidden className="size-3.5 shrink-0" /><span className="truncate">{node.name}</span>
    </Button>
    {error ? <p role="status" className="p-2 text-xs text-text-muted">{error}</p> : null}
    {folder ? <div id={childrenId} className={open ? 'ml-3 border-l border-border-subtle pl-1' : 'hidden'}>
      {open ? <Directory path={node.path} context={context} depth={depth + 1} /> : null}
    </div> : null}
  </li>
}

/** Folders follow shadcn's disclosure/Button pattern. Native Tab/Enter/Space
 * semantics are retained; this does not claim the ARIA tree keyboard contract. */
function Directory({ path, context, depth }: { path: string; context: Context; depth: number }) {
  const [offset, setOffset] = useState(0)
  const [previous, setPrevious] = useState<number[]>([])
  const query = useQuery(workspaceDirectoryQuery(context.conversationId, context.sandboxId, path, offset))
  if (query.isPending) return <p role="status" className="p-2 text-xs text-text-muted">Loading files…</p>
  if (query.isError) return <div role="alert" className="space-y-1 p-2 text-xs text-state-error"><p>{message(query.error)}</p><Button size="xs" variant="ghost" onClick={() => void query.refetch()}>Try again</Button></div>
  return <>
    {query.data.files.length === 0 ? <p className="p-2 text-xs text-text-muted">This folder is empty.</p> : <ul key={offset} className="min-w-0">
      {query.data.files.map(node => <FileNode key={node.path} node={node} context={context} depth={depth} />)}
    </ul>}
    {previous.length > 0 || query.data.page?.nextOffset != null ? <div className="flex flex-wrap items-center gap-1 py-1">
      <Button size="xs" variant="ghost" disabled={previous.length === 0} onClick={() => { setOffset(previous.at(-1) ?? 0); setPrevious(previous.slice(0, -1)) }}>Previous</Button>
      <Button size="xs" variant="ghost" disabled={query.data.page?.nextOffset == null} onClick={() => { setPrevious([...previous, offset]); setOffset(query.data.page!.nextOffset!) }}>Next</Button>
      <span className="text-[0.75rem] text-text-faint">{offset + 1}–{offset + query.data.files.length} of {query.data.page?.totalEntries}</span>
    </div> : null}
  </>
}

class PreviewBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override render() { return this.state.failed ? this.props.fallback : this.props.children }
}

function downloadTextFile(path: string, content: string): void {
  const filename = path.split('/').pop() || 'file.txt'
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

function Preview({ conversationId, sandboxId, path }: { conversationId: string; sandboxId: string; path: string }) {
  const query = useQuery(workspacePreviewQuery(conversationId, sandboxId, path))
  const data = query.data
  return <section aria-label="File preview" className="flex h-full min-h-0 min-w-0 flex-col">
    <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle p-2">
      <p title={path} className="min-w-0 flex-1 truncate font-mono text-xs text-text-secondary">{path}</p>
      {data?.bytes !== undefined ? <span className="shrink-0 text-xs text-text-muted">{formatBytes(data.bytes)}</span> : null}
      {data?.kind === 'text' && !query.isError ? <>
        <CopyButton value={data.content} label="file contents" />
        <Button size="icon-xs" variant="ghost" aria-label="Download file" onClick={() => downloadTextFile(path, data.content)}><Download aria-hidden /></Button>
      </> : null}
      <Button size="icon-xs" variant="ghost" aria-label="Refresh file" loading={query.isFetching} onClick={() => void query.refetch()}>{query.isFetching ? null : <RefreshCw aria-hidden />}</Button>
    </div>
    {query.isPending ? <p role="status" className="p-4 text-xs text-text-muted">Loading preview…</p> : query.isError ? <div role="alert" className="p-4 text-xs text-state-error">{message(query.error)}</div>
      : data?.kind === 'too_large' ? <p className="p-4 text-sm text-text-muted">This file exceeds the {formatBytes(VELOS_FILE_PREVIEW_BYTES)} preview limit. Ask the agent to extract the section you need.</p>
        : data?.kind === 'binary' || data?.kind === 'unsupported' ? <p className="p-4 text-sm text-text-muted">This file has no text preview.</p>
          : data?.kind === 'text' ? <div className="relative min-h-0 flex-1"><PreviewBoundary fallback={<pre tabIndex={0} aria-label={`Plain text preview of ${path}`} className="h-full overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-xs text-text-secondary">{data.content}</pre>}><Suspense fallback={<p role="status" className="p-4 text-xs text-text-muted">Opening preview…</p>}><FilePreview conversationId={`${conversationId}-${sandboxId}`} path={path} content={data.content} /></Suspense></PreviewBoundary></div>
            : <p role="alert" className="p-4 text-sm text-state-error">The file preview is unavailable.</p>}
  </section>
}

const FileBrowser = memo(function FileBrowser({ conversationId, sandboxId }: { conversationId: string; sandboxId: string }) {
  const [selected, select] = useState<string | null>(null)
  const [budget] = useState(createFolderBudget)
  const client = useQueryClient()
  const context = useMemo(() => ({ conversationId, sandboxId, selected, select, budget }), [conversationId, sandboxId, selected, budget])
  return <div className="grid min-h-0 flex-1 grid-rows-[minmax(8rem,0.4fr)_minmax(0,1fr)] overflow-hidden rounded-md border border-border-subtle sm:grid-cols-[16rem_minmax(0,1fr)] sm:grid-rows-1">
    <nav aria-label="Workspace files" className="min-h-0 overflow-auto border-b border-border-subtle p-2 sm:border-r sm:border-b-0">
      <div className="mb-1 flex items-center justify-between gap-2"><span className="text-xs font-medium text-text-secondary">Workspace</span><Button variant="ghost" size="icon-xs" aria-label="Refresh files" onClick={() => void client.invalidateQueries({ queryKey: fileBrowserKey(conversationId, sandboxId) }, { cancelRefetch: false })}><RefreshCw /></Button></div>
      <Directory path="." context={context} depth={0} />
    </nav>
    <div className="min-h-0 min-w-0">{selected ? <Preview key={selected} conversationId={conversationId} sandboxId={sandboxId} path={selected} /> : <p className="p-4 text-sm text-text-muted">Select a file to preview its contents.</p>}</div>
  </div>
})

export default FileBrowser

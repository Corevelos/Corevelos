import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Download,
  FilePlus2,
  FileQuestionMark,
  FolderPlus,
  Link2,
  MoreHorizontal,
  PencilLine,
  RefreshCw,
  Trash2,
  UnfoldVertical,
  Upload,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react'

import type { FileEntry } from '@corevelos/contract'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { Tooltip } from '../../components/ui/tooltip'
import { describeError } from '../../lib/api/errors'
import { useDirectories, useFileInfo, useLimits } from '../../lib/api/core-hooks'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { buildRows, reachableDirectories, type Row } from '../../lib/file-tree'
import { basename, formatAbsolute, formatBytes, formatRelative, joinPath } from '../../lib/format'
import { cn } from '../../lib/utils'

import { TransferStrip, useFileTransfers } from './file-transfers'
import { fileVisual, folderVisual, type FileVisual } from './file-visuals'
import { NameDialog, type NameRequest } from './name-dialog'

/**
 * The guest's filesystem, one directory at a time.
 *
 * Three decisions shape this file.
 *
 * **The tree is flat.** Rows are computed into a single array and virtualised, so a
 * `node_modules` with nine thousand entries costs the same as one with nine. A
 * recursive component tree cannot be virtualised — the nesting *is* the DOM — and
 * every attempt to keep both ends with the browser laying out rows nobody can see.
 *
 * **Listings are fetched by the tree, not by the rows.** A virtualised row unmounts
 * when it scrolls away, and a query living on it would be dropped while its children
 * are still on screen. `useDirectories` fetches exactly the directories that are
 * expanded, which is the set the operator actually chose.
 *
 * **Nothing is guessed.** Symlinks are shown as links and never followed, so a link
 * to a missing target looks like a link rather than vanishing. An entry envd could not
 * classify has no `type` at all and is listed as unknown — the guess is what would
 * make a click on it fail. Sizes, modes and owners come from the listing route.
 */

const ROW_HEIGHT = 30
const INDENT_REM = 0.8

/** Row kinds the tree renders that are not entries: a directory's own state. */

function entryVisual(entry: FileEntry, open: boolean): FileVisual {
  if (entry.type === 'dir') return folderVisual(open)
  if (entry.type === 'symlink') return { Icon: Link2, className: 'text-text-muted' }
  if (entry.type === undefined) {
    return { Icon: FileQuestionMark, className: 'text-tone-warning' }
  }
  return fileVisual(entry.name)
}

/**
 * Everything the row has no width for, as one hover string.
 *
 * Absent facts are left out rather than filled in: an entry with no `modifiedTime`
 * says nothing about when it changed instead of claiming the epoch.
 */
function entryTitle(entry: FileEntry, path: string): string {
  const parts = [path]
  if (entry.type === 'file') parts.push(formatBytes(entry.size))
  if (entry.type === 'symlink' && entry.symlinkTarget !== undefined) {
    parts.push(`-> ${entry.symlinkTarget}`)
  }
  const relative = entry.modifiedTime === undefined ? null : formatRelative(entry.modifiedTime)
  if (relative !== null) parts.push(`modified ${relative}`)
  parts.push(`${entry.permissions} ${entry.owner}:${entry.group}`)
  if (entry.type === undefined) parts.push('envd could not classify this entry')
  return parts.join(' · ')
}



export function FileExplorer({
  sandboxId,
  root,
  selectedPath,
  onSelect,
  onClearSelection,
}: {
  sandboxId: string
  root: string
  selectedPath: string | null
  onSelect: (path: string) => void
  onClearSelection?: () => void
}) {
  const queryClient = useQueryClient()
  const refreshing = useIsFetching({ queryKey: queryKeys.sandboxes.directoryAll(sandboxId) }) > 0
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set([root]))
  const [activeIndex, setActiveIndex] = useState(0)
  const [nameRequest, setNameRequest] = useState<NameRequest | null>(null)
  const [removeTarget, setRemoveTarget] = useState<Row & { kind: 'entry' } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLInputElement>(null)
  const uploadTargetDirRef = useRef<string>(root)

  useEffect(() => {
    setExpanded(new Set([root]))
    setActiveIndex(0)
    uploadTargetDirRef.current = root
  }, [sandboxId, root])
  /**
   * Counted rather than a boolean: `dragleave` fires when the pointer crosses into a
   * child element, so a boolean flickers the overlay off over every row it passes.
   */
  const [dragDepth, setDragDepth] = useState(0)

  const openPaths = useMemo(() => reachableDirectories(root, expanded), [root, expanded])
  const listings = useDirectories(sandboxId, openPaths)
  const rows = useMemo(() => buildRows(root, expanded, listings), [root, expanded, listings])

  /**
   * Clamped rather than corrected in an effect: rows shrink whenever a directory is
   * collapsed or an entry is deleted, and an effect would render one frame pointing at
   * a row that is gone.
   */
  const active = rows.length === 0 ? -1 : Math.min(activeIndex, rows.length - 1)
  const activeRow = active < 0 ? undefined : rows[active]

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => rows[index]?.id ?? index,
  })

  const focusRow = useCallback(
    (index: number) => {
      if (rows.length === 0) return
      const next = Math.max(0, Math.min(index, rows.length - 1))
      setActiveIndex(next)
      virtualizer.scrollToIndex(next, { align: 'auto' })
    },
    [rows.length, virtualizer],
  )

  const toggle = useCallback((path: string, open?: boolean) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (open ?? !next.has(path)) next.add(path)
      else next.delete(path)
      return next
    })
  }, [])

  /** Names taken in a directory, so the dialog can refuse a collision without asking. */
  const siblingsOf = useCallback(
    (path: string): readonly string[] =>
      (listings.get(path)?.listing?.entries ?? []).map((entry) => entry.name),
    [listings],
  )

  const createDirectory = useAction('directory.create')
  const createFile = useAction('file.write')
  const moveFile = useAction('file.move')
  const removeFile = useAction('file.remove')

  const submitName = (name: string) => {
    if (nameRequest === null) return
    const { kind, parent, initial } = nameRequest
    const target = joinPath(parent, name)

    if (kind === 'directory') {
      createDirectory.mutate(
        { sandboxId, path: target },
        { onSuccess: () => { toggle(parent, true); setNameRequest(null) } },
      )
      return
    }
    if (kind === 'file') {
      // Opened straight away: a new empty file the operator cannot see is a file they
      // will create twice.
      createFile.mutate(
        { sandboxId, path: target, content: '' },
        { onSuccess: () => { toggle(parent, true); onSelect(target); setNameRequest(null) } },
      )
      return
    }
    const fromPath = joinPath(parent, initial)
    moveFile.mutate(
      { sandboxId, from: fromPath, to: target },
      {
        onSuccess: () => {
          // Rewrite open file path if it was moved directly or lived inside a renamed folder.
          if (selectedPath === fromPath) {
            onSelect(target)
          } else if (selectedPath !== null && selectedPath.startsWith(`${fromPath}/`)) {
            onSelect(`${target}${selectedPath.slice(fromPath.length)}`)
          }
          setExpanded((current) => {
            let changed = false
            const next = new Set<string>()
            for (const dir of current) {
              if (dir === fromPath) {
                next.add(target)
                changed = true
              } else if (dir.startsWith(`${fromPath}/`)) {
                next.add(`${target}${dir.slice(fromPath.length)}`)
                changed = true
              } else {
                next.add(dir)
              }
            }
            return changed ? next : current
          })
          setNameRequest(null)
        },
      },
    )
  }

  const askRename = (row: Row & { kind: 'entry' }) => {
    setNameRequest({
      kind: 'rename',
      parent: row.parent,
      initial: row.entry.name,
      siblings: siblingsOf(row.parent).filter((name) => name !== row.entry.name),
      subject: row.entry.name,
    })
  }

  const openEntry = useCallback(
    (row: Row & { kind: 'entry' }) => {
      if (row.entry.type === 'dir') toggle(row.path)
      // A symlink is stat'd as the link, so its target's type is unknown here; opening
      // it would be a guess. Unclassifiable entries are the same case.
      else if (row.entry.type === 'file') onSelect(row.path)
    },
    [onSelect, toggle],
  )

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = activeRow
    const entry = row?.kind === 'entry' ? row : undefined
    const isDir = entry?.entry.type === 'dir'
    const isOpen = entry !== undefined && expanded.has(entry.path)

    switch (event.key) {
      case 'ArrowDown':
        focusRow(active + 1)
        break
      case 'ArrowUp':
        focusRow(active - 1)
        break
      case 'Home':
        focusRow(0)
        break
      case 'End':
        focusRow(rows.length - 1)
        break
      case 'ArrowRight':
        if (isDir && !isOpen) toggle(entry.path, true)
        else focusRow(active + 1)
        break
      case 'ArrowLeft':
        // Collapse, then walk out: the standard tree behaviour, and the only way to
        // leave a deep directory without scrolling past all of it.
        if (isDir && isOpen) toggle(entry.path, false)
        else if (row !== undefined) {
          const parent = row.kind === 'entry' ? row.parent : row.path
          const index = rows.findIndex((candidate) => candidate.path === parent)
          if (index >= 0) focusRow(index)
        }
        break
      case 'Enter':
      case ' ':
        if (entry !== undefined) openEntry(entry)
        break
      case 'F2':
        if (entry !== undefined) askRename(entry)
        break
      case 'Delete':
        if (entry !== undefined) setRemoveTarget(entry)
        break
      default:
        return
    }
    event.preventDefault()
  }

  /**
   * The footer follows the keyboard, and falls back to whatever the editor has open.
   * `stat` is a separate call from the listing that named the entry, so it is the one
   * place a size or a mode is guaranteed current rather than as-of-the-last-list.
   */
  const statPath = activeRow?.kind === 'entry' ? activeRow.path : selectedPath
  const info = useFileInfo(sandboxId, statPath)

  /** New entries land beside the active row, or inside it when it is a directory. */
  const targetDirectory =
    activeRow?.kind === 'entry'
      ? activeRow.entry.type === 'dir'
        ? activeRow.path
        : activeRow.parent
      : root

  const busy =
    createDirectory.isPending || createFile.isPending || moveFile.isPending
  const rowId = (index: number) => `${sandboxId}-tree-${String(index)}`

  /**
   * The ceiling comes from the deployment, and says so when it could not be read:
   * an operator who tightened `MAX_UPLOAD_BYTES` would otherwise be shown the
   * compiled-in default and watch a file be refused at a size the UI called fine.
   */
  const { limits, served } = useLimits()
  const transfers = useFileTransfers(sandboxId, limits.maxUploadBytes)
  const ceiling = `${formatBytes(limits.maxUploadBytes)} per file${served ? '' : ' (default — limits could not be read)'}`

  const sendFiles = useCallback(
    (list: FileList | null, directory: string) => {
      if (list === null || list.length === 0) return
      transfers.upload(Array.from(list), directory)
      // Expanded so the new entries are somewhere the operator can see them land;
      // the intent's own invalidation refreshes the listing as each file finishes.
      toggle(directory, true)
    },
    [toggle, transfers],
  )

  /** Where a drop lands: the row under the pointer, else the tree's own target. */
  const [dropDirectory, setDropDirectory] = useState<string | null>(null)
  const dropTarget = dropDirectory ?? targetDirectory

  /**
   * Only a drop carrying files is ours. Without this check the overlay appears when
   * text is dragged out of the editor, and the drop then does nothing.
   */
  const carriesFiles = (event: DragEvent): boolean =>
    Array.from(event.dataTransfer.types).includes('Files')

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    setDragDepth((depth) => depth + 1)
  }
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event)) return
    // Both required: without them the browser navigates to the dropped file.
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = () => {
    setDragDepth((depth) => {
      const next = Math.max(0, depth - 1)
      // Left the tree altogether: forget the row that was under the pointer, so the
      // next drag starts from the keyboard's target rather than a stale one.
      if (next === 0) setDropDirectory(null)
      return next
    })
  }
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event)) return
    event.preventDefault()
    setDragDepth(0)
    const directory = dropTarget
    setDropDirectory(null)
    sendFiles(event.dataTransfer.files, directory)
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface-base">
      <div className="shrink-0 border-b border-border-subtle bg-secondary-bg px-2.5 py-2">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-text-primary">Files</p>
            <Tooltip content={root}>
              <p className="mt-0.5 truncate font-mono text-[11px] leading-4 text-text-muted">
                {root}
              </p>
            </Tooltip>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip content={`New file in ${targetDirectory}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="New file"
                className={toolbarControlClassName}
                onClick={() =>
                  setNameRequest({
                    kind: 'file',
                    parent: targetDirectory,
                    initial: '',
                    siblings: siblingsOf(targetDirectory),
                  })
                }
              >
                <FilePlus2 aria-hidden />
              </Button>
            </Tooltip>
            <Tooltip content={`New folder in ${targetDirectory}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="New folder"
                className={toolbarControlClassName}
                onClick={() =>
                  setNameRequest({
                    kind: 'directory',
                    parent: targetDirectory,
                    initial: '',
                    siblings: siblingsOf(targetDirectory),
                  })
                }
              >
                <FolderPlus aria-hidden />
              </Button>
            </Tooltip>
            <Tooltip content={`Upload into ${targetDirectory} · ${ceiling}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Upload files"
                className={toolbarControlClassName}
                onClick={() => {
                  uploadTargetDirRef.current = targetDirectory
                  pickerRef.current?.click()
                }}
              >
                <Upload aria-hidden />
              </Button>
            </Tooltip>
            <span className="mx-1 h-4 w-px bg-border-subtle" aria-hidden />
            <Tooltip content="Collapse all folders">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Collapse all"
                className={toolbarControlClassName}
                disabled={expanded.size <= 1}
                onClick={() => setExpanded(new Set([root]))}
              >
                <UnfoldVertical aria-hidden />
              </Button>
            </Tooltip>
            <Tooltip content="Refresh files">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Refresh"
                aria-busy={refreshing || undefined}
                className={toolbarControlClassName}
                onClick={() => {
                  void queryClient.invalidateQueries({
                    queryKey: queryKeys.sandboxes.directoryAll(sandboxId),
                  })
                }}
              >
                <RefreshCw className={cn(refreshing && 'animate-spin')} aria-hidden />
              </Button>
            </Tooltip>
          </div>
        </div>
      </div>
      <input
        ref={pickerRef}
        type="file"
        multiple
        className="hidden"
        // The value is cleared so picking the same file twice in a row still fires
        // a change event, which is the whole reason a retry-by-repicking works.
        onChange={(event) => {
          sendFiles(event.target.files, uploadTargetDirRef.current)
          event.target.value = ''
        }}
      />

      <div
        className="relative min-h-0 flex-1"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
      <div
        ref={scrollRef}
        role="tree"
        aria-label="Guest filesystem"
        aria-activedescendant={active < 0 ? undefined : rowId(active)}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="group/tree h-full overflow-auto py-1.5 outline-none"
      >
        <div
          role="presentation"
          className="relative w-full"
          style={{ height: `${String(virtualizer.getTotalSize())}px` }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index]
            if (row === undefined) return null
            const isActive = item.index === active
            const style = {
              position: 'absolute' as const,
              top: 0,
              left: 0,
              width: '100%',
              height: `${String(ROW_HEIGHT)}px`,
              transform: `translateY(${String(item.start)}px)`,
            }
            const indent = { paddingLeft: `${String(0.5 + row.depth * INDENT_REM)}rem` }

            if (row.kind !== 'entry') {
              return (
                <div
                  key={item.key}
                  id={rowId(item.index)}
                  role="treeitem"
                  aria-level={row.depth + 1}
                  aria-disabled
                  style={style}
                  className={cn(
                    'flex items-center gap-1.5 pr-2 text-[13px]',
                    isActive && 'group-focus-visible/tree:bg-surface-active',
                  )}
                >
                  <span style={indent} className="flex min-w-0 items-center gap-1.5">
                    {row.kind === 'pending' ? (
                      <span className="ml-5 h-2 w-24 animate-pulse rounded-xs bg-surface-active" />
                    ) : row.kind === 'empty' ? (
                      <span className="ml-5 text-xs text-text-faint italic">Empty</span>
                    ) : (
                      <>
                        <CircleAlert className="ml-5 size-3.5 shrink-0 text-state-error" aria-hidden />
                        <Tooltip content={row.hint}>
                          <span className="truncate text-xs text-state-error">{row.title}</span>
                        </Tooltip>
                      </>
                    )}
                  </span>
                </div>
              )
            }

            const isDir = row.entry.type === 'dir'
            const isOpen = expanded.has(row.path)
            const isSelected = row.path === selectedPath
            const visual = entryVisual(row.entry, isOpen)
            const Icon = visual.Icon
            const Chevron = isOpen ? ChevronDown : ChevronRight

            return (
              <div
                key={item.key}
                id={rowId(item.index)}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={isDir ? isOpen : undefined}
                aria-selected={isSelected}
                style={style}
                onClick={() => {
                  setActiveIndex(item.index)
                  openEntry(row)
                }}
                // A file's row targets the directory holding it, so dropping onto a
                // file means "beside this file" rather than nothing.
                onDragEnter={(event) => {
                  if (!carriesFiles(event)) return
                  setDropDirectory(isDir ? row.path : row.parent)
                }}
                className={cn(
                  'group flex cursor-default items-center gap-1.5 pr-1.5 text-[13px] transition-colors',
                  'hover:bg-surface-hover',
                  isSelected && 'bg-surface-selected font-medium text-text-primary',
                  isActive && !isSelected && 'bg-surface-active',
                  isActive &&
                    'group-focus-visible/tree:ring-1 group-focus-visible/tree:ring-border-strong group-focus-visible/tree:ring-inset',
                )}
              >
                <span style={indent} className="flex min-w-0 flex-1 items-center gap-1.5">
                  {isDir ? (
                    <Chevron className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                  ) : (
                    <span className="size-3.5 shrink-0" aria-hidden />
                  )}
                  <Icon className={cn('size-4 shrink-0', visual.className)} aria-hidden />
                  <Tooltip content={entryTitle(row.entry, row.path)}>
                    <span className="truncate">{row.entry.name}</span>
                  </Tooltip>
                </span>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      tabIndex={-1}
                      data-selected={isSelected || undefined}
                      aria-label={`Actions for ${row.entry.name}`}
                      className="ml-0.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 data-[selected=true]:opacity-100 data-[state=open]:opacity-100 [@media(pointer:coarse)]:opacity-100"
                      onClick={(event) => {
                        event.stopPropagation()
                        setActiveIndex(item.index)
                      }}
                    >
                      <MoreHorizontal aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-48">
                    {isDir && (
                      <>
                        <DropdownMenuItem
                          onSelect={() =>
                            setNameRequest({
                              kind: 'file',
                              parent: row.path,
                              initial: '',
                              siblings: siblingsOf(row.path),
                            })
                          }
                        >
                          <FilePlus2 aria-hidden />
                          New file
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() =>
                            setNameRequest({
                              kind: 'directory',
                              parent: row.path,
                              initial: '',
                              siblings: siblingsOf(row.path),
                            })
                          }
                        >
                          <FolderPlus aria-hidden />
                          New folder
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    )}
                    {row.entry.type === 'file' && (
                      <DropdownMenuItem
                        onSelect={() => {
                          transfers.download(row.path)
                        }}
                      >
                        <Download aria-hidden />
                        Download
                      </DropdownMenuItem>
                    )}
                    {isDir && (
                      <DropdownMenuItem
                        onSelect={() => {
                          uploadTargetDirRef.current = row.path
                          pickerRef.current?.click()
                        }}
                      >
                        <Upload aria-hidden />
                        Upload files
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onSelect={() => askRename(row)}>
                      <PencilLine aria-hidden />
                      Rename
                    </DropdownMenuItem>
                    <DropdownMenuItem variant="danger" onSelect={() => setRemoveTarget(row)}>
                      <Trash2 aria-hidden />
                      Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )
          })}
        </div>
      </div>

        {dragDepth > 0 && (
          // `pointer-events-none` so the rows underneath still receive `dragenter`
          // and can claim the drop for their own directory.
          <div
            role="presentation"
            className="pointer-events-none absolute inset-2 flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-border-brand bg-surface-overlay/90 p-3 text-center"
          >
            <span className="text-sm font-medium text-text-primary">Drop to upload</span>
            <span className="max-w-full truncate font-mono text-xs text-text-secondary">
              {dropTarget}
            </span>
            <span className="text-[11px] text-text-faint">{ceiling}</span>
          </div>
        )}
      </div>

      <TransferStrip
        transfers={transfers.transfers}
        onDismiss={transfers.dismiss}
        onClearFinished={transfers.clearFinished}
      />

      <StatStrip path={statPath} entry={info.data} error={info.error} />

      <NameDialog
        request={nameRequest}
        busy={busy}
        onOpenChange={(open) => {
          if (!open) setNameRequest(null)
        }}
        onSubmit={submitName}
      />

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removeFile.isPending) setRemoveTarget(null)
        }}
        title={removeTarget?.entry.type === 'dir' ? 'Delete this folder?' : 'Delete this file?'}
        description={
          removeTarget === null ? null : (
            <>
              <span className="font-mono">{removeTarget.path}</span>{' '}
              {removeTarget.entry.type === 'dir'
                ? 'and everything inside it are removed from the guest. Nothing here keeps a copy.'
                : 'is removed from the guest. Nothing here keeps a copy.'}
            </>
          )
        }
        confirmLabel="Delete"
        busy={removeFile.isPending}
        onConfirm={() => {
          const target = removeTarget
          if (target === null) return
          removeFile.mutate(
            { sandboxId, path: target.path },
            {
              onSuccess: () => {
                if (
                  selectedPath !== null &&
                  (selectedPath === target.path || selectedPath.startsWith(`${target.path}/`))
                ) {
                  onClearSelection?.()
                }
                setExpanded((current) => {
                  const next = new Set(current)
                  for (const path of next) {
                    if (path === target.path || path.startsWith(`${target.path}/`)) next.delete(path)
                  }
                  return next
                })
                setRemoveTarget(null)
              },
            },
          )
        }}
      />
    </div>
  )
}

/**
 * `stat` for one entry, along the bottom of the tree.
 *
 * Beside the tree rather than in the inspector panel: this answers "what am I looking
 * at", and an answer that costs a panel switch gets read once and then ignored.
 * A field the guest did not report is omitted rather than shown as a zero.
 */
function StatStrip({
  path,
  entry,
  error,
}: {
  path: string | null
  entry: FileEntry | undefined
  error: unknown
}) {
  if (path === null) {
    return (
      <div className="flex h-9 shrink-0 items-center border-t border-border-subtle bg-secondary-bg px-2.5 text-[11px] text-text-faint">
        Select an entry to see its details.
      </div>
    )
  }

  if (error !== null && error !== undefined) {
    const { title } = describeError(error)
    return (
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-t border-border-subtle bg-secondary-bg px-2.5 text-[11px] text-state-error">
        <CircleAlert className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{title}</span>
      </div>
    )
  }

  const relative = entry === undefined || entry.modifiedTime === undefined
    ? null
    : formatRelative(entry.modifiedTime)
  const facts = entry === undefined
    ? []
    : [entry.permissions, `${entry.owner}:${entry.group}`, relative].filter(
        (part): part is string => part !== null,
      )
  const kindLabel =
    entry === undefined
      ? null
      : entry.type === 'file'
        ? formatBytes(entry.size)
        : entry.type === 'dir'
          ? 'Folder'
          : entry.type === 'symlink'
            ? 'Symlink'
            : 'Unknown'

  return (
    <div className="flex min-h-11 shrink-0 flex-col justify-center gap-0.5 border-t border-border-subtle bg-secondary-bg px-2.5 py-1.5 text-[11px]">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Tooltip content={path}>
          <span className="min-w-0 truncate font-mono text-text-primary">{basename(path)}</span>
        </Tooltip>
        {kindLabel === null ? (
          <span className="h-2 w-12 shrink-0 animate-pulse rounded-xs bg-surface-active" />
        ) : (
          <span className="shrink-0 font-mono text-text-muted">{kindLabel}</span>
        )}
      </div>
      {entry === undefined ? (
        <span className="h-2 w-32 animate-pulse rounded-xs bg-surface-active" />
      ) : (
        <Tooltip
          content={
            entry.modifiedTime === undefined
              ? undefined
              : `Modified ${formatAbsolute(entry.modifiedTime)}`
          }
        >
          <p className="truncate font-mono text-text-faint">
            {facts.join(' · ')}
            {entry.symlinkTarget === undefined ? '' : ` · → ${entry.symlinkTarget}`}
          </p>
        </Tooltip>
      )}
    </div>
  )
}

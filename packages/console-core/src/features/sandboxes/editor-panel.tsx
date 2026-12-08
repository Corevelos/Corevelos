import Editor, { type OnMount } from '@monaco-editor/react'
import { FileCode, RotateCcw, Save } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { EmptyState } from '../../components/ui/empty-state'
import { Kbd } from '../../components/ui/kbd'
import { Spinner } from '../../components/ui/spinner'
import { Tooltip } from '../../components/ui/tooltip'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useFile, useLimits } from '../../lib/api/core-hooks'
import { formatBytes } from '../../lib/format'
import { languageForPath, MONACO_FONT_FAMILY, MONACO_THEME } from '../../lib/monaco'
import { cn } from '../../lib/utils'

import { workspaceToolbarClassName } from './workspace-styles'

/**
 * The editor.
 *
 * Two rules shape this panel. First, **the guest is the source of truth**: the
 * fetched content is what the file says, the draft is only what the operator has
 * typed, and the two are reconciled explicitly rather than by letting a refetch
 * overwrite unsaved work. Second, **a save is a write to somebody's disk**, so the
 * size bound is checked against the contract before the request goes out, and a
 * failure leaves the draft exactly where it was so nothing typed is lost.
 *
 * Monaco keeps one model per `path`, so switching files and coming back preserves
 * that file's own undo history — which is why `path` is passed rather than swapping
 * `value` on a single model.
 */
export function EditorPanel({
  sandboxId,
  path,
}: {
  sandboxId: string
  path: string | null
}) {
  const file = useFile(sandboxId, path)
  /**
   * The served ceiling, not the contract default: a deployment that lowered
   * `BODY_LIMIT_BYTES` would otherwise let the editor push a save it will refuse,
   * and the operator would meet the limit as a 413 instead of as a message.
   */
  const writeCeiling = useLimits().limits.bodyLimitBytes
  const [draft, setDraft] = useState<string | null>(null)
  const [sizeError, setSizeError] = useState<string | null>(null)

  const save = useAction('file.write', {
    onSuccess: () => {
      // The draft is dropped rather than kept: the fetched content is refetched by
      // the intent's invalidation, and holding a draft equal to it would leave a
      // dirty mark on an identical file.
      setDraft(null)
      setSizeError(null)
    },
  })

  // A new file starts clean. Deliberately keyed on `path` alone: a refetch of the
  // same file must not discard a draft, which is why `file.data` is not a dependency.
  useEffect(() => {
    setDraft(null)
    setSizeError(null)
  }, [path])

  const content = file.data
  const value = draft ?? content ?? ''
  const dirty = draft !== null && draft !== content

  /*
   * Monaco owns the Ctrl-S binding while focused, so the command is registered on
   * the editor instance. It has to call through a ref: `addCommand` captures the
   * closure once, and a captured `draft` would keep saving the first thing typed.
   */
  const saveRef = useRef<() => void>(() => {})
  saveRef.current = () => {
    if (path === null || !dirty || save.isPending) return
    const bytes = new TextEncoder().encode(value).length
    if (bytes > writeCeiling) {
      setSizeError(
        `This file is ${formatBytes(bytes)}, over the ${formatBytes(
          writeCeiling,
        )} write limit. Save it from the terminal instead.`,
      )
      return
    }
    setSizeError(null)
    save.mutate({ sandboxId, path, content: value })
  }

  const handleMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current())
  }

  if (path === null) {
    return (
      <EmptyState
        icon={FileCode}
        title="No file open"
        description="Pick a file from the explorer. Changes are written back to the guest when you save."
      />
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn(workspaceToolbarClassName, 'flex-nowrap')}>
        <Tooltip content={path}>
          <p className="min-w-0 flex-1 truncate font-mono text-xs text-text-secondary">
            {path}
            {dirty ? <span className="ml-1.5 text-state-paused">● unsaved</span> : null}
          </p>
        </Tooltip>

        <span className="shrink-0 text-xs text-text-faint">{languageForPath(path)}</span>

        {dirty ? (
          <Button
            variant="ghost"
            className={toolbarControlClassName}
            size="xs"
            disabled={save.isPending}
            onClick={() => {
              setDraft(null)
              setSizeError(null)
            }}
          >
            <RotateCcw />
            Revert
          </Button>
        ) : null}

        <Button
          variant={dirty ? 'primary' : 'ghost'}
          className={dirty ? undefined : toolbarControlClassName}
          size="xs"
          disabled={!dirty}
          loading={save.isPending}
          onClick={() => saveRef.current()}
        >
          <Save />
          Save
          <Kbd className="ml-1">⌘S</Kbd>
        </Button>
      </div>

      {file.isError ? (
        <div className="p-3">
          <Alert variant="danger" title={describeError(file.error).title}>
            {describeError(file.error).hint}
          </Alert>
        </div>
      ) : null}

      {sizeError === null ? null : (
        <div className="px-3 pt-3">
          <Alert variant="warn" title="Too large to save through the API">
            {sizeError}
          </Alert>
        </div>
      )}

      <div className={cn('relative min-h-0 flex-1', file.isError && 'hidden')}>
        <div className="monaco-host">
          <Editor
            /*
             * Monaco parses this into a model URI, so it must be a real URI — a bare
             * `sandboxId:path` would make the sandbox id the scheme. `guest://` keys the
             * model to one file in one sandbox, which is what per-file undo needs, and
             * stays out of the way of the TypeScript service's `file://` handling.
             */
            path={`guest://${sandboxId}${path}`}
            language={languageForPath(path)}
            theme={MONACO_THEME}
            value={value}
            onChange={(next) => setDraft(next ?? '')}
            onMount={handleMount}
            loading={<Spinner />}
            options={{
              readOnly: file.isPending,
              fontFamily: MONACO_FONT_FAMILY,
              fontSize: 13,
              lineHeight: 1.5,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              smoothScrolling: true,
              renderWhitespace: 'selection',
              // Guest files can be anything; a hard wrap is less confusing than a
              // horizontal scrollbar the operator has to discover.
              wordWrap: 'on',
              tabSize: 2,
              automaticLayout: true,
              padding: { top: 8, bottom: 8 },
              scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
            }}
          />
        </div>
      </div>

      <p className="shrink-0 border-t border-border-subtle px-3 py-1 text-xs text-text-faint">
        {file.isPending
          ? 'Reading from the guest…'
          : `${formatBytes(new TextEncoder().encode(value).length)} · read and written through the files route`}
      </p>
    </div>
  )
}

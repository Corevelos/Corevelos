import Editor, { type OnMount } from '@monaco-editor/react'
import { FileCode, RotateCcw, Save } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { Kbd } from '../../components/ui/kbd'
import { Spinner } from '../../components/ui/spinner'
import { Tooltip } from '../../components/ui/tooltip'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useFile, useLimits } from '../../lib/api/core-hooks'
import { buildGuestEditorModelUri } from '../../lib/file-tree'
import { basename, dirname, formatBytes } from '../../lib/format'
import { languageForPath, MONACO_FONT_FAMILY, MONACO_THEME } from '../../lib/monaco'
import { cn } from '../../lib/utils'

import { fileVisual } from './file-visuals'
import { workspaceToolbarClassName } from './workspace-styles'

/** Monaco language ids rendered as human labels in the editor chrome. */
const LANGUAGE_LABELS: Record<string, string> = {
  python: 'Python',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  json: 'JSON',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  markdown: 'Markdown',
  shell: 'Shell',
  yaml: 'YAML',
  ini: 'INI',
  sql: 'SQL',
  r: 'R',
  rust: 'Rust',
  go: 'Go',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  ruby: 'Ruby',
  php: 'PHP',
  xml: 'XML',
  dockerfile: 'Dockerfile',
  plaintext: 'Plain text',
}

function languageLabel(language: string): string {
  return LANGUAGE_LABELS[language] ?? language
}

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
export { buildGuestEditorModelUri }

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
  const activeKey = path === null ? null : `${sandboxId}:${path}`
  const activeKeyRef = useRef<string | null>(activeKey)
  activeKeyRef.current = activeKey

  const [draftState, setDraftState] = useState<{ key: string; text: string } | null>(null)
  const [sizeErrorState, setSizeErrorState] = useState<{ key: string; message: string } | null>(null)
  const [cursor, setCursor] = useState<{ line: number; column: number } | null>(null)

  const save = useAction('file.write', {
    onSuccess: (_result, input) => {
      const savedKey = `${input.sandboxId}:${input.path}`
      // Only clear if the user is still viewing the saved file and hasn't typed more
      // since saving.
      setDraftState((current) =>
        current && current.key === savedKey && current.text === input.content ? null : current,
      )
      setSizeErrorState((current) => (current?.key === savedKey ? null : current))
    },
  })

  // Drop stale drafts when switching to a different sandbox/file. Draft lookup below
  // is also keyed synchronously by `activeKey` so Monaco never sees one stale frame
  // of the previous file's text under the new model URI.
  useEffect(() => {
    setDraftState((current) => (current?.key === activeKey ? current : null))
    setSizeErrorState((current) => (current?.key === activeKey ? current : null))
    setCursor(null)
  }, [activeKey])

  const draft = activeKey !== null && draftState?.key === activeKey ? draftState.text : null
  const sizeError = activeKey !== null && sizeErrorState?.key === activeKey ? sizeErrorState.message : null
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
    if (path === null || activeKey === null || !dirty || save.isPending) return
    const payloadBytes = new TextEncoder().encode(JSON.stringify({ path, content: value })).length
    if (payloadBytes > writeCeiling) {
      setSizeErrorState({
        key: activeKey,
        message: `This save payload is ${formatBytes(payloadBytes)}, over the ${formatBytes(
          writeCeiling,
        )} write limit. Save it from the terminal instead.`,
      })
      return
    }
    setSizeErrorState(null)
    save.mutate({ sandboxId, path, content: value })
  }

  const handleMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current())
    const syncCursor = () => {
      const position = editor.getPosition()
      if (position !== null) setCursor({ line: position.lineNumber, column: position.column })
    }
    syncCursor()
    editor.onDidChangeCursorPosition((event) => {
      setCursor({ line: event.position.lineNumber, column: event.position.column })
    })
    editor.onDidChangeModel(syncCursor)
  }

  if (path === null) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-surface-base">
        <div className="flex min-h-11 shrink-0 items-center border-b border-border-subtle bg-secondary-bg px-3">
          <span className="text-xs font-medium text-text-secondary">Editor</span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
          <span
            className="flex size-12 items-center justify-center rounded-xl border border-border-subtle bg-surface-hover text-text-faint"
            aria-hidden
          >
            <FileCode className="size-5" />
          </span>
          <div className="space-y-1">
            <p className="text-sm font-medium text-text-primary">No file open</p>
            <p className="mx-auto max-w-xs text-xs leading-relaxed text-text-muted">
              Choose a file from the explorer to view and edit it. Changes are written
              straight to this machine when you save.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 pt-1 text-[11px] text-text-faint">
            <span className="inline-flex items-center gap-1.5">
              <Kbd>⌘S</Kbd> Save
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>F2</Kbd> Rename
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>Del</Kbd> Delete
            </span>
          </div>
        </div>
      </div>
    )
  }

  const language = languageForPath(path)
  const name = basename(path)
  const directory = dirname(path)
  const visual = fileVisual(name)
  const fileError = file.isError ? describeError(file.error) : null
  const unavailable = file.isError && content === undefined

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface-base">
      <div className={cn(workspaceToolbarClassName, 'flex-nowrap gap-2 px-3')}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <visual.Icon className={cn('size-4 shrink-0', visual.className)} aria-hidden />
          <Tooltip content={path}>
            <span className="flex min-w-0 items-baseline gap-1 font-mono text-xs">
              {directory === '/' ? null : (
                <>
                  <span className="min-w-0 truncate text-text-muted">{directory}</span>
                  <span className="shrink-0 text-text-faint">/</span>
                </>
              )}
              <span className="shrink-0 font-medium text-text-primary">{name}</span>
            </span>
          </Tooltip>
        </div>

        <span className="shrink-0 text-[11px] text-text-faint">{languageLabel(language)}</span>

        {dirty ? (
          <Button
            variant="ghost"
            className={toolbarControlClassName}
            size="xs"
            disabled={save.isPending}
            onClick={() => {
              setDraftState(null)
              setSizeErrorState(null)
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

      {fileError !== null && !unavailable ? (
        <div className="p-3">
          <Alert variant="danger" title={fileError.title}>
            {fileError.hint}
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

      {unavailable ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <div className="w-full max-w-md space-y-3">
            <Alert variant="danger" title={fileError?.title ?? 'Could not read file'}>
              {fileError?.hint}
            </Alert>
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                loading={file.isFetching}
                onClick={() => void file.refetch()}
              >
                Try again
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="relative min-h-0 flex-1 bg-surface-sunken">
          <div className="monaco-host">
            <Editor
              /*
               * Monaco parses this into a model URI, so it must be a real URI — a bare
               * `sandboxId:path` would make the sandbox id the scheme. `guest://` keys the
               * model to one file in one sandbox, which is what per-file undo needs, and
               * stays out of the way of the TypeScript service's `file://` handling.
               */
              path={buildGuestEditorModelUri(sandboxId, path)}
              language={language}
              theme={MONACO_THEME}
              value={value}
              onChange={(next) => {
                const key = activeKeyRef.current
                if (key !== null) setDraftState({ key, text: next ?? '' })
              }}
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
      )}

      <footer className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-secondary-bg px-3 text-[11px] text-text-faint">
        <div className="flex min-w-0 items-center gap-2.5">
          {unavailable ? (
            <span className="text-state-error">Unable to read file</span>
          ) : file.isPending ? (
            <span role="status">Reading from the machine…</span>
          ) : (
            <>
              {cursor === null ? null : (
                <span className="shrink-0 tabular-nums">
                  Ln {cursor.line}, Col {cursor.column}
                </span>
              )}
              <span className="shrink-0">{languageLabel(language)}</span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!unavailable && content !== undefined ? (
            <span className="tabular-nums">{formatBytes(new TextEncoder().encode(value).length)}</span>
          ) : null}
          {save.isPending ? (
            <span className="text-text-secondary">Saving…</span>
          ) : unavailable || file.isPending ? null : dirty ? (
            <span className="font-medium text-state-paused">Unsaved changes</span>
          ) : (
            <span>Saved</span>
          )}
        </div>
      </footer>
    </div>
  )
}

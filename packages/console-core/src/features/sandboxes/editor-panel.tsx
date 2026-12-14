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
import { buildGuestEditorModelUri } from '../../lib/file-tree'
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
            path={buildGuestEditorModelUri(sandboxId, path)}
            language={languageForPath(path)}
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

      <p className="shrink-0 border-t border-border-subtle px-3 py-1 text-xs text-text-faint">
        {file.isPending
          ? 'Reading from the guest…'
          : `${formatBytes(new TextEncoder().encode(value).length)} · read and written through the files route`}
      </p>
    </div>
  )
}

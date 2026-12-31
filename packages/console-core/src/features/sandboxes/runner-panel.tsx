import type { ExecutionResult, RunCodeLanguage, RunCodeResponse } from '@corevelos/contract'
import Editor, { type OnMount } from '@monaco-editor/react'
import { Download, Eraser, RefreshCw, ShieldAlert, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { CodeBlock } from '../../components/ui/code-block'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Spinner } from '../../components/ui/spinner'
import { Tooltip } from '../../components/ui/tooltip'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useCodeLanguages } from '../../lib/api/core-hooks'
import { coreCapabilityById as capabilityById } from '../../lib/core-capabilities'
import { selectedCodeLanguage } from '../../lib/code-languages'
import { formatDuration } from '../../lib/format'
import { MONACO_FONT_FAMILY, MONACO_THEME } from '../../lib/monaco'
import { cn } from '../../lib/utils'

import { workspaceSelectClassName, workspaceToolbarClassName } from './workspace-styles'

/**
 * The code runner: the console's front end for the stateful Jupyter kernel.
 *
 * Two things here are load-bearing.
 *
 * **Guest output is hostile until proven otherwise.** A result's `html` and `svg`
 * were produced by code the operator ran but did not necessarily write, so they are
 * rendered in an iframe with an empty `sandbox` attribute — no scripts, no forms, no
 * same-origin — never through `dangerouslySetInnerHTML`. Scripts can be enabled per
 * result, because a Plotly figure is inert without them, and that switch adds
 * `allow-scripts` *alone*: pairing it with `allow-same-origin` would hand guest code
 * this document's origin and its session token, which is the one combination that
 * defeats the sandbox entirely.
 *
 * **Nothing is invented for a format we cannot render.** Markdown and LaTeX are
 * shown as their source, labelled as unrendered, rather than approximated.
 */

/** Exhaustive over the contract enum on purpose: a new language fails this build. */
const LANGUAGES: Record<RunCodeLanguage, { label: string; monaco: string }> = {
  python: { label: 'Python', monaco: 'python' },
  javascript: { label: 'JavaScript', monaco: 'javascript' },
  typescript: { label: 'TypeScript', monaco: 'typescript' },
  r: { label: 'R', monaco: 'r' },
  java: { label: 'Java', monaco: 'java' },
  bash: { label: 'Bash', monaco: 'shell' },
}

const STARTERS: Record<RunCodeLanguage, string> = {
  python: 'import sys\nprint(sys.version)\n',
  javascript: 'console.log(process.version)\n',
  typescript: 'const message: string = "Hello from TypeScript"\nconsole.log(message)\n',
  r: 'print(R.version.string)\n',
  java: 'System.out.println("Hello from Java");\n',
  bash: 'uname -a\n',
}

/** Guest HTML and SVG, contained. */
function GuestFrame({ markup, kind }: { markup: string; kind: 'html' | 'svg' }) {
  const [allowScripts, setAllowScripts] = useState(false)

  return (
    <div className="flex flex-col gap-1.5">
      <iframe
        // Remounted on the toggle: `sandbox` is only read when the frame loads.
        key={allowScripts ? 'scripted' : 'inert'}
        title={`${kind} result`}
        srcDoc={markup}
        // Never add `allow-same-origin` alongside `allow-scripts`.
        sandbox={allowScripts ? 'allow-scripts' : ''}
        referrerPolicy="no-referrer"
        className="h-80 w-full rounded-md border border-border-subtle bg-white"
      />
      <div className="flex items-center gap-2 text-xs text-text-faint">
        <ShieldAlert className="size-3.5 shrink-0" />
        <span>
          Sandboxed frame, {allowScripts ? 'scripts allowed' : 'scripts blocked'} — never
          same-origin.
        </span>
        <Button variant="ghost" size="xs" onClick={() => setAllowScripts((on) => !on)}>
          {allowScripts ? 'Block scripts' : 'Allow scripts'}
        </Button>
      </div>
    </div>
  )
}

function dataUrl(mime: string, base64: string): string {
  return `data:${mime};base64,${base64}`
}

/**
 * One display payload, rendered at the richest representation it carries.
 *
 * Rich first, then text: a figure that also ships a `<Figure size …>` repr should
 * show the figure, and the repr stays available underneath.
 */
function ResultView({ result, index }: { result: ExecutionResult; index: number }) {
  const rich =
    result.png !== undefined ||
    result.jpeg !== undefined ||
    result.svg !== undefined ||
    result.html !== undefined

  return (
    <div className="flex flex-col gap-2 rounded-md bg-surface-sunken p-2.5 ring-1 ring-border-subtle ring-inset">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={result.isMainResult ? 'brand' : 'neutral'} size="sm">
          {result.isMainResult ? 'result' : `display ${index + 1}`}
        </Badge>
        {result.formats.map((format) => (
          <Badge key={format} variant="outline" size="sm">
            {format}
          </Badge>
        ))}
      </div>

      {result.png === undefined ? null : (
        <img
          src={dataUrl('image/png', result.png)}
          alt="PNG output from the executed code"
          className="max-h-96 w-fit max-w-full rounded-md bg-white"
        />
      )}
      {result.jpeg === undefined ? null : (
        <img
          src={dataUrl('image/jpeg', result.jpeg)}
          alt="JPEG output from the executed code"
          className="max-h-96 w-fit max-w-full rounded-md bg-white"
        />
      )}
      {result.svg === undefined ? null : <GuestFrame markup={result.svg} kind="svg" />}
      {result.html === undefined ? null : <GuestFrame markup={result.html} kind="html" />}

      {result.pdf === undefined ? null : (
        <Button variant="secondary" size="xs" className="w-fit" asChild>
          <a href={dataUrl('application/pdf', result.pdf)} download={`result-${index + 1}.pdf`}>
            <Download />
            Download PDF
          </a>
        </Button>
      )}

      {result.markdown === undefined ? null : (
        <CodeBlock label="markdown (source — not rendered)" wrap copyValue={result.markdown}>
          {result.markdown}
        </CodeBlock>
      )}
      {result.latex === undefined ? null : (
        <CodeBlock label="LaTeX (source — not typeset)" wrap copyValue={result.latex}>
          {result.latex}
        </CodeBlock>
      )}
      {result.javascript === undefined ? null : (
        <CodeBlock label="javascript (shown, never executed)" wrap copyValue={result.javascript}>
          {result.javascript}
        </CodeBlock>
      )}
      {result.json === undefined ? null : (
        <CodeBlock label="json" wrap copyValue={result.json}>
          {result.json}
        </CodeBlock>
      )}
      {result.chart === undefined ? null : (
        <CodeBlock label="chart data (structure as sent by the kernel)" wrap>
          {JSON.stringify(result.chart, null, 2)}
        </CodeBlock>
      )}
      {result.data === undefined ? null : (
        <CodeBlock label="data" wrap>
          {JSON.stringify(result.data, null, 2)}
        </CodeBlock>
      )}

      {result.text === undefined ? null : rich ? (
        <details className="text-xs text-text-muted">
          <summary className="cursor-pointer select-none py-1">Text representation</summary>
          <CodeBlock wrap copyValue={result.text}>
            {result.text}
          </CodeBlock>
        </details>
      ) : (
        <CodeBlock wrap copyValue={result.text}>
          {result.text}
        </CodeBlock>
      )}
    </div>
  )
}

function LogStream({ lines, variant }: { lines: readonly string[]; variant: 'stdout' | 'stderr' }) {
  if (lines.length === 0) return null
  const text = lines.join('')

  return (
    <CodeBlock
      label={variant}
      wrap
      copyValue={text}
      className={cn(variant === 'stderr' && 'ring-danger-500/25')}
    >
      {text}
    </CodeBlock>
  )
}

function runSummary(run: RunCodeResponse): string {
  const parts: string[] = []
  if (run.executionCount !== undefined) parts.push(`In [${run.executionCount}]`)
  parts.push(formatDuration(run.durationMs))
  parts.push(
    run.results.length === 0
      ? 'No display output'
      : `${run.results.length} result${run.results.length === 1 ? '' : 's'}`,
  )
  return parts.join(' · ')
}

function RunOutput({ run, runId }: { run: RunCodeResponse; runId: number }) {
  return (
    <div className="flex flex-col gap-2.5">
      {run.error === undefined ? null : (
        <Alert variant="danger" title={`${run.error.name}: ${run.error.value}`}>
          <CodeBlock wrap className="mt-1 bg-transparent ring-0" copyValue={run.error.traceback}>
            {run.error.traceback}
          </CodeBlock>
        </Alert>
      )}

      <LogStream lines={run.logs.stdout} variant="stdout" />
      <LogStream lines={run.logs.stderr} variant="stderr" />

      {run.results.map((result, index) => (
        <ResultView key={`${runId}-${index}`} result={result} index={index} />
      ))}
    </div>
  )
}

export function RunnerPanel({ sandboxId, paused }: { sandboxId: string; paused: boolean }) {
  const languages = useCodeLanguages(sandboxId, paused)
  const [preferredLanguage, setLanguage] = useState<RunCodeLanguage>('python')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const available = languages.isError ? undefined : languages.data?.languages
  const selected = selectedCodeLanguage(available, preferredLanguage)
  const language = selected ?? preferredLanguage
  const draftKey = `${sandboxId}:${language}`
  const code = drafts[draftKey] ?? STARTERS[language]
  const [runState, setRunState] = useState<{ id: number; sandboxId: string; response: RunCodeResponse } | null>(null)
  const runCounterRef = useRef(0)
  const activeSandboxRef = useRef(sandboxId)
  activeSandboxRef.current = sandboxId

  useEffect(() => {
    setRunState((current) => (current && current.sandboxId === sandboxId ? current : null))
  }, [sandboxId])

  const execute = useAction('sandbox.runCode', {
    onSuccess: (result, input) => {
      if (input.sandboxId !== activeSandboxRef.current) return
      runCounterRef.current += 1
      setRunState({ id: runCounterRef.current, sandboxId: input.sandboxId, response: result })
    },
  })
  const run = runState !== null && runState.sandboxId === sandboxId ? runState : null

  const runRef = useRef<() => void>(() => {})
  runRef.current = () => {
    if (execute.isPending || paused || languages.isFetching || selected === null || code.trim() === '') return
    execute.mutate({ sandboxId, code, language })
  }

  const handleMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => runRef.current())
  }

  const capability = capabilityById('sandbox.code')
  const detectionError = languages.isError ? describeError(languages.error) : null
  const silentRun =
    run !== null &&
    run.response.error === undefined &&
    run.response.logs.stdout.length === 0 &&
    run.response.logs.stderr.length === 0 &&
    run.response.results.length === 0

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn(workspaceToolbarClassName, 'gap-2 px-3')}>
        {selected !== null && available?.length === 1 ? (
          <span className="inline-flex h-8 items-center rounded-md border border-border-default bg-secondary-bg px-2.5 text-xs font-medium text-text-primary">
            {LANGUAGES[selected].label}
          </span>
        ) : selected !== null ? (
          <Select
            value={selected}
            disabled={execute.isPending || paused || languages.isFetching}
            onValueChange={(next) => {
              setLanguage(next as RunCodeLanguage)
              setRunState(null)
            }}
          >
            <SelectTrigger className={cn(workspaceSelectClassName, 'h-8 w-36 text-xs')} aria-label="Code language">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-secondary-bg">
              {available?.map(value => (
                <SelectItem key={value} value={value} className="data-highlighted:bg-secondary-bg-hover">
                  {LANGUAGES[value].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span role="status" className="flex items-center gap-2 text-xs text-text-muted">
            {languages.isFetching ? <Spinner /> : null}
            {paused ? 'Machine paused' : languages.isFetching ? 'Checking code languages…' : 'Code runtime unavailable'}
          </span>
        )}

        <Tooltip content="Recheck code languages installed in this machine">
          <Button
            variant="ghost"
            size="icon-xs"
            className={toolbarControlClassName}
            aria-label="Refresh code languages"
            aria-busy={languages.isFetching || undefined}
            disabled={paused || languages.isFetching || execute.isPending}
            onClick={() => void languages.refetch()}
          >
            <RefreshCw className={cn(languages.isFetching && 'animate-spin')} />
          </Button>
        </Tooltip>

        <Button
          variant="primary"
          size="sm"
          className="ml-auto"
          loading={execute.isPending}
          disabled={paused || languages.isFetching || selected === null || code.trim() === ''}
          onClick={() => runRef.current()}
        >
          Run
        </Button>
      </div>

      {paused ? (
        <div className="px-3 pt-3">
          <Alert variant="warn" icon={<TriangleAlert className="size-4" />} title="Machine is paused">
            Resume it before running code. The kernel is not executing while the VM is stopped.
          </Alert>
        </div>
      ) : null}

      {!paused && languages.isError ? (
        <div className="px-3 pt-3">
          <Alert variant="warn" title="Could not check code languages">
            {detectionError?.hint ?? detectionError?.title} Use Refresh code languages to retry.
          </Alert>
        </div>
      ) : !paused && available?.length === 0 ? (
        <div className="px-3 pt-3">
          <Alert variant="warn" title="No supported code kernel is installed">
            Use Terminal for commands, or create a machine from a template with a code interpreter.
          </Alert>
        </div>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,2fr)_minmax(0,3fr)] lg:grid-cols-2 lg:grid-rows-1">
        <div className="relative min-h-0 border-b border-border-subtle bg-surface-sunken lg:border-r lg:border-b-0">
          <div className="monaco-host">
            <Editor
              path={`runner://${sandboxId}/${language}`}
              language={LANGUAGES[language].monaco}
              theme={MONACO_THEME}
              value={code}
              onChange={(next) => setDrafts(previous => ({ ...previous, [draftKey]: next ?? '' }))}
              onMount={handleMount}
              loading={<Spinner />}
              options={{
                fontFamily: MONACO_FONT_FAMILY,
                fontSize: 13,
                lineHeight: 1.5,
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                wordWrap: 'on',
                tabSize: 2,
                automaticLayout: true,
                padding: { top: 8, bottom: 8 },
                scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
              }}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-col bg-surface-base">
          <div className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-secondary-bg px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-xs font-medium text-text-secondary">Output</span>
              {run === null ? null : (
                <span className="min-w-0 truncate font-mono text-[11px] text-text-faint">
                  {runSummary(run.response)}
                </span>
              )}
            </div>
            {run === null ? null : (
              <Button
                variant="ghost"
                size="xs"
                className={toolbarControlClassName}
                onClick={() => setRunState(null)}
              >
                <Eraser />
                Clear output
              </Button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {run === null ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-1.5 px-6 py-8 text-center">
                <p className="text-sm font-medium text-text-secondary">No output yet</p>
                <p className="max-w-xs text-xs leading-relaxed text-text-muted">
                  {capability?.behaviour ?? 'Run your code to see output here.'}
                </p>
              </div>
            ) : (
              <>
                <RunOutput run={run.response} runId={run.id} />
                {silentRun ? (
                  <p className="text-xs text-text-muted">Finished with no output.</p>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

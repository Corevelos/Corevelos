import { ChevronDown, ChevronRight, CornerDownLeft, Play, Skull, SquareTerminal, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { createRequestSchemas, type ProcessInfoDto } from '@corevelos/contract'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { EmptyState } from '../../components/ui/empty-state'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table'
import { Tooltip } from '../../components/ui/tooltip'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useLimits, useProcesses, useProcessOutput } from '../../lib/api/core-hooks'
import { parseKeyValues } from '../../lib/key-values'
import { cn } from '../../lib/utils'

import { workspaceFieldClassName, workspaceToolbarClassName } from './workspace-styles'

/**
 * Background commands, and what is already running in the guest.
 *
 * Four things here are honest rather than convenient.
 *
 * The list is **everything envd runs**, not a record of what this console launched:
 * the template's own start command and any PTY session are in it. Only a row marked
 * `captured` has output to read back, because envd streams output to whoever started
 * the command and retains none of it, so the panel offers the output view for those
 * rows alone instead of showing an empty pane for the rest.
 *
 * Retained output is a **bounded tail**. When it overflows, the oldest characters go
 * and the count of what was dropped is printed, so nobody reads the top of a log that
 * silently lost its beginning.
 *
 * `stdin` has to be opened **at start time**. A command started without it has no
 * writable stdin later, and the guest refuses the write rather than accepting it into
 * nothing, so the switch is on the start form and the panel says why.
 *
 * The selected pid is component state, not a URL param, and that is deliberate: a pid
 * is not addressable across time. A link to one would resolve to a different process,
 * or to none, by the time it was opened.
 */

function argvOf(process: ProcessInfoDto): string {
  return [process.cmd, ...process.args].join(' ')
}

/** Kill needs a confirm only when the console did not start it: see `captured`. */
function killWording(process: ProcessInfoDto): { title: string; description: string } {
  return {
    title: `Kill pid ${process.pid}?`,
    description: process.captured
      ? `${argvOf(process)} is stopped with SIGKILL. Retained output stays readable until the machine goes.`
      : `${argvOf(process)} was not started from this console - it is the template's own process or a terminal session. Killing it can leave the machine without the thing it exists to run, and nothing here can start it again.`,
  }
}

function StartForm({ sandboxId, onStarted }: { sandboxId: string; onStarted: (pid: number) => void }) {
  const [command, setCommand] = useState('')
  const [cwd, setCwd] = useState('')
  const [envsText, setEnvsText] = useState('')
  const [timeout, setTimeout] = useState('')
  const [stdin, setStdin] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const { limits } = useLimits()
  const RunCommandBodySchema = useMemo(
    () => createRequestSchemas(limits).RunCommandBodySchema,
    [limits],
  )

  const start = useAction('command.start', {
    onSuccess: (result) => {
      onStarted(result.pid)
      setCommand('')
    },
  })

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    const envs = parseKeyValues(envsText)
    const fieldErrors: Record<string, string> = {}
    if (envs.error !== undefined) fieldErrors.envs = envs.error

    const body = {
      command: command.trim(),
      cwd: cwd.trim() === '' ? undefined : cwd.trim(),
      envs: envs.values,
      timeoutMs: timeout.trim() === '' ? undefined : Number(timeout.trim()),
      background: true,
      stdin,
    }

    const parsed = RunCommandBodySchema.safeParse(body)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
    }

    if (fieldErrors.cwd || fieldErrors.envs || fieldErrors.timeoutMs) {
      setOptionsOpen(true)
    }
    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0 || !parsed.success) return

    const { background: _background, ...accepted } = parsed.data
    start.mutate({ sandboxId, ...accepted })
  }

  return (
    <form
      onSubmit={submit}
      className={cn(workspaceToolbarClassName, 'flex-col items-stretch py-3')}
    >
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label="Command" error={errors.command}>
            {(control) => (
              <Input
                {...control}
                value={command}
                spellCheck={false}
                placeholder="python -u worker.py"
                className={cn(workspaceFieldClassName, 'font-mono text-xs')}
                onChange={(event) => setCommand(event.target.value)}
              />
            )}
          </Field>
        </div>
        <Button type="submit" variant="primary" size="sm" loading={start.isPending}>
          <Play className="size-3.5" aria-hidden />
          Start detached
        </Button>
      </div>

      <button
        type="button"
        className="flex w-fit items-center gap-1 text-xs text-text-muted hover:text-text-primary"
        aria-expanded={optionsOpen}
        onClick={() => setOptionsOpen((open) => !open)}
      >
        {optionsOpen ? (
          <ChevronDown className="size-3" aria-hidden />
        ) : (
          <ChevronRight className="size-3" aria-hidden />
        )}
        Working directory, environment, timeout, stdin
      </button>

      {optionsOpen ? (
        <div className="grid gap-3 pb-1 sm:grid-cols-2">
          <Field
            label="Working directory"
            hint="Defaults to the template user's home."
            error={errors.cwd}
          >
            {(control) => (
              <Input
                {...control}
                value={cwd}
                spellCheck={false}
                placeholder="/home/user"
                className={cn(workspaceFieldClassName, 'font-mono text-xs')}
                onChange={(event) => setCwd(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Timeout"
            hint="Milliseconds. Here it bounds the process's life in the guest, not a gateway lane."
            error={errors.timeoutMs}
          >
            {(control) => (
              <Input
                {...control}
                value={timeout}
                className={workspaceFieldClassName}
                inputMode="numeric"
                placeholder="service default"
                onChange={(event) => setTimeout(event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Environment"
            hint="KEY=value per line. Unlike template env, these do reach the command."
            error={errors.envs}
            className="sm:col-span-2"
          >
            {(control) => (
              <Textarea
                {...control}
                value={envsText}
                rows={2}
                spellCheck={false}
                className={cn(workspaceFieldClassName, 'font-mono text-xs')}
                onChange={(event) => setEnvsText(event.target.value)}
              />
            )}
          </Field>

          <label className="flex items-center gap-2 text-xs text-text-secondary sm:col-span-2">
            <Switch checked={stdin} onCheckedChange={setStdin} />
            Keep stdin open so this panel can write to the process
          </label>
        </div>
      ) : null}
    </form>
  )
}

function OutputView({
  sandboxId,
  pid,
  onClose,
}: {
  sandboxId: string
  pid: number
  onClose: () => void
}) {
  const output = useProcessOutput(sandboxId, pid)
  const [stdinText, setStdinText] = useState('')

  const write = useAction('process.stdin', {
    successMessage: (result) =>
      result.stdinClosed ? 'Written, and stdin closed.' : `${result.bytesSent} bytes written.`,
    onSuccess: () => setStdinText(''),
  })

  const data = output.data
  const running = data?.running ?? false

  return (
    <div className="flex flex-col gap-2 border-t border-border-subtle p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-text-primary">pid {pid}</span>
        <Badge variant={running ? 'running' : 'neutral'}>{running ? 'running' : 'exited'}</Badge>
        {data?.exitCode === undefined ? null : (
          <span className="text-xs text-text-secondary">
            {data.exitCode === 137 ? (
              'interrupted — restart to continue'
            ) : (
              <>
                exit code <span className="font-mono text-text-primary">{data.exitCode}</span>
              </>
            )}
          </span>
        )}
        {running ? <span className="text-xs text-text-faint">refreshed every 2s</span> : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label={`Close output for pid ${pid}`}
          onClick={onClose}
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      </div>

      {output.isError ? (
        <Alert variant="danger" title={describeError(output.error).title}>
          {describeError(output.error).hint}
        </Alert>
      ) : null}

      {data?.error === undefined ? null : (
        <Alert variant="warn" title="Process interrupted">
          {/out of memory|\boom\b|cannot allocate memory|sigkill/i.test(data.error) ? (
            'This process was interrupted under temporary load. Restart it to continue.'
          ) : (
            <span className="font-mono">{data.error}</span>
          )}
        </Alert>
      )}

      {data?.truncated === true ? (
        <p className="text-xs text-tone-warning">
          The retained tail overflowed: {data.droppedChars} characters were dropped from the start.
          The newest output is always kept.
        </p>
      ) : null}

      {output.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <div className="grid gap-2 lg:grid-cols-2">
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-text-secondary">stdout</p>
            <pre className="max-h-64 overflow-auto rounded-md bg-surface-sunken p-2.5 font-mono text-xs whitespace-pre-wrap text-text-secondary">
              {data?.stdout === '' || data === undefined ? (
                <span className="text-text-faint">nothing yet</span>
              ) : (
                data.stdout
              )}
            </pre>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-text-secondary">stderr</p>
            <pre className="max-h-64 overflow-auto rounded-md bg-surface-sunken p-2.5 font-mono text-xs whitespace-pre-wrap text-text-secondary">
              {data?.stderr === '' || data === undefined ? (
                <span className="text-text-faint">nothing yet</span>
              ) : (
                data.stderr
              )}
            </pre>
          </div>
        </div>
      )}

      {running ? (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            write.mutate({ sandboxId, pid, data: `${stdinText}\n`, eof: false })
          }}
        >
          <div className="min-w-0 flex-1">
            <Field
              label="Write to stdin"
              hint="A newline is appended. Only a command started with stdin open accepts this; the guest refuses the rest."
            >
              {(control) => (
                <Input
                  {...control}
                  value={stdinText}
                  spellCheck={false}
                  className="font-mono text-xs"
                  onChange={(event) => setStdinText(event.target.value)}
                />
              )}
            </Field>
          </div>
          <Button type="submit" variant="secondary" size="sm" loading={write.isPending}>
            <CornerDownLeft className="size-3.5" aria-hidden />
            Send
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={write.isPending}
            onClick={() => write.mutate({ sandboxId, pid, data: stdinText, eof: true })}
          >
            Send and close
          </Button>
        </form>
      ) : null}
    </div>
  )
}

export function ProcessesPanel({
  sandboxId,
  paused,
}: {
  sandboxId: string
  paused: boolean
}) {
  const [selected, setSelected] = useState<number | null>(null)
  const [killTarget, setKillTarget] = useState<ProcessInfoDto | null>(null)
  const query = useProcesses(sandboxId, { enabled: !paused })
  const processes = query.data ?? []

  useEffect(() => {
    setSelected(null)
    setKillTarget(null)
  }, [sandboxId])

  const kill = useAction('process.kill', {
    successMessage: (result) =>
      result.killed ? `pid ${result.pid} killed.` : `pid ${result.pid} was already gone.`,
    onSuccess: () => {
      setKillTarget(null)
    },
  })

  const wording = killTarget === null ? null : killWording(killTarget)

  if (paused) {
    return (
      <div className="p-3">
        <Alert variant="neutral" title="The machine is paused">
          Nothing runs while a machine is paused and the guest agent is not reachable, so there is
          no process list to read and nothing to start. Resume it first. Processes do not survive a
          pause either, so what comes back afterwards is whatever the template starts.
        </Alert>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <StartForm sandboxId={sandboxId} onStarted={setSelected} />

      <div className="flex shrink-0 items-center gap-2 px-3 py-1.5">
        <p className="text-xs text-text-secondary">
          {query.isPending
            ? 'Asking the guest what is running...'
            : `${processes.length} process${processes.length === 1 ? '' : 'es'} in the guest`}
        </p>
        <span className="text-xs text-text-faint">refreshed every 4s</span>
      </div>

      <div className="flex flex-col gap-3 px-3 pb-3">
        {query.isError ? (
          <Alert variant="danger" title={describeError(query.error).title}>
            {describeError(query.error).hint}
          </Alert>
        ) : null}

        {query.isPending ? (
          <Skeleton className="h-24 w-full" />
        ) : processes.length === 0 ? (
          <EmptyState
            icon={SquareTerminal}
            title="Nothing is running"
            description="Not even the template's start command, which usually means the image's entrypoint has already exited. Start something above."
          />
        ) : (
          <div className="overflow-hidden rounded-lg border border-border-subtle">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16">PID</TableHead>
                  <TableHead>Command</TableHead>
                  <TableHead className="w-32">Working dir</TableHead>
                  <TableHead className="w-28">Output</TableHead>
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {processes.map((process) => (
                  <TableRow
                    key={process.pid}
                    data-selected={process.pid === selected ? '' : undefined}
                    className={process.pid === selected ? 'bg-surface-selected' : undefined}
                  >
                    <TableCell className="font-mono text-text-primary">{process.pid}</TableCell>

                    <TableCell className="max-w-72">
                      <span className="block truncate font-mono text-text-secondary" title={argvOf(process)}>
                        {argvOf(process)}
                      </span>
                      {process.tag === undefined ? null : (
                        <p className="pt-0.5 text-xs text-text-faint">
                          envd tag: {process.tag}
                        </p>
                      )}
                    </TableCell>

                    <TableCell className="font-mono text-text-muted">
                      {process.cwd ?? <span className="font-sans text-text-faint">not reported</span>}
                    </TableCell>

                    <TableCell>
                      {process.captured ? (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            setSelected((current) => (current === process.pid ? null : process.pid))
                          }
                        >
                          {process.pid === selected ? 'Hide output' : 'Show output'}
                        </Button>
                      ) : (
                        <Tooltip content="envd streams output to whoever started the command and keeps none of it. This one was not started here.">
                          <span className="text-xs text-text-faint">not retained</span>
                        </Tooltip>
                      )}
                    </TableCell>

                    <TableCell>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={kill.isPending}
                        onClick={() => setKillTarget(process)}
                      >
                        <Skull className="size-3.5" aria-hidden />
                        Kill
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {selected === null ? null : (
        <OutputView
          key={`${sandboxId}:${selected}`}
          sandboxId={sandboxId}
          pid={selected}
          onClose={() => setSelected(null)}
        />
      )}

      <ConfirmDialog
        open={killTarget !== null}
        onOpenChange={(open) => {
          if (!open && !kill.isPending) setKillTarget(null)
        }}
        title={wording?.title ?? 'Kill this process?'}
        description={wording?.description ?? ''}
        confirmLabel="Kill process"
        busy={kill.isPending}
        onConfirm={() => {
          if (killTarget !== null) kill.mutate({ sandboxId, pid: killTarget.pid })
        }}
      />
    </div>
  )
}

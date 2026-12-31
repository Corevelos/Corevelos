import { DEFAULT_LIMITS, NEVER_TIMEOUT } from '@corevelos/contract'
import type { SandboxDto } from '@corevelos/contract'
import { useConsoleFeatures, useUsageGuard } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import {
  Camera,
  CirclePause,
  CirclePlay,
  Clock,
  Copy,
  Cpu,
  EllipsisVertical,
  GitFork,
  Trash2,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { Field, Label } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import type { IntentResult } from '../../lib/actions/core-intents'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { useLimits } from '../../lib/api/core-hooks'
import { copyText } from '../../components/ui/copy-button'
import { formatDuration, truncateId } from '../../lib/format'

import { isEffectiveUnlimited, Lifetime } from './sandbox-state'
import { ResizeSandboxDialog } from './resize-sandbox-dialog'
import { SnapshotContentsSelect } from './snapshot-contents-select'

/**
 * Every lifecycle operation on one sandbox, in one menu.
 *
 * The menu is the single place these live so the fleet row and the workspace header
 * cannot drift apart — the workspace is not allowed to offer an action the list does
 * not, or label the same intent differently.
 *
 * Only `delete` and `rollback` are destructive, so only they confirm. Confirming a
 * pause would train operators to dismiss dialogs without reading them, which is how
 * the delete confirmation stops working.
 */

export function SandboxActionsMenu({
  sandbox,
  onDeleted,
  triggerClassName,
}: {
  sandbox: SandboxDto
  onDeleted?: () => void
  triggerClassName?: string
}) {
  const guardUsage = useUsageGuard()
  const [dialog, setDialog] = useState<'none' | 'extend' | 'resize' | 'fork' | 'snapshot' | 'delete'>('none')

  const pause = useAction('sandbox.pause')
  const resume = useAction('sandbox.resume')
  const remove = useAction('sandbox.delete', {
    onSuccess: () => {
      setDialog('none')
      onDeleted?.()
    },
  })

  const busy = pause.isPending || resume.isPending || remove.isPending
  const paused = sandbox.state === 'paused'
  const pausing = sandbox.state === 'pausing'
  const running = sandbox.state === 'running'

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" className={triggerClassName} aria-label="Machine actions" loading={busy}>
            <EllipsisVertical />
          </Button>
        </DropdownMenuTrigger>

        <DropdownMenuContent align="end" className="min-w-52">
          {paused ? (
            <DropdownMenuItem
              onSelect={() => {
                if (!guardUsage('resume-sandbox')) return
                resume.mutate({ sandboxId: sandbox.sandboxId })
              }}
            >
              <CirclePlay />
              Resume
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              // `pausing` is already in flight upstream; a second pause would be a
              // wasted round trip that comes back as a conflict.
              disabled={pausing}
              onSelect={() => pause.mutate({ sandboxId: sandbox.sandboxId })}
            >
              <CirclePause />
              Pause
            </DropdownMenuItem>
          )}

          <DropdownMenuItem onSelect={() => setDialog('extend')}>
            <Clock />
            Set runtime…
          </DropdownMenuItem>

          <DropdownMenuItem
            disabled={!running}
            title={running ? undefined : 'Resume the machine before resizing'}
            onSelect={() => {
              if (!running) return
              setDialog('resize')
            }}
          >
            <Cpu />
            Resize CPU / memory…
          </DropdownMenuItem>

          <DropdownMenuItem
            onSelect={() => {
              if (!guardUsage('fork-sandbox')) return
              setDialog('fork')
            }}
          >

            <GitFork />

            Fork…

          </DropdownMenuItem>


          <DropdownMenuItem
            onSelect={() => {
              if (!guardUsage('create-snapshot')) return
              setDialog('snapshot')
            }}
          >
            <Camera />
            Take snapshot…
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem
            onSelect={() => {
              // The menu is already closing, so there is no icon to flip: the toast
              // is the only confirmation available here.
              void copyText(sandbox.sandboxId).then((ok) => {
                if (ok) toast.success('Machine ID copied')
                else toast.error('Could not copy', { description: 'The browser refused clipboard access.' })
              })
            }}
          >
            <Copy />
            Copy machine ID
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem variant="danger" onSelect={() => setDialog('delete')}>
            <Trash2 />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <ExtendDialog
        sandbox={sandbox}
        open={dialog === 'extend'}
        onOpenChange={(next) => setDialog(next ? 'extend' : 'none')}
      />

      <ResizeSandboxDialog
        sandbox={sandbox}
        open={dialog === 'resize'}
        onOpenChange={(next) => setDialog(next ? 'resize' : 'none')}
      />

      <ForkDialog
        sandbox={sandbox}
        open={dialog === 'fork'}
        onOpenChange={(next) => setDialog(next ? 'fork' : 'none')}
      />

      <SnapshotDialog
        sandbox={sandbox}
        open={dialog === 'snapshot'}
        onOpenChange={(next) => setDialog(next ? 'snapshot' : 'none')}
      />

      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={(next) => setDialog(next ? 'delete' : 'none')}
        title={`Delete ${truncateId(sandbox.sandboxId)}?`}
        description="The machine and its writable disk are deleted. Attached volumes remain. Application addresses stay reserved. Traffic to this machine stops."
        confirmLabel="Delete machine"
        busy={remove.isPending}
        onConfirm={() => remove.mutate({ sandboxId: sandbox.sandboxId })}
      />
    </>
  )
}

/**
 * The lifetime is replaced, not added to — `POST /timeout` measures from now, so the
 * dialog says "from now" rather than letting an operator read it as "plus this".
 */
type LifetimeMode = 'set' | 'add' | 'unlimited'

/**
 * Move a sandbox's deadline.
 *
 * The remaining time at the top is live and comes off the shared clock, not a
 * refetch: the deadline is an instant the host already reported, so counting down to
 * it is arithmetic. Two modes because upstream really does have two operations —
 * *set* replaces the lifetime with one measured from now, which is CubeAPI's own
 * primitive, and *add* extends what is left, which it cannot express and this control
 * plane composes. Only the second can be clamped by the deployment ceiling, and when
 * it is, that is said out loud rather than left to be discovered by a sandbox that
 * dies mid-job.
 */
function ExtendDialog({
  sandbox,
  open,
  onOpenChange,
}: {
  sandbox: SandboxDto
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const features = useConsoleFeatures()
  const { limits } = useLimits()
  const allowUnlimited = limits.allowUnlimitedSandboxTimeout !== false
  const hardMax = limits.hardMaxSandboxLifetimeSeconds ?? null
  const maxSeconds =
    hardMax !== null && hardMax > 0
      ? Math.min(limits.maxSandboxTimeoutSeconds, hardMax)
      : limits.maxSandboxTimeoutSeconds
  const currentlyUnlimited = isEffectiveUnlimited(sandbox)
  const defaultSeconds = String(
    Math.min(limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds, maxSeconds),
  )
  const [mode, setMode] = useState<LifetimeMode>(
    allowUnlimited && currentlyUnlimited ? 'unlimited' : 'set',
  )
  const effectiveMode: LifetimeMode =
    (!allowUnlimited && mode === 'unlimited') || (currentlyUnlimited && mode === 'add')
      ? 'set'
      : mode
  const [seconds, setSeconds] = useState(defaultSeconds)
  const [secondsError, setSecondsError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setMode(allowUnlimited && currentlyUnlimited ? 'unlimited' : 'set')
    setSeconds(defaultSeconds)
    setSecondsError(undefined)
  }, [open, sandbox.sandboxId, allowUnlimited, currentlyUnlimited, defaultSeconds])

  const setLifetime = useAction('sandbox.extend', { onSuccess: () => onOpenChange(false) })
  const addLifetime = useAction('sandbox.refresh', {
    onSuccess: (result) => {
      onOpenChange(false)
      if (result.clamped) {
        toast.warning(`Lifetime clamped to ${formatDuration(result.appliedSeconds * 1000)}`, {
          description:
            'The deployment ceiling is lower than what was asked for. This is the lifetime the machine actually has.',
        })
      }
    },
  })
  const busy = setLifetime.isPending || addLifetime.isPending

  return (
    <Dialog open={open} onOpenChange={busy ? undefined : onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Runtime limit</DialogTitle>
          <DialogDescription>
            When the deadline passes the machine is paused or deleted, depending on how it was
            created.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2 rounded-md bg-surface-sunken px-2.5 py-2 text-xs">
          <span className="text-text-muted">Remaining</span>
          <Lifetime sandbox={sandbox} />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Mode</Label>
          <Select
            value={effectiveMode}
            onValueChange={(next) => {
              setMode(next as LifetimeMode)
              setSecondsError(undefined)
            }}
          >
            <SelectTrigger aria-label="How to change the lifetime">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="set">Set a new lifetime, measured from now</SelectItem>
              <SelectItem value="add" disabled={currentlyUnlimited}>Add to what is left</SelectItem>
              <SelectItem value="unlimited" disabled={!allowUnlimited}>
                {allowUnlimited
                  ? 'Unlimited lifetime'
                  : features.billing
                    ? 'Unlimited lifetime (paid plans)'
                    : 'Unlimited lifetime (disabled)'}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        {effectiveMode === 'unlimited' ? (
          <p className="text-xs text-text-muted">No scheduled expiry while funded. Runs until you pause or delete it; balance checks and usage billing still apply.</p>
        ) : <Field
          label={effectiveMode === 'set' ? 'Seconds from now' : 'Seconds to add'}
          error={secondsError}
          hint={
            effectiveMode === 'set'
              ? `Replaces whatever is left. Up to ${formatDuration(maxSeconds * 1000)}${hardMax !== null && hardMax > 0 ? ' (total runtime is capped from machine creation)' : ''}.`
              : `Added to the remainder, and reported back clamped if the ceiling of ${formatDuration(maxSeconds * 1000)} is in the way.`
          }
          required
        >
          {(control) => (
            <Input
              {...control}
              type="number"
              min={1}
              max={maxSeconds}
              value={seconds}
              onChange={(event) => {
                setSeconds(event.target.value)
                setSecondsError(undefined)
              }}
            />
          )}
        </Field>}

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            onClick={() => {
              if (effectiveMode === 'unlimited') {
                setLifetime.mutate({ sandboxId: sandbox.sandboxId, timeoutSeconds: NEVER_TIMEOUT })
                return
              }
              const trimmed = seconds.trim()
              const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
              if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxSeconds) {
                setSecondsError(`Enter a whole number between 1 and ${maxSeconds} seconds.`)
                return
              }
              if (effectiveMode === 'set') {
                setLifetime.mutate({ sandboxId: sandbox.sandboxId, timeoutSeconds: parsed })
              } else {
                addLifetime.mutate({
                  sandboxId: sandbox.sandboxId,
                  extendBySeconds: parsed,
                })
              }
            }}
          >
            {effectiveMode === 'unlimited' ? 'Set unlimited' : effectiveMode === 'set' ? 'Set lifetime' : 'Add time'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The bound the contract puts on a label set, which `forkedFrom` has to fit inside. */
const MAX_LABELS = 32

/**
 * The labels a caller actually set, without the ones the platform stamps.
 *
 * `cube.*` are CubeMaster's own annotations and are re-derived for every read,
 * `X-Caller` is its record of who asked, and `corevelos.*` is this service's
 * namespace. Copying any of them onto a child would be a caller claiming a key it
 * does not own — and would spend the label budget on noise.
 */
function callerLabels(
  metadata: Readonly<Record<string, string>>,
): readonly (readonly [string, string])[] {
  return Object.entries(metadata).filter(
    ([key]) => key !== 'X-Caller' && key !== 'forkedFrom' && !key.startsWith('cube.') && !key.startsWith('corevelos.'),
  )
}

function validateSnapshotName(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > 64) return 'Use 64 characters or fewer.'
  if (/^(tpl-|snap-)/i.test(trimmed)) return 'Snapshot names cannot start with tpl- or snap-.'
  return undefined
}

/**
 * Fork a running sandbox.
 *
 * Not an upstream primitive and the dialog says so, because every surprising part of
 * it follows from how it is built: a snapshot of the parent, then a create from that
 * snapshot. The child is a full VM restore — the parent's memory, its tmpfs, its
 * running processes with their uptime continuing — not a fresh boot with a copied
 * disk. The parent is untouched.
 *
 * Two things are recorded rather than left implicit. The parent goes onto the child
 * as a `forkedFrom` label, because nothing else does: the fork *response* names the
 * parent, but a later read of the child does not, and a fleet of look-alike children
 * with no lineage is unusable. And the intermediate snapshot is reported with its
 * cleanup order, because it is the child's copy-on-write base: upstream refuses to
 * delete it while the child lives, so the order is kill the child, then delete this.
 */
function ForkDialog({
  sandbox,
  open,
  onOpenChange,
}: {
  sandbox: SandboxDto
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const features = useConsoleFeatures()
  const { limits } = useLimits()
  const allowUnlimited = limits.allowUnlimitedSandboxTimeout !== false
  const hardMax = limits.hardMaxSandboxLifetimeSeconds ?? null
  const maxSeconds =
    hardMax !== null && hardMax > 0
      ? Math.min(limits.maxSandboxTimeoutSeconds, hardMax)
      : limits.maxSandboxTimeoutSeconds
  const defaultSeconds = String(
    Math.min(limits.defaultSandboxTimeoutSeconds ?? DEFAULT_LIMITS.defaultSandboxTimeoutSeconds, maxSeconds),
  )
  const [seconds, setSeconds] = useState(defaultSeconds)
  const [unlimited, setUnlimited] = useState(false)
  const effectiveUnlimited = allowUnlimited && unlimited
  const [snapshotName, setSnapshotName] = useState('')
  const [secondsError, setSecondsError] = useState<string | undefined>(undefined)
  const [nameError, setNameError] = useState<string | undefined>(undefined)
  const [child, setChild] = useState<IntentResult<'sandbox.fork'> | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setSeconds(defaultSeconds)
    setUnlimited(false)
    setSnapshotName('')
    setSecondsError(undefined)
    setNameError(undefined)
    setChild(undefined)
  }, [open, sandbox.sandboxId, defaultSeconds])

  const fork = useAction('sandbox.fork', {
    onSuccess: (result) => {
      setChild(result)
      toast.success(`Forked into ${truncateId(result.sandboxId, 12, 4)}`, {
        description: `Snapshot ${truncateId(result.forkedFrom.snapshotId, 12, 4)} is the child's base — delete it only once the child is gone.`,
      })
    },
  })

  const close = () => {
    onOpenChange(false)
    setChild(undefined)
  }

  const inherited = callerLabels(sandbox.metadata)
  const kept = inherited.slice(0, MAX_LABELS - 1)
  const dropped = inherited.length - kept.length
  const running = sandbox.state === 'running'

  return (
    <Dialog open={open} onOpenChange={fork.isPending ? undefined : (next) => (next ? undefined : close())}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Fork machine</DialogTitle>
          <DialogDescription>
            Snapshots this machine and boots a second one from that snapshot. The child comes up with
            this guest&rsquo;s memory and processes as they are now; this machine keeps running.
          </DialogDescription>
        </DialogHeader>

        {child === undefined ? (
          <div className="flex flex-col gap-3">
            {running ? null : (
              <Alert variant="warn" title="A paused machine cannot be forked">
                The fork captures live memory, and a paused guest has none to capture. Resume it
                first. A machine with volumes attached cannot be forked at all: the child would
                inherit the same mounts.
              </Alert>
            )}

            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="unlimited-fork">Unlimited child lifetime</Label>
              <Switch
                id="unlimited-fork"
                checked={effectiveUnlimited}
                disabled={!allowUnlimited}
                onCheckedChange={(checked) => {
                  if (allowUnlimited) setUnlimited(checked)
                }}
              />
            </div>
            <p className="text-xs text-text-faint">
              {allowUnlimited
                ? 'Always-on machines have no scheduled expiry while funded. Usage continues to be billed.'
                : features.billing
                  ? `Unlimited lifetime requires paid credits. Current plan maximum is ${formatDuration(maxSeconds * 1000)}.`
                  : `Unlimited lifetime is disabled by policy (maximum ${formatDuration(maxSeconds * 1000)}).`}
            </p>
            <Field
              label="Child lifetime (seconds)"
              error={secondsError}
              hint={`Deliberately not inherited — the parent's remaining time is an accident of when you forked. Up to ${formatDuration(maxSeconds * 1000)}.`}
              required
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={maxSeconds}
                  disabled={effectiveUnlimited}
                  value={seconds}
                  onChange={(event) => {
                    setSeconds(event.target.value)
                    setSecondsError(undefined)
                  }}
                />
              )}
            </Field>

            <Field
              label="Snapshot name"
              error={nameError}
              hint="Optional. This snapshot outlives the fork and is yours to delete, so a name helps."
            >
              {(control) => (
                <Input
                  {...control}
                  value={snapshotName}
                  placeholder={`fork-${truncateId(sandbox.sandboxId, 8, 0)}`}
                  spellCheck={false}
                  onChange={(event) => {
                    setSnapshotName(event.target.value)
                    setNameError(undefined)
                  }}
                />
              )}
            </Field>

            <p className="text-xs text-text-faint">
              The child is labelled{' '}
              <span className="font-mono">forkedFrom={truncateId(sandbox.sandboxId, 10, 4)}</span>
              {kept.length === 0
                ? ' and carries no other labels.'
                : `, plus this machine's own ${kept.length === 1 ? 'label' : `${kept.length} labels`}.`}
              {dropped > 0
                ? ` ${dropped} label${dropped === 1 ? '' : 's'} will not fit within the ${MAX_LABELS}-label bound and are dropped.`
                : ''}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <Alert variant="warn" title="The snapshot is yours to remove">
              It is the child&rsquo;s copy-on-write base, so upstream refuses to delete it while the
              child is alive. The order is: kill the child, then delete the snapshot.
            </Alert>

            <dl className="flex flex-col gap-1.5 text-xs">
              <ForkRow label="Child" value={child.sandboxId} />
              <ForkRow label="Booted from" value={child.forkedFrom.snapshotId} />
              <ForkRow label="Parent" value={child.forkedFrom.sandboxId} />
            </dl>

            <ConsoleLink
              to="/machines/$sandboxId"
              params={{ sandboxId: child.sandboxId }}
              search={{ tab: 'terminal' }}
              onClick={close}
              className="text-xs text-text-link hover:underline"
            >
              Open the child &rarr;
            </ConsoleLink>
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={fork.isPending} onClick={close}>
            {child === undefined ? 'Cancel' : 'Close'}
          </Button>
          {child === undefined ? (
            <Button
              variant="primary"
              size="sm"
              loading={fork.isPending}
              disabled={!running}
              onClick={() => {
                let nextTimeout: number = NEVER_TIMEOUT
                if (!effectiveUnlimited) {
                  const trimmed = seconds.trim()
                  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
                  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxSeconds) {
                    setSecondsError(`Enter a whole number between 1 and ${maxSeconds} seconds.`)
                    return
                  }
                  nextTimeout = parsed
                }
                const nextNameError = validateSnapshotName(snapshotName)
                if (nextNameError) {
                  setNameError(nextNameError)
                  return
                }
                fork.mutate({
                  sandboxId: sandbox.sandboxId,
                  timeoutSeconds: nextTimeout,
                  snapshotName: snapshotName.trim() === '' ? undefined : snapshotName.trim(),
                  metadata: {
                    ...Object.fromEntries(kept),
                    forkedFrom: sandbox.sandboxId,
                  },
                })
              }}
            >
              Fork machine
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ForkRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2">
      <dt className="w-24 shrink-0 text-text-muted">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1">
        <span className="truncate font-mono text-text-primary">{value}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`Copy ${label.toLowerCase()} id`}
          onClick={() =>
            void copyText(value).then((ok) => {
              if (ok) toast.success(`${label} ID copied`)
              else toast.error('Could not copy', { description: 'The browser refused clipboard access.' })
            })
          }
        >
          <Copy className="size-3.5" aria-hidden />
        </Button>
      </dd>
    </div>
  )
}

/**
 * Snapshotting has no visible effect on this screen, so it is one of the few actions
 * that earns a success toast — with the id, because there is no delete route and an
 * operator reclaiming host storage later needs it.
 */
function SnapshotDialog({
  sandbox,
  open,
  onOpenChange,
}: {
  sandbox: SandboxDto
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [name, setName] = useState('')
  const [mode, setMode] = useState<'full' | 'fs-only'>('full')
  const [nameError, setNameError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setName('')
    setMode('full')
    setNameError(undefined)
  }, [open, sandbox.sandboxId])

  const snapshot = useAction('sandbox.snapshot', {
    onSuccess: (result) => {
      onOpenChange(false)
      setName('')
      toast.success(`Snapshot ${truncateId(result.snapshotId, 12, 4)} created`, {
        description: result.mode === 'fs-only' ? 'Use this snapshot as a template to cold boot a new machine.' : 'Roll back to it from the Snapshots tab of this machine.',
      })
    },
  })

  return (
    <Dialog open={open} onOpenChange={snapshot.isPending ? undefined : onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Take a snapshot</DialogTitle>
          <DialogDescription>
            Capture memory and filesystem for rollback, or filesystem only for a new machine with a cold boot.
          </DialogDescription>
        </DialogHeader>

        <Field label="Contents" hint="Filesystem-only snapshots cannot roll back a running machine.">
          {(control) => (
            <SnapshotContentsSelect
              id={control.id}
              aria-describedby={control['aria-describedby']}
              aria-invalid={control['aria-invalid']}
              value={mode}
              onValueChange={setMode}
              className="h-9 text-sm"
            />
          )}
        </Field>
        <Field label="Name" error={nameError} hint="Optional. A label to recognise it by in the catalogue.">
          {(control) => (
            <Input
              {...control}
              value={name}
              onChange={(event) => {
                setName(event.target.value)
                setNameError(undefined)
              }}
              placeholder="before-upgrade"
              spellCheck={false}
            />
          )}
        </Field>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={snapshot.isPending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            loading={snapshot.isPending}
            onClick={() => {
              const nextNameError = validateSnapshotName(name)
              if (nextNameError) {
                setNameError(nextNameError)
                return
              }
              snapshot.mutate({
                sandboxId: sandbox.sandboxId,
                name: name.trim() === '' ? undefined : name.trim(),
                mode,
              })
            }}
          >
            Take snapshot
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

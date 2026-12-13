import { NEVER_TIMEOUT } from '@corevelos/contract'
import type { SandboxDto, SandboxStateDto } from '@corevelos/contract'
import { CirclePause, CirclePlay, CircleQuestionMark, Clock, LoaderCircle } from 'lucide-react'

import { Badge } from '../../components/ui/badge'
import { Tooltip } from '../../components/ui/tooltip'
import { useClock } from '../../lib/clock'
import { formatAbsolute, formatDuration, msUntil } from '../../lib/format'
import { cn } from '../../lib/utils'

/**
 * A sandbox's state and remaining lifetime.
 *
 * Both carry a glyph as well as a colour: the palette alone cannot be the signal, and
 * `pausing` versus `paused` is exactly the distinction a colour-blind operator would
 * otherwise have to guess at. `pausing` is a real upstream state, not a UI
 * invention — CubeAPI reports it while the memory image is still being written.
 */

const STATE_META: Record<
  SandboxStateDto,
  { label: string; variant: 'running' | 'paused' | 'pausing' | 'unknown'; Icon: typeof CirclePlay; spin?: boolean }
> = {
  running: { label: 'Running', variant: 'running', Icon: CirclePlay },
  paused: { label: 'Paused', variant: 'paused', Icon: CirclePause },
  pausing: { label: 'Pausing', variant: 'pausing', Icon: LoaderCircle, spin: true },
  unknown: { label: 'Status unknown', variant: 'unknown', Icon: CircleQuestionMark },
}

export function StateBadge({ state, className }: { state: string; className?: string }) {
  const meta = STATE_META[state as SandboxStateDto] as
    | (typeof STATE_META)[SandboxStateDto]
    | undefined

  if (meta === undefined) {
    // An unrecognised state is shown as itself rather than mapped to something
    // familiar: a new upstream state must not be silently displayed as "running".
    return (
      <Badge variant="unknown" className={className}>
        <CircleQuestionMark className="size-3 shrink-0" aria-hidden />
        {state}
      </Badge>
    )
  }

  const { label, variant, Icon, spin } = meta
  return (
    <Badge variant={variant} className={className}>
      <Icon className={cn('size-3 shrink-0', spin === true && 'animate-spin')} aria-hidden />
      {label}
    </Badge>
  )
}

/**
 * Parses an optional hard-max wall-clock lifetime metadata stamp (seconds)
 * enforced by the runtime. Used as a defense-in-depth honesty check so a
 * sandbox with a runtime hard deadline never renders as "No expiry".
 */
export function parseHardMaxLifetimeSeconds(
  metadata: Readonly<Record<string, string>> | undefined,
): number | undefined {
  const raw = metadata?.['corevelos.hard_max_lifetime_seconds']
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function effectiveSandboxEndAt(
  sandbox: Pick<SandboxDto, 'timeoutSeconds' | 'endAt' | 'startedAt' | 'metadata'>,
): string | undefined {
  const hardMax = parseHardMaxLifetimeSeconds(sandbox.metadata)
  const startedMs = Date.parse(sandbox.startedAt)
  const hardEndMs = hardMax !== undefined && Number.isFinite(startedMs) ? startedMs + hardMax * 1000 : Number.NaN
  if (sandbox.timeoutSeconds === NEVER_TIMEOUT) {
    return Number.isFinite(hardEndMs) ? new Date(hardEndMs).toISOString() : undefined
  }
  const existingEndMs = sandbox.endAt !== undefined ? Date.parse(sandbox.endAt) : Number.NaN
  if (Number.isFinite(hardEndMs) && (!Number.isFinite(existingEndMs) || existingEndMs > hardEndMs)) {
    return new Date(hardEndMs).toISOString()
  }
  return sandbox.endAt
}

export function isEffectiveUnlimited(
  sandbox: Pick<SandboxDto, 'timeoutSeconds' | 'endAt' | 'startedAt' | 'metadata'>,
): boolean {
  return sandbox.timeoutSeconds === NEVER_TIMEOUT && parseHardMaxLifetimeSeconds(sandbox.metadata) === undefined
}

/**
 * Time left before the MicroVM is reclaimed, counting down live.
 *
 * Unlimited is an explicit lifetime setting. A missing deadline alone is unknown.
 *
 * Split in two because the countdown subscribes to the shared clock and `endAt`
 * appears the moment a lifetime is set on a never-timeout sandbox — a hook after an
 * early return would change the hook order under the operator's cursor.
 */
export function Lifetime({ sandbox, className }: { sandbox: SandboxDto; className?: string }) {
  if (isEffectiveUnlimited(sandbox)) {
    return <Tooltip content="No scheduled expiry. Usage billing and spend caps still apply.">
      <span className={cn('text-text-secondary', className)}>No expiry</span>
    </Tooltip>
  }
  const endAt = effectiveSandboxEndAt(sandbox)
  if (endAt === undefined) {
    return <span className={cn('text-text-faint', className)}>unknown</span>
  }

  return (
    <Countdown
      endAt={endAt}
      autoPause={sandbox.autoPause}
      paused={sandbox.state !== 'running'}
      className={className}
    />
  )
}

function Countdown({
  endAt,
  autoPause,
  paused,
  className,
}: {
  endAt: string
  autoPause?: boolean
  paused: boolean
  className?: string
}) {
  // Subscribed for the re-render, not the value: `msUntil` reads the clock itself.
  useClock()

  const remaining = msUntil(endAt)
  if (remaining === null) {
    return <span className={cn('text-text-faint', className)}>unknown</span>
  }

  // Under two minutes the row is about to disappear, so it is called out. Above
  // that, a countdown is information, not a warning.
  const urgent = remaining <= 120_000
  const expired = remaining <= 0

  // What happens at the deadline is recorded at create time and never reported by
  // CubeAPI, so a sandbox this control plane did not create says so instead of
  // claiming the default.
  const disposition = paused
    ? 'Already paused — whether a paused MicroVM is still on this clock is not something the service reports.'
    : autoPause === undefined
      ? 'What happens then is unknown — this control plane did not create it.'
      : autoPause
        ? 'Then paused, not deleted: the disk and memory image survive.'
        : 'Then deleted, and the guest disk goes with it.'


  return (
    <Tooltip content={`Reclaimed at ${formatAbsolute(endAt)}. ${disposition}`}>
      <span
        className={cn(
          'inline-flex items-center gap-1.5 tabular-nums',
          expired ? 'text-state-error' : urgent ? 'text-state-paused' : 'text-text-secondary',
          className,
        )}
      >
        <Clock className="size-3 shrink-0" aria-hidden />
        {expired ? 'expiring' : formatDuration(remaining)}
      </span>
    </Tooltip>
  )
}

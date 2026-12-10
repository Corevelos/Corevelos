import { Activity } from 'lucide-react'

import { useSandboxQuotaSummary } from '../../lib/api/core-hooks'
import { cn } from '../../lib/utils'
import { useConsoleFeatures } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'

function formatBurnRatePerHour(microsPerHour: number): string {
  const dollars = microsPerHour / 1_000_000
  if (dollars < 0.01) return `$${dollars.toFixed(4)}/hr`
  return `$${dollars.toFixed(2)}/hr`
}

/**
 * Compact live quota + burn-rate pill in the global Console header:
 * `X / Y running · $Z.ZZ/hr` (plus paused count on hover).
 */
export function LiveQuotaHeader() {
  const features = useConsoleFeatures()
  const { data } = useSandboxQuotaSummary()
  if (!data) return null

  const active = data.running + data.pausing
  const showBurn = features.billing && data.burnRateMicrosPerHour > 0

  const tooltip = [
    `${data.running} running${data.pausing ? `, ${data.pausing} pausing` : ''}`,
    `${data.paused}${data.maxPausedMachines ? ` / ${data.maxPausedMachines}` : ''} paused`,
    `${(data.allocatedCpuMilli / 1000).toFixed(1)} vCPU · ${(data.allocatedMemoryMib / 1024).toFixed(1)} GiB RAM`,
    showBurn ? `Estimated burn: ${formatBurnRatePerHour(data.burnRateMicrosPerHour)}` : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <ConsoleLink
      to="/machines"
      title={tooltip}
      className={cn(
        'ml-auto hidden items-center gap-2 rounded-md border border-border-subtle bg-surface-control px-2.5 py-1 text-xs text-text-secondary tabular-nums transition-colors hover:border-border-default hover:bg-secondary-bg-hover hover:text-text-primary sm:inline-flex',
      )}
    >
      <Activity className={cn('size-3.5 shrink-0', active > 0 ? 'text-state-running' : 'text-text-faint')} aria-hidden />
      <span>
        <strong className="font-medium text-text-primary">{active}</strong>
        <span className="text-text-faint"> / {data.maxActiveMachines} running</span>
      </span>
      {data.paused > 0 ? (
        <span className="hidden text-text-muted md:inline">· {data.paused} paused</span>
      ) : null}
      {showBurn ? (
        <span className="border-l border-border-subtle pl-2 font-medium text-text-primary">
          {formatBurnRatePerHour(data.burnRateMicrosPerHour)}
        </span>
      ) : null}
    </ConsoleLink>
  )
}

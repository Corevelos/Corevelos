import type { SandboxActivity } from '@corevelos/contract'

import { controlGroupClassName } from '../../components/ui/control-styles'
import { Skeleton } from '../../components/ui/skeleton'

/** Workspace totals from Cube inventory, never the filtered or paginated rows. */
export function SandboxConcurrency({ activity, pending, stale }: {
  activity: SandboxActivity | undefined
  pending: boolean
  stale: boolean
}) {
  const containerClassName = `${controlGroupClassName} max-w-full overflow-hidden`

  if (activity === undefined) {
    return (
      <div role="status" aria-busy={pending} className={containerClassName}>
        {pending ? (
          <div className="flex min-h-[34px] items-center px-3">
            <Skeleton className="h-4 w-36" />
            <span className="sr-only">Loading running machine counts</span>
          </div>
        ) : <p className="flex min-h-[34px] items-center px-3 text-xs text-text-muted">Running count unavailable</p>}
      </div>
    )
  }

  return (
    <section aria-label="Concurrent machines" className={containerClassName}>
      {activity.organization === undefined ? (
        <p className="flex min-h-[34px] flex-wrap items-baseline gap-x-1.5 px-3 py-1.5">
          <RunningCount count={activity.mine.running} />
        </p>
      ) : (
        <dl className="grid grid-cols-2 divide-x divide-border-subtle">
          <ConcurrencyMetric label="Your machines" count={activity.mine.running} />
          <ConcurrencyMetric label="Organization total" count={activity.organization.running} title="Includes your machines." />
        </dl>
      )}
      {stale ? (
        <p role="status" className="border-t border-border-subtle px-3 py-1 text-xs text-tone-warning" title={`Inventory checked ${new Date(activity.observedAt).toLocaleString()}`}>
          Last known {activity.organization === undefined ? 'count' : 'counts'}
        </p>
      ) : null}
    </section>
  )
}

function ConcurrencyMetric({ label, count, title }: {
  label: string
  count: number
  title?: string
}) {
  return (
    <div className="min-w-0 px-3 py-1" title={title}>
      <dt className="text-[0.75rem] leading-tight font-medium text-text-muted">{label}</dt>
      <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5">
        <RunningCount count={count} />
      </dd>
    </div>
  )
}

function RunningCount({ count }: { count: number }) {
  return (
    <>
      <span className="text-sm leading-5 font-semibold tracking-tight text-text-primary tabular-nums">{count.toLocaleString()}</span>
      {' '}
      <span className="text-xs leading-5 text-text-secondary">{count <= 1 ? 'machine' : 'machines'} running</span>
    </>
  )
}

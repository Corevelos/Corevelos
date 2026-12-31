import type { SandboxNetworkState } from '@corevelos/contract'
import { useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { EgressPolicyDialog } from './egress-policy-dialog'
import { describeError } from '../../lib/api/errors'
import { useNetworkPolicy } from '../../lib/api/core-hooks'

import { InspectRow, InspectSection } from './inspect-layout'

function Destinations({ label, targets }: { label: string; targets: readonly string[] | undefined }) {
  if (!targets?.length) return null
  return (
    <InspectRow label={label}>
      <ul className="flex flex-wrap gap-1.5">
        {targets.map(target => <li key={target} className="max-w-full rounded-md bg-surface-base px-2 py-1 font-mono text-xs break-all">{target}</li>)}
      </ul>
    </InspectRow>
  )
}

/** Compact network policy summary, without claiming an unavailable policy is unrestricted. */
export function NetworkPolicySummary({ state }: { state: SandboxNetworkState }) {
  if (!state.known) return <p className="text-sm text-text-muted">Network settings aren’t available for this machine.</p>
  const policy = state.policy
  const rules = policy?.rules ?? []
  const hasCredentials = rules.some(rule => rule.action.inject?.length)

  return (
    <div className="flex flex-col gap-3">
      <dl className="divide-y divide-border-subtle">
        <InspectRow label="Internet access">
          {policy?.allowInternetAccess === undefined ? 'Template default' : policy.allowInternetAccess ? 'Allowed' : 'Restricted'}
        </InspectRow>
        <InspectRow label="Public traffic">
          {policy?.allowPublicTraffic === undefined ? 'Template default' : policy.allowPublicTraffic ? 'Allowed' : 'Access token required'}
        </InspectRow>
        <Destinations label="Allowed destinations" targets={policy?.allowOut} />
        <Destinations label="Blocked destinations" targets={policy?.denyOut} />
        {rules.length ? (
          <InspectRow label="Request rules">
            <ul className="flex flex-wrap gap-1.5">
              {rules.map(rule => (
                <li
                  key={rule.name}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-surface-base px-2 py-0.5 text-xs ring-1 ring-border-subtle ring-inset"
                >
                  <span className="truncate text-text-secondary">{rule.name}</span>
                  <span className={rule.action.allow ? 'text-state-running' : 'text-state-error'}>
                    {rule.action.allow ? 'Allow' : 'Block'}
                  </span>
                </li>
              ))}
            </ul>
          </InspectRow>
        ) : null}
      </dl>
      {hasCredentials ? <p className="text-xs leading-5 text-text-muted">Injected credential headers are hidden.</p> : null}
    </div>
  )
}

export function EgressPolicy({ sandboxId }: { sandboxId: string }) {
  const query = useNetworkPolicy(sandboxId, { refetchOnWindowFocus: false })
  const [editing, setEditing] = useState(false)
  const state = query.data
  const unavailable = query.isError && state === undefined

  return (
    <InspectSection title="Network" action={unavailable ? (
      <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>Retry</Button>
    ) : (
      <Button variant="secondary" size="sm" disabled={query.isPending && state === undefined} onClick={() => setEditing(true)}>
        Configure network
      </Button>
    )}>
      {unavailable ? (
        <Alert variant="warn" title="Couldn’t load network settings">{describeError(query.error).title}</Alert>
      ) : state !== undefined ? (
        <NetworkPolicySummary state={state} />
      ) : query.isPending ? (
        <div className="space-y-2.5" role="status" aria-label="Loading network settings">
          {[0, 1].map((row) => (
            <div key={row} className="grid gap-1 sm:grid-cols-[8.5rem_minmax(0,1fr)] sm:gap-4">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-24" />
            </div>
          ))}
        </div>
      ) : null}
      <EgressPolicyDialog sandboxId={sandboxId} open={editing} onOpenChange={setEditing} current={state} />
    </InspectSection>
  )
}

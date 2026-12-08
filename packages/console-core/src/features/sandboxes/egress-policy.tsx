import type { EgressRuleView, SandboxNetworkState } from '@corevelos/contract'
import { ChevronDown } from 'lucide-react'
import { useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { toolbarControlClassName } from '../../components/ui/control-styles'
import { Skeleton } from '../../components/ui/skeleton'
import { EgressPolicyDialog } from './egress-policy-dialog'
import { describeError } from '../../lib/api/errors'
import { useNetworkPolicy } from '../../lib/api/core-hooks'
import { formatAbsolute } from '../../lib/format'

import { InspectRow, InspectSection } from './inspect-layout'

function describeMatch(rule: EgressRuleView): string {
  const target = rule.match.host ?? rule.match.sni
  return [
    rule.match.method?.join(', '),
    target,
    rule.match.host && rule.match.sni && rule.match.sni !== rule.match.host ? `TLS hostname ${rule.match.sni}` : undefined,
    rule.match.path,
    rule.match.scheme?.toUpperCase(),
    rule.match.port === undefined ? undefined : `Port ${rule.match.port}`,
  ].filter(Boolean).join(' · ') || 'All requests'
}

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

/** Last saved settings, without claiming an unavailable policy is unrestricted. */
export function NetworkPolicySummary({ state }: { state: SandboxNetworkState }) {
  if (!state.known) return <p className="text-sm text-text-muted">Network settings aren’t available for this machine.</p>
  const policy = state.policy
  const rules = policy?.rules ?? []
  const hasCredentials = rules.some(rule => rule.action.inject?.length)

  return (
    <div className="flex flex-col gap-4">
      <dl className="divide-y divide-border-subtle">
        <InspectRow label="Internet access">
          {policy?.allowInternetAccess === undefined ? 'Template default' : policy.allowInternetAccess ? 'Allowed' : 'Restricted'}
        </InspectRow>
        <InspectRow label="Public access">
          {policy?.allowPublicTraffic === undefined ? 'Template default' : policy.allowPublicTraffic ? 'Allowed without a token' : 'Access token required'}
        </InspectRow>
        <Destinations label="Allowed destinations" targets={policy?.allowOut} />
        <Destinations label="Blocked destinations" targets={policy?.denyOut} />
      </dl>

      {rules.length === 0 && policy?.maskRequestHost === undefined ? null : (
        <details className="group rounded-lg border border-border-default">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-xs font-medium text-text-secondary transition-colors hover:bg-secondary-bg-hover [&::-webkit-details-marker]:hidden">
            <span>Request rules{rules.length ? ` (${rules.length})` : ''}</span>
            <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden />
          </summary>
          <div className="space-y-3 border-t border-border-subtle p-3">
            {policy?.maskRequestHost === undefined ? null : (
              <dl><InspectRow label="Request hostname"><span className="font-mono text-xs break-all">{policy.maskRequestHost}</span></InspectRow></dl>
            )}
            <ul className="space-y-2">
              {rules.map(rule => (
                <li key={rule.name} className="rounded-lg border border-border-default p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium break-all text-text-primary">{rule.name}</span>
                    <Badge variant={rule.action.allow ? 'running' : 'error'}>{rule.action.allow ? 'Allow' : 'Block'}</Badge>
                  </div>
                  <p className="mt-1.5 font-mono text-xs break-all text-text-muted">{describeMatch(rule)}</p>
                  {rule.action.inject?.length ? (
                    <p className="mt-2 text-xs break-words text-text-muted">Credentials attached: {rule.action.inject.map(inject => inject.header).join(', ')}</p>
                  ) : null}
                  {rule.action.audit === 'full' && rule.action.inject?.length ? (
                    <p className="mt-2 text-xs text-tone-warning">Full request logging is enabled. Treat these logs as sensitive.</p>
                  ) : null}
                </li>
              ))}
            </ul>
            {hasCredentials ? <p className="text-xs text-text-muted">Credential values are hidden. Use trusted destinations that don’t echo request headers.</p> : null}
          </div>
        </details>
      )}
      {state.appliedAt === undefined ? null : <p className="text-xs text-text-muted">Last saved {formatAbsolute(state.appliedAt)}</p>}
    </div>
  )
}

export function EgressPolicy({ sandboxId }: { sandboxId: string }) {
  const query = useNetworkPolicy(sandboxId)
  const [editing, setEditing] = useState(false)
  const state = query.data

  return (
    <InspectSection title="Network access" action={query.isError ? (
      <Button variant="ghost" size="xs" className={toolbarControlClassName} onClick={() => void query.refetch()}>Retry</Button>
    ) : (
      <Button variant="ghost" size="xs" className={toolbarControlClassName} disabled={query.isPending} onClick={() => setEditing(true)}>
        {state?.known ? 'Edit settings' : 'Configure'}
      </Button>
    )}>
      {query.isError ? (
        <Alert variant="warn" title="Couldn’t load network settings">{describeError(query.error).title}</Alert>
      ) : query.isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : state === undefined ? null : <NetworkPolicySummary state={state} />}
      <EgressPolicyDialog sandboxId={sandboxId} open={editing} onOpenChange={setEditing} current={state} />
    </InspectSection>
  )
}

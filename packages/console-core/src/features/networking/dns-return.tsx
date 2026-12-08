import { HostedDomainConnectCallbackSchema, HostedDomainConnectResultSchema, HostedServiceSchema } from '@corevelos/contract'
import { useMutation } from '@tanstack/react-query'
import { ConsoleLink, useConsoleNavigate } from '../../runtime/console-link'
import { useEffect, useRef } from 'react'
import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Spinner } from '../../components/ui/spinner'
import { apiRequest } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import type { FleetSearch } from '../../lib/core-url-state'
import { hostingPath } from './api'

export function DnsReturn({ search }: { search: FleetSearch }) {
  const navigate = useConsoleNavigate()
  const started = useRef(false)
  const completed = useRef<{ id: string, hostname?: string, declined?: boolean }>(undefined)
  const finish = useMutation({
    mutationFn: async () => {
      if (!completed.current && search.stateToken) {
        const callback = HostedDomainConnectCallbackSchema.parse({
          state: search.stateToken,
          code: search.oauthError ? undefined : search.code,
        })
        const result = await apiRequest(HostedDomainConnectResultSchema, {
          method: 'POST', path: '/hosting/dns-connect/callback', body: callback, signal: AbortSignal.timeout(40_000),
        })
        completed.current = { id: result.serviceId, hostname: result.hostname, declined: result.status === 'cancelled' }
        // Scrub the single-use code and state before the additional service request.
        await navigate({ to: '/machines', search: { dnsService: result.serviceId, dnsHostname: result.hostname,
          dnsDeclined: completed.current.declined || undefined }, replace: true })
      }
      const result = completed.current ?? (search.dnsService
        ? { id: search.dnsService, hostname: search.dnsHostname, declined: search.dnsDeclined }
        : undefined)
      if (!result) return
      const app = await apiRequest(HostedServiceSchema, { path: `${hostingPath}/${result.id}` })
      await navigate({ to: '/machines', search: { project: app.projectId, service: app.id, section: 'access',
        dnsHostname: result.hostname, dnsDeclined: result.declined || undefined }, replace: true })
    },
  })
  const complete = finish.mutate
  useEffect(() => { if (!started.current) { started.current = true; complete() } }, [complete])
  return (
    <PageShell>
      <PageHeader><div><h1>Domain setup</h1></div></PageHeader>
      <PageBody contentClassName="max-w-3xl">
        {finish.error ? <Alert variant="danger" title="Could not finish domain setup">
          {describeError(finish.error).hint ?? describeError(finish.error).title}
          <div className="mt-3 flex gap-2">
            <Button size="sm" onClick={() => finish.mutate()}>Retry</Button>
            <Button asChild size="sm" variant="ghost"><ConsoleLink to="/machines" hash="applications">All applications</ConsoleLink></Button>
          </div>
        </Alert> : <Spinner label="Finishing domain setup" />}
      </PageBody>
    </PageShell>
  )
}

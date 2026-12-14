import {
  HostedDomainConnectSchema,
  HostedDomainSchema,
  HostedHostnameSchema,
  type HostedDomain,
} from '@corevelos/contract'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Globe, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { hostingKeys, hostingPath } from './api'
import { QuietStatus } from './status-dot'

export function DomainsPanel({
  serviceId,
  returnedDomain,
  dnsDeclined,
}: {
  serviceId: string
  returnedDomain?: string
  dnsDeclined?: boolean
}) {
  const client = useQueryClient()
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  const path = `${hostingPath}/${serviceId}/domains`
  const key = [...hostingKeys.domains(serviceId), userId, organizationId, role]
  const [hostname, setHostname] = useState('')
  const [validation, setValidation] = useState<string>()
  const [instructions, setInstructions] = useState<HostedDomain>()
  const [manualDomain, setManualDomain] = useState<string>()
  const [removing, setRemoving] = useState<string>()
  const domains = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiRequest(z.array(HostedDomainSchema), { path, signal }),
  })
  const returnDomain = domains.data?.find((domain) => domain.hostname === returnedDomain)
  const returned = useQuery({
    queryKey: [...key, 'authorization', returnedDomain],
    enabled: returnDomain?.status === 'pending' && !dnsDeclined,
    queryFn: ({ signal }) =>
      apiRequest(HostedDomainSchema, {
        method: 'POST',
        path: `${path}/${encodeURIComponent(returnedDomain!)}/check`,
        signal,
      }),
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      query.state.status === 'success' &&
      query.state.data?.status === 'pending' &&
      query.state.dataUpdateCount < 20
        ? 6_000
        : false,
  })
  useEffect(() => {
    if (returned.data?.status === 'active')
      void client.invalidateQueries({ queryKey: hostingKeys.domains(serviceId) })
  }, [client, serviceId, returned.data?.status])
  const change = useMutation({
    mutationFn: async ({ kind, value }: { kind: 'add' | 'check' | 'remove'; value: string }) => {
      const normalized = HostedHostnameSchema.parse(value)
      const domainPath = `${path}/${encodeURIComponent(normalized)}`
      if (kind === 'remove') {
        await apiRequestVoid({ method: 'DELETE', path: domainPath })
        if (instructions?.hostname === normalized) setInstructions(undefined)
        if (manualDomain === normalized) setManualDomain(undefined)
        setRemoving(undefined)
      } else {
        const domain = await apiRequest(
          HostedDomainSchema,
          kind === 'add'
            ? { method: 'PUT', path: domainPath }
            : { method: 'POST', path: `${domainPath}/check` },
        )
        setInstructions(domain)
        if (kind === 'add') setHostname('')
      }
    },
    onSettled: () => void client.invalidateQueries({ queryKey: hostingKeys.domains(serviceId) }),
  })
  const connect = useMutation({
    mutationFn: (value: string) =>
      apiRequest(HostedDomainConnectSchema, {
        method: 'POST',
        path: `${path}/${encodeURIComponent(value)}/dns-connect`,
      }),
    onSuccess: ({ url }, value) => {
      if (url) window.location.assign(url)
      else {
        setManualDomain(value)
        change.mutate({ kind: 'check', value })
      }
    },
  })
  const currentInstructions =
    returned.data?.hostname === instructions?.hostname && returned.data?.status === 'active'
      ? undefined
      : (instructions ?? returned.data)
  const busy = change.isPending || connect.isPending
  const error = change.error ?? domains.error ?? connect.error ?? returned.error

  return (
    <section aria-label="Custom domains" className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
            <Globe className="size-3.5 text-text-muted" aria-hidden />
            Custom domains
          </h3>
          <p className="mt-0.5 text-xs text-text-muted">
            HTTPS activates automatically after DNS verification.
          </p>
        </div>
      </div>

      <div className="divide-y divide-border-subtle">
        <form
          className="p-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (busy) return
            const parsed = HostedHostnameSchema.safeParse(hostname)
            if (!parsed.success) {
              setValidation('Enter a hostname such as api.example.com, without https:// or a path.')
            } else {
              setValidation(undefined)
              change.mutate({ kind: 'add', value: parsed.data })
            }
          }}
        >
          <Field label="Domain name" error={validation} required>
            {(control) => (
              <div className="flex flex-wrap items-center gap-2.5">
                <Input
                  {...control}
                  value={hostname}
                  onChange={(event) => setHostname(event.target.value)}
                  placeholder="api.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  className="min-w-0 flex-1"
                />
                <Button type="submit" variant="primary" size="sm" disabled={busy}>
                  Add domain
                </Button>
              </div>
            )}
          </Field>
        </form>

        {domains.isPending ? (
          <div className="p-4">
            <Skeleton className="h-12 w-full" />
          </div>
        ) : domains.data?.length === 0 ? (
          <p className="px-4 py-3 text-xs text-text-muted">
            No custom domains attached yet. Your generated HTTPS endpoint remains active.
          </p>
        ) : domains.data?.length ? (
          <div className="divide-y divide-border-subtle">
            {domains.data.map((listed) => {
              const domain =
                listed.hostname === returned.data?.hostname && returned.data.status === 'active'
                  ? returned.data
                  : listed
              return (
                <div key={domain.hostname} className="flex flex-wrap items-center gap-2.5 px-4 py-2.5">
                  <span className="min-w-0 flex-1 break-all font-mono text-sm text-text-primary">
                    {domain.hostname}
                  </span>
                  <QuietStatus
                    tone={
                      domain.status === 'active'
                        ? 'running'
                        : domain.status === 'removing'
                          ? 'paused'
                          : 'outline'
                    }
                  >
                    {domain.status === 'active'
                      ? 'HTTPS active'
                      : domain.status === 'removing'
                        ? 'Removing'
                        : 'Awaiting DNS'}
                  </QuietStatus>
                  {domain.status === 'pending' &&
                  domain.dnsConnectAvailable &&
                  manualDomain !== domain.hostname ? (
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => connect.mutate(domain.hostname)}
                    >
                      Connect Cloudflare
                    </Button>
                  ) : null}
                  {domain.status === 'pending' ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => change.mutate({ kind: 'check', value: domain.hostname })}
                    >
                      Check DNS
                    </Button>
                  ) : null}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy}
                    title={domain.status === 'removing' ? 'Retry removing domain' : undefined}
                    aria-label={`Remove domain ${domain.hostname}`}
                    onClick={() => setRemoving(domain.hostname)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              )
            })}
          </div>
        ) : null}

        {removing ? (
          <div className="p-4">
            <Alert variant="warn" title={`Remove ${removing}?`}>
              <p>
                Traffic to this domain will stop reaching this service. Your generated address stays available.
              </p>
              <div className="mt-3 flex gap-2">
                <Button
                  size="xs"
                  variant="danger"
                  disabled={busy}
                  onClick={() => change.mutate({ kind: 'remove', value: removing })}
                >
                  Remove domain
                </Button>
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => setRemoving(undefined)}>
                  Cancel
                </Button>
              </div>
            </Alert>
          </div>
        ) : null}

        {returnDomain && dnsDeclined ? (
          <div className="p-4">
            <Alert variant="neutral">
              DNS authorization did not complete. Retry automatic setup or add the records manually.
            </Alert>
          </div>
        ) : null}
        {returned.isFetching ? (
          <p role="status" className="px-4 py-2.5 text-xs text-text-muted">
            Checking DNS and HTTPS certificate…
          </p>
        ) : null}
        {manualDomain ? (
          <p className="px-4 py-2.5 text-xs text-text-muted">
            Automatic setup is unavailable for {manualDomain}. Use the DNS records below.
          </p>
        ) : null}

        {currentInstructions?.status === 'pending' ? (
          <div className="space-y-3 p-4">
            <div>
              <h4 className="text-xs font-medium text-text-primary">
                DNS records for {currentInstructions.hostname}
              </h4>
              <p className="mt-0.5 text-xs text-text-muted">
                Add these at your DNS provider using DNS-only mode for CNAME records (or CNAME flattening / ALIAS for apex domains), then check DNS above.
              </p>
            </div>
            <TableContainer className="bg-surface-sunken">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Type</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Value</TableHead>
                    <TableHead>
                      <span className="sr-only">Copy</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[
                    ...currentInstructions.validation,
                    {
                      type: 'CNAME',
                      name: currentInstructions.hostname,
                      value: currentInstructions.cnameTarget,
                    },
                  ].map((record) => (
                    <TableRow key={`${record.type}:${record.name}:${record.value}`}>
                      <TableCell className="text-xs text-text-muted">{record.type}</TableCell>
                      <TableCell className="max-w-64 break-all font-mono text-xs text-text-secondary">
                        <span className="inline-flex items-start gap-1">
                          {record.name}
                          <CopyButton value={record.name} label="Copy DNS record name" />
                        </span>
                      </TableCell>
                      <TableCell className="max-w-64 break-all font-mono text-xs text-text-primary">
                        {record.value}
                      </TableCell>
                      <TableCell>
                        <CopyButton value={record.value} label="Copy DNS record value" />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </div>
        ) : null}

        {error ? (
          <div className="p-4">
            <Alert variant="danger" title={describeError(error).title}>
              {describeError(error).hint}
            </Alert>
          </div>
        ) : null}
      </div>
    </section>
  )
}

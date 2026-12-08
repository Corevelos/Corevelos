import type { HostedService } from '@corevelos/contract'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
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
import { Field } from '../../components/ui/field'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError } from '../../lib/api/errors'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { machineDisplayName } from '../../lib/hosting'
import { bindHostedService, hostingKeys } from './api'

export const networkSelectClass =
  'h-10 w-full rounded-md border border-border-subtle bg-surface-control px-3 text-sm text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-primary'

export function ConnectMachineDialog({
  service,
  onClose,
  onConnected,
}: {
  service: HostedService
  onClose: () => void
  onConnected: (credential?: Awaited<ReturnType<typeof bindHostedService>>) => void
}) {
  const client = useQueryClient()
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  const [sandboxId, setSandboxId] = useState('')
  const [manual, setManual] = useState(false)
  const machines = useInfiniteQuery({
    queryKey: ['hosting-running-machines', service.projectId, userId, organizationId, role],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.listSandboxes(
        { projectId: service.projectId, state: 'running', limit: 100, nextToken: pageParam },
        signal,
      ),
    getNextPageParam: (page) => page.nextToken,
    retry: false,
  })
  const choices = [
    ...new Map(
      (machines.data?.pages.flatMap((page) => page.sandboxes) ?? []).map((item) => [
        item.sandboxId,
        item,
      ]),
    ).values(),
  ]
  const connect = useMutation({
    mutationFn: () => bindHostedService(service.id, sandboxId, !manual),
    onSuccess: (credential) => {
      void client.invalidateQueries({ queryKey: hostingKeys.all })
      onConnected(manual ? credential : undefined)
    },
  })

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !connect.isPending) onClose()
      }}
    >
      <DialogContent showClose={!connect.isPending}>
        <DialogHeader>
          <DialogTitle>
            {service.sandboxId ? 'Replace connected machine' : 'Connect a machine'}
          </DialogTitle>
          <DialogDescription>
            Route {service.name} to an app listening on port {service.port}.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (sandboxId && !connect.isPending) connect.mutate()
          }}
        >
          <Field
            label="Running machine"
            required
            hint="Only machines in this application’s project can be connected."
          >
            {(control) => (
              <select
                {...control}
                className={networkSelectClass}
                value={sandboxId}
                disabled={connect.isPending}
                onChange={(event) => setSandboxId(event.target.value)}
              >
                <option value="">
                  {machines.isPending ? 'Loading machines…' : 'Choose a machine'}
                </option>
                {choices.map((item) => (
                  <option key={item.sandboxId} value={item.sandboxId}>
                    {machineDisplayName(item)}
                    {item.metadata.name?.trim() ? ` · ${item.sandboxId}` : ''}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {machines.error ? (
            <Alert variant="danger" title="Could not load running machines">
              {describeError(machines.error).hint}{' '}
              <Button size="xs" onClick={() => void machines.refetch()}>
                Retry
              </Button>
            </Alert>
          ) : null}
          {machines.hasNextPage ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={machines.isFetchingNextPage}
              onClick={() => void machines.fetchNextPage()}
            >
              {machines.isFetchingNextPage ? 'Loading…' : 'Load more machines'}
            </Button>
          ) : null}
          {!machines.isPending && !machines.isError && choices.length === 0 ? (
            <p className="text-sm text-text-muted">
              Start or resume a machine in this project, then refresh the list.
            </p>
          ) : null}
          <div className="rounded-lg border border-border-subtle bg-secondary-bg p-3 text-xs leading-5 text-text-secondary">
            <p className="font-medium text-text-primary">Before you connect</p>
            <p>
              Start your app on port {service.port}. Automatic setup requires Python 3.11 or newer
              and outbound access to the hosting gateway.
            </p>
            {service.sandboxId ? (
              <p className="mt-2">
                The address stays the same. Traffic switches when the replacement connects; existing
                request streams close.
              </p>
            ) : null}
          </div>
          <details className="text-xs text-text-muted">
            <summary className="cursor-pointer py-1">Advanced setup</summary>
            <label className="mt-2 flex items-start gap-2 leading-5">
              <input
                type="checkbox"
                checked={manual}
                disabled={connect.isPending}
                onChange={(event) => setManual(event.target.checked)}
                className="mt-1"
              />
              Install the publisher connector manually. Download its config after reserving the
              connection.
            </label>
          </details>
          {connect.error ? (
            <Alert variant="danger" title={describeError(connect.error).title}>
              {describeError(connect.error).hint}
            </Alert>
          ) : null}
          <DialogFooter>
            <Button variant="ghost" disabled={connect.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!sandboxId}
              loading={connect.isPending}
            >
              {manual ? 'Prepare connection' : 'Connect machine'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { hostingPath } from './api'

const registries = z.array(z.object({ registry: z.string(), updatedAt: z.iso.datetime() }))

export function RegistrySettings({
  serviceId,
  buildRegistry,
  buildRegistryManaged,
}: {
  serviceId: string
  buildRegistry?: string
  buildRegistryManaged?: boolean
}) {
  const client = useQueryClient()
  const path = `${hostingPath}/${serviceId}/registries`
  const user = useConsoleSessionStore((state) => state.userId ?? undefined)
  const organization = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role ?? undefined)
  const queryKey = ['application-registries', serviceId, user, organization, role]
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiRequest(registries, { path, signal }),
    retry: false,
  })
  const [registry, setRegistry] = useState(buildRegistry ?? '')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const save = useMutation({
    mutationFn: () =>
      apiRequestVoid({
        method: 'PUT',
        path: `${path}/${encodeURIComponent(registry.trim().toLowerCase())}`,
        body: { username: username.trim(), password },
      }),
    onSuccess: () => {
      setUsername('')
      setPassword('')
      void client.invalidateQueries({ queryKey })
    },
  })
  const remove = useMutation({
    mutationFn: (name: string) =>
      apiRequestVoid({ method: 'DELETE', path: `${path}/${encodeURIComponent(name)}` }),
    onSuccess: () => void client.invalidateQueries({ queryKey }),
  })
  const [removing, setRemoving] = useState<string>()

  return (
    <section aria-label="Registry credentials" className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
      <div className="border-b border-border-subtle px-4 py-2.5">
        <h3 className="text-sm font-medium text-text-primary">Registry credentials</h3>
        <p className="mt-0.5 text-xs text-text-muted">
          {buildRegistryManaged
            ? 'Platform build storage is managed automatically. Add credentials only for private external Docker images.'
            : 'Credentials for private Docker images and GitHub builds.'}
        </p>
      </div>

      <div className="divide-y divide-border-subtle">
        {query.isPending || query.error || save.error || remove.error || save.isSuccess ? (
          <div className="space-y-2 px-4 py-3">
            {query.isPending ? <Skeleton className="h-9 w-full" aria-label="Loading registries" /> : null}
            {query.error || save.error || remove.error ? (
              <Alert variant="danger">
                {describeError(query.error ?? save.error ?? remove.error).title}
              </Alert>
            ) : null}
            {save.isSuccess ? (
              <p role="status" className="text-xs text-text-muted">
                Credentials saved.
              </p>
            ) : null}
          </div>
        ) : null}

        {query.data?.length ? (
          <ul className="divide-y divide-border-subtle">
            {query.data.map((item) => (
              <li
                key={item.registry}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
              >
                <code className="break-all text-xs font-medium text-text-primary">{item.registry}</code>
                {removing === item.registry ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-text-muted">Future pulls and builds may fail.</span>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={remove.isPending}
                      onClick={() => setRemoving(undefined)}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="xs"
                      variant="danger"
                      loading={remove.isPending}
                      onClick={() =>
                        remove.mutate(item.registry, { onSuccess: () => setRemoving(undefined) })
                      }
                    >
                      Remove credentials
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      remove.reset()
                      setRemoving(item.registry)
                    }}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : null}

        <form
          className="space-y-3 p-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!save.isPending) save.mutate()
          }}
        >
          <fieldset className="grid gap-3.5 sm:grid-cols-3" disabled={save.isPending}>
            <Field label="Registry hostname" required>
              {(control) => (
                <Input
                  {...control}
                  placeholder="ghcr.io"
                  value={registry}
                  onChange={(event) => {
                    setRegistry(event.target.value)
                    save.reset()
                  }}
                />
              )}
            </Field>
            <Field label="Username" required>
              {(control) => (
                <Input
                  {...control}
                  autoComplete="off"
                  value={username}
                  onChange={(event) => {
                    setUsername(event.target.value)
                    save.reset()
                  }}
                />
              )}
            </Field>
            <Field label="Password or token" required>
              {(control) => (
                <Input
                  {...control}
                  autoComplete="new-password"
                  type="password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value)
                    save.reset()
                  }}
                />
              )}
            </Field>
          </fieldset>
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            loading={save.isPending}
            disabled={!registry.trim() || !username.trim() || !password}
          >
            Save credentials
          </Button>
        </form>
      </div>
    </section>
  )
}

import { CreateHostedServiceSchema, type CreateHostedService, type HostedService, type SandboxDetailDto } from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { describeError } from '../../lib/api/errors'
import { markCurrentUserGraduated } from '../onboarding/onboarding-state'
import { SERVICE_ACCESS, suggestedServiceName } from '../../lib/hosting'
import { bindHostedService, createHostedService, hostingKeys } from './api'
import { networkSelectClass } from './service-dialogs'

type AccessMode = 'https' | 'private' | 'tcp'

export function ExistingAppAccess({ machine, projectId, publicTcpAvailable, onDone, onCancel }: {
  machine: SandboxDetailDto
  projectId: string
  publicTcpAvailable: boolean
  onDone: (app: HostedService) => void
  onCancel: () => void
}) {
  const client = useQueryClient()
  const [name, setName] = useState(() =>
    suggestedServiceName(machine.metadata.name ?? '') || suggestedServiceName(machine.sandboxId))
  const [port, setPort] = useState('')
  const [mode, setMode] = useState<AccessMode>('https')
  const [manual, setManual] = useState(false)
  const [reserved, setReserved] = useState<HostedService>()
  const [errors, setErrors] = useState<{ name?: string; port?: string }>({})
  const setup = useMutation({
    mutationFn: async ({ body, manualSetup }: { body: CreateHostedService; manualSetup: boolean }) => {
      const app = reserved ?? await createHostedService(body, true)
      setReserved(app)
      markCurrentUserGraduated()
      if (!manualSetup) await bindHostedService(app.id, machine.sandboxId, true, true)
      return app
    },
    onSuccess: (app) => {
      markCurrentUserGraduated()
      void client.invalidateQueries({ queryKey: queryKeys.onboarding.root })
      onDone(app)
    },
    onSettled: () => void client.invalidateQueries({ queryKey: hostingKeys.all }),
  })

  const failure = setup.error ? describeError(setup.error) : undefined

  return (
    <form className="mt-4 space-y-4 rounded-lg border border-border-default bg-transparent p-4"
      onSubmit={event => {
        event.preventDefault()
        if (setup.isPending || machine.state !== 'running') return
        const result = CreateHostedServiceSchema.safeParse({
          projectId, name: name.trim(), mode, port: Number(port),
        })
        if (!result.success) {
          setErrors({
            name: result.error.issues.some(issue => issue.path[0] === 'name')
              ? 'Use 1–32 lowercase letters, numbers or hyphens. Begin and end with a letter or number.' : undefined,
            port: result.error.issues.some(issue => issue.path[0] === 'port') ? 'Enter a port from 1 to 65535.' : undefined,
          })
          return
        }
        setErrors({})
        setup.mutate({ body: result.data, manualSetup: manual })
      }}>
      <div>
        <h4 className="text-sm font-medium text-text-primary">Set up access for a running app</h4>
        <p className="mt-1 text-xs leading-5 text-text-muted">Start your app on this machine and enter the port it listens on. Web apps get a public HTTPS URL by default.</p>
      </div>
      <fieldset disabled={setup.isPending || Boolean(reserved)} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Application name" required error={errors.name}>
            {control => <Input {...control} value={name} maxLength={32}
              onChange={event => setName(event.target.value)} autoComplete="off" spellCheck={false} />}
          </Field>
          <Field label="App port" required error={errors.port}>
            {control => <Input {...control} value={port} type="number" min={1} max={65535} placeholder="e.g. 3000"
              onChange={event => setPort(event.target.value)} />}
          </Field>
        </div>
        <details>
          <summary className="w-fit cursor-pointer text-xs font-medium text-text-secondary">Advanced connection options</summary>
          <div className="mt-3 max-w-md space-y-3">
            <Field label="Who can connect?" hint={SERVICE_ACCESS[mode].description}>
              {control => <select {...control} className={networkSelectClass} value={mode}
                onChange={event => setMode(event.target.value as AccessMode)}>
                <option value="https">Anyone with the web URL (HTTPS)</option>
                <option value="private">Authenticated clients only (private TCP)</option>
                {publicTcpAvailable ? <option value="tcp">Anyone with the address (public TCP)</option> : null}
              </select>}
            </Field>
            <label className="flex items-start gap-2 text-xs leading-5 text-text-secondary">
              <input type="checkbox" checked={manual} onChange={event => setManual(event.target.checked)} className="mt-1" />
              Configure the connector manually. Automatic setup requires Python 3.11 or newer and outbound access from this machine.
            </label>
          </div>
        </details>
      </fieldset>
      {failure ? (
        <Alert variant="danger" title={reserved ? 'Access saved. Machine connection failed.' : 'Could not set up access'}>
          <p>{failure.hint ?? failure.title}</p>
          {reserved ? <p className="mt-1">Retry here or open access settings to manage the connection.</p> : null}
        </Alert>
      ) : null}
      {machine.state !== 'running' ? <p role="status" className="text-xs text-text-muted">Resume the machine to continue.</p> : null}
      <div className="flex flex-wrap justify-end gap-2">
        {reserved ? (
          <Button type="button" variant="ghost" size="sm" disabled={setup.isPending} onClick={() => onDone(reserved)}>Open access settings</Button>
        ) : (
          <Button type="button" variant="ghost" size="sm" disabled={setup.isPending} onClick={onCancel}>Cancel</Button>
        )}
        <Button type="submit" size="sm" variant="primary" loading={setup.isPending} disabled={machine.state !== 'running'}>
          {reserved ? 'Retry connection' : manual ? 'Save and open access settings' : mode === 'https' ? 'Create public URL' : 'Set up connection'}
        </Button>
      </div>
    </form>
  )
}

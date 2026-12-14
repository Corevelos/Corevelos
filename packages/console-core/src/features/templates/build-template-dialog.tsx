import { useActiveProject, useCurrentWorkspaceId } from '../workspace/workspace-state'
import { DockerTemplateDialog } from './docker-template-dialog'
import { useEffect, useState } from 'react'

import { CreateTemplateFromSandboxBodySchema, CreateTemplateBodySchema, type TemplateBuildJob } from '@corevelos/contract'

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
import { Input, Textarea } from '../../components/ui/input'
import { Separator } from '../../components/ui/separator'
import { Switch } from '../../components/ui/switch'
import { useTemplateBuildCapabilities } from '../../lib/api/core-hooks'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { parseKeyValues, parseLines, parsePorts } from '../../lib/key-values'

/**
 * The build form.
 *
 * This is not a Dockerfile pipeline and the form does not pretend to be one: CubeMaster
 * pulls an OCI image, unpacks it to a rootfs, boots it once and snapshots the result. So
 * the fields are a container spec, and the two ways a build succeeds while producing a
 * template nobody can use are stated on the form instead of discovered later:
 *
 * - an image with no guest agent boots and then answers nothing, because every route in
 *   this API talks to envd inside the guest;
 * - `env` here reaches the image's init process only. envd starts each command with its
 *   own minimal environment, so a variable a command must read belongs on the sandbox or
 *   on the command, not on the template.
 *
 * Egress rules are deliberately absent: a template-wide allow/deny list is the same
 * policy the sandbox route owns, and one place to set it is worth more than two.
 */

/** Empty means "let CubeMaster decide", which is not the same as zero. */
function optionalNumber(text: string): number | undefined {
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : Number(trimmed)
}

function optionalText(text: string): string | undefined {
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

export function BuildTemplateDialog(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onStarted: (job: TemplateBuildJob) => void
}) {
  const [existing, setExisting] = useState(false)
  const workspace = useCurrentWorkspaceId(), project = useActiveProject()
  if (!existing) return <DockerTemplateDialog key={`${workspace}:${project.activeProjectId}`} {...props} onCaptureInstead={() => setExisting(true)} />
  return <ExistingTemplateDialog {...props} onOpenChange={value => { props.onOpenChange(value); if (!value) setExisting(false) }} />
}

function ExistingTemplateDialog({
  open,
  onOpenChange,
  onStarted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onStarted: (job: TemplateBuildJob) => void
}) {
  const capabilities = useTemplateBuildCapabilities(open)
  const capture = useAction('template.capture')
  const [sandboxId, setSandboxId] = useState('')
  const [prepared, setPrepared] = useState(false)
  const [captureKey, setCaptureKey] = useState(() => crypto.randomUUID())
  const active = useActiveProject()
  const [image, setImage] = useState('')
  const [name, setName] = useState('')

  useEffect(() => {
    setCaptureKey(crypto.randomUUID())
  }, [sandboxId, name])
  const [cpu, setCpu] = useState('')
  const [memory, setMemory] = useState('')
  const [maxCpu, setMaxCpu] = useState('')
  const [maxMemory, setMaxMemory] = useState('')
  const [layer, setLayer] = useState('1G')
  const [envText, setEnvText] = useState('')
  const [commandText, setCommandText] = useState('')
  const [argsText, setArgsText] = useState('')
  const [portsText, setPortsText] = useState('')
  const [probePort, setProbePort] = useState('')
  const [probePath, setProbePath] = useState('')
  const [internet, setInternet] = useState(true)
  const [registryUsername, setRegistryUsername] = useState('')
  const [registryPassword, setRegistryPassword] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})

  const create = useAction('template.create')

  const submit = (event: React.FormEvent) => {
    event.preventDefault()

    const env = parseKeyValues(envText)
    const ports = parsePorts(portsText)
    const fieldErrors: Record<string, string> = {}
    if (env.error !== undefined) fieldErrors.env = env.error
    if (ports.error !== undefined) fieldErrors.exposedPorts = ports.error

    const command = parseLines(commandText)
    const args = parseLines(argsText)

    const body = {
      projectId: active.activeProjectId ?? undefined,
      image: image.trim(),
      name: optionalText(name),
      cpu: optionalNumber(cpu),
      memory: optionalNumber(memory),
      maxCpu: optionalNumber(maxCpu),
      maxMemory: optionalNumber(maxMemory),
      writableLayerSize: layer.trim(),
      env: env.values,
      command: command.length === 0 ? undefined : command,
      args: args.length === 0 ? undefined : args,
      exposedPorts: ports.ports,
      probePort: optionalNumber(probePort),
      probePath: optionalText(probePath),
      allowInternetAccess: internet,
      registryUsername: optionalText(registryUsername),
      registryPassword: optionalText(registryPassword),
    }

    // The contract is the authority on every bound here, including the two cross-field
    // rules CubeMaster only enforces after the pull has already been paid for.
    const parsed = CreateTemplateBodySchema.safeParse(body)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
    }

    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0 || !parsed.success) return

    create.mutate(parsed.data, {
      onSuccess: (job) => {
        onStarted(job)
        onOpenChange(false)
      },
    })
  }

  if (capabilities.data?.ociImport !== true) return (
    <Dialog open={open} onOpenChange={(next) => { if (!capture.isPending) onOpenChange(next) }}>
      <DialogContent className="sm:max-w-xl">
        <form onSubmit={(event) => {
          event.preventDefault()
          const parsed = CreateTemplateFromSandboxBodySchema.safeParse({ sandboxId: sandboxId.trim(), name: optionalText(name), prepared })
          if (!parsed.success) { setErrors({ capture: parsed.error.issues[0]?.message ?? 'Check the build machine and preparation confirmation.' }); return }
          setErrors({})
          capture.mutate({ body: parsed.data, idempotencyKey: captureKey }, { onSuccess: job => {
            setCaptureKey(crypto.randomUUID()); onStarted(job); onOpenChange(false)
          } })
        }}>
          <DialogHeader>
            <DialogTitle>Capture a build machine</DialogTitle>
            <DialogDescription>Prepare your tools in a funded disposable machine, then save a private template.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-5 py-4">
            {capabilities.isPending ? <p>Checking template build availability…</p> : capabilities.isError ? <Alert variant="warn" title="Template builds unavailable">Could not check build availability. Close and reopen this dialog to retry.</Alert> : !capabilities.data?.sandboxCapture ? <Alert variant="warn" title="Template capture unavailable">This deployment has not enabled machine template capture. Published templates remain available.</Alert> : <>
              <p className="text-sm text-text-secondary">Create a separate machine with metadata <code>corevelos.templateBuild=true</code>. Install and verify your tools, remove credentials and customer data, stop background work, and sync files. Keep it running until the build is ready. Capturing reserves storage from your workspace pool.</p>
              <Field label="Build machine ID" required>{control => <Input {...control} value={sandboxId} onChange={event => setSandboxId(event.target.value)} />}</Field>
              <Field label="Template name">{control => <Input {...control} value={name} onChange={event => setName(event.target.value)} />}</Field>
              <label className="flex items-start gap-3 text-sm"><input type="checkbox" checked={prepared} onChange={event => setPrepared(event.target.checked)} />I completed preparation and understand this saves disk and memory.</label>
              {errors.capture ? <p role="alert" className="text-sm text-text-secondary">{errors.capture}</p> : null}
            </>}
          </div>
          <DialogFooter><Button type="button" variant="ghost" disabled={capture.isPending} onClick={() => onOpenChange(false)}>Cancel</Button><Button type="submit" disabled={!capabilities.data?.sandboxCapture || !prepared || capture.isPending}>{capture.isPending ? 'Capturing…' : 'Capture template'}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!create.isPending) onOpenChange(next) }}>
      <DialogContent className="sm:max-w-2xl">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Build a template</DialogTitle>
            <DialogDescription>
              An image is pulled, unpacked, booted once and snapshotted. Machines start from
              that snapshot, which is why they start in about a second.
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[65vh] overflow-y-auto px-5 py-4">
            <Alert variant="info" title="The image needs a guest agent">
              Every route in this API talks to <span className="font-mono">envd</span> inside the
              guest. An image without it builds successfully and then answers nothing: no
              commands, no files, no terminal. Start from a Cube base image unless you have added
              the agent yourself.
            </Alert>

            <div className="mt-4 flex flex-col gap-4">
              <Field
                label="Image"
                hint="An OCI reference. Pin a digest for a build you intend to reproduce."
                error={errors.image}
                required
              >
                {(control) => (
                  <Input
                    {...control}
                    value={image}
                    autoFocus
                    spellCheck={false}
                    placeholder="docker.io/library/alpine:latest"
                    onChange={(event) => setImage(event.target.value)}
                  />
                )}
              </Field>

              <Field
                label="Name"
                hint="A label for CubeMaster. It does not create an alias - set one once the build is ready."
                error={errors.name}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={name}
                    spellCheck={false}
                    onChange={(event) => setName(event.target.value)}
                  />
                )}
              </Field>
            </div>

            <Separator className="my-5" />

            <p className="mb-3 text-xs font-medium text-text-secondary">Resources</p>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field
                label="CPU"
                hint="Baseline millicores (1000 = 1 vCPU)."
                error={errors.cpu}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={cpu}
                    inputMode="numeric"
                    placeholder="1000"
                    onChange={(event) => setCpu(event.target.value)}
                  />
                )}
              </Field>
              <Field label="Memory" hint="Baseline MiB (e.g. 2048)." error={errors.memory}>
                {(control) => (
                  <Input
                    {...control}
                    value={memory}
                    inputMode="numeric"
                    placeholder="2048"
                    onChange={(event) => setMemory(event.target.value)}
                  />
                )}
              </Field>
              <Field
                label="Writable layer"
                hint="Overlay size, e.g. 1G."
                error={errors.writableLayerSize}
                required
              >
                {(control) => (
                  <Input
                    {...control}
                    value={layer}
                    spellCheck={false}
                    onChange={(event) => setLayer(event.target.value)}
                  />
                )}
              </Field>
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label="Max CPU (hotplug ceiling)"
                hint="Optional x86_64 scale-up ceiling in millicores (e.g. 16000 for S–XXL)."
                error={errors.maxCpu}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={maxCpu}
                    inputMode="numeric"
                    placeholder="16000"
                    onChange={(event) => setMaxCpu(event.target.value)}
                  />
                )}
              </Field>
              <Field
                label="Max memory (hotplug ceiling)"
                hint="Optional x86_64 ceiling in MiB, 128 MiB step above baseline (e.g. 32768)."
                error={errors.maxMemory}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={maxMemory}
                    inputMode="numeric"
                    placeholder="32768"
                    onChange={(event) => setMaxMemory(event.target.value)}
                  />
                )}
              </Field>
            </div>

            <Separator className="my-5" />

            <p className="mb-3 text-xs font-medium text-text-secondary">Runtime</p>
            <div className="flex flex-col gap-4">
              <Field
                label="Environment"
                hint="KEY=value per line. Baked into the image's init process."
                error={errors.env}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    value={envText}
                    rows={3}
                    spellCheck={false}
                    className="font-mono text-xs"
                    onChange={(event) => setEnvText(event.target.value)}
                  />
                )}
              </Field>

              <Alert variant="warn" title="Template env does not reach commands">
                Measured: these variables appear in the image&rsquo;s init process and nowhere
                else. envd starts every command with its own minimal environment, so a variable a
                command has to read belongs on the machine or on the command itself.
              </Alert>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Entrypoint"
                  hint="One argument per line. Overrides the image ENTRYPOINT."
                  error={errors.command}
                >
                  {(control) => (
                    <Textarea
                      {...control}
                      value={commandText}
                      rows={3}
                      spellCheck={false}
                      className="font-mono text-xs"
                      onChange={(event) => setCommandText(event.target.value)}
                    />
                  )}
                </Field>
                <Field
                  label="Arguments"
                  hint="One per line. Overrides the image CMD."
                  error={errors.args}
                >
                  {(control) => (
                    <Textarea
                      {...control}
                      value={argsText}
                      rows={3}
                      spellCheck={false}
                      className="font-mono text-xs"
                      onChange={(event) => setArgsText(event.target.value)}
                    />
                  )}
                </Field>
              </div>
            </div>

            <Separator className="my-5" />

            <p className="mb-3 text-xs font-medium text-text-secondary">Network and probe</p>
            <div className="flex flex-col gap-4">
              <Field
                label="Exposed ports"
                hint="Ports your application listens on. The agent's own ports are added for you."
                error={errors.exposedPorts}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={portsText}
                    spellCheck={false}
                    placeholder="8080, 5173"
                    onChange={(event) => setPortsText(event.target.value)}
                  />
                )}
              </Field>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Probe port"
                  hint="Polled during the build. Leave empty unless the image really serves it."
                  error={errors.probePort}
                >
                  {(control) => (
                    <Input
                      {...control}
                      value={probePort}
                      inputMode="numeric"
                      placeholder="none"
                      onChange={(event) => setProbePort(event.target.value)}
                    />
                  )}
                </Field>
                <Field label="Probe path" hint="Defaults to /health." error={errors.probePath}>
                  {(control) => (
                    <Input
                      {...control}
                      value={probePath}
                      spellCheck={false}
                      placeholder="/health"
                      onChange={(event) => setProbePath(event.target.value)}
                    />
                  )}
                </Field>
              </div>

              {probePort.trim().length > 0 && (
                <Alert variant="warn" title="A probe can fail the build">
                  CubeMaster gives the probe about 30 seconds during the build. If nothing answers
                  in that window the build fails, even though the image is fine.
                </Alert>
              )}

              <label className="flex items-center gap-2 text-xs text-text-secondary">
                <Switch checked={internet} onCheckedChange={setInternet} />
                Machines from this template may reach the public internet
              </label>
            </div>

            <Separator className="my-5" />

            <p className="mb-1 text-xs font-medium text-text-secondary">Private registry</p>
            <p className="mb-3 text-xs text-text-faint">
              Sent once with this build request. Nothing here keeps them, and they are never read
              back: the API does not return them.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Registry username" error={errors.registryUsername}>
                {(control) => (
                  <Input
                    {...control}
                    value={registryUsername}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setRegistryUsername(event.target.value)}
                  />
                )}
              </Field>
              <Field label="Registry password" error={errors.registryPassword}>
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    value={registryPassword}
                    autoComplete="off"
                    onChange={(event) => setRegistryPassword(event.target.value)}
                  />
                )}
              </Field>
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={create.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" loading={create.isPending}>
              Start build
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

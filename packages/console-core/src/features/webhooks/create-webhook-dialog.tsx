import { useState } from 'react'

import {
  WEBHOOK_EVENT_TYPES,
  CreateWebhookBodySchema,
  type CreateWebhookResponse,
  type WebhookEventType,
} from '@corevelos/contract'
import { Check } from 'lucide-react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CodeBlock } from '../../components/ui/code-block'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { WEBHOOK_EVENT_DESCRIPTIONS, WEBHOOK_EVENT_LABELS } from '../../lib/webhook-events'
import { useActiveProject } from '../workspace/workspace-state'

/**
 * Register a webhook endpoint.
 *
 * Structured around the same upstream fact as the key dialog: the signing
 * secret exists in exactly one response and can never be fetched again. So the
 * form gives way to the secret and refuses to close except through the
 * acknowledging button — an Escape while the secret is on screen would destroy
 * the only copy, and "you can always rotate" is true but loses every delivery
 * already signed with the old secret that the receiver has not verified yet.
 */
export function CreateWebhookDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (webhook: CreateWebhookResponse) => void
}) {
  const [url, setUrl] = useState('')
  const [description, setDescription] = useState('')
  const [events, setEvents] = useState<readonly WebhookEventType[]>(['sandbox.created'])
  // null => workspace-wide (receives every event); a project id scopes the
  // endpoint to that project. Workspace-wide is the default, as before.
  const [projectScope, setProjectScope] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [failure, setFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)
  /** Set from create until acknowledged — the marker that the secret is on screen. */
  const [created, setCreated] = useState<CreateWebhookResponse | null>(null)

  const active = useActiveProject()
  const projects = active.projects.filter((project) => project.archivedAt === null)
  const ALL = '__all__'

  const create = useAction('webhook.create', {
    notifyErrors: false,
    onSuccess: (response) => setCreated(response),
    onError: (error) => setFailure(describeError(error)),
  })

  const reset = () => {
    setUrl('')
    setDescription('')
    setEvents(['sandbox.created'])
    setProjectScope(null)
    setErrors({})
    setFailure(undefined)
    setCreated(null)
  }

  /** While the secret is shown, only the acknowledging button closes the dialog. */
  const requestClose = (next: boolean) => {
    if (create.isPending) return
    if (!next && created !== null) return
    if (!next) reset()
    onOpenChange(next)
  }

  const acknowledge = () => {
    const webhook = created
    reset()
    onOpenChange(false)
    if (webhook !== null) onCreated(webhook)
  }

  const toggleEvent = (type: WebhookEventType) => {
    setEvents((previous) =>
      previous.includes(type) ? previous.filter((entry) => entry !== type) : [...previous, type],
    )
  }

  const submit = () => {
    const parsed = CreateWebhookBodySchema.safeParse({
      url: url.trim(),
      events,
      ...(description.trim().length === 0 ? {} : { description: description.trim() }),
      ...(projectScope === null ? {} : { projectId: projectScope }),
    })
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (typeof key === 'string' && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
      setErrors(fieldErrors)
      return
    }
    setErrors({})
    setFailure(undefined)
    create.mutate(parsed.data)
  }

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent className="max-w-lg">
        {created === null ? (
          <>
            <DialogHeader>
              <DialogTitle>New webhook</DialogTitle>
              <DialogDescription>
                Corevelos POSTs a signed JSON body to this URL whenever a subscribed lifecycle
                transition happens under this account. The signing secret is shown once, right
                after this form — verify every delivery with it before trusting the payload.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-4">
              <Field
                label="Endpoint URL"
                hint="The https URL events are POSTed to. http is accepted for local testing only."
                error={errors.url}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={url}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="https://api.example.com/corevelos/hooks"
                    onChange={(event) => setUrl(event.target.value)}
                  />
                )}
              </Field>

              <Field
                label="Events"
                hint="Only the transitions checked here are delivered; the subscription can be changed later."
                error={errors.events}
              >
                {() => (
                  <div className="flex flex-col gap-1.5">
                    {WEBHOOK_EVENT_TYPES.map((type) => {
                      const checked = events.includes(type)
                      return (
                        <button
                          key={type}
                          type="button"
                          onClick={() => toggleEvent(type)}
                          className="flex items-start gap-2.5 rounded-md border border-border-subtle p-2.5 text-left transition-colors hover:bg-surface-hover"
                          aria-pressed={checked}
                        >
                          <span
                            className={
                              'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-xs border ' +
                              (checked
                                ? 'border-brand-500 bg-primary hover:bg-primary-hover active:bg-primary-active text-text-on-brand font-semibold tracking-[-0.01em]'
                                : 'border-border-default')
                            }
                          >
                            {checked ? <Check className="size-3" aria-hidden /> : null}
                          </span>
                          <span className="flex flex-col gap-0.5">
                            <span className="text-xs font-medium text-text-primary">
                              {WEBHOOK_EVENT_LABELS[type]}
                            </span>
                            <span className="text-xs text-text-faint">
                              {WEBHOOK_EVENT_DESCRIPTIONS[type]}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </Field>

              <Field
                label="Description (optional)"
                hint="A human label for listings, such as the service that receives these."
                error={errors.description}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={description}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="ci-failure-handler"
                    onChange={(event) => setDescription(event.target.value)}
                  />
                )}
              </Field>

              {projects.length > 0 ? (
                <Field
                  label="Scope"
                  hint="Workspace-wide receives every event for the account. A project scopes this endpoint to only that project's events."
                  error={errors.projectId}
                >
                  {(control) => (
                    <Select
                      value={projectScope ?? ALL}
                      onValueChange={(next) => setProjectScope(next === ALL ? null : next)}
                    >
                      <SelectTrigger {...control}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={ALL}>All projects (workspace-wide)</SelectItem>
                        {projects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              ) : null}

              {failure === undefined ? null : (
                <Alert variant="danger" title={failure.title}>
                  {failure.hint}
                </Alert>
              )}
            </div>

            <DialogFooter>
              <Button
                variant="ghost"
                size="sm"
                disabled={create.isPending}
                onClick={() => requestClose(false)}
              >
                Cancel
              </Button>
              <Button variant="primary" size="sm" loading={create.isPending} onClick={submit}>
                Register endpoint
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Webhook registered</DialogTitle>
              <DialogDescription>
                This is the only time the signing secret is shown. Copy it into the service that
                receives these deliveries — it verifies the `x-corevelos-signature` header as an
                HMAC over the timestamp and the raw body. There is no fetch-it-again route.
              </DialogDescription>
            </DialogHeader>

            <Alert variant="warn" title="Copy it now">
              Once this dialog closes, the secret is gone for good. A lost secret is recovered by
              rotating — which immediately invalidates the old one for every delivery not yet
              verified.
            </Alert>

            <CodeBlock copyValue={created.secret} label="Signing secret" wrap className="p-3 text-xs">
              {created.secret}
            </CodeBlock>

            <div className="flex items-center gap-2 text-xs text-text-faint">
              <span>Deliveries to</span>
              <span className="font-mono">{created.url}</span>
              <Badge variant="neutral" size="sm">
                {created.events.length} event{created.events.length === 1 ? '' : 's'}
              </Badge>
            </div>

            <DialogFooter>
              <Button variant="primary" size="sm" onClick={acknowledge}>
                I've saved it
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

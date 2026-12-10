import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { useConsoleNavigate } from '../runtime/console-link'
import { useState } from 'react'
import { z } from 'zod'

import type { CreateWebhookResponse, RotateWebhookResponse, WebhookEndpoint } from '@corevelos/contract'
import { Plus, RotateCcw, ShieldCheck, Webhook as WebhookIcon, Zap } from 'lucide-react'

import { ConfirmDialog } from '../components/confirm-dialog'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { CodeBlock } from '../components/ui/code-block'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog'
import { ResourceEmptyState } from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import {
  Table,
  TableContainer,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table'
import { Tooltip } from '../components/ui/tooltip'
import { CreateWebhookDialog } from '../features/webhooks/create-webhook-dialog'
import { WebhookDeliveriesPanel } from '../features/webhooks/webhook-deliveries-panel'
import { useCoreAction as useAction } from '../lib/actions/core-use-action'
import { describeError } from '../lib/api/errors'
import { useWebhooks } from '../lib/api/core-hooks'
import { useActiveProject } from '../features/workspace/workspace-state'
import { formatAbsolute } from '../lib/format'
import { webhookEventLabel } from '../lib/webhook-events'

/**
 * Lifecycle-event endpoints: register, inspect, rotate, delete — and the
 * delivery history each one accumulates.
 *
 * The list is one request; deliveries load for the *selected* endpoint only
 * (and poll only while selected), the same "list is cheap, detail pays" split
 * the keys page makes. `?webhook=` is the deep link because a webhook id is
 * stable in a way nothing on the delivery rows is.
 *
 * Two things this page refuses to do, both on purpose: it never shows a
 * signing secret except in the moments after create and rotate, because there
 * is no fetch-it-again route; and it never claims a delivery failed
 * silently — a failed row carries the HTTP status or the network error the
 * last attempt saw.
 */

export const WebhooksSearchSchema = z.object({
  webhook: z.string().min(1).max(64).optional(),
})

export function WebhooksPage({ selected }: { selected?: string }) {
  const navigate = useConsoleNavigate()
  const [createOpen, setCreateOpen] = useState(false)
  const [rotating, setRotating] = useState<WebhookEndpoint | null>(null)
  /** The fresh secret from a completed rotation — on screen exactly once. */
  const [rotatedSecret, setRotatedSecret] = useState<RotateWebhookResponse | null>(null)
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null)

  const query = useWebhooks()
  const webhooks = query.data ?? []

  // Resolve a webhook's project scope to a name where we can; null = workspace-wide.
  const active = useActiveProject()
  const scopeLabel = (projectId: string | null): string =>
    projectId === null
      ? 'Workspace'
      : (active.projects.find((project) => project.id === projectId)?.name ?? projectId)

  const select = (webhookId: string | undefined) =>
    void navigate({ search: (previous) => ({ ...previous, webhook: webhookId }), replace: true })

  const selectedRecord = webhooks.find((webhook) => webhook.webhookId === selected)

  const [rotationFailure, setRotationFailure] = useState<ReturnType<typeof describeError> | undefined>(undefined)

  const rotate = useAction('webhook.rotate', {
    notifyErrors: false,
    onSuccess: (response) => {
      setRotating(null)
      setRotatedSecret(response)
    },
    onError: (error) => setRotationFailure(describeError(error)),
  })

  const remove = useAction('webhook.delete', {
    onSuccess: (_result, input) => {
      setDeleting(null)
      if (input.webhookId === selected) select(undefined)
    },
  })

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Webhooks</h1>
          <p className="max-w-[70ch]">
            Send signed machine lifecycle events to your endpoints.
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-text-faint">
            {query.isPending
              ? 'Loading...'
              : `${webhooks.length} endpoint${webhooks.length === 1 ? '' : 's'}`}
          </span>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden />
            New webhook
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Webhooks content">

        {query.isError ? (
          <Alert variant="danger" title={describeError(query.error).title}>
            {describeError(query.error).hint}
          </Alert>
        ) : null}

        {selectedRecord !== undefined ? (
          <WebhookDeliveriesPanel webhook={selectedRecord} onClose={() => select(undefined)} />
        ) : null}

        {query.isPending ? (
          <Skeleton className="h-32 w-full" />
        ) : webhooks.length === 0 ? (
          <ResourceEmptyState
            icon={WebhookIcon}
            title="No webhooks yet"
            description="Receive real-time HTTP notifications whenever machine lifecycle states change."
            action={
              <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" aria-hidden />
                New webhook
              </Button>
            }
            highlights={[
              {
                icon: Zap,
                title: 'Zero polling required',
                description: 'Get notified on starts, pauses, stops, and automatic timeouts instantly.',
              },
              {
                icon: ShieldCheck,
                title: 'HMAC-signed payloads',
                description: 'Every request is signed with a rotatable secret for verification.',
              },
              {
                icon: RotateCcw,
                title: 'Retries & delivery logs',
                description: 'Inspect HTTP status per attempt and redeliver failed events anytime.',
              },
            ]}
          />
        ) : (
          <TableContainer aria-label="Webhooks list">
            <Table className="min-w-[48rem]">
              <TableHeader>
                <TableRow>
                  <TableHead>Endpoint</TableHead>
                  <TableHead className="w-64">Events</TableHead>
                  <TableHead className="w-36">Scope</TableHead>
                  <TableHead className="w-44">Updated</TableHead>
                  <TableHead className="w-56" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {webhooks.map((webhook) => (
                  <TableRow
                    key={webhook.webhookId}
                    className={webhook.webhookId === selected ? 'bg-surface-selected' : undefined}
                  >
                    <TableCell>
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-text-primary">{webhook.url}</span>
                      </div>
                      <p className="pt-0.5 font-mono text-xs text-text-faint">
                        {webhook.webhookId}
                        {webhook.description === null ? '' : ` · ${webhook.description}`}
                      </p>
                    </TableCell>

                    <TableCell>
                      <Tooltip
                        content={webhook.events.map((event) => webhookEventLabel(event)).join(', ')}
                      >
                        <div className="flex flex-wrap gap-1">
                          {webhook.events.slice(0, 2).map((event) => (
                            <Badge key={event} variant="neutral" size="sm">
                              {webhookEventLabel(event)}
                            </Badge>
                          ))}
                          {webhook.events.length > 2 ? (
                            <Badge variant="outline" size="sm">
                              +{webhook.events.length - 2} more
                            </Badge>
                          ) : null}
                        </div>
                      </Tooltip>
                    </TableCell>

                    <TableCell>
                      <Badge variant={webhook.projectId === null ? 'outline' : 'neutral'} size="sm">
                        {scopeLabel(webhook.projectId)}
                      </Badge>
                    </TableCell>

                    <TableCell className="text-text-muted">
                      {formatAbsolute(webhook.updatedAt)}
                    </TableCell>

                    <TableCell>
                      <div className="flex justify-end gap-1.5">
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => select(webhook.webhookId === selected ? undefined : webhook.webhookId)}
                        >
                          {webhook.webhookId === selected ? 'Hide' : 'Deliveries'}
                        </Button>
                        <Button
                          variant="outline"
                          size="xs"
                          loading={rotate.isPending && rotating?.webhookId === webhook.webhookId}
                          onClick={() => {
                            setRotationFailure(undefined)
                            setRotating(webhook)
                          }}
                        >
                          Rotate
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => setDeleting(webhook)}>
                          Delete
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </PageBody>

      <CreateWebhookDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(created: CreateWebhookResponse) => select(created.webhookId)}
      />

      <ConfirmDialog
        open={rotating !== null}
        onOpenChange={(open) => {
          if (!open) setRotating(null)
        }}
        title={`Rotate the signing secret for ${rotating?.url ?? ''}?`}
        description={
          <div className="flex flex-col gap-2">
            <p>
              The current secret stops signing immediately. Every delivery already sent but not yet
              verified by the receiver will fail its check against the new one — rotate when the
              receiver is ready to update, not before.
            </p>
            {rotationFailure === undefined ? null : (
              <Alert variant="danger" title={rotationFailure.title}>
                {rotationFailure.hint}
              </Alert>
            )}
          </div>
        }
        confirmLabel="Rotate secret"
        busy={rotate.isPending}
        onConfirm={() => rotating !== null && rotate.mutate({ webhookId: rotating.webhookId })}
      />

      {/* The rotated secret: same one-look discipline as the create dialog —
          only the acknowledging button closes it. */}
      <Dialog
        open={rotatedSecret !== null}
        onOpenChange={(next) => {
          if (!next && rotatedSecret !== null) return
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Signing secret rotated</DialogTitle>
            <DialogDescription>
              This is the only time the new secret is shown. The previous one stopped signing the
              moment you confirmed — deliveries already queued are signed with this one from their
              next attempt.
            </DialogDescription>
          </DialogHeader>

          <CodeBlock
            copyValue={rotatedSecret?.secret ?? ''}
            label="New signing secret"
            wrap
            className="p-3 text-xs"
          >
            {rotatedSecret?.secret ?? ''}
          </CodeBlock>

          <DialogFooter>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setRotatedSecret(null)}
            >
              I've saved it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        title={`Delete webhook ${deleting?.url ?? ''}?`}
        description={
          <div className="flex flex-col gap-2">
            <p>
              The endpoint stops receiving events immediately, and its delivery history is deleted
              with it — there is no audit trail elsewhere, so the record of what was sent is gone
              for good.
            </p>
            <p>Re-registering the same URL later starts with an empty history and a new secret.</p>
          </div>
        }
        confirmLabel="Delete webhook"
        busy={remove.isPending}
        onConfirm={() => deleting !== null && remove.mutate({ webhookId: deleting.webhookId })}
      />
    </PageShell>
  )
}

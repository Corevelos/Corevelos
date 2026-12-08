import type { WebhookEndpoint } from '@corevelos/contract'
import { RotateCcw } from 'lucide-react'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table'
import { Tooltip } from '../../components/ui/tooltip'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { useWebhookDeliveries } from '../../lib/api/core-hooks'
import { formatAbsolute, formatRelative } from '../../lib/format'
import { deliveryStatusMeta, webhookEventLabel } from '../../lib/webhook-events'

/**
 * One endpoint's delivery history.
 *
 * The honest polling story, told on screen: rows settle on their own schedule —
 * first attempt within seconds, retries on a backoff that runs to hours — so the
 * panel refreshes while it is open rather than pretending a list is a feed.
 * `sandbox.timed_out` appears here even though no API call observes it, which is
 * the point of the whole feature.
 */
export function WebhookDeliveriesPanel({
  webhook,
  onClose,
}: {
  webhook: WebhookEndpoint
  onClose: () => void
}) {
  const query = useWebhookDeliveries(webhook.webhookId)
  const deliveries = query.data ?? []

  const redeliver = useAction('webhook.redeliver', {
    successMessage: () => 'Delivery queued — a fresh row with the same payload bytes.',
  })

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div className="min-w-0">
          <CardTitle>Deliveries to {webhook.url}</CardTitle>
          <p className="pt-0.5 font-mono text-xs text-text-faint">
            {webhook.webhookId} · {webhook.events.length} event
            {webhook.events.length === 1 ? '' : 's'} subscribed
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="xs" onClick={() => query.refetch()}>
            Refresh
          </Button>
          <Button variant="ghost" size="xs" onClick={onClose}>
            Close
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <p className="pb-3 text-xs text-text-faint">
          Settled rows never change; pending ones retry on a backoff schedule (seconds to hours),
          so this panel refreshes while it is open. A redeliver queues a new row — the original's
          history is never rewritten.
        </p>

        {query.isError ? (
          <Alert variant="danger" title={describeError(query.error).title}>
            {describeError(query.error).hint}
          </Alert>
        ) : query.isPending ? null : deliveries.length === 0 ? (
          <p className="py-6 text-center text-xs text-text-faint">
            Nothing delivered yet. A row appears the moment a subscribed transition happens under
            this account.
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border-subtle">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Event</TableHead>
                  <TableHead className="w-28">Status</TableHead>
                  <TableHead className="w-20">Attempts</TableHead>
                  <TableHead className="w-44">Latest attempt</TableHead>
                  <TableHead className="w-44">Next attempt</TableHead>
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {deliveries.map((delivery) => (
                  <TableRow key={delivery.deliveryId}>
                    <TableCell>
                      <span className="font-medium text-text-primary">
                        {webhookEventLabel(delivery.eventType)}
                      </span>
                      <p className="pt-0.5 font-mono text-xs text-text-faint">
                        {delivery.eventId}
                      </p>
                    </TableCell>

                    <TableCell>
                      <DeliveryStatusBadge status={delivery.status} />
                    </TableCell>

                    <TableCell className="text-text-muted">{delivery.attempts}</TableCell>

                    <TableCell className="text-text-muted">
                      {delivery.attempts === 0 ? (
                        <span className="text-text-faint">not yet</span>
                      ) : (
                        <div className="flex flex-col">
                          <span>{formatRelative(delivery.createdAt)}</span>
                          {delivery.lastResponseStatus !== null ? (
                            <span
                              className={
                                'text-xs ' +
                                (delivery.lastResponseStatus >= 200 && delivery.lastResponseStatus < 300
                                  ? 'text-state-running'
                                  : 'text-state-error')
                              }
                            >
                              HTTP {delivery.lastResponseStatus}
                            </span>
                          ) : delivery.lastError !== null ? (
                            <span className="text-xs text-state-error">
                              {delivery.lastError}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </TableCell>

                    <TableCell className="text-text-muted">
                      {delivery.nextAttemptAt === null ? (
                        <span className="text-text-faint">—</span>
                      ) : (
                        formatAbsolute(delivery.nextAttemptAt)
                      )}
                    </TableCell>

                    <TableCell>
                      <Button
                        variant="outline"
                        size="xs"
                        loading={redeliver.isPending && redeliver.variables?.deliveryId === delivery.deliveryId}
                        onClick={() =>
                          redeliver.mutate({
                            webhookId: webhook.webhookId,
                            deliveryId: delivery.deliveryId,
                          })
                        }
                      >
                        <RotateCcw className="size-3" aria-hidden />
                        Redeliver
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function DeliveryStatusBadge({ status }: { status: 'pending' | 'delivered' | 'failed' }) {
  const meta = deliveryStatusMeta(status)
  return (
    <Tooltip content={meta.hint}>
      <Badge variant={meta.variant} size="sm">
        {status === 'delivered' ? 'Delivered' : status === 'pending' ? 'Pending' : 'Failed'}
      </Badge>
    </Tooltip>
  )
}

import type { WebhookDeliveryStatus, WebhookEventType } from '@corevelos/contract'

/**
 * Webhook vocabulary for humans: the event types a subscription names, and the
 * states a delivery settles between.
 *
 * Pure data, no React, so the test suite covers it the way it covers every
 * other mapping this console owns — and so both the create dialog's event
 * picker and the deliveries table render from one spelling.
 */

/** What each event type means, in one line, for the labels the UI shows. */
export const WEBHOOK_EVENT_LABELS: Readonly<Record<WebhookEventType, string>> = {
  'sandbox.created': 'Machine created',
  'sandbox.paused': 'Machine paused',
  'sandbox.resumed': 'Machine resumed',
  'sandbox.killed': 'Machine killed',
  'sandbox.timed_out': 'Machine timed out',
  'snapshot.created': 'Snapshot created',
  'schedule.fired': 'Schedule fired',
  'schedule.failed': 'Schedule failed',
  'hosting.release.queued': 'Deployment queued',
  'hosting.release.succeeded': 'Deployment succeeded',
  'hosting.release.failed': 'Deployment failed',
  'hosting.release.cancelled': 'Deployment cancelled',
  'database.created': 'Database created',
  'database.paused': 'Database paused',
  'database.resumed': 'Database resumed',
  'database.archived': 'Database archived',
  'database.branched': 'Database branched',
  'database.backup_completed': 'Database backup completed',
  'database.deleted': 'Database deleted',
}

export function webhookEventLabel(type: WebhookEventType): string {
  return WEBHOOK_EVENT_LABELS[type]
}

export interface DeliveryStatusMeta {
  /** The badge variant the table renders — colour never travels alone. */
  variant: 'running' | 'paused' | 'error'
  /** One line on what the state means for a receiver watching the table. */
  hint: string
}

/**
 * Delivery states, mapped once.
 *
 * `pending` covers both "never attempted" and "attempted, retrying" — the
 * difference is the `attempts` column beside it, and a receiver debugging a
 * flaky endpoint cares about the next attempt time more than the taxonomy.
 */
export function deliveryStatusMeta(status: WebhookDeliveryStatus): DeliveryStatusMeta {
  switch (status) {
    case 'delivered':
      return {
        variant: 'running',
        hint: 'The endpoint answered 2xx. The row keeps the status of the most recent attempt.',
      }
    case 'pending':
      return {
        variant: 'paused',
        hint: 'Queued or retrying on the backoff schedule. The next attempt time is in the row.',
      }
    case 'failed':
      return {
        variant: 'error',
        hint: 'The retry schedule gave up: the endpoint never answered 2xx in six attempts. A redeliver starts a fresh row.',
      }
  }
}

/**
 * The per-event description the create dialog shows while picking a
 * subscription. Longer than a label because this is the moment the operator
 * is deciding what will hit their endpoint.
 */
export const WEBHOOK_EVENT_DESCRIPTIONS: Readonly<Record<WebhookEventType, string>> = {
  'sandbox.created':
    'A machine was created or forked under this account — the moment it starts billing.',
  'sandbox.paused':
    'A machine was paused through the API. Compute stops; storage keeps metering.',
  'sandbox.resumed': 'A paused machine was resumed and is running again.',
  'sandbox.killed': 'A machine was deleted through the API and has stopped billing entirely.',
  'sandbox.timed_out':
    'A machine reached its deadline and was reaped — the only transition no API call observes, which is exactly why it is an event.',
  'snapshot.created': 'A snapshot was taken of a machine under this account.',
  'schedule.fired':
    'A scheduled machine was created — the cron expression came due and the create succeeded. The event carries the schedule id and the new machine id.',
  'schedule.failed':
    'A scheduled create was refused — the quota, spend or template-ownership gate spoke. The event carries the schedule id and the reason; the schedule stays enabled.',
  'hosting.release.queued':
    'A hosted application deployment was queued — from a push, pull request, deploy hook or manual action. The event carries the service id, release id and trigger.',
  'hosting.release.succeeded':
    'A hosted application deployment passed readiness and took traffic. The event carries the service id, release id and trigger.',
  'hosting.release.failed':
    'A hosted application deployment failed while building or starting. The event carries the service id, release id and a failure summary.',
  'hosting.release.cancelled':
    'A hosted application deployment was cancelled or superseded by a newer one before taking traffic. The event carries the service id, release id and trigger.',
  'database.created':
    'A managed PostgreSQL database finished provisioning and is ready to accept connections.',
  'database.paused':
    'A managed PostgreSQL database flushed WAL and paused. Compute metering stopped while disk state stays warm.',
  'database.resumed':
    'A paused or archived managed PostgreSQL database resumed and is accepting connections again.',
  'database.archived':
    'A paused managed PostgreSQL database was cold-archived to S3/R2 object storage and its compute VM was reclaimed.',
  'database.branched':
    'A copy-on-write or point-in-time branch was created from a parent managed PostgreSQL database.',
  'database.backup_completed':
    'A physical pgBackRest backup completed and was persisted to S3/R2 object storage.',
  'database.deleted':
    'A managed PostgreSQL database and its active VM were permanently deleted.',
}

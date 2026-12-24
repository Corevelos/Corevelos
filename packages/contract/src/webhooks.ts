/**
 * Webhooks — lifecycle events delivered to the customer's own endpoints.
 *
 * A sandbox transitions (created, paused, resumed, killed, timed out, a
 * snapshot taken) and the party who owns it may want to know without polling.
 * These schemas define both halves of that: the endpoint the customer
 * registers, and the event envelope we POST to it.
 *
 * The signing secret follows the platform's single-delivery rule: it rides
 * exactly one response (create or rotate) and is never fetchable again. Unlike
 * an API key it cannot be stored as a digest, because its whole job is to be
 * *used* — every delivery is HMAC-signed with it. It lives only in the
 * webhook store (`webhooks/store.ts`), the same
 * hold-only, never-derive posture as the traffic-token store.
 */
import { z } from 'zod'

import { IsoTimestampSchema, SubjectIdSchema } from './primitives.js'
import { ProjectIdSchema } from './projects.js'

/** Every lifecycle transition the control plane can observe. */
export const WEBHOOK_EVENT_TYPES = [
  'sandbox.created',
  'sandbox.paused',
  'sandbox.resumed',
  'sandbox.killed',
  'sandbox.timed_out',
  'snapshot.created',
  /**
   * Scheduled sandboxes. `fired` means a due schedule's create succeeded (the
   * `sandbox.created` for the same sandbox carries no way to tell a scheduled
   * create from an interactive one — this event is the subscription that
   * knows); `failed` means the create was refused, and `data.error` is why.
   */
  'schedule.fired',
  'schedule.failed',
  /**
   * App hosting deployment lifecycle. `queued` when a release is enqueued,
   * `succeeded` when it takes traffic (becomes active), `failed` when the
   * build or runtime fails, and `cancelled` when it is cancelled or superseded
   * by a newer deployment. `data` carries `serviceId`, `releaseId`, `trigger`
   * and, for pull-request deployments, `prNumber`; failures also carry a
   * bounded `failure` message.
   */
  'hosting.release.queued',
  'hosting.release.succeeded',
  'hosting.release.failed',
  'hosting.release.cancelled',
  'database.created',
  'database.paused',
  'database.resumed',
  'database.archived',
  'database.branched',
  'database.backup_completed',
  'database.deleted',
] as const

export const WebhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES)
export type WebhookEventType = z.infer<typeof WebhookEventTypeSchema>

/**
 * The body we POST to the registered URL, byte-for-byte what the signature in
 * `x-corevelos-signature` is computed over (after prefixing the timestamp).
 *
 * `data` is per-type and deliberately thin: identifiers, never state the
 * customer can query through the API anyway. A webhook is a nudge to look, not
 * a second read surface.
 */
export const WebhookEventPayloadSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]{16}$/).describe('Unique event id, `evt_` + 16 base62 chars.'),
  type: WebhookEventTypeSchema,
  createdAt: IsoTimestampSchema.describe('ISO-8601 of when the transition was observed.'),
  subjectId: SubjectIdSchema.describe('The billing subject the resource belongs to.'),
  data: z.record(z.string(), z.unknown()).describe('Per-type identifiers, e.g. `{ "sandboxId": "…" }`.'),
})
export type WebhookEventPayload = z.infer<typeof WebhookEventPayloadSchema>

// ── Endpoints ──────────────────────────────────────────────────────────────

/** Length of the webhook id segment — 10 base62 chars, same shape as a key id. */
export const WEBHOOK_ID_LENGTH = 10

export const WebhookIdParamsSchema = z.object({
  webhookId: z
    .string()
    .regex(new RegExp(`^[A-Za-z0-9]{${WEBHOOK_ID_LENGTH}}$`), 'webhook id is 10 base62 characters')
    .describe('The `wh_`-less id segment of the webhook'),
})

/** Delivery ids are `dlv_` + 16 base62 chars — pinned so the doc says so. */
export const WEBHOOK_DELIVERY_ID_REGEX = /^dlv_[A-Za-z0-9]{16}$/

export const WebhookDeliveryIdParamsSchema = WebhookIdParamsSchema.extend({
  deliveryId: z
    .string()
    .regex(WEBHOOK_DELIVERY_ID_REGEX, 'delivery id is dlv_ + 16 base62 characters'),
})

/** The signed-signature secret, `whsec_` + 43 base62 chars (256 bits). */
export const WEBHOOK_SECRET_REGEX = /^whsec_[A-Za-z0-9]{43}$/

export const WebhookUrlSchema = z
  .string()
  .url()
  .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
    message: 'webhook URL must be http(s)',
  })
  .max(2048)
  .describe('The https URL events are POSTed to. http is accepted for local testing only.')

export const WebhookDescriptionSchema = z
  .string()
  .min(1)
  .max(200)
  .describe('Optional human label, shown in listings.')

export const CreateWebhookBodySchema = z
  .object({
    url: WebhookUrlSchema,
    events: z
      .array(WebhookEventTypeSchema)
      .min(1, 'subscribe to at least one event type')
      .max(WEBHOOK_EVENT_TYPES.length)
      .refine((events) => new Set(events).size === events.length, {
        message: 'duplicate event type in subscription',
      }),
    description: WebhookDescriptionSchema.optional(),
    projectId: ProjectIdSchema.optional().describe(
      'Scope the endpoint to one project: it then receives only that project’s resource events (and no account-wide events). Omitted makes it workspace-wide — it receives every event for the account, the default and the pre-project behaviour.',
    ),
  })
  .strict()

export const UpdateWebhookBodySchema = z
  .object({
    url: WebhookUrlSchema.optional(),
    events: z
      .array(WebhookEventTypeSchema)
      .min(1, 'subscribe to at least one event type')
      .max(WEBHOOK_EVENT_TYPES.length)
      .refine((events) => new Set(events).size === events.length, {
        message: 'duplicate event type in subscription',
      })
      .optional(),
    description: WebhookDescriptionSchema.nullable()
      .optional()
      .describe('Set, or null to clear. Absent leaves the description unchanged.'),
  })
  .strict()
  .refine((body) => body.url !== undefined || body.events !== undefined || body.description !== undefined, {
    message: 'nothing to update: set at least one of url, events, description',
  })
export type CreateWebhookBody = z.infer<typeof CreateWebhookBodySchema>
export type UpdateWebhookBody = z.infer<typeof UpdateWebhookBodySchema>

/** A webhook as it is listed — everything except the secret. */
export const WebhookEndpointSchema = z.object({
  webhookId: z.string().describe('The id segment of the `wh_<webhookId>` handle.'),
  url: z.string(),
  events: z.array(WebhookEventTypeSchema),
  description: z.string().nullable(),
  projectId: ProjectIdSchema.nullable().describe(
    'The project this endpoint is scoped to, or null for a workspace-wide endpoint that receives every event for the account.',
  ),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
})
export type WebhookEndpoint = z.infer<typeof WebhookEndpointSchema>

/** The one response that carries the secret. Rotate is the other. */
export const CreateWebhookResponseSchema = WebhookEndpointSchema.extend({
  secret: z
    .string()
    .regex(WEBHOOK_SECRET_REGEX)
    .describe(
      'The HMAC signing secret, `whsec_…`. Shown exactly once — verify deliveries with it (see the SDKs’ verifyWebhookSignature) and store it now.',
    ),
})
export type CreateWebhookResponse = z.infer<typeof CreateWebhookResponseSchema>

export const RotateWebhookResponseSchema = z.object({
  webhookId: z.string(),
  secret: z
    .string()
    .regex(WEBHOOK_SECRET_REGEX)
    .describe('The new signing secret. Shown exactly once; the previous secret stops signing immediately.'),
})
export type RotateWebhookResponse = z.infer<typeof RotateWebhookResponseSchema>

export const ListWebhooksResponseSchema = z.object({
  webhooks: z.array(WebhookEndpointSchema),
})
export type ListWebhooksResponse = z.infer<typeof ListWebhooksResponseSchema>

/** How many endpoints one subject may register. Delivery fan-out scales with this. */
export const MAX_WEBHOOKS_PER_SUBJECT = 20

// ── Deliveries ─────────────────────────────────────────────────────────────

export const WebhookDeliveryStatusSchema = z.enum(['pending', 'delivered', 'failed'])
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>

/**
 * One attempt series of one event to one endpoint.
 *
 * The payload itself is not echoed in the listing — it is snapshotted at queue
 * time and redelivered byte-for-byte, but a listing is not a re-read surface
 * for event data.
 */
export const WebhookDeliverySchema = z.object({
  deliveryId: z.string(),
  webhookId: z.string(),
  eventId: z.string(),
  eventType: WebhookEventTypeSchema,
  status: WebhookDeliveryStatusSchema,
  attempts: z.number().int().min(0).describe('Delivery attempts made so far.'),
  lastResponseStatus: z
    .number()
    .int()
    .nullable()
    .describe('HTTP status of the most recent attempt. Null before the first attempt.'),
  lastError: z
    .string()
    .nullable()
    .describe('Network-level failure of the most recent attempt, when the endpoint never answered.'),
  createdAt: IsoTimestampSchema,
  deliveredAt: IsoTimestampSchema.nullable(),
  nextAttemptAt: IsoTimestampSchema.nullable().describe('When the next retry is due. Null once settled.'),
})
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>

export const ListWebhookDeliveriesQuerySchema = z.object({
  status: WebhookDeliveryStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(255).optional(),
})

export const ListWebhookDeliveriesResponseSchema = z.object({
  deliveries: z.array(WebhookDeliverySchema),
  nextCursor: z.string().optional(),
})
export type ListWebhookDeliveriesResponse = z.infer<typeof ListWebhookDeliveriesResponseSchema>

export const RedeliverWebhookResponseSchema = z.object({
  deliveryId: z.string().describe('The NEW delivery this queued; the original keeps its history.'),
  status: z.literal('queued'),
})
export type RedeliverWebhookResponse = z.infer<typeof RedeliverWebhookResponseSchema>

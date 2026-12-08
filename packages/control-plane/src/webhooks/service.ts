/**
 * Webhook endpoint management and delivery.
 *
 * Two halves, deliberately one class: the publisher port the sandbox service
 * and the reconciler call (`publish`), and the delivery engine that turns
 * queued rows into signed POSTs. They share the store, and splitting them
 * would hand the store's `pending` status two writers with two opinions about
 * what it means.
 *
 * Delivery semantics:
 *
 * - **Publish is fire-and-forget.** `publish` persists one pending delivery
 *   per matching endpoint and returns before any network I/O. A webhook fault
 *   therefore degrades delivery, never a sandbox operation — the same
 *   non-negotiable the billing recorder follows.
 * - **2xx is success.** Anything else — non-2xx, network error, timeout — is a
 *   failure of the attempt and schedules the next from the fixed backoff
 *   schedule. Six attempts total, then the delivery settles `failed`.
 * - **Payloads are snapshotted at queue time.** A URL or secret rotated later
 *   changes nothing about what was already queued; a redelivery is a new row
 *   carrying the old bytes.
 * - **The secret never appears in a log line.** Only delivery ids, event
 *   types, and response statuses — the same discipline as every other
 *   credential this service holds.
 */
import type { FastifyBaseLogger } from 'fastify'

import type {
  WebhookDeliveryStatus,
  WebhookEventType,
} from '@corevelos/contract'

import { badRequest } from '../errors.js'
import { randomBase62, newDeliveryId, newEventId, type LifecycleEvent, type LifecycleEventPublisher } from './events.js'
import {
  signWebhookPayload,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from './signing.js'
import type {
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookStore,
} from './store.js'
import { assertWebhookUrlSyntax, safeWebhookFetch } from './destination.js'

export type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>

export interface WebhookServiceOptions {
  store: WebhookStore
  logger: FastifyBaseLogger
  /** Injectable for tests; the real loop runs on `setInterval`. */
  fetchImpl?: WebhookFetch
  /** Development may target a public HTTP listener; production requires TLS. */
  allowInsecureHttp?: boolean
  /** Local development/test receivers may resolve privately; production never may. */
  allowPrivateNetwork?: boolean
  /** Injectable clock, epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
  /** Poll period for the delivery loop. */
  pollMs?: number
  /** Per-attempt request timeout. */
  attemptTimeoutMs?: number
  /** Deliveries attempted per poll tick. */
  batchSize?: number
  /**
   * Delay before attempt N+1, indexed by attempts already made. The first
   * attempt is immediate (schedule[0] = 0); exhausting the schedule settles
   * the delivery as failed.
   */
  backoffScheduleMs?: readonly number[]
}

/**
 * Six attempts: now, 15s, 1m, 5m, 30m, 2h. Enough patience for an endpoint
 * that is redeploying, short enough that a dead endpoint stops consuming a
 * poll slot within a working day.
 */
const DEFAULT_BACKOFF_SCHEDULE_MS = [0, 15_000, 60_000, 300_000, 1_800_000, 7_200_000] as const

export class WebhookQuotaError extends Error {
  constructor(readonly max: number) {
    super(`At most ${max} webhook endpoints may be registered per organization.`)
    this.name = 'WebhookQuotaError'
  }
}

const iso = (epochMs: number | null): string | null => (epochMs === null ? null : new Date(epochMs).toISOString())

export class WebhookService implements LifecycleEventPublisher {
  private readonly store: WebhookStore
  private readonly log: FastifyBaseLogger
  private readonly fetchImpl: WebhookFetch
  private readonly now: () => number
  private readonly pollMs: number
  private readonly attemptTimeoutMs: number
  private readonly batchSize: number
  private readonly backoffScheduleMs: readonly number[]
  private readonly allowInsecureHttp: boolean
  private readonly allowPrivateNetwork: boolean
  private timer: ReturnType<typeof setInterval> | null = null
  /** Re-entrancy guard: one sweep at a time, like the billing reconciler. */
  private inFlight: Promise<number> | null = null

  constructor(options: WebhookServiceOptions) {
    this.store = options.store
    this.log = options.logger
    this.allowInsecureHttp = options.allowInsecureHttp ?? false
    this.allowPrivateNetwork = options.allowPrivateNetwork ?? false
    this.fetchImpl = options.fetchImpl ?? ((url, init) =>
      safeWebhookFetch(url, init, {
        allowInsecureHttp: this.allowInsecureHttp,
        allowPrivateNetwork: this.allowPrivateNetwork,
      }))
    this.now = options.now ?? (() => Date.now())
    this.pollMs = options.pollMs ?? 10_000
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? 10_000
    this.batchSize = options.batchSize ?? 20
    this.backoffScheduleMs = options.backoffScheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS
  }

  // ── Endpoint management ──────────────────────────────────────────────────

  private assertEndpointUrl(url: string): void {
    try {
      assertWebhookUrlSyntax(url, this.allowInsecureHttp, this.allowPrivateNetwork)
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : 'Webhook URL is not allowed.')
    }
  }

  async createEndpoint(
    subjectId: string,
    input: { url: string; events: WebhookEventType[]; description: string | null; projectId?: string | null },
  ): Promise<{ endpoint: WebhookEndpointRecord; secret: string }> {
    this.assertEndpointUrl(input.url)
    const max = 20
    if ((await this.store.countEndpoints(subjectId)) >= max) throw new WebhookQuotaError(max)
    const secret = `whsec_${randomBase62(43)}`
    const projectId = input.projectId ?? null
    const record: WebhookEndpointRecord = {
      webhookId: randomBase62(10),
      subjectId,
      url: input.url,
      events: input.events,
      secret,
      description: input.description,
      projectId,
      createdAt: this.now(),
      updatedAt: this.now(),
    }
    await this.store.createEndpoint({
      webhookId: record.webhookId,
      subjectId,
      url: record.url,
      events: record.events,
      secret,
      description: record.description,
      projectId: record.projectId,
      now: record.createdAt,
    })
    this.log.info({ webhookId: record.webhookId, subjectId }, 'webhook endpoint registered')
    return { endpoint: record, secret }
  }

  async getEndpoint(webhookId: string): Promise<WebhookEndpointRecord | null> {
    return this.store.getEndpoint(webhookId)
  }

  async listEndpoints(subjectId: string): Promise<WebhookEndpointRecord[]> {
    return this.store.listEndpoints(subjectId)
  }

  /**
   * Whether the subject has any endpoint at all — the schedules service's
   * webhook-required gate. A count, not a list: the answer is yes/no, and the
   * caller has no business reading the endpoints themselves.
   */
  async endpointCount(subjectId: string): Promise<number> {
    return this.store.countEndpoints(subjectId)
  }

  async updateEndpoint(
    webhookId: string,
    input: { url?: string; events?: WebhookEventType[]; description?: string | null },
  ): Promise<WebhookEndpointRecord | null> {
    if (input.url !== undefined) this.assertEndpointUrl(input.url)
    const updated = await this.store.updateEndpoint(webhookId, { ...input, now: this.now() })
    if (updated !== null) this.log.info({ webhookId }, 'webhook endpoint updated')
    return updated
  }

  /** Mints a fresh secret and returns it — the only response that ever shows it. */
  async rotateSecret(webhookId: string): Promise<{ webhookId: string; secret: string } | null> {
    const endpoint = await this.store.getEndpoint(webhookId)
    if (endpoint === null) return null
    const secret = `whsec_${randomBase62(43)}`
    await this.store.replaceSecret(webhookId, secret, this.now())
    this.log.info({ webhookId }, 'webhook signing secret rotated')
    return { webhookId, secret }
  }

  async deleteEndpoint(webhookId: string): Promise<boolean> {
    // Deliveries go with the endpoint: they are the endpoint's history, and an
    // orphaned delivery row would fan out to a URL nobody can read about.
    await this.store.deleteDeliveriesFor(webhookId)
    const deleted = await this.store.deleteEndpoint(webhookId)
    if (deleted) this.log.info({ webhookId }, 'webhook endpoint deleted')
    return deleted
  }

  // ── Delivery listing and redelivery ──────────────────────────────────────

  listDeliveries(
    webhookId: string,
    options: { status?: WebhookDeliveryStatus; limit: number; cursor?: string },
  ): Promise<{ deliveries: WebhookDeliveryRecord[]; nextCursor: string | undefined }> {
    const decoded = decodeCursor(options.cursor)
    return this.store.listDeliveries(webhookId, {
      ...(options.status === undefined ? {} : { status: options.status }),
      limit: options.limit,
      ...(decoded === undefined ? {} : { beforeCreatedAt: decoded.createdAt, beforeId: decoded.deliveryId }),
    })
  }

  /**
   * Queues a fresh delivery of a settled one's payload — a new row, so the
   * attempt history of the original is never rewritten.
   */
  async redeliver(webhookId: string, deliveryId: string): Promise<WebhookDeliveryRecord | null> {
    const original = await this.store.getDelivery(deliveryId)
    if (original === null || original.webhookId !== webhookId) return null
    const now = this.now()
    const record: WebhookDeliveryRecord = {
      deliveryId: newDeliveryId(),
      webhookId,
      eventId: original.eventId,
      eventType: original.eventType,
      payload: original.payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      lastResponseStatus: null,
      lastError: null,
      createdAt: now,
      deliveredAt: null,
    }
    await this.store.createDelivery({
      deliveryId: record.deliveryId,
      webhookId,
      eventId: original.eventId,
      eventType: original.eventType,
      payload: original.payload,
      dueAt: now,
      now,
    })
    this.log.info({ webhookId, deliveryId: record.deliveryId, originalDeliveryId: deliveryId }, 'webhook delivery requeued')
    return record
  }

  // ── The publisher port ───────────────────────────────────────────────────

  async publish(event: LifecycleEvent): Promise<void> {
    try {
      const payload = {
        id: newEventId(),
        type: event.type,
        createdAt: event.occurredAt ?? new Date(this.now()).toISOString(),
        subjectId: event.subjectId,
        data: {
          ...(event.sandboxId === undefined ? {} : { sandboxId: event.sandboxId }),
          ...(event.snapshotId === undefined ? {} : { snapshotId: event.snapshotId }),
          ...(event.extra ?? {}),
        },
      }
      const body = JSON.stringify(payload)
      if (this.store.queueEvent) {
        const now = this.now()
        await this.store.queueEvent({ subjectId: event.subjectId, projectId: event.projectId ?? null,
          eventId: payload.id, eventType: event.type, payload: body, dueAt: now, now })
        return
      }
      const endpoints = await this.store.matchingEndpoints(event.subjectId, event.type, event.projectId ?? null)
      if (endpoints.length === 0) return
      const now = this.now()
      for (const endpoint of endpoints) {
        await this.store.createDelivery({
          deliveryId: newDeliveryId(),
          webhookId: endpoint.webhookId,
          eventId: payload.id,
          eventType: event.type,
          payload: body,
          dueAt: now,
          now,
        })
      }
      this.log.debug({ type: event.type, endpoints: endpoints.length }, 'webhook deliveries queued')
    } catch (error) {
      // The port's contract: never throw. A store fault costs this event's
      // deliveries, not the sandbox operation that published it.
      this.log.error({ err: error, type: event.type }, 'webhook publish failed')
    }
  }

  // ── The delivery engine ──────────────────────────────────────────────────

  /** Arms the poll loop. Separate from the constructor so tests sweep by hand. */
  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      void this.sweepOnce()
    }, this.pollMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Stops the loop and closes the store — an in-flight sweep finishes first. */
  async close(): Promise<void> {
    this.stop()
    await this.inFlight
    await this.store.close()
  }

  /**
   * One delivery pass. Exported for tests, run by the timer in production.
   * Failures of individual deliveries are outcomes, not errors of the sweep.
   */
  sweepOnce(): Promise<number> {
    if (this.inFlight) return Promise.resolve(0)
    const work = this.deliverBatch()
    this.inFlight = work
    return work.finally(() => { if (this.inFlight === work) this.inFlight = null })
  }

  private async deliverBatch(): Promise<number> {
    let attempted = 0
    try {
      const due = await this.store.dueDeliveries(this.now(), this.batchSize, (this.attemptTimeoutMs + 30_000) * this.batchSize + 30_000)
      for (const delivery of due) {
        attempted += 1
        await this.attempt(delivery)
      }
    } catch (error) {
      this.log.error({ err: error }, 'webhook delivery sweep failed')
    }
    return attempted
  }

  private async attempt(delivery: WebhookDeliveryRecord): Promise<void> {
    const endpoint = await this.store.getEndpoint(delivery.webhookId)
    if (endpoint === null) return // deleted between queue and attempt; nothing to do
    const timestampSeconds = Math.floor(this.now() / 1000)
    const signature = signWebhookPayload(endpoint.secret, timestampSeconds, delivery.payload)
    let responseStatus: number | null = null
    let errorText: string | null = null
    try {
      const response = await this.fetchImpl(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'corevelos-webhooks/1.0',
          [WEBHOOK_EVENT_HEADER]: delivery.eventType,
          [WEBHOOK_DELIVERY_HEADER]: delivery.deliveryId,
          [WEBHOOK_TIMESTAMP_HEADER]: String(timestampSeconds),
          [WEBHOOK_SIGNATURE_HEADER]: signature,
        },
        body: delivery.payload,
        signal: AbortSignal.timeout(this.attemptTimeoutMs),
      })
      responseStatus = response.status
    } catch (error) {
      // The fetch message can carry the URL; delivery ids are the safe handle.
      errorText = error instanceof Error ? error.name : String(error)
    }

    const delivered = responseStatus !== null && responseStatus >= 200 && responseStatus < 300
    const attempts = delivery.attempts + 1
    // Delivered, or the schedule is exhausted: settled either way.
    const nextAttemptAt =
      delivered || attempts >= this.backoffScheduleMs.length ? null : this.now() + this.backoffScheduleMs[attempts]!
    await this.store.markAttempt(delivery.deliveryId, {
      claimToken: delivery.claimToken!,
      responseStatus,
      error: errorText,
      delivered,
      nextAttemptAt,
      now: this.now(),
    })
    if (delivered) {
      this.log.info({ deliveryId: delivery.deliveryId, webhookId: delivery.webhookId, status: responseStatus }, 'webhook delivered')
    } else if (nextAttemptAt === null) {
      this.log.warn({ deliveryId: delivery.deliveryId, webhookId: delivery.webhookId, responseStatus, error: errorText }, 'webhook delivery failed permanently')
    }
  }
}

/** `${createdAtMs}:${deliveryId}` — opaque to the client, keyset-stable for us. */
function decodeCursor(cursor: string | undefined): { createdAt: number; deliveryId: string } | undefined {
  if (cursor === undefined) return undefined
  const separator = cursor.lastIndexOf(':')
  if (separator <= 0) return undefined
  const createdAt = Number(cursor.slice(0, separator))
  const deliveryId = cursor.slice(separator + 1)
  if (!Number.isFinite(createdAt) || deliveryId === '') return undefined
  return { createdAt, deliveryId }
}

/** Public DTO shape for a delivery — everything except the payload bytes. */
export function deliveryToDto(record: WebhookDeliveryRecord) {
  return {
    deliveryId: record.deliveryId,
    webhookId: record.webhookId,
    eventId: record.eventId,
    eventType: record.eventType,
    status: record.status,
    attempts: record.attempts,
    lastResponseStatus: record.lastResponseStatus,
    lastError: record.lastError,
    createdAt: iso(record.createdAt)!,
    deliveredAt: iso(record.deliveredAt),
    nextAttemptAt: iso(record.nextAttemptAt),
  }
}

/** Public DTO shape for an endpoint — everything except the secret. */
export function endpointToDto(record: WebhookEndpointRecord) {
  return {
    webhookId: record.webhookId,
    url: record.url,
    events: record.events,
    description: record.description,
    projectId: record.projectId,
    createdAt: iso(record.createdAt)!,
    updatedAt: iso(record.updatedAt)!,
  }
}

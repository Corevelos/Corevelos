/**
 * Webhook endpoint and delivery storage (Postgres).
 *
 * A faithful port of `SqliteWebhookStore`: the same SQL shape, the same keyset
 * pagination, the same delivery lifecycle. The differences are exactly the
 * driver's: `?`→`$n` placeholders and `await` on every call because `pg` is
 * asynchronous where `node:sqlite` was not. Schema is owned by the migrations
 * (`migrations/0004_webhooks.sql`) — this file no longer creates tables.
 *
 * The signing secret is stored in the clear, and that is deliberate: unlike an
 * API key, whose only job is to be *verified*, the webhook secret's only job
 * is to be *used* — every delivery is HMAC-signed with it. It is not
 * derivable, only holdable, the same posture as the traffic-token store.
 *
 * Deliveries snapshot the exact payload bytes at queue time, so a later URL or
 * secret rotation never rewrites what a redelivery sends — history is
 * append-only, and a redeliver is a new row, never an edit.
 *
 * BIGINT columns (epoch-ms `created_at`/`updated_at`/`next_attempt_at`/
 * `delivered_at`) and `COUNT(*)` come back from `pg` as strings; `num()` /
 * `nullableNum()` funnel them back to JavaScript numbers — the same numbers the
 * SQLite adapter produced. `last_response_status` is INTEGER (an HTTP status,
 * not money or a timestamp) so it arrives as a number already, but running it
 * through `nullableNum` is harmless and safe.
 */
import { randomUUID } from 'node:crypto'
import type { WebhookDeliveryStatus, WebhookEventType } from '@corevelos/contract'

import type { Db } from '../db/pool.js'
import { newDeliveryId } from './events.js'

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

export interface WebhookEndpointRecord {
  webhookId: string
  subjectId: string
  url: string
  events: WebhookEventType[]
  secret: string
  description: string | null
  /** The project the endpoint is scoped to, or null for a workspace-wide one. */
  projectId: string | null
  createdAt: number
  updatedAt: number
}

export interface WebhookDeliveryRecord {
  deliveryId: string
  webhookId: string
  eventId: string
  eventType: WebhookEventType
  /** The exact JSON body that was queued — what redelivery re-sends. */
  payload: string
  status: WebhookDeliveryStatus
  attempts: number
  nextAttemptAt: number | null
  lastResponseStatus: number | null
  lastError: string | null
  createdAt: number
  deliveredAt: number | null
  claimToken?: string
}

export interface CreateEndpointInput {
  webhookId: string
  subjectId: string
  url: string
  events: WebhookEventType[]
  secret: string
  description: string | null
  projectId: string | null
  now: number
}

export interface CreateDeliveryInput {
  deliveryId: string
  webhookId: string
  eventId: string
  eventType: WebhookEventType
  payload: string
  dueAt: number
  now: number
}

export interface UpdateEndpointInput {
  url?: string
  events?: WebhookEventType[]
  description?: string | null
  now: number
}

export interface WebhookStore {
  readonly kind: 'memory' | 'sqlite' | 'postgres'
  createEndpoint(input: CreateEndpointInput): Promise<void>
  getEndpoint(webhookId: string): Promise<WebhookEndpointRecord | null>
  listEndpoints(subjectId: string): Promise<WebhookEndpointRecord[]>
  /** Endpoints matching a subject and event type — the delivery fan-out. */
  matchingEndpoints(subjectId: string, eventType: WebhookEventType, projectId: string | null): Promise<WebhookEndpointRecord[]>
  countEndpoints(subjectId: string): Promise<number>
  updateEndpoint(webhookId: string, input: UpdateEndpointInput): Promise<WebhookEndpointRecord | null>
  /** Replaces the signing secret; the old one stops being readable, period. */
  replaceSecret(webhookId: string, secret: string, now: number): Promise<void>
  deleteEndpoint(webhookId: string): Promise<boolean>
  /** Deletes a webhook's deliveries along with it — no orphans. */
  deleteDeliveriesFor(webhookId: string): Promise<number>
  createDelivery(input: CreateDeliveryInput): Promise<void>
  /** Queue the complete fan-out in one statement, without fetching secrets. */
  queueEvent?(input: Omit<CreateDeliveryInput, 'deliveryId' | 'webhookId'> & { subjectId: string; projectId: string | null }): Promise<number>
  getDelivery(deliveryId: string): Promise<WebhookDeliveryRecord | null>
  /** Due, unsettled deliveries — `pending` rows whose next attempt has arrived. */
  dueDeliveries(now: number, limit: number, leaseMs?: number): Promise<WebhookDeliveryRecord[]>
  /** Records one attempt's outcome and schedules (or settles) the next. */
  markAttempt(
    deliveryId: string,
    outcome: { responseStatus: number | null; error: string | null; delivered: boolean; nextAttemptAt: number | null; now: number; claimToken: string },
  ): Promise<void>
  listDeliveries(
    webhookId: string,
    options: { status?: WebhookDeliveryStatus; limit: number; beforeCreatedAt?: number; beforeId?: string },
  ): Promise<{ deliveries: WebhookDeliveryRecord[]; nextCursor: string | undefined }>
  close(): Promise<void>
}

const toEndpoint = (row: Row): WebhookEndpointRecord => ({
  webhookId: str(row.webhook_id),
  subjectId: str(row.subject_id),
  url: str(row.url),
  events: JSON.parse(str(row.events)) as WebhookEventType[],
  secret: str(row.secret),
  description: nullableStr(row.description),
  projectId: nullableStr(row.project_id),
  createdAt: num(row.created_at),
  updatedAt: num(row.updated_at),
})

const toDelivery = (row: Row): WebhookDeliveryRecord => ({
  deliveryId: str(row.delivery_id),
  webhookId: str(row.webhook_id),
  eventId: str(row.event_id),
  eventType: str(row.event_type) as WebhookEventType,
  payload: str(row.payload),
  status: str(row.status) as WebhookDeliveryStatus,
  attempts: num(row.attempts),
  nextAttemptAt: nullableNum(row.next_attempt_at),
  lastResponseStatus: nullableNum(row.last_response_status),
  lastError: nullableStr(row.last_error),
  createdAt: num(row.created_at),
  deliveredAt: nullableNum(row.delivered_at),
  ...(row.claim_token == null ? {} : { claimToken: str(row.claim_token) }),
})

export interface PgWebhookStoreOptions {
  db: Db
}

export class PgWebhookStore implements WebhookStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async createEndpoint(input: CreateEndpointInput): Promise<void> {
    await this.db.query(
      `INSERT INTO webhook_endpoints
         (webhook_id, subject_id, url, events, secret, description, project_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        input.webhookId,
        input.subjectId,
        input.url,
        JSON.stringify(input.events),
        input.secret,
        input.description,
        input.projectId,
        input.now,
        input.now,
      ],
    )
  }

  async getEndpoint(webhookId: string): Promise<WebhookEndpointRecord | null> {
    const result = await this.db.query('SELECT * FROM webhook_endpoints WHERE webhook_id = $1', [webhookId])
    return result.rows[0] === undefined ? null : toEndpoint(result.rows[0])
  }

  async listEndpoints(subjectId: string): Promise<WebhookEndpointRecord[]> {
    const result = await this.db.query(
      'SELECT * FROM webhook_endpoints WHERE subject_id = $1 ORDER BY created_at ASC, webhook_id ASC',
      [subjectId],
    )
    return result.rows.map(toEndpoint)
  }

  async matchingEndpoints(
    subjectId: string,
    eventType: WebhookEventType,
    projectId: string | null,
  ): Promise<WebhookEndpointRecord[]> {
    const endpoints = await this.listEndpoints(subjectId)
    return endpoints.filter(
      (endpoint) =>
        endpoint.events.includes(eventType) &&
        // Workspace-wide endpoints (null) receive everything; a project-scoped
        // endpoint receives only its project's events. An account event (no
        // project) therefore reaches only workspace-wide endpoints.
        (endpoint.projectId === null || endpoint.projectId === projectId),
    )
  }

  async countEndpoints(subjectId: string): Promise<number> {
    const result = await this.db.query('SELECT COUNT(*) AS n FROM webhook_endpoints WHERE subject_id = $1', [subjectId])
    // pg returns COUNT(*) as a string; callers count, they do not index.
    return num((result.rows[0] ?? { n: 0 }).n)
  }

  async updateEndpoint(webhookId: string, input: UpdateEndpointInput): Promise<WebhookEndpointRecord | null> {
    const current = await this.getEndpoint(webhookId)
    if (current === null) return null
    await this.db.query(
      'UPDATE webhook_endpoints SET url = $1, events = $2, description = $3, updated_at = $4 WHERE webhook_id = $5',
      [
        input.url ?? current.url,
        JSON.stringify(input.events ?? current.events),
        input.description === undefined ? current.description : input.description,
        input.now,
        webhookId,
      ],
    )
    return this.getEndpoint(webhookId)
  }

  async replaceSecret(webhookId: string, secret: string, now: number): Promise<void> {
    await this.db.query('UPDATE webhook_endpoints SET secret = $1, updated_at = $2 WHERE webhook_id = $3', [
      secret,
      now,
      webhookId,
    ])
  }

  async deleteEndpoint(webhookId: string): Promise<boolean> {
    const result = await this.db.query('DELETE FROM webhook_endpoints WHERE webhook_id = $1', [webhookId])
    return result.rowCount > 0
  }

  async deleteDeliveriesFor(webhookId: string): Promise<number> {
    const result = await this.db.query('DELETE FROM webhook_deliveries WHERE webhook_id = $1', [webhookId])
    return result.rowCount
  }

  async createDelivery(input: CreateDeliveryInput): Promise<void> {
    await this.db.query(
      `INSERT INTO webhook_deliveries
         (delivery_id, webhook_id, event_id, event_type, payload, status, attempts, next_attempt_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8)`,
      [input.deliveryId, input.webhookId, input.eventId, input.eventType, input.payload, 'pending', input.dueAt, input.now],
    )
  }

  async queueEvent(input: Omit<CreateDeliveryInput, 'deliveryId' | 'webhookId'> & { subjectId: string; projectId: string | null }): Promise<number> {
    // Generate ids through the same contract-pinned generator as redeliveries.
    // The former SQL UUID expression emitted 32 hex characters after `dlv_`,
    // while the public params schema accepts 16 base62 characters; lifecycle
    // deliveries therefore listed correctly but could not be redelivered.
    return this.db.withTransaction(async (tx) => {
      const endpoints = await tx.query<{ webhook_id: string }>(`SELECT webhook_id FROM webhook_endpoints
        WHERE subject_id=$1 AND events::jsonb ? $2 AND (project_id IS NULL OR project_id=$3)
        FOR SHARE`, [input.subjectId,input.eventType,input.projectId])
      if (endpoints.rowCount === 0) return 0
      const params: unknown[] = []
      const values = endpoints.rows.map(({ webhook_id }, index) => {
        const offset = index * 8
        params.push(newDeliveryId(), webhook_id, input.eventId, input.eventType, input.payload, 'pending', input.dueAt, input.now)
        return `($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4},$${offset + 5},$${offset + 6},0,$${offset + 7},$${offset + 8})`
      })
      const inserted = await tx.query(`INSERT INTO webhook_deliveries
        (delivery_id,webhook_id,event_id,event_type,payload,status,attempts,next_attempt_at,created_at)
        VALUES ${values.join(',')}`, params)
      return inserted.rowCount ?? 0
    })
  }

  async getDelivery(deliveryId: string): Promise<WebhookDeliveryRecord | null> {
    const result = await this.db.query('SELECT * FROM webhook_deliveries WHERE delivery_id = $1', [deliveryId])
    return result.rows[0] === undefined ? null : toDelivery(result.rows[0])
  }

  async dueDeliveries(now: number, limit: number, leaseMs = 300_000): Promise<WebhookDeliveryRecord[]> {
    const result = await this.db.query(
      `WITH due AS (
         SELECT delivery_id FROM webhook_deliveries
         WHERE status='pending' AND next_attempt_at<=$1
           AND (claimed_until_ms IS NULL OR claimed_until_ms<=$1)
         ORDER BY next_attempt_at ASC,delivery_id ASC LIMIT $2 FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_deliveries d SET claim_token=$3,claimed_until_ms=$4
       FROM due WHERE d.delivery_id=due.delivery_id RETURNING d.*`,
      [now, limit, randomUUID(), now + leaseMs],
    )
    // UPDATE RETURNING has no ordering guarantee; preserve stable delivery order.
    return result.rows.map(toDelivery).sort((a,b) => (a.nextAttemptAt ?? 0)-(b.nextAttemptAt ?? 0) || a.deliveryId.localeCompare(b.deliveryId))
  }

  async markAttempt(
    deliveryId: string,
    outcome: { responseStatus: number | null; error: string | null; delivered: boolean; nextAttemptAt: number | null; now: number; claimToken: string },
  ): Promise<void> {
    await this.db.query(
      `UPDATE webhook_deliveries
          SET attempts = attempts + 1, status = $1, next_attempt_at = $2,
              last_response_status = $3, last_error = $4, delivered_at = $5,
              claim_token=NULL, claimed_until_ms=NULL
        WHERE delivery_id = $6 AND claim_token=$7 AND status='pending'`,
      [
        outcome.delivered ? 'delivered' : outcome.nextAttemptAt === null ? 'failed' : 'pending',
        outcome.nextAttemptAt,
        outcome.responseStatus,
        outcome.error,
        outcome.delivered ? outcome.now : null,
        deliveryId,
        outcome.claimToken,
      ],
    )
  }

  async listDeliveries(
    webhookId: string,
    options: { status?: WebhookDeliveryStatus; limit: number; beforeCreatedAt?: number; beforeId?: string },
  ): Promise<{ deliveries: WebhookDeliveryRecord[]; nextCursor: string | undefined }> {
    // Keyset pagination on (created_at, delivery_id): the pair is unique, so a
    // cursor is stable no matter what gets delivered in between pages.
    const params: (string | number)[] = []
    const bind = (value: string | number): string => {
      params.push(value)
      return `$${params.length}`
    }
    const where: string[] = [`webhook_id = ${bind(webhookId)}`]
    if (options.status !== undefined) {
      where.push(`status = ${bind(options.status)}`)
    }
    if (options.beforeCreatedAt !== undefined) {
      const before = bind(options.beforeCreatedAt)
      where.push(`(created_at < ${before} OR (created_at = ${before} AND delivery_id < ${bind(options.beforeId ?? '')}))`)
    }
    const limitPlaceholder = bind(options.limit + 1)
    const result = await this.db.query(
      `SELECT * FROM webhook_deliveries WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, delivery_id DESC LIMIT ${limitPlaceholder}`,
      params,
    )
    const page = result.rows.slice(0, options.limit).map(toDelivery)
    const nextCursor =
      result.rows.length > options.limit ? `${page.at(-1)!.createdAt}:${page.at(-1)!.deliveryId}` : undefined
    return { deliveries: page, nextCursor }
  }

  // The shared pool's lifecycle belongs to the Db (owned by servicesPlugin's
  // onClose), never to a single store — several stores share one pool.
  async close(): Promise<void> {}
}

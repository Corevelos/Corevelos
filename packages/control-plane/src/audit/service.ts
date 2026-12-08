/**
 * The audit service: what gets remembered, and how it is read back.
 *
 * Recording is *post-success and never-throwing*, in that order. An audit row
 * is written only after the action it describes actually happened (a create
 * that 500s writes nothing), and a failure to write it is logged and
 * swallowed — an audit store that is full must not take the control plane's
 * ability to create sandboxes down with it. That asymmetry is deliberate:
 * losing an audit row is an incident; losing a customer's create is an
 * outage.
 *
 * Reading is operator-only, newest-first, cursor-paged — the route owns the
 * gate, this service owns the truth of the shape.
 */
import type { FastifyBaseLogger } from 'fastify'

import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import { PgAuditStore, type AuditRow } from './store.js'

/** What one recorded action looked like to the layer that performed it. */
export interface AuditEntryInput {
  action: string
  resourceType:
    | 'sandbox'
    | 'hosted_service'
    | 'github_installation'
    | 'snapshot'
    | 'template'
    | 'api_key'
    | 'webhook_endpoint'
    | 'schedule'
    | 'project'
    | 'project_member'
    | 'velos_conversation'
    | (string & {})
    | 'velos_credential'
    | 'ai_model'
    | 'ai_request'
  resourceId: string
  /** Telling context only — names and counts. Never a credential. */
  details?: Record<string, unknown>
}

/**
 * The seam other services record through.
 *
 * An interface rather than the class so the sandbox service, the key routes
 * and the webhook routes can be handed the real thing in production and
 * nothing (or a recorder of their own) in tests — and so `CubeSandboxService`
 * does not have to know how the log is stored, only that it exists.
 */
export interface AuditRecorder {
  record(user: AuthenticatedUser, entry: AuditEntryInput): void
}

/** The no-op, for constructions that have no audit trail (isolated tests). */
export const noopAudit: AuditRecorder = {
  record: () => {},
}

export interface ListAuditQuery {
  subjectId?: string
  action?: string
  resourceType?: string
  resourceId?: string
  actorKeyId?: string
  fromMs?: number
  toMs?: number
  beforeId?: number
  limit: number
}

export interface AuditServiceOptions {
  store: PgAuditStore
  logger: FastifyBaseLogger
  now?: () => number
}

export class AuditService implements AuditRecorder {
  private readonly store: PgAuditStore
  private readonly log: FastifyBaseLogger
  private readonly now: () => number
  private readonly pending = new Set<Promise<void>>()

  constructor(options: AuditServiceOptions) {
    this.store = options.store
    this.log = options.logger
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Appends one action. The signature stays synchronous and fire-and-forget:
   * the Postgres insert is async now, but callers record *after* the action
   * succeeded and must not be made to await their own audit row. The returned
   * promise is deliberately not awaited — its rejection is caught and logged,
   * preserving the never-throwing contract (losing a row is an incident, taking
   * the control plane down over one is an outage).
   */
  record(user: AuthenticatedUser, entry: AuditEntryInput): void {
    const write = this.store
      .insert({
        occurredAtMs: this.now(),
        subjectId: user.sub,
        organizationId: user.organizationId ?? null,
        actorKind: user.viaApiKey === true ? 'api_key' : 'session',
        actorKeyId: user.apiKeyId ?? null,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        details: JSON.stringify({ ...entry.details, ...(user.velosConversationId ? { velosConversationId: user.velosConversationId } : {}) }),
      })
      .then(() => {})
      .catch((error: unknown) => {
        // Swallowed on purpose. See the file header: the action already
        // happened, the customer already has their answer, and the control
        // plane's availability outranks its own record-keeping. The warn is
        // loud because a silent gap in an audit log is worse than a logged one.
        this.log.warn({ err: error, action: entry.action }, 'audit record could not be written')
      })
      .finally(() => { this.pending.delete(write) })
    this.pending.add(write)
  }

  /** Wait for writes already accepted by this process, including at shutdown. */
  async flush(): Promise<void> {
    await Promise.all([...this.pending])
  }

  /**
   * One page, newest first, and the cursor for the next — absent when this
   * page is the last. Row ids double as cursors, which keeps the page stable
   * even as new rows arrive: a new event lands *above* the cursor, never in
   * the gap it has already read past.
   */
  async list(query: ListAuditQuery): Promise<{ events: AuditRow[]; nextToken?: string }> {
    // Recording stays off the customer's response path. An explicit operator
    // read waits for earlier writes instead of racing a distant database.
    await this.flush()
    const rows = await this.store.list({
      subjectId: query.subjectId,
      action: query.action,
      resourceType: query.resourceType,
      resourceId: query.resourceId,
      actorKeyId: query.actorKeyId,
      fromMs: query.fromMs,
      toMs: query.toMs,
      beforeId: query.beforeId,
      limit: query.limit,
    })
    if (rows.length <= query.limit) return { events: rows }
    return { events: rows.slice(0, query.limit), nextToken: String(rows[query.limit - 1]!.id) }
  }

  async close(): Promise<void> {
    await this.flush()
    await this.store.close()
  }
}

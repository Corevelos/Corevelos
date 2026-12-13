/**
 * The lifecycle-event publisher port — the only thing `CubeSandboxService` and
 * the billing reconciler are allowed to know about webhooks.
 *
 * The `BillingHooks` precedent, applied again: a narrow interface the sandbox
 * service takes as an optional dependency with a noop default, so (a) the
 * service is constructible with no webhook machinery at all, which is how
 * every existing route test runs untouched, (b) a test that cares can assert
 * on recorded calls without a store, and (c) the dependency direction stays
 * one-way — the webhooks module knows about sandboxes, sandboxes never learn
 * about delivery.
 *
 * `publish` returns a promise and never throws. A webhook store fault must
 * degrade event delivery, never a sandbox operation, so the implementation
 * catches everything and logs. Callers await it so the pending delivery row is
 * durably enqueued before the operation reports success — the guarantee the
 * synchronous SQLite store gave for free, now made explicit over async
 * Postgres. Awaiting a never-throwing enqueue cannot fail the caller; it only
 * couples the local write's latency, exactly as the synchronous store did.
 */
import type { FastifyBaseLogger } from 'fastify'

import type { WebhookEventType } from '@corevelos/contract'

/** What a transition hands the publisher. Identifiers, never sandbox state. */
export interface LifecycleEvent {
  readonly type: WebhookEventType
  /** The billing subject whose resource transitioned — `organizationId ?? sub`. */
  readonly subjectId: string
  /**
   * The project the transitioned resource belongs to, when it has one. Dispatch
   * routes a project-scoped endpoint only its project's events; a workspace-wide
   * endpoint gets everything. Omitted (an account event with no project) reaches
   * only workspace-wide endpoints.
   */
  readonly projectId?: string | null
  readonly sandboxId?: string
  readonly snapshotId?: string
  readonly databaseId?: string
  /** Extra per-type facts that cost nothing to carry (e.g. a fork's parent). */
  readonly extra?: Record<string, string>
  /** ISO-8601. Defaults to "now" when omitted, which is every emission site. */
  readonly occurredAt?: string
}

export interface LifecycleEventPublisher {
  /**
   * Durably enqueues delivery of the event to every matching endpoint, then
   * resolves. Never throws. Await it to guarantee the pending delivery is
   * persisted before the operation returns.
   */
  publish(event: LifecycleEvent): Promise<void>
}

/**
 * Webhooks off, or not wired in. The no-op must exist for the same reason
 * `noopBillingHooks` does: the sandbox service is constructed without the
 * publisher everywhere except the one wiring that has a store.
 */
export const noopLifecycleEvents: LifecycleEventPublisher = {
  publish: async () => {},
}

/**
 * A recorder for tests: assertions read the array, not mock call metadata.
 * The push runs synchronously before the returned promise settles, so a test
 * may read `events` immediately after an awaited publish.
 */
export class RecordingLifecycleEvents implements LifecycleEventPublisher {
  readonly events: LifecycleEvent[] = []
  async publish(event: LifecycleEvent): Promise<void> {
    this.events.push(event)
  }
}

/** Shared by the store and the service for id/secret generation. */
const BASE62_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** Unbiased base62, the same discipline as the key token generator. */
export function randomBase62(length: number): string {
  // 62 divides 248 exactly, so bytes below the bound map uniformly onto the
  // alphabet; everything above is rejected and redrawn.
  const crypto = globalThis.crypto
  let out = ''
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2))
    for (const byte of bytes) {
      if (byte >= 248) continue
      out += BASE62_ALPHABET[byte % 62]!
      if (out.length === length) break
    }
  }
  return out
}

/** Event ids are `evt_` + 16 base62 chars — an opaque handle, not a secret. */
export function newEventId(): string {
  return `evt_${randomBase62(16)}`
}

/** Delivery ids share the shape so a log line names its row either way. */
export function newDeliveryId(): string {
  return `dlv_${randomBase62(16)}`
}

/** A log-friendly rendering that never includes payload or secret. */
export function describeEvent(event: LifecycleEvent, logger: FastifyBaseLogger): void {
  logger.debug({ type: event.type, subjectId: event.subjectId, sandboxId: event.sandboxId }, 'lifecycle event published')
}

/**
 * Idempotency keys: safe retries for the two operations whose retry is
 * expensive — sandbox create and fork.
 *
 * The contract with the client is Stripe's: send a random
 * `Idempotency-Key` header; the first request executes and its *exact*
 * response is remembered for the key's TTL (24h); a retry with the same key
 * and the same body gets that response back — including the one-time traffic
 * token, which is precisely what a client that lost the first response needs.
 * The same key with a *different* body is a client bug and answers 409, never
 * a silent second execution. A key whose request is still in flight answers
 * 409 too, because there is nothing true to say yet.
 *
 * A failed request releases its key: the retry re-attempts. Replaying a
 * failure would freeze a transient error (an upstream blip, a quota that has
 * since been drained) for 24 hours, which is the opposite of what a retry
 * is for.
 */
import { createHash, randomUUID } from 'node:crypto'

import type { FastifyBaseLogger } from 'fastify'

import { PgIdempotencyStore } from './store.js'
import { withoutRequestContext } from '../requestContext.js'

/** node-postgres tags a unique-violation with SQLSTATE 23505. */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

/** How long a completed response is replayable. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
/**
 * How long an in-flight claim may sit unanswered before a new request with
 * the same key may take it over — the process that held it died mid-request.
 */
export const IN_FLIGHT_TIMEOUT_MS = 2 * 60 * 1000

export type ClaimResult =
  | { kind: 'claimed'; claimToken: string }
  | { kind: 'replay'; statusCode: number; body: unknown }
  | { kind: 'conflict'; reason: 'reused' | 'in_progress' | 'legacy' }

export interface IdempotencyServiceOptions {
  store: PgIdempotencyStore
  logger: FastifyBaseLogger
  /** Overridable for tests; production uses the constants above. */
  ttlMs?: number
  inFlightTimeoutMs?: number
  /** The clock, for tests. Defaults to the wall clock. */
  now?: () => number
}

/**
 * The request fingerprint: what a key is bound to. Method and path because the
 * same key on different routes is as much a client bug as a different body;
 * the body as the parsed object, because a retry from the same client sends
 * the same wire and therefore parses to the same object.
 */
export function requestFingerprint(method: string, path: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method}\n${path}\n${JSON.stringify(body ?? null)}`)
    .digest('hex')
}

export class IdempotencyService {
  private sweeping: Promise<void> | undefined
  private lastSweepAt = -Infinity
  private readonly store: PgIdempotencyStore
  private readonly log: FastifyBaseLogger
  private readonly ttlMs: number
  private readonly inFlightTimeoutMs: number
  private readonly now: () => number

  constructor(options: IdempotencyServiceOptions) {
    this.store = options.store
    this.log = options.logger
    this.ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS
    this.inFlightTimeoutMs = options.inFlightTimeoutMs ?? IN_FLIGHT_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Quarantine pre-scope retry keys during rollout instead of replaying secrets or allocating twice. */
  async hasLegacyClaim(subjectId: string, key: string): Promise<boolean> {
    const record = await this.store.get(subjectId, key)
    return record !== undefined && this.now() - record.createdAtMs <= this.ttlMs
  }

  /**
   * Claim a key for a request. Exactly one caller gets `'claimed'`; everyone
   * else gets the first caller's answer or a refusal.
   */
  async claim(
    subjectId: string,
    key: string,
    fingerprint: string,
    legacySubjectId?: string,
  ): Promise<ClaimResult> {
    const nowMs = this.now()
    const claimToken = randomUUID()
    const fresh = {
      subjectId,
      key,
      fingerprint,
      state: 'in_flight' as const,
      statusCode: null,
      responseBody: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      claimToken,
    }
    const available = await this.store.insertAvailable(fresh, nowMs - this.ttlMs, legacySubjectId)
    if (available === 'legacy') return { kind: 'conflict', reason: 'legacy' }
    if (available === 'claimed') {
      // Collection is maintenance, rather than another round trip that every
      // sandbox create must wait for. Reusing an expired key is already atomic.
      if (!this.sweeping && nowMs - this.lastSweepAt >= 60000) {
        this.lastSweepAt = nowMs
        this.sweeping = withoutRequestContext(() => this.store.deleteExpired(nowMs, this.ttlMs))
          .catch(() => this.log.warn('Idempotency expiry collection deferred'))
          .finally(() => {
            this.sweeping = undefined
          })
      }
      return { kind: 'claimed', claimToken }
    }

    const existing = await this.store.get(subjectId, key)
    if (existing === undefined) {
      // The read-then-insert is no longer atomic the way the synchronous SQLite
      // store made it: two concurrent first requests for the same key can both
      // see `undefined` here. The `(subject_id, key)` primary key is the real
      // arbiter — the loser's INSERT raises 23505, which is exactly a live
      // in-flight duplicate, so it answers the same 409 a serialized claim would.
      try {
        await this.store.insertClaim({
          subjectId,
          key,
          fingerprint,
          state: 'in_flight',
          statusCode: null,
          responseBody: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          claimToken,
        })
        return { kind: 'claimed', claimToken }
      } catch (error) {
        if (isUniqueViolation(error)) return { kind: 'conflict', reason: 'in_progress' }
        throw error
      }
    }

    // A different request under a used key is a client bug. Answer it loudly:
    // silently executing would double-create, silently replaying would answer
    // a question that was not asked.
    if (existing.fingerprint !== fingerprint) return { kind: 'conflict', reason: 'reused' }

    if (existing.state === 'done') {
      return {
        kind: 'replay',
        statusCode: existing.statusCode ?? 201,
        body: existing.responseBody === null ? null : (JSON.parse(existing.responseBody) as unknown),
      }
    }

    // In flight. Stalled claims (their process died) are taken over; a live
    // one is waited out by the client, not by us.
    if (nowMs - existing.updatedAtMs > this.inFlightTimeoutMs) {
      const taken = await this.store.takeOver(
        {
          subjectId,
          key,
          fingerprint,
          state: 'in_flight',
          statusCode: null,
          responseBody: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          claimToken,
        },
        existing,
      )
      if (!taken) return { kind: 'conflict', reason: 'in_progress' }
      this.log.warn({ subjectId }, 'idempotency claim taken over after an in-flight timeout')
      return { kind: 'claimed', claimToken }
    }
    return { kind: 'conflict', reason: 'in_progress' }
  }

  /** Record the response a future retry of this key will receive. */
  async complete(
    subjectId: string,
    key: string,
    claimToken: string,
    statusCode: number,
    body: unknown,
  ): Promise<void> {
    if (
      !(await this.store.complete(
        subjectId,
        key,
        claimToken,
        statusCode,
        JSON.stringify(body ?? null),
        this.now(),
      ))
    )
      throw new Error('Idempotency claim ownership changed before completion')
  }

  /** Free the key after a failed request — a retry re-attempts. */
  async release(subjectId: string, key: string, claimToken: string): Promise<void> {
    await this.store.release(subjectId, key, claimToken)
  }

  /** Keep a legitimately slow live request out of the stalled-claim path. */
  keepAlive(subjectId: string, key: string, claimToken: string): () => Promise<void> {
    let pending: Promise<void> | undefined
    const timer = setInterval(
      () => {
        if (pending) return
        pending = this.store
          .renew(subjectId, key, claimToken, this.now())
          .then((owned) => {
            if (!owned) this.log.warn({ subjectId }, 'idempotency claim ownership lost')
          })
          .catch((err: unknown) => this.log.error({ err, subjectId }, 'idempotency claim renewal failed'))
          .finally(() => {
            pending = undefined
          })
      },
      Math.max(100, Math.floor(this.inFlightTimeoutMs / 3)),
    )
    timer.unref()
    return async () => {
      clearInterval(timer)
      await pending
    }
  }

  async close(): Promise<void> {
    await this.sweeping
    await this.store.close()
  }
}

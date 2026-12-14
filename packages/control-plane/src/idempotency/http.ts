/** Shared HTTP retry handling for sandbox and template allocation. */
import { createHash } from 'node:crypto'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { FastifyRequest } from 'fastify'
import { IdempotencyKeySchema } from '@corevelos/contract'
import { IdempotencyService, requestFingerprint } from './service.js'
import { badRequest, conflict } from '../errors.js'

/**
 * The `Idempotency-Key` header, when the caller sent one.
 *
 * Validate here as well as any route headers schema: the value is a
 * control-plane retry token, not part of the resource's shape — but the bound
 * itself (8–255 characters, so a key cannot be a degenerate collision farm)
 * lives in the contract like every other request bound, and is validated with
 * the contract's own schema. Absent is normal: the header opts a create into
 * retry safety on existing sandbox routes; template capture requires it.
 */
function readIdempotencyKey(request: FastifyRequest): string | undefined {
  const raw = request.headers['idempotency-key']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined || value === '') return undefined
  const parsed = IdempotencyKeySchema.safeParse(value)
  if (!parsed.success) {
    throw badRequest('The Idempotency-Key header must be a client-generated value of 8-255 characters.')
  }
  return parsed.data
}

/** Versioned namespace excludes historical subject-only responses. No credential secret is stored. */
export function idempotencyScope(user: AuthenticatedUser, projectId: string | null): string {
  return (
    'v2:' +
    createHash('sha256')
      .update(JSON.stringify([user.sub, user.organizationId ?? null, user.apiKeyId ?? 'session', projectId]))
      .digest('hex')
  )
}

/**
 * Runs one create-class request under the caller's `Idempotency-Key`, when sent.
 *
 * The caller supplies a credential/workspace/project namespace, bound to a
 * fingerprint of this exact request (method, path, body). First execution is remembered verbatim —
 * one-time traffic token included, because a client that lost the first
 * response is exactly who the one-time delivery exists for — and replayed for
 * the key's TTL to an authorized retry in that namespace with the same body. The same key with a different
 * body, or while the first request is still in flight, answers 409: never a
 * silent second execution. A failed request releases its key so the retry
 * re-attempts — replaying a transient failure for 24 hours would freeze the
 * error, which is the opposite of what a retry is for.
 *
 * Returns the response body and the status to send it under; replayed responses
 * carry the status they were stored with, which for these routes is always the
 * success status (failures release rather than store).
 */
export async function runIdempotent<T>(
  idempotency: IdempotencyService,
  subjectId: string,
  request: FastifyRequest,
  successStatus: number,
  run: () => Promise<T>,
  authorizeReplay: (body: T) => Promise<unknown>,
  legacySubjectId?: string,
): Promise<{ status: number; body: T }> {
  const key = readIdempotencyKey(request)
  if (key === undefined) return { status: successStatus, body: await run() }
  const claim = await idempotency.claim(
    subjectId,
    key,
    requestFingerprint(request.method, request.url, request.body),
    legacySubjectId,
  )
  if (claim.kind === 'replay') {
    await authorizeReplay(claim.body as T)
    return { status: claim.statusCode, body: claim.body as T }
  }
  if (claim.kind === 'conflict') {
    if (claim.reason === 'legacy')
      throw conflict(
        'This retry key predates the credential-scoping update. Check your existing resources before submitting a new allocation request.',
      )
    throw claim.reason === 'reused'
      ? conflict(
          'This idempotency key was already used with a different request. Keys are single-purpose: resend the original body to replay its response, or use a new key for a new request.',
        )
      : conflict(
          'A request with this idempotency key is still in flight. Retry with the same key and body; the completed response will be replayed.',
        )
  }
  const stopRenewing = idempotency.keepAlive(subjectId, key, claim.claimToken)
  try {
    let body: T
    try {
      body = await run()
    } catch (error) {
      await idempotency.release(subjectId, key, claim.claimToken).catch(() => {})
      throw error
    }
    // Once a resource exists, a failed persistence write must not free its key.
    await idempotency.complete(subjectId, key, claim.claimToken, successStatus, body)
    return { status: successStatus, body }
  } finally {
    await stopRenewing()
  }
}

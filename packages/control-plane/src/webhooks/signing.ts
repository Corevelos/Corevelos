/**
 * Webhook payload signing — the one file both sides of the wire share by
 * re-implementation: this one signs server-side, and each SDK ships its own
 * verifier with the same algorithm so a customer never hand-rolls a comparison.
 *
 * The scheme is the industry-standard one: an HMAC-SHA256 over
 * `${timestamp}.${rawBody}` keyed by the endpoint's `whsec_…` secret, sent as
 * `x-corevelos-signature: sha256=<hex>` alongside the timestamp it covers.
 * The timestamp is inside the MAC so a captured delivery cannot be replayed
 * later without detection (verify with a tolerance window).
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export const WEBHOOK_SIGNATURE_HEADER = 'x-corevelos-signature'
export const WEBHOOK_TIMESTAMP_HEADER = 'x-corevelos-timestamp'
export const WEBHOOK_EVENT_HEADER = 'x-corevelos-event'
export const WEBHOOK_DELIVERY_HEADER = 'x-corevelos-delivery'

/** Default replay window a verifier accepts, matching common practice. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300

/**
 * The signature over one delivery attempt. Deterministic in the secret, the
 * timestamp, and the exact body bytes — callers must pass the same string they
 * sent as the request body.
 */
export function signWebhookPayload(secret: string, timestampSeconds: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${body}`).digest('hex')
  return `sha256=${mac}`
}

/**
 * Verifies a delivery, the server-side twin of the SDK helpers.
 *
 * Timing-safe on the digest; the timestamp check is a plain numeric compare
 * because it is an input to the MAC, not a secret.
 */
export function verifyWebhookSignature(input: {
  secret: string
  timestampSeconds: number
  body: string
  signature: string
  toleranceSeconds?: number
}): boolean {
  const expected = signWebhookPayload(input.secret, input.timestampSeconds, input.body)
  const a = Buffer.from(expected)
  const b = Buffer.from(input.signature)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false
  const tolerance = input.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS
  return Math.abs(Date.now() / 1000 - input.timestampSeconds) <= tolerance
}

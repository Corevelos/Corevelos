/**
 * API key tokens: generation, parsing, and the at-rest digest.
 *
 * A token is `cv_<keyId>_<secret>` where both segments are base62. The keyId is
 * a lookup handle and is safe to display; the secret is 256 bits of CSPRNG
 * output and is never stored — only `hashSecret` of it is, an HMAC keyed by a
 * deployment pepper (`API_KEY_PEPPER`). The pepper means an attacker who gets
 * the key store alone (a leaked offsite backup, say — backups ship without
 * `.env`) can neither verify a guessed secret nor confirm a stolen one.
 *
 * Verification is constant-time on both legs: an unknown keyId still runs the
 * HMAC and a `timingSafeEqual` against a dummy digest, so the response timing
 * does not reveal whether the keyId existed.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import { API_KEY_ID_LENGTH, API_KEY_SECRET_LENGTH, API_KEY_TOKEN_REGEX } from '@corevelos/contract'

export { isApiKeyToken } from '@corevelos/contract'

/** `cv` for Corevelos; single prefix, so grep finds leaks in logs and configs. */
export const API_KEY_PREFIX = 'cv'
export const API_KEY_TOKEN_LENGTH =
  API_KEY_PREFIX.length + 1 + API_KEY_ID_LENGTH + 1 + API_KEY_SECRET_LENGTH

/** Base62: no lookalike problems to solve for a machine token, so all of it. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const ALPHABET_SIZE = 62
// 62 divides 248 exactly, so bytes below this bound map uniformly onto the
// alphabet; everything above is rejected and redrawn.
const UNBIASED_BYTE_MAX = 248

function randomBase62(length: number): string {
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= UNBIASED_BYTE_MAX) continue
      out += ALPHABET[byte % ALPHABET_SIZE]!
      if (out.length === length) break
    }
  }
  return out
}

export interface GeneratedApiKey {
  /** The public id segment. */
  keyId: string
  /** The secret segment — exists in memory only until it reaches the caller. */
  secret: string
  /** `cv_<keyId>_<secret>` — the complete bearer token. */
  token: string
  /** Digest to persist: HMAC-SHA256(pepper, secret), or plain SHA-256 without one. */
  secretHash: string
}

/** The digest stored in place of a secret. */
export function hashSecret(secret: string, pepper: string): string {
  const digest = pepper === '' ? createHash('sha256') : createHmac('sha256', pepper)
  return digest.update(secret, 'utf8').digest('hex')
}

/** A fresh key: 59 bits of keyId, 256 bits of secret, and the digest to store. */
export function generateApiKey(pepper: string): GeneratedApiKey {
  const keyId = randomBase62(API_KEY_ID_LENGTH)
  const secret = randomBase62(API_KEY_SECRET_LENGTH)
  return {
    keyId,
    secret,
    token: `${API_KEY_PREFIX}_${keyId}_${secret}`,
    secretHash: hashSecret(secret, pepper),
  }
}

/**
 * Splits a well-formed token. Returns `null` for anything else — the auth
 * plugin treats that as "not a key, try it as a JWT".
 */
export function parseApiKeyToken(token: string): { keyId: string; secret: string } | null {
  if (!API_KEY_TOKEN_REGEX.test(token)) return null
  const [prefix, keyId, secret] = token.split('_')
  if (prefix !== API_KEY_PREFIX || keyId === undefined || secret === undefined) return null
  return { keyId, secret }
}

/**
 * Constant-time comparison of a presented secret's digest against the stored
 * one. `storedHash === null` (unknown keyId) still HMACs and compares against a
 * dummy, so "no such key" and "wrong secret" cost the same and take the same
 * time — and the dummy is digested with the same pepper, so the unknown-keyId
 * path exercises the identical algorithm.
 */
export function secretMatches(
  presentedSecret: string,
  pepper: string,
  storedHash: string | null,
): boolean {
  const expected = Buffer.from(storedHash ?? hashSecret('0'.repeat(API_KEY_SECRET_LENGTH), pepper), 'hex')
  return timingSafeEqual(Buffer.from(hashSecret(presentedSecret, pepper), 'hex'), expected)
}

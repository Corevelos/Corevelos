/** AES-256-GCM protects recoverable agent server passwords. Inference secrets are stored only as HMAC hashes. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** The three parts of one encrypted value, as the `BYTEA` columns store them. */
export interface SealedSecret {
  iv: Buffer
  authTag: Buffer
  ciphertext: Buffer
}

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const KEY_BYTES = 32

export class VelosCipher {
  private readonly key: Buffer

  /**
   * @param masterKeyBase64 a 32-byte key, base64-encoded. Validated here, at
   * construction (boot), so a misconfigured key is a startup failure rather than
   * a surprise at the first credential write.
   */
  constructor(masterKeyBase64: string) {
    const key = Buffer.from(masterKeyBase64, 'base64')
    if (key.length !== KEY_BYTES) {
      throw new Error(
        `VELOS_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length}); ` +
          'generate one with `openssl rand -base64 32`',
      )
    }
    this.key = key
  }

  /** A throwaway 32-byte key, base64 — for dev/test when none is configured. */
  static ephemeralKey(): string {
    return randomBytes(KEY_BYTES).toString('base64')
  }

  seal(plaintext: string, context?: string): SealedSecret {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(ALGORITHM, this.key, iv)
    if (context !== undefined) cipher.setAAD(Buffer.from(context))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return { iv, authTag: cipher.getAuthTag(), ciphertext }
  }

  /** Throws if the key is wrong or the ciphertext/tag was tampered with. */
  open(sealed: SealedSecret, context?: string): string {
    const decipher = createDecipheriv(ALGORITHM, this.key, sealed.iv)
    decipher.setAuthTag(sealed.authTag)
    if (context !== undefined) decipher.setAAD(Buffer.from(context))
    const plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()])
    return plaintext.toString('utf8')
  }
}

/**
 * Encryption for swarm-held secrets (per-swarm/per-task harness env).
 *
 * The deployment's existing 32-byte master key (`VELOS_ENCRYPTION_KEY`) is
 * domain-separated with SHA-256 so a ciphertext produced here can never be
 * opened by the Velos credential cipher, and vice versa. The envelope is a
 * self-describing string (`v1.<iv>.<tag>.<ciphertext>`, base64url) stored in a
 * TEXT column so no binary driver handling is required.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const AAD = Buffer.from('corevelos-agent-swarm-secret:v1')

export interface SecretSealer {
  seal(plaintext: string): string
  open(envelope: string): string
}

export class SwarmSecretCipher implements SecretSealer {
  private readonly key: Buffer

  constructor(masterKeyBase64: string) {
    if (!masterKeyBase64) throw new Error('Agent swarm secret encryption requires VELOS_ENCRYPTION_KEY')
    this.key = createHash('sha256').update(`corevelos-agent-swarm-secret:v1:${masterKeyBase64}`).digest()
  }

  seal(plaintext: string): string {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(ALGORITHM, this.key, iv)
    cipher.setAAD(AAD)
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.')
  }

  open(envelope: string): string {
    const [version, iv, tag, ciphertext] = envelope.split('.')
    if (version !== 'v1' || iv === undefined || tag === undefined || ciphertext === undefined) {
      throw new Error('Unsupported agent secret envelope')
    }
    const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(iv, 'base64url'))
    decipher.setAAD(AAD)
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')
  }
}

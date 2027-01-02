/**
 * Authenticated encryption for agent credential secrets at rest.
 *
 * AES-256-GCM with a key domain-separated from other deployment key uses via
 * SHA-256. Envelope format: `v1.<iv-b64url>.<tag-b64url>.<ciphertext-b64url>`.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const PREFIX = 'v1'
const AAD = Buffer.from('corevelos-agent-credential:v1', 'utf8')

export interface SecretBox {
  seal(plaintext: string): string
  open(envelope: string): string
}

export class AgentCredentialCipher implements SecretBox {
  private readonly key: Buffer

  constructor(masterKey: string) {
    if (masterKey.length === 0) throw new Error('AgentCredentialCipher requires a non-empty master key')
    this.key = createHash('sha256').update(`corevelos-agent-credential:v1:${masterKey}`).digest()
  }

  seal(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(AAD)
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${PREFIX}.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`
  }

  open(envelope: string): string {
    const parts = envelope.split('.')
    if (parts.length !== 4 || parts[0] !== PREFIX) {
      throw new Error('Unsupported credential envelope format')
    }
    const iv = Buffer.from(parts[1] ?? '', 'base64url')
    const tag = Buffer.from(parts[2] ?? '', 'base64url')
    const ciphertext = Buffer.from(parts[3] ?? '', 'base64url')
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error('Malformed credential envelope')
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAAD(AAD)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }
}

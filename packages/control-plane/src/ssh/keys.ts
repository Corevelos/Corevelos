import { stripTrailingChar } from '../text-normalize.js'
/**
 * Ed25519 SSH key material.
 *
 * Direct SSH-over-WebSocket mode generates a fresh random keypair per token
 * grant; the private key is returned once and never stored. Per-sandbox host
 * keys are generated inside the guest and rotated on the first SSH grant.
 *
 * `ssh2` accepts OpenSSH-format private keys, so the Ed25519 seed is
 * encoded as an unencrypted `openssh-key-v1` private key here.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import ssh2 from 'ssh2'

const { utils: sshUtils } = ssh2

export interface SshEd25519KeyPair {
  /** Unencrypted OpenSSH private key (valid as an `ssh2` host/client key). */
  privateKey: string
  /** `ssh-ed25519 <base64> <comment>` in authorized_keys form. */
  publicKey: string
  /** The public key wire blob: string(type) + string(public key). */
  publicKeyBlob: Buffer
  /** OpenSSH SHA256 fingerprint of the public key blob. */
  fingerprint: string
}

export interface ParsedSshPublicKey {
  type: string
  /** Canonical authorized_keys form without options or comment. */
  publicKey: string
  publicKeyBlob: Buffer
  fingerprint: string
}

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value >>> 0)
  return out
}

function sshString(value: Buffer): Buffer {
  return Buffer.concat([uint32(value.length), value])
}

/** OpenSSH's SHA256 fingerprint spelling, shared by the token and key flows. */
export function sshFingerprint(publicKeyBlob: Buffer): string {
  return `SHA256:${stripTrailingChar(createHash('sha256').update(publicKeyBlob).digest('base64'), 61)}`
}

/**
 * Validate and canonicalize a customer-supplied OpenSSH public key.
 *
 * Accepts public keys only. The returned canonical line is what the SSH
 * authorization store keeps; comments/options are not part of the grant.
 */
export function parseSshPublicKey(raw: string): ParsedSshPublicKey | null {
  if (/PRIVATE KEY/i.test(raw)) return null
  let parsed: ReturnType<typeof sshUtils.parseKey>
  try {
    parsed = sshUtils.parseKey(raw.trim())
  } catch {
    return null
  }
  if (parsed instanceof Error || Array.isArray(parsed)) return null
  const type = parsed.type
  if (typeof type !== 'string' || type.length === 0) return null
  let publicKeyBlob: Buffer
  try {
    publicKeyBlob = parsed.getPublicSSH()
  } catch {
    return null
  }
  if (!Buffer.isBuffer(publicKeyBlob) || publicKeyBlob.length === 0) return null
  return {
    type,
    publicKey: `${type} ${publicKeyBlob.toString('base64')}`,
    publicKeyBlob,
    fingerprint: sshFingerprint(publicKeyBlob),
  }
}

function encodeSshEd25519Key(seed: Buffer, comment: string): SshEd25519KeyPair {
  const safeComment = comment.replace(/[\r\n\0]/g, ' ').trim() || 'corevelos-ssh'
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  })
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  const publicKeyRaw = spki.subarray(spki.length - 32)
  const publicKeyBlob = Buffer.concat([
    sshString(Buffer.from('ssh-ed25519')),
    sshString(publicKeyRaw),
  ])
  const check = createHmac('sha256', seed).update('corevelos:ssh-checkint').digest().readUInt32BE(0)
  const privateSection = Buffer.concat([
    uint32(check),
    uint32(check),
    sshString(Buffer.from('ssh-ed25519')),
    sshString(publicKeyRaw),
    sshString(Buffer.concat([seed, publicKeyRaw])),
    sshString(Buffer.from(safeComment)),
  ])
  const padding = (8 - (privateSection.length % 8)) % 8
  const paddedPrivateSection = Buffer.concat([
    privateSection,
    ...Array.from({ length: padding }, (_, index) => Buffer.from([index + 1])),
  ])
  const openSshPrivate = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    sshString(Buffer.from('none')),
    sshString(Buffer.from('none')),
    sshString(Buffer.alloc(0)),
    uint32(1),
    sshString(publicKeyBlob),
    sshString(paddedPrivateSection),
  ])
  const base64 = openSshPrivate.toString('base64').match(/.{1,70}/g)?.join('\n') ?? ''
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${base64}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${publicKeyBlob.toString('base64')} ${safeComment}`,
    publicKeyBlob,
    fingerprint: sshFingerprint(publicKeyBlob),
  }
}

/**
 * Generate a fresh random Ed25519 keypair for a direct SSH token grant.
 *
 * The 32-byte seed comes from the platform CSPRNG. The returned private key is
 * OpenSSH-encoded and delivered to the caller exactly once; it is never stored.
 */
export function generateSshEd25519KeyPair(comment = 'corevelos-ssh'): SshEd25519KeyPair {
  return encodeSshEd25519Key(randomBytes(32), comment)
}

/**
 * Deterministic SSH key material for the gateway.
 *
 * Both the gateway's client-facing host key and the per-sandbox key it uses to
 * reach a guest sshd are derived from one deployment secret with distinct
 * labels. Nothing private is persisted, every replica derives the same keys
 * from the same secret, and rotating the secret is a documented key rotation.
 *
 * `ssh2` accepts OpenSSH-format private keys, so the derived Ed25519 seed is
 * encoded as an unencrypted `openssh-key-v1` private key here.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey } from 'node:crypto'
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
  return `SHA256:${createHash('sha256').update(publicKeyBlob).digest('base64').replace(/=+$/, '')}`
}

/**
 * Validate and canonicalize a customer-supplied OpenSSH public key.
 *
 * Accepts public keys only. The returned canonical line is what the gateway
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

/**
 * Derive one Ed25519 key from `secret` and a caller-unique label.
 *
 * `label` must be a fixed domain-separation string (the gateway host key uses
 * one literal; a sandbox key includes the sandbox id). The secret is expected
 * to be high-entropy and deployment-wide, e.g. `API_KEY_PEPPER` or the optional
 * dedicated `SSH_GATEWAY_SECRET`.
 */
export function deriveSshEd25519Key(
  secret: string,
  label: string,
  comment = 'corevelos-ssh',
): SshEd25519KeyPair {
  if (secret.length < 16) {
    throw new Error('SSH gateway key derivation requires a deployment secret of at least 16 characters')
  }
  const safeComment = comment.replace(/[\r\n\0]/g, ' ').trim() || 'corevelos-ssh'
  const seed = createHmac('sha256', secret).update(label).digest()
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

/** The label used for the gateway's own client-facing host key. */
export const SSH_GATEWAY_HOST_KEY_LABEL = 'corevelos:ssh:gateway-host:v1'

/** The label used for the key the gateway uses to reach one sandbox's sshd. */
export function sshSandboxKeyLabel(sandboxId: string): string {
  return `corevelos:ssh:sandbox:v1:${sandboxId}`
}

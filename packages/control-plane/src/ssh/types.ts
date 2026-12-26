/** SSH access token prefix; the gateway advertises it only as an opaque username. */
export const SSH_ACCESS_TOKEN_PREFIX = 'cvssh_'

export type SshGrantKind = 'token' | 'key'

/** The gateway-facing view of an active per-sandbox grant. */
export interface SshGrant {
  id: string
  sandboxId: string
  kind: SshGrantKind
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  label: string | null
  /** Canonical OpenSSH public key for a key grant; absent for a token grant. */
  publicKey?: string
}

/** The internal destination the gateway connects to and the key it authenticates with. */
export interface SshTarget {
  sandboxId: string
  host: string
  port: number
  username: string
  /** OpenSSH-format private key derived for this sandbox. */
  privateKey: string
}

export interface SshSessionEvent {
  phase: 'open' | 'close'
  remoteAddress?: string
  durationMs?: number
}

/** Public endpoint details and key derivation material for one deployment. */
export interface SshGatewayServiceConfig {
  publicHost: string
  publicPort: number
  /** Guest account used by the gateway; SSH-ready templates allow root key login. */
  upstreamUser: string
  /** Guest SSH port, which the template must expose to the node. */
  upstreamPort: number
  /** Deployment secret for deterministic host and per-sandbox gateway keys. */
  secret: string
}

/** Minimal logger contract so isolated gateway tests need not create a Fastify app. */
export interface SshGatewayLogger {
  info(obj: Record<string, unknown>, message?: string): void
  warn(obj: Record<string, unknown>, message?: string): void
  error(obj: Record<string, unknown>, message?: string): void
}

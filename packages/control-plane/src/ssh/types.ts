/** Legacy SSH gateway token prefix; the gateway advertises it only as an opaque username. */
export const SSH_ACCESS_TOKEN_PREFIX = 'cvssh_'

export type SshGrantKind = 'token' | 'key'

/** The legacy gateway-facing view of an active per-sandbox grant. */
export interface SshGrant {
  id: string
  sandboxId: string
  kind: SshGrantKind
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  label: string | null
  /** Canonical OpenSSH public key for a key grant; absent for a legacy token grant. */
  publicKey?: string
}

/** Legacy gateway internal destination and the key it authenticates with. */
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

/** Legacy shared-gateway public endpoint and key derivation material. */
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

/**
 * Direct SSH-over-WebSocket configuration for one deployment.
 *
 * Clients reach the guest sshd through CubeProxy at
 * `wss://<wsPort>-<sandboxId>.<domain>`, exposed on `publicPort`.
 */
export interface SshAccessServiceConfig {
  /** Base E2B domain; WSS hosts are `<wsPort>-<sandboxId>.<domain>`. */
  domain: string
  /** Guest sshd port mapped by CubeProxy's `<port>-<sandboxId>.<domain>` routing. */
  wsPort: number
  /** Public port clients connect to (443 for TLS WebSocket behind the edge). */
  publicPort: number
  /** Guest account SSH clients authenticate as (default `root`). */
  username: string
  /** Recent failed SSH logins at or above this count trigger an audit alert (default 5). */
  authFailureAlertThreshold?: number
}

/** Minimal logger contract so isolated gateway tests need not create a Fastify app. */
export interface SshGatewayLogger {
  info(obj: Record<string, unknown>, message?: string): void
  warn(obj: Record<string, unknown>, message?: string): void
  error(obj: Record<string, unknown>, message?: string): void
}

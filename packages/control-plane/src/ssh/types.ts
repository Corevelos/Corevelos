/** SSH grant kind: an ephemeral token keypair or a customer-owned public key. */
export type SshGrantKind = 'token' | 'key'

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

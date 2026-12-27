import { z } from 'zod'

/**
 * Per-sandbox SSH access grants.
 *
 * Direct SSH-over-WebSocket mode (`SSH_ACCESS_ENABLED`) provisions credentials
 * into the guest's `/root/.ssh/authorized_keys` and clients connect through
 * CubeProxy's WebSocket SSH endpoint. A token grant is a freshly generated
 * OpenSSH keypair whose private key is returned exactly once (only a SHA-256
 * hash of it is stored); a key grant authorizes a customer-owned OpenSSH
 * public key. Neither shape is the Linux password used inside the guest.
 *
 * Legacy shared-gateway mode (`SSH_GATEWAY_ENABLED`) remains available for
 * self-hosted deployments, where a token is a one-line bearer credential used
 * as the SSH username at the deployment gateway. List responses describe
 * whichever mode the deployment enables.
 */

const SshGrantIdSchema = z.string().trim().min(1).max(128)
const SshLabelSchema = z.string().trim().min(1).max(80)
const SshTtlSchema = z.number().int().min(60).max(86_400)

export const SshTokenParamsSchema = z.object({
  sandboxId: z.string().trim().min(1).max(256),
  tokenId: SshGrantIdSchema,
})

export const SshKeyParamsSchema = z.object({
  sandboxId: z.string().trim().min(1).max(256),
  keyId: SshGrantIdSchema,
})

export const CreateSshTokenBodySchema = z
  .object({
    label: SshLabelSchema.optional(),
    ttlSeconds: SshTtlSchema
      .default(3600)
      .describe('Lifetime of the SSH token in seconds (default 3600s = 1h, max 86400s = 24h).'),
  })
  .strict()

export const CreateSshKeyBodySchema = z
  .object({
    label: SshLabelSchema.optional(),
    publicKey: z
      .string()
      .trim()
      .min(32)
      .max(16_384)
      .describe('An OpenSSH public key (for example ssh-ed25519 AAAA...), not a private key.'),
    ttlSeconds: SshTtlSchema
      .optional()
      .describe('Optional lifetime for the key grant; omit for no automatic expiry.'),
  })
  .strict()

const SshGrantBaseSchema = z.object({
  id: z.string(),
  sandboxId: z.string(),
  label: z.string().nullable(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
  lastUsedAt: z.string().datetime().nullable(),
  active: z.boolean(),
})

export const SshTokenSummarySchema = z.object({
  ...SshGrantBaseSchema.shape,
})

export const SshKeySummarySchema = z.object({
  ...SshGrantBaseSchema.shape,
  fingerprint: z.string(),
})

export const CreateSshTokenResponseSchema = z.object({
  record: SshTokenSummarySchema,
  /** One-time OpenSSH private key generated for this grant; never persisted or shown again. */
  privateKey: z.string(),
  /** WebSocket SSH host: `<wsPort>-<sandboxId>.<domain>`. */
  host: z.string(),
  /** Public port clients connect to (443 behind the managed edge). */
  port: z.number().int().min(1).max(65_535),
  /** Guest account the generated key is authorized for. */
  username: z.string(),
  /** Per-sandbox SSH host public key (`ssh-ed25519 ...`) that clients should pin in known_hosts. */
  hostKey: z.string().optional(),
  /** Command used as the client's SSH `ProxyCommand`. */
  proxyCommand: z.string(),
  /** Ready-to-use CLI command that connects with the one-time private key. */
  command: z.string(),
})

export const CreateSshKeyResponseSchema = z.object({
  record: SshKeySummarySchema,
  /** WebSocket SSH host: `<wsPort>-<sandboxId>.<domain>`. */
  host: z.string(),
  /** Public port clients connect to (443 behind the managed edge). */
  port: z.number().int().min(1).max(65_535),
  /** Guest account the customer key is authorized for. */
  username: z.string(),
  /** Per-sandbox SSH host public key (`ssh-ed25519 ...`) that clients should pin in known_hosts. */
  hostKey: z.string().optional(),
  /** Command used as the client's SSH `ProxyCommand`. */
  proxyCommand: z.string(),
  /** Example `ssh` invocation for the customer's own private key. */
  command: z.string(),
})

export const SshGatewayEndpointSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535),
})

/** Direct SSH-over-WebSocket endpoint and client command prefix for one sandbox. */
export const SshAccessEndpointSchema = z.object({
  domain: z.string(),
  wsPort: z.number().int(),
  publicPort: z.number().int(),
  username: z.string(),
  proxyCommand: z.string(),
})

/** One accepted or failed SSH login observed in the guest sshd auth log. */
export const SshAuthEventSchema = z.object({
  event: z.enum(['accepted', 'failed']),
  user: z.string().nullable(),
  fingerprint: z.string().nullable(),
  source: z.string().nullable(),
  reason: z.string().nullable(),
})

/** SSH session/auth audit snapshot for one sandbox. */
export const SshAccessAuditSchema = z.object({
  sandboxId: z.string(),
  username: z.string(),
  activeSessions: z.number().int().nonnegative(),
  accepted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  logAvailable: z.boolean(),
  recent: z.array(SshAuthEventSchema),
  alert: z.object({
    threshold: z.number().int().min(1),
    triggered: z.boolean(),
  }),
  checkedAt: z.string(),
})

export const ListSshTokensResponseSchema = z.object({
  items: z.array(SshTokenSummarySchema),
  /** Direct WebSocket SSH endpoint, when direct SSH access is enabled on this deployment. */
  sshAccess: SshAccessEndpointSchema.optional(),
  /** Legacy public gateway endpoint, when the shared SSH gateway is enabled. */
  gateway: SshGatewayEndpointSchema.optional(),
})

export const ListSshKeysResponseSchema = z.object({
  items: z.array(SshKeySummarySchema),
  /** Direct WebSocket SSH endpoint, when direct SSH access is enabled on this deployment. */
  sshAccess: SshAccessEndpointSchema.optional(),
  /** Legacy public gateway endpoint, when the shared SSH gateway is enabled. */
  gateway: SshGatewayEndpointSchema.optional(),
})

export const RevokeSshGrantResponseSchema = z.object({
  revoked: z.boolean(),
})

export const RevokeAllSshGrantsResponseSchema = z.object({
  revoked: z.number().int().nonnegative(),
})

export type CreateSshTokenBody = z.infer<typeof CreateSshTokenBodySchema>
export type CreateSshTokenBodyInput = z.input<typeof CreateSshTokenBodySchema>
export type CreateSshKeyBody = z.infer<typeof CreateSshKeyBodySchema>
export type CreateSshKeyBodyInput = z.input<typeof CreateSshKeyBodySchema>
export type SshGatewayEndpoint = z.infer<typeof SshGatewayEndpointSchema>
export type SshAccessEndpoint = z.infer<typeof SshAccessEndpointSchema>
export type SshAuthEvent = z.infer<typeof SshAuthEventSchema>
export type SshAccessAudit = z.infer<typeof SshAccessAuditSchema>
export type SshTokenSummary = z.infer<typeof SshTokenSummarySchema>
export type SshKeySummary = z.infer<typeof SshKeySummarySchema>
export type CreateSshTokenResponse = z.infer<typeof CreateSshTokenResponseSchema>
export type CreateSshKeyResponse = z.infer<typeof CreateSshKeyResponseSchema>
export type ListSshTokensResponse = z.infer<typeof ListSshTokensResponseSchema>
export type ListSshKeysResponse = z.infer<typeof ListSshKeysResponseSchema>
export type RevokeSshGrantResponse = z.infer<typeof RevokeSshGrantResponseSchema>
export type RevokeAllSshGrantsResponse = z.infer<typeof RevokeAllSshGrantsResponseSchema>

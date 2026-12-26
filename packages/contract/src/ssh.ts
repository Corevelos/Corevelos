import { z } from 'zod'

/**
 * Per-sandbox SSH access grants.
 *
 * A token is a one-line bearer credential used as the SSH username. A key grant
 * authorizes a customer's OpenSSH public key for the sandbox (the username is
 * the sandbox id). Neither shape is the Linux password used inside the guest:
 * the gateway authenticates the caller and connects to the sandbox with a
 * platform-managed key.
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
  token: z.string(),
  host: z.string(),
  port: z.number().int().min(1).max(65_535),
  username: z.string(),
  command: z.string(),
})

export const CreateSshKeyResponseSchema = z.object({
  record: SshKeySummarySchema,
  host: z.string(),
  port: z.number().int().min(1).max(65_535),
  username: z.string(),
})

export const SshGatewayEndpointSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535),
})

export const ListSshTokensResponseSchema = z.object({
  items: z.array(SshTokenSummarySchema),
  /** Public gateway endpoint, when SSH access is enabled on this deployment. */
  gateway: SshGatewayEndpointSchema.optional(),
})

export const ListSshKeysResponseSchema = z.object({
  items: z.array(SshKeySummarySchema),
  /** Public gateway endpoint, when SSH access is enabled on this deployment. */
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
export type SshTokenSummary = z.infer<typeof SshTokenSummarySchema>
export type SshKeySummary = z.infer<typeof SshKeySummarySchema>
export type CreateSshTokenResponse = z.infer<typeof CreateSshTokenResponseSchema>
export type CreateSshKeyResponse = z.infer<typeof CreateSshKeyResponseSchema>
export type ListSshTokensResponse = z.infer<typeof ListSshTokensResponseSchema>
export type ListSshKeysResponse = z.infer<typeof ListSshKeysResponseSchema>
export type RevokeSshGrantResponse = z.infer<typeof RevokeSshGrantResponseSchema>
export type RevokeAllSshGrantsResponse = z.infer<typeof RevokeAllSshGrantsResponseSchema>

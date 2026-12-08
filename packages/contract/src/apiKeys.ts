/**
 * API keys — machine credentials for the platform's REST and MCP surfaces.
 *
 * The token format is `cv_<keyId>_<secret>` — `keyId` is a public lookup
 * handle (10 base62 chars), the secret is 32 CSPRNG bytes in 43 base62 chars.
 * The charset matches bearer-token rules, so a key works through HTTP headers
 * and WebSocket PTY subprotocols unchanged.
 */
import { z } from 'zod'

import { IsoTimestampSchema } from './primitives.js'
import { ProjectIdSchema } from './projects.js'

/** Length of the key id segment — 10 base62 chars, ~59 bits. */
export const API_KEY_ID_LENGTH = 10
/** Length of the secret segment — 43 base62 chars, 256 bits of entropy. */
export const API_KEY_SECRET_LENGTH = 43

/** Strict shape distinguishing API keys from JWT or scoped sandbox tokens. */
export const API_KEY_TOKEN_REGEX = new RegExp(
  `^cv_[A-Za-z0-9]{${API_KEY_ID_LENGTH}}_[A-Za-z0-9]{${API_KEY_SECRET_LENGTH}}$`,
)

/** `true` when the string is a well-formed API key token. */
export const isApiKeyToken = (value: string): boolean => API_KEY_TOKEN_REGEX.test(value)

/** A label the owner gives the key at mint time, e.g. "CI pipeline". */
export const ApiKeyNameSchema = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => !value.includes('\0'), { message: 'key name must not contain NUL bytes' })
  .describe('Human label for the key, shown in listings. 1–100 characters.')

/**
 * Minting a key binds it to one project. Omitting `projectId` binds to the
 * workspace Default project. Optional `expiresAt` lets operators mint
 * automatically expiring CI/CD tokens.
 */
export const CreateApiKeyBodySchema = z
  .object({
    name: ApiKeyNameSchema,
    projectId: ProjectIdSchema.optional().describe(
      'The project to bind the key to. Omitted binds to the workspace Default project.',
    ),
    expiresAt: IsoTimestampSchema.nullable()
      .optional()
      .describe('Optional RFC 3339 expiration timestamp. Null or omitted means the key never expires.'),
  })
  .strict()

/** Default cap on active customer-managed keys per workspace/subject. */
export const MAX_API_KEYS_PER_SUBJECT = 50

export const ApiKeyIdParamsSchema = z.object({
  keyId: z
    .string()
    .regex(
      new RegExp(`^[A-Za-z0-9]{${API_KEY_ID_LENGTH}}$`),
      'key id is 10 base62 characters',
    )
    .describe('The id segment of the cv_<keyId>_<secret> token'),
})

/**
 * Core API key metadata returned in listings and describe endpoints.
 * The raw secret exists only once in `CreateApiKeyResponseSchema`.
 */
export const ApiKeyInfoSchema = z.object({
  keyId: z.string().describe('The id segment of the `cv_<keyId>_<secret>` token.'),
  name: z.string(),
  category: z.enum(['general', 'velos-agent']).default('general').describe('Server-assigned credential category.'),
  managed: z.boolean().default(false).describe('A managed workload identity with disposable runtime credentials.'),
  projectId: ProjectIdSchema.nullable().describe(
    'The project the key is bound to. Null only for legacy keys, which resolve to the Default project at use.',
  ),
  createdAt: z.string().describe('ISO-8601 mint time.'),
  lastUsedAt: z
    .string()
    .nullable()
    .describe('ISO-8601 of the last authenticated request, at one-minute granularity. Null if never used.'),
  expiresAt: z
    .string()
    .nullable()
    .optional()
    .describe('Optional ISO-8601 expiration timestamp. Null or absent means no expiration.'),
  revokedAt: z
    .string()
    .nullable()
    .describe('ISO-8601 revocation time. A revoked key authenticates nothing, immediately.'),
})

/**
 * The one response that ever carries the secret. It cannot be fetched again:
 * the store keeps only a peppered HMAC of it.
 */
export const CreateApiKeyResponseSchema = ApiKeyInfoSchema.extend({
  key: z
    .string()
    .regex(API_KEY_TOKEN_REGEX)
    .describe(
      'The complete bearer token, `cv_<keyId>_<secret>`. Shown exactly once — store it now.',
    ),
})

export const ListApiKeysResponseSchema = z.object({
  keys: z.array(ApiKeyInfoSchema),
})

export const RevokeApiKeyResponseSchema = z.object({
  status: z.literal('revoked'),
  keyId: z.string(),
})

export const EnableManagedApiKeyResponseSchema = z.object({ status: z.literal('enabled'), keyId: z.string() })

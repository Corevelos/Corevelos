/**
 * Standalone self-hosted local authentication wire contract.
 *
 * Used by single-tenant open-source deployments (local admin email/password
 * session cookies, API-key dashboard login, or loopback no-auth quickstart).
 */
import { z } from 'zod'

export const LocalAuthModeSchema = z.enum(['local', 'api-key', 'none'])
export type LocalAuthMode = z.infer<typeof LocalAuthModeSchema>

export const LocalAuthStatusResponseSchema = z.object({
  mode: LocalAuthModeSchema,
  needsSetup: z.boolean(),
  authenticated: z.boolean(),
  user: z
    .object({
      id: z.string(),
      email: z.string(),
    })
    .nullable(),
})
export type LocalAuthStatusResponse = z.infer<typeof LocalAuthStatusResponseSchema>

export const LocalAuthSetupBodySchema = z
  .object({
    email: z.string().trim().email().max(255),
    password: z.string().min(10).max(256),
  })
  .strict()
export type LocalAuthSetupBody = z.infer<typeof LocalAuthSetupBodySchema>

export const LocalAuthLoginBodySchema = z
  .object({
    email: z.string().trim().email().max(255),
    password: z.string().min(1).max(256),
  })
  .strict()
export type LocalAuthLoginBody = z.infer<typeof LocalAuthLoginBodySchema>

export const LocalAuthApiKeyLoginBodySchema = z
  .object({
    apiKey: z.string().min(1).max(256),
  })
  .strict()
export type LocalAuthApiKeyLoginBody = z.infer<typeof LocalAuthApiKeyLoginBodySchema>

export const LocalAuthSessionSchema = z.object({
  authenticated: z.literal(true),
  mode: LocalAuthModeSchema,
  user: z.object({
    id: z.string(),
    email: z.string(),
  }),
})
export type LocalAuthSession = z.infer<typeof LocalAuthSessionSchema>

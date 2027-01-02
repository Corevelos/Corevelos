/**
 * `agentCredentials.ts` — account-level AI credentials contract.
 *
 * Mirrors what coding agents need in practice: not just API keys, but vendor
 * subscription logins (Claude Pro/Max, ChatGPT Plus/Pro, OpenCode auth) that
 * harnesses read from environment variables or login files. A credential
 * profile groups accounts; each credential type holds one or more accounts
 * with exactly one active. Secrets are write-only: no response ever includes
 * `apiKey`, `loginFile`, `secret`, or raw token material.
 */
import { z } from 'zod'

import { IsoTimestampSchema } from './primitives.js'
import { AgentHarnessSchema } from './agents.js'

export const AGENT_CREDENTIAL_PROVIDER_IDS = [
  'claude-subscription',
  'anthropic-api-key',
  'chatgpt-subscription',
  'openai-api-key',
  'opencode-login',
  'openrouter-api-key',
  'deepseek-api-key',
  'xai-api-key',
  'gemini-api-key',
  'mistral-api-key',
  'moonshot-api-key',
  'aws-bedrock',
  'corevelos-ai-key',
  'custom-api-key',
  'github-token',
] as const
export const AgentCredentialIdSchema = z.enum(AGENT_CREDENTIAL_PROVIDER_IDS)
export type AgentCredentialId = z.infer<typeof AgentCredentialIdSchema>

export const AgentCredentialKindSchema = z.enum(['subscription', 'api-key', 'login', 'cloud', 'token'])
export type AgentCredentialKind = z.infer<typeof AgentCredentialKindSchema>

/** One secret field a provider accepts (all stored encrypted, never returned). */
export const AgentCredentialFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  required: z.boolean(),
  secret: z.boolean(),
  placeholder: z.string().optional(),
})
export type AgentCredentialField = z.infer<typeof AgentCredentialFieldSchema>

export const AgentCredentialProviderSchema = z.object({
  id: AgentCredentialIdSchema,
  label: z.string(),
  kind: AgentCredentialKindSchema,
  description: z.string(),
  harnesses: z.array(AgentHarnessSchema),
  fields: z.array(AgentCredentialFieldSchema),
  /** Metadata keys the provider understands (e.g. baseUrl, region, model). */
  metadataKeys: z.array(z.string()),
  /** True when the credential can be connected with the guided login-session relay. */
  loginRelay: z.boolean(),
})
export type AgentCredentialProvider = z.infer<typeof AgentCredentialProviderSchema>

export const ListAgentCredentialProvidersResponseSchema = z.object({
  providers: z.array(AgentCredentialProviderSchema),
})
export type ListAgentCredentialProvidersResponse = z.infer<
  typeof ListAgentCredentialProvidersResponseSchema
>

export const AgentCredentialProfileIdSchema = z.string().regex(/^prf_[A-Za-z0-9]+$/)
export const AgentCredentialAccountIdSchema = z.string().regex(/^acc_[A-Za-z0-9]+$/)

export const AgentCredentialAccountSchema = z.object({
  id: AgentCredentialAccountIdSchema,
  profileId: AgentCredentialProfileIdSchema,
  credentialId: AgentCredentialIdSchema,
  label: z.string(),
  /** Safe display hint (e.g. masked tail, account email, AWS region). Never the secret. */
  summary: z.string(),
  active: z.boolean(),
  metadata: z.record(z.string(), z.string()),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  lastUsedAt: IsoTimestampSchema.nullable(),
})
export type AgentCredentialAccount = z.infer<typeof AgentCredentialAccountSchema>

export const AgentCredentialProfileSchema = z.object({
  id: AgentCredentialProfileIdSchema,
  name: z.string(),
  isDefault: z.boolean(),
  accounts: z.array(AgentCredentialAccountSchema),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
})
export type AgentCredentialProfile = z.infer<typeof AgentCredentialProfileSchema>

export const ListAgentCredentialProfilesResponseSchema = z.object({
  profiles: z.array(AgentCredentialProfileSchema),
})
export type ListAgentCredentialProfilesResponse = z.infer<
  typeof ListAgentCredentialProfilesResponseSchema
>

export const ListAgentCredentialAccountsResponseSchema = z.object({
  accounts: z.array(AgentCredentialAccountSchema),
})
export type ListAgentCredentialAccountsResponse = z.infer<
  typeof ListAgentCredentialAccountsResponseSchema
>

export const CreateAgentCredentialProfileBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** Copy API-key accounts (never subscription logins) from an existing profile. */
    copyFrom: z.string().min(1).max(100).optional(),
  })
  .strict()
export type CreateAgentCredentialProfileBody = z.infer<typeof CreateAgentCredentialProfileBodySchema>

export const UpdateAgentCredentialProfileBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
  })
  .strict()
export type UpdateAgentCredentialProfileBody = z.infer<typeof UpdateAgentCredentialProfileBodySchema>

export const AgentCredentialProfileParamsSchema = z.object({
  profileId: z.string().min(1).max(100),
})
export const AgentCredentialAccountParamsSchema = z.object({
  accountId: AgentCredentialAccountIdSchema,
})

export const AddAgentCredentialAccountBodySchema = z
  .object({
    /** Profile id or name; omitted uses the caller's default profile. */
    profile: z.string().min(1).max(100).optional(),
    credentialId: AgentCredentialIdSchema,
    label: z.string().trim().min(1).max(120).optional(),
    /** Convenience for single-key providers (stored as `secret.apiKey`). */
    apiKey: z.string().min(1).max(131_072).optional(),
    /** Convenience for login-file providers / Claude setup tokens (stored as `secret.content` or `secret.oauthToken`). */
    loginFile: z.string().min(1).max(131_072).optional(),
    /** Provider-specific secret fields (e.g. `oauthToken`, `accessKeyId`, `secretAccessKey`). */
    secret: z.record(z.string().min(1).max(200), z.string().max(131_072)).optional(),
    /** Non-secret provider metadata (e.g. `baseUrl`, `region`, `model`). */
    metadata: z.record(z.string().min(1).max(100), z.string().max(2000)).optional(),
    /** Activate this account immediately (default: true when it is the first account for its credential). */
    activate: z.boolean().optional(),
  })
  .strict()
export type AddAgentCredentialAccountBody = z.infer<typeof AddAgentCredentialAccountBodySchema>

/** Write-only credential test result. */
export const TestAgentCredentialAccountResponseSchema = z.object({
  accountId: AgentCredentialAccountIdSchema,
  credentialId: AgentCredentialIdSchema,
  ok: z.boolean(),
  /** Injection keys that this account contributes for a harness (names only, no values). */
  envKeys: z.array(z.string()),
  loginFiles: z.array(z.string()),
  message: z.string(),
})
export type TestAgentCredentialAccountResponse = z.infer<
  typeof TestAgentCredentialAccountResponseSchema
>

// ── Guided login sessions (subscription sign-in relay) ─────────────────────

export const AGENT_LOGIN_RELAY_CREDENTIAL_IDS = ['claude-subscription', 'chatgpt-subscription'] as const
export const AgentLoginRelayCredentialIdSchema = z.enum(AGENT_LOGIN_RELAY_CREDENTIAL_IDS)
export type AgentLoginRelayCredentialId = z.infer<typeof AgentLoginRelayCredentialIdSchema>

export const StartAgentLoginBodySchema = z
  .object({
    credentialId: AgentLoginRelayCredentialIdSchema,
    /** Profile id or name to store the resulting account in; default profile when omitted. */
    profile: z.string().min(1).max(100).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    /** Sandbox template that ships the vendor CLI (defaults to the deployment’s login template for this credential). */
    template: z.string().min(1).max(200).optional(),
  })
  .strict()
export type StartAgentLoginBody = z.infer<typeof StartAgentLoginBodySchema>

export const AgentLoginSessionIdSchema = z.string().regex(/^als_[A-Za-z0-9]+$/)
export const AgentLoginSessionParamsSchema = z.object({
  sessionId: AgentLoginSessionIdSchema,
})

export const AgentLoginSessionStatusSchema = z.enum([
  'starting',
  'pending',
  'completed',
  'failed',
  'expired',
  'cancelled',
])
export type AgentLoginSessionStatus = z.infer<typeof AgentLoginSessionStatusSchema>

export const AgentLoginSessionSchema = z.object({
  id: AgentLoginSessionIdSchema,
  credentialId: AgentLoginRelayCredentialIdSchema,
  status: AgentLoginSessionStatusSchema,
  /** Verification URL to open in the user's browser, once the CLI prints it. */
  url: z.string().nullable(),
  /** User code to enter at the URL (device authorization flows), once printed. */
  code: z.string().nullable(),
  /** Human instructions for the current step. */
  instructions: z.string(),
  /** Account created on success (never contains secret material). */
  account: AgentCredentialAccountSchema.nullable(),
  error: z.string().nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema,
})
export type AgentLoginSession = z.infer<typeof AgentLoginSessionSchema>

export const SubmitAgentLoginBodySchema = z
  .object({
    /** Input forwarded to the waiting CLI (e.g. an OAuth verification code). */
    input: z.string().min(1).max(8192),
  })
  .strict()
export type SubmitAgentLoginBody = z.infer<typeof SubmitAgentLoginBodySchema>

/**
 * Agent credential routes, mounted at `/api/v1/agent-credentials`.
 *
 * Profiles group per-account AI credentials (API keys and vendor subscription
 * logins). Every response is safe: secrets are write-only. Guided sign-in
 * sessions relay vendor subscription logins through a short-lived sandbox.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

import {
  AddAgentCredentialAccountBodySchema,
  AgentCredentialAccountParamsSchema,
  AgentCredentialAccountSchema,
  AgentCredentialProfileParamsSchema,
  AgentCredentialProfileSchema,
  AgentLoginSessionParamsSchema,
  AgentLoginSessionSchema,
  CreateAgentCredentialProfileBodySchema,
  ErrorResponseSchema,
  ListAgentCredentialAccountsResponseSchema,
  ListAgentCredentialProfilesResponseSchema,
  ListAgentCredentialProvidersResponseSchema,
  StartAgentLoginBodySchema,
  SubmitAgentLoginBodySchema,
  TestAgentCredentialAccountResponseSchema,
  UpdateAgentCredentialProfileBodySchema,
} from '@corevelos/contract'

import { requireUser } from '../ports/auth.js'
import type { AgentLoginSessionService } from '../agents/credentials/loginSessions.js'
import type { AgentCredentialService } from '../agents/credentials/service.js'

declare module 'fastify' {
  interface FastifyInstance {
    agentCredentials: AgentCredentialService
    agentLoginSessions: AgentLoginSessionService
  }
}

const TAGS = ['agent-credentials']
const SECURITY = [{ bearerAuth: [] }]
const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  402: ErrorResponseSchema,
  403: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  413: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

const z204 = z.null()

const agentCredentialRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.get(
    '/providers',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List credential providers',
        description:
          'The catalogue of supported AI agent credential types (API keys, vendor subscription logins, cloud credentials and tokens), with the harnesses each maps to and the secret fields each accepts.',
        response: { 200: ListAgentCredentialProvidersResponseSchema, ...ERRORS },
      },
    },
    async () => fastify.agentCredentials.listProviders(),
  )

  fastify.get(
    '/profiles',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List credential profiles',
        description:
          'Every credential profile for the caller’s workspace, with accounts (never secret values). A `default` profile is created lazily.',
        response: { 200: ListAgentCredentialProfilesResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.agentCredentials.listProfiles(requireUser(request)),
  )

  fastify.post(
    '/profiles',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a credential profile',
        description:
          'Creates a named profile. `copyFrom` duplicates API-key accounts from an existing profile (subscription logins are not copied — sign in again or add the token to the new profile).',
        body: CreateAgentCredentialProfileBodySchema,
        response: { 201: AgentCredentialProfileSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const profile = await fastify.agentCredentials.createProfile(user, request.body)
      fastify.audit.record(user, {
        action: 'agent_credential_profile.created',
        resourceType: 'agent_credential_profile',
        resourceId: profile.id,
        details: { name: profile.name },
      })
      return reply.code(201).send(profile)
    },
  )

  fastify.get(
    '/profiles/:profileId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one credential profile',
        description: 'Accepts a profile id or profile name.',
        params: AgentCredentialProfileParamsSchema,
        response: { 200: AgentCredentialProfileSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentCredentials.getProfile(requireUser(request), request.params.profileId),
  )

  fastify.patch(
    '/profiles/:profileId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Rename a credential profile',
        params: AgentCredentialProfileParamsSchema,
        body: UpdateAgentCredentialProfileBodySchema,
        response: { 200: AgentCredentialProfileSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentCredentials.updateProfile(
        requireUser(request),
        request.params.profileId,
        request.body,
      ),
  )

  fastify.delete(
    '/profiles/:profileId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete a credential profile',
        description: 'Deletes a non-default profile and its accounts. The default profile cannot be deleted.',
        params: AgentCredentialProfileParamsSchema,
        response: { 204: z204, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      await fastify.agentCredentials.deleteProfile(user, request.params.profileId)
      fastify.audit.record(user, {
        action: 'agent_credential_profile.deleted',
        resourceType: 'agent_credential_profile',
        resourceId: request.params.profileId,
      })
      return reply.code(204).send(null)
    },
  )

  fastify.post(
    '/profiles/:profileId/default',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Make a credential profile the default',
        params: AgentCredentialProfileParamsSchema,
        response: { 200: AgentCredentialProfileSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentCredentials.setDefaultProfile(requireUser(request), request.params.profileId),
  )

  fastify.get(
    '/profiles/:profileId/accounts',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List accounts in a credential profile',
        params: AgentCredentialProfileParamsSchema,
        response: { 200: ListAgentCredentialAccountsResponseSchema, ...ERRORS },
      },
    },
    async (request) => ({
      accounts: await fastify.agentCredentials.listAccounts(
        requireUser(request),
        request.params.profileId,
      ),
    }),
  )

  fastify.post(
    '/accounts',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Add a credential account',
        description:
          'Adds an API key, vendor subscription login (`claude-subscription`, `chatgpt-subscription`), OpenCode login file, Bedrock credentials or GitHub token to the given profile (default profile when omitted). Secrets are encrypted at rest and never returned. The first account of a credential is active automatically; additional accounts can be switched with `activate`.',
        body: AddAgentCredentialAccountBodySchema,
        response: { 201: AgentCredentialAccountSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const account = await fastify.agentCredentials.addAccount(user, request.body)
      fastify.audit.record(user, {
        action: 'agent_credential_account.added',
        resourceType: 'agent_credential_account',
        resourceId: account.id,
        details: { credentialId: account.credentialId, profileId: account.profileId, active: account.active },
      })
      return reply.code(201).send(account)
    },
  )

  fastify.delete(
    '/accounts/:accountId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete a credential account',
        description: 'Deletes an account. When the active account is deleted, the oldest remaining account for the same credential becomes active automatically.',
        params: AgentCredentialAccountParamsSchema,
        response: { 204: z204, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      await fastify.agentCredentials.deleteAccount(user, request.params.accountId)
      fastify.audit.record(user, {
        action: 'agent_credential_account.deleted',
        resourceType: 'agent_credential_account',
        resourceId: request.params.accountId,
      })
      return reply.code(204).send(null)
    },
  )

  fastify.post(
    '/accounts/:accountId/activate',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Switch the active account for a credential',
        description: 'Marks this account active and deactivates any other account of the same credential in its profile.',
        params: AgentCredentialAccountParamsSchema,
        response: { 200: AgentCredentialAccountSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireUser(request)
      const account = await fastify.agentCredentials.activateAccount(user, request.params.accountId)
      fastify.audit.record(user, {
        action: 'agent_credential_account.activated',
        resourceType: 'agent_credential_account',
        resourceId: account.id,
        details: { credentialId: account.credentialId, profileId: account.profileId },
      })
      return account
    },
  )

  fastify.post(
    '/accounts/:accountId/test',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Check a credential account mapping',
        description:
          'Decrypts the account server-side and reports which environment variable names and login file paths it contributes for its harnesses. Never returns secret values or calls the vendor.',
        params: AgentCredentialAccountParamsSchema,
        response: { 200: TestAgentCredentialAccountResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentCredentials.testAccount(requireUser(request), request.params.accountId),
  )

  fastify.post(
    '/login-sessions',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Start a guided subscription sign-in',
        description:
          'Provisions a short-lived sandbox with the vendor CLI and starts the browser/device sign-in flow (`claude setup-token` or `codex login --device-auth`). Poll the session for the authorization URL / device code; submit the pasted code for Claude; the resulting account is stored automatically and the sandbox destroyed. Requires template configuration for the credential (pass `template` or configure the deployment default).',
        body: StartAgentLoginBodySchema,
        response: { 201: AgentLoginSessionSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const session = await fastify.agentLoginSessions.start(user, request.body)
      fastify.audit.record(user, {
        action: 'agent_login_session.started',
        resourceType: 'agent_login_session',
        resourceId: session.id,
        details: { credentialId: session.credentialId },
      })
      return reply.code(201).send(session)
    },
  )

  fastify.get(
    '/login-sessions/:sessionId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Poll a guided subscription sign-in',
        params: AgentLoginSessionParamsSchema,
        response: { 200: AgentLoginSessionSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentLoginSessions.get(requireUser(request), request.params.sessionId),
  )

  fastify.post(
    '/login-sessions/:sessionId/submit',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Submit input to a guided subscription sign-in',
        description: 'Forwards the pasted verification code (or other input) to the waiting vendor CLI.',
        params: AgentLoginSessionParamsSchema,
        body: SubmitAgentLoginBodySchema,
        response: { 200: AgentLoginSessionSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentLoginSessions.submit(
        requireUser(request),
        request.params.sessionId,
        request.body,
      ),
  )

  fastify.delete(
    '/login-sessions/:sessionId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Cancel a guided subscription sign-in',
        description: 'Cancels the sign-in session and destroys its sandbox.',
        params: AgentLoginSessionParamsSchema,
        response: { 200: AgentLoginSessionSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agentLoginSessions.cancel(requireUser(request), request.params.sessionId),
  )
}

export default agentCredentialRoutes

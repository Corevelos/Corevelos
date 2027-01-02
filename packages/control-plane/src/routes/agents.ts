/**
 * Sandbox Agent Runtime HTTP surface, mounted under `/api/v1/sandboxes`.
 *
 * One sandbox hosts many agent conversations through `corevelos-agent`; these
 * routes expose prompting, event streaming, steering, interruption, and
 * conversation discovery behind the normal API authentication.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'

import {
  AgentCapabilitiesSchema,
  AgentConversationListSchema,
  AgentConversationParamsSchema,
  AgentConversationSchema,
  AgentEventsQuerySchema,
  AgentEventsResponseSchema,
  AgentInterruptBodySchema,
  AgentInterruptResponseSchema,
  AgentPromptBodySchema,
  AgentPromptParamsSchema,
  AgentPromptSchema,
  AgentSteerBodySchema,
  AgentSteerResponseSchema,
  ErrorResponseSchema,
  SandboxIdParamsSchema,
} from '@corevelos/contract'

import { requireUser } from '../ports/auth.js'
import type { AgentService } from '../agents/service.js'

declare module 'fastify' {
  interface FastifyInstance {
    agents: AgentService
  }
}

const TAGS = ['agents']
const SECURITY = [{ bearerAuth: [] }]
const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  402: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  413: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const

export interface AgentRoutesOptions {
  agents?: AgentService
}

const agentRoutes: FastifyPluginAsyncZod<AgentRoutesOptions> = async (fastify) => {
  fastify.addHook('preHandler', fastify.authenticate)

  fastify.get(
    '/:sandboxId/agent',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Agent runtime capabilities',
        description:
          'Ensure the sandbox agent runtime is installed and running, then return its protocol capabilities and available harnesses (claude, codex, opencode, pi).',
        params: SandboxIdParamsSchema,
        response: { 200: AgentCapabilitiesSchema, ...ERRORS },
      },
    },
    async (request) => fastify.agents.capabilities(requireUser(request), request.params.sandboxId),
  )

  fastify.get(
    '/:sandboxId/agent/conversations',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List agent conversations in a sandbox',
        params: SandboxIdParamsSchema,
        response: { 200: AgentConversationListSchema, ...ERRORS },
      },
    },
    async (request) => fastify.agents.listConversations(requireUser(request), request.params.sandboxId),
  )

  fastify.get(
    '/:sandboxId/agent/conversations/:conversationId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one agent conversation',
        params: AgentConversationParamsSchema,
        response: { 200: AgentConversationSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agents.getConversation(
        requireUser(request),
        request.params.sandboxId,
        request.params.conversationId,
      ),
  )

  fastify.post(
    '/:sandboxId/agent/prompts',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Prompt a coding agent inside a sandbox',
        description:
          'Start a new conversation (or continue/steer an existing one) with the requested harness (claude, codex, opencode, pi) inside the sandbox. Returns immediately with a prompt id; stream normalized events from /agent/events. The runtime is installed on demand; a paused sandbox is resumed first.',
        params: SandboxIdParamsSchema,
        body: AgentPromptBodySchema,
        response: { 200: AgentPromptSchema, 202: AgentPromptSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const prompt = await fastify.agents.prompt(requireUser(request), request.params.sandboxId, request.body)
      return reply.code(prompt.status === 'queued' ? 202 : 200).send(prompt)
    },
  )

  fastify.get(
    '/:sandboxId/agent/prompts/:promptId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get an agent prompt turn',
        params: AgentPromptParamsSchema,
        response: { 200: AgentPromptSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agents.getPrompt(requireUser(request), request.params.sandboxId, request.params.promptId),
  )

  fastify.get(
    '/:sandboxId/agent/events',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read normalized agent events',
        description:
          'Cursor-paged agent events (prompt status, session, text, tool_start, tool_result, error, turn_end). Use waitMs for long-polling; after=-1 starts from the beginning of the retained log.',
        params: SandboxIdParamsSchema,
        querystring: AgentEventsQuerySchema,
        response: { 200: AgentEventsResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.agents.events(requireUser(request), request.params.sandboxId, request.query),
  )

  fastify.post(
    '/:sandboxId/agent/steer',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Steer a running agent conversation',
        description:
          'Interrupts the current turn (if any) and queues the new prompt in the same conversation, preserving its session history.',
        params: SandboxIdParamsSchema,
        body: AgentSteerBodySchema,
        response: { 200: AgentSteerResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.agents.steer(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.post(
    '/:sandboxId/agent/interrupt',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Interrupt agent work',
        description: 'Interrupts the running turn in one conversation, or every running turn in the sandbox when conversationId is omitted.',
        params: SandboxIdParamsSchema,
        body: AgentInterruptBodySchema,
        response: { 200: AgentInterruptResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.agents.interrupt(requireUser(request), request.params.sandboxId, request.body),
  )
}

export default agentRoutes
export { agentRoutes }

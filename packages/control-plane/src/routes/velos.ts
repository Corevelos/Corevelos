/**
 * Velos AI — the agent-chat REST surface.
 *
 * Human-only (`requireHuman`): agent chat is a browser-session surface and a key
 * credential carries no project membership, exactly like `routes/projects.ts`.
 * Handlers stay thin — resolve the actor, call `fastify.velos`, map the service's
 * typed errors to status codes. Cross-tenant is 404 (the service raises it).
 *
 * The event stream is the one hijacked route: `GET /conversations/:id/events`
 * proxies opencode's SSE, reusing the `routes/streams.ts` frame/keepalive rules.
 * Auth and ownership are checked BEFORE the hijack, so a foreign conversation is
 * a normal 404 rather than a stream that opens and dies.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

import {
  ConversationIdParamsSchema,
  CreateConversationBodySchema,
  CreateVelosCredentialBodySchema,
  CredentialIdParamsSchema,
  DeleteVelosCredentialResponseSchema,
  ErrorResponseSchema,
  ListConversationsQuerySchema,
  ListConversationsResponseSchema,
  ListVelosCredentialsResponseSchema,
  ListVelosMessagesResponseSchema,
  VelosCredentialInfoSchema,
  VelosMessagePageQuerySchema,
  VelosMessageParamsSchema,
  VelosMessageContentQuerySchema,
  VelosContentWindowSchema,
  VelosMessageSchema,
  VelosWorkStatusSchema,
  velosDisplayEvent,
  PermissionIdParamsSchema,
  PermissionResponseBodySchema,
  SendMessageBodySchema,
  SendMessageResponseSchema,
  UpdateConversationBodySchema,
  VelosAcceptedResponseSchema,
  VelosConversationSchema,
  VelosFileContentQuerySchema,
  VelosFileContentResponseSchema,
  VelosFileListResponseSchema,
  VelosProvidersResponseSchema,
  VelosWorkspaceSelectionBodySchema,
  VelosWorkspaceEntryResponseSchema,
} from '@corevelos/contract'

import { badRequest, conflict, forbidden, notFound, upstreamUnavailable } from '../errors.js'
import { requireUser, type AuthActor as AuthenticatedUser } from '../ports/auth.js'
import {
  VelosConflictError,
  VelosNotFoundError,
  VelosUpstreamError,
  VelosValidationError,
} from '../velos/service.js'

const TAGS = ['velos'] as const
const SECURITY = [{ bearerAuth: [] }] as const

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

const KEEPALIVE_MS = 25_000
const MAX_BACKLOG_BYTES = 1024 * 1024
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const

/** Chat is a browser-session surface; key credentials are refused, as on projects. */
function requireHuman(request: FastifyRequest): AuthenticatedUser {
  const user = requireUser(request)
  if (user.viaApiKey) {
    throw forbidden('API keys cannot use Velos AI. Sign in with a browser session.')
  }
  return user
}

/** Translate the service's typed errors into HTTP errors; rethrow the rest. */
function mapVelosError(error: unknown): never {
  if (error instanceof VelosNotFoundError) throw notFound(error.message)
  if (error instanceof VelosValidationError) throw badRequest(error.message)
  if (error instanceof VelosConflictError) throw conflict(error.message)
  if (error instanceof VelosUpstreamError) throw upstreamUnavailable(error.message, 5)
  throw error
}

/** One SSE frame — the event name is the payload's discriminant. */
function frame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** The streams.ts hijack, reused: auth is checked before this is called. */
function openSse(
  request: FastifyRequest,
  reply: FastifyReply,
  onClose?: () => void,
): {
  write(event: string, payload: unknown): void
  comment(text: string): void
  end(): void
} {
  const raw = reply.raw
  // Preserve CORS and rotated Set-Cookie headers attached by Fastify hooks before hijack.
  const mergedHeaders: Record<string, string | number | string[]> = {}
  for (const [k, v] of Object.entries(reply.getHeaders())) {
    if (v !== undefined) mergedHeaders[k] = Array.isArray(v) ? [...v] : (v as string | number)
  }
  Object.assign(mergedHeaders, SSE_HEADERS)
  reply.hijack()
  raw.writeHead(200, mergedHeaders)
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    onClose?.()
  }
  request.raw.once('close', close)
  raw.once('close', close)
  raw.on('error', close)
  return {
    write(event, payload) {
      if (closed) return
      raw.write(frame(event, payload))
      if (raw.writableLength > MAX_BACKLOG_BYTES) {
        close()
        raw.end()
      }
    },
    comment(text) {
      if (!closed) raw.write(`: ${text}\n\n`)
    },
    end() {
      if (!closed) {
        close()
        raw.end()
      }
    },
  }
}


const FileListQuerySchema = z.object({ path: z.string().max(4096).optional(), view: z.literal('browser').optional(), offset: z.coerce.number().int().min(0).max(10_000).default(0) })

export interface VelosRoutesOptions {
  /** Mounts encrypted BYOC LLM credential CRUD (`/credentials`). Disabled in Cloud; enabled in OSS. */
  enableByocCredentials?: boolean
}

const velosRoutes: FastifyPluginAsyncZod<VelosRoutesOptions> = async (fastify, opts) => {
  fastify.addHook('preHandler', fastify.authenticate)

  // ── Conversations ─────────────────────────────────────────────────────────

  fastify.post('/workspace/entry', {
    schema: { tags: TAGS, security: SECURITY, summary: 'Restore the selected conversation or atomically create a first draft; never start a sandbox', response: { 200: VelosWorkspaceEntryResponseSchema, ...ERRORS } },
  }, async (request, reply) => {
    try {
      const entry = await fastify.velos.resolveWorkspace(requireHuman(request))
      return reply.header('cache-control', 'private, no-store').send(entry)
    } catch (error) { mapVelosError(error) }
  })

  fastify.put('/workspace/selection', {
    schema: { tags: TAGS, security: SECURITY, summary: 'Validate and remember an explicit conversation selection for this human and workspace', body: VelosWorkspaceSelectionBodySchema, response: { 200: VelosConversationSchema, ...ERRORS } },
  }, async (request, reply) => {
    try {
      const conversation = await fastify.velos.selectWorkspaceConversation(requireHuman(request), request.body.conversationId)
      return reply.header('cache-control', 'private, no-store').send(conversation)
    } catch (error) { mapVelosError(error) }
  })

  fastify.post(
    '/conversations',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a conversation (no sandbox is started yet)',
        body: CreateConversationBodySchema,
        response: { 201: VelosConversationSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      try {
        const conv = await fastify.velos.createConversation(requireHuman(request), request.body)
        return reply.code(201).send(conv)
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.get(
    '/conversations',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List the caller’s conversations',
        querystring: ListConversationsQuerySchema,
        response: { 200: ListConversationsResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      return fastify.velos.listConversationsPage(requireHuman(request), request.query)
    },
  )

  fastify.get(
    '/conversations/:conversationId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one conversation',
        params: ConversationIdParamsSchema,
        response: { 200: VelosConversationSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        return await fastify.velos.getConversation(requireHuman(request), request.params.conversationId)
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.patch(
    '/conversations/:conversationId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Rename a conversation or change its platform model',
        params: ConversationIdParamsSchema,
        body: UpdateConversationBodySchema,
        response: { 200: VelosConversationSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        return await fastify.velos.updateConversation(
          requireHuman(request),
          request.params.conversationId,
          request.body,
        )
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.delete(
    '/conversations/:conversationId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete a conversation and kill its sandbox',
        params: ConversationIdParamsSchema,
        response: { 200: VelosAcceptedResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        await fastify.velos.deleteConversation(requireHuman(request), request.params.conversationId)
        return { accepted: true as const }
      } catch (error) {
        mapVelosError(error)
      }
    },
  )


  fastify.get('/conversations/:conversationId/status', {
    schema: { tags: TAGS, security: SECURITY, summary: 'Observe current agent work without reading the transcript', params: ConversationIdParamsSchema, response: { 200: VelosWorkStatusSchema, ...ERRORS } },
  }, async (request, reply) => {
    reply.header('cache-control', 'private, no-store')
    try { return await fastify.velos.workStatus(requireHuman(request), request.params.conversationId) }
    catch (error) { mapVelosError(error) }
  })

  // ── Messaging ─────────────────────────────────────────────────────────────

  fastify.post(
    '/conversations/:conversationId/messages',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Send a prompt (lazily starts the sandbox on the first message)',
        description:
          'Accepts the prompt and returns 202; the agent’s reply streams over `GET …/events`. The first message boots the sandbox, so expect a cold-start delay on it.',
        params: ConversationIdParamsSchema,
        body: SendMessageBodySchema,
        response: { 202: SendMessageResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      try {
        const result = await fastify.velos.sendMessage(
          requireHuman(request),
          request.params.conversationId,
          request.body,
        )
        return reply.code(202).send(result)
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.get(
    '/conversations/:conversationId/messages',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List the mirrored message history',
        params: ConversationIdParamsSchema,
        querystring: VelosMessagePageQuerySchema,
        response: { 200: ListVelosMessagesResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        if (request.query.view === 'compact') return await fastify.velos.displayMessages(requireHuman(request), request.params.conversationId, request.query)
        return await fastify.velos.messageSnapshot(requireHuman(request), request.params.conversationId)
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.get(
    '/conversations/:conversationId/messages/:messageId',
    { schema: { tags: TAGS, security: SECURITY, params: VelosMessageParamsSchema, querystring: VelosMessageContentQuerySchema, response: { 200: VelosMessageSchema, ...ERRORS } } },
    async request => {
      try { return await fastify.velos.displayMessage(requireHuman(request), request.params.conversationId, request.params.messageId, request.query.partOffset) }
      catch (error) { mapVelosError(error) }
    },
  )
  fastify.get(
    '/conversations/:conversationId/messages/:messageId/content',
    { schema: { tags: TAGS, security: SECURITY, params: VelosMessageParamsSchema, querystring: VelosMessageContentQuerySchema, response: { 200: VelosContentWindowSchema, ...ERRORS } } },
    async request => {
      try { return await fastify.velos.messageContent(requireHuman(request), request.params.conversationId, request.params.messageId, request.query) }
      catch (error) { mapVelosError(error) }
    },
  )

  fastify.get(
    '/conversations/:conversationId/events',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Stream the agent’s events (SSE)',
        description:
          'Server-sent events proxied from the sandbox’s opencode, filtered to this conversation. Each frame is `event: <type>` + `data: <json>`. Use `fetch` with an `Authorization` header, not a native `EventSource`.',
        params: ConversationIdParamsSchema,
        querystring: z.object({ view: z.literal('compact').optional() }).strict(),
        response: ERRORS,
      },
    },
    async (request, reply) => {
      const user = requireHuman(request)
      const { conversationId } = request.params
      // Ownership while errors can still be status codes (before the hijack).
      await fastify.velos.getConversation(user, conversationId).catch(mapVelosError)
      if (request.raw.destroyed || reply.raw.destroyed) return

      const controller = new AbortController()
      let keepalive: ReturnType<typeof setInterval> | undefined
      const sse = openSse(request, reply, () => {
        if (keepalive) clearInterval(keepalive)
        controller.abort()
      })
      keepalive = setInterval(() => sse.comment('keepalive'), KEEPALIVE_MS)
      keepalive.unref()

      try {
        for await (const event of fastify.velos.streamEvents(user, conversationId, controller.signal)) {
          const display = request.query.view === 'compact' ? velosDisplayEvent(event) : event
          if (display !== null) sse.write(display.type, display)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          fastify.log.warn({ err: error, conversationId }, 'velos: event stream ended with error')
          sse.write('error', { message: 'stream ended' })
        }
      } finally {
        clearInterval(keepalive)
        sse.end()
      }
    },
  )


  fastify.post(
    '/conversations/:conversationId/abort',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Abort the running generation',
        params: ConversationIdParamsSchema,
        response: { 200: VelosAcceptedResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        await fastify.velos.abort(requireHuman(request), request.params.conversationId)
        return { accepted: true as const }
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.post(
    '/conversations/:conversationId/stop',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Stop the agent (kill the sandbox; history is kept)',
        params: ConversationIdParamsSchema,
        response: { 200: VelosConversationSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        return await fastify.velos.stop(requireHuman(request), request.params.conversationId)
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.post(
    '/conversations/:conversationId/permissions/:permissionId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Answer an agent permission request',
        params: PermissionIdParamsSchema,
        body: PermissionResponseBodySchema,
        response: { 200: VelosAcceptedResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      try {
        await fastify.velos.respondPermission(
          requireHuman(request),
          request.params.conversationId,
          request.params.permissionId,
          request.body.response,
        )
        return { accepted: true as const }
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  // ── Workspace file proxy ──────────────────────────────────────────────────

  fastify.get(
    '/conversations/:conversationId/files',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List files in the agent’s working tree',
        params: ConversationIdParamsSchema,
        querystring: FileListQuerySchema,
        response: { 200: VelosFileListResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      try {
        if (request.query.view === 'browser') {
          reply.header('cache-control', 'private, no-store')
          return await fastify.velos.listWorkspaceFiles(requireHuman(request), request.params.conversationId, request.query.path ?? '.', request.query.offset)
        }
        const files = await fastify.velos.listFiles(
          requireHuman(request),
          request.params.conversationId,
          request.query.path ?? '.',
        )
        return { files }
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.get(
    '/conversations/:conversationId/files/content',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read one file from the agent’s working tree',
        params: ConversationIdParamsSchema,
        querystring: VelosFileContentQuerySchema,
        response: { 200: VelosFileContentResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      try {
        if (request.query.view === 'preview') {
          reply.header('cache-control', 'private, no-store')
          return await fastify.velos.previewWorkspaceFile(requireHuman(request), request.params.conversationId, request.query.path)
        }
        return await fastify.velos.readFile(
          requireHuman(request),
          request.params.conversationId,
          request.query.path,
        )
      } catch (error) {
        mapVelosError(error)
      }
    },
  )

  fastify.get(
    '/providers',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Enabled platform models',
        response: { 200: VelosProvidersResponseSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireHuman(request)
      return { providers: await fastify.velos.listProviders(user) }
    },
  )

  if (opts.enableByocCredentials || fastify.velos.hasByocCredentials) {
    fastify.get(
      '/credentials',
      {
        schema: {
          tags: TAGS,
          security: SECURITY,
          summary: 'List saved BYOC LLM provider credentials (metadata only)',
          response: { 200: ListVelosCredentialsResponseSchema, ...ERRORS },
        },
      },
      async (request) => {
        try {
          const user = requireHuman(request)
          return { credentials: await fastify.velos.listCredentials(user) }
        } catch (error) {
          mapVelosError(error)
        }
      },
    )

    fastify.post(
      '/credentials',
      {
        schema: {
          tags: TAGS,
          security: SECURITY,
          summary: 'Store an encrypted BYOC LLM provider API key',
          body: CreateVelosCredentialBodySchema,
          response: { 201: VelosCredentialInfoSchema, ...ERRORS },
        },
      },
      async (request, reply) => {
        try {
          const user = requireHuman(request)
          const created = await fastify.velos.createCredential(user, request.body)
          reply.code(201)
          return created
        } catch (error) {
          mapVelosError(error)
        }
      },
    )

    fastify.delete(
      '/credentials/:credentialId',
      {
        schema: {
          tags: TAGS,
          security: SECURITY,
          summary: 'Delete a saved BYOC LLM credential',
          params: CredentialIdParamsSchema,
          response: { 200: DeleteVelosCredentialResponseSchema, ...ERRORS },
        },
      },
      async (request) => {
        try {
          const user = requireHuman(request)
          await fastify.velos.deleteCredential(user, request.params.credentialId)
          return { status: 'deleted' as const, credentialId: request.params.credentialId }
        } catch (error) {
          mapVelosError(error)
        }
      },
    )
  }
}

export default velosRoutes

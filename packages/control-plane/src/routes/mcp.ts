import { Readable } from 'node:stream'
import { createMcpHandler } from '@modelcontextprotocol/server'
import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { AppError, unauthorized } from '../errors.js'
import { createCoreMcpServerFactory } from '../mcp/coreServer.js'
import type { createMcpDispatch } from '../mcp/dispatch.js'
import {
  createApiKeyMcpAuthenticator,
  type HostedMcpOptions,
  type McpAuthenticator,
  type McpServerFactory,
} from '../ports/mcp.js'

const selectionSchema = z.strictObject({
  profile: z.enum(['agent', 'sandbox', 'full']).default('agent'),
  read_only: z.enum(['true', 'false']).optional(),
  tools: z.string().min(1).max(4000).optional(),
})
const methods = new Set([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'notifications/roots/list_changed',
  'logging/setLevel',
  'ping',
  'server/discover',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'resources/subscribe',
  'resources/unsubscribe',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'skills/list',
  'skills/get',
])

export interface ResolveHostedMcpEnv {
  isProduction?: boolean
  port?: number
  defaultResourceUrl?: string
  defaultEnabled?: boolean
  defaultOauthIssuerDomain?: string
  defaultAllowedOrigins?: readonly string[]
  defaultReadScope?: string
  defaultWriteScope?: string
  defaultMaxConcurrent?: number
  defaultMaxConcurrentPerUser?: number
  defaultTimeoutMs?: number
}

export function resolveHostedMcp(
  options: HostedMcpOptions = {},
  env: ResolveHostedMcpEnv = {},
): Required<
  Pick<
    HostedMcpOptions,
    | 'enabled'
    | 'resourceUrl'
    | 'allowedOrigins'
    | 'readScope'
    | 'maxConcurrent'
    | 'maxConcurrentPerUser'
    | 'timeoutMs'
  >
> &
  HostedMcpOptions {
  const isProduction = env.isProduction ?? process.env.NODE_ENV === 'production'
  const port = env.port ?? 8787
  const resolved = {
    enabled: env.defaultEnabled ?? true,
    resourceUrl: env.defaultResourceUrl ?? `http://127.0.0.1:${port}/mcp`,
    oauthIssuerDomain: env.defaultOauthIssuerDomain,
    allowedOrigins: [...(env.defaultAllowedOrigins ?? [])],
    readScope: env.defaultReadScope ?? 'mcp:read',
    writeScope: env.defaultWriteScope ?? 'mcp:write',
    maxConcurrent: env.defaultMaxConcurrent ?? 64,
    maxConcurrentPerUser: env.defaultMaxConcurrentPerUser ?? 8,
    timeoutMs: env.defaultTimeoutMs ?? 360_000,
    ...options,
  }
  const resource = new URL(resolved.resourceUrl)
  const validUrl = (u: URL) =>
    !u.username &&
    !u.password &&
    !u.search &&
    !u.hash &&
    (u.protocol === 'https:' ||
      (!isProduction &&
        u.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) ||
      (resolved.requireOauthIssuerInProduction === false &&
        u.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
  if (!validUrl(resource) || resource.pathname !== '/mcp')
    throw new Error(
      'MCP_PUBLIC_URL must be a canonical HTTPS URL ending in /mcp (loopback HTTP is development-only).',
    )
  if (resolved.oauthIssuerDomain) {
    const issuer = new URL(resolved.oauthIssuerDomain)
    if (!validUrl(issuer) || !['', '/'].includes(issuer.pathname))
      throw new Error('MCP OAuth issuer domain must be an HTTPS origin.')
    resolved.oauthIssuerDomain = issuer.origin
  }
  if (
    isProduction &&
    resolved.enabled &&
    resolved.requireOauthIssuerInProduction !== false &&
    !resolved.oauthIssuerDomain
  )
    throw new Error(
      'Hosted MCP requires an OAuth issuer origin in production, or disable external OAuth requirement for API-key-only mode.',
    )
  for (const origin of resolved.allowedOrigins) {
    const url = new URL(origin)
    if (!validUrl(url) || url.origin !== origin || origin.includes('*'))
      throw new Error('MCP_ALLOWED_ORIGINS requires exact origins, never wildcards or paths.')
  }
  return resolved
}

export interface McpRouteOptions {
  hosted: HostedMcpOptions
  env?: ResolveHostedMcpEnv
  dispatch: ReturnType<typeof createMcpDispatch>
  /** Optional custom authenticator (OSS defaults to `createApiKeyMcpAuthenticator`; Cloud passes `createCloudMcpAuthenticator`). */
  authenticator?: McpAuthenticator
  /** Optional MCP server & tool catalog factory (defaults to built-in core OSS tools). */
  serverFactory?: McpServerFactory
  /** Optional authentication instructions injected into MCP server prompt metadata. */
  authenticationGuide?: string
}

const mcpRoutes: FastifyPluginAsync<McpRouteOptions> = async (
  app,
  { hosted, env, dispatch, authenticator, serverFactory, authenticationGuide },
) => {
  const options = resolveHostedMcp(hosted, env)
  if (!options.enabled) return
  const mcpFactory = serverFactory ?? createCoreMcpServerFactory()
  const resource = new URL(options.resourceUrl)
  const metadataUrl = `${resource.origin}/.well-known/oauth-protected-resource/mcp`
  const mcpAuth =
    authenticator ??
    createApiKeyMcpAuthenticator(app, {
      verifyVelosToken: (token) => app.velos.verifyMcpToken(token),
    })
  const authenticate = (token: string) => mcpAuth.authenticate(token)
  const active = new Map<string, number>()
  const running = new Map<ReturnType<typeof createMcpHandler>, () => void>()
  let stopping = false
  app.addHook('preClose', async () => {
    stopping = true
    for (const cancel of running.values()) cancel()
    await Promise.allSettled([...running.keys()].map((h) => h.close()))
  })
  const metadata = {
    resource: options.resourceUrl,
    resource_name: 'Corevelos',
    authorization_servers: [...mcpAuth.authorizationServers],
    bearer_methods_supported: ['header'],
    scopes_supported: [...new Set([options.readScope, ...(options.writeScope ? [options.writeScope] : [])])],
  }
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'])
    app.get(path, async (_request, reply) =>
      reply.header('cache-control', 'public, max-age=300').send(metadata),
    )

  const gate = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store')
    const origin = request.headers.origin
    if (origin && ![resource.origin, ...options.allowedOrigins].includes(origin))
      throw new AppError(403, 'forbidden', 'Origin is not allowed for hosted MCP.')
    // No cookie fallback, query credential, or browser session reuse.
    const header = request.headers.authorization
    const match = typeof header === 'string' && /^Bearer\s+([^\s,]+)$/i.exec(header)
    if (!match || match[1]!.length > 16_384) {
      reply.header(
        'www-authenticate',
        `Bearer resource_metadata="${metadataUrl}", scope="${options.readScope}"`,
      )
      throw unauthorized('Supply an MCP access token or Corevelos API key in the Authorization header.')
    }
    try {
      request.user = await authenticate(match[1]!)
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 401)
        reply.header(
          'www-authenticate',
          `Bearer error="invalid_token", resource_metadata="${metadataUrl}", scope="${options.readScope}"`,
        )
      throw error
    }
  }

  app.route({
    method: ['GET', 'DELETE'],
    url: '/mcp',
    preHandler: gate,
    handler: async (_request, reply) =>
      reply.header('allow', 'POST').code(405).send({ error: 'method_not_allowed' }),
  })
  app.post('/mcp', { preHandler: gate, bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const parsed = selectionSchema.safeParse(request.query)
    if (!parsed.success)
      throw new AppError(
        400,
        'bad_request',
        'Invalid MCP profile, tool selection or query parameter. Credentials belong in headers.',
      )
    if (request.user?.velosConversationId && parsed.data.profile === 'full')
      throw new AppError(403, 'forbidden', 'Velos runtime credentials cannot widen the agent tool profile.')
    const selection = {
      profile: parsed.data.profile,
      readOnly: parsed.data.read_only === 'true',
      tools: parsed.data.tools?.split(','),
    }
    let tools
    try {
      tools = mcpFactory.selectTools(selection)
    } catch {
      throw new AppError(400, 'bad_request', 'Unknown MCP tool selection.')
    }
    if (!tools.length) throw new AppError(400, 'bad_request', 'MCP selection enables no tools.')
    const body = request.body as { method?: unknown; params?: { name?: unknown } } | null
    if (!body || Array.isArray(body) || typeof body !== 'object' || typeof body.method !== 'string')
      throw new AppError(400, 'bad_request', 'Expected one MCP JSON-RPC message.')
    if (!methods.has(body.method))
      throw new AppError(400, 'bad_request', 'MCP method is not supported by this endpoint.')
    const user = request.user!
    if (!user.viaApiKey) {
      const granted = new Set((user.claims.scope as string).split(' '))
      const selectedTool =
        body.method === 'tools/call' ? tools.find((t) => t.name === body.params?.name) : undefined
      const required =
        selectedTool && !selectedTool.annotations.readOnlyHint && options.writeScope
          ? options.writeScope
          : options.readScope
      if (!granted.has(required)) {
        reply.header(
          'www-authenticate',
          `Bearer error="insufficient_scope", resource_metadata="${metadataUrl}", scope="${required}"`,
        )
        throw new AppError(403, 'forbidden', 'Additional MCP authorization is required for this operation.')
      }
    }
    const key = user.sub
    if (
      stopping ||
      running.size >= options.maxConcurrent ||
      (active.get(key) ?? 0) >= options.maxConcurrentPerUser
    ) {
      reply.header('retry-after', '2')
      throw new AppError(
        429,
        'rate_limited',
        'Hosted MCP concurrency limit reached. Retry after active requests finish.',
      )
    }
    const authorization = request.headers.authorization ?? ''
    const bearerPrefix = 'bearer '
    const token = authorization.length > bearerPrefix.length &&
      authorization.slice(0, bearerPrefix.length).toLowerCase() === bearerPrefix
      ? authorization.slice(bearerPrefix.length).trimStart()
      : ''
    if (token === '') throw new AppError(401, 'unauthorized', 'Missing or invalid bearer token.')
    const controller = new AbortController()
    const cancel = () => {
      controller.abort()
      // The protocol may stop producing frames after cancellation. End the
      // network exchange too, so its caller and Fastify shutdown cannot hang.
      if (!reply.raw.writableFinished) reply.raw.destroy()
    }
    const timeout = setTimeout(cancel, options.timeoutMs)
    timeout.unref()
    const disconnect = () => {
      if (!reply.raw.writableFinished) controller.abort()
    }
    reply.raw.once('close', disconnect)
    const handler = createMcpHandler(
      () =>
        mcpFactory.createServer({
          ...selection,
          signal: controller.signal,
          protectedCredentials: [token],
          authenticationGuide:
            authenticationGuide ??
            'Authenticate MCP requests with a Corevelos API key (`Authorization: Bearer cv_...`). API keys remain bound to their configured project. Never place credentials in tool arguments.',
          clientOptions: {
            apiBaseUrl: 'http://corevelos.internal',
            apiKey: null,
            fetch: dispatch.fetch(app, () => authenticate(token), user),
          },
          toolTimeoutMs: options.timeoutMs,
        }),
      { legacy: 'stateless', responseMode: 'auto', maxSubscriptions: 1, maxRequestBodySize: 2 * 1024 * 1024 },
    )
    active.set(key, (active.get(key) ?? 0) + 1)
    running.set(handler, cancel)
    let released = false
    const release = () => {
      if (released) return
      released = true
      clearTimeout(timeout)
      controller.abort()
      reply.raw.removeListener('close', disconnect)
      running.delete(handler)
      const left = (active.get(key) ?? 1) - 1
      if (left) active.set(key, left)
      else active.delete(key)
      void handler.close().catch(() => {})
    }
    reply.raw.once('close', release)
    reply.raw.once('finish', release)
    try {
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        const lower = name.toLowerCase()
        if (lower === 'content-length' || lower === 'transfer-encoding') continue
        if (typeof value === 'string') headers.set(name, value)
        else if (Array.isArray(value)) for (const item of value) headers.append(name, item)
      }
      const response = await handler.fetch(
        new Request(options.resourceUrl, {
          method: 'POST',
          headers,
          signal: controller.signal,
        }),
        { parsedBody: body },
      )
      reply.code(response.status)
      for (const [name, value] of response.headers) reply.header(name, value)
      reply.header('x-accel-buffering', 'no').header('cache-control', 'no-store')
      return response.body
        ? reply.send(Readable.fromWeb(response.body as ReadableStream<Uint8Array>))
        : reply.send()
    } catch (error) {
      release()
      throw error
    }
  })
}
export default mcpRoutes

import {
  AttachSandboxVolumeBodySchema,
  BulkKillSandboxesBodySchema,
  BulkKillSandboxesResponseSchema,
  BulkSandboxActionBodySchema,
  BulkSandboxActionResponseSchema,
  CreatePreviewTokenBodySchema,
  CreatePreviewTokenResponseSchema,
  CreateSshKeyBodySchema,
  CreateSshKeyResponseSchema,
  CreateSshTokenBodySchema,
  CreateSshTokenResponseSchema,
  CreateSandboxTokenBodySchema,
  CreateSandboxTokenResponseSchema,
  ExposedPortEndpointSchema,
  ListSshKeysResponseSchema,
  ListSshTokensResponseSchema,
  ListSandboxGroupsQuerySchema,
  ListSandboxGroupsResponseSchema,
  ResizeSandboxBodySchema,
  RevokeAllSshGrantsResponseSchema,
  RevokeSshGrantResponseSchema,
  SshAccessAuditSchema,
  SshKeyParamsSchema,
  SshTokenParamsSchema,
  SandboxQuotaSummaryResponseSchema,
} from '@corevelos/contract'
/**
 * Sandbox HTTP surface, mounted at `/api/v1/sandboxes`.
 *
 * Every route in this plugin is authenticated by a plugin-scoped `preHandler`
 * rather than per-route options: forgetting one `preHandler` entry would silently
 * publish an unauthenticated sandbox primitive, so the gate is applied once to
 * the whole encapsulated context.
 *
 * Handlers stay deliberately thin — validation is the schema's job, ownership and
 * upstream orchestration are the service's, and error shaping is the app-level
 * error handler's.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'

import { DEFAULT_LIMITS, boundedIntegerParam, type ContractLimits } from '@corevelos/contract'
import { guestHttpResponseBudget, MAX_COMMAND_OUTPUT_BYTES } from '../services/guestResponseBudget.js'
import { runIdempotent, idempotencyScope } from '../idempotency/http.js'
import { AppError, badRequest, conflict } from '../errors.js'
import { requireUser, type AuthActor } from '../ports/auth.js'
import {
  BinaryFileQuerySchema,
  createControlPlaneSchemas,
  CreateSandboxResponseSchema,
  CreateSnapshotBodySchema,
  CreateSnapshotResponseSchema,
  ErrorResponseSchema,
  FileEntrySchema,
  FileExistsResponseSchema,
  FileInfoQuerySchema,
  ListFilesQuerySchema,
  ListFilesResponseSchema,
  MakeDirBodySchema,
  MakeDirResponseSchema,
  MoveFileBodySchema,
  MoveFileResponseSchema,
  RemoveFileQuerySchema,
  RemoveFileResponseSchema,
  ListProcessesResponseSchema,
  ListSandboxesQuerySchema,
  ListSandboxesResponseSchema,
  LogsQuerySchema,
  KillProcessResponseSchema,
  PauseResponseSchema,
  ProcessIdParamsSchema,
  ProcessOutputResponseSchema,
  ReadFileQuerySchema,
  ReadFileResponseSchema,
  ForkSandboxResponseSchema,
  ResumeResponseSchema,
  ResizeSandboxResponseSchema,
  RollbackBodySchema,
  RollbackResponseSchema,
  RunCodeResponseSchema,
  CodeLanguagesResponseSchema,
  RunCommandResponseSchema,
  SandboxIdParamsSchema,
  SandboxLogsResponseSchema,
  SandboxMetricsSchema,
  SandboxMetricsQuerySchema,
  SandboxRefreshResponseSchema,
  SandboxNetworkPolicySchema,
  SandboxNetworkStateSchema,
  PreviewUrlsResponseSchema,
  SandboxDetailSchema,
  SandboxSchema,
  SendStdinBodySchema,
  SendStdinResponseSchema,
  StartCommandResponseSchema,
  WriteFileResponseSchema,
} from '../schemas.js'

const TAGS = ['sandboxes']

/** Matches the `bearerAuth` scheme declared by the OpenAPI plugin. */
const SECURITY = [{ bearerAuth: [] }]

/**
 * Error statuses reachable from any authenticated sandbox route. Declaring them
 * on every route keeps the generated OpenAPI document honest about the envelope
 * clients must be able to parse.
 */
const ERRORS = {
  400: ErrorResponseSchema,
  401: ErrorResponseSchema,
  402: ErrorResponseSchema,
  404: ErrorResponseSchema,
  429: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const


/**
 * `Content-Disposition` for one guest basename, per RFC 6266 §4.1.
 *
 * Both forms are emitted because different clients read different ones: the
 * quoted `filename` is ASCII-only and universally understood, `filename*` carries
 * the real name as percent-encoded UTF-8 for anything implementing RFC 8187. The
 * ASCII fallback *replaces* rather than escapes every byte a header cannot carry
 * — CR, LF, quote, backslash, controls — because a filename containing those is a
 * response-splitting attempt, not a name worth preserving. `encodeURIComponent`
 * leaves `!'()*` alone and RFC 8187's `attr-char` excludes four of them, so those
 * are encoded by hand rather than trusted to the built-in.
 */
function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii.length > 0 ? ascii : 'download'}"; filename*=UTF-8''${encoded}`
}

/**
 * The octet-stream body, proven to be bytes.
 *
 * Reachable with something other than a `Buffer`: a caller who sends
 * `Content-Type: application/json` gets the JSON parser, and its object would
 * otherwise reach the driver as a file's contents. 415 rather than 400 because
 * the request is well-formed and the media type is the mistake.
 */
function requireBytes(body: unknown, contentType: string | undefined): Buffer {
  if (Buffer.isBuffer(body)) return body
  throw new AppError(
    415,
    'bad_request',
    `Send the file as "Content-Type: application/octet-stream"; this route received ${contentType ?? '(none)'}.`,
  )
}

export interface SandboxRoutesOptions {
  /** Evaluates whether the caller may see physical host/node metadata (`clientId`). */
  canSeeHostMetadata?: (actor: AuthActor) => boolean
  /** Optional mutation rate limit override (defaults to production create-rate ceiling). */
  mutationRateLimit?: { max: number; timeWindow: string | number } | null
  /** Optional fallback listen port used when `Host` header is absent on preview-token minting. */
  fallbackPort?: number
  /** Deployment execution & payload ceilings served by `/api/v1/limits` (defaults to `DEFAULT_LIMITS`). */
  limits?: ContractLimits
  /** File read/upload/download size bounds (defaults to `limits` / `DEFAULT_LIMITS`). */
  maxFileReadBytes?: number
  maxUploadBytes?: number
  maxDownloadBytes?: number
}

const sandboxRoutes: FastifyPluginAsyncZod<SandboxRoutesOptions> = async (fastify, opts) => {
  const {
    CreateSandboxBodySchema,
    RunCommandBodySchema,
    RunCodeBodySchema,
    WriteFileBodySchema,
    ResumeBodySchema,
    SetTimeoutBodySchema,
    RefreshBodySchema,
    ForkSandboxBodySchema,
  } = createControlPlaneSchemas(opts.limits)
  const canSeeHostMetadata =
    opts.canSeeHostMetadata ?? ((actor: AuthActor) => actor.canSeeHostMetadata === true)
  const sandboxMutationRateLimit =
    opts.mutationRateLimit === null ? undefined : opts.mutationRateLimit
  const fallbackPort = opts.fallbackPort ?? 8787
  const maxFileReadBytes = opts.maxFileReadBytes ?? 4 * 1024 * 1024
  const maxUploadBytes = opts.maxUploadBytes ?? opts.limits?.maxUploadBytes ?? DEFAULT_LIMITS.maxUploadBytes
  const maxDownloadBytes = opts.maxDownloadBytes ?? opts.limits?.maxDownloadBytes ?? DEFAULT_LIMITS.maxDownloadBytes

  fastify.addHook('preHandler', fastify.authenticate)

  /**
   * Raw bytes reach the upload handler untouched (stage S4 item 6).
   *
   * Registered inside this plugin rather than on the app, so the media type is
   * accepted only where a route actually reads it — every other route in the
   * service still answers 415 to an octet-stream body, which is the truth.
   *
   * The parser buffers, and the ceiling that bounds that buffering is the
   * *route's* `bodyLimit`: Fastify resolves a parser's own `bodyLimit` only when
   * the route context has none, and a context always inherits the server's, so a
   * limit set here would be silently ignored. It is set on the route below.
   */
  fastify.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer' },
    (_request, body, done) => {
      done(null, body)
    },
  )

  fastify.post(
    '/',
    {
      ...(sandboxMutationRateLimit ? { config: { rateLimit: sandboxMutationRateLimit } } : {}),
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a sandbox',
        description:
          'Boots a MicroVM from a template and registers it to the caller. Counts against MAX_SANDBOXES_PER_USER; a 429 with code `quota_exceeded` means an existing sandbox must be killed first. `autoPause`/`autoResume` are fixed at boot (and only `autoPause` can be re-asserted on resume); additional persistent volumes can be hot-attached to a running sandbox via `POST /sandboxes/{id}/volumes`. `exposure` is create-time only: `restricted` (the default) gates every port behind the sandbox\'s traffic token, which is delivered **once**, on this response and on `GET /sandboxes/{id}/preview-urls`, and never on any other read.\n\nSend an `Idempotency-Key` header (8-255 characters, client-generated) to make this retry-safe: a retry with the same key and body replays the first response — token included, no second MicroVM — for 24 hours. The same key with a different body answers 409; a failed create releases the key so a retry re-attempts.',
        body: CreateSandboxBodySchema,
        response: { 201: CreateSandboxResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const result = await runIdempotent(fastify.idempotency, idempotencyScope(user, await fastify.projects.resolveForCreate(user, request.body.projectId)), request, 201, () =>
        fastify.sandboxes.createSandbox(user, request.body),
        body => fastify.sandboxes.assertOwnership(user, body.sandboxId),
        user.sub,
      )
      // The stored status is always this route's own success status: failures
      // release rather than store, so a replay is never a cached error.
      reply.code(result.status as 201)
      return result.body
    },
  )

  fastify.get('/:sandboxId/exposed-ports/:port', {
    schema: { tags: ['sandboxes'], security: [{ bearerAuth: [] }],
      summary: 'Get an exposed TCP port mapping',
      description: 'Direct TCP endpoint for a port declared by the template. Requires public exposure; applications must authenticate their own TCP clients.',
      params: SandboxIdParamsSchema.extend({ port: boundedIntegerParam({ label: 'port', min: 1, max: 65535 }) }),
      response: { 200: ExposedPortEndpointSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema,
        429: ErrorResponseSchema, 500: ErrorResponseSchema, 502: ErrorResponseSchema, 503: ErrorResponseSchema },
    },
  }, request => fastify.sandboxes.getExposedPort(requireUser(request), request.params.sandboxId, request.params.port))

  fastify.get(
    '/',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: "List the caller's sandboxes",
        description:
          "State is read live from the runtime and intersected with the ownership registry, so another caller's sandboxes are never listed. `limit` and `nextToken` page over the caller's accessible set. `activity` counts running, paused and pausing sandboxes in the active workspace before filters or pagination. Project-bound keys receive only counts within their bound project. Counts exclude untracked and reclaimed guests. Rows and activity share one inventory read; `GET /sandboxes/{id}` adds per-row detail.",
        querystring: ListSandboxesQuerySchema,
        response: { 200: ListSandboxesResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.listSandboxes(requireUser(request), request.query),
  )

  fastify.get(
    '/summary',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get live sandbox concurrency summary and resource allocation',
        description:
          'Returns live running/paused/pausing counts, active and paused concurrency ceilings, allocated CPU/RAM, and optional estimated hourly rate when billing is enabled.',
        response: { 200: SandboxQuotaSummaryResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.getQuotaSummary(requireUser(request)),
  )

  fastify.get(
    '/groups',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Group sandboxes by a neutral metadata key (e.g. run_id, tenant_id)',
        description:
          'Aggregates accessible sandboxes by any neutral metadata key (default `run_id`), returning per-group running/paused counts, elapsed runtime, burn rate, and estimated cost so far.',
        querystring: ListSandboxGroupsQuerySchema,
        response: { 200: ListSandboxGroupsResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.listSandboxGroups(requireUser(request), request.query),
  )

  fastify.post(
    '/bulk-kill',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Bulk terminate sandboxes matching metadata key-value pairs',
        description:
          'Terminates all accessible non-hosted sandboxes carrying every metadata key-value pair in `metadata` (AND-ed). Executes in bounded parallel batches and supports `dryRun: true`.',
        body: BulkKillSandboxesBodySchema,
        response: { 200: BulkKillSandboxesResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.bulkKillSandboxes(requireUser(request), request.body),
  )

  fastify.post(
    '/bulk',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Apply a lifecycle action to selected sandboxes',
        description:
          'Pauses, resumes, or deletes an explicit list of sandboxes. Each ID is resolved against the caller\'s accessible inventory first; unknown or inaccessible IDs are reported per row in `failed` rather than failing the request. Work runs in bounded parallel batches; every requested ID lands in either `succeededIds` or `failed`, so a client can keep the failed rows selected for retry.',
        body: BulkSandboxActionBodySchema,
        response: { 200: BulkSandboxActionResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.bulkActionSandboxes(requireUser(request), request.body),
  )

  fastify.get(
    '/:sandboxId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Describe a sandbox',
        description:
          'Richer than a list row: `cpuMilli` and `diskSizeMB` come from a second, native CubeAPI read. That read is best-effort — if it fails the other fields still return, because losing two optional numbers is better than losing the response. `autoPause`/`autoResume` and `exposure` are answered from what this control plane recorded at create, because CubeAPI echoes no lifecycle or exposure on any read; absent means unknown rather than off. The authoritative exposure answer — and the traffic token, when restricted — is `GET /sandboxes/{id}/preview-urls`. No `trafficAccessToken` ever appears here: the token is delivered once, at create, and the preview-urls route is its only later retrieval. `clientId` (the physical node\'s address) is operator-only — a node IP is infrastructure reconnaissance, and a tenant or an API key has no legitimate use for it.',
        params: SandboxIdParamsSchema,
        response: { 200: SandboxDetailSchema, ...ERRORS },
      },
    },
    async (request) => {
      const user = requireUser(request)
      const detail = await fastify.sandboxes.getSandbox(user, request.params.sandboxId)
      // The strip lives here, not in the service: the service has no caller
      // context, and `clientId` — CubeAPI's name for the node IP — is fleet
      // reconnaissance, the same class of fact the /admin/fleet gate protects.
      if (!canSeeHostMetadata(user)) delete detail.clientId
      return detail
    },
  )

  fastify.get(
    '/:sandboxId/preview-urls',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Preview URL inputs for a sandbox',
        description:
          'Everything needed to build and reach a public preview URL: the domain to build on, whether ports are token-gated, and the token itself when they are. URLs are not enumerated because the proxy routes *any* port — the builder rule is `https://{port}-{sandboxId}.{domain}/{path}`, also served as plain HTTP and as `http://{proxy}/sandbox/{sandboxId}/{port}/{path}` where a wildcard record or certificate is not available. A restricted sandbox answers 403 to any request not carrying the token (header `e2b-traffic-access-token`); a public one answers anyone with the URL. Unlike every other sandbox route, visibility here is org-scoped: the preview credential is the organization\'s, so any member of the creating org may read it, and a sandbox created outside an organization stays owner-only.',
        params: SandboxIdParamsSchema,
        response: { 200: PreviewUrlsResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.getPreviewUrls(requireUser(request), request.params.sandboxId),
  )

  fastify.post(
    '/:sandboxId/preview-token',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Mint a short-lived signed per-port preview URL token',
        description:
          'Issues an expiring HMAC-SHA256 preview token bound strictly to `(sandboxId, port)` for private-by-default preview URLs (HTTP + WebSocket/HMR) without exposing master API keys or sandbox-wide traffic tokens. Internal guest ports (49983, 49999) are refused.',
        params: SandboxIdParamsSchema,
        body: CreatePreviewTokenBodySchema,
        response: { 201: CreatePreviewTokenResponseSchema, 403: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      // Rely on Fastify's trustProxy-gated request.protocol (never raw spoofable x-forwarded-proto).
      const proto = request.protocol === 'https' ? 'https' : 'http'
      const rawHost = typeof request.headers.host === 'string' ? request.headers.host.trim() : ''
      const host = /^[A-Za-z0-9.\-:\[\]]+$/.test(rawHost) ? rawHost : `127.0.0.1:${fallbackPort}`
      const result = await fastify.sandboxes.mintPreviewToken(
        requireUser(request),
        request.params.sandboxId,
        request.body,
        `${proto}://${host}`,
      )
      reply.code(201)
      return result
    },
  )

  fastify.post(
    '/:sandboxId/tokens',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Mint a short-lived single-sandbox scoped browser token',
        description:
          'Issues an expiring browser token (`cvs_...`) restricted strictly to ONE sandbox and explicit capability scopes (`exec`, `pty`, `files`, `ports`) so client frontends never hold master API keys. Cannot be called by another scoped token.',
        params: SandboxIdParamsSchema,
        body: CreateSandboxTokenBodySchema,
        response: { 201: CreateSandboxTokenResponseSchema, 403: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const result = await fastify.sandboxes.mintBrowserToken(
        requireUser(request),
        request.params.sandboxId,
        request.body,
      )
      reply.code(201)
      return result
    },
  )

  fastify.post(
    '/:sandboxId/ssh-tokens',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Mint a short-lived SSH access token for a sandbox',
        description:
          'Provisions a fresh per-sandbox OpenSSH keypair into the guest sshd `authorized_keys`. The private key is returned exactly once and only its SHA-256 hash is stored. Connect through the returned WebSocket SSH host, public port, and ProxyCommand, or use the ready-to-use command. Requires a running SSH-ready template with OpenSSH (or a paused sandbox whose policy allows auto-resume). Default TTL is 1 hour (max 24 hours). Revoking a token removes its marker and terminates all active guest sshd sessions on the sandbox.',
        params: SandboxIdParamsSchema,
        body: CreateSshTokenBodySchema,
        response: {
          201: CreateSshTokenResponseSchema,
          403: ErrorResponseSchema,
          409: ErrorResponseSchema,
          ...ERRORS,
        },
      },
    },
    async (request, reply) => {
      const result = await fastify.sandboxes.createSshToken(
        requireUser(request),
        request.params.sandboxId,
        request.body,
      )
      reply.code(201)
      return result
    },
  )

  fastify.get(
    '/:sandboxId/ssh-tokens',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List SSH access tokens for a sandbox',
        description:
          'Returns token metadata only; private key material is never readable again after creation. Includes the direct WebSocket `sshAccess` endpoint when direct SSH access is enabled.',
        params: SandboxIdParamsSchema,
        response: { 200: ListSshTokensResponseSchema, 403: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.listSshTokens(requireUser(request), request.params.sandboxId),
  )

  fastify.delete(
    '/:sandboxId/ssh-tokens',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Revoke all SSH access tokens for a sandbox',
        description:
          'Revokes every unrevoked token grant for the sandbox, removing their key markers from a running guest before marking them revoked, and terminates all active guest sshd sessions on the sandbox. A paused sandbox must be resumed first; a definitively gone sandbox is marked revoked without guest cleanup.',
        params: SandboxIdParamsSchema,
        response: { 200: RevokeAllSshGrantsResponseSchema, 403: ErrorResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.revokeAllSshTokens(requireUser(request), request.params.sandboxId),
  )

  fastify.delete(
    '/:sandboxId/ssh-tokens/:tokenId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Revoke one SSH access token',
        description:
          'Removes the token key marker from a running guest before marking the grant revoked, and terminates all active guest sshd sessions on the sandbox. A paused sandbox must be resumed first; a definitively gone sandbox is marked revoked without guest cleanup.',
        params: SshTokenParamsSchema,
        response: { 200: RevokeSshGrantResponseSchema, 403: ErrorResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.revokeSshToken(
        requireUser(request),
        request.params.sandboxId,
        request.params.tokenId,
      ),
  )

  fastify.post(
    '/:sandboxId/ssh-keys',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Authorize an OpenSSH public key for SSH access',
        description:
          'Authorizes a customer-owned OpenSSH public key in the sandbox guest `authorized_keys` for direct SSH over WebSocket. Private keys never reach Corevelos. Requires a running SSH-ready template with OpenSSH (or a paused sandbox whose policy allows auto-resume). Revoking a key removes its marker and terminates all active guest sshd sessions on the sandbox.',
        params: SandboxIdParamsSchema,
        body: CreateSshKeyBodySchema,
        response: {
          201: CreateSshKeyResponseSchema,
          403: ErrorResponseSchema,
          409: ErrorResponseSchema,
          ...ERRORS,
        },
      },
    },
    async (request, reply) => {
      const result = await fastify.sandboxes.createSshKey(
        requireUser(request),
        request.params.sandboxId,
        request.body,
      )
      reply.code(201)
      return result
    },
  )

  fastify.get(
    '/:sandboxId/ssh-keys',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List authorized SSH public keys for a sandbox',
        description:
          'Returns public key metadata (fingerprints) and the direct WebSocket `sshAccess` endpoint when direct SSH access is enabled.',
        params: SandboxIdParamsSchema,
        response: { 200: ListSshKeysResponseSchema, 403: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.listSshKeys(requireUser(request), request.params.sandboxId),
  )

  fastify.delete(
    '/:sandboxId/ssh-keys',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Revoke all SSH public key grants for a sandbox',
        description:
          'Revokes every unrevoked public-key grant for the sandbox, removing their markers from a running guest before marking them revoked, and terminates all active guest sshd sessions on the sandbox. A paused sandbox must be resumed first; a definitively gone sandbox is marked revoked without guest cleanup.',
        params: SandboxIdParamsSchema,
        response: { 200: RevokeAllSshGrantsResponseSchema, 403: ErrorResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.revokeAllSshKeys(requireUser(request), request.params.sandboxId),
  )

  fastify.delete(
    '/:sandboxId/ssh-keys/:keyId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Revoke one authorized SSH public key',
        description:
          'Removes the key marker from a running guest before marking the grant revoked, and terminates all active guest sshd sessions on the sandbox. A paused sandbox must be resumed first; a definitively gone sandbox is marked revoked without guest cleanup.',
        params: SshKeyParamsSchema,
        response: { 200: RevokeSshGrantResponseSchema, 403: ErrorResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.revokeSshKey(requireUser(request), request.params.sandboxId, request.params.keyId),
  )

  fastify.get(
    '/:sandboxId/ssh-audit',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read the SSH session and authentication audit snapshot for a sandbox',
        description:
          'Returns the active guest sshd session count and recent accepted/failed SSH login events parsed from the guest sshd auth log, plus alert state when failed logins reach the configured threshold. Requires direct SSH access and a running sandbox.',
        params: SandboxIdParamsSchema,
        response: { 200: SshAccessAuditSchema, 403: ErrorResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.getSshAccessAudit(requireUser(request), request.params.sandboxId),
  )

  fastify.delete(
    '/:sandboxId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Kill a sandbox',
        description:
          'Terminates the MicroVM and releases its loopback storage extents. Idempotent from the API surface: a sandbox the caller does not own reports 404.',
        params: SandboxIdParamsSchema,
        // A 204 carries no body; the schema exists so the generated document
        // still documents the success status alongside the error envelopes.
        response: { 204: z.null(), ...ERRORS },
      },
    },
    async (request, reply) => {
      await fastify.sandboxes.killSandbox(requireUser(request), request.params.sandboxId)
      // Fastify strips the body for a 204, so nothing is serialized here.
      return reply.code(204).send(null)
    },
  )

  fastify.post(
    '/:sandboxId/commands',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Run a shell command',
        description:
          'A non-zero exit is still HTTP 200: read `exitCode`. `timeoutMs` always reaches the guest, defaulted server-side so an omitted field can never mean "no timeout". With `background: true` the response is 202 and carries a pid instead of the streams — poll `GET …/processes/{pid}/output` for the retained tail.',
        params: SandboxIdParamsSchema,
        body: RunCommandBodySchema,
        // Two success statuses because there are two outcomes: 200 means the
        // command has already finished and this is its result, 202 means it is
        // still running and this is how to find it. A single union body would make
        // every client discriminate on a missing field instead of on the status.
        response: {
          200: RunCommandResponseSchema,
          202: StartCommandResponseSchema,
          408: ErrorResponseSchema, 413: ErrorResponseSchema,
          ...ERRORS,
        },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      if (request.body.background) {
        const started = await fastify.sandboxes.startCommand(
          user,
          request.params.sandboxId,
          request.body,
        )
        return reply.code(202).send(started)
      }
      const abort = new AbortController()
      const release = guestHttpResponseBudget.hold(reply, MAX_COMMAND_OUTPUT_BYTES, 'json')
      const close = () => abort.abort()
      reply.raw.on('close', close)
      request.raw.on('aborted', close)
      try {
        return reply.code(200).send(await fastify.sandboxes.runCommand(user, request.params.sandboxId, request.body, abort.signal))
      } catch (error) {
        release()
        throw error
      } finally {
        reply.raw.off('close', close)
        request.raw.off('aborted', close)
      }
    },
  )

  // ── Process control (stage S3 item 6) ───────────────────────────────────
  //
  // A pid is only addressable inside one sandbox, so these are nested rather than
  // given a top-level noun: the ownership check that guards them is the sandbox's.

  fastify.get(
    '/:sandboxId/processes',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List running processes',
        description:
          "Everything envd is running, including PTY sessions and the template's own start command — not only commands this API started. `captured` marks the rows whose output is retrievable.",
        params: SandboxIdParamsSchema,
        response: { 200: ListProcessesResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.listProcesses(requireUser(request), request.params.sandboxId),
  )

  fastify.get(
    '/:sandboxId/processes/:pid/output',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read a background command output tail',
        description:
          'The retained tail for a command started with `background: true`. Each stream retains 65,536 characters. Live capture stops after 256 KiB of combined UTF-8 output to bound SDK buffering; the process continues and `error` explains that sustained logs should go to guest files. After detaching, process status is observed from the guest. 404 when this control plane never captured that pid.',
        params: ProcessIdParamsSchema,
        response: { 200: ProcessOutputResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.processOutput(
        requireUser(request),
        request.params.sandboxId,
        request.params.pid,
      ),
  )

  fastify.post(
    '/:sandboxId/processes/:pid/stdin',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: "Write to a process's stdin",
        description:
          'The command must have been started with `stdin: true`. `eof` closes stdin after the write, which is how an interactive program is told the input is over.',
        params: ProcessIdParamsSchema,
        body: SendStdinBodySchema,
        response: { 200: SendStdinResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.sendStdin(
        requireUser(request),
        request.params.sandboxId,
        request.params.pid,
        request.body,
      ),
  )

  fastify.delete(
    '/:sandboxId/processes/:pid',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Kill a process',
        description:
          'SIGKILL. `killed: false` means the process was already gone — the request still succeeded, and any retained output tail is kept so the exit can still be read.',
        params: ProcessIdParamsSchema,
        response: { 200: KillProcessResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.killProcess(
        requireUser(request),
        request.params.sandboxId,
        request.params.pid,
      ),
  )

  // ── Metrics ───────────────────────────────────────────────────────────

  fastify.get(
    '/:sandboxId/metrics',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Sample resource usage',
        description:
          'CPU and memory usage for one sandbox, read from Corevelos-runtime metering (`GET /v1/metering/sandboxes/{id}` — the same source billing metering uses), via `?source=`:\n\n- **`host`** (default) — host-sandbox cgroup counters, collected outside the guest. It costs no guest compute and **does not wake a paused sandbox**. CPU is a rate across runtime collection samples, so the first reading for a sandbox has no `cpu.usedPct`; it fills in once two distinct samples land. Memory is the host cgroup charge (it includes the VMM).\n- **`guest-workload`** — guest workload container cgroup counters, excluding management processes, with the finite workload limit as denominator when present. It resets its CPU baseline on epoch changes.\n\nBoth sources are pause-safe and never run commands in the guest. Disk, load, uptime and process count are not exposed by runtime metering and are always named in `unavailable`. This is a single sample, not a time series: poll it and keep the points yourself. Any unavailable measurement is absent and named in `unavailable`, which never means zero.',
        params: SandboxIdParamsSchema,
        querystring: SandboxMetricsQuerySchema,
        response: { 200: SandboxMetricsSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.getMetrics(
        requireUser(request),
        request.params.sandboxId,
        request.query.source,
      ),
  )

  // ── System logs ───────────────────────────────────────────────────────

  fastify.get(
    '/:sandboxId/logs',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read the sandbox’s system log',
        description:
          'The MicroVM’s own lifecycle record — boot, snapshot restore, agent readiness, pause and shutdown — as Cubelet emitted it. **Not guest output**: a command’s stdout belongs to that command, not here — measured against a real host, running commands adds no lines at all, so this is a lifecycle record to read after something went wrong rather than a progress feed to poll. Messages are passed through exactly as Cubelet wrote them, including the occasional line it split mid-record. `limit` returns the most *recent* lines, oldest-first within the window, and `total`/`truncated` say how much was left out. There is no cursor, deliberately: CubeAPI accepts `cursor` and `direction` and ignores both, so a paginated tail would silently re-read the first page forever — the whole record is read and windowed by this service instead. Unlike `/metrics` this does **not** wake a paused sandbox; a paused sandbox’s log is readable and keeps growing across the pause. Logs die with the sandbox, though: after a kill this answers 404, so anything worth keeping must be read first.',
        params: SandboxIdParamsSchema,
        querystring: LogsQuerySchema,
        response: { 200: SandboxLogsResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.getSandboxLogs(
        requireUser(request),
        request.params.sandboxId,
        request.query,
      ),
  )

  fastify.get(
    '/:sandboxId/code/languages',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Detect installed code interpreter languages',
        description: 'Inspects this running sandbox without executing a code cell or changing kernel state. Installed shell executables are not evidence of code kernel support. Paused sandboxes must be resumed first.',
        params: SandboxIdParamsSchema,
        response: { 200: CodeLanguagesResponseSchema, ...ERRORS, 409: ErrorResponseSchema },
      },
    },
    async request => fastify.sandboxes.getCodeLanguages(requireUser(request), request.params.sandboxId),
  )

  fastify.post(
    '/:sandboxId/code',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Evaluate code in the stateful kernel',
        description:
          'Kernel state persists across calls in one sandbox. A raised exception is reported in `error` with HTTP 200 — the API call succeeded, the code did not.',
        params: SandboxIdParamsSchema,
        body: RunCodeBodySchema,
        response: { 200: RunCodeResponseSchema, ...ERRORS, 408: ErrorResponseSchema, 409: ErrorResponseSchema, 413: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const abort = new AbortController()
      const release = guestHttpResponseBudget.hold(reply, MAX_COMMAND_OUTPUT_BYTES, 'json')
      const close = () => abort.abort()
      reply.raw.on('close', close)
      request.raw.on('aborted', close)
      try {
        return await fastify.sandboxes.runCode(requireUser(request), request.params.sandboxId, request.body, { signal: abort.signal })
      } catch (error) {
        release()
        throw error
      } finally {
        reply.raw.off('close', close)
        request.raw.off('aborted', close)
      }
    },
  )

  fastify.post(
    '/:sandboxId/files',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Write a UTF-8 file',
        description:
          'Paths must be absolute and free of `..` segments. Never write master API keys or long-lived secrets into a guest file.',
        params: SandboxIdParamsSchema,
        body: WriteFileBodySchema,
        response: { 201: WriteFileResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const written = await fastify.sandboxes.writeFile(
        requireUser(request),
        request.params.sandboxId,
        request.body,
      )
      reply.code(201)
      return written
    },
  )

  fastify.get(
    '/:sandboxId/files',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read a UTF-8 file',
        description:
          'Actual streamed bytes are limited by MAX_FILE_READ_BYTES, even if file size changes after stat. Excess output returns 413; busy response capacity returns 429.',
        params: SandboxIdParamsSchema,
        querystring: ReadFileQuerySchema,
        response: { 200: ReadFileResponseSchema, 413: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const release = guestHttpResponseBudget.hold(reply, maxFileReadBytes, 'json')
      try {
        return await fastify.sandboxes.readFile(requireUser(request), request.params.sandboxId, request.query.path)
      } catch (error) { release(); throw error }
    },
  )


  // ── Binary transfer (stage S4 item 6) ───────────────────────────────────
  //
  // Two routes beside the UTF-8 pair above, not a widening of it. The text routes
  // carry their payload inside a JSON document, and a JSON string is UTF-16 code
  // points: every byte sequence that is not valid UTF-8 comes back through it as
  // U+FFFD, so an archive or an image pushed through `POST /files` arrives
  // corrupted and nothing on either end reports an error. Bytes need a route that
  // never decodes them.
  //
  // `application/octet-stream` rather than `multipart/form-data`: one file per
  // request needs no envelope, a browser can put a `File` straight into the body,
  // and skipping multipart skips both a dependency and its own parser's limits.
  // The path travels in the query string because the body is the file.

  fastify.post(
    '/:sandboxId/files/upload',
    {
      // The ceiling for one upload, and the only thing standing between this
      // process and a hostile body: Fastify aborts the request as soon as either
      // `content-length` or the bytes received pass it, so nothing larger is ever
      // fully buffered. Served to clients through `GET /api/v1/limits`.
      bodyLimit: maxUploadBytes,
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Upload a file as raw bytes',
        description:
          'The request body *is* the file — no JSON, no base64, no multipart envelope. Bytes are written to `path` exactly as sent, so archives and images survive the round trip that `POST /files` would corrupt.\n\nA body larger than the deployment\u2019s `maxUploadBytes` is refused with **413** before it is buffered; read the ceiling from `GET /api/v1/limits` rather than assuming one. An empty body is a valid upload and creates an empty file. Never upload master API keys or long-lived secrets into a guest.',
        consumes: ['application/octet-stream'],
        params: SandboxIdParamsSchema,
        querystring: BinaryFileQuerySchema,
        // `unknown` because the body is a Buffer and there is nothing about it a
        // schema could usefully assert — but declared, because `@fastify/swagger`
        // only reads `consumes` when a body exists, and an upload route whose
        // OpenAPI document describes no request body generates a client that
        // cannot send a file. The meta is the OpenAPI 3 spelling of "raw bytes".
        // `z.unknown()` parses by passing its input straight through, so the
        // Buffer the parser produced is the Buffer the handler receives.
        body: z.unknown().meta({ type: 'string', contentEncoding: 'binary' }),
        response: { 201: WriteFileResponseSchema, 413: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const written = await fastify.sandboxes.uploadFile(
        requireUser(request),
        request.params.sandboxId,
        request.query.path,
        requireBytes(request.body, request.headers['content-type']),
      )
      reply.code(201)
      return written
    },
  )

  fastify.get(
    '/:sandboxId/files/download',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Download a file as raw bytes',
        description:
          'Answers the file\u2019s bytes with `Content-Disposition: attachment` naming the guest basename, so a browser saves it under the name it has in the sandbox.\n\nThe guest file is stat-ed first: anything larger than the deployment\u2019s `maxDownloadBytes` is refused with **413** rather than buffered into this process. `Cache-Control: no-store` because a tenant\u2019s file must not sit in a shared proxy, and `X-Content-Type-Options: nosniff` because a downloaded byte stream must never be interpreted as markup.',
        params: SandboxIdParamsSchema,
        querystring: BinaryFileQuerySchema,
        response: {
          // Declared as a content type rather than a schema, because the payload
          // is not JSON and the OpenAPI document would otherwise describe this
          // route as returning nothing at all. Fastify never runs a serializer
          // over an `ArrayBuffer`-backed payload, so nothing here touches the
          // bytes; it only documents them.
          200: {
            content: {
              'application/octet-stream': {
                schema: z.unknown().meta({ type: 'string', contentEncoding: 'binary' }),
              },
            },
            description: 'The file\u2019s bytes, named by `Content-Disposition`.',
          },
          413: ErrorResponseSchema,
          ...ERRORS,
        },
      },
    },
    async (request, reply) => {
      const release = guestHttpResponseBudget.hold(reply, maxDownloadBytes, 'binary')
      try {
        const file = await fastify.sandboxes.downloadFile(
          requireUser(request),
          request.params.sandboxId,
          request.query.path,
        )
        // Binary replies skip JSON serialization and preserve the original bytes.
        return reply
          .header('content-type', 'application/octet-stream')
          .header('content-length', String(file.content.byteLength))
          .header('content-disposition', contentDisposition(file.name))
          .header('cache-control', 'no-store')
          .header('x-content-type-options', 'nosniff')
          .send(file.content)
      } catch (error) { release(); throw error }
    },
  )

  // ── Filesystem inspection (stage S3 item 5) ─────────────────────────────
  //
  // Read and write live above under `/files`; these cover the rest of envd's
  // filesystem service. Nested under `/files/…` rather than given a top-level
  // noun because they are all operations on one sandbox's filesystem, and the
  // ownership check that guards them is the sandbox's, not the path's.

  fastify.get(
    '/:sandboxId/files/list',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List a directory',
        description:
          '`depth` recurses, capped at 5: an unbounded walk of a dependency tree is a denial-of-service against this process, not a feature. Symlinks are reported, never followed.',
        params: SandboxIdParamsSchema,
        querystring: ListFilesQuerySchema,
        response: { 200: ListFilesResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.listFiles(requireUser(request), request.params.sandboxId, request.query),
  )

  fastify.get(
    '/:sandboxId/files/info',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Stat a file or directory',
        description:
          'A missing path is a 404. Use `/files/exists` when absence is the expected answer rather than an error.',
        params: SandboxIdParamsSchema,
        querystring: FileInfoQuerySchema,
        response: { 200: FileEntrySchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.statFile(
        requireUser(request),
        request.params.sandboxId,
        request.query.path,
      ),
  )

  fastify.get(
    '/:sandboxId/files/exists',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Test whether a path exists',
        description: 'Absence is a 200 with `exists: false`, not a 404 — probing should not require catching an error.',
        params: SandboxIdParamsSchema,
        querystring: FileInfoQuerySchema,
        response: { 200: FileExistsResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.fileExists(
        requireUser(request),
        request.params.sandboxId,
        request.query.path,
      ),
  )

  fastify.post(
    '/:sandboxId/files/mkdir',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a directory',
        description:
          'Creates parents as needed. Idempotent: an existing directory is a 200 with `created: false`, not a conflict.',
        params: SandboxIdParamsSchema,
        body: MakeDirBodySchema,
        response: { 200: MakeDirResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.makeDir(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.post(
    '/:sandboxId/files/move',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Move or rename a file or directory',
        description: 'A rename within the guest. Both paths must be absolute and free of `..` segments.',
        params: SandboxIdParamsSchema,
        body: MoveFileBodySchema,
        response: { 200: MoveFileResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.moveFile(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.delete(
    '/:sandboxId/files',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Remove a file or directory',
        description: 'Recursive for a directory. There is no trash: the guest extents are released immediately.',
        params: SandboxIdParamsSchema,
        querystring: RemoveFileQuerySchema,
        response: { 200: RemoveFileResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.removeFile(
        requireUser(request),
        request.params.sandboxId,
        request.query.path,
      ),
  )

  fastify.post(
    '/:sandboxId/fork',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Copy a running sandbox into a new one',
        description:
          'Not an upstream primitive: CubeAPI has no fork, so this is a dirty-page snapshot of the parent followed by a create whose `templateID` is that snapshot. What you get is a **full VM restore, not a disk copy** — measured against a real host, the child came up with the parent’s tmpfs contents intact and the parent’s background process still running under the same pid, its uptime continuing rather than restarting. The parent is left running and answering commands throughout.\n\n**The snapshot outlives this call and is yours to remove.** It is the child’s copy-on-write base, so upstream refuses to delete it while the child is alive (`still has 1 active runtime ref(s)`): kill the child first, then delete `forkedFrom.snapshotId`. Nothing here deletes it for you — except on a failed fork, where nothing references it.\n\nTwo refusals, both 409 and both deliberate: a **paused** parent has no live memory to capture (resume it first), and a parent with **volumes attached** cannot be forked at all, because the child inherits the mount table along with the memory — sharing the volume would put two kernels on one filesystem, and dropping it would leave a mount point with nothing behind it. Counts against the sandbox quota like any other create.\n\nAccepts an `Idempotency-Key` header with the same semantics as create: same key and body replays the first child — the parent is not snapshotted a second time — while the same key with a different body answers 409.',
        params: SandboxIdParamsSchema,
        body: ForkSandboxBodySchema,
        response: { 201: ForkSandboxResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const user = requireUser(request)
      const result = await runIdempotent(fastify.idempotency, idempotencyScope(user, user.keyProjectId ?? null), request, 201, async () =>
        fastify.sandboxes.forkSandbox(user, request.params.sandboxId, request.body),
        async body => {
          await fastify.sandboxes.assertOwnership(user, request.params.sandboxId)
          await fastify.sandboxes.assertOwnership(user, body.sandboxId)
        },
        user.sub,
      )
      // The stored status is always this route's own success status: failures
      // release rather than store, so a replay is never a cached error.
      reply.code(result.status as 201)
      return result.body
    },
  )

  fastify.post(
    '/:sandboxId/volumes',
    {
      ...(sandboxMutationRateLimit ? { config: { rateLimit: sandboxMutationRateLimit } } : {}),
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Hot-attach a persistent volume to a running sandbox',
        description:
          'Mounts an existing persistent volume owned by this workspace into a running MicroVM over virtiofs (Cube v0.9.0+). The mount persists across pause, resume, and snapshot.',
        params: SandboxIdParamsSchema,
        body: AttachSandboxVolumeBodySchema,
        response: { 204: z.undefined(), ...ERRORS },
      },
    },
    async (request, reply) => {
      await fastify.sandboxes.attachVolume(
        requireUser(request),
        request.params.sandboxId,
        request.body,
      )
      return reply.code(204).send()
    },
  )

  fastify.post(
    '/:sandboxId/snapshots',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Take a dirty-page CoW snapshot',
        description:
          'Native CubeAPI primitive. The snapshot is registered to the caller, so only they can roll it back or see it in the catalog.',
        params: SandboxIdParamsSchema,
        body: CreateSnapshotBodySchema,
        response: { 201: CreateSnapshotResponseSchema, ...ERRORS },
      },
    },
    async (request, reply) => {
      const snapshot = await fastify.sandboxes.createSnapshot(
        requireUser(request),
        request.params.sandboxId,
        request.body,
      )
      reply.code(201)
      return snapshot
    },
  )

  fastify.post(
    '/:sandboxId/rollback',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Restore a snapshot in place',
        description:
          'Native CubeAPI primitive. The snapshot must belong to the caller *and* to this sandbox. The cached envd session is dropped because the guest disk moved underneath it.',
        params: SandboxIdParamsSchema,
        body: RollbackBodySchema,
        response: { 200: RollbackResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.rollback(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.put(
    '/:sandboxId/network',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Replace the Layer-7 egress policy',
        description:
          'Native CubeAPI primitive, and the mechanism that lets a sandbox call a third-party API without ever holding the key: a rule with `action.inject` tells CubeEgress to add a header the guest never wrote and cannot read back. Injection is only honoured on an allowing rule over HTTPS with a matching host or SNI.\n\n**This replaces, it does not merge.** The body is the complete desired policy; any field omitted is cleared upstream. Send the whole policy every time. Unknown fields are rejected rather than ignored, because under replacement semantics a typo is indistinguishable from a deliberate omission — `allowOu` would quietly clear `allowOut`.\n\n`inject.secret` is write-only. It is never returned by this route or any other, is never logged, and is scrubbed from upstream error text; the response echoes which header each credential is injected into, and nothing more. Note what injection does and does not guarantee: the credential is genuinely absent from the guest\u2019s environment and filesystem, but it is added to a request the guest makes, so a guest that reaches an endpoint which echoes request headers can read it back. Point `match.host`/`match.sni` at services that do not.\n\nA sandbox must be running: upstream answers 409 for a paused one. An `allowOut` list must be paired with a closed default \u2014 `allowInternetAccess: false`, or `0.0.0.0/0` in `denyOut`. That is CubeMaster\u2019s rule and it is checked here first, so the failure names the fix.',
        params: SandboxIdParamsSchema,
        body: SandboxNetworkPolicySchema,
        response: { 200: SandboxNetworkStateSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.updateNetwork(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.get(
    '/:sandboxId/network',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Read the last applied egress policy',
        description:
          'CubeAPI has no policy read endpoint, so this returns the control plane\u2019s persisted record of its last confirmed application. `known: false` means an application is unconfirmed, including after a failed replacement; it does **not** mean the sandbox is unrestricted. Changes made outside the control plane cannot be observed here. Credentials are absent from `rules[].action.inject`, which carries the header name and format only.',
        params: SandboxIdParamsSchema,
        response: { 200: SandboxNetworkStateSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.getNetwork(requireUser(request), request.params.sandboxId),
  )

  fastify.post(
    '/:sandboxId/pause',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Freeze the MicroVM',
        description:
          'Native CubeAPI primitive. Upstream answers 204; this API returns a body so clients can confirm which sandbox was paused.',
        params: SandboxIdParamsSchema,
        response: { 200: PauseResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) => fastify.sandboxes.pause(requireUser(request), request.params.sandboxId),
  )

  fastify.post(
    '/:sandboxId/resize',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Resize a running sandbox CPU and memory',
        description:
          'Native CubeAPI primitive, scale-up only. `cpu` is a whole-vCPU millicore target and `memory` is a 128 MiB-aligned MiB target; at least one is required. Invalid targets (including targets above the template ceiling) answer 400; paused, busy, capability-missing or capacity-exhausted sandboxes answer 409. Equal targets are an idempotent 200 no-op.',
        params: SandboxIdParamsSchema,
        body: ResizeSandboxBodySchema,
        response: { 200: ResizeSandboxResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.resizeSandbox(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.post(
    '/:sandboxId/resume',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Thaw a paused MicroVM',
        description:
          'Native CubeAPI primitive. `timeoutSeconds` restarts the lifetime clock; `autoPause` re-pauses instead of killing when it expires.',
        params: SandboxIdParamsSchema,
        body: ResumeBodySchema,
        response: { 200: ResumeResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.resume(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.post(
    '/:sandboxId/refresh',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Push the reclamation deadline out',
        description:
          'The keepalive. `extendBySeconds` adds to the lifetime **still remaining**; an empty body resets the clock to the lifetime this sandbox was last given, so a loop need not remember its own TTL or guess the deployment default. Neither is an upstream primitive: CubeAPI\u2019s refresh and timeout routes are the same operation under two names \u2014 both replace the deadline with `now + duration` \u2014 so the remaining-lifetime arithmetic happens here, against the deadline upstream reports rather than the caller\u2019s clock. The response says what was applied and whether `MAX_SANDBOX_TIMEOUT_SECONDS` cut it (`clamped`), because a keepalive that silently gets less than it asked for is how a sandbox dies mid-job. Works on a paused sandbox and leaves it paused. Use `POST /timeout` instead to choose the lifetime outright rather than relative to what is left.',
        params: SandboxIdParamsSchema,
        body: RefreshBodySchema,
        response: { 200: SandboxRefreshResponseSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.refreshSandbox(requireUser(request), request.params.sandboxId, request.body),
  )

  fastify.post(
    '/:sandboxId/timeout',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Replace the remaining lifetime',
        description:
          'Measured from now, not from creation, and it *replaces* rather than extends \u2014 sending 60 to a sandbox with an hour left leaves it a minute. Capped by MAX_SANDBOX_TIMEOUT_SECONDS. For a keepalive that adds to what is left, use `POST /refresh`.',
        params: SandboxIdParamsSchema,
        body: SetTimeoutBodySchema,
        response: { 200: SandboxSchema, 409: ErrorResponseSchema, ...ERRORS },
      },
    },
    async (request) =>
      fastify.sandboxes.setSandboxTimeout(
        requireUser(request),
        request.params.sandboxId,
        request.body.timeoutSeconds,
      ),
  )
}

export default sandboxRoutes

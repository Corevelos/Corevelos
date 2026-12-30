/**
 * Error taxonomy and the single wire envelope every failure is rendered into
 * Routes and services throw `AppError`; the Fastify
 * error handler in `src/app.ts` is the only place allowed to format a response
 * body, so clients see one shape no matter which layer failed.
 */
import {
  AuthenticationError,
  CommandExitError,
  FileNotFoundError,
  InvalidArgumentError,
  NotEnoughSpaceError,
  NotFoundError,
  RateLimitError,
  SandboxError,
  SandboxNotFoundError,
  SandboxNotRunningError,
  SandboxUnreachableError,
  TemplateError,
  TimeoutError,
} from 'e2b'

/**
 * Stable, machine-readable error codes. Clients branch on these; the `message`
 * field is prose that may change without notice.
 */
export type ErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthorized'
  | 'token_expired'
  | 'forbidden'
  | 'scope_denied'
  | 'not_found'
  | 'sandbox_not_found'
  | 'file_not_found'
  | 'webhook_required'
  | 'invalid_cron'
  | 'conflict'
  | 'payload_too_large'
  | 'quota_exceeded'
  | 'tier_limit'
  | 'payment_required'
  | 'inference_review_required'
  | 'rate_limited'
  | 'sandbox_timeout'
  | 'request_timeout'
  | 'template_error'
  | 'template_oci_unavailable'
  | 'template_capture_unavailable'
  | 'template_capture_unconfirmed'
  | 'template_source_invalid'
  | 'insufficient_storage'
  | 'cluster_at_capacity'
  | 'upstream_unauthorized'
  | 'upstream_unavailable'
  | 'upstream_rate_limited'
  | 'upstream_error'
  | 'network_policy_unconfirmed'
  | 'ssh_access_unavailable'
  | 'ssh_not_available'
  | 'ssh_provisioning_failed'
  | 'ssh_revocation_failed'
  | 'sandbox_not_running'
  | 'sandbox_paused'
  | 'internal_error'

/** The only error body this service ever returns. */
export interface ErrorEnvelope {
  error: { code: string; message: string; details?: unknown }
}

export interface AppErrorOptions {
  /** Structured extra context. Safe to show the caller — never put secrets here. */
  details?: unknown
  /** Rendered as a `Retry-After` response header when present. */
  retryAfterSeconds?: number
  cause?: unknown
}

/** Every deliberate failure in this service is an `AppError`. */
export class AppError extends Error {
  readonly statusCode: number
  readonly code: ErrorCode
  readonly details?: unknown
  readonly retryAfterSeconds?: number

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    options: AppErrorOptions = {},
  ) {
    super(message, { cause: options.cause })
    this.name = 'AppError'
    this.statusCode = statusCode
    this.code = code
    this.details = options.details
    this.retryAfterSeconds = options.retryAfterSeconds
  }

  toEnvelope(): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    }
  }
}

export const badRequest = (message: string, details?: unknown): AppError =>
  new AppError(400, 'bad_request', message, { details })

export const unauthorized = (message: string, code: ErrorCode = 'unauthorized'): AppError =>
  new AppError(401, code, message)

export const forbidden = (message: string): AppError => new AppError(403, 'forbidden', message)

export const notFound = (message: string, code: ErrorCode = 'not_found'): AppError =>
  new AppError(404, code, message)

export const sandboxNotFound = (sandboxId: string): AppError =>
  new AppError(404, 'sandbox_not_found', `Sandbox ${sandboxId} was not found.`)

export const conflict = (message: string, retryAfterSeconds?: number): AppError =>
  new AppError(409, 'conflict', message, { retryAfterSeconds })

export const payloadTooLarge = (message: string, details?: unknown): AppError =>
  new AppError(413, 'payload_too_large', message, { details })

export const quotaExceeded = (message: string, details?: unknown, retryAfterSeconds?: number): AppError =>
  new AppError(429, 'quota_exceeded', message, { details, retryAfterSeconds })

export const internalError = (message: string, cause?: unknown): AppError =>
  new AppError(500, 'internal_error', message, { cause })

export const upstreamError = (message: string, cause?: unknown): AppError =>
  new AppError(502, 'upstream_error', message, { cause })

export const upstreamUnavailable = (message: string, retryAfterSeconds?: number): AppError =>
  new AppError(503, 'upstream_unavailable', message, { retryAfterSeconds })

/** Shared native capacity is a platform availability problem, not a customer's quota. */
export const gatewayRateLimited = (message: string, retryAfterSeconds = 10): AppError =>
  new AppError(503, 'upstream_rate_limited', message, {
    retryAfterSeconds,
    details: { source: 'cube', scope: 'platform', upstreamStatus: 429 },
  })

/** Transport-level failures that mean "the Cube daemon is not reachable". */
const UNREACHABLE_SYSCALL_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
])

/**
 * Transport failures on the *guest* leg — the SDK could not reach envd at all.
 *
 * ConnectRPC rejections arrive flattened: the SDK's `handleRpcError` rebuilds them as
 * `new SandboxError(`${code}: ${message}`)` with no `cause`, so the syscall code
 * `isUnreachable` looks for has already been discarded and the message text is the only
 * surviving evidence. Matching on it is deliberate — without this branch a sandbox that
 * cannot be addressed renders as a bare 502 `fetch failed`, which names neither the leg
 * that broke nor anything an operator could check.
 */
const GUEST_TRANSPORT_PATTERN =
  /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket hang up|other side closed|UND_ERR/i

function isGuestTransportFailure(error: unknown): boolean {
  return error instanceof SandboxError && GUEST_TRANSPORT_PATTERN.test(error.message)
}

/**
 * Transient failures observed while the SDK is starting a command (before envd
 * acknowledges the process): a Cloudflare/proxy 5xx page or an unreachable
 * guest agent. A command start can be retried safely only before a process is
 * acknowledged, so callers must use this only around the start RPC.
 */
export function isTransientGuestCommandStartError(error: unknown): boolean {
  if (cloudflareGuestGatewayFailure(error) !== undefined) return true
  if (error instanceof SandboxUnreachableError) return true
  if (error instanceof Error && error.name === 'SandboxUnreachableError') return true
  return isGuestTransportFailure(error)
}

/** Cloudflare can return its full HTML 5xx page on the guest hostname. The SDK
 * then embeds that page in a SandboxError/TimeoutError, which must not be sent
 * to the customer or copied into request logs. These responses are transient
 * failures on the proxy→guest route, not proof that the sandbox itself died. */
function cloudflareGuestGatewayFailure(error: unknown): number | undefined {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error && !seen.has(current); depth += 1) {
    seen.add(current)
    const message = current.message
    if (/<(?:!doctype\s+html|html\b)/i.test(message) && /cloudflare|cf-error-details|cf-wrapper/i.test(message)) {
      const status = message.match(/(?:error\s+code|:\s*|\b)(50[0-9])\s*(?::|\b)/i)?.[1]
      if (status !== undefined) return Number(status)
    }
    current = (current as Error & { cause?: unknown }).cause
  }
  return undefined
}

/**
 * CubeMaster's scheduler refuses a create no node can fit with scheduler code
 * 130597 ("SelectNodesNoRes"), whose error string is "no more resource" — and
 * CubeAPI passes master failures through as an opaque internal 500 (verified in
 * CubeAPI's own source: only params errors become a 400; the negative-control
 * test there pins unrecognized master codes to 5xx). Both needles are
 * upstream's own stable strings, not ours.
 *
 * Matched wherever the refusal can surface, because no single layer sees all
 * of it: the native client reads the status and body, while the SDK path
 * flattens every cause into a message — the same reason
 * `GUEST_TRANSPORT_PATTERN` matches on text. Without this, a full cluster
 * reads as a generic upstream failure; with it, the caller learns the one
 * 500-shaped error whose retry can actually succeed.
 */
const CAPACITY_REFUSAL_PATTERN =
  /no more resource|130597|out of memory|cannot allocate memory|\benomem\b|oom[- ]?kill|memory limit exceeded|insufficient memory/i

export function isCapacityRefusal(message: string): boolean {
  return CAPACITY_REFUSAL_PATTERN.test(message)
}

/** The one envelope a capacity or host-memory refusal becomes, so both paths spell it calmly. */
export function clusterAtCapacity(
  context: string,
  options: { cause?: unknown; details?: unknown } = {},
): AppError {
  return new AppError(
    503,
    'cluster_at_capacity',
    `${context}: compute capacity is temporarily busy. Retrying in a few seconds will usually succeed.`,
    { ...options, retryAfterSeconds: 5 },
  )
}

/** The create RPC itself was refused before a sandbox could be returned. */
export function sandboxBootError(error: unknown): unknown {
  return error instanceof AppError && error.code === 'cluster_at_capacity'
    ? new SandboxPlacementRefused(error)
    : error
}

export class SandboxPlacementRefused extends AppError {
  constructor(error: AppError) {
    super(error.statusCode, 'cluster_at_capacity', error.message, {
      cause: error,
      details: error.details,
      ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
    })
  }
}

/** Walks the `cause` chain looking for a transport-level error code. */
function isUnreachable(error: unknown): boolean {
  let cursor: unknown = error
  for (let depth = 0; cursor instanceof Error && depth < 5; depth += 1) {
    const code = (cursor as { code?: unknown }).code
    if (typeof code === 'string' && UNREACHABLE_SYSCALL_CODES.has(code)) return true
    cursor = cursor.cause
  }
  return false
}

/**
 * Translates an `e2b` / `@e2b/code-interpreter` SDK rejection into an
 * `AppError` with a status code that reflects who is at fault.
 *
 * `CommandExitError` is intentionally mapped to a 500: a non-zero exit code is
 * a *successful* API call, so the service layer must unwrap it into a normal
 * `{stdout, stderr, exitCode}` result before errors reach this function. Seeing
 * one here means a caller forgot to, which is our bug and not the client's.
 */
export function mapSdkError(error: unknown, context: string): AppError {
  if (error instanceof AppError) return error

  const guestGatewayStatus = cloudflareGuestGatewayFailure(error)
  if (guestGatewayStatus !== undefined) {
    // Intentionally omit `cause`: E2B embeds the entire Cloudflare HTML page in
    // it, and Fastify logs nested causes even when the top-level message is safe.
    return new AppError(
      503,
      'upstream_unavailable',
      `The sandbox guest gateway returned a temporary HTTP ${guestGatewayStatus} response. Please retry shortly.`,
      { retryAfterSeconds: 2, details: { source: 'sandbox_guest_gateway', upstreamStatus: guestGatewayStatus } },
    )
  }

  if (error instanceof CommandExitError) {
    return new AppError(500, 'internal_error', `${context}: unhandled command exit`, {
      cause: error,
    })
  }
  if (error instanceof SandboxNotFoundError) {
    return new AppError(
      404,
      'sandbox_not_found',
      `${context}: the sandbox no longer exists (killed, expired, or evicted)`,
      { cause: error },
    )
  }
  if (error instanceof FileNotFoundError) {
    return new AppError(404, 'file_not_found', `${context}: ${error.message}`, { cause: error })
  }
  if (error instanceof NotFoundError) {
    return new AppError(404, 'not_found', `${context}: ${error.message}`, { cause: error })
  }
  if (error instanceof Error && /^404:\s*template\b.*not found/i.test(error.message)) {
    return new AppError(404, 'not_found', `${context}: ${error.message}`, { cause: error })
  }
  if (error instanceof SandboxNotRunningError) {
    return new AppError(
      409,
      'sandbox_not_running',
      `${context}: the sandbox is no longer running (killed, paused, or expired).`,
      { cause: error },
    )
  }
  if (error instanceof SandboxUnreachableError) {
    return new AppError(
      503,
      'upstream_unavailable',
      `${context}: the sandbox guest agent could not be reached. Please retry shortly.`,
      { retryAfterSeconds: 1, details: { source: 'sandbox_guest_agent' }, cause: error },
    )
  }
  if (error instanceof TimeoutError) {
    return new AppError(504, 'sandbox_timeout', `${context}: ${error.message}`, { cause: error })
  }
  if (error instanceof InvalidArgumentError) {
    return new AppError(400, 'bad_request', `${context}: ${error.message}`, { cause: error })
  }
  if (error instanceof NotEnoughSpaceError) {
    return new AppError(507, 'insufficient_storage', `${context}: ${error.message}`, {
      cause: error,
    })
  }
  if (error instanceof RateLimitError) {
    return gatewayRateLimited(`The sandbox gateway is temporarily throttled (${context}). Your workspace quota was not exceeded.`)
  }
  if (error instanceof TemplateError) {
    return new AppError(400, 'template_error', `${context}: ${error.message}`, { cause: error })
  }
  if (error instanceof AuthenticationError) {
    // CubeAPI rejected *our* gateway credentials. That is an operator problem,
    // never the caller's, so it must not be laundered into a 401.
    return new AppError(
      502,
      'upstream_unauthorized',
      `${context}: CubeAPI rejected the gateway credentials — check E2B_API_KEY`,
      { cause: error },
    )
  }
  if (isGuestTransportFailure(error)) {
    // Deliberately distinct from the CubeAPI branch below. The sandbox exists — its
    // control-plane record was just read — so restarting the daemon is the wrong move;
    // what failed is the hop to the guest agent, which is a hostname CubeProxy routes.
    return new AppError(
      503,
      'upstream_unavailable',
      `${context}: cannot reach the sandbox's guest agent. CubeAPI is answering, so the ` +
        'sandbox is running; the request to envd never got a reply. envd is addressed as ' +
        '<port>-<sandboxId>.$E2B_DOMAIN and served by CubeProxy — check that CubeProxy is ' +
        'listening, and that $CUBE_SANDBOX_GATEWAY either names its address or is `dns` ' +
        'with a wildcard record that answers. The boot log carries the same verdict.',
      { cause: error },
    )
  }
  if (isUnreachable(error)) {
    return new AppError(
      503,
      'upstream_unavailable',
      `${context}: cannot reach CubeAPI — is the Cube Sandbox daemon running and listening?`,
      { cause: error, retryAfterSeconds: 5 },
    )
  }
  if (error instanceof Error && isCapacityRefusal(error.message)) {
    // Before the catch-all: capacity is not a generic upstream failure, and
    // the message is the only surviving evidence on the SDK path.
    return clusterAtCapacity(context, { cause: error })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new AppError(502, 'upstream_error', `${context}: ${message}`, { cause: error })
}

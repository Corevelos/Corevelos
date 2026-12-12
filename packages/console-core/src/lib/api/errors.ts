import { isErrorCode, type ErrorCode } from '@corevelos/contract'

/**
 * Failure codes the console itself originates, for conditions the control plane
 * never gets to report on. Kept disjoint from the contract's `ErrorCode` so one
 * `switch` can cover both and a new code is a compile error until it is handled.
 */
export const CLIENT_ERROR_CODES = [
  /** The request never reached a server — offline, DNS, TLS, proxy down. */
  'network_unreachable',
  /** Cancelled deliberately: component unmounted, or a newer request superseded it. */
  'request_aborted',
  /** A response arrived but was not the JSON its `content-type` promised. */
  'response_malformed',
  /** Valid JSON that does not satisfy the contract schema — the API has drifted. */
  'response_contract_mismatch',
  /** No access token is held, so the request was not attempted. */
  'not_authenticated',
] as const

export type ClientErrorCode = (typeof CLIENT_ERROR_CODES)[number]
export type AnyErrorCode = ErrorCode | ClientErrorCode

export function isClientErrorCode(value: unknown): value is ClientErrorCode {
  return typeof value === 'string' && (CLIENT_ERROR_CODES as readonly string[]).includes(value)
}

/**
 * Every failure the API layer throws.
 *
 * `status` is 0 for anything that never produced an HTTP response, which is the
 * signal callers use to distinguish "the server said no" from "there was no
 * server". `code` is the discriminator worth branching on; `message` is only ever
 * for display and diagnostics.
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: AnyErrorCode | string
  readonly details: unknown
  /** From a `retry-after` header on 429/503, normalised to milliseconds. */
  readonly retryAfterMs: number | undefined
  readonly requestId: string | undefined

  constructor(init: {
    status: number
    code: AnyErrorCode | string
    message: string
    details?: unknown
    retryAfterMs?: number | undefined
    requestId?: string | undefined
    cause?: unknown
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'ApiError'
    this.status = init.status
    this.code = init.code
    this.details = init.details
    this.retryAfterMs = init.retryAfterMs
    this.requestId = init.requestId
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError
}

/** Codes that mean the held token is no longer usable, so the session must end. */
export function isAuthFailure(error: unknown): boolean {
  if (!isApiError(error)) return false
  return (
    error.code === 'unauthorized' ||
    error.code === 'token_expired' ||
    error.code === 'not_authenticated'
  )
}

/**
 * Whether the thing being asked about is simply not there.
 *
 * Worth its own predicate because it is the one failure a view should render as a
 * *state* rather than an error: a sandbox that expired while the tab sat open, or a
 * file a command has since deleted. The status is checked as well as the code so an
 * upstream 404 arriving with a less specific code still reads correctly.
 */
/**
 * Whether the caller is authenticated but not allowed.
 *
 * Distinct from `isAuthFailure`, and the distinction matters: a 401 means the
 * session is over and the console signs out, while a 403 means this session is
 * fine and simply lacks permission for the requested account or operation.
 * Treating the second as the first would sign a tenant out of the whole console
 * for opening a page they cannot manage.
 */
export function isForbidden(error: unknown): boolean {
  return isApiError(error) && (error.status === 403 || error.code === 'forbidden')
}

export function isNotFound(error: unknown): boolean {
  if (!isApiError(error)) return false
  return error.status === 404 || error.code === 'sandbox_not_found' || error.code === 'not_found'
}

/**
 * Whether retrying the identical request could plausibly succeed.
 *
 * Deliberately conservative: a 5xx from the gateway and an upstream throttle are
 * worth another attempt, but a rejected body or a missing sandbox will fail the
 * same way forever, and retrying a `conflict` risks acting twice on a lifecycle
 * transition that is already in flight.
 */
export function isRetryable(error: unknown): boolean {
  if (!isApiError(error)) return false
  if (error.details && typeof error.details === 'object' && 'retryable' in error.details && error.details.retryable === false) return false
  if (error.code === 'request_aborted' || error.code === 'not_authenticated') return false
  if (error.status === 0) return error.code === 'network_unreachable'

  switch (error.code) {
    case 'upstream_unauthorized':
      // Bad gateway credentials (CubeAPI HTTP 401/403) will not heal on immediate retry.
      return false
    case 'rate_limited':
    case 'request_timeout':
    case 'internal_error':
    case 'upstream_error':
    case 'upstream_unavailable':
    case 'cluster_at_capacity':
      return true
    default:
      return error.status >= 500
  }
}

function machineMessage(message: string) {
  return message.replace(/(?<![\w./-])sandbox(?:es)?(?![\w/-]|\.[A-Za-z_])/gi,
    word => `${word[0] === 'S' ? 'Machine' : 'machine'}${word.toLowerCase().endsWith('es') ? 's' : ''}`)
}

const RAW_CAPACITY_OR_OOM_PATTERN =
  /out of memory|\boom\b|oom[- ]?kill|cannot allocate memory|\benomem\b|low on memory|not enough memory|memory limit exceeded|insufficient memory|no more resource|130597/i

function calmRuntimeCopy(message: string): string {
  if (RAW_CAPACITY_OR_OOM_PATTERN.test(message)) {
    return 'Machine capacity is briefly busy. Please try again in a few seconds.'
  }
  return message
}

/**
 * Operator-facing copy for a failure.
 *
 * The API's own `message` is usually good, but several codes need context the
 * server has no way to supply — that the token comes from `pnpm run token`, that a
 * 404 on a sandbox is also what a *cross-tenant* access looks like, that a
 * `bad_request` on `/code` most often means the guest image ships no kernel for
 * the requested language. Returns a title and an optional hint.
 */
export function describeError(error: unknown): { title: string; hint?: string } {
  if (!isApiError(error)) {
    const raw = error instanceof Error && error.message ? error.message : 'Something went wrong.'
    return {
      title: calmRuntimeCopy(raw),
    }
  }

  const fallback = calmRuntimeCopy(machineMessage(error.message || 'The request failed.'))

  if ((error.code as string) === 'tier_limit') {
    return {
      title: fallback,
      hint: 'Use fewer resources or adjust workspace capacity.',
    }
  }
  if ((error.code as string) === 'payment_required') {
    const details = error.details && typeof error.details === 'object' ? (error.details as Record<string, unknown>) : undefined
    if (details?.entitlement === 'maxRootfsSize') {
      return {
        title: fallback,
        hint: 'Choose a smaller machine disk size, or add credits in Billing to unlock larger disks.',
      }
    }
    if (details?.entitlement === 'allowPersistentVolumes') {
      return {
        title: fallback,
        hint: 'Free Trial workspaces use temporary disk only. Add credits in Billing to unlock persistent volumes and snapshots.',
      }
    }
    if (details?.trialExpired === true) {
      return {
        title: 'Your Free Trial has ended.',
        hint: 'Temporary trial machines are automatically cleaned up after expiry. Purchase a credit pack in Billing to keep building.',
      }
    }
    if (details?.enforcementState === 'pause_locked') {
      return {
        title: 'Workspace pause-locked.',
        hint: 'Your balance reached $0.00. Add credits in Billing before the grace window ends to resume your machines cleanly.',
      }
    }
    if (details?.enforcementState === 'suspended') {
      return {
        title: 'Workspace suspended — temporary workloads cleaned up.',
        hint: 'Add credits in Billing to reactivate your workspace and launch new machines immediately.',
      }
    }
    return { title: fallback, hint: 'Check your balance, plan limits, and spend cap on the Billing page.' }
  }

  switch (error.code) {
    case 'network_unreachable':
      return {
        title: 'Cannot reach the control plane.',
        hint: 'Check that the API is running and that the console is pointed at it.',
      }
    case 'response_contract_mismatch':
      return {
        title: 'The API returned a shape this console does not understand.',
        hint: 'The control plane and the console are built against different contract versions.',
      }
    case 'response_malformed':
      return { title: 'The API returned a response that could not be parsed.' }
    case 'not_authenticated':
      return { title: 'Not signed in.', hint: 'Provide an access token to continue.' }
    case 'unauthorized':
      return { title: 'The access token was rejected.', hint: 'Sign in again with a valid token.' }
    case 'token_expired':
      return { title: 'The access token has expired.', hint: 'Sign in again to continue.' }
    case 'sandbox_not_found':
      return {
        title: 'This machine is no longer available.',
        hint: 'It may have been deleted or automatically cleaned up after its lifetime or idle pause window ended.',
      }
    case 'file_not_found':
      return { title: fallback, hint: 'Check the path — it must be absolute inside the guest.' }
    case 'quota_exceeded': {
      const details = error.details && typeof error.details === 'object' ? (error.details as Record<string, unknown>) : undefined
      if (details?.entitlement === 'maxPausedMachines') {
        return {
          title: fallback,
          hint: 'Delete an idle paused machine, wait for automatic cleanup, or add credits in Billing for more paused slots.',
        }
      }
      return {
        title: fallback,
        hint: 'Review your active machines or plan limits on the Billing page.',
      }
    }
    case 'upstream_rate_limited':
      return {
        title: 'The machine gateway is temporarily throttled.',
        hint: 'This is a platform availability issue. Your workspace quota is unchanged; retry after the indicated wait.',
      }
    case 'rate_limited':
      return {
        title: 'Rate limited.',
        hint: error.retryAfterMs
          ? `Retrying is allowed in about ${Math.ceil(error.retryAfterMs / 1000)}s.`
          : 'Slow down and try again shortly.',
      }
    case 'insufficient_storage':
      return {
        title: 'Machine storage is temporarily busy.',
        hint: 'Try again shortly or remove unused snapshots.',
      }
    case 'cluster_at_capacity': {
      const seconds = Math.ceil((error.retryAfterMs ?? 5000) / 1000)
      const details = error.details
      const reason = details && typeof details === 'object' && 'reason' in details ? details.reason : undefined
      if (reason === 'template_too_large') {
        return {
          title: 'This machine size is unavailable right now.',
          hint: 'Choose a smaller size or the default template size to continue.',
        }
      }
      const title = reason === 'start_queue'
        ? 'High demand right now.'
        : 'Machine capacity is briefly busy.'
      return {
        title,
        hint: `Try again in about ${seconds}s — your settings are preserved.`,
      }
    }
    case 'payload_too_large':
      return { title: 'That payload is larger than the control plane accepts.' }
    case 'sandbox_timeout':
      return {
        title: 'The machine reached the end of its lifetime.',
        hint: 'Extend the lifetime before it expires, or create a new machine.',
      }
    case 'request_timeout':
      return { title: fallback, hint: 'The command hit its timeout and was cut off.' }
    case 'upstream_unavailable':
      if (error.details && typeof error.details === 'object' && 'reason' in error.details && error.details.reason === 'host_metrics_unavailable') {
        return { title: 'Compute capacity could not be checked.', hint: 'Try again shortly.' }
      }
      return { title: 'The machine host reported a problem.', hint: fallback }
    case 'upstream_error':
      return { title: 'The machine host reported a problem.', hint: fallback }
    case 'upstream_unauthorized':
      return {
        title: 'The control plane was refused by the machine host.',
        hint: 'Check E2B_API_KEY in the control plane configuration — the runtime rejected the current key.',
      }
    default:
      return { title: fallback }
  }
}

/**
 * Short label for the code itself, shown as a badge next to the message so an
 * operator can match what they see to the API reference. Unknown codes are shown
 * verbatim rather than hidden — an unrecognised code is information.
 */
export function errorCodeLabel(error: unknown): string | undefined {
  if (!isApiError(error)) return undefined
  if (isErrorCode(error.code) || isClientErrorCode(error.code)) return error.code
  return typeof error.code === 'string' && error.code.length > 0 ? error.code : undefined
}

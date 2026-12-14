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

export type ErrorTone = 'neutral' | 'warn' | 'danger'

export interface ErrorDescription {
  title: string
  hint?: string
  /** Visual severity: `neutral` for expected plan/trial/balance states, `warn` for transient/grace states, `danger` for hard failures. */
  tone?: ErrorTone
  /** When true and billing is enabled, surfaces can offer a calm link to `/billing`. */
  billingAction?: boolean
}

/**
 * Translates persisted free-text failure strings (e.g. a saved agent startup error)
 * into a calm, structured notice when the cause is a known billing/trial/credit state.
 */
export function describeBillingNoticeText(text: string): ErrorDescription | null {
  const lower = text.trim().toLowerCase()
  if (!lower) return null
  if (lower.includes('free trial') && (lower.includes('expired') || lower.includes('ended'))) {
    return {
      title: 'Free trial ended',
      hint: 'Add credits in Billing to continue.',
      tone: 'neutral',
      billingAction: true,
    }
  }
  if (lower.includes('trial') && lower.includes('token')) {
    return {
      title: 'Free trial AI limit reached',
      hint: 'Add credits in Billing to continue using AI models.',
      tone: 'neutral',
      billingAction: true,
    }
  }
  if (lower.includes('pause-locked') && lower.includes('administrator')) {
    return {
      title: 'Workspace restricted',
      hint: 'Contact support to restore access.',
      tone: 'warn',
    }
  }
  if (lower.includes('pause-locked')) {
    return {
      title: 'Workspace paused',
      hint: 'Add credits in Billing to unlock and resume your machines.',
      tone: 'warn',
      billingAction: true,
    }
  }
  if (lower.includes('suspended') && (lower.includes('policy') || lower.includes('dispute') || lower.includes('administrator'))) {
    return {
      title: 'Workspace restricted',
      hint: 'Contact support to restore access.',
      tone: 'warn',
    }
  }
  if (
    lower.includes('credit balance is $0') ||
    lower.includes('credit balance is exhausted') ||
    lower.includes('no credits remaining') ||
    lower.includes('purchase a credit pack') ||
    lower.includes('paid credit balance') ||
    lower.includes('paid credit top-up') ||
    lower.includes('add funding') ||
    lower.includes('add credit')
  ) {
    return {
      title: 'Credits required',
      hint: 'Add credits in Billing to continue.',
      tone: 'neutral',
      billingAction: true,
    }
  }
  if (lower.includes('spend cap')) {
    return {
      title: 'Monthly spend cap reached',
      hint: 'Adjust or remove your spend cap in Billing to continue.',
      tone: 'neutral',
      billingAction: true,
    }
  }
  return null
}

/**
 * Operator-facing copy for a failure.
 *
 * The API's own `message` is usually good, but several codes need context the
 * server has no way to supply — that the token comes from `pnpm run token`, that a
 * 404 on a sandbox is also what a *cross-tenant* access looks like, that a
 * `bad_request` on `/code` most often means the guest image ships no kernel for
 * the requested language. Returns a title, optional hint, and visual tone.
 */
function formatValidationIssues(details: unknown): string | undefined {
  const list = Array.isArray(details)
    ? details
    : details && typeof details === 'object' && Array.isArray((details as { issues?: unknown }).issues)
      ? (details as { issues: unknown[] }).issues
      : undefined
  if (!list || list.length === 0) return undefined
  const formatted: string[] = []
  for (const item of list.slice(0, 2)) {
    if (!item || typeof item !== 'object') continue
    const issue = item as { path?: unknown; message?: unknown }
    if (typeof issue.message !== 'string' || issue.message.trim().length === 0) continue
    const path = Array.isArray(issue.path) && issue.path.length > 0
      ? issue.path.map((segment) => String(segment)).join('.')
      : ''
    formatted.push(path ? `${path}: ${issue.message}` : issue.message)
  }
  return formatted.length > 0 ? formatted.join(' · ') : undefined
}

export function describeError(error: unknown): ErrorDescription {
  if (!isApiError(error)) {
    const raw = error instanceof Error && error.message ? error.message : 'Something went wrong.'
    const billingNotice = describeBillingNoticeText(raw)
    if (billingNotice) return billingNotice
    return {
      title: calmRuntimeCopy(raw),
      tone: 'danger',
    }
  }

  const fallback = calmRuntimeCopy(machineMessage(error.message || 'The request failed.'))

  if ((error.code as string) === 'tier_limit') {
    return {
      title: fallback,
      hint: 'Choose a smaller size or adjust workspace capacity.',
      tone: 'neutral',
      billingAction: true,
    }
  }
  if ((error.code as string) === 'payment_required') {
    const details = error.details && typeof error.details === 'object' ? (error.details as Record<string, unknown>) : undefined
    if (details?.enforcementSource === 'admin') {
      return {
        title: 'Workspace restricted',
        hint: 'Contact support to restore access.',
        tone: 'warn',
      }
    }
    if (details?.trialExpired === true || details?.reason === 'trial_expired') {
      return {
        title: 'Free trial ended',
        hint: 'Add credits in Billing to continue.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.entitlement === 'maxRootfsSize') {
      return {
        title: fallback,
        hint: 'Choose a smaller machine disk size, or add credits in Billing for larger disks.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.entitlement === 'hardMaxLifetimeSeconds') {
      return {
        title: fallback,
        hint: 'Choose a shorter timed duration, or add credits in Billing for unlimited uptime.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.entitlement === 'allowPersistentVolumes') {
      return {
        title: 'Requires paid credits',
        hint: 'Add credits in Billing to unlock persistent volumes and snapshots.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.entitlement === 'allowPaidAi') {
      return {
        title: 'Requires paid credits',
        hint: 'Add credits in Billing to use paid AI models.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.entitlement === 'trialAiTokens') {
      return {
        title: 'Free trial AI limit reached',
        hint: 'Add credits in Billing to continue using AI models.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (
      details?.entitlement === 'maxMachineSize' ||
      details?.entitlement === 'githubBuild.maxCpuMilli' ||
      details?.entitlement === 'githubBuild.maxMemoryMib'
    ) {
      return {
        title: fallback,
        hint: 'Choose a smaller size, or add credits in Billing for higher limits.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.enforcementState === 'pause_locked' || details?.reason === 'wallet_pause_locked') {
      return {
        title: 'Workspace pause-locked',
        hint: 'Add credits in Billing before the grace window ends to resume your machines.',
        tone: 'warn',
        billingAction: true,
      }
    }
    if (details?.enforcementState === 'suspended' || details?.reason === 'wallet_suspended') {
      return {
        title: 'Workspace paused',
        hint: 'Add credits in Billing to reactivate and start new machines.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    if (details?.reason === 'insufficient_credits') {
      return {
        title: 'No credits remaining',
        hint: 'Add credits in Billing to continue.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    const textNotice = describeBillingNoticeText(fallback)
    if (textNotice) return textNotice
    return {
      title: fallback,
      hint: 'Check your balance or plan limits in Billing.',
      tone: 'neutral',
      billingAction: true,
    }
  }

  switch (error.code) {
    case 'validation_failed': {
      const hint = formatValidationIssues(error.details)
      return {
        title: fallback,
        ...(hint === undefined ? {} : { hint }),
        tone: 'danger',
      }
    }
    case 'network_unreachable':
      return {
        title: 'Cannot reach the control plane.',
        hint: 'Check your connection and try again.',
        tone: 'warn',
      }
    case 'response_contract_mismatch':
      return {
        title: 'Unexpected response from the server.',
        hint: 'Refresh the page or try again shortly.',
        tone: 'warn',
      }
    case 'response_malformed':
      return { title: 'The server returned an unreadable response.', tone: 'warn' }
    case 'not_authenticated':
      return { title: 'Not signed in.', hint: 'Sign in to continue.', tone: 'neutral' }
    case 'unauthorized':
      return { title: 'Session expired.', hint: 'Sign in again to continue.', tone: 'warn' }
    case 'token_expired':
      return { title: 'Session expired.', hint: 'Sign in again to continue.', tone: 'warn' }
    case 'sandbox_not_found':
      return {
        title: 'Machine unavailable',
        hint: 'It may have been deleted or automatically cleaned up.',
        tone: 'neutral',
      }
    case 'file_not_found':
      return { title: fallback, hint: 'Check the path — it must be absolute inside the guest.', tone: 'neutral' }
    case 'quota_exceeded': {
      const details = error.details && typeof error.details === 'object' ? (error.details as Record<string, unknown>) : undefined
      if (details?.reason === 'account_status') {
        return {
          title: 'Workspace restricted',
          hint: 'Contact support to restore access.',
          tone: 'warn',
        }
      }
      if (details?.reason === 'spend_cap') {
        return {
          title: 'Monthly spend cap reached',
          hint: 'Adjust or remove your spend cap in Billing to continue.',
          tone: 'neutral',
          billingAction: true,
        }
      }
      if (details?.entitlement === 'maxPausedMachines') {
        return {
          title: fallback,
          hint: 'Delete an idle paused machine, wait for automatic cleanup, or add credits in Billing.',
          tone: 'neutral',
          billingAction: true,
        }
      }
      if (
        details?.reason === 'concurrency' ||
        details?.entitlement === 'maxActiveMachines' ||
        details?.entitlement === 'velosMaxActiveMachines'
      ) {
        return {
          title: 'Active machine limit reached',
          hint: 'Stop a running machine, or add credits in Billing for more slots.',
          tone: 'neutral',
          billingAction: true,
        }
      }
      return {
        title: fallback,
        hint: 'Review your active machines or plan limits in Billing.',
        tone: 'neutral',
        billingAction: true,
      }
    }
    case 'upstream_rate_limited':
      return {
        title: 'Temporarily busy',
        hint: 'Please try again in a moment.',
        tone: 'warn',
      }
    case 'rate_limited':
      return {
        title: 'Too many requests',
        hint: error.retryAfterMs
          ? `Try again in about ${Math.ceil(error.retryAfterMs / 1000)}s.`
          : 'Try again shortly.',
        tone: 'warn',
      }
    case 'insufficient_storage':
      return {
        title: 'Storage is temporarily busy',
        hint: 'Try again shortly or remove unused snapshots.',
        tone: 'warn',
      }
    case 'cluster_at_capacity': {
      const seconds = Math.ceil((error.retryAfterMs ?? 5000) / 1000)
      const details = error.details
      const reason = details && typeof details === 'object' && 'reason' in details ? details.reason : undefined
      if (reason === 'template_too_large') {
        return {
          title: 'This machine size is unavailable right now.',
          hint: 'Choose a smaller size or the default template size to continue.',
          tone: 'warn',
        }
      }
      const title = reason === 'start_queue'
        ? 'High demand right now.'
        : 'Machine capacity is briefly busy.'
      return {
        title,
        hint: `Try again in about ${seconds}s — your settings are preserved.`,
        tone: 'warn',
      }
    }
    case 'payload_too_large':
      return { title: 'Payload is too large.', tone: 'warn' }
    case 'sandbox_timeout':
      return {
        title: 'Machine lifetime ended',
        hint: 'Extend the lifetime before it expires, or create a new machine.',
        tone: 'neutral',
      }
    case 'request_timeout':
      return { title: fallback, hint: 'The request timed out. Try again.', tone: 'warn' }
    case 'upstream_unavailable':
      if (error.details && typeof error.details === 'object' && 'reason' in error.details && error.details.reason === 'host_metrics_unavailable') {
        return { title: 'Compute capacity could not be checked.', hint: 'Try again shortly.', tone: 'warn' }
      }
      return { title: 'Service temporarily unavailable', hint: fallback, tone: 'warn' }
    case 'upstream_error':
      return { title: 'Service temporarily unavailable', hint: fallback, tone: 'warn' }
    case 'upstream_unauthorized':
      return {
        title: 'The control plane was refused by the machine host.',
        hint: 'Check E2B_API_KEY in the control plane configuration — the runtime rejected the current key.',
        tone: 'danger',
      }
    default:
      return { title: fallback, tone: 'danger' }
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

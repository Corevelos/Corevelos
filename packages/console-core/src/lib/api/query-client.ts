import { MutationCache, QueryClient, QueryCache } from '@tanstack/react-query'

import { isApiError, isAuthFailure, isRetryable } from './errors'

/**
 * The console's single QueryClient.
 *
 * Built here rather than inline in `main.tsx` so the defaults are reviewable in one
 * place and so tests can construct an identical client. Retry policy is centralised
 * for a reason: whether a failure is worth repeating is a property of the *error*,
 * not of the call site, and `isRetryable` already knows — a 429 or a 502 is worth
 * another attempt, a rejected body or a missing sandbox never is.
 */

/** Two extra attempts, then the UI shows the failure. */
const MAX_ATTEMPTS = 3

/**
 * Honours `retry-after` when the API sent one, otherwise backs off exponentially
 * from 500 ms with a 10 s ceiling. Ignoring the header on a 429 is how a client
 * turns a throttle into a self-inflicted outage.
 */
function retryDelay(attemptIndex: number, error: unknown): number {
  const advised = isApiError(error) ? error.retryAfterMs : undefined
  if (advised !== undefined && advised > 0) return Math.min(advised + Math.random() * 500, 2_147_483_647)
  return Math.min(500 * 2 ** attemptIndex, 10_000) + Math.random() * 250
}

function shouldRetry(failureCount: number, error: unknown): boolean {
  if (isAuthFailure(error)) return false
  return failureCount < MAX_ATTEMPTS && isRetryable(error)
}

export function createQueryClient(onAuthFailure?: (error: unknown) => void): QueryClient {
  /**
   * A dead token surfaces the same way whichever query or mutation noticed it first,
   * so the session is ended once, centrally, instead of by whichever component
   * happened to render the error.
   */
  const report = (error: unknown): void => {
    if (onAuthFailure !== undefined && isAuthFailure(error)) onAuthFailure(error)
  }

  return new QueryClient({
    queryCache: new QueryCache({ onError: report }),
    mutationCache: new MutationCache({ onError: report }),
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        retryDelay,
        // Refetch when the operator comes back to the tab: a fleet view that was
        // left open for an hour is worth re-reading before it is trusted.
        refetchOnWindowFocus: true,
        // Off, because a reconnect fires for every query at once and the interesting
        // ones are already polling.
        refetchOnReconnect: false,
        // Per-resource `staleTime` is set on the hooks; this is only a floor that
        // stops a remount from refetching what arrived a moment ago.
        staleTime: 1_000,
      },
      mutations: {
        // Intents are not idempotent as a class — `sandbox.create` twice is two
        // sandboxes — so a mutation is never retried automatically.
        retry: false,
      },
    },
  })
}

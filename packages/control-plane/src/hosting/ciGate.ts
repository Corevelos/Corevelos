/**
 * Wait-for-CI gating for GitHub-triggered deployments.
 *
 * A deployment enqueued from a push or pull request can be held in `queued`
 * until every GitHub check and commit status on the head commit finishes. This
 * module holds the pure decision logic; the service fetches the checks and
 * persists the verdict, and the release store owns the release row.
 *
 * Decision rules (mirroring the common cloud PaaS behaviour):
 * - Any failing check run or failing commit status fails the gate and skips
 *   the deployment.
 * - Any queued/in-progress check or pending commit status keeps it waiting.
 * - Neutral, skipped and successful checks pass; a cancelled check only fails
 *   the gate when no other check or status on the commit succeeded.
 * - A commit with no checks at all waits through a short grace window so
 *   GitHub Actions suites have time to appear, then passes (nothing to wait
 *   for). The gate fails if the deadline expires while checks are still
 *   running.
 *
 * The control plane's own commit statuses (`corevelos / …`) are ignored:
 * they report deployment state, not CI, and a previous deployment's pending
 * status on the same commit must not deadlock a new gate.
 */
export const HOSTED_CI_STATUS_PREFIX = 'corevelos / '

const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure'])
const SUCCESS_CONCLUSIONS = new Set(['success'])
const TERMINAL_CONCLUSIONS = new Set([
  'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure',
])

export interface GitHubCheckRunSummary {
  name: string
  status: string
  conclusion: string | null
  appSlug?: string | null
}

export interface GitHubCommitStatusSummary {
  context: string
  state: string
}

export interface CiGateEvaluationInput {
  checkRuns: readonly GitHubCheckRunSummary[]
  commitStatuses: readonly GitHubCommitStatusSummary[]
  /** True when the GitHub API reported more checks than were fetched. */
  incomplete: boolean
  nowMs: number
  createdAtMs: number
  deadlineAtMs: number
  graceMs: number
}

export type CiGateVerdict =
  | { state: 'pending'; reason: string }
  | { state: 'passed'; reason: string }
  | { state: 'failed'; reason: string }

export function evaluateCiGate(input: CiGateEvaluationInput): CiGateVerdict {
  const statuses = input.commitStatuses.filter(status => !status.context.startsWith(HOSTED_CI_STATUS_PREFIX))

  const failedRuns = input.checkRuns.filter(run => run.conclusion !== null && FAILURE_CONCLUSIONS.has(run.conclusion))
  const failedStatuses = statuses.filter(status => status.state === 'failure' || status.state === 'error')
  const failedNames = [
    ...failedRuns.map(run => run.name),
    ...failedStatuses.map(status => status.context),
  ]
  if (failedNames.length > 0) {
    const shown = failedNames.slice(0, 3).join(', ')
    const more = failedNames.length > 3 ? ` and ${failedNames.length - 3} more` : ''
    return { state: 'failed', reason: `GitHub checks failed: ${shown}${more}.` }
  }

  const pendingRuns = input.checkRuns.filter(run => run.status !== 'completed')
  const unknownConclusions = input.checkRuns.filter(run => run.status === 'completed' && !TERMINAL_CONCLUSIONS.has(run.conclusion ?? ''))
  const pendingStatuses = statuses.filter(status => status.state === 'pending')
  if (pendingRuns.length > 0 || pendingStatuses.length > 0 || input.incomplete) {
    if (input.nowMs >= input.deadlineAtMs) {
      return { state: 'failed', reason: 'Timed out waiting for GitHub checks to complete.' }
    }
    const waiting = pendingRuns.length + pendingStatuses.length
    const suffix = input.incomplete ? ' (more checks than could be listed)' : ''
    return {
      state: 'pending',
      reason: waiting > 0
        ? `Waiting for ${waiting} GitHub check${waiting === 1 ? '' : 's'} to complete${suffix}.`
        : `Waiting for GitHub checks to complete${suffix}.`,
    }
  }
  if (unknownConclusions.length > 0) {
    // A completed run without a known conclusion is not verifiable; wait for
    // the webhook/poller to observe its final state.
    return input.nowMs >= input.deadlineAtMs
      ? { state: 'failed', reason: 'Timed out waiting for GitHub checks to complete.' }
      : { state: 'pending', reason: 'Waiting for GitHub checks to complete.' }
  }

  const hasChecks = input.checkRuns.length > 0 || statuses.length > 0
  if (!hasChecks) {
    if (input.nowMs < input.createdAtMs + input.graceMs) {
      return { state: 'pending', reason: 'Waiting for GitHub checks to start.' }
    }
    if (input.nowMs >= input.deadlineAtMs) {
      return { state: 'failed', reason: 'Timed out waiting for GitHub checks to start.' }
    }
    return { state: 'passed', reason: 'No GitHub checks are configured for this commit.' }
  }

  const succeeded = input.checkRuns.some(run => SUCCESS_CONCLUSIONS.has(run.conclusion ?? '')) ||
    statuses.some(status => status.state === 'success')
  const cancelled = input.checkRuns.filter(run => run.conclusion === 'cancelled').map(run => run.name)
  if (cancelled.length > 0 && !succeeded) {
    return { state: 'failed', reason: `GitHub checks were cancelled before any succeeded: ${cancelled.slice(0, 3).join(', ')}.` }
  }
  return { state: 'passed', reason: 'GitHub checks passed.' }
}

/** Human-readable list of pending context names, for comments/diagnostics. */
export function describePendingCiChecks(input: Pick<CiGateEvaluationInput, 'checkRuns' | 'commitStatuses'>): string {
  const names = [
    ...input.checkRuns.filter(run => run.status !== 'completed').map(run => run.name),
    ...input.commitStatuses
      .filter(status => !status.context.startsWith(HOSTED_CI_STATUS_PREFIX) && status.state === 'pending')
      .map(status => status.context),
  ]
  return names.slice(0, 4).join(', ')
}

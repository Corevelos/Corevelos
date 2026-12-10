/**
 * Onboarding graduation service — tracks monotonic per-user activation latches.
 *
 * Recording (`markVmCreated`, `markAppCreated`) follows the same post-success,
 * never-throwing invariant as `AuditService`: a transient store fault degrades
 * onboarding persistence and never breaks VM creation or app deployment.
 *
 * Because activation is one-way (once a user has created 1 VM or 1 app, they
 * stay graduated forever), successful marks are memoized in bounded in-memory
 * sets so repeated VM/app creates perform zero extra database queries.
 */
import type { OnboardingState } from '@corevelos/contract'
import type { FastifyBaseLogger } from 'fastify'

import type { Workspace } from '../projects/service.js'
import type { OnboardingStore, UserOnboardingRecord } from './store.js'

const MAX_CACHE_ENTRIES = 10_000

/** Minimal write-only seam injected into sandbox and hosting services. */
export interface OnboardingTracker {
  markVmCreated(userSub: string): void
  markAppCreated(userSub: string): void
}

/** No-op tracker for isolated constructions without a database. */
export const noopOnboardingTracker: OnboardingTracker = {
  markVmCreated: () => {},
  markAppCreated: () => {},
}

export interface OnboardingServiceOptions {
  store: OnboardingStore
  logger: FastifyBaseLogger
  now?: () => number
}

function addBounded(set: Set<string>, value: string): void {
  if (set.has(value)) return
  if (set.size >= MAX_CACHE_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

function epochToIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}

function toDto(record: UserOnboardingRecord | null, workspaceHasApps: boolean): OnboardingState {
  const firstVmAt = record?.firstVmAt ?? null
  const firstAppAt = record?.firstAppAt ?? null
  const quickstartDismissedAt = record?.quickstartDismissedAt ?? null
  return {
    graduated: firstVmAt !== null || firstAppAt !== null || quickstartDismissedAt !== null,
    workspaceHasApps,
    firstVmAt: epochToIso(firstVmAt),
    firstAppAt: epochToIso(firstAppAt),
    quickstartDismissedAt: epochToIso(quickstartDismissedAt),
  }
}

export class OnboardingService implements OnboardingTracker {
  private readonly store: OnboardingStore
  private readonly log: FastifyBaseLogger
  private readonly now: () => number
  private readonly vmMarked = new Set<string>()
  private readonly appMarked = new Set<string>()
  private readonly vmInFlight = new Set<string>()
  private readonly appInFlight = new Set<string>()
  private readonly pending = new Set<Promise<void>>()

  constructor(options: OnboardingServiceOptions) {
    this.store = options.store
    this.log = options.logger
    this.now = options.now ?? (() => Date.now())
  }

  markVmCreated(userSub: string): void {
    const sub = userSub.trim()
    if (!sub || this.vmMarked.has(sub) || this.vmInFlight.has(sub)) return
    this.vmInFlight.add(sub)
    const write = this.store
      .markVmCreated(sub, this.now())
      .then(() => {
        addBounded(this.vmMarked, sub)
      })
      .catch((error: unknown) => {
        this.log.warn({ err: error, userSub: sub }, 'onboarding VM activation could not be recorded')
      })
      .finally(() => {
        this.vmInFlight.delete(sub)
        this.pending.delete(write)
      })
    this.pending.add(write)
  }

  markAppCreated(userSub: string): void {
    const sub = userSub.trim()
    if (!sub || this.appMarked.has(sub) || this.appInFlight.has(sub)) return
    this.appInFlight.add(sub)
    const write = this.store
      .markAppCreated(sub, this.now())
      .then(() => {
        addBounded(this.appMarked, sub)
      })
      .catch((error: unknown) => {
        this.log.warn({ err: error, userSub: sub }, 'onboarding app activation could not be recorded')
      })
      .finally(() => {
        this.appInFlight.delete(sub)
        this.pending.delete(write)
      })
    this.pending.add(write)
  }

  async getState(userSub: string, workspace: Workspace): Promise<OnboardingState> {
    await this.flush()
    const [record, workspaceHasApps] = await Promise.all([
      this.store.get(userSub),
      this.store.workspaceHasActiveApps(workspace.kind, workspace.id),
    ])
    if (record?.firstVmAt !== null && record?.firstVmAt !== undefined) {
      addBounded(this.vmMarked, userSub)
    }
    if (record?.firstAppAt !== null && record?.firstAppAt !== undefined) {
      addBounded(this.appMarked, userSub)
    }
    return toDto(record, workspaceHasApps)
  }

  async dismissQuickstart(userSub: string, workspace: Workspace): Promise<OnboardingState> {
    await this.flush()
    const [record, workspaceHasApps] = await Promise.all([
      this.store.dismissQuickstart(userSub, this.now()),
      this.store.workspaceHasActiveApps(workspace.kind, workspace.id),
    ])
    return toDto(record, workspaceHasApps)
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return
    await Promise.all([...this.pending])
  }

  async close(): Promise<void> {
    await this.flush()
  }
}

/**
 * Bounded concurrency queue for disposable template-build MicroVMs
 * (`metadata['corevelos.templateBuild'] === 'true'`).
 *
 * Mirrors the hosted source-build concurrency model:
 *  - Serializes heavy build VMs globally across the node (`maxConcurrentGlobal`,
 *    default 1) and per workspace (`maxPerWorkspace`, default 1 for free tier).
 *  - Prioritizes `'paid'` admission class ahead of `'free'` waiters with
 *    anti-starvation fairness.
 *  - Deadlock-proof: counts live active build VMs via callback, reconciles once
 *    before queueing, uses bounded wait timers (`.unref()`), and polls while
 *    waiters exist so out-of-band expirations always advance the queue.
 */
import { AppError, quotaExceeded } from '../errors.js'
import type { SandboxStartClass } from './sandboxStartAdmission.js'

export interface TemplateBuildQueueOptions {
  /** Max concurrent template build VMs across the node (default 1). */
  maxConcurrentGlobal?: number
  /** Max time (ms) a create request waits in the queue before returning 429 (default 15_000). */
  waitMs?: number
  /** Poll interval (ms) while waiters are queued to catch out-of-band expirations (default 2_000). */
  pollMs?: number
  /** Max queued waiters before rejecting immediately (default 32). */
  maxQueue?: number
  /** Live active template-build VM count (global when subject is omitted, or per billing subject). */
  countActive: (subject?: string) => number
  /** Optional reconciliation callback to prune vanished/expired build VMs before queueing. */
  reconcile?: () => Promise<void>
}

export interface TemplateBuildAcquireRequest {
  subject: string
  startClass: SandboxStartClass
  /** Max concurrent template build VMs allowed for this workspace (clamped to [1, maxConcurrentGlobal]). */
  maxPerWorkspace: number
  /** Optional override for this call's queue wait timeout (ms). */
  waitMs?: number
}

interface QueueWaiter {
  subject: string
  startClass: SandboxStartClass
  maxPerWorkspace: number
  timer: ReturnType<typeof setTimeout>
  resolve: (release: () => void) => void
  reject: (error: AppError) => void
}

const RECONCILE_COOLDOWN_MS = 3_000
const PAID_BURST_FAIRNESS = 4

export class TemplateBuildQueue {
  private readonly maxConcurrentGlobal: number
  private readonly defaultWaitMs: number
  private readonly pollMs: number
  private readonly maxQueue: number
  private readonly countActive: (subject?: string) => number
  private readonly reconcile?: () => Promise<void>

  private inFlightGlobal = 0
  private readonly inFlightBySubject = new Map<string, number>()
  private readonly waiting: QueueWaiter[] = []
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private paidBurst = 0
  private lastReconcileAt = 0
  private reconcileInFlight: Promise<void> | undefined
  private closed = false

  constructor(options: TemplateBuildQueueOptions) {
    this.maxConcurrentGlobal = Math.max(1, Math.floor(options.maxConcurrentGlobal ?? 1))
    this.defaultWaitMs = Math.max(10, Math.floor(options.waitMs ?? 15_000))
    this.pollMs = Math.max(25, Math.floor(options.pollMs ?? 2_000))
    this.maxQueue = Math.max(1, Math.floor(options.maxQueue ?? 32))
    this.countActive = options.countActive
    this.reconcile = options.reconcile
  }

  /** Number of waiters currently queued. */
  queueLength(): number {
    return this.waiting.length
  }

  private checkCapacity(subject: string, maxPerWorkspace: number): {
    allowed: boolean
    scope: 'workspace' | 'node'
    activeBuilds: number
    maxConcurrentBuilds: number
  } {
    const workspaceLimit = Math.max(1, Math.min(this.maxConcurrentGlobal, Math.floor(maxPerWorkspace)))
    const subjectActive = this.countActive(subject) + (this.inFlightBySubject.get(subject) ?? 0)
    if (subjectActive >= workspaceLimit) {
      return {
        allowed: false,
        scope: 'workspace',
        activeBuilds: subjectActive,
        maxConcurrentBuilds: workspaceLimit,
      }
    }
    const globalActive = this.countActive() + this.inFlightGlobal
    if (globalActive >= this.maxConcurrentGlobal) {
      return {
        allowed: false,
        scope: 'node',
        activeBuilds: globalActive,
        maxConcurrentBuilds: this.maxConcurrentGlobal,
      }
    }
    return {
      allowed: true,
      scope: 'node',
      activeBuilds: globalActive,
      maxConcurrentBuilds: this.maxConcurrentGlobal,
    }
  }

  private claim(subject: string): () => void {
    this.inFlightGlobal += 1
    this.inFlightBySubject.set(subject, (this.inFlightBySubject.get(subject) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.inFlightGlobal = Math.max(0, this.inFlightGlobal - 1)
      const remaining = (this.inFlightBySubject.get(subject) ?? 1) - 1
      if (remaining > 0) this.inFlightBySubject.set(subject, remaining)
      else this.inFlightBySubject.delete(subject)
      this.notify()
    }
  }

  private async maybeReconcile(): Promise<void> {
    if (!this.reconcile) return
    const now = Date.now()
    if (now - this.lastReconcileAt < RECONCILE_COOLDOWN_MS && !this.reconcileInFlight) return
    if (!this.reconcileInFlight) {
      this.lastReconcileAt = now
      this.reconcileInFlight = this.reconcile()
        .catch(() => undefined)
        .finally(() => {
          this.reconcileInFlight = undefined
        })
    }
    await this.reconcileInFlight
  }

  private busyError(
    scope: 'workspace' | 'node',
    activeBuilds: number,
    maxConcurrentBuilds: number,
  ): AppError {
    const message =
      scope === 'workspace'
        ? `Another template build is already running in this workspace (${activeBuilds}/${maxConcurrentBuilds}). Finish or delete the active build machine, or wait for your queued slot.`
        : 'Another template build is currently running on this cluster. Your build is queued — retry in a few seconds.'
    return quotaExceeded(
      message,
      {
        reason: 'template_build_queue',
        queued: true,
        scope,
        activeBuilds,
        maxConcurrentBuilds,
        queueLength: this.waiting.length,
      },
      5,
    )
  }

  /**
   * Acquires an in-flight template build slot. The caller MUST invoke the
   * returned `release()` function after registering the booted build VM in the
   * active sandbox map (or on boot failure).
   */
  async acquire(request: TemplateBuildAcquireRequest): Promise<() => void> {
    if (this.closed) {
      throw new AppError(503, 'upstream_unavailable', 'Template build queue is shutting down.')
    }
    const immediate = this.checkCapacity(request.subject, request.maxPerWorkspace)
    const hasEligibleWaiterAhead = this.waiting.some(
      (w) => this.checkCapacity(w.subject, w.maxPerWorkspace).allowed,
    )
    if (immediate.allowed && !hasEligibleWaiterAhead) {
      return this.claim(request.subject)
    }

    if (this.reconcile) {
      await this.maybeReconcile()
      if (this.closed) {
        throw new AppError(503, 'upstream_unavailable', 'Template build queue is shutting down.')
      }
      const afterReconcile = this.checkCapacity(request.subject, request.maxPerWorkspace)
      const eligibleAfterReconcile = this.waiting.some(
        (w) => this.checkCapacity(w.subject, w.maxPerWorkspace).allowed,
      )
      if (afterReconcile.allowed && !eligibleAfterReconcile) {
        return this.claim(request.subject)
      }
    }
    const current = this.checkCapacity(request.subject, request.maxPerWorkspace)

    const maxPerSubjectQueue = Math.max(1, Math.min(this.maxQueue, Math.max(4, request.maxPerWorkspace * 2)))
    const subjectQueued = this.waiting.filter((w) => w.subject === request.subject).length
    if (this.waiting.length >= this.maxQueue || subjectQueued >= maxPerSubjectQueue) {
      throw this.busyError(
        current.scope,
        current.activeBuilds,
        current.maxConcurrentBuilds,
      )
    }

    const waitMs = Math.max(10, Math.floor(request.waitMs ?? this.defaultWaitMs))
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueueWaiter = {
        subject: request.subject,
        startClass: request.startClass,
        maxPerWorkspace: request.maxPerWorkspace,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeWaiter(waiter)
          const latest = this.checkCapacity(waiter.subject, waiter.maxPerWorkspace)
          reject(this.busyError(latest.scope, latest.activeBuilds, latest.maxConcurrentBuilds))
        }, waitMs),
      }
      waiter.timer.unref?.()
      this.waiting.push(waiter)
      this.ensurePolling()
      this.dispatch()
    })
  }

  /** Wakes the next eligible waiter when a template build VM exits or a boot fails. */
  notify(): void {
    if (this.closed || this.waiting.length === 0) return
    this.dispatch()
  }

  private removeWaiter(waiter: QueueWaiter): void {
    const idx = this.waiting.indexOf(waiter)
    if (idx !== -1) this.waiting.splice(idx, 1)
    clearTimeout(waiter.timer)
    if (this.waiting.length === 0 && this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer || this.waiting.length === 0 || this.closed) return
    this.pollTimer = setInterval(() => {
      if (this.waiting.length === 0 || this.closed) {
        if (this.pollTimer) {
          clearInterval(this.pollTimer)
          this.pollTimer = undefined
        }
        return
      }
      void this.maybeReconcile().then(() => this.dispatch())
    }, this.pollMs)
    this.pollTimer.unref?.()
  }

  private pickNextEligible(): QueueWaiter | undefined {
    const eligiblePaid = this.waiting.find(
      (w) => w.startClass === 'paid' && this.checkCapacity(w.subject, w.maxPerWorkspace).allowed,
    )
    const eligibleFree = this.waiting.find(
      (w) => w.startClass === 'free' && this.checkCapacity(w.subject, w.maxPerWorkspace).allowed,
    )
    if (eligiblePaid && eligibleFree) {
      if (this.paidBurst >= PAID_BURST_FAIRNESS) {
        this.paidBurst = 0
        return eligibleFree
      }
      this.paidBurst += 1
      return eligiblePaid
    }
    if (eligiblePaid) {
      this.paidBurst += 1
      return eligiblePaid
    }
    if (eligibleFree) {
      this.paidBurst = 0
      return eligibleFree
    }
    return undefined
  }

  private dispatch(): void {
    while (!this.closed && this.waiting.length > 0) {
      const next = this.pickNextEligible()
      if (!next) break
      this.removeWaiter(next)
      const release = this.claim(next.subject)
      next.resolve(release)
    }
  }

  close(): void {
    this.closed = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift()!
      clearTimeout(waiter.timer)
      waiter.reject(new AppError(503, 'upstream_unavailable', 'Template build queue closed.'))
    }
  }
}

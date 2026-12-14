/**
 * The Velos idle reaper.
 *
 * One timer loop, modelled on `SchedulesService`: `setInterval` + `unref()`, a
 * `sweeping` re-entrancy guard, `start/stop/close`. Each sweep moves due rows
 * through the lifecycle — `active` idle past the pause threshold is paused;
 * `paused` idle past the stop threshold is killed — and every transition the
 * service performs is a compare-and-set, so two replicas running this loop can
 * never both act on the same conversation.
 *
 * Pause is cheap and reversible (the agent's memory is frozen and thaws on the
 * next message); stop is terminal for the sandbox but lossless for the user,
 * because history is mirrored to Postgres as it streams and again at stop.
 */
import type { FastifyBaseLogger } from 'fastify'

import type { VelosService } from './service.js'
import type { VelosStore } from './store.js'

export interface VelosReaperOptions {
  store: VelosStore
  service: VelosService
  logger: FastifyBaseLogger
  now?: () => number
  pollMs?: number
  idlePauseSeconds?: number
  idleStopSeconds?: number
  batchSize?: number
}

export class VelosIdleReaper {
  private readonly store: VelosStore
  private readonly service: VelosService
  private readonly log: FastifyBaseLogger
  private readonly now: () => number
  private readonly pollMs: number
  private readonly idlePauseSeconds: number
  private readonly idleStopSeconds: number
  private readonly batchSize: number
  private timer: ReturnType<typeof setInterval> | null = null
  private sweeping = false
  private pendingSweep: Promise<number> | null = null

  constructor(options: VelosReaperOptions) {
    this.store = options.store
    this.service = options.service
    this.log = options.logger
    this.now = options.now ?? (() => Date.now())
    this.pollMs = options.pollMs ?? 30_000
    this.idlePauseSeconds = options.idlePauseSeconds ?? 300
    this.idleStopSeconds = options.idleStopSeconds ?? 3600
    this.batchSize = options.batchSize ?? 20
  }

  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      void this.sweep()
    }, this.pollMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async close(): Promise<void> {
    this.stop()
    await this.pendingSweep
  }

  /** One pass: pause idle-active, stop idle-paused. Exported for tests to call by hand. */
  async sweep(): Promise<number> {
    if (this.pendingSweep) return 0
    const task = this.sweepOnce()
    this.pendingSweep = task
    try { return await task }
    finally { if (this.pendingSweep === task) this.pendingSweep = null }
  }

  private async sweepOnce(): Promise<number> {
    if (this.sweeping) return 0
    this.sweeping = true
    let acted = 0
    const safeRun = async (label: string, conversationId: string, fn: () => Promise<void>) => {
      try {
        await fn()
        acted += 1
      } catch (error) {
        this.log.warn({ err: error, conversationId, phase: label }, 'velos reaper item failed')
      }
    }
    try {
      const nowMs = this.now()
      try {
        await this.service.maintainRuntimeLeases(this.batchSize)
      } catch (error) {
        this.log.warn({ err: error }, 'velos reaper lease maintenance failed')
      }
      for (const claim of await this.store.duePausedCleanup(nowMs, this.batchSize)) {
        await safeRun('paused-cleanup', claim.id, () => this.service.recoverPausedCleanup(claim))
      }
      const staleStarts = await this.store.dueByState('starting', nowMs - 5 * 60_000, this.batchSize)
      for (const conv of staleStarts) {
        await safeRun('stale-start', conv.id, () => this.service.stopIdle(conv.id))
      }
      const stoppedCleanup = this.store.dueDirtyByState
        ? await this.store.dueDirtyByState('stopped', nowMs - 60_000, this.batchSize)
        : (await this.store.dueByState('stopped', nowMs - 60_000, this.batchSize)).filter(
            (c) => c.sandboxId !== null || c.mcpKeyId !== null || c.startupId !== null,
          )
      for (const conv of stoppedCleanup) {
        await safeRun('stopped-cleanup', conv.id, () => this.service.stopIdle(conv.id))
      }
      const failedCleanup = this.store.dueDirtyByState
        ? await this.store.dueDirtyByState('error', nowMs - 5 * 60_000, this.batchSize)
        : (await this.store.dueByState('error', nowMs - 5 * 60_000, this.batchSize)).filter(
            (c) => c.sandboxId !== null || c.mcpKeyId !== null || c.startupId !== null,
          )
      for (const conv of failedCleanup) {
        await safeRun('failed-cleanup', conv.id, () => this.service.stopIdle(conv.id))
      }
      const toPause = await this.store.dueByState('active', nowMs - this.idlePauseSeconds * 1000, this.batchSize)
      for (const conv of toPause) {
        await safeRun('idle-pause', conv.id, () => this.service.pauseIdle(conv.id))
      }
      const toStop = await this.store.dueByState('paused', nowMs - this.idleStopSeconds * 1000, this.batchSize)
      for (const conv of toStop) {
        await safeRun('idle-stop', conv.id, () => this.service.stopIdle(conv.id))
      }
    } catch (error) {
      this.log.error({ err: error }, 'velos reaper sweep failed')
    } finally {
      this.sweeping = false
    }
    return acted
  }
}

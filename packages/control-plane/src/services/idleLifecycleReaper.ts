/**
 * Background lifecycle sweeper for idle auto-pause and paused-sandbox
 * TTL reclamation.
 *
 * - Running sandboxes with `idleTimeoutSeconds > 0` that have had no real
 *   exec/PTY/files/preview activity for `idleTimeoutSeconds` are auto-paused.
 * - Paused sandboxes with `pausedTtlSeconds > 0` that have stayed paused for
 *   `pausedTtlSeconds` are automatically deleted/reclaimed to bound storage
 *   and free paused-workspace quota slots.
 */
import type { FastifyBaseLogger } from 'fastify'

export interface IdleSweepResult {
  paused: string[]
  reclaimed: string[]
  errors: number
}

export interface IdleLifecycleSweeperTarget {
  sweepIdleLifecycle(nowMs?: number): Promise<IdleSweepResult>
}

export class IdleLifecycleReaper {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly target: IdleLifecycleSweeperTarget,
    private readonly intervalMs: number,
    private readonly logger: FastifyBaseLogger,
  ) {}

  start(): void {
    if (this.timer !== null || this.intervalMs <= 0) return
    this.timer = setInterval(() => {
      void this.sweepOnce()
    }, this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async sweepOnce(nowMs?: number): Promise<IdleSweepResult> {
    if (this.running) return { paused: [], reclaimed: [], errors: 0 }
    this.running = true
    try {
      const result = await this.target.sweepIdleLifecycle(nowMs)
      if (result.paused.length > 0 || result.reclaimed.length > 0) {
        this.logger.info(
          { paused: result.paused.length, reclaimed: result.reclaimed.length, errors: result.errors },
          'idle lifecycle sweep completed',
        )
      }
      return result
    } catch (error) {
      this.logger.error({ err: error }, 'idle lifecycle sweep failed')
      return { paused: [], reclaimed: [], errors: 1 }
    } finally {
      this.running = false
    }
  }
}

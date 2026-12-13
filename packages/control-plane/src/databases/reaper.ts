/**
 * Managed PostgreSQL Two-Tier Auto-Pause & Cold-Archive Reaper.
 *
 * Mirrors `VelosIdleReaper`: one non-blocking `setInterval().unref()` loop with
 * re-entrancy guard and `sweep()` exposed for deterministic tests.
 *
 * Pass 1 (Warm Pause): running DBs with `auto_pause = true`, `active_connections = 0`,
 *   and idle past `idle_timeout_seconds` -> quiesce (`CHECKPOINT` + WAL flush) + Cube `pause()`.
 * Pass 2 (Cold Archive): paused DBs with verified R2/S3 backups past
 *   `cold_archive_after_pause_seconds` -> kill MicroVM to reclaim 100% of host NVMe.
 */
import type { FastifyBaseLogger } from 'fastify'

import type { ManagedDatabaseService } from './service.js'
import type { PgManagedDatabaseStore } from './store.js'

export interface DatabaseLifecycleReaperOptions {
  store: PgManagedDatabaseStore
  service: ManagedDatabaseService
  logger: FastifyBaseLogger
  pollMs?: number
  now?: () => number
  batchSize?: number
}

export interface DatabaseReaperSweepReport {
  paused: number
  archived: number
  errors: number
}

export class DatabaseLifecycleReaper {
  private readonly store: PgManagedDatabaseStore
  private readonly service: ManagedDatabaseService
  private readonly log: FastifyBaseLogger
  private readonly pollMs: number
  private readonly now: () => number
  private readonly batchSize: number
  private timer: ReturnType<typeof setInterval> | null = null
  private pendingSweep: Promise<DatabaseReaperSweepReport> | null = null

  constructor(options: DatabaseLifecycleReaperOptions) {
    this.store = options.store
    this.service = options.service
    this.log = options.logger
    this.pollMs = options.pollMs ?? 30_000
    this.now = options.now ?? (() => Date.now())
    this.batchSize = options.batchSize ?? 20
  }

  start(): void {
    if (this.pollMs <= 0 || this.timer !== null) return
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

  async sweep(): Promise<DatabaseReaperSweepReport> {
    if (this.pendingSweep) return { paused: 0, archived: 0, errors: 0 }
    const task = this.sweepOnce()
    this.pendingSweep = task
    try {
      return await task
    } finally {
      if (this.pendingSweep === task) this.pendingSweep = null
    }
  }

  private async sweepOnce(): Promise<DatabaseReaperSweepReport> {
    const report: DatabaseReaperSweepReport = { paused: 0, archived: 0, errors: 0 }
    const nowMs = this.now()

    // 1. Warm auto-pause idle running databases
    const idleCandidates = await this.store.listIdlePauseCandidates(nowMs, this.batchSize)
    for (const db of idleCandidates) {
      try {
        const paused = await this.service.pauseIdleById(db.id)
        if (paused) report.paused++
      } catch (error) {
        report.errors++
        this.log.warn({ databaseId: db.id, err: error }, 'managed database idle auto-pause failed')
      }
    }

    // 2. Cold-archive long-paused databases that already have verified S3/R2 backups
    const archiveCandidates = await this.store.listColdArchiveCandidates(nowMs, this.batchSize)
    for (const db of archiveCandidates) {
      try {
        const archived = await this.service.archivePausedById(db.id)
        if (archived) report.archived++
      } catch (error) {
        report.errors++
        this.log.warn({ databaseId: db.id, err: error }, 'managed database cold-archive failed')
      }
    }

    return report
  }
}

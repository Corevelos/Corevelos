import { AppError, gatewayRateLimited } from '../errors.js'

/** One process-wide gateway read backoff. Writes, especially pause/kill, bypass it.
 * There is no timer, stale result cache, or automatic mutation retry.
 */
export class UpstreamThrottle {
  private until = 0
  private probing = false
  constructor(private readonly now: () => number = () => performance.now()) {}

  observe(error: unknown): void {
    if (!(error instanceof AppError) || error.code !== 'upstream_rate_limited') return
    const seconds = error.retryAfterSeconds ?? 10
    this.until = Math.max(this.until, this.now() + Math.max(1, seconds) * 1000)
  }

  async read<T>(operation: () => Promise<T>): Promise<T> {
    const remaining = this.until - this.now()
    if (remaining > 0 || this.probing)
      throw gatewayRateLimited('The sandbox gateway is recovering from platform throttling.', Math.max(1, Math.ceil(remaining / 1000)))
    const recovering = this.until !== 0
    if (recovering) this.probing = true
    try {
      const result = await operation()
      if (recovering) this.until = 0
      return result
    } catch (error) {
      this.observe(error)
      throw error
    } finally {
      if (recovering) this.probing = false
    }
  }
}

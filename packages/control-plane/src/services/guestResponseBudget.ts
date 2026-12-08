import type { FastifyReply } from 'fastify'
import { AppError, payloadTooLarge } from '../errors.js'

export const MAX_COMMAND_OUTPUT_BYTES = 8 * 1024 * 1024

/** Keep capacity until HTTP serialization and socket backpressure have drained. */
export class GuestHttpResponseBudget {
  private reserved = 0
  private capacity: number
  constructor(capacity = 128 * 1024 * 1024) {
    this.capacity = capacity
  }

  setCapacity(capacity: number): void {
    this.capacity = capacity
  }

  hold(reply: FastifyReply, bytes: number, format: 'json' | 'binary'): () => void {
    // JSON can escape one input byte into six characters. Include decoded
    // strings/envelope overhead; binary responses need no JSON serialization.
    const memory = bytes * (format === 'json' ? 8 : 2)
    if (!Number.isSafeInteger(memory) || memory > this.capacity) throw payloadTooLarge('This response exceeds the guest response memory budget.')
    if (this.reserved + memory > this.capacity) throw new AppError(429, 'quota_exceeded', 'Guest response capacity is busy. Retry after another response completes.', { retryAfterSeconds: 2 })
    this.reserved += memory
    let active = true
    const release = () => {
      if (!active) return
      active = false
      this.reserved -= memory
      reply.raw.off('finish', release)
      reply.raw.off('close', release)
    }
    reply.raw.once('finish', release)
    reply.raw.once('close', release)
    return release
  }
}

export const guestHttpResponseBudget = new GuestHttpResponseBudget(
  process.env.NODE_ENV === 'test' ? 128 * 1024 * 1024 : 512 * 1024 * 1024,
)

export function configureGuestHttpResponseBudget(capacityBytes: number): void {
  guestHttpResponseBudget.setCapacity(capacityBytes)
}

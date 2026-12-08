/** Preserve the original database error for workers/logs; expose no connection data. */
export class DatabaseUnavailableError extends Error {
  readonly code: string | undefined
  constructor(cause: Error & { code?: string }) {
    super(cause.message, { cause })
    this.name = 'DatabaseUnavailableError'
    this.code = cause.code
  }
}

const TRANSIENT_CODES = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', '57P01', '57P02', '57P03',
])

/** Wrap only pg operations, never callbacks which may fail in another upstream.
 * This classifies failures; it never replays a query or an ambiguous commit. */
export async function databaseOperation<T>(run: () => Promise<T>): Promise<T> {
  try { return await run() }
  catch (error) {
    if (error instanceof DatabaseUnavailableError) throw error
    if (error instanceof Error && (
      TRANSIENT_CODES.has((error as { code?: string }).code ?? '') ||
      /^(Query read timeout|Connection terminated|timeout exceeded when trying to connect)/i.test(error.message)
    )) throw new DatabaseUnavailableError(error)
    throw error
  }
}

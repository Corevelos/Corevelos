import { z } from 'zod'

/**
 * Sandbox system logs — the MicroVM's own lifecycle record, not guest output.
 *
 * These lines come from Cubelet: `create req start`, `snapshot restore init`, `agent is
 * ready`, `shutdown after pause-to-snapshot`. They are what you read to find out why a
 * sandbox took eleven seconds to boot or what happened just before it stopped answering.
 * A process's stdout is a different thing entirely and belongs to the command that
 * produced it.
 *
 * Two upstream limits shape this contract, and both are worth stating on the wire because
 * a client cannot discover them:
 *
 * - **There is no pagination.** CubeAPI's log routes accept `cursor`/`start` and
 *   `direction` and ignore all three: a request with `cursor=5` returns the same first
 *   entry as one without it, and `direction=backward` returns forward order. Exposing a
 *   cursor here would hand callers a tail that silently re-reads page one forever, so the
 *   window is applied by this control plane instead — see `LogsQuerySchema.limit`.
 * - **Logs die with the sandbox.** A killed sandbox answers 404, so there is no
 *   post-mortem. Anything worth keeping has to be read before the kill.
 */

export const LogLevelSchema = z
  .enum(['debug', 'info', 'warn', 'error'])
  .describe('Severity as Cubelet reported it. Every line on the deployments tested so far is `info`.')

export const SandboxLogEntrySchema = z.object({
  /** ISO-8601 from the host that emitted the line, at nanosecond precision upstream. */
  timestamp: z.string(),
  message: z.string(),
  /**
   * Absent when upstream reported no level, or one outside the four it documents.
   *
   * Not defaulted to `info`: these lines are read when something has already gone
   * wrong, and quietly relabelling an unrecognised severity as routine is the one
   * mistake a log viewer must not make.
   */
  level: LogLevelSchema.optional(),
  /**
   * Structured key/values attached to the line.
   *
   * Absent rather than `{}` when there are none, which is every line on the deployments
   * tested so far. Present means the emitter actually attached something.
   */
  fields: z.record(z.string(), z.string()).optional(),
})

export const SandboxLogsResponseSchema = z.object({
  sandboxId: z.string(),
  /** Oldest first, so the sequence reads the way it happened. */
  logs: z.array(SandboxLogEntrySchema),
  /**
   * How many lines the sandbox has in total, before `limit` was applied.
   *
   * Exact rather than estimated: the control plane reads the whole record and windows it
   * locally, so it can say how much it did not return.
   */
  total: z.number().int().nonnegative(),
  /** `true` when `total` exceeds what came back, i.e. older lines were dropped. */
  truncated: z.boolean(),
})

/** Upper bound on the window, so one request cannot ask for an unbounded response. */
export const MAX_LOG_LIMIT = 1000
/** Enough to cover a boot plus a few lifecycle events without asking for it. */
export const DEFAULT_LOG_LIMIT = 200

export const LogsQuerySchema = z
  .object({
    /**
     * How many of the **most recent** lines to return, oldest-first within the window.
     *
     * Applied by the control plane, not upstream. CubeAPI's own `limit` truncates from
     * the *oldest* end, which returns a boot sequence to a caller who asked for a tail,
     * and its `cursor`/`direction` are accepted and ignored — so the whole record is read
     * and windowed here. `total` and `truncated` report what that cost.
     */
    limit: z.coerce
      .number()
      .int()
      .positive()
      .max(MAX_LOG_LIMIT)
      .optional()
      .describe(`Most recent lines to return. Defaults to ${DEFAULT_LOG_LIMIT}, at most ${MAX_LOG_LIMIT}.`),
  })
  .strict()

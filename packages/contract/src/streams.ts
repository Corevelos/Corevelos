/**
 * Server-sent event payloads for the two streamed surfaces: the sandbox
 * system log and a background command's retained output.
 *
 * Both feeds are server→client only, which is why they are SSE rather than
 * another WebSocket: there is nothing for the client to say after `GET`.
 * The credential rides the `Authorization` header the way it does on every
 * other route — a native `EventSource` cannot send one, so clients use
 * `fetch` and read the body stream; that is the same trust boundary as the
 * REST surface, with no token in any query string.
 *
 * Upstream has no push: CubeAPI's log route is a read, and envd hands a
 * background command's output to whoever started it. The control plane is
 * therefore the pusher — it polls upstream on a short interval and diffs —
 * and the event vocabulary below is the diff, not a mirror of any upstream
 * wire format.
 *
 * `snapshot` always opens the stream (the current window, exactly what the
 * corresponding REST route would return), `gone`/`exit` always close it, and
 * everything between is incremental.
 */
import { z } from 'zod'

import { ProcessOutputResponseSchema } from './processes.js'
import { SandboxLogEntrySchema } from './logs.js'
import { ExecutionResultSchema, RunCodeResponseSchema } from './responses.js'

/** POST /sandboxes/{id}/code/stream. Complete is the only success terminal. */
export const CodeStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stdout'), line: z.string(), timestamp: z.number() }),
  z.object({ type: z.literal('stderr'), line: z.string(), timestamp: z.number() }),
  z.object({ type: z.literal('result'), result: ExecutionResultSchema }),
  z.object({ type: z.literal('execution_error'), error: RunCodeResponseSchema.shape.error.unwrap() }),
  z.object({ type: z.literal('complete'), execution: RunCodeResponseSchema }),
  z.object({ type: z.literal('failure'), error: z.object({ status: z.number().int().min(400).max(599), code: z.string(), message: z.string() }) }),
])
export type CodeStreamEvent = z.infer<typeof CodeStreamEventSchema>

// ── Sandbox system log ──────────────────────────────────────────────────────

export const LogStreamEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('snapshot'),
      logs: z.array(SandboxLogEntrySchema).describe('The opening window — the same lines `GET …/logs` would return for this `limit`.'),
      total: z.number().int().nonnegative(),
      truncated: z.boolean(),
    })
    .describe('First frame: where the record stood when the stream opened.'),
  z
    .object({
      type: z.literal('log'),
      entry: SandboxLogEntrySchema,
    })
    .describe('One new line, appended after the snapshot. Ordered; no line is ever re-sent.'),
  z
    .object({ type: z.literal('gone') })
    .describe('The sandbox no longer exists — its log died with it. Final frame; the stream closes.'),
])
export type LogStreamEvent = z.infer<typeof LogStreamEventSchema>

// ── Background command output ───────────────────────────────────────────────

export const ProcessOutputStreamEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('snapshot'),
      output: ProcessOutputResponseSchema,
    })
    .describe('First frame: the retained tail as `GET …/processes/{pid}/output` would return it.'),
  z
    .object({
      type: z.literal('append'),
      stream: z.enum(['stdout', 'stderr']),
      chunk: z.string().describe('New characters at the end of this stream since the previous frame.'),
    })
    .describe('Incremental output. Concatenating every `append` chunk after a `snapshot` reproduces the tail exactly — unless a `dropped` frame intervened.'),
  z
    .object({
      type: z.literal('dropped'),
      chars: z
        .number()
        .int()
        .nonnegative()
        .describe('Characters clipped from the front of the retained tail since the previous frame, across both streams.'),
    })
    .describe(
      'The bounded tail overflowed and its oldest characters are gone. A viewer renders a gap marker; a reproducer re-reads with the REST route. Not an error.',
    ),
  z
    .object({
      type: z.literal('exit'),
      exitCode: z.number().int().optional(),
      error: z.string().optional().describe('envd-reported failure, not a non-zero exit.'),
    })
    .describe('The process stopped. Final frame; the stream closes. Output before it is complete.'),
])
export type ProcessOutputStreamEvent = z.infer<typeof ProcessOutputStreamEventSchema>

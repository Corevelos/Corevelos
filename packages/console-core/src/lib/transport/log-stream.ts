/**
 * The SSE transports for the sandbox's streamed surfaces: the lifecycle log
 * and a background command's retained output.
 *
 * A transport, not a hook and not a query: TanStack Query owns REST
 * exclusively, and a stream is not a request/response — it is a connection
 * with a lifetime. The shape is therefore `open…` returning a handle with one
 * method, `close()`, plus two callbacks. Every frame is validated against the
 * contract's own schema before it reaches a callback, so a drifted feed
 * surfaces as a named error at this boundary instead of as a render crash
 * three components deep — the same promise `apiRequest` makes for REST.
 *
 * Failure is split in two, because the two halves mean different things to a
 * caller:
 *
 * - **The open rejects** (`Promise` rejection): the stream never existed. A
 *   404 here can mean the sandbox is gone *or* that this control plane
 *   predates the route — the caller's REST fallback disambiguates, which is
 *   exactly why the fallback exists.
 * - **The connection drops after opening** (`onDrop`): frames were flowing.
 *   The caller decides whether to reconnect, fall back to polling, or show
 *   the feed as paused. A caller-initiated `close()` never reports a drop —
 *   leaving is not a failure.
 */
import {
  LogStreamEventSchema,
  ProcessOutputStreamEventSchema,
  type LogStreamEvent,
  type ProcessOutputStreamEvent,
} from '@corevelos/contract'
import type { z } from 'zod'

import { apiStream } from '../api/client'
import { ApiError } from '../api/errors'

import { parseSseFrames } from './sse-parser'

/** What a caller holds: a way to leave. Closing is silent by design. */
export interface StreamHandle {
  close(): void
}

export interface LogStreamOptions {
  sandboxId: string
  /** The opening window, exactly as the REST read's `limit`. */
  limit?: number
  signal?: AbortSignal | undefined
  onEvent: (event: LogStreamEvent) => void
  onDrop?: ((error: unknown) => void) | undefined
}

export interface ProcessOutputStreamOptions {
  sandboxId: string
  pid: number
  signal?: AbortSignal | undefined
  onEvent: (event: ProcessOutputStreamEvent) => void
  onDrop?: ((error: unknown) => void) | undefined
}

/** Server keepalives arrive every 15s; 60s of silence signals a blackholed connection. */
const STREAM_READ_TIMEOUT_MS = 60_000

/**
 * Opens the lifecycle-log stream: a `snapshot`, then one `log` per new line,
 * then `gone` when the sandbox dies.
 */
export async function openLogStream(options: LogStreamOptions): Promise<StreamHandle> {
  const { signal, onDrop } = options
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  signal?.addEventListener('abort', forwardAbort, { once: true })
  if (signal?.aborted) controller.abort()
  const detachSignal = () => signal?.removeEventListener('abort', forwardAbort)

  let response: Response
  try {
    response = await apiStream({
      path: `/sandboxes/${encodeURIComponent(options.sandboxId)}/logs/stream`,
      ...(options.limit === undefined ? {} : { query: { limit: options.limit } }),
      signal: controller.signal,
    })
  } catch (error) {
    detachSignal()
    throw error
  }

  void pump(
    response,
    LogStreamEventSchema,
    (event) => event.type === 'gone',
    options.onEvent,
    onDrop,
    controller.signal,
    detachSignal,
  )

  return {
    close: () => {
      detachSignal()
      controller.abort()
    },
  }
}

/**
 * Opens a background command's output stream: a `snapshot` of the retained
 * tail, then `append` chunks and `dropped` gap markers, then `exit`.
 */
export async function openProcessOutputStream(options: ProcessOutputStreamOptions): Promise<StreamHandle> {
  const { signal, onDrop } = options
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  signal?.addEventListener('abort', forwardAbort, { once: true })
  if (signal?.aborted) controller.abort()
  const detachSignal = () => signal?.removeEventListener('abort', forwardAbort)

  let response: Response
  try {
    response = await apiStream({
      path: `/sandboxes/${encodeURIComponent(options.sandboxId)}/processes/${encodeURIComponent(String(options.pid))}/output/stream`,
      signal: controller.signal,
    })
  } catch (error) {
    detachSignal()
    throw error
  }

  void pump(
    response,
    ProcessOutputStreamEventSchema,
    (event) => event.type === 'exit',
    options.onEvent,
    onDrop,
    controller.signal,
    detachSignal,
  )

  return {
    close: () => {
      detachSignal()
      controller.abort()
    },
  }
}

/**
 * Reads frames until the feed's terminal event, the caller's abort, or a
 * failure. The terminal event is a normal end, not a drop; anything else that
 * ends the frames early is reported through `onDrop`.
 */
async function pump<Event>(
  response: Response,
  schema: z.ZodType<Event>,
  isTerminal: (event: Event) => boolean,
  onEvent: (event: Event) => void,
  onDrop: ((error: unknown) => void) | undefined,
  signal: AbortSignal,
  onFinally?: () => void,
): Promise<void> {
  let terminal = false
  try {
    for await (const frame of parseSseFrames(response, undefined, STREAM_READ_TIMEOUT_MS)) {
      if (signal.aborted) return
      let json: unknown
      try {
        json = JSON.parse(frame.data)
      } catch {
        throw new ApiError({
          status: 0,
          code: 'response_contract_mismatch',
          message: 'The stream sent a frame that is not JSON.',
        })
      }
      const parsed = schema.safeParse(json)
      if (!parsed.success) {
        throw new ApiError({
          status: 0,
          code: 'response_contract_mismatch',
          message: 'The stream sent a frame the API contract rejects.',
          details: parsed.error.issues,
        })
      }
      onEvent(parsed.data)
      if (isTerminal(parsed.data)) {
        terminal = true
        return
      }
    }
    if (!terminal && !signal.aborted) {
      // Frames ended without the feed's terminal event: the server went away
      // mid-stream. Tell the caller; it decides what that means.
      onDrop?.(new Error('The stream ended without its terminal event.'))
    }
  } catch (error) {
    // An abort during a pending read rejects the read; that is the caller
    // leaving, not a failure.
    if (signal.aborted) return
    onDrop?.(error)
  } finally {
    onFinally?.()
  }
}

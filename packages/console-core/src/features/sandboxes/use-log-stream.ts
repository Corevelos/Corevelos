/**
 * The React half of the log stream: one hook that owns the connection's
 * lifetime, folding events into the pure window from `./log-window`.
 *
 * The state machine is deliberately small. `connecting` until the first
 * `snapshot` lands (which flips it to `live`), `gone` when the sandbox dies,
 * `dropped` when the stream failed — either at open or mid-flight — or `off`
 * when the panel is not following at all. A `dropped` stream keeps its lines:
 * they are the newest thing the console has seen, and the panel's REST
 * fallback re-asks and catches up rather than blanking the view.
 */
import { useEffect, useState } from 'react'

import { openLogStream, type StreamHandle } from '../../lib/transport/log-stream'

import { IDLE_LOG_STREAM, reduceLogEvent, type LogStreamState } from './log-window'

/**
 * The lifecycle log, streamed. While `follow` is off the hook is inert
 * (`off`) — the panel's REST query owns the paused view.
 */
export function useSandboxLogStream(
  sandboxId: string,
  options: { limit: number; follow: boolean },
): LogStreamState {
  const { limit, follow } = options
  const [state, setState] = useState<LogStreamState>(IDLE_LOG_STREAM)

  useEffect(() => {
    if (!follow) return
    setState({ status: 'connecting', logs: [], total: 0, truncated: false, error: undefined })
    const controller = new AbortController()
    let handle: StreamHandle | undefined

    openLogStream({
      sandboxId,
      limit,
      signal: controller.signal,
      onEvent: (event) => setState((previous) => reduceLogEvent(previous, event)),
      onDrop: (error) => setState((previous) => ({ ...previous, status: 'dropped', error })),
    })
      .then((opened) => {
        // The effect may have unmounted while the open was in flight; leaving
        // is not a failure, but the connection must still be closed.
        if (controller.signal.aborted) opened.close()
        else handle = opened
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setState({ status: 'dropped', logs: [], total: 0, truncated: false, error })
      })

    return () => {
      controller.abort()
      handle?.close()
    }
  }, [sandboxId, limit, follow])

  return follow ? state : IDLE_LOG_STREAM
}

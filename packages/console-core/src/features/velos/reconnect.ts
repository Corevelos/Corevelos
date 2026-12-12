import { parseSseFrames } from '../../lib/transport/sse-parser'

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Reconnect observations only. A lost stream must never replay the user's POST. */
export async function consumeVelosStream(options: {
  signal: AbortSignal
  connect: (signal: AbortSignal) => Promise<Response>
  handle: (event: { type?: string; properties?: Record<string, unknown> }) => void
  reconnecting: (value: boolean) => void
  refresh: () => void
  failed: (message: string) => void
  delay?: (ms: number, signal: AbortSignal) => Promise<void>
  readTimeoutMs?: number
}): Promise<void> {
  let failures = 0
  while (!options.signal.aborted) {
    try {
      const connection = new AbortController()
      const timeout = setTimeout(() => connection.abort(), 15_000)
      let response: Response
      try { response = await options.connect(AbortSignal.any([options.signal, connection.signal])) }
      finally { clearTimeout(timeout) }
      if (options.signal.aborted) return
      options.reconnecting(false)
      options.refresh()
      for await (const frame of parseSseFrames(response, 128 * 1024, options.readTimeoutMs ?? 65_000)) {
        if (options.signal.aborted) return
        if (frame.event === 'error') throw new Error('agent stream ended')
        let event: { type?: string; properties?: Record<string, unknown> }
        try { event = JSON.parse(frame.data) as typeof event } catch { continue }
        options.handle(event)
        failures = 0
      }
    } catch (error) {
      if (options.signal.aborted) return
      const status = (error as { status?: number })?.status
      if (status === 401 || status === 403 || status === 404) {
        options.failed('The agent stream is unavailable. Refresh the conversation to reconnect.')
        return
      }
    }
    if (options.signal.aborted) return
    options.reconnecting(true)
    options.refresh()
    const baseDelay = Math.min(10_000, 1000 * 2 ** Math.min(failures++, 4))
    const waitMs = options.delay ? baseDelay : Math.round(baseDelay * (0.8 + Math.random() * 0.4))
    await (options.delay ?? abortableDelay)(waitMs, options.signal)
  }
}

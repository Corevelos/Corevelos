/**
 * Server-sent event parsing for the console's streamed surfaces — the sandbox
 * lifecycle log today, whatever else is server→client only later.
 *
 * The streams are read with `fetch` rather than a native `EventSource` because
 * the console's session credential rides the `Authorization` header and an
 * `EventSource` cannot send one; that makes the framing ours to parse. The
 * rules here are the ones the wire actually exercises:
 *
 * - a frame is everything up to a blank line (`\n\n`, or `\r\n\r\n` — a proxy
 *   may rewrite line endings, and the SSE spec allows both);
 * - `data:` lines carry the JSON payload; several of them join with `\n`;
 * - `:`-prefixed lines are comments — the server's keepalives — and never
 *   become frames;
 * - a block after the last blank line stays buffered until its terminator
 *   arrives, so a frame split across TCP chunks is not torn in half.
 */

/** One parsed frame: the `event:` name and the joined `data:` text. */
export interface SseFrame {
  event: string
  data: string
}

/**
 * Parses a stream `Response` into frames. Breaking out of the loop cancels the
 * underlying body — the generator's `finally` runs on early `return`.
 */
export async function* parseSseFrames(
  response: Response,
  maxFrameChars = 4 * 1024 * 1024,
  readTimeoutMs?: number,
): AsyncGenerator<SseFrame> {
  const body = response.body
  if (body === null) {
    throw new Error('The stream response has no body to read.')
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let pendingCr = false
  const readChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (readTimeoutMs === undefined || readTimeoutMs <= 0) return reader.read()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void reader.cancel().catch(() => {})
        reject(new Error('Stream read timed out'))
      }, readTimeoutMs)
      reader.read().then(
        result => { clearTimeout(timer); resolve(result) },
        error => { clearTimeout(timer); reject(error) },
      )
    })
  }
  const appendText = (chunk: string, final: boolean) => {
    let text = pendingCr ? `\r${chunk}` : chunk
    pendingCr = false
    if (!final && text.endsWith('\r')) {
      pendingCr = true
      text = text.slice(0, -1)
    }
    buffer += text.replace(/\r\n|\r/g, '\n')
  }
  try {
    while (true) {
      const { done, value } = await readChunk()
      if (done) {
        // Flush any buffered UTF-8 bytes and trailing CR before emitting a final frame.
        appendText(decoder.decode(), true)
        if (buffer.length > 0) {
          const frame = parseBlock(buffer)
          if (frame !== undefined) yield frame
        }
        return
      }
      appendText(decoder.decode(value, { stream: true }), false)
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        if (boundary > maxFrameChars) throw new Error('Stream frame exceeds its memory limit')
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const frame = parseBlock(block)
        if (frame !== undefined) yield frame
        boundary = buffer.indexOf('\n\n')
      }
      if (buffer.length > maxFrameChars) throw new Error('Stream frame exceeds its memory limit')
    }
  } finally {
    // Leaving the loop early — a `break`, a thrown error, an abort — must not
    // leave the fetch running. Cancel is idempotent.
    void reader.cancel().catch(() => {})
  }
}

/** One blank-line-delimited block, or `undefined` when it carries no frame. */
function parseBlock(block: string): SseFrame | undefined {
  let event = ''
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (line.length === 0 || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
    // `retry:` and unknown fields are advisory; ignoring them is the spec's rule.
  }
  if (dataLines.length === 0) return undefined
  return { event, data: dataLines.join('\n') }
}

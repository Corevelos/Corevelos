import { VELOS_TEXT_PREVIEW } from '@corevelos/contract'

export const REVEAL_DURATION_MS = 120
export const REVEAL_FRAME_MS = 32
export const REVEAL_TAIL_CHARS = 120
export const REVEAL_SEEN_LIMIT = 128

interface FrameClock {
  now(): number
  request(callback: (time: number) => void): number
  cancel(id: number): void
}

/** Keep the currently mounted text's latest preview, never a queue of tokens.
 * Only the last 120 characters ease in; large bursts catch up in at most 120ms.
 * The sink owns one text node, so animation never publishes to React/Zustand. */
export function createTextReveal(paint: (text: string) => void, clock: FrameClock, initialText = '') {
  let target = initialText.slice(0, VELOS_TEXT_PREVIEW)
  let shown = target.length
  let from = 0
  let started = 0
  let lastPaint = -Infinity
  let frame: number | null = null
  let enabled = true
  let disposed = false
  if (shown > 0) paint(target)

  const cancel = (): void => {
    if (frame !== null) clock.cancel(frame)
    frame = null
  }
  const publish = (count: number): void => {
    let end = Math.min(target.length, count)
    // Avoid displaying half of a UTF-16 surrogate pair while easing emoji.
    const unit = target.charCodeAt(end - 1)
    if (end < target.length && unit >= 0xd800 && unit <= 0xdbff) end--
    if (shown === end) return
    shown = end
    paint(target.slice(0, shown))
  }
  const tick = (time: number): void => {
    frame = null
    if (disposed || !enabled) return
    const progress = Math.min(1, Math.max(0, (time - started) / REVEAL_DURATION_MS))
    if (time - lastPaint >= REVEAL_FRAME_MS || progress === 1) {
      const eased = 1 - (1 - progress) ** 2
      publish(Math.max(shown, target.length - REVEAL_TAIL_CHARS, from + Math.ceil((target.length - from) * eased)))
      lastPaint = time
    }
    if (shown < target.length) frame = clock.request(tick)
  }
  return {
    update(text: string): void {
      if (disposed) return
      const next = text.slice(0, VELOS_TEXT_PREVIEW)
      if (next === target) return
      const appended = next.startsWith(target)
      target = next
      if (!enabled || !appended) {
        cancel()
        shown = target.length
        paint(target)
        return
      }
      if (frame === null && shown < target.length) {
        from = shown
        started = clock.now()
        lastPaint = -Infinity
        frame = clock.request(tick)
      }
    },
    setEnabled(value: boolean): void {
      if (disposed) return
      enabled = value
      if (!value) {
        cancel()
        publish(target.length)
      }
    },
    dispose(): void {
      disposed = true
      cancel()
      target = ''
      shown = 0
    },
  }
}

/** Conversation-local IDs only; virtualized rows must not reanimate on remount. */
export function createEntranceTracker(restoredIds: Iterable<string> = []) {
  const seen = new Set<string>()
  for (const id of restoredIds) {
    seen.add(id)
    if (seen.size > REVEAL_SEEN_LIMIT) seen.delete(seen.values().next().value!)
  }
  return {
    claim(id: string): boolean {
      if (seen.has(id)) return false
      seen.add(id)
      if (seen.size > REVEAL_SEEN_LIMIT) seen.delete(seen.values().next().value!)
      return true
    },
    size: () => seen.size,
  }
}

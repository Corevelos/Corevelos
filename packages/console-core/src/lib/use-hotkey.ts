import { useEffect, useRef } from 'react'

import { isTypingTarget, matchesHotkey, type TargetLike } from './hotkeys'

/**
 * Bind one global shortcut for as long as the component is mounted.
 *
 * Attached to `document` in the bubble phase so anything that handled the keystroke
 * first — a dialog's Escape, xterm's own key handler — has already had it, and skipped
 * entirely while focus is in a text surface unless the caller opts out (the palette
 * needs `mod+k` to close it again while its own input has focus).
 */
export function useHotkey(
  descriptor: string,
  handler: (event: KeyboardEvent) => void,
  options: { enabled?: boolean; allowWhileTyping?: boolean } = {},
): void {
  const { enabled = true, allowWhileTyping = false } = options

  // The handler is read through a ref so an inline arrow — which every caller writes —
  // does not detach and re-attach the listener on every render.
  const latest = useRef(handler)
  latest.current = handler

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (!matchesHotkey(descriptor, event)) return
      if (!allowWhileTyping && isTypingTarget(event.target as TargetLike | null)) return
      event.preventDefault()
      latest.current(event)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [descriptor, enabled, allowWhileTyping])
}

/**
 * A two-key sequence: `g` then `s`. Vim-ish navigation, because it is the one idiom
 * that lets every section have a shortcut without inventing a modifier for each.
 * The lead key expires after a second so a stray `g` does not lie in wait.
 */
export function useLeaderSequence(
  lead: string,
  bindings: Record<string, () => void>,
  options: { enabled?: boolean } = {},
): void {
  const { enabled = true } = options

  // Same reason as above, with one more: re-running this effect would clear `armed`
  // mid-sequence, so a render landing between `g` and `s` would swallow the `s`.
  const latest = useRef(bindings)
  latest.current = bindings

  useEffect(() => {
    if (!enabled) return
    let armed = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const disarm = () => {
      armed = false
      if (timer !== undefined) clearTimeout(timer)
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.metaKey || event.ctrlKey || event.altKey) return disarm()
      if (isTypingTarget(event.target as TargetLike | null)) return disarm()

      const key = event.key.toLowerCase()
      if (armed) {
        const action = latest.current[key]
        disarm()
        if (action !== undefined) {
          event.preventDefault()
          action()
        }
        return
      }
      if (key === lead.toLowerCase()) {
        armed = true
        timer = setTimeout(() => {
          armed = false
        }, 1000)
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      disarm()
    }
  }, [lead, enabled])
}

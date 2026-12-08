import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { boundedVelosText, VELOS_TEXT_PREVIEW } from '@corevelos/contract'
import { createMarkdownStream } from './markdown-stream'

/** Only mounted prose gets a scheduler. Hidden tabs retain one latest snapshot
 * without parsing; remounts seed existing output rather than replaying it. */
export function useMarkdownStream(text: string, workDuration: RefObject<number>): string {
  const [snapshot, setSnapshot] = useState(() => boundedVelosText(text, VELOS_TEXT_PREVIEW))
  const stream = useRef<ReturnType<typeof createMarkdownStream> | null>(null)
  useLayoutEffect(() => {
    const controller = createMarkdownStream(setSnapshot, {
      now: () => performance.now(),
      schedule: (callback, delay) => window.setTimeout(callback, delay),
      cancel: id => window.clearTimeout(id),
    }, text, () => workDuration.current)
    stream.current = controller
    const sync = (): void => controller.setVisible(document.visibilityState === 'visible')
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      controller.dispose()
      stream.current = null
    }
  }, [])
  useLayoutEffect(() => { stream.current?.update(text) }, [text])
  return snapshot
}

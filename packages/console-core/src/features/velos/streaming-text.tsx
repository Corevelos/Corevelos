import { memo, useLayoutEffect, useRef } from 'react'
import { createTextReveal } from './reveal'

/** React owns this element; the bounded reveal controller owns its text node.
 * It exists only for mounted streaming prose, never for collapsed tool output. */
export const StreamingText = memo(function StreamingText({ text, className }: { text: string; className?: string }) {
  const element = useRef<HTMLDivElement>(null)
  const reveal = useRef<ReturnType<typeof createTextReveal> | null>(null)
  // Seed existing text once on mount (including virtual-row remounts).
  // Subsequent source updates belong to the separate effect below.
  useLayoutEffect(() => {
    const node = element.current!
    const textNode = document.createTextNode('')
    node.replaceChildren(textNode)
    const controller = createTextReveal(value => { textNode.data = value }, {
      now: () => performance.now(),
      request: callback => window.requestAnimationFrame(callback),
      cancel: id => window.cancelAnimationFrame(id),
    }, text)
    reveal.current = controller
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = (): void => controller.setEnabled(!preference.matches && document.visibilityState === 'visible')
    sync()
    preference.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      preference.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
      controller.dispose()
      reveal.current = null
    }
  }, [])
  useLayoutEffect(() => { reveal.current?.update(text) }, [text])
  return <div ref={element} className={className} />
})

import { useEffect, useRef, useState, type ReactNode } from 'react'

/** Observers retain only an element and its last measured height. Offscreen
 * readers/Markdown children unmount, releasing queries, source and ASTs. */
export function ContentVisibility({ estimate = 0, initial = false, fallback, children }: { estimate?: number; initial?: boolean; fallback?: ReactNode; children: ReactNode | ((height: number) => ReactNode) }) {
  const element = useRef<HTMLDivElement>(null)
  const height = useRef(estimate)
  const [near, setNear] = useState(initial)
  useEffect(() => {
    const node = element.current!
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return }
    let disposed = false
    const observer = new IntersectionObserver(entries => {
      if (disposed) return
      const visible = entries.some(entry => entry.isIntersecting)
      if (!visible) height.current = node.getBoundingClientRect().height || height.current
      setNear(visible)
    }, { root: node.closest('[data-velos-scrollport]'), rootMargin: '400px 0px' })
    observer.observe(node)
    return () => { disposed = true; observer.disconnect() }
  }, [])
  return <div ref={element} style={!near && height.current > 0 ? { height: height.current } : undefined}>
    {near ? typeof children === 'function' ? children(height.current) : children : height.current > 0 ? null : fallback}
  </div>
}

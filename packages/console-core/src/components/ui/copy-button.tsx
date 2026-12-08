import { Check, Copy } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'

import { cn } from '../../lib/utils'

import { Button, type ButtonProps } from './button'

/**
 * Copies text to the clipboard.
 *
 * `navigator.clipboard` needs a secure context, and a console served over plain HTTP
 * from a LAN address is not one, so there is a fallback path through a hidden
 * textarea. `execCommand` is deprecated but it is the only thing that works there,
 * and if both fail the operator is told rather than left looking at a button that
 * appeared to work.
 *
 * Exported because a menu item copies too, and it has no icon to flip.
 */
export async function copyText(value: string | Promise<string>): Promise<boolean> {
  // Start the clipboard write in the click handler, before a long answer loads.
  // Safari requires this user activation even when its ClipboardItem is lazy.
  if (typeof value !== 'string' && navigator.clipboard?.write && window.isSecureContext && typeof ClipboardItem !== 'undefined') {
    const blob = value.then(text => new Blob([text], { type: 'text/plain' }))
    // A denied clipboard write may reject before the browser consumes the data.
    void blob.catch(() => {})
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      return true
    } catch { /* Fall back to the existing text/textarea clipboard paths. */ }
  }
  const text = typeof value === 'string' ? value : await value
  if (navigator.clipboard !== undefined && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through: a permission policy can refuse even in a secure context.
    }
  }

  const scratch = document.createElement('textarea')
  scratch.value = text
  scratch.setAttribute('readonly', '')
  scratch.style.position = 'fixed'
  scratch.style.opacity = '0'
  document.body.appendChild(scratch)
  try {
    scratch.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    scratch.remove()
  }
}

export interface CopyButtonProps extends Omit<ButtonProps, 'children' | 'onClick' | 'value'> {
  value: string | ((signal: AbortSignal) => Promise<string>)
  /** Announced and shown in the tooltip, e.g. "sandbox id". */
  label?: string
  children?: ReactNode
}

export function CopyButton({
  value,
  label = 'value',
  className,
  variant = 'ghost',
  size = 'icon-xs',
  children,
  ...props
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false)
  const [copying, setCopying] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)
  const pending = useRef<AbortController | null>(null)

  useEffect(() => () => { window.clearTimeout(timerRef.current); pending.current?.abort() }, [])

  const onClick = useCallback(() => {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setCopying(true)
    void (async () => {
      const text = typeof value === 'string' ? value : value(controller.signal).then(text => { controller.signal.throwIfAborted(); return text })
      controller.signal.throwIfAborted()
      const ok = await copyText(text)
      controller.signal.throwIfAborted()
      if (!ok) {
        toast.error('Could not copy', {
          description: 'The browser refused clipboard access. Select the text and copy manually.',
        })
        return
      }
      setCopied(true)
      window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), 1_400)
    })().catch(() => {
      if (!controller.signal.aborted) toast.error('Could not copy', { description: 'Please try again.' })
    }).finally(() => {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setCopying(false)
    })
  }, [value])

  return (
    <Button
      variant={variant}
      size={size}
      className={cn(copied && 'text-brand-500', className)}
      onClick={onClick}
      loading={copying}
      // The label changes on success, so the state is announced and not only drawn.
      aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
      title={copied ? 'Copied' : `Copy ${label}`}
      {...props}
    >
      {copying ? null : copied ? <Check /> : <Copy />}
      {children}
    </Button>
  )
}

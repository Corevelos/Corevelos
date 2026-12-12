import { velosDisplayPart, VELOS_TEXT_PREVIEW } from '@corevelos/contract'
import { velosEventHandler } from './events'
import { useVelosStore, type VelosPart, type VelosPartUpdate } from './store'

type Event = { type?: string; properties?: Record<string, unknown> }
/** Coalesces by part, not by event. A token burst retains at most one bounded preview. */
export function createVelosEventBatch(conversationId: string, refresh: () => void, delayMs = 40) {
  const pending = new Map<string, VelosPartUpdate>()
  const roles = new Map<string, string>()
  const control = velosEventHandler(conversationId, refresh)
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const flush = (): void => {
    clearTimeout(timer); timer = undefined
    if (disposed || pending.size === 0) return
    const updates = [...pending.values()].map(update => ({ ...update, role: roles.get(update.messageId) ?? update.role }))
    pending.clear()
    useVelosStore.getState().applyParts(conversationId, updates)
  }
  const schedule = (): void => { if (timer === undefined) timer = setTimeout(flush, delayMs) }
  return {
    flush,
    handle(event: Event): void {
      if (disposed) return
      const props = event.properties ?? {}
      if (event.type === 'message.updated') {
        const info = (props.info ?? props) as { id?: string; role?: string; error?: unknown }
        if (info.id && info.role) {
          roles.set(info.id, info.role)
          if (roles.size > 128) roles.delete(roles.keys().next().value!)
        }
        if (info.error != null) flush()
      }
      if (event.type === 'message.part.updated') {
        const source = (props.part ?? props) as VelosPart & { messageID?: string }
        if (!source.messageID || !source.id) return
        const part = velosDisplayPart(source) as VelosPart
        pending.set(`${source.messageID}:${source.id}`, { messageId: source.messageID, role: roles.get(source.messageID) ?? 'assistant', part })
        if (pending.size >= 128) flush()
        else schedule()
        return
      }
      if (event.type === 'message.part.delta') {
        if (props.field !== 'text' || typeof props.delta !== 'string') return
        const messageId = String(props.messageID), partId = String(props.partID), key = `${messageId}:${partId}`
        const existing = pending.get(key)
        const message = useVelosStore.getState().turns[conversationId]?.messages[messageId]
        const part = existing?.part ?? message?.parts.find(p => p.id === partId)
        if (!part) return // REST reconciliation recovers a delta whose base event was lost.
        const current = part.text ?? ''
        pending.set(key, {
          messageId, role: existing?.role ?? message?.role ?? roles.get(messageId) ?? 'assistant',
          part: { ...part, text: current + props.delta.slice(0, Math.max(0, VELOS_TEXT_PREVIEW - current.length)), preview: { ...part.preview, textChars: (part.preview?.textChars ?? current.length) + (Number(props.deltaChars) || props.delta.length) } },
        })
        schedule()
        return
      }
      if (event.type === 'session.idle' || event.type === 'session.error' || event.type?.startsWith('permission.') || event.type === 'session.status') flush()
      control(event)
    },
    dispose(): void { disposed = true; clearTimeout(timer); timer = undefined; pending.clear(); roles.clear() },
    pendingParts: () => pending.size,
  }
}

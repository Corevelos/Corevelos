import { isVelosInterruption } from '@corevelos/contract'
import { useVelosStore, type VelosPart } from './store'

/** Event handling is independent of React and can be exercised with real SSE frames. */
export function velosEventHandler(conversationId: string, refresh: () => void) {
  const roles = new Map<string, string>()
  return (event: { type?: string; properties?: Record<string, unknown> }): void => {
    const store = useVelosStore.getState()
    const props = event.properties ?? {}
    switch (event.type) {
      case 'message.part.updated': {
        const part = (props.part ?? props) as VelosPart & { messageID?: string }
        if (part.messageID) store.applyPart(conversationId, part.messageID, roles.get(part.messageID) ?? 'assistant', part)
        break
      }
      case 'message.part.delta': {
        const turn = store.turns[conversationId]
        const message = turn?.messages[String(props.messageID)]
        const part = message?.parts.find(p => p.id === props.partID)
        if (part !== undefined && typeof props.delta === 'string' && typeof props.field === 'string') {
          store.applyPart(conversationId, message!.id, message!.role, { ...part, [props.field]: String(part[props.field] ?? '') + props.delta })
        }
        break
      }
      case 'message.updated': {
        const info = (props.info ?? props) as { id?: string; parentID?: string; role?: string; error?: unknown }
        if (typeof info.id === 'string' && typeof info.role === 'string') {
          roles.set(info.id, info.role)
          if (roles.size > 128) roles.delete(roles.keys().next().value!)
          store.setMessageRole(conversationId, info.id, info.role)
        }
        if (info.error != null) {
          const turn = store.turns[conversationId]
          // The stream spans many requests. Only a correlated assistant may
          // settle this one; REST resolves errors arriving before admission.
          if (turn?.accepted && info.role === 'assistant' && info.parentID === turn.messageId && !turn.baselineIds.includes(info.id ?? '')) {
            if (isVelosInterruption(info.error)) store.cancelTurn(conversationId)
            else store.setError(conversationId, 'The agent could not complete this request. Check your model configuration, provider credentials, and account access.')
          }
          refresh()
        }
        break
      }
      case 'permission.updated':
      case 'permission.asked':
        if (typeof props.id === 'string') store.setPermission(conversationId, { id: props.id, title: typeof props.title === 'string' ? props.title : undefined })
        break
      case 'permission.replied': store.setPermission(conversationId, null); break
      case 'session.error':
        // Session-wide errors have no request identity and can arrive after
        // Stop or during the next send. Verify the assistant in saved history.
        refresh()
        break
      case 'session.idle':
        // These events have no request ID. Verify the current assistant's
        // completion in REST before ending a newly admitted async prompt.
        refresh()
        break
      case 'session.status': {
        const status = props.status as { type?: string } | undefined
        if (status?.type === 'idle') refresh()
        break
      }
    }
  }
}

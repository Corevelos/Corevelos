import { Spinner } from '../../components/ui/spinner'

/** A neutral wait avoids flashing a fabricated conversation before saved work. */
export function ConversationRestoring() {
  return <div className="flex h-full items-center justify-center text-text-faint" aria-busy="true">
    <Spinner label="Loading conversation" className="motion-reduce:animate-none" />
  </div>
}

export function velosRestorationState(options: {
  hasTranscript: boolean
  fetchedAfterMount: boolean
  failed: boolean
  conversationState: string | undefined
  runtimeStatus: string | undefined
  pendingRequest?: boolean
}) {
  const runtimeBusy = options.conversationState === 'active' && (options.runtimeStatus === 'busy' || options.runtimeStatus === 'retry')
  const checking = !options.fetchedAfterMount || options.failed
    || options.conversationState === 'starting'
    || (options.conversationState === 'active' && options.runtimeStatus === 'idle' && options.pendingRequest === true)
    || (options.conversationState === 'active' && !['idle', 'busy', 'retry'].includes(options.runtimeStatus ?? ''))
  return { loading: !options.hasTranscript && !options.failed, checking, runtimeBusy }
}

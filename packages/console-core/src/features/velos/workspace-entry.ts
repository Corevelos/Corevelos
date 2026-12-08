import type { VelosConversation, VelosWorkspaceEntryResponse } from '@corevelos/contract'

export interface EntryBinding { scope: string; conversationId: string | null }
export type WorkspaceEntryState =
  | { binding: EntryBinding; status: 'loading' }
  | { binding: EntryBinding; status: 'ready'; conversation: VelosConversation; created: boolean }
  | { binding: EntryBinding; status: 'error'; message: string }

/** One request/generation per mounted workspace. No timers, browser storage,
 * transcript bodies or unbounded account caches. Server commits are idempotent. */
export function createWorkspaceEntryController(client: {
  resolveVelosWorkspace: (signal: AbortSignal) => Promise<VelosWorkspaceEntryResponse>
  selectVelosWorkspaceConversation: (id: string, signal: AbortSignal) => Promise<VelosConversation>
}) {
  let generation = 0
  let pending: AbortController | undefined
  const cancel = () => { generation++; pending?.abort(); pending = undefined }
  return {
    cancel,
    open(binding: EntryBinding, report: (state: WorkspaceEntryState, signal: AbortSignal) => void) {
      cancel()
      const current = generation
      const controller = new AbortController()
      pending = controller
      report({ binding, status: 'loading' }, controller.signal)
      void (async () => {
        try {
          const result = binding.conversationId === null ? await client.resolveVelosWorkspace(controller.signal)
            : { conversation: await client.selectVelosWorkspaceConversation(binding.conversationId, controller.signal), created: false }
          if (binding.conversationId !== null && result.conversation.id !== binding.conversationId) throw new Error('The workspace returned a different conversation. Please try again.')
          if (controller.signal.aborted || current !== generation) return
          report({ binding, status: 'ready', ...result }, controller.signal)
        } catch (error) {
          if (controller.signal.aborted || current !== generation) return
          report({ binding, status: 'error', message: error instanceof Error ? error.message : 'Could not open your workspace. Please try again.' }, controller.signal)
        }
      })()
      return () => { if (current === generation) cancel() }
    },
  }
}

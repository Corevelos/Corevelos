import type { CreateConversationBody, UpdateConversationBody, VelosConversation, VelosProviderInfo } from '@corevelos/contract'

export const HISTORY_PAGE_SIZE = 40
export type HistoryGroup = 'Today' | 'Yesterday' | 'Previous 7 days' | 'Older'

// Compare local calendar days, rather than 24-hour intervals across DST changes.
function calendarDay(value: number): number {
  const date = new Date(value)
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
}

export function historyGroup(at: string, now = Date.now()): HistoryGroup {
  const days = calendarDay(now) - calendarDay(Date.parse(at))
  return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : days <= 7 ? 'Previous 7 days' : 'Older'
}

/** Metadata only; never load message bodies to search or display the picker. */
export function conversationHistoryPage(conversations: readonly VelosConversation[], search: string, requestedPage: number, now = Date.now()) {
  const needle = search.trim().toLocaleLowerCase()
  const matches = conversations.filter(conversation => !needle || [conversation.title, conversation.providerId, conversation.modelId].some(value => value?.toLocaleLowerCase().includes(needle)))
    .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) || a.id.localeCompare(b.id))
  const total = matches.length
  const pages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE))
  const page = Math.max(0, Math.min(Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 0, pages - 1))
  const groups: Array<{ label: HistoryGroup; conversations: VelosConversation[] }> = []
  for (const conversation of matches.slice(page * HISTORY_PAGE_SIZE, (page + 1) * HISTORY_PAGE_SIZE)) {
    const label = historyGroup(conversation.lastActivityAt, now)
    let group = groups.at(-1)
    if (group?.label !== label) { group = { label, conversations: [] }; groups.push(group) }
    group.conversations.push(conversation)
  }
  return { groups, page, pages, total, first: total === 0 ? 0 : page * HISTORY_PAGE_SIZE + 1, last: Math.min(total, (page + 1) * HISTORY_PAGE_SIZE) }
}

export interface AgentConfiguration {
  providerId: string
  modelId: string
  credentialId?: string | null
}

export function agentConfiguration(conversation: VelosConversation): AgentConfiguration {
  return {
    providerId: conversation.providerId ?? '',
    modelId: conversation.modelId ?? '',
    ...(conversation.credentialId !== undefined ? { credentialId: conversation.credentialId } : {}),
  }
}

export function isVelosModelAvailable(
  conversation: Pick<VelosConversation, 'providerId' | 'modelId' | 'credentialId'>,
  providers: readonly VelosProviderInfo[] | undefined,
): boolean {
  if (!conversation.providerId || !conversation.modelId || !providers || providers.length === 0) {
    return false
  }
  return providers.some(
    (provider) =>
      provider.providerId === conversation.providerId &&
      (conversation.credentialId == null || provider.credentialId === conversation.credentialId) &&
      provider.models.some((model) => model.id === conversation.modelId),
  )
}

export function agentConfigurationPatch(
  draft: AgentConfiguration,
  providers: readonly VelosProviderInfo[],
): UpdateConversationBody {
  const providerId = draft.providerId.trim()
  const modelId = draft.modelId.trim()
  const matched = providers.find(
    (provider) =>
      provider.providerId === providerId &&
      (draft.credentialId == null || provider.credentialId === draft.credentialId) &&
      provider.models.some((model) => model.id === modelId),
  )
  if (!matched) throw new Error('Choose an available model.')
  const patch: UpdateConversationBody = { providerId: matched.providerId, modelId }
  if (matched.credentialId !== undefined) {
    patch.credentialId = matched.credentialId
  } else if (draft.credentialId === null) {
    patch.credentialId = null
  }
  return patch
}

export function newConversationDefaults(): CreateConversationBody {
  // The API owns the deployment default; never inherit another chat's selection.
  return {}
}

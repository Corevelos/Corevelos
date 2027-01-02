/**
 * Coding-agent REST data layer for the console.
 *
 * The in-sandbox agent runtime is exposed through the control plane's sandbox
 * routes; this module owns the request bodies and TanStack Query cache keys used
 * by the Agents page and stream hook. Session scope is included in every query
 * key so switching workspaces can never read another tenant's cached data.
 */
import {
  AgentCapabilitiesSchema,
  AgentConversationListSchema,
  AgentConversationSchema,
  AgentEventsResponseSchema,
  AgentInterruptResponseSchema,
  AgentPromptSchema,
  AgentSteerResponseSchema,
  type AgentEventsQuery,
  type AgentEventsResponse,
  type AgentInterruptBody,
  type AgentPrompt,
  type AgentPromptBody,
  type AgentSteerBody,
} from '@corevelos/contract'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { apiRequest } from '../../lib/api/client'
import { useConsoleSessionStore } from '../../runtime/session-bridge'

const SANDBOXES = '/sandboxes'

function agentPath(sandboxId: string, suffix = ''): string {
  return `${SANDBOXES}/${encodeURIComponent(sandboxId)}/agent${suffix}`
}

export function newAgentIdempotencyKey(): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `console-agent-${uuid}`
}

function useViewerScope() {
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  return { userId, organizationId, role }
}

export const agentKeys = {
  all: ['agents'] as const,
  capabilities: (sandboxId: string) => ['agents', 'capabilities', sandboxId] as const,
  conversations: (sandboxId: string) => ['agents', 'conversations', sandboxId] as const,
  conversation: (sandboxId: string, conversationId: string) =>
    ['agents', 'conversation', sandboxId, conversationId] as const,
  prompt: (sandboxId: string, promptId: string) =>
    ['agents', 'prompt', sandboxId, promptId] as const,
  events: (sandboxId: string, query: Record<string, unknown>) =>
    ['agents', 'events', sandboxId, query] as const,
}

// ── Requests ────────────────────────────────────────────────────────────────

export const getAgentCapabilities = (sandboxId: string, signal?: AbortSignal) =>
  apiRequest(AgentCapabilitiesSchema, { path: agentPath(sandboxId), signal })

export const listAgentConversations = (sandboxId: string, signal?: AbortSignal) =>
  apiRequest(AgentConversationListSchema, {
    path: agentPath(sandboxId, '/conversations'),
    signal,
  })

export const getAgentConversation = (
  sandboxId: string,
  conversationId: string,
  signal?: AbortSignal,
) =>
  apiRequest(AgentConversationSchema, {
    path: agentPath(sandboxId, `/conversations/${encodeURIComponent(conversationId)}`),
    signal,
  })

export const promptAgent = (
  sandboxId: string,
  body: AgentPromptBody,
  idempotencyKey?: string,
) =>
  apiRequest(AgentPromptSchema, {
    method: 'POST',
    path: agentPath(sandboxId, '/prompts'),
    body,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  })

export const getAgentPrompt = (sandboxId: string, promptId: string, signal?: AbortSignal) =>
  apiRequest(AgentPromptSchema, {
    path: agentPath(sandboxId, `/prompts/${encodeURIComponent(promptId)}`),
    signal,
  })

export const getAgentEvents = (
  sandboxId: string,
  query: Partial<AgentEventsQuery> = {},
  signal?: AbortSignal,
) =>
  apiRequest(AgentEventsResponseSchema, {
    path: agentPath(sandboxId, '/events'),
    query: {
      conversationId: query.conversationId,
      promptId: query.promptId,
      after: query.after,
      limit: query.limit,
      waitMs: query.waitMs,
    },
    signal,
  })

export const steerAgent = (sandboxId: string, body: AgentSteerBody, signal?: AbortSignal) =>
  apiRequest(AgentSteerResponseSchema, {
    method: 'POST',
    path: agentPath(sandboxId, '/steer'),
    body,
    signal,
  })

export const interruptAgent = (
  sandboxId: string,
  body: AgentInterruptBody = {},
  signal?: AbortSignal,
) =>
  apiRequest(AgentInterruptResponseSchema, {
    method: 'POST',
    path: agentPath(sandboxId, '/interrupt'),
    body,
    signal,
  })

// ── Queries ─────────────────────────────────────────────────────────────────

export function useAgentCapabilities(sandboxId: string | null, enabled = true) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...agentKeys.capabilities(sandboxId ?? ''), viewer],
    queryFn: ({ signal }) => getAgentCapabilities(sandboxId!, signal),
    enabled: enabled && sandboxId !== null && sandboxId.length > 0,
    staleTime: 30_000,
    retry: 1,
  })
}

export function useAgentConversations(sandboxId: string | null, enabled = true) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...agentKeys.conversations(sandboxId ?? ''), viewer],
    queryFn: ({ signal }) => listAgentConversations(sandboxId!, signal),
    enabled: enabled && sandboxId !== null && sandboxId.length > 0,
    staleTime: 2_000,
    refetchInterval: (query) => {
      const conversations = query.state.data?.conversations ?? []
      return conversations.some((conversation) => conversation.status === 'running') ? 3_000 : 6_000
    },
  })
}

export function useAgentConversation(
  sandboxId: string | null,
  conversationId: string | null,
  enabled = true,
) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...agentKeys.conversation(sandboxId ?? '', conversationId ?? ''), viewer],
    queryFn: ({ signal }) => getAgentConversation(sandboxId!, conversationId!, signal),
    enabled: enabled && sandboxId !== null && conversationId !== null,
    staleTime: 3_000,
    refetchInterval: 5_000,
  })
}

export function useAgentPromptStatus(
  sandboxId: string | null,
  promptId: string | null,
  enabled = true,
) {
  const viewer = useViewerScope()
  return useQuery({
    queryKey: [...agentKeys.prompt(sandboxId ?? '', promptId ?? ''), viewer],
    queryFn: ({ signal }) => getAgentPrompt(sandboxId!, promptId!, signal),
    enabled: enabled && sandboxId !== null && promptId !== null,
    staleTime: 1_000,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'queued' || status === 'running' ? 1_500 : false
    },
  })
}

// ── Mutations ───────────────────────────────────────────────────────────────

export interface PromptAgentVariables {
  sandboxId: string
  body: AgentPromptBody
}

export function usePromptAgent() {
  const queryClient = useQueryClient()
  return useMutation<AgentPrompt, unknown, PromptAgentVariables>({
    mutationFn: ({ sandboxId, body }) => {
      const idempotencyKey = body.idempotencyKey ?? newAgentIdempotencyKey()
      return promptAgent(sandboxId, { ...body, idempotencyKey }, idempotencyKey)
    },
    onSuccess: (_prompt, variables) => {
      void queryClient.invalidateQueries({
        queryKey: agentKeys.conversations(variables.sandboxId),
      })
    },
  })
}

export interface SteerAgentVariables {
  sandboxId: string
  body: AgentSteerBody
}

export function useSteerAgent() {
  const queryClient = useQueryClient()
  return useMutation({ mutationFn: ({ sandboxId, body }: SteerAgentVariables) => steerAgent(sandboxId, body), onSuccess: (_result, variables) => {
    void queryClient.invalidateQueries({ queryKey: agentKeys.conversations(variables.sandboxId) })
  } })
}

export interface InterruptAgentVariables {
  sandboxId: string
  body?: AgentInterruptBody
}

export function useInterruptAgent() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ sandboxId, body }: InterruptAgentVariables) => interruptAgent(sandboxId, body ?? {}),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.conversations(variables.sandboxId) })
    },
  })
}

export type { AgentEventsResponse }

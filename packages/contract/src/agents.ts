/**
 * `agents.ts` — the Corevelos in-sandbox Agent Runtime contract.
 *
 * A sandbox can run a small, harness-agnostic agent server (`corevelos-agent`)
 * that drives a coding-agent CLI (Claude Code, Codex CLI, OpenCode, Pi) inside the
 * sandbox. The control plane installs the runtime on demand and exposes it
 * behind the normal authenticated sandbox API, so callers never talk to a
 * guest port directly.
 *
 * The shapes mirror the industry-standard "one sandbox per agent" control
 * surface: prompting, structured event streaming, conversations that survive
 * pause/resume and forks, steering, and interruption.
 */
import { z } from 'zod'

import { IsoTimestampSchema, SandboxIdParamsSchema } from './primitives.js'

export const AGENT_HARNESSES = ['claude', 'codex', 'opencode', 'pi'] as const
export const AgentHarnessSchema = z.enum(AGENT_HARNESSES)
export type AgentHarness = z.infer<typeof AgentHarnessSchema>

export const AgentPromptStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
])
export type AgentPromptStatus = z.infer<typeof AgentPromptStatusSchema>

export const AgentEventTypeSchema = z.enum([
  'prompt',
  'session',
  'text',
  'tool_start',
  'tool_result',
  'error',
  'turn_end',
])
export type AgentEventType = z.infer<typeof AgentEventTypeSchema>

export const AgentHarnessCapabilitySchema = z.object({
  id: AgentHarnessSchema,
  available: z.boolean(),
  version: z.string().nullable(),
})
export type AgentHarnessCapability = z.infer<typeof AgentHarnessCapabilitySchema>

/** Response of `GET /api/v1/sandboxes/{id}/agent` (capabilities of the runtime). */
export const AgentCapabilitiesSchema = z.object({
  application: z.literal('corevelos-agent'),
  protocolVersion: z.literal(1),
  instanceId: z.string(),
  port: z.number().int().min(1).max(65535),
  harnesses: z.array(AgentHarnessCapabilitySchema),
  maxParallelConversations: z.number().int().positive(),
  activeRuns: z.number().int().nonnegative(),
})
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>

export const AgentConversationSchema = z.object({
  id: z.string(),
  harness: AgentHarnessSchema,
  model: z.string().nullable(),
  status: z.enum(['idle', 'running']),
  title: z.string().nullable(),
  promptCount: z.number().int().nonnegative(),
  lastPromptPreview: z.string().nullable(),
  sessionId: z.string().nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
})
export type AgentConversation = z.infer<typeof AgentConversationSchema>

export const AgentConversationListSchema = z.object({
  conversations: z.array(AgentConversationSchema),
  activeRuns: z.number().int().nonnegative(),
  maxParallelConversations: z.number().int().positive(),
})
export type AgentConversationList = z.infer<typeof AgentConversationListSchema>

export const AgentPromptSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  status: AgentPromptStatusSchema,
  harness: AgentHarnessSchema,
  model: z.string().nullable(),
  createdAt: IsoTimestampSchema,
  startedAt: IsoTimestampSchema.nullable(),
  finishedAt: IsoTimestampSchema.nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  exitCode: z.number().int().nullable(),
})
export type AgentPrompt = z.infer<typeof AgentPromptSchema>

export const AgentPromptBodySchema = z
  .object({
    prompt: z.string().trim().min(1).max(200_000),
    harness: AgentHarnessSchema.optional(),
    model: z.string().min(1).max(200).optional(),
    /** Continue an existing conversation; mutually exclusive with `newConversation: true`. */
    conversationId: z.string().min(1).max(100).optional(),
    newConversation: z.boolean().optional(),
    cwd: z.string().min(1).max(1000).optional(),
    /** Environment for the harness process only. Never stored in events or responses. */
    env: z.record(z.string().min(1).max(200), z.string().max(8192)).optional(),
    timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    /**
     * Which account-level credential profile supplies provider keys and
     * subscription logins for this turn. Omit for the caller's default profile;
     * pass "none" to disable profile injection and rely on `env` only.
     */
    credentialProfile: z.string().min(1).max(100).optional(),
    /** Retry-safe client key: the same key returns the original prompt ack. */
    idempotencyKey: z.string().min(8).max(200).optional(),
  })
  .strict()
export type AgentPromptBody = z.infer<typeof AgentPromptBodySchema>

export const AgentToolSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  isError: z.boolean().optional(),
})
export type AgentTool = z.infer<typeof AgentToolSchema>

export const AgentEventSchema = z.object({
  cursor: z.number().int().nonnegative(),
  type: AgentEventTypeSchema,
  conversationId: z.string(),
  promptId: z.string(),
  at: IsoTimestampSchema,
  text: z.string().optional(),
  tool: AgentToolSchema.optional(),
  status: AgentPromptStatusSchema.optional(),
  sessionId: z.string().optional(),
  error: z.string().optional(),
  summary: z.string().optional(),
  exitCode: z.number().int().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
})
export type AgentEvent = z.infer<typeof AgentEventSchema>

export const AgentActivePromptSchema = z.object({
  promptId: z.string(),
  conversationId: z.string(),
  status: AgentPromptStatusSchema,
})
export type AgentActivePrompt = z.infer<typeof AgentActivePromptSchema>

export const AgentEventsResponseSchema = z.object({
  events: z.array(AgentEventSchema),
  nextCursor: z.number().int().min(-1),
  hasMore: z.boolean(),
  active: AgentActivePromptSchema.nullable(),
})
export type AgentEventsResponse = z.infer<typeof AgentEventsResponseSchema>

export const AgentEventsQuerySchema = z
  .object({
    conversationId: z.string().min(1).max(100).optional(),
    promptId: z.string().min(1).max(100).optional(),
    after: z.coerce.number().int().min(-1).default(-1),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    /** Long-poll budget in milliseconds; 0 returns immediately. */
    waitMs: z.coerce.number().int().min(0).max(30_000).default(0),
  })
  .strict()
export type AgentEventsQuery = z.infer<typeof AgentEventsQuerySchema>

export const AgentSteerBodySchema = z
  .object({
    conversationId: z.string().min(1).max(100),
    prompt: z.string().trim().min(1).max(200_000),
    /** Credential profile for the new turn; omitted uses the default profile, "none" disables. */
    credentialProfile: z.string().min(1).max(100).optional(),
  })
  .strict()
export type AgentSteerBody = z.infer<typeof AgentSteerBodySchema>

export const AgentSteerResponseSchema = z.object({
  conversationId: z.string(),
  interruptedPromptId: z.string().nullable(),
  prompt: AgentPromptSchema,
})
export type AgentSteerResponse = z.infer<typeof AgentSteerResponseSchema>

export const AgentInterruptBodySchema = z
  .object({
    conversationId: z.string().min(1).max(100).optional(),
  })
  .strict()
export type AgentInterruptBody = z.infer<typeof AgentInterruptBodySchema>

export const AgentInterruptResponseSchema = z.object({
  interrupted: z.array(z.string()),
})
export type AgentInterruptResponse = z.infer<typeof AgentInterruptResponseSchema>

export const AgentPromptParamsSchema = SandboxIdParamsSchema.extend({
  promptId: z.string().min(1).max(100),
})
export const AgentConversationParamsSchema = SandboxIdParamsSchema.extend({
  conversationId: z.string().min(1).max(100),
})

/** A login/auth file injected into a sandbox before a harness turn (e.g. Codex auth.json). */
export const AgentLoginFileSchema = z.object({
  path: z.string().min(1).max(1000).regex(/^(~\/|\/)/, 'path must be absolute or start with ~/'),
  content: z.string().max(131_072),
})
export type AgentLoginFile = z.infer<typeof AgentLoginFileSchema>

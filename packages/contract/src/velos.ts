/**
 * `velos.ts` — Velos AI: the platform's agent-chat feature.
 *
 * A **conversation** is a chat with the master coding agent. Its backend is a
 * headless `opencode` server running inside a per-conversation Cube sandbox; the
 * control plane proxies to it and streams its events back. The sandbox is lazy:
 * nothing boots until the first message, and an idle conversation is paused and
 * then stopped by a reaper, with the agent's message history mirrored here so it
 * survives teardown.
 *
 * Timestamps are ISO strings on the wire (the stores keep epoch-ms, like every
 * other store), matching `projects.ts`/`schedules.ts`.
 */
import { z } from 'zod'

import { IsoTimestampSchema } from './primitives.js'
import { ProjectIdSchema } from './projects.js'

// ── Ids ───────────────────────────────────────────────────────────────────
// Server-minted, opaque. Callers pass them back verbatim; they never build one.

export const VelosConversationIdSchema = z
  .string()
  .regex(/^vconv_[A-Za-z0-9]+$/, 'must be a conversation id')
export const VelosCredentialIdSchema = z
  .string()
  .regex(/^vcred_[A-Za-z0-9]+$/, 'must be a credential id')
export const VelosProviderIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'must be a lowercase provider id')
export const VELOS_BYOC_PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'openai-compatible',
] as const
export const VelosByocProviderIdSchema = z.enum(VELOS_BYOC_PROVIDERS)
export type VelosByocProviderId = z.infer<typeof VelosByocProviderIdSchema>

export const ConversationIdParamsSchema = z.object({ conversationId: VelosConversationIdSchema })
export const CredentialIdParamsSchema = z.object({ credentialId: VelosCredentialIdSchema })
export const PermissionIdParamsSchema = z.object({
  conversationId: VelosConversationIdSchema,
  permissionId: z.string().min(1).max(200),
})

// ── Lifecycle ───────────────────────────────────────────────────────────────
//
// draft    created, no sandbox yet
// starting exclusive startup/resume in progress; no session is ready yet
// active   sandbox running + opencode healthy + a live session
// paused   sandbox frozen (opencode's memory preserved), resumes cheaply
// stopped  sandbox killed, history mirrored here; a new message starts fresh
// error    a lifecycle step threw; not terminal — the next message retries

export const VelosConversationStateSchema = z.enum([
  'draft',
  'starting',
  'active',
  'paused',
  'stopped',
  'error',
])
export type VelosConversationState = z.infer<typeof VelosConversationStateSchema>

/** How opencode names a model: a provider plus a model within it. */
export const VelosModelRefSchema = z
  .object({
    providerId: z.string().min(1).max(100),
    modelId: z.string().min(1).max(200),
    credentialId: VelosCredentialIdSchema.nullable().optional(),
  })
  .strict()
export type VelosModelRef = z.infer<typeof VelosModelRefSchema>

// ── Conversation ──────────────────────────────────────────────────────────

/**
 * A conversation as it is read back. Carries no secret: not the inference credential, not
 * the sandbox traffic token, not the per-sandbox opencode password — all three
 * stay inside the control plane.
 */
export const VelosConversationSchema = z.object({
  id: VelosConversationIdSchema,
  title: z.string(),
  state: VelosConversationStateSchema,
  /** The selected provider/model; null until one is chosen. */
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  credentialId: VelosCredentialIdSchema.nullable().optional(),
  projectId: ProjectIdSchema.nullable(),
  /** The live sandbox, when one is running (active/paused). */
  sandboxId: z.string().nullable(),
  /** Set only in `error`: the message of the step that failed. */
  lastError: z.string().nullable(),
  lastActivityAt: IsoTimestampSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
})
export type VelosConversation = z.infer<typeof VelosConversationSchema>

/** Default for new Velos conversations; deployments may override it server-side. */
export const DEFAULT_VELOS_MODEL_ID = 'muse-ember-1.1'

export const CreateConversationBodySchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    providerId: VelosProviderIdSchema.optional(),
    modelId: z.string().min(1).max(200).optional(),
    credentialId: VelosCredentialIdSchema.nullable().optional(),
    projectId: ProjectIdSchema.optional(),
  })
  .strict()
export type CreateConversationBody = z.infer<typeof CreateConversationBodySchema>

export const UpdateConversationBodySchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    // `null` clears the field, a string sets it, absent leaves it untouched —
    // so selecting a provider can null out the now-stale model in one PATCH.
    providerId: VelosProviderIdSchema.nullable().optional(),
    modelId: z.string().min(1).max(200).nullable().optional(),
    credentialId: VelosCredentialIdSchema.nullable().optional(),
  })
  .strict()
export type UpdateConversationBody = z.infer<typeof UpdateConversationBodySchema>

export const ListConversationsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    beforeCreatedAt: z.coerce.number().int().positive().optional(),
  })
  .strict()
export type ListConversationsQuery = z.infer<typeof ListConversationsQuerySchema>

export const ListConversationsResponseSchema = z.object({
  conversations: z.array(VelosConversationSchema),
  nextCursor: z.number().int().positive().nullable().optional(),
})
export type ListConversationsResponse = z.infer<typeof ListConversationsResponseSchema>

/** Navigation only. Restoring a chat never starts/resumes its sandbox. */
export const VelosWorkspaceSelectionBodySchema = z.object({ conversationId: VelosConversationIdSchema }).strict()
export const VelosWorkspaceEntryResponseSchema = z.object({ conversation: VelosConversationSchema, created: z.boolean() })
export type VelosWorkspaceEntryResponse = z.infer<typeof VelosWorkspaceEntryResponseSchema>

// ── Messages ────────────────────────────────────────────────────────────────

/**
 * Send a prompt. `model` overrides the conversation's default for this one
 * message. The reply does not come back on this response — it streams over
 * `GET /conversations/:id/events`; this returns once the prompt is accepted.
 */
export const SendMessageBodySchema = z
  .object({
    text: z.string().min(1).max(100_000),
    model: VelosModelRefSchema.optional(),
  })
  .strict()
export type SendMessageBody = z.infer<typeof SendMessageBodySchema>

export const SendMessageResponseSchema = z.object({
  conversationId: VelosConversationIdSchema,
  /** opencode's id for the user message just enqueued. */
  messageId: z.string(),
  /** The conversation's state after the send (`active`, or `error` on failure). */
  state: VelosConversationStateSchema,
})
export type SendMessageResponse = z.infer<typeof SendMessageResponseSchema>

/**
 * One mirrored opencode message. `info` and `parts` are opencode's own shapes,
 * stored and returned verbatim (`{info, parts}` with part types text / reasoning
 * / tool / step-start / step-finish / file) so a new part type survives without
 * a schema change — the mirror is a record, not a re-model.
 */
export const VelosMessageSchema = z.object({
  id: z.string(),
  conversationId: VelosConversationIdSchema,
  opencodeMessageId: z.string(),
  seq: z.number().int(),
  role: z.string(),
  info: z.unknown(),
  parts: z.array(z.unknown()),
  createdAt: IsoTimestampSchema,
  presentation: z.object({
    totalParts: z.number().int(), partOffset: z.number().int(), nextPartOffset: z.number().int().nullable(),
    /** The final answer follows the last reasoning/tool part, including on paged messages. */
    answerPartOffset: z.number().int().nonnegative().optional(),
    hasActivity: z.boolean().optional(),
  }).optional(),
})
export type VelosMessage = z.infer<typeof VelosMessageSchema>

/** Saved request boundaries; never infer completion from a text part alone. */
export const VelosTurnSummarySchema = z.object({
  requestMessageId: z.string().min(1).max(256),
  startedAt: z.number().finite().nonnegative().nullable(),
  completedAt: z.number().finite().nonnegative().nullable(),
  finalMessageId: z.string().max(256).nullable(),
  outcome: z.enum(['completed', 'failed', 'stopped']).nullable(),
  isLatest: z.boolean(),
})
export type VelosTurnSummary = z.infer<typeof VelosTurnSummarySchema>

export const VelosMessagePageQuerySchema = z.object({
  view: z.literal('compact').optional(),
  beforeSeq: z.coerce.number().int().positive().optional(),
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  requestMessageId: z.string().min(1).max(256).optional(),
}).strict()
  .refine(value => value.beforeSeq === undefined || value.afterSeq === undefined, 'Choose one cursor')
  .refine(value => value.view === 'compact' || (value.beforeSeq === undefined && value.afterSeq === undefined), 'Cursors require compact view')
  .refine(value => value.requestMessageId === undefined || value.view === 'compact', 'Request activity requires compact view')
export type VelosMessagePageQuery = z.infer<typeof VelosMessagePageQuerySchema>
export const VelosMessageParamsSchema = ConversationIdParamsSchema.extend({ messageId: z.string().min(1).max(256) })
export const VelosMessageContentQuerySchema = z.object({
  partOffset: z.coerce.number().int().nonnegative().default(0),
  partId: z.string().min(1).max(256).optional(),
  field: z.enum(['text', 'output']).optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
}).strict()
export const VelosContentWindowSchema = z.object({
  text: z.string(), offset: z.number().int(), totalChars: z.number().int(), nextOffset: z.number().int().nullable(),
  /** One UTF-16 unit of boundary context lets virtual readers avoid splitting emoji. */
  before: z.string().max(1).optional(), after: z.string().max(1).optional(),
})

export const ListVelosMessagesResponseSchema = z.object({
  messages: z.array(VelosMessageSchema),
  /** Prompt for a response window that starts mid-turn; shares the page's resource budget. */
  context: VelosMessageSchema.optional(),
  turns: z.array(VelosTurnSummarySchema).max(40).optional(),
  /** Fresh active-session observation for recovering missed events. Omitted when
   * no runtime is observed (startup/inactive history or saved history windows).
   * Unavailable means an active runtime could not be observed; history survives. */
  runtime: z.object({ status: z.enum(['idle', 'busy', 'retry', 'unavailable']) }).optional(),
  page: z.object({ olderThan: z.number().int().nullable(), newerThan: z.number().int().nullable() }).optional(),
})
export type ListVelosMessagesResponse = z.infer<typeof ListVelosMessagesResponseSchema>

/** Fresh runtime evidence, independent of the transcript and browser animations. */
export const VelosWorkStatusSchema = z.object({
  state: z.enum(['idle', 'starting', 'working', 'retrying', 'waiting_permission', 'waiting_input', 'quiet', 'checking', 'interrupted', 'failed', 'unavailable', 'paused', 'stopped']),
  reason: z.enum(['ready', 'startup', 'startup_delayed', 'generating', 'tool', 'retry', 'approval', 'input', 'no_progress', 'finishing', 'incomplete', 'runtime_missing', 'runtime_auth', 'error', 'network', 'changed', 'inactive']),
  observedAt: IsoTimestampSchema,
  validForMs: z.number().int().positive().max(30_000),
  lastProgressAt: IsoTimestampSchema.nullable(),
  requestMessageId: z.string().max(256).nullable(),
  tool: z.string().max(64).optional(),
  retry: z.object({ attempt: z.number().int().nonnegative(), nextAt: IsoTimestampSchema.nullable() }).optional(),
  permission: z.object({ id: z.string().max(256), title: z.string().max(256) }).optional(),
  question: z.object({ id: z.string().max(256), prompt: z.string().max(600) }).optional(),
})
export type VelosWorkStatus = z.infer<typeof VelosWorkStatusSchema>

/** Answer an agent permission request (opencode asks before some tools run). */
export const PermissionResponseBodySchema = z
  .object({
    response: z.enum(['once', 'always', 'reject']),
  })
  .strict()
export type PermissionResponseBody = z.infer<typeof PermissionResponseBodySchema>

// ── Workspace file proxy (read-only view of the agent's working tree) ────────

export const VELOS_FILE_PAGE_SIZE = 100
export const VELOS_FILE_PREVIEW_BYTES = 256 * 1024
export const VELOS_FILE_MAX_OFFSET = 10_000
export const VelosWorkspacePathSchema = z.string().min(1).max(4096).refine(path =>
  path === '.' || (!path.startsWith('/') && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')),
  'Use a relative workspace path without traversal or control characters',
)

export const VelosFileNodeSchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'directory', 'symlink', 'other']),
})
export type VelosFileNode = z.infer<typeof VelosFileNodeSchema>

export const VelosFileListResponseSchema = z.object({
  files: z.array(VelosFileNodeSchema),
  page: z.object({ offset: z.number().int().nonnegative(), nextOffset: z.number().int().nullable(), totalEntries: z.number().int().nonnegative() }).optional(),
})
export type VelosFileListResponse = z.infer<typeof VelosFileListResponseSchema>

export const VelosFileContentQuerySchema = z.object({ path: z.string().min(1).max(4096), view: z.literal('preview').optional() })
export type VelosFileContentQuery = z.infer<typeof VelosFileContentQuerySchema>

export const VelosFileContentResponseSchema = z.object({
  path: z.string(),
  content: z.string(),
  kind: z.enum(['text', 'binary', 'too_large', 'unsupported']).optional(),
  bytes: z.number().int().nonnegative().optional(),
})
export type VelosFileContentResponse = z.infer<typeof VelosFileContentResponseSchema>

/** Browser-only projections keep legacy file endpoints compatible. */
export const VelosWorkspaceFileListSchema = VelosFileListResponseSchema.extend({
  files: z.array(VelosFileNodeSchema.extend({ name: z.string().max(4096), path: VelosWorkspacePathSchema })).max(VELOS_FILE_PAGE_SIZE),
  page: z.object({ offset: z.number().int().min(0).max(VELOS_FILE_MAX_OFFSET), nextOffset: z.number().int().min(0).max(VELOS_FILE_MAX_OFFSET).nullable(), totalEntries: z.number().int().min(0).max(10_000) }),
})
export const VelosFilePreviewSchema = VelosFileContentResponseSchema.extend({
  path: VelosWorkspacePathSchema, content: z.string().max(VELOS_FILE_PREVIEW_BYTES),
  kind: z.enum(['text', 'binary', 'too_large', 'unsupported']), bytes: z.number().int().nonnegative(),
})

// ── BYOC Provider Credentials ───────────────────────────────────────────────

export const CreateVelosCredentialBodySchema = z
  .object({
    providerId: VelosByocProviderIdSchema,
    label: z.string().trim().min(1).max(100),
    apiKey: z.string().max(4096).default(''),
    baseUrl: z
      .string()
      .trim()
      .url()
      .max(1024)
      .refine((value) => /^https?:\/\//i.test(value), 'baseUrl must use http:// or https://')
      .nullable()
      .optional(),
    defaultModel: z.string().trim().min(1).max(200).nullable().optional(),
    projectId: ProjectIdSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.providerId !== 'openai-compatible' && value.apiKey.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'API key is required for this provider.',
      })
    }
    if (value.providerId === 'openai-compatible' && (!value.baseUrl || value.baseUrl.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseUrl'],
        message: 'A base URL (e.g. http://127.0.0.1:11434/v1) is required for OpenAI-compatible providers.',
      })
    }
  })
export type CreateVelosCredentialBody = z.infer<typeof CreateVelosCredentialBodySchema>

export const VelosCredentialInfoSchema = z.object({
  id: VelosCredentialIdSchema,
  providerId: z.string(),
  label: z.string(),
  baseUrl: z.string().nullable(),
  defaultModel: z.string().nullable().optional(),
  projectId: ProjectIdSchema.nullable(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  lastUsedAt: IsoTimestampSchema.nullable(),
})
export type VelosCredentialInfo = z.infer<typeof VelosCredentialInfoSchema>

export const ListVelosCredentialsResponseSchema = z.object({
  credentials: z.array(VelosCredentialInfoSchema),
})
export type ListVelosCredentialsResponse = z.infer<typeof ListVelosCredentialsResponseSchema>

export const DeleteVelosCredentialResponseSchema = z.object({
  status: z.literal('deleted'),
  credentialId: VelosCredentialIdSchema,
})
export type DeleteVelosCredentialResponse = z.infer<typeof DeleteVelosCredentialResponseSchema>

// ── Provider catalog ─────────────────────────────────────────────────────────

export const VelosModelPricingSchema = z.object({
  input_usd_per_million: z.string(),
  output_usd_per_million: z.string(),
  cache_read_usd_per_million: z.string(),
  cache_write_usd_per_million: z.string(),
  version: z.number().int(),
})

export const VelosModelInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  pricing: VelosModelPricingSchema.optional(),
})
export type VelosModelInfo = z.infer<typeof VelosModelInfoSchema>

export const VelosProviderInfoSchema = z.object({
  providerId: z.string(),
  name: z.string(),
  credentialId: VelosCredentialIdSchema.optional(),
  baseUrl: z.string().nullable().optional(),
  models: z.array(VelosModelInfoSchema),
})
export type VelosProviderInfo = z.infer<typeof VelosProviderInfoSchema>

export const VelosProvidersResponseSchema = z.object({
  providers: z.array(VelosProviderInfoSchema),
})
export type VelosProvidersResponse = z.infer<typeof VelosProvidersResponseSchema>

/** A bare "we did it" for 202/stop-style acks that return no body of their own. */
export const VelosAcceptedResponseSchema = z.object({ accepted: z.literal(true) })
export type VelosAcceptedResponse = z.infer<typeof VelosAcceptedResponseSchema>

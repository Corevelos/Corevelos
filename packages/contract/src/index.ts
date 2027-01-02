export { ExposedPortEndpointSchema } from './responses.js'
export { RootfsSizeSchema, formatRootfsSizeMib, parseRootfsSizeMib } from './requests.js'
export * from './ssh.js'
export * from './runtime.js'
/**
 * `@corevelos/contract` — the wire contract for the Corevelos control plane.
 *
 * One definition per shape, consumed three ways: the Fastify service registers
 * these schemas for runtime validation and OpenAPI generation, the console
 * imports the inferred types and re-uses the same validators on form input, and
 * a future published SDK will re-export them to customers.
 *
 * Import discipline: this package must stay runtime-agnostic. It depends on
 * `zod` and nothing else, and its tsconfig sets `types: []` so a Node global
 * cannot leak in and break the browser bundle.
 */
import { z } from 'zod'
export { CreateTemplateFromSandboxBodySchema, TemplateBuildCapabilitiesSchema, type CreateTemplateFromSandboxBody } from './templates.js'

import { DEFAULT_LIMITS } from './limits.js'
import {
  IsoTimestampSchema,
  RunCodeLanguageSchema,
  SandboxExposureSchema,
  SandboxIdParamsSchema,
  SandboxStateSchema,
  SubjectIdSchema,
} from './primitives.js'
import {
  ApiKeyIdParamsSchema,
  ApiKeyInfoSchema,
  ApiKeyNameSchema,
  CreateApiKeyBodySchema,
  CreateApiKeyResponseSchema,
  ListApiKeysResponseSchema,
  RevokeApiKeyResponseSchema,
} from './apiKeys.js'
import {
  FileEntrySchema,
  FileExistsResponseSchema,
  FileInfoQuerySchema,
  FileTypeSchema,
  ListFilesQuerySchema,
  ListFilesResponseSchema,
  MakeDirBodySchema,
  MakeDirResponseSchema,
  MoveFileBodySchema,
  MoveFileResponseSchema,
  RemoveFileQuerySchema,
  RemoveFileResponseSchema,
} from './files.js'
import {
  LogsQuerySchema,
  SandboxLogEntrySchema,
  SandboxLogsResponseSchema,
  LogLevelSchema,
} from './logs.js'
import {
  CpuMetricsSchema,
  DiskMetricsSchema,
  LoadMetricsSchema,
  MemoryMetricsSchema,
  SandboxMetricsSchema,
  SandboxMetricsQuerySchema,
} from './metrics.js'
import {
  EgressActionSchema,
  EgressActionViewSchema,
  EgressAuditLevelSchema,
  EgressInjectSchema,
  EgressInjectViewSchema,
  EgressMatchMethodSchema,
  EgressMatchSchema,
  EgressRuleSchema,
  EgressRuleViewSchema,
  MaskRequestHostSchema,
  SandboxNetworkPolicySchema,
  SandboxNetworkPolicyViewSchema,
  SandboxNetworkStateSchema,
} from './network.js'

import {
  CreateVolumeBodySchema,
  DeleteVolumeResponseSchema,
  ListVolumesResponseSchema,
  VolumeDetailSchema,
  VolumeIdParamsSchema,
  VolumeMountInputSchema,
  VolumeMountListSchema,
  VolumeMountPathSchema,
  VolumeNameSchema,
  VolumeSchema,
} from './volumes.js'
import {
  KillProcessResponseSchema,
  ListProcessesResponseSchema,
  ProcessIdParamsSchema,
  ProcessInfoSchema,
  ProcessOutputResponseSchema,
  SendStdinBodySchema,
  SendStdinResponseSchema,
  StartCommandResponseSchema,
} from './processes.js'
import {
  PtyClientMessageSchema,
  PtyDetachMessageSchema,
  PtyErrorMessageSchema,
  PtyExitMessageSchema,
  PtyInputMessageSchema,
  PtyReadyMessageSchema,
  PtyResizeMessageSchema,
  PtyServerMessageSchema,
} from './pty.js'
import {
  AttachSandboxVolumeBodySchema,
  BULK_SANDBOX_ACTION_MAX_IDS,
  BulkKillSandboxesBodySchema,
  BulkSandboxActionBodySchema,
  BulkSandboxActionSchema,
  CreatePreviewTokenBodySchema,
  createRequestSchemas,
  CreateSandboxTokenBodySchema,
  CreateSnapshotBodySchema,
  ListSandboxGroupsQuerySchema,
  ListSandboxesQuerySchema,
  ListSnapshotsQuerySchema,
  PreviewPortSchema,
  ReadFileQuerySchema,
  ResizeSandboxBodySchema,
  RollbackBodySchema,
  SandboxBrowserTokenScopeSchema,
  WatchFilesQuerySchema,
} from './requests.js'
import {
  BuildIdParamsSchema,
  CreateTemplateBodySchema,
  DeleteSnapshotResponseSchema,
  DeleteTemplateResponseSchema,
  ListTemplatesQuerySchema,
  ListTemplatesResponseSchema,
  RebuildTemplateBodySchema,
  SetTemplateAliasBodySchema,
  SnapshotIdParamsSchema,
  TemplateBuildDiagnosticsSchema,
  TemplateBuildJobSchema,
  TemplateBuildLogEventSchema,
  TemplateBuildLogsQuerySchema,
  TemplateBuildLogsSchema,
  TemplateBuildStateSchema,
  TemplateBuildStatusSchema,
  TemplateDetailSchema,
  TemplateIdParamsSchema,
  TemplateSummarySchema,
} from './templates.js'
import {
  BulkKillFailureSchema,
  BulkKillSandboxesResponseSchema,
  BulkSandboxActionFailureSchema,
  BulkSandboxActionResponseSchema,
  CreatePreviewTokenResponseSchema,
  CreateSandboxResponseSchema,
  CreateSandboxTokenResponseSchema,
  CreateSnapshotResponseSchema,
  ErrorResponseSchema,
  FileWatchEventSchema,
  ForkSandboxResponseSchema,
  ExecutionResultSchema,
  CanarySnapshotSchema,
  HealthResponseSchema,
  ListSandboxGroupsResponseSchema,
  ListSandboxesResponseSchema,
  SandboxActivitySchema,
  SandboxActivityCountsSchema,
  SandboxGroupSummarySchema,
  SandboxQuotaSummaryResponseSchema,
  ListSnapshotsResponseSchema,
  PauseResponseSchema,
  PreviewUrlsResponseSchema,
  ReadFileResponseSchema,
  ResumeResponseSchema,
  ResizeSandboxResponseSchema,
  RollbackResponseSchema,
  RunCodeResponseSchema,
  CodeLanguagesResponseSchema,
  RunCommandResponseSchema,
  SandboxDetailSchema,
  SandboxRefreshResponseSchema,
  SandboxSchema,
  VolumeMountSchema,
  SnapshotListItemSchema,
  WriteFileResponseSchema,
} from './responses.js'

export { DEFAULT_LIMITS, NEVER_TIMEOUT, LimitsResponseSchema } from './limits.js'
export type { ContractLimits, EffectiveLimits } from './limits.js'
export * from './primitives.js'
export * from './authLocal.js'
export * from './projects.js'
export * from './velos.js'
export * from './velos-display.js'
export * from './files.js'
export * from './logs.js'
export * from './metrics.js'
export * from './network.js'
export * from './volumes.js'
export * from './processes.js'
export * from './pty.js'
export * from './streams.js'
export * from './apiKeys.js'
export * from './webhooks.js'
export * from './schedules.js'
export * from './templates.js'
export * from './requests.js'
export * from './responses.js'
export * from './agents.js'
export * from './swarms.js'
export * from './agentCredentials.js'

/**
 * The request schemas bound to the documented default budgets.
 *
 * Clients that have not read a deployment's OpenAPI document should validate
 * against these. The service overrides them with its own env-derived limits, so
 * a value that passes here can still be rejected upstream — which is the correct
 * split: the client catches typos, the server enforces policy.
 */
export const defaultRequestSchemas = createRequestSchemas(DEFAULT_LIMITS)

// ── Inferred types ────────────────────────────────────────────────────────
// `.max()` does not affect a Zod schema's inferred type, so the six bounded
// bodies below are canonical no matter which limits a deployment instantiates.

export type CreateSandboxBody = z.infer<typeof defaultRequestSchemas.CreateSandboxBodySchema>
export type CreateScheduleBody = z.infer<typeof defaultRequestSchemas.CreateScheduleBodySchema>
export type UpdateScheduleBody = z.infer<typeof defaultRequestSchemas.UpdateScheduleBodySchema>
/** As a caller spells it: `name` and `enabled` still optional. See `CreateSandboxBodyInput`. */
export type CreateScheduleBodyInput = z.input<typeof defaultRequestSchemas.CreateScheduleBodySchema>
export type RunCommandBody = z.infer<typeof defaultRequestSchemas.RunCommandBodySchema>
export type RunCodeBody = z.infer<typeof defaultRequestSchemas.RunCodeBodySchema>
/**
 * The same bodies as a *caller* spells them, with every defaulted field still
 * optional.
 *
 * The `z.infer` forms above are the parsed shapes a handler sees: `timeoutMs`,
 * `background` and `stdin` have all been filled in by then. A client typed against
 * those would have to restate a timeout it never chose and a `background: false` it
 * never asked for, so anything *building* a request uses these instead.
 */
export type CreateSandboxBodyInput = z.input<typeof defaultRequestSchemas.CreateSandboxBodySchema>
export type RunCommandBodyInput = z.input<typeof defaultRequestSchemas.RunCommandBodySchema>
export type RunCodeBodyInput = z.input<typeof defaultRequestSchemas.RunCodeBodySchema>
export type WriteFileBody = z.infer<typeof defaultRequestSchemas.WriteFileBodySchema>
export type ResumeBody = z.infer<typeof defaultRequestSchemas.ResumeBodySchema>
export type SetTimeoutBody = z.infer<typeof defaultRequestSchemas.SetTimeoutBodySchema>
export type RefreshBody = z.infer<typeof defaultRequestSchemas.RefreshBodySchema>
/** As a caller spells it: every field optional, so an empty body is a valid one. */
export type RefreshBodyInput = z.input<typeof defaultRequestSchemas.RefreshBodySchema>
export type ForkSandboxBody = z.infer<typeof defaultRequestSchemas.ForkSandboxBodySchema>
/** As a caller spells it: `timeoutSeconds` still optional. See `ListSandboxesQueryInput`. */
export type ForkSandboxBodyInput = z.input<typeof defaultRequestSchemas.ForkSandboxBodySchema>

export type SandboxIdParams = z.infer<typeof SandboxIdParamsSchema>
export type ReadFileQuery = z.infer<typeof ReadFileQuerySchema>
export type CreateSnapshotBody = z.infer<typeof CreateSnapshotBodySchema>
export type AttachSandboxVolumeBody = z.infer<typeof AttachSandboxVolumeBodySchema>
export type AttachSandboxVolumeBodyInput = z.input<typeof AttachSandboxVolumeBodySchema>
export type ResizeSandboxBody = z.infer<typeof ResizeSandboxBodySchema>
export type RollbackBody = z.infer<typeof RollbackBodySchema>
export type ListSandboxesQuery = z.infer<typeof ListSandboxesQuerySchema>
/**
 * The query as a *caller* spells it: `limit` still optional, `metadata` still the
 * raw `key=value,…` string. `ListSandboxesQuery` is the parsed form the handler
 * sees, where the default has been applied and the pairs decoded — a client typed
 * against that would be forced to invent a page size it never chose.
 */
export type ListSandboxesQueryInput = z.input<typeof ListSandboxesQuerySchema>

export type FileType = z.infer<typeof FileTypeSchema>
export type FileEntry = z.infer<typeof FileEntrySchema>
export type ListFilesQuery = z.infer<typeof ListFilesQuerySchema>
/** As a caller spells it: `depth` still optional. See `ListSandboxesQueryInput`. */
export type ListFilesQueryInput = z.input<typeof ListFilesQuerySchema>
export type ListFilesResponse = z.infer<typeof ListFilesResponseSchema>
export type FileInfoQuery = z.infer<typeof FileInfoQuerySchema>
export type FileExistsResponse = z.infer<typeof FileExistsResponseSchema>
export type MakeDirBody = z.infer<typeof MakeDirBodySchema>
export type MakeDirResponse = z.infer<typeof MakeDirResponseSchema>
export type MoveFileBody = z.infer<typeof MoveFileBodySchema>
export type MoveFileResponse = z.infer<typeof MoveFileResponseSchema>
export type RemoveFileQuery = z.infer<typeof RemoveFileQuerySchema>
export type RemoveFileResponse = z.infer<typeof RemoveFileResponseSchema>
export type ProcessInfoDto = z.infer<typeof ProcessInfoSchema>
export type ListProcessesResponse = z.infer<typeof ListProcessesResponseSchema>
export type StartCommandResponse = z.infer<typeof StartCommandResponseSchema>
export type ProcessOutputResponse = z.infer<typeof ProcessOutputResponseSchema>
export type SendStdinBody = z.infer<typeof SendStdinBodySchema>
/** As a caller spells it: `eof` still optional. See `ListSandboxesQueryInput`. */
export type SendStdinBodyInput = z.input<typeof SendStdinBodySchema>
export type SendStdinResponse = z.infer<typeof SendStdinResponseSchema>
export type KillProcessResponse = z.infer<typeof KillProcessResponseSchema>
export type ProcessIdParams = z.infer<typeof ProcessIdParamsSchema>

export type CpuMetrics = z.infer<typeof CpuMetricsSchema>
export type MemoryMetrics = z.infer<typeof MemoryMetricsSchema>
export type DiskMetrics = z.infer<typeof DiskMetricsSchema>
export type LoadMetrics = z.infer<typeof LoadMetricsSchema>
export type SandboxMetrics = z.infer<typeof SandboxMetricsSchema>
export type SandboxMetricsQuery = z.infer<typeof SandboxMetricsQuerySchema>

export type LogLevel = z.infer<typeof LogLevelSchema>
export type SandboxLogEntry = z.infer<typeof SandboxLogEntrySchema>
export type SandboxLogsResponse = z.infer<typeof SandboxLogsResponseSchema>
export type LogsQuery = z.infer<typeof LogsQuerySchema>
/** As a caller spells it: `limit` arrives as a string in a query. */
export type LogsQueryInput = z.input<typeof LogsQuerySchema>

// ── Layer-7 egress ────────────────────────────────────────────────────────
// The write-side types carry `inject.secret`; the `*View` types are what any
// read path returns. They are deliberately not assignable to one another.

export type EgressAuditLevel = z.infer<typeof EgressAuditLevelSchema>
export type EgressMatchMethod = z.infer<typeof EgressMatchMethodSchema>
export type EgressMatch = z.infer<typeof EgressMatchSchema>
/** As a caller spells it: every field of `match` still optional. */
export type EgressMatchInput = z.input<typeof EgressMatchSchema>
export type EgressInject = z.infer<typeof EgressInjectSchema>
export type EgressAction = z.infer<typeof EgressActionSchema>
export type EgressRule = z.infer<typeof EgressRuleSchema>
/** As a caller spells it: `match` still optional, defaulted to `{}` on parse. */
export type EgressRuleInput = z.input<typeof EgressRuleSchema>
export type MaskRequestHost = z.infer<typeof MaskRequestHostSchema>
export type SandboxNetworkPolicy = z.infer<typeof SandboxNetworkPolicySchema>
export type SandboxNetworkPolicyInput = z.input<typeof SandboxNetworkPolicySchema>
export type EgressInjectView = z.infer<typeof EgressInjectViewSchema>
export type EgressActionView = z.infer<typeof EgressActionViewSchema>
export type EgressRuleView = z.infer<typeof EgressRuleViewSchema>
export type SandboxNetworkPolicyView = z.infer<typeof SandboxNetworkPolicyViewSchema>
export type SandboxNetworkState = z.infer<typeof SandboxNetworkStateSchema>

/**
 * The PTY gateway's control frames. Binary frames carry terminal bytes and have
 * no type — see `pty.ts` for why the two are split by frame kind.
 */
export type PtyClientMessage = z.infer<typeof PtyClientMessageSchema>
export type PtyServerMessage = z.infer<typeof PtyServerMessageSchema>
export type PtyInputMessage = z.infer<typeof PtyInputMessageSchema>
export type PtyResizeMessage = z.infer<typeof PtyResizeMessageSchema>
export type PtyDetachMessage = z.infer<typeof PtyDetachMessageSchema>
export type PtyReadyMessage = z.infer<typeof PtyReadyMessageSchema>
export type PtyExitMessage = z.infer<typeof PtyExitMessageSchema>
export type PtyErrorMessage = z.infer<typeof PtyErrorMessageSchema>
export type PtyQuery = z.infer<typeof defaultRequestSchemas.PtyQuerySchema>
/** As a caller spells it: geometry and lifetime still optional. */
export type PtyQueryInput = z.input<typeof defaultRequestSchemas.PtyQuerySchema>

export type ListSnapshotsQuery = z.infer<typeof ListSnapshotsQuerySchema>

export type SandboxDto = z.infer<typeof SandboxSchema>
export type CreateSandboxResponse = z.infer<typeof CreateSandboxResponseSchema>
export type SandboxDetailDto = z.infer<typeof SandboxDetailSchema>
export type SandboxExposure = z.infer<typeof SandboxExposureSchema>
export type PreviewUrlsResponse = z.infer<typeof PreviewUrlsResponseSchema>
export type VolumeMountDto = z.infer<typeof VolumeMountSchema>
export type SandboxStateDto = z.infer<typeof SandboxStateSchema>
export type RunCodeLanguage = z.infer<typeof RunCodeLanguageSchema>
export type RunCommandResponse = z.infer<typeof RunCommandResponseSchema>
export type ExecutionResult = z.infer<typeof ExecutionResultSchema>
export type RunCodeResponse = z.infer<typeof RunCodeResponseSchema>
export type CodeLanguagesResponse = z.infer<typeof CodeLanguagesResponseSchema>
export type WriteFileResponse = z.infer<typeof WriteFileResponseSchema>
export type ReadFileResponse = z.infer<typeof ReadFileResponseSchema>
export type CreateSnapshotResponse = z.infer<typeof CreateSnapshotResponseSchema>
export type RollbackResponse = z.infer<typeof RollbackResponseSchema>
export type PauseResponse = z.infer<typeof PauseResponseSchema>
export type ResumeResponse = z.infer<typeof ResumeResponseSchema>
export type SandboxRefreshResponse = z.infer<typeof SandboxRefreshResponseSchema>
export type ResizeSandboxResponse = z.infer<typeof ResizeSandboxResponseSchema>
export type ForkSandboxResponse = z.infer<typeof ForkSandboxResponseSchema>
export type SnapshotListItem = z.infer<typeof SnapshotListItemSchema>
export type ListSnapshotsResponse = z.infer<typeof ListSnapshotsResponseSchema>
export type ListSandboxesResponse = z.infer<typeof ListSandboxesResponseSchema>
export type SandboxActivity = z.infer<typeof SandboxActivitySchema>
export type SandboxActivityCounts = z.infer<typeof SandboxActivityCountsSchema>
export type TemplateIdParams = z.infer<typeof TemplateIdParamsSchema>
export type SnapshotIdParams = z.infer<typeof SnapshotIdParamsSchema>
export type TemplateSummary = z.infer<typeof TemplateSummarySchema>
export type TemplateDetail = z.infer<typeof TemplateDetailSchema>
export type ListTemplatesQuery = z.infer<typeof ListTemplatesQuerySchema>
export type ListTemplatesResponse = z.infer<typeof ListTemplatesResponseSchema>
export type DeleteSnapshotResponse = z.infer<typeof DeleteSnapshotResponseSchema>
export type CreateTemplateBody = z.infer<typeof CreateTemplateBodySchema>
/** The create body before defaults are applied — what a client sends. */
export type CreateTemplateBodyInput = z.input<typeof CreateTemplateBodySchema>
export type RebuildTemplateBody = z.infer<typeof RebuildTemplateBodySchema>
export type SetTemplateAliasBody = z.infer<typeof SetTemplateAliasBodySchema>
export type BuildIdParams = z.infer<typeof BuildIdParamsSchema>
export type TemplateBuildState = z.infer<typeof TemplateBuildStateSchema>
export type TemplateBuildJob = z.infer<typeof TemplateBuildJobSchema>
export type TemplateBuildStatus = z.infer<typeof TemplateBuildStatusSchema>
export type TemplateBuildLogs = z.infer<typeof TemplateBuildLogsSchema>
export type TemplateBuildLogsQuery = z.infer<typeof TemplateBuildLogsQuerySchema>
export type TemplateBuildDiagnostics = z.infer<typeof TemplateBuildDiagnosticsSchema>
export type TemplateBuildLogEvent = z.infer<typeof TemplateBuildLogEventSchema>
export type DeleteTemplateResponse = z.infer<typeof DeleteTemplateResponseSchema>
export type HealthResponse = z.infer<typeof HealthResponseSchema>
export type CanarySnapshot = z.infer<typeof CanarySnapshotSchema>
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>

// ── Error codes ───────────────────────────────────────────────────────────

/**
 * Every `error.code` the control plane emits. Exported as a value so a client
 * can switch exhaustively — the console maps these to copy and to whether an
 * action is worth retrying, and a missing arm becomes a compile error.
 */
// ── Volumes ───────────────────────────────────────────────────────────────
// `VolumeMountInput` is the write shape and carries the mount-path guard;
// `VolumeMount` (from `responses.js`) is what a read returns and validates
// nothing, because upstream is the one describing an existing mount.
export type VolumeName = z.infer<typeof VolumeNameSchema>
export type VolumeIdParams = z.infer<typeof VolumeIdParamsSchema>
export type VolumeMountPath = z.infer<typeof VolumeMountPathSchema>
export type VolumeMountInput = z.infer<typeof VolumeMountInputSchema>
export type VolumeMountInputRaw = z.input<typeof VolumeMountInputSchema>
export type VolumeMountList = z.infer<typeof VolumeMountListSchema>
export type CreateVolumeBody = z.infer<typeof CreateVolumeBodySchema>
export type Volume = z.infer<typeof VolumeSchema>
export type VolumeDetail = z.infer<typeof VolumeDetailSchema>
export type ListVolumesResponse = z.infer<typeof ListVolumesResponseSchema>
export type DeleteVolumeResponse = z.infer<typeof DeleteVolumeResponseSchema>

export const ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'token_expired',
  'forbidden',
  'not_found',
  'sandbox_not_found',
  'file_not_found',
  'conflict',
  'payload_too_large',
  'quota_exceeded',
  'rate_limited',
  'request_timeout',
  'sandbox_timeout',
  'template_error',
  'insufficient_storage',
  'internal_error',
  'upstream_error',
  'upstream_unauthorized',
  'upstream_unavailable',
  'upstream_rate_limited',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]
export { parseRetryAfterMs } from './retryAfter.js'

/** Narrows an unknown `error.code` string to a known code. */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value)
}

/** Public API prefix every route is mounted under. */
export const API_PREFIX = '/api/v1'

export type IsoTimestamp = z.infer<typeof IsoTimestampSchema>
export type SubjectId = z.infer<typeof SubjectIdSchema>

export type ApiKeyName = z.infer<typeof ApiKeyNameSchema>
export type CreateApiKeyBody = z.infer<typeof CreateApiKeyBodySchema>
export type ApiKeyIdParams = z.infer<typeof ApiKeyIdParamsSchema>
export type ApiKeyInfo = z.infer<typeof ApiKeyInfoSchema>
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponseSchema>
export type ListApiKeysResponse = z.infer<typeof ListApiKeysResponseSchema>
export type RevokeApiKeyResponse = z.infer<typeof RevokeApiKeyResponseSchema>

export * from './databases.js'
export * from './docker-templates.js'
export * from './hosting.js'
export * from './onboarding.js'
export * from './tenants.js'

export type BulkKillSandboxesBody = z.infer<typeof BulkKillSandboxesBodySchema>
export type BulkKillSandboxesBodyInput = z.input<typeof BulkKillSandboxesBodySchema>
export type BulkKillFailure = z.infer<typeof BulkKillFailureSchema>
export type BulkKillSandboxesResponse = z.infer<typeof BulkKillSandboxesResponseSchema>
export type BulkSandboxAction = z.infer<typeof BulkSandboxActionSchema>
export type BulkSandboxActionBody = z.infer<typeof BulkSandboxActionBodySchema>
export type BulkSandboxActionBodyInput = z.input<typeof BulkSandboxActionBodySchema>
export type BulkSandboxActionFailure = z.infer<typeof BulkSandboxActionFailureSchema>
export type BulkSandboxActionResponse = z.infer<typeof BulkSandboxActionResponseSchema>
export type SandboxQuotaSummaryResponse = z.infer<typeof SandboxQuotaSummaryResponseSchema>
export type ListSandboxGroupsQuery = z.infer<typeof ListSandboxGroupsQuerySchema>
export type ListSandboxGroupsQueryInput = z.input<typeof ListSandboxGroupsQuerySchema>
export type SandboxGroupSummary = z.infer<typeof SandboxGroupSummarySchema>
export type ListSandboxGroupsResponse = z.infer<typeof ListSandboxGroupsResponseSchema>
export type CreatePreviewTokenBody = z.infer<typeof CreatePreviewTokenBodySchema>
export type CreatePreviewTokenBodyInput = z.input<typeof CreatePreviewTokenBodySchema>
export type CreatePreviewTokenResponse = z.infer<typeof CreatePreviewTokenResponseSchema>
export type SandboxBrowserTokenScope = z.infer<typeof SandboxBrowserTokenScopeSchema>
export type CreateSandboxTokenBody = z.infer<typeof CreateSandboxTokenBodySchema>
export type CreateSandboxTokenBodyInput = z.input<typeof CreateSandboxTokenBodySchema>
export type CreateSandboxTokenResponse = z.infer<typeof CreateSandboxTokenResponseSchema>
export type WatchFilesQuery = z.infer<typeof WatchFilesQuerySchema>
export type WatchFilesQueryInput = z.input<typeof WatchFilesQuerySchema>
export type FileWatchEvent = z.infer<typeof FileWatchEventSchema>

import {
  BulkKillSandboxesResponseSchema,
  BulkSandboxActionResponseSchema,
  CodeLanguagesResponseSchema,
  CreateApiKeyResponseSchema,
  CreatePreviewTokenResponseSchema,
  CreateSnapshotResponseSchema,
  CreateSshKeyResponseSchema,
  CreateSshTokenResponseSchema,
  CreateWebhookResponseSchema,
  DeleteSnapshotResponseSchema,
  DeleteTemplateResponseSchema,
  DeleteVelosCredentialResponseSchema,
  DeleteVolumeResponseSchema,
  DockerTemplatePreparationSchema,
  ExposedPortEndpointSchema,
  FileEntrySchema,
  FileExistsResponseSchema,
  ForkSandboxResponseSchema,
  HealthResponseSchema,
  KillProcessResponseSchema,
  LimitsResponseSchema,
  ListApiKeysResponseSchema,
  ListConversationsResponseSchema,
  ListFilesResponseSchema,
  ListProcessesResponseSchema,
  ListProjectsResponseSchema,
  ListSandboxGroupsResponseSchema,
  ListSandboxesResponseSchema,
  ListSchedulesResponseSchema,
  ListSnapshotsResponseSchema,
  ListSshKeysResponseSchema,
  ListSshTokensResponseSchema,
  ListTemplatesResponseSchema,
  ListVelosCredentialsResponseSchema,
  ListVelosMessagesResponseSchema,
  ListVolumesResponseSchema,
  ListWebhookDeliveriesResponseSchema,
  ListWebhooksResponseSchema,
  MakeDirResponseSchema,
  MoveFileResponseSchema,
  OnboardingStateSchema,
  PauseResponseSchema,
  PreviewUrlsResponseSchema,
  ProcessOutputResponseSchema,
  ProjectSchema,
  ReadFileResponseSchema,
  RedeliverWebhookResponseSchema,
  RemoveFileResponseSchema,
  ResizeSandboxResponseSchema,
  ResumeResponseSchema,
  RevokeApiKeyResponseSchema,
  RevokeAllSshGrantsResponseSchema,
  RevokeSshGrantResponseSchema,
  RollbackResponseSchema,
  RotateWebhookResponseSchema,
  RunCodeResponseSchema,
  RunCommandResponseSchema,
  SandboxDetailSchema,
  SandboxLogsResponseSchema,
  SandboxMetricsSchema,
  SandboxNetworkStateSchema,
  SandboxQuotaSummaryResponseSchema,
  SandboxRefreshResponseSchema,
  SandboxSchema,
  ScheduleSchema,
  SendMessageResponseSchema,
  SendStdinResponseSchema,
  SshAccessAuditSchema,
  StartCommandResponseSchema,
  TemplateBuildCapabilitiesSchema,
  TemplateBuildJobSchema,
  TemplateBuildLogsSchema,
  TemplateBuildStatusSchema,
  TemplateDetailSchema,
  VelosAcceptedResponseSchema,
  VelosContentWindowSchema,
  VelosConversationSchema,
  VelosCredentialInfoSchema,
  VelosFileContentResponseSchema,
  VelosFileListResponseSchema,
  VelosFilePreviewSchema,
  VelosMessageSchema,
  VelosProvidersResponseSchema,
  VelosWorkStatusSchema,
  VelosWorkspaceEntryResponseSchema,
  VelosWorkspaceFileListSchema,
  VolumeDetailSchema,
  WebhookEndpointSchema,
  WriteFileResponseSchema,
  type BulkKillSandboxesBodyInput,
  type BulkSandboxActionBodyInput,
  type CreateApiKeyBody,
  type CreateConversationBody,
  type CreatePreviewTokenBodyInput,
  type CreateProjectBody,
  type CreateSandboxBodyInput,
  type CreateScheduleBody,
  type CreateSnapshotBody,
  type CreateSshKeyBodyInput,
  type CreateSshTokenBodyInput,
  type CreateTemplateBodyInput,
  type CreateTemplateFromSandboxBody,
  type CreateVelosCredentialBody,
  type CreateVolumeBody,
  type CreateWebhookBody,
  type ForkSandboxBodyInput,
  type ListFilesQueryInput,
  type ListSandboxGroupsQueryInput,
  type ListSandboxesQueryInput,
  type ListSnapshotsQuery,
  type ListTemplatesQuery,
  type LogsQuery,
  type MakeDirBody,
  type MoveFileBody,
  type PrepareDockerTemplateBody,
  type PtyQueryInput,
  type RefreshBodyInput,
  type ResizeSandboxBody,
  type ResumeBody,
  type RollbackBody,
  type RunCodeBodyInput,
  type RunCommandBodyInput,
  type SandboxNetworkPolicyInput,
  type SendMessageBody,
  type SendStdinBodyInput,
  type SetTemplateAliasBody,
  type SetTimeoutBody,
  type UpdateConversationBody,
  type UpdateProjectBody,
  type UpdateScheduleBody,
  type UpdateWebhookBody,
  type WebhookDeliveryStatus,
  type WriteFileBody,
} from '@corevelos/contract'
import { consoleEnv } from '../../runtime/env'

import {
  apiDownload,
  apiRequest,
  apiRequestVoid,
  apiUpload,
  buildQuery,
  type TransferProgress,
} from './client'

const SANDBOXES = '/sandboxes'
const TEMPLATES = '/templates'
const VOLUMES = '/volumes'
const KEYS = '/keys'
const WEBHOOKS = '/webhooks'
const SCHEDULES = '/schedules'
const PROJECTS = '/projects'
const VELOS = '/velos'

function velosConvPath(conversationId: string, suffix = ''): string {
  return `${VELOS}/conversations/${encodeURIComponent(conversationId)}${suffix}`
}

function sandboxPath(sandboxId: string, suffix = ''): string {
  return `${SANDBOXES}/${encodeURIComponent(sandboxId)}${suffix}`
}

function templatePath(templateId: string, suffix = ''): string {
  return `${TEMPLATES}/${encodeURIComponent(templateId)}${suffix}`
}

function projectPath(projectId: string, suffix = ''): string {
  return `${PROJECTS}/${encodeURIComponent(projectId)}${suffix}`
}

function processPath(sandboxId: string, pid: number, suffix = ''): string {
  return sandboxPath(sandboxId, `/processes/${encodeURIComponent(String(pid))}${suffix}`)
}

export function ptyUrl(sandboxId: string, query: PtyQueryInput): string {
  const path = `${consoleEnv.apiBaseUrl}${sandboxPath(sandboxId, '/pty')}`
  const search = buildQuery(query as Record<string, string | number | boolean | undefined>)
  const url = new URL(`${path}${search}`, window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export const coreApi = {
  /** Public, unauthenticated, and outside the versioned prefix. */
  health: (signal?: AbortSignal) =>
    apiRequest(HealthResponseSchema, {
      path: '/health',
      rootRelative: true,
      anonymous: true,
      signal,
    }),

  /**
   * The ceilings this deployment enforces.
   *
   * Read rather than assumed: `DEFAULT_LIMITS` is what the contract package
   * shipped with, and an operator who tightens `MAX_UPLOAD_BYTES` would otherwise
   * leave the console offering a size it will refuse — which the user would
   * discover as a 413 partway through a large file.
   */
  limits: (signal?: AbortSignal) => apiRequest(LimitsResponseSchema, { path: '/limits', signal }),

  // ── Projects (core single-workspace CRUD) ───────────────────────────────
  listProjects: (signal?: AbortSignal) =>
    apiRequest(ListProjectsResponseSchema, { path: PROJECTS, signal }),

  createProject: (body: CreateProjectBody, signal?: AbortSignal) =>
    apiRequest(ProjectSchema, { method: 'POST', path: PROJECTS, body, signal }),

  getProject: (projectId: string, signal?: AbortSignal) =>
    apiRequest(ProjectSchema, { path: projectPath(projectId), signal }),

  updateProject: (projectId: string, body: UpdateProjectBody, signal?: AbortSignal) =>
    apiRequest(ProjectSchema, { method: 'PATCH', path: projectPath(projectId), body, signal }),

  archiveProject: (projectId: string, signal?: AbortSignal) =>
    apiRequest(ProjectSchema, { method: 'POST', path: projectPath(projectId, '/archive'), signal }),


  // ── Sandbox lifecycle ───────────────────────────────────────────────────
  listSandboxes: (query: ListSandboxesQueryInput = {}, signal?: AbortSignal) => {
    const { metadata, ...rest } = query
    const flatMetadata = Array.isArray(metadata) ? metadata.join(',') : metadata
    return apiRequest(ListSandboxesResponseSchema, {
      path: SANDBOXES,
      query: { ...rest, ...(flatMetadata === undefined ? {} : { metadata: flatMetadata }) },
      signal,
    })
  },

  sandboxQuotaSummary: (signal?: AbortSignal) =>
    apiRequest(SandboxQuotaSummaryResponseSchema, { path: `${SANDBOXES}/summary`, signal }),

  listSandboxGroups: (query: ListSandboxGroupsQueryInput = {}, signal?: AbortSignal) =>
    apiRequest(ListSandboxGroupsResponseSchema, { path: `${SANDBOXES}/groups`, query, signal }),

  bulkKillSandboxes: (body: BulkKillSandboxesBodyInput, signal?: AbortSignal) =>
    apiRequest(BulkKillSandboxesResponseSchema, {
      method: 'POST',
      path: `${SANDBOXES}/bulk-kill`,
      body,
      signal,
    }),

  bulkSandboxAction: (body: BulkSandboxActionBodyInput, signal?: AbortSignal) =>
    apiRequest(BulkSandboxActionResponseSchema, {
      method: 'POST',
      path: `${SANDBOXES}/bulk`,
      body,
      signal,
    }),

  getSandbox: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(SandboxDetailSchema, { path: sandboxPath(sandboxId), signal }),

  createSandbox: (body: CreateSandboxBodyInput, signal?: AbortSignal, idempotencyKey?: string) =>
    apiRequest(SandboxSchema, { method: 'POST', path: SANDBOXES, body, signal, idempotencyKey }),

  /** 204 with no body. */
  deleteSandbox: (sandboxId: string, signal?: AbortSignal) =>
    apiRequestVoid({ method: 'DELETE', path: sandboxPath(sandboxId), signal }),

  forkSandbox: (sandboxId: string, body: ForkSandboxBodyInput = {}, signal?: AbortSignal) =>
    apiRequest(ForkSandboxResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/fork'),
      body,
      signal,
    }),

  pauseSandbox: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(PauseResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/pause'),
      body: {},
      signal,
    }),

  resizeSandbox: (sandboxId: string, body: ResizeSandboxBody, signal?: AbortSignal) =>
    apiRequest(ResizeSandboxResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/resize'),
      body,
      signal,
    }),

  /**
   * The upstream resume route requires a body, and the control plane mirrors that,
   * so an empty object is sent rather than nothing.
   */
  resumeSandbox: (sandboxId: string, body: ResumeBody = {}, signal?: AbortSignal) =>
    apiRequest(ResumeResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/resume'),
      body,
      signal,
    }),

  /** Answers with the whole sandbox; the new lifetime arrives as `endAt`. */
  setTimeout: (sandboxId: string, body: SetTimeoutBody, signal?: AbortSignal) =>
    apiRequest(SandboxSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/timeout'),
      body,
      signal,
    }),

  /**
   * Keepalive. An empty body resets the clock to the lifetime the sandbox was last
   * given; `extendBySeconds` adds to what is still remaining, which is the one thing
   * upstream cannot express.
   */
  refreshSandbox: (sandboxId: string, body: RefreshBodyInput = {}, signal?: AbortSignal) =>
    apiRequest(SandboxRefreshResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/refresh'),
      body,
      signal,
    }),

  // ── Execution ───────────────────────────────────────────────────────────
  /**
   * Blocks until the command exits. `background: true` answers 202 with a pid
   * instead, which is a different response shape and so a different function —
   * see `startCommand`.
   */
  runCommand: (sandboxId: string, body: RunCommandBodyInput, signal?: AbortSignal) =>
    apiRequest(RunCommandResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/commands'),
      body,
      signal,
    }),

  /**
   * Same route, 202, `background` forced rather than accepted from the caller: the
   * flag is what decides which of the two response shapes comes back, so letting it
   * through would make the declared schema a guess.
   */
  startCommand: (
    sandboxId: string,
    body: Omit<RunCommandBodyInput, 'background'>,
    signal?: AbortSignal,
  ) =>
    apiRequest(StartCommandResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/commands'),
      body: { ...body, background: true },
      signal,
    }),

  codeLanguages: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(CodeLanguagesResponseSchema, {
      path: sandboxPath(sandboxId, '/code/languages'),
      signal,
    }),

  runCode: (sandboxId: string, body: RunCodeBodyInput, signal?: AbortSignal) =>
    apiRequest(RunCodeResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/code'),
      body,
      signal,
    }),

  listProcesses: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(ListProcessesResponseSchema, {
      path: sandboxPath(sandboxId, '/processes'),
      signal,
    }),

  /** Only a process this control plane started has retained output to return. */
  processOutput: (sandboxId: string, pid: number, signal?: AbortSignal) =>
    apiRequest(ProcessOutputResponseSchema, {
      path: processPath(sandboxId, pid, '/output'),
      signal,
    }),

  sendStdin: (sandboxId: string, pid: number, body: SendStdinBodyInput, signal?: AbortSignal) =>
    apiRequest(SendStdinResponseSchema, {
      method: 'POST',
      path: processPath(sandboxId, pid, '/stdin'),
      body,
      signal,
    }),

  killProcess: (sandboxId: string, pid: number, signal?: AbortSignal) =>
    apiRequest(KillProcessResponseSchema, {
      method: 'DELETE',
      path: processPath(sandboxId, pid),
      signal,
    }),

  // ── Filesystem ──────────────────────────────────────────────────────────
  writeFile: (sandboxId: string, body: WriteFileBody, signal?: AbortSignal) =>
    apiRequest(WriteFileResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/files'),
      body,
      signal,
    }),

  readFile: (sandboxId: string, path: string, signal?: AbortSignal) =>
    apiRequest(ReadFileResponseSchema, {
      path: sandboxPath(sandboxId, '/files'),
      query: { path },
      signal,
    }),

  listFiles: (sandboxId: string, query: ListFilesQueryInput, signal?: AbortSignal) =>
    apiRequest(ListFilesResponseSchema, {
      path: sandboxPath(sandboxId, '/files/list'),
      query,
      signal,
    }),

  /** 404 when the path is absent — use `fileExists` to probe without catching. */
  fileInfo: (sandboxId: string, path: string, signal?: AbortSignal) =>
    apiRequest(FileEntrySchema, {
      path: sandboxPath(sandboxId, '/files/info'),
      query: { path },
      signal,
    }),

  fileExists: (sandboxId: string, path: string, signal?: AbortSignal) =>
    apiRequest(FileExistsResponseSchema, {
      path: sandboxPath(sandboxId, '/files/exists'),
      query: { path },
      signal,
    }),

  makeDirectory: (sandboxId: string, body: MakeDirBody, signal?: AbortSignal) =>
    apiRequest(MakeDirResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/files/mkdir'),
      body,
      signal,
    }),

  moveFile: (sandboxId: string, body: MoveFileBody, signal?: AbortSignal) =>
    apiRequest(MoveFileResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/files/move'),
      body,
      signal,
    }),

  removeFile: (sandboxId: string, path: string, signal?: AbortSignal) =>
    apiRequest(RemoveFileResponseSchema, {
      method: 'DELETE',
      path: sandboxPath(sandboxId, '/files'),
      query: { path },
      signal,
    }),

  /**
   * Uploads a file as raw bytes, reporting real request progress.
   *
   * `body` is a `File` straight from a drop or a picker: the browser sends it as
   * the request body with nothing wrapped around it, so nothing on either end
   * transcodes it and an archive arrives as the archive it was.
   */
  uploadFile: (
    sandboxId: string,
    path: string,
    body: Blob,
    options: { signal?: AbortSignal; onProgress?: (progress: TransferProgress) => void } = {},
  ) =>
    apiUpload(WriteFileResponseSchema, {
      path: sandboxPath(sandboxId, '/files/upload'),
      query: { path },
      body,
      signal: options.signal,
      onProgress: options.onProgress,
    }),

  /** Downloads a guest file as bytes, with the name the API named it by. */
  downloadFile: (
    sandboxId: string,
    path: string,
    options: { signal?: AbortSignal; onProgress?: (progress: TransferProgress) => void } = {},
  ) =>
    apiDownload({
      path: sandboxPath(sandboxId, '/files/download'),
      query: { path },
      signal: options.signal,
      onProgress: options.onProgress,
    }),

  // ── Observability ───────────────────────────────────────────────────────
  // Default to the host source: runtime metering cgroup counters, read outside the
  // guest, so a metrics panel left open costs no guest compute and never wakes a paused sandbox.
  metrics: (sandboxId: string, source: 'host' | 'guest-workload' = 'host', signal?: AbortSignal) =>
    apiRequest(SandboxMetricsSchema, {
      path: sandboxPath(sandboxId, `/metrics?source=${source}`),
      signal,
    }),

  /** Cubelet's own lifecycle record, oldest first. Dies with the sandbox. */
  logs: (sandboxId: string, query: LogsQuery = {}, signal?: AbortSignal) =>
    apiRequest(SandboxLogsResponseSchema, {
      path: sandboxPath(sandboxId, '/logs'),
      query,
      signal,
    }),

  // ── Network policy ──────────────────────────────────────────────────────
  getNetworkPolicy: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(SandboxNetworkStateSchema, { path: sandboxPath(sandboxId, '/network'), signal }),

  /**
   * The inputs every preview URL is built from: the domain, the exposure, and —
   * while restricted — the token itself.
   *
   * Not enumerated server-side because the proxy routes *any* port by hostname; the
   * builder rule lives in `src/lib/preview-url.ts` and this is what feeds it.
   */
  getPreviewUrls: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(PreviewUrlsResponseSchema, { path: sandboxPath(sandboxId, '/preview-urls'), signal }),

  createPreviewToken: (sandboxId: string, body: CreatePreviewTokenBodyInput, signal?: AbortSignal) =>
    apiRequest(CreatePreviewTokenResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/preview-token'),
      body,
      signal,
    }),

  // ── Direct SSH over WebSocket access ───────────────────────────────────
  createSshToken: (sandboxId: string, body: CreateSshTokenBodyInput, signal?: AbortSignal) =>
    apiRequest(CreateSshTokenResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/ssh-tokens'),
      body,
      signal,
    }),

  listSshTokens: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(ListSshTokensResponseSchema, {
      path: sandboxPath(sandboxId, '/ssh-tokens'),
      signal,
    }),

  revokeSshToken: (sandboxId: string, tokenId: string, signal?: AbortSignal) =>
    apiRequest(RevokeSshGrantResponseSchema, {
      method: 'DELETE',
      path: sandboxPath(sandboxId, `/ssh-tokens/${encodeURIComponent(tokenId)}`),
      signal,
    }),

  revokeAllSshTokens: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(RevokeAllSshGrantsResponseSchema, {
      method: 'DELETE',
      path: sandboxPath(sandboxId, '/ssh-tokens'),
      signal,
    }),

  createSshKey: (sandboxId: string, body: CreateSshKeyBodyInput, signal?: AbortSignal) =>
    apiRequest(CreateSshKeyResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/ssh-keys'),
      body,
      signal,
    }),

  listSshKeys: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(ListSshKeysResponseSchema, {
      path: sandboxPath(sandboxId, '/ssh-keys'),
      signal,
    }),

  revokeSshKey: (sandboxId: string, keyId: string, signal?: AbortSignal) =>
    apiRequest(RevokeSshGrantResponseSchema, {
      method: 'DELETE',
      path: sandboxPath(sandboxId, `/ssh-keys/${encodeURIComponent(keyId)}`),
      signal,
    }),

  revokeAllSshKeys: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(RevokeAllSshGrantsResponseSchema, {
      method: 'DELETE',
      path: sandboxPath(sandboxId, '/ssh-keys'),
      signal,
    }),

  getSshAudit: (sandboxId: string, signal?: AbortSignal) =>
    apiRequest(SshAccessAuditSchema, {
      path: sandboxPath(sandboxId, '/ssh-audit'),
      signal,
    }),

  getExposedPort: (sandboxId: string, port: number, signal?: AbortSignal) =>
    apiRequest(ExposedPortEndpointSchema, { path: sandboxPath(sandboxId, `/exposed-ports/${port}`), signal }),

  setNetworkPolicy: (
    sandboxId: string,
    body: SandboxNetworkPolicyInput,
    signal?: AbortSignal,
  ) =>
    apiRequest(SandboxNetworkStateSchema, {
      method: 'PUT',
      path: sandboxPath(sandboxId, '/network'),
      body,
      signal,
    }),

  // ── Snapshots ───────────────────────────────────────────────────────────
  createSnapshot: (sandboxId: string, body: CreateSnapshotBody = {}, signal?: AbortSignal) =>
    apiRequest(CreateSnapshotResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/snapshots'),
      body,
      signal,
    }),

  rollback: (sandboxId: string, body: RollbackBody, signal?: AbortSignal) =>
    apiRequest(RollbackResponseSchema, {
      method: 'POST',
      path: sandboxPath(sandboxId, '/rollback'),
      body,
      signal,
    }),

  listSnapshots: (query: ListSnapshotsQuery = {}, signal?: AbortSignal) =>
    apiRequest(ListSnapshotsResponseSchema, { path: '/snapshots', query, signal }),

  deleteSnapshot: (snapshotId: string, signal?: AbortSignal) =>
    apiRequest(DeleteSnapshotResponseSchema, {
      method: 'DELETE',
      path: `/snapshots/${encodeURIComponent(snapshotId)}`,
      signal,
    }),

  // ── Templates ───────────────────────────────────────────────────────────
  listTemplates: (query: Partial<ListTemplatesQuery> = {}, signal?: AbortSignal) =>
    apiRequest(ListTemplatesResponseSchema, { path: TEMPLATES, query, signal }),

  /** 404 for a build that has not finished — the list is where one in flight shows. */
  getTemplate: (templateId: string, signal?: AbortSignal) =>
    apiRequest(TemplateDetailSchema, { path: templatePath(templateId), signal }),

  templateBuildCapabilities: (signal?: AbortSignal) => apiRequest(TemplateBuildCapabilitiesSchema, { path: TEMPLATES + '/capabilities', signal }),
  prepareDockerTemplate: (sandboxId: string, buildId: string, body: PrepareDockerTemplateBody, signal?: AbortSignal) =>
    apiRequest(DockerTemplatePreparationSchema, { method: 'POST', path: `${TEMPLATES}/docker/${encodeURIComponent(sandboxId)}/${encodeURIComponent(buildId)}`, body, signal }),
  dockerTemplatePreparation: (sandboxId: string, buildId: string, signal?: AbortSignal) =>
    apiRequest(DockerTemplatePreparationSchema, { path: `${TEMPLATES}/docker/${encodeURIComponent(sandboxId)}/${encodeURIComponent(buildId)}`, signal }),
  captureTemplate: (body: CreateTemplateFromSandboxBody, idempotencyKey: string, signal?: AbortSignal) =>
    apiRequest(TemplateBuildJobSchema, { method: 'POST', path: TEMPLATES + '/from-sandbox', body, signal, idempotencyKey }),
  createTemplate: (body: CreateTemplateBodyInput, signal?: AbortSignal) =>
    apiRequest(TemplateBuildJobSchema, { method: 'POST', path: TEMPLATES, body, signal }),

  /** Body is empty by contract: upstream ignores a spec sent with a rebuild. */
  rebuildTemplate: (templateId: string, signal?: AbortSignal) =>
    apiRequest(TemplateBuildJobSchema, {
      method: 'POST',
      path: templatePath(templateId, '/rebuild'),
      body: {},
      signal,
    }),

  templateBuildStatus: (templateId: string, buildId: string, signal?: AbortSignal) =>
    apiRequest(TemplateBuildStatusSchema, {
      path: templatePath(templateId, `/builds/${encodeURIComponent(buildId)}/status`),
      signal,
    }),

  templateBuildLogs: (templateId: string, buildId: string, signal?: AbortSignal) =>
    apiRequest(TemplateBuildLogsSchema, {
      path: templatePath(templateId, `/builds/${encodeURIComponent(buildId)}/logs`),
      signal,
    }),

  setTemplateAlias: (templateId: string, body: SetTemplateAliasBody, signal?: AbortSignal) =>
    apiRequest(TemplateDetailSchema, {
      method: 'PUT',
      path: templatePath(templateId, '/alias'),
      body,
      signal,
    }),

  deleteTemplate: (templateId: string, signal?: AbortSignal) =>
    apiRequest(DeleteTemplateResponseSchema, {
      method: 'DELETE',
      path: templatePath(templateId),
      signal,
    }),

  // ── Volumes ─────────────────────────────────────────────────────────────
  listVolumes: (signal?: AbortSignal) =>
    apiRequest(ListVolumesResponseSchema, { path: VOLUMES, signal }),

  getVolume: (volumeId: string, signal?: AbortSignal) =>
    apiRequest(VolumeDetailSchema, {
      path: `${VOLUMES}/${encodeURIComponent(volumeId)}`,
      signal,
    }),

  createVolume: (body: CreateVolumeBody, signal?: AbortSignal) =>
    apiRequest(VolumeDetailSchema, { method: 'POST', path: VOLUMES, body, signal }),

  deleteVolume: (volumeId: string, signal?: AbortSignal) =>
    apiRequest(DeleteVolumeResponseSchema, {
      method: 'DELETE',
      path: `${VOLUMES}/${encodeURIComponent(volumeId)}`,
      signal,
    }),

  // ── API keys (core OSS surface) ─────────────────────────────────────────
  listApiKeys: (signal?: AbortSignal) =>
    apiRequest(ListApiKeysResponseSchema, { path: KEYS, signal }),

  createApiKey: (body: CreateApiKeyBody, signal?: AbortSignal) =>
    apiRequest(CreateApiKeyResponseSchema, { method: 'POST', path: KEYS, body, signal }),

  revokeApiKey: (keyId: string, signal?: AbortSignal) =>
    apiRequest(RevokeApiKeyResponseSchema, {
      method: 'DELETE',
      path: `${KEYS}/${encodeURIComponent(keyId)}`,
      signal,
    }),

  // ── Webhooks ──────────────────────────────────────────────────────────────
  /**
   * Lifecycle-event endpoints, without secrets — the signing secret rides the
   * create and rotate responses and no read, the same single-delivery rule as
   * every credential this platform mints.
   */
  listWebhooks: (signal?: AbortSignal) =>
    apiRequest(ListWebhooksResponseSchema, { path: WEBHOOKS, signal }),

  /** The one response that ever carries this endpoint's first secret. */
  createWebhook: (body: CreateWebhookBody, signal?: AbortSignal) =>
    apiRequest(CreateWebhookResponseSchema, { method: 'POST', path: WEBHOOKS, body, signal }),

  getWebhook: (webhookId: string, signal?: AbortSignal) =>
    apiRequest(WebhookEndpointSchema, {
      path: `${WEBHOOKS}/${encodeURIComponent(webhookId)}`,
      signal,
    }),

  /** Absent fields are left unchanged by the service; `description: null` clears. */
  updateWebhook: (
    webhookId: string,
    body: UpdateWebhookBody,
    signal?: AbortSignal,
  ) =>
    apiRequest(WebhookEndpointSchema, {
      method: 'PATCH',
      path: `${WEBHOOKS}/${encodeURIComponent(webhookId)}`,
      body,
      signal,
    }),

  /** The other response that carries a secret. The old one stops signing immediately. */
  rotateWebhookSecret: (webhookId: string, signal?: AbortSignal) =>
    apiRequest(RotateWebhookResponseSchema, {
      method: 'POST',
      path: `${WEBHOOKS}/${encodeURIComponent(webhookId)}/rotate`,
      signal,
    }),

  /** Idempotent: an unknown or already-deleted id answers 204. */
  deleteWebhook: (webhookId: string, signal?: AbortSignal) =>
    apiRequestVoid({
      method: 'DELETE',
      path: `${WEBHOOKS}/${encodeURIComponent(webhookId)}`,
      signal,
    }),

  listWebhookDeliveries: (
    webhookId: string,
    query: { status?: WebhookDeliveryStatus; limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ) =>
    apiRequest(ListWebhookDeliveriesResponseSchema, {
      path: `${WEBHOOKS}/${encodeURIComponent(webhookId)}/deliveries`,
      query,
      signal,
    }),

  /** Queues a fresh delivery row; the original's history is never rewritten. */
  redeliverWebhook: (webhookId: string, deliveryId: string, signal?: AbortSignal) =>
    apiRequest(RedeliverWebhookResponseSchema, {
      method: 'POST',
      path: `${WEBHOOKS}/${encodeURIComponent(webhookId)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
      signal,
    }),

  // ── Schedules ─────────────────────────────────────────────────────────────
  /**
   * Cron-driven sandbox creates. The list moves on its own — every tick can
   * advance `nextRunAt` and stamp a `lastRunStatus` — which is why the hook
   * polls where the webhooks hook does not.
   */
  listSchedules: (signal?: AbortSignal) =>
    apiRequest(ListSchedulesResponseSchema, { path: SCHEDULES, signal }),

  /** Refused with `webhook_required` when the subject holds no endpoint. */
  createSchedule: (body: CreateScheduleBody, signal?: AbortSignal) =>
    apiRequest(ScheduleSchema, { method: 'POST', path: SCHEDULES, body, signal }),

  getSchedule: (scheduleId: string, signal?: AbortSignal) =>
    apiRequest(ScheduleSchema, {
      path: `${SCHEDULES}/${encodeURIComponent(scheduleId)}`,
      signal,
    }),

  /** Absent fields are left unchanged; `sandbox` replaces the stored body wholesale. */
  updateSchedule: (scheduleId: string, body: UpdateScheduleBody, signal?: AbortSignal) =>
    apiRequest(ScheduleSchema, {
      method: 'PATCH',
      path: `${SCHEDULES}/${encodeURIComponent(scheduleId)}`,
      body,
      signal,
    }),

  /** Idempotent, and never touches sandboxes past fires created. */
  deleteSchedule: (scheduleId: string, signal?: AbortSignal) =>
    apiRequestVoid({
      method: 'DELETE',
      path: `${SCHEDULES}/${encodeURIComponent(scheduleId)}`,
      signal,
    }),

  // ── Velos AI ──────────────────────────────────────────────────────────────
  resolveVelosWorkspace: (signal?: AbortSignal) =>
    apiRequest(VelosWorkspaceEntryResponseSchema, { method: 'POST', path: `${VELOS}/workspace/entry`, signal }),
  selectVelosWorkspaceConversation: (conversationId: string, signal?: AbortSignal) =>
    apiRequest(VelosConversationSchema, { method: 'PUT', path: `${VELOS}/workspace/selection`, body: { conversationId }, signal }),
  listVelosConversations: (signal?: AbortSignal) =>
    apiRequest(ListConversationsResponseSchema, { path: `${VELOS}/conversations`, signal }),
  getVelosConversation: (id: string, signal?: AbortSignal) =>
    apiRequest(VelosConversationSchema, { path: velosConvPath(id), signal }),
  getVelosWorkStatus: (id: string, signal?: AbortSignal) =>
    apiRequest(VelosWorkStatusSchema, { path: velosConvPath(id, '/status'), signal }),
  createVelosConversation: (body: CreateConversationBody, signal?: AbortSignal) =>
    apiRequest(VelosConversationSchema, { method: 'POST', path: `${VELOS}/conversations`, body, signal }),
  updateVelosConversation: (id: string, body: UpdateConversationBody, signal?: AbortSignal) =>
    apiRequest(VelosConversationSchema, { method: 'PATCH', path: velosConvPath(id), body, signal }),
  deleteVelosConversation: (id: string, signal?: AbortSignal) =>
    apiRequestVoid({ method: 'DELETE', path: velosConvPath(id), signal }),
  sendVelosMessage: (id: string, body: SendMessageBody, signal?: AbortSignal) =>
    apiRequest(SendMessageResponseSchema, { method: 'POST', path: velosConvPath(id, '/messages'), body, signal }),
  listVelosMessages: (id: string, signal?: AbortSignal, cursor?: { beforeSeq?: number; afterSeq?: number; requestMessageId?: string }) =>
    apiRequest(ListVelosMessagesResponseSchema, { path: velosConvPath(id, '/messages'), query: { view: 'compact', ...cursor }, signal }),
  getVelosMessage: (id: string, messageId: string, partOffset: number, signal?: AbortSignal) =>
    apiRequest(VelosMessageSchema, { path: velosConvPath(id, `/messages/${encodeURIComponent(messageId)}`), query: { partOffset }, signal }),
  getVelosContent: (id: string, messageId: string, query: { partOffset: number; partId?: string; field: 'text' | 'output'; offset: number }, signal?: AbortSignal) =>
    apiRequest(VelosContentWindowSchema, { path: velosConvPath(id, `/messages/${encodeURIComponent(messageId)}/content`), query, signal }),
  abortVelos: (id: string, signal?: AbortSignal) =>
    apiRequest(VelosAcceptedResponseSchema, { method: 'POST', path: velosConvPath(id, '/abort'), signal }),
  stopVelos: (id: string, signal?: AbortSignal) =>
    apiRequest(VelosConversationSchema, { method: 'POST', path: velosConvPath(id, '/stop'), signal }),
  listVelosFiles: (id: string, path: string | undefined, signal?: AbortSignal) =>
    apiRequest(VelosFileListResponseSchema, {
      path: velosConvPath(id, '/files'),
      query: path === undefined ? {} : { path },
      signal,
    }),
  readVelosFile: (id: string, path: string, signal?: AbortSignal) =>
    apiRequest(VelosFileContentResponseSchema, { path: velosConvPath(id, '/files/content'), query: { path }, signal }),
  browseVelosFiles: (id: string, path: string, offset: number, signal?: AbortSignal) =>
    apiRequest(VelosWorkspaceFileListSchema, { path: velosConvPath(id, '/files'), query: { path, offset, view: 'browser' }, signal }),
  previewVelosFile: (id: string, path: string, signal?: AbortSignal) =>
    apiRequest(VelosFilePreviewSchema, { path: velosConvPath(id, '/files/content'), query: { path, view: 'preview' }, signal }),
  listVelosProviders: (signal?: AbortSignal) =>
    apiRequest(VelosProvidersResponseSchema, { path: `${VELOS}/providers`, signal }),
  listVelosCredentials: (signal?: AbortSignal) =>
    apiRequest(ListVelosCredentialsResponseSchema, { path: `${VELOS}/credentials`, signal }),
  createVelosCredential: (body: CreateVelosCredentialBody, signal?: AbortSignal) =>
    apiRequest(VelosCredentialInfoSchema, { method: 'POST', path: `${VELOS}/credentials`, body, signal }),
  deleteVelosCredential: (credentialId: string, signal?: AbortSignal) =>
    apiRequest(DeleteVelosCredentialResponseSchema, {
      method: 'DELETE',
      path: `${VELOS}/credentials/${encodeURIComponent(credentialId)}`,
      signal,
    }),

  // ── Onboarding ────────────────────────────────────────────────────────────
  getOnboarding: (signal?: AbortSignal) =>
    apiRequest(OnboardingStateSchema, { path: '/onboarding', signal }),
  dismissQuickstart: (signal?: AbortSignal) =>
    apiRequest(OnboardingStateSchema, { method: 'POST', path: '/onboarding/quickstart/dismiss', signal }),
} as const

export const api = coreApi

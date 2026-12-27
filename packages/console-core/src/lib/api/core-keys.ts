import type {
  ListSandboxesQueryInput,
  ListSnapshotsQuery,
  ListTemplatesQuery,
  LogsQuery,
} from '@corevelos/contract'

/**
 * Core TanStack Query keys shared across OSS and Cloud console shells.
 * Cloud-only keys (`auth`, `organization`, `billing`) live exclusively in the
 * private Cloud console shell.
 */
export const coreQueryKeys = {
  health: ['health'] as const,

  /** The deployment's ceilings. One entry, no arguments: they are per-service. */
  limits: ['limits'] as const,

  sandboxes: {
    root: ['sandboxes'] as const,
    listAll: ['sandboxes', 'list'] as const,
    list: (query: ListSandboxesQueryInput) => ['sandboxes', 'list', query] as const,
    listForViewer: (
      query: ListSandboxesQueryInput,
      viewer: { userId: string | null; organizationId: string | null; role: string | null },
    ) => ['sandboxes', 'list', query, viewer] as const,
    summary: ['sandboxes', 'summary'] as const,
    groupsAll: ['sandboxes', 'groups'] as const,
    groups: (query: Record<string, unknown>) => ['sandboxes', 'groups', query] as const,
    detail: (sandboxId: string) => ['sandboxes', 'detail', sandboxId] as const,
    codeLanguages: (sandboxId: string) => ['sandboxes', 'code-languages', sandboxId] as const,
    roots: (sandboxId: string) => ['sandboxes', 'roots', sandboxId] as const,
    file: (sandboxId: string, path: string) => ['sandboxes', 'file', sandboxId, path] as const,
    fileAll: (sandboxId: string) => ['sandboxes', 'file', sandboxId] as const,
    directory: (sandboxId: string, path: string) =>
      ['sandboxes', 'directory', sandboxId, path] as const,
    directoryAll: (sandboxId: string) => ['sandboxes', 'directory', sandboxId] as const,
    fileInfo: (sandboxId: string, path: string) =>
      ['sandboxes', 'fileInfo', sandboxId, path] as const,
    fileInfoAll: (sandboxId: string) => ['sandboxes', 'fileInfo', sandboxId] as const,
    metrics: (sandboxId: string) => ['sandboxes', 'metrics', sandboxId] as const,
    processes: (sandboxId: string) => ['sandboxes', 'processes', sandboxId] as const,
    processOutput: (sandboxId: string, pid: number) =>
      ['sandboxes', 'processes', sandboxId, pid, 'output'] as const,
    logs: (sandboxId: string, query: LogsQuery) =>
      ['sandboxes', 'logs', sandboxId, query] as const,
    logsAll: (sandboxId: string) => ['sandboxes', 'logs', sandboxId] as const,
    network: (sandboxId: string) => ['sandboxes', 'network', sandboxId] as const,
    previewUrls: (sandboxId: string) => ['sandboxes', 'previewUrls', sandboxId] as const,
    sshTokens: (sandboxId: string) => ['sandboxes', 'sshTokens', sandboxId] as const,
    sshKeys: (sandboxId: string) => ['sandboxes', 'sshKeys', sandboxId] as const,
    sshAudit: (sandboxId: string) => ['sandboxes', 'sshAudit', sandboxId] as const,
  },

  snapshots: {
    root: ['snapshots'] as const,
    listAll: ['snapshots', 'list'] as const,
    list: (query: ListSnapshotsQuery) => ['snapshots', 'list', query] as const,
  },

  templates: {
    root: ['templates'] as const,
    listAll: ['templates', 'list'] as const,
    list: (query: Partial<ListTemplatesQuery>) => ['templates', 'list', query] as const,
    detail: (templateId: string) => ['templates', 'detail', templateId] as const,
    build: (templateId: string, buildId: string) =>
      ['templates', 'build', templateId, buildId] as const,
    buildLogs: (templateId: string, buildId: string) =>
      ['templates', 'build', templateId, buildId, 'logs'] as const,
    buildAll: (templateId: string) => ['templates', 'build', templateId] as const,
  },

  volumes: {
    root: ['volumes'] as const,
    listAll: ['volumes', 'list'] as const,
    detail: (volumeId: string) => ['volumes', 'detail', volumeId] as const,
  },

  keys: {
    root: ['keys'] as const,
    listAll: ['keys', 'list'] as const,
  },

  webhooks: {
    root: ['webhooks'] as const,
    listAll: ['webhooks', 'list'] as const,
    deliveriesAll: ['webhooks', 'deliveries'] as const,
    deliveries: (webhookId: string) => ['webhooks', 'deliveries', webhookId] as const,
  },

  schedules: {
    root: ['schedules'] as const,
    listAll: ['schedules', 'list'] as const,
  },

  projects: {
    root: ['projects'] as const,
    workspaces: ['projects', 'workspaces'] as const,
    listAll: ['projects', 'list'] as const,
    list: (workspaceId: string) => ['projects', 'list', workspaceId] as const,
    detail: (projectId: string) => ['projects', 'detail', projectId] as const,
    usage: (projectId: string) => ['projects', 'usage', projectId] as const,
    members: (projectId: string) => ['projects', 'members', projectId] as const,
  },

  onboarding: {
    root: ['onboarding'] as const,
    state: (viewer: { userId: string | null; organizationId: string | null }) =>
      ['onboarding', 'state', viewer] as const,
  },

  velos: {
    root: ['velos'] as const,
    conversationsAll: ['velos', 'conversations'] as const,
    conversation: (id: string) => ['velos', 'conversations', id] as const,
    messages: (id: string) => ['velos', 'messages', id] as const,
    workStatus: (id: string) => ['velos', 'work-status', id] as const,
    providers: ['velos', 'providers'] as const,
    credentials: ['velos', 'credentials'] as const,
  },
} as const

export const queryKeys = coreQueryKeys

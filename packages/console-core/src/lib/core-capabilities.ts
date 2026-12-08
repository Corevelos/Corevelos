/**
 * Core console capabilities shared across OSS and Cloud shells.
 * Cloud-only capabilities (`auth.hosted`, `billing.metering`) live exclusively
 * in the private Cloud console shell.
 */

export type CapabilityStatus = 'live' | 'degraded' | 'unavailable'

export interface Capability {
  id: string
  label: string
  group: 'Execution' | 'Filesystem' | 'Observability' | 'Lifecycle' | 'Platform'
  status: CapabilityStatus
  behaviour: string
  unblockedBy?: string
}

export const coreCapabilities: readonly Capability[] = [
  {
    id: 'sandbox.lifecycle',
    label: 'Machine lifecycle',
    group: 'Lifecycle',
    status: 'live',
    behaviour:
      'Create, list, inspect, pause, resume, delete, and adjust lifetime. Auto-pause and auto-resume are configured at create time.',
  },
  {
    id: 'sandbox.fork',
    label: 'Fork a running machine',
    group: 'Lifecycle',
    status: 'live',
    behaviour:
      'Captures a dirty-page snapshot of the parent and boots a full VM restore with live memory and running processes.',
  },
  {
    id: 'sandbox.exec',
    label: 'Command execution',
    group: 'Execution',
    status: 'live',
    behaviour:
      'Commands run in the guest through POST /commands with an explicit timeout, returning stdout, stderr, exit code and duration.',
  },
  {
    id: 'commands.background',
    label: 'Background commands',
    group: 'Execution',
    status: 'live',
    behaviour:
      'Start detached processes, list running processes, write to stdin, inspect retained output, and kill processes.',
  },
  {
    id: 'sandbox.code',
    label: 'Stateful kernel',
    group: 'Execution',
    status: 'live',
    behaviour:
      'Code runs in a persistent Jupyter kernel so state survives between submissions.',
  },
  {
    id: 'terminal.interactive',
    label: 'Interactive terminal',
    group: 'Execution',
    status: 'live',
    behaviour:
      'Interactive pseudo-terminal over WebSocket with live echo, signals, and automatic command fallback.',
  },
  {
    id: 'files.read',
    label: 'Read and write files',
    group: 'Filesystem',
    status: 'live',
    behaviour: 'Files are read and written through /files routes on absolute guest paths.',
  },
  {
    id: 'files.browse',
    label: 'Browse the filesystem',
    group: 'Filesystem',
    status: 'live',
    behaviour:
      'Browse directories, inspect stat metadata, create directories, rename, and remove files.',
  },
  {
    id: 'files.upload',
    label: 'Binary upload and download',
    group: 'Filesystem',
    status: 'live',
    behaviour:
      'Upload and download arbitrary binary payloads with real transfer progress bounded by deployment limits.',
  },
  {
    id: 'metrics.resources',
    label: 'CPU and memory metrics',
    group: 'Observability',
    status: 'live',
    behaviour:
      'Reads host cgroup CPU and memory metrics without waking paused MicroVMs.',
  },
  {
    id: 'logs.stream',
    label: 'Machine lifecycle log',
    group: 'Observability',
    status: 'degraded',
    behaviour:
      'Reads Cubelet lifecycle logs via GET /logs with periodic polling.',
    unblockedBy: 'A streaming log route upstream, and a level parameter on the query.',
  },
  {
    id: 'keys.machine',
    label: 'API keys',
    group: 'Platform',
    status: 'live',
    behaviour:
      'Project-scoped machine credentials (`cv_...`) with one-way digests, optional expiration, and instant revocation.',
  },
  {
    id: 'ports.forward',
    label: 'Preview URLs',
    group: 'Platform',
    status: 'live',
    behaviour:
      'Expose guest HTTP ports via public preview URLs or private-by-default signed preview tokens.',
  },
  {
    id: 'templates.catalogue',
    label: 'Template catalogue',
    group: 'Platform',
    status: 'live',
    behaviour:
      'List, build, rebuild, alias, capture, and delete bootable MicroVM templates and OCI images.',
  },
  {
    id: 'network.egress',
    label: 'Egress policy',
    group: 'Platform',
    status: 'live',
    behaviour:
      'Per-machine allow/deny lists, L7 rules, and secret header injection at the egress boundary.',
  },
  {
    id: 'volumes.persistent',
    label: 'Persistent volumes',
    group: 'Platform',
    status: 'live',
    behaviour:
      'Create, inspect, attach, hot-attach, detach, and delete persistent virtiofs volumes.',
  },
  {
    id: 'snapshots.catalogue',
    label: 'Snapshots',
    group: 'Lifecycle',
    status: 'live',
    behaviour:
      'Capture dirty-page snapshots with optional TTL, list snapshots, and roll back running machines.',
  },
  {
    id: 'snapshots.delete',
    label: 'Reclaim snapshots',
    group: 'Lifecycle',
    status: 'live',
    behaviour: 'Delete snapshots from the catalogue or machine panel.',
  },
  {
    id: 'webhooks.events',
    label: 'Webhooks',
    group: 'Platform',
    status: 'live',
    behaviour:
      'HMAC-SHA256 signed lifecycle webhooks with retries, secret rotation, and delivery history.',
  },
  {
    id: 'activity.audit',
    label: 'Activity history',
    group: 'Observability',
    status: 'degraded',
    behaviour:
      'Records actions taken in the current browser session.',
    unblockedBy: 'A server-side audit-event route.',
  },
  {
    id: 'agent.studio',
    label: 'Velos Agent',
    group: 'Platform',
    status: 'live',
    behaviour:
      'Headless AI coding agent running inside an isolated MicroVM with persistent conversation history and workspace browsing.',
  },
]

export function coreCapabilityById(id: string): Capability | undefined {
  return coreCapabilities.find((capability) => capability.id === id)
}

export function isCoreUsable(id: string): boolean {
  return coreCapabilityById(id)?.status !== 'unavailable'
}

import type { ManagedDatabaseState } from '@corevelos/contract'
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Loader2,
  PauseCircle,
  Trash2,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { Badge, type BadgeProps } from '../../components/ui/badge'

export interface DatabaseStateMeta {
  label: string
  variant: NonNullable<BadgeProps['variant']>
  icon: LucideIcon
  spinning?: boolean
  hint: string
}

export function databaseStateMeta(state: ManagedDatabaseState): DatabaseStateMeta {
  switch (state) {
    case 'running':
      return {
        label: 'Running',
        variant: 'running',
        icon: CheckCircle2,
        hint: 'MicroVM is live and accepting PostgreSQL connections.',
      }
    case 'paused':
      return {
        label: 'Paused',
        variant: 'paused',
        icon: PauseCircle,
        hint: 'Warm-paused with zero compute cost; wakes automatically on the next TCP connection.',
      }
    case 'archived':
      return {
        label: 'Archived',
        variant: 'info',
        icon: Archive,
        hint: 'Cold-archived in S3/R2 object storage (0 B host NVMe); rehydrates automatically on connect.',
      }
    case 'provisioning':
      return {
        label: 'Provisioning',
        variant: 'pausing',
        icon: Loader2,
        spinning: true,
        hint: 'Booting PostgreSQL 17 MicroVM and initializing storage.',
      }
    case 'pausing':
      return {
        label: 'Pausing',
        variant: 'pausing',
        icon: Loader2,
        spinning: true,
        hint: 'Flushing WAL checkpoint and freezing VM memory.',
      }
    case 'resuming':
      return {
        label: 'Waking',
        variant: 'pausing',
        icon: Loader2,
        spinning: true,
        hint: 'Thawing paused MicroVM memory snapshot.',
      }
    case 'archiving':
      return {
        label: 'Archiving',
        variant: 'pausing',
        icon: Loader2,
        spinning: true,
        hint: 'Uploading final backup to object storage and reclaiming VM compute.',
      }
    case 'restoring':
      return {
        label: 'Restoring',
        variant: 'pausing',
        icon: Loader2,
        spinning: true,
        hint: 'Hydrating PostgreSQL data from S3/R2 backup.',
      }
    case 'deleting':
      return {
        label: 'Deleting',
        variant: 'neutral',
        icon: Trash2,
        hint: 'Stopping VM and removing database metadata.',
      }
    case 'deleted':
      return {
        label: 'Deleted',
        variant: 'neutral',
        icon: Trash2,
        hint: 'Database has been removed.',
      }
    case 'error':
      return {
        label: 'Error',
        variant: 'error',
        icon: AlertTriangle,
        hint: 'Database encountered a lifecycle fault.',
      }
  }
}

export function DatabaseStateBadge({ state }: { state: ManagedDatabaseState }) {
  const meta = databaseStateMeta(state)
  const Icon = meta.icon
  return (
    <Badge variant={meta.variant} title={meta.hint}>
      <Icon className={meta.spinning ? 'size-3 animate-spin' : 'size-3'} aria-hidden />
      {meta.label}
    </Badge>
  )
}

export function formatComputeLabel(cpuMilli: number, memoryMib: number): string {
  const vcpu = cpuMilli >= 1000 ? `${(cpuMilli / 1000).toFixed(cpuMilli % 1000 === 0 ? 0 : 1)} vCPU` : `${cpuMilli}m`
  const mem = memoryMib >= 1024 ? `${(memoryMib / 1024).toFixed(memoryMib % 1024 === 0 ? 0 : 1)} GiB` : `${memoryMib} MiB`
  return `${vcpu} · ${mem}`
}

export function formatStorageMib(mib: number): string {
  if (mib >= 1024) return `${(mib / 1024).toFixed(mib % 1024 === 0 ? 0 : 1)} GiB`
  return `${mib} MiB`
}

export function formatIdleDuration(seconds: number): string {
  if (seconds <= 0) return 'Off'
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86400)}d`
}

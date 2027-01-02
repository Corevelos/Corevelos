import {
  Building2,
  Bot,
  CalendarClock,
  Camera,
  Database,
  Gauge,
  GitBranch,
  HardDrive,
  KeyRound,
  Layers,
  MessageSquare,
  Receipt,
  Server,
  Settings,
  ShieldCheck,
  Webhook,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

/**
 * The console's sections, in one list.
 *
 * Shared by the rail, the mobile drawer and the command palette so the three cannot
 * disagree about what the console contains — a palette missing a page an operator can
 * see in the rail is worse than no palette.
 */

export interface NavEntry {
  to: string
  label: string
  icon: LucideIcon
  badge?: string
}

export const CORE_NAV: readonly NavEntry[] = [
  { to: '/machines', label: 'Machines', icon: Server },
  { to: '/templates', label: 'Templates', icon: Layers },
  { to: '/databases', label: 'Databases', icon: Database },
  { to: '/volumes', label: 'Volumes', icon: HardDrive },
  { to: '/snapshots', label: 'Snapshots', icon: Camera },
  { to: '/agents', label: 'Agents', icon: MessageSquare },
  { to: '/swarms', label: 'Swarms', icon: GitBranch },
  { to: '/credentials', label: 'Credentials', icon: ShieldCheck },
  { to: '/keys', label: 'API keys', icon: KeyRound },
  { to: '/webhooks', label: 'Webhooks', icon: Webhook },
  { to: '/schedules', label: 'Schedules', icon: CalendarClock },
  { to: '/velos-ai', label: 'Velos Agent', icon: Bot },
  { to: '/settings', label: 'Settings', icon: Settings },
]

export const CLOUD_EXTRA_NAV: readonly NavEntry[] = [
  { to: '/usage', label: 'Usage', icon: Gauge },
  { to: '/billing', label: 'Billing', icon: Receipt },
  { to: '/organization', label: 'Organization', icon: Building2 },
]

export const NAV: readonly NavEntry[] = [
  { to: '/machines', label: 'Machines', icon: Server },
  { to: '/templates', label: 'Templates', icon: Layers },
  { to: '/databases', label: 'Databases', icon: Database },
  { to: '/volumes', label: 'Volumes', icon: HardDrive },
  { to: '/snapshots', label: 'Snapshots', icon: Camera },
  { to: '/agents', label: 'Agents', icon: MessageSquare },
  { to: '/swarms', label: 'Swarms', icon: GitBranch },
  { to: '/credentials', label: 'Credentials', icon: ShieldCheck },
  { to: '/keys', label: 'API keys', icon: KeyRound },
  { to: '/webhooks', label: 'Webhooks', icon: Webhook },
  { to: '/schedules', label: 'Schedules', icon: CalendarClock },
  { to: '/usage', label: 'Usage', icon: Gauge },
  { to: '/billing', label: 'Billing', icon: Receipt },
  { to: '/organization', label: 'Organization', icon: Building2 },
  { to: '/velos-ai', label: 'Velos Agent', icon: Bot },
  { to: '/settings', label: 'Settings', icon: Settings },
]

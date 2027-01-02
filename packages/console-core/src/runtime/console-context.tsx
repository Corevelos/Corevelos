import { createContext, useContext, type ReactNode } from 'react'
import type { HostedRelease, HostedService, Project, SandboxDetailDto } from '@corevelos/contract'

import type { NavEntry } from '../components/layout/nav'

/**
 * Core console route paths shared across OSS and Cloud shells.
 * Cloud-only paths (`/billing`, `/usage`, `/organization`, `/auth/*`) are
 * supplied exclusively by the Cloud shell via `extraNavItems` and slots.
 */
export type CoreRoutePath =
  | '/machines'
  | '/machines/$sandboxId'
  | '/templates'
  | '/volumes'
  | '/snapshots'
  | '/hosting'
  | '/keys'
  | '/webhooks'
  | '/schedules'
  | '/agents'
  | '/swarms'
  | '/credentials'
  | '/velos-ai'
  | '/settings'

export interface ConsoleFeatureFlags {
  /** Multi-organization workspace switching (disabled in single-tenant self-hosted mode). */
  multiWorkspace: boolean
  /** Billing, usage, hourly burn rate, and run-cost UI (Cloud SaaS only). */
  billing: boolean
  /** Per-key managed AI Gateway model access toggle (`aiAccess`; Cloud SaaS only). */
  managedAiKeys: boolean
  /** Bring-Your-Own-Credentials (BYOC) LLM provider keys for Velos AI (OSS self-host). */
  velosByoc: boolean
  /** Monthly USD spend-cap fields on project settings (Cloud SaaS only). */
  projectSpendCaps: boolean
  /** Team member assignment tab on project settings (Cloud SaaS only). */
  projectMembers: boolean
}

export interface ConsoleSessionInfo {
  authenticated: boolean
  /** Logical workspace scope (`'local'` in OSS; `orgId ?? sub` in Cloud). */
  scopeId: string | null
  actorLabel: string | null
  signOut: () => void
}

export interface ConsoleSlots {
  /** Top-of-shell banner (Cloud: ImpersonationBanner; OSS: omitted). */
  topBanner?: ReactNode
  /** Header workspace/project control (Cloud: Org + Project WorkspaceSwitcher; OSS: lightweight ProjectPicker). */
  headerWorkspace?: ReactNode
  /** Sidebar footer account menu (Cloud: AccountMenu with org/billing links; OSS: local admin sign-out). */
  accountMenu?: ReactNode | ((props: { onNavigate?: () => void }) => ReactNode)
  /** Optional billing/usage rows injected into Sandbox Inspector Overview. */
  sandboxInspectorRows?: (sandbox: SandboxDetailDto) => ReactNode
  /** Optional cost estimate section injected into the Create VM launch summary rail. */
  createVmCostSummary?: (props: {
    cpuMilli: number | undefined
    memoryMib: number | undefined
    diskMib?: number | undefined
    unlimited: boolean
    timeoutSeconds: number | undefined
  }) => ReactNode
  /** Optional cost estimate & tier-cap notice injected into Deploy App, Resize, and Catalog summary rails. */
  deployAppCostSummary?: (props: {
    cpuMilli: number | undefined
    memoryMib: number | undefined
    diskMib?: number | undefined
    isGitHub?: boolean
    compact?: boolean
  }) => ReactNode
  /** Optional cost estimate & tier-cap notice injected into the Create Database summary rail and Settings resize card. */
  createDatabaseCostSummary?: (props: {
    cpuMilli: number | undefined
    memoryMib: number | undefined
    storageMib?: number | undefined
    autoPause: boolean
    coldArchiveEnabled: boolean
    compact?: boolean
  }) => ReactNode
  /** Optional detail/usage panel rendered above the API key table when a key is selected. */
  keyDetailPanel?: (props: {
    keyId: string
    filter: Record<string, string | undefined>
    onFilterChange: (patch: Record<string, string | undefined>) => void
    onClose: () => void
  }) => ReactNode
  /** Optional extra security rows injected into Settings -> Security. */
  settingsSecurityExtra?: ReactNode
  /** Optional Cloud Workspace switcher & org link section in Settings -> Workspace. */
  settingsWorkspaceSection?: ReactNode
  /** Optional project usage spend row in Settings -> Projects -> Detail. */
  projectUsageRow?: (projectId: string) => ReactNode
  /** Optional project members access tab in Settings -> Projects -> Detail. */
  projectMembersTab?: (project: Project) => ReactNode
  /** Optional extra controls rendered inside the live Desktop Studio header bar. */
  desktopHeaderExtra?: (props: { sandboxId: string; paused: boolean; onConfigured?: () => void }) => ReactNode
  /** Optional action rendered on failed deployments in the Releases panel. */
  releaseFailureAction?: (props: {
    service: HostedService
    release: HostedRelease
    variant: 'row' | 'alert'
    onRetryRuntime?: () => void
    onRedeploy?: () => void
  }) => ReactNode
}

export interface ConsoleNavigateOptions {
  to?: string
  params?: Record<string, string>
  search?: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>)
  hash?: string
  replace?: boolean
}

/**
 * Named resource-creation or metered workload actions that a host console shell
 * may intercept before opening a creation flow or dispatching a mutation.
 */
export type ConsoleUsageAction =
  | 'create-vm'
  | 'deploy-app'
  | 'build-template'
  | 'create-database'
  | 'wake-database'
  | 'branch-database'
  | 'backup-database'
  | 'velos-agent'
  | 'create-volume'
  | 'create-snapshot'
  | 'create-schedule'
  | 'resume-sandbox'
  | 'fork-sandbox'

export interface ConsoleRuntimeConfig {
  edition: 'oss' | 'cloud'
  features: ConsoleFeatureFlags
  session?: ConsoleSessionInfo
  /** Full navigation items rendered in NavRail (defaults to edition-appropriate list). */
  navItems?: readonly NavEntry[]
  /** Extra leader shortcuts merged under `g <key>` in AppShell (e.g. `b` -> `/billing` in Cloud). */
  extraLeaderShortcuts?: Record<string, () => void>
  /** Named UI slots for shell-specific chrome without Cloud imports in core components. */
  slots?: ConsoleSlots
  /** Optional router navigation override (defaults to TanStack Router's `useNavigate`). */
  navigate?: (options: ConsoleNavigateOptions) => void
  /**
   * Optional host-supplied pre-flight check invoked before opening a creation
   * workflow or triggering resource usage. Returning `false` cancels the default
   * handler so the host shell can present its own prompt or upgrade flow.
   */
  guardUsageAction?: (action: ConsoleUsageAction) => boolean
}

export const DEFAULT_CLOUD_FEATURES: ConsoleFeatureFlags = {
  multiWorkspace: true,
  billing: true,
  managedAiKeys: true,
  velosByoc: false,
  projectSpendCaps: true,
  projectMembers: true,
}

export const DEFAULT_OSS_FEATURES: ConsoleFeatureFlags = {
  multiWorkspace: false,
  billing: false,
  managedAiKeys: false,
  velosByoc: true,
  projectSpendCaps: false,
  projectMembers: false,
}

const DEFAULT_RUNTIME: ConsoleRuntimeConfig = {
  edition: 'cloud',
  features: DEFAULT_CLOUD_FEATURES,
}

const ConsoleRuntimeContext = createContext<ConsoleRuntimeConfig>(DEFAULT_RUNTIME)

export function ConsoleProvider({
  value,
  children,
}: {
  value: ConsoleRuntimeConfig
  children?: ReactNode
}) {
  return <ConsoleRuntimeContext.Provider value={value}>{children}</ConsoleRuntimeContext.Provider>
}

export function useConsoleRuntime(): ConsoleRuntimeConfig {
  return useContext(ConsoleRuntimeContext)
}

export function useConsoleFeatures(): ConsoleFeatureFlags {
  return useContext(ConsoleRuntimeContext).features
}

export function useConsoleSlots(): ConsoleSlots {
  return useContext(ConsoleRuntimeContext).slots ?? {}
}

const allowAllUsageActions = (): boolean => true

export function useUsageGuard(): (action: ConsoleUsageAction) => boolean {
  return useContext(ConsoleRuntimeContext).guardUsageAction ?? allowAllUsageActions
}

import { useConsoleNavigate } from '../../runtime/console-link'
import {
  Server,
  Network,
  CalendarClock,
  Camera,
  Check,
  FolderKanban,
  Gauge,
  GitBranch,
  HardDrive,
  Keyboard,
  KeyRound,
  Layers,
  Link2,
  LogOut,
  MessageSquare,
  Monitor,
  Moon,
  Plus,
  Receipt,
  RefreshCw,
  Settings,
  Building2,
  Bot,
  ShieldCheck,
  Sun,
  Webhook,
} from 'lucide-react'
import { useMemo } from 'react'
import { toast } from 'sonner'

import type { CommandEntry } from '../ui/command'
import { CommandPaletteDialog } from '../ui/command'
import { useSandboxes } from '../../lib/api/core-hooks'
import {
  refreshConsoleSession,
  signOutConsoleSession,
  useConsoleSessionStore,
} from '../../runtime/session-bridge'
import { formatRelative, truncateId } from '../../lib/format'
import { usePreferences } from '../../lib/preferences'
import type { ThemePreference } from '../../lib/preferences'
import { useQueryClient } from '@tanstack/react-query'
import { useUiStore } from '../../lib/ui-store'
import { useConsoleFeatures, useUsageGuard } from '../../runtime/console-context'

import { KeySequence } from './shortcuts-dialog'

/**
 * Every navigation and every global action, reachable by typing.
 *
 * Built on the same dialog primitive and the same intents as the rest of the console
 * rather than on a parallel command layer: each entry here calls exactly what a page's
 * own button calls, so there is no second implementation of "create a sandbox" to drift.
 *
 * The fleet is listed in full when it is loaded — not the first N — because a palette
 * that quietly omits sandboxes is a palette that fails at the one moment it is most
 * useful: searching an id that is nowhere on the current page. The list is only fetched
 * while the palette is open.
 */
export function CommandPalette() {
  const features = useConsoleFeatures()
  const guardUsage = useUsageGuard()
  const open = useUiStore((state) => state.paletteOpen)
  const setPaletteOpen = useUiStore((state) => state.setPaletteOpen)
  const setShortcutsOpen = useUiStore((state) => state.setShortcutsOpen)
  const openDialog = useUiStore((state) => state.openDialog)

  const navigate = useConsoleNavigate()
  const queryClient = useQueryClient()
  const theme = usePreferences((state) => state.theme)
  const setTheme = usePreferences((state) => state.setTheme)
  const renewable = useConsoleSessionStore((state) => state.renewable)
  const signOut = signOutConsoleSession

  const fleet = useSandboxes({}, { enabled: open })

  const entries = useMemo<readonly CommandEntry[]>(() => {
    const themeEntry = (value: ThemePreference, label: string, icon: typeof Sun): CommandEntry => ({
      id: `theme-${value}`,
      label,
      group: 'Appearance',
      keywords: ['theme', 'appearance', 'dark', 'light', 'contrast'],
      icon,
      hint: theme === value ? <Check className="size-3.5 text-brand-500" /> : undefined,
      run: () => setTheme(value),
    })

    const navigation: CommandEntry[] = [
      {
        id: 'go-sandboxes',
        label: 'Machines',
        group: 'Go to',
        keywords: ['home', 'dashboard', 'vm', 'microvm', 'fleet', 'running', 'sandbox'],
        icon: Server,
        hint: <KeySequence keys={['G', 'then', 'M']} />,
        run: () => void navigate({ to: '/machines' }),
      },
      {
        id: 'go-quickstart',
        label: 'Quickstart',
        group: 'Go to',
        keywords: ['onboarding', 'setup', 'getting started', 'mcp', 'agent'],
        icon: Server,
        run: () => void navigate({ to: '/machines', search: { quickstart: true } }),
      },
      {
        id: 'go-applications',
        label: 'Applications',
        group: 'Go to',
        keywords: ['hosting', 'services', 'domains', 'https', 'private', 'tcp'],
        icon: Network,
        run: () => void navigate({ to: '/machines', hash: 'applications' }),
      },
      {
        id: 'go-projects',
        label: 'Project settings',
        group: 'Go to',
        keywords: ['workspace', 'container', 'members', 'limits', 'budget'],
        icon: FolderKanban,
        run: () => void navigate({ to: '/settings', search: { section: 'projects' } }),
      },
      {
        id: 'go-templates',
        label: 'Templates',
        group: 'Go to',
        keywords: ['image', 'build', 'dockerfile'],
        icon: Layers,
        hint: <KeySequence keys={['G', 'then', 'T']} />,
        run: () => void navigate({ to: '/templates' }),
      },
      {
        id: 'go-volumes',
        label: 'Volumes',
        group: 'Go to',
        keywords: ['storage', 'disk', 'persistent'],
        icon: HardDrive,
        run: () => void navigate({ to: '/volumes' }),
      },
      {
        id: 'go-snapshots',
        label: 'Snapshots',
        group: 'Go to',
        keywords: ['checkpoint', 'rollback', 'memory'],
        icon: Camera,
        run: () => void navigate({ to: '/snapshots' }),
      },
      {
        id: 'go-keys',
        label: 'API keys',
        group: 'Go to',
        keywords: ['credential', 'token', 'machine', 'attribution'],
        icon: KeyRound,
        hint: <KeySequence keys={['G', 'then', 'K']} />,
        run: () => void navigate({ to: '/keys' }),
      },
      {
        id: 'go-webhooks',
        label: 'Webhooks',
        group: 'Go to',
        keywords: ['lifecycle', 'events', 'delivery', 'signed', 'callback'],
        icon: Webhook,
        hint: <KeySequence keys={['G', 'then', 'W']} />,
        run: () => void navigate({ to: '/webhooks' }),
      },
      {
        id: 'go-schedules',
        label: 'Schedules',
        group: 'Go to',
        keywords: ['cron', 'scheduled', 'recurring', 'nightly', 'timer'],
        icon: CalendarClock,
        hint: <KeySequence keys={['G', 'then', 'C']} />,
        run: () => void navigate({ to: '/schedules' }),
      },
      {
        id: 'go-agents',
        label: 'Agents',
        group: 'Go to',
        keywords: ['coding agent', 'claude code', 'codex', 'opencode', 'conversation', 'prompt'],
        icon: MessageSquare,
        detail: 'coding agents',
        hint: <KeySequence keys={['G', 'then', 'A']} />,
        run: () => void navigate({ to: '/agents' }),
      },
      {
        id: 'go-swarms',
        label: 'Agent swarms',
        group: 'Go to',
        keywords: ['parallel', 'workers', 'fork', 'patches', 'fan out', 'tasks', 'integrate'],
        icon: GitBranch,
        detail: 'parallel workers',
        hint: <KeySequence keys={['G', 'then', 'R']} />,
        run: () => void navigate({ to: '/swarms' }),
      },
      {
        id: 'go-credentials',
        label: 'Agent credentials',
        group: 'Go to',
        keywords: ['api key', 'subscription', 'claude', 'chatgpt', 'oauth', 'login', 'profile'],
        icon: ShieldCheck,
        detail: 'profiles & sign-in',
        hint: <KeySequence keys={['G', 'then', 'D']} />,
        run: () => void navigate({ to: '/credentials' }),
      },
      ...(features.billing
        ? [
            {
              id: 'go-billing',
              label: 'Billing overview',
              group: 'Go to',
              keywords: ['cost', 'spend', 'estimate', 'money'],
              icon: Receipt,
              hint: <KeySequence keys={['G', 'then', 'B']} />,
              run: () => void navigate({ to: '/billing' }),
            },
            {
              id: 'go-usage',
              label: 'Usage',
              group: 'Go to',
              keywords: ['meter', 'ledger', 'vcpu', 'memory', 'storage', 'billing'],
              icon: Gauge,
              run: () => void navigate({ to: '/usage' }),
            },
          ]
        : []),
      {
        id: 'go-velos-ai',
        label: 'Velos Agent',
        group: 'Go to',
        keywords: ['agent', 'velos', 'chat', 'opencode', 'assistant', 'ai'],
        icon: Bot,
        detail: 'agent chat',
        run: () => void navigate({ to: '/velos-ai' }),
      },
      ...(features.multiWorkspace
        ? [
            {
              id: 'go-organization',
              label: 'Organization',
              group: 'Go to',
              keywords: ['team', 'members', 'invitations', 'roles', 'plan'],
              icon: Building2,
              run: () => void navigate({ to: '/organization' }),
            },
          ]
        : []),
      {
        id: 'go-settings',
        label: 'Settings',
        group: 'Go to',
        keywords: ['capabilities', 'connection', 'session', 'intents', 'theme'],
        icon: Settings,
        run: () => void navigate({ to: '/settings' }),
      },
    ]

    const create: CommandEntry[] = [
      {
        id: 'new-sandbox',
        label: 'Create a VM',
        group: 'Create',
        keywords: ['start', 'boot', 'run', 'create', 'vm', 'machine'],
        icon: Plus,
        hint: <KeySequence keys={['mod', 'Shift', 'N']} />,
        run: () => {
          if (!guardUsage('create-vm')) return
          void navigate({ to: '/machines', search: { create: 'vm' } })
        },
      },
      {
        id: 'build-template',
        label: 'Build a template',
        group: 'Create',
        keywords: ['image', 'dockerfile', 'create'],
        icon: Layers,
        run: () => {
          if (!guardUsage('build-template')) return
          openDialog('build-template')
        },
      },
      {
        id: 'new-volume',
        label: 'New volume',
        group: 'Create',
        keywords: ['storage', 'disk', 'create'],
        icon: HardDrive,
        run: () => {
          if (!guardUsage('create-volume')) return
          openDialog('create-volume')
        },
      },
      {
        id: 'new-key',
        label: 'New API key',
        group: 'Create',
        keywords: ['credential', 'token', 'secret', 'machine', 'create'],
        icon: KeyRound,
        run: () => openDialog('create-key'),
      },
    ]

    const sandboxes: CommandEntry[] = (fleet.data ?? []).map((sandbox) => {
      const started = formatRelative(sandbox.startedAt)
      return {
        id: `sandbox-${sandbox.sandboxId}`,
        label: sandbox.metadata.name?.trim() || truncateId(sandbox.sandboxId, 16, 6),
        group: 'Open machine',
        keywords: [sandbox.metadata.name ?? '', sandbox.sandboxId, sandbox.template, sandbox.alias ?? '', sandbox.state],
        icon: Server,
        detail: sandbox.alias ?? sandbox.template,
        hint: started === null ? sandbox.state : `${sandbox.state} · ${started}`,
        run: () =>
          void navigate({
            to: '/machines/$sandboxId',
            params: { sandboxId: sandbox.sandboxId },
            search: { tab: 'overview' },
          }),
      }
    })

    const actions: CommandEntry[] = [
      {
        id: 'refresh-all',
        label: 'Refresh every panel',
        group: 'Actions',
        keywords: ['reload', 'refetch', 'invalidate', 'stale'],
        icon: RefreshCw,
        run: () => void queryClient.invalidateQueries(),
      },
      {
        id: 'copy-link',
        label: 'Copy a link to this page',
        group: 'Actions',
        keywords: ['url', 'share', 'clipboard', 'deep link'],
        icon: Link2,
        run: () => {
          void navigator.clipboard
            .writeText(globalThis.location.href)
            .then(() => toast.success('Link copied. It carries this page’s filters with it.'))
            .catch(() => toast.error('The browser refused clipboard access.'))
        },
      },
      {
        id: 'shortcuts',
        label: 'Keyboard shortcuts',
        group: 'Actions',
        keywords: ['keys', 'help', 'bindings'],
        icon: Keyboard,
        hint: <KeySequence keys={['?']} />,
        run: () => setShortcutsOpen(true),
      },
    ]

    const session: CommandEntry[] = [
      ...(renewable
        ? [
            {
              id: 'renew-session',
              label: 'Renew session now',
              group: 'Session',
              keywords: ['token', 'refresh', 'expiry'],
              icon: RefreshCw,
              run: () => void refreshConsoleSession(),
            } satisfies CommandEntry,
          ]
        : []),
      {
        id: 'sign-out',
        label: 'Sign out',
        group: 'Session',
        keywords: ['logout', 'leave', 'exit'],
        icon: LogOut,
        destructive: true,
        run: () => signOut(),
      },
    ]

    return [
      ...navigation,
      ...create,
      ...sandboxes,
      ...actions,
      themeEntry('dark', 'Theme: dark', Moon),
      themeEntry('light', 'Theme: light (Beta)', Sun),
      themeEntry('system', 'Theme: match the system', Monitor),
      ...session,
    ]
  }, [
    features.billing,
    features.multiWorkspace,
    fleet.data,
    guardUsage,
    navigate,
    openDialog,
    queryClient,
    renewable,
    setShortcutsOpen,
    setTheme,
    signOut,
    theme,
  ])

  return (
    <CommandPaletteDialog
      open={open}
      onOpenChange={setPaletteOpen}
      entries={entries}
      footer={
        fleet.isLoading
          ? 'Loading the fleet…'
          : fleet.isError
            ? 'The fleet could not be listed'
            : `${fleet.data?.length ?? 0} ${fleet.data?.length === 1 ? 'machine' : 'machines'}`
      }
    />
  )
}

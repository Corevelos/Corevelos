import {
  ArrowUpRight,
  Building2,
  FolderKanban,
  Check,
  Keyboard,
  Laptop,
  LogOut,
  Moon,
  Palette,
  ShieldCheck,
  Sun,
  UserRound,
  type LucideIcon,
} from 'lucide-react'

import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { VelosByocCredentialsPanel } from '../velos/byoc-credentials-panel'
import { usePreferences, type ThemePreference } from '../../lib/preferences'
import { useUiStore } from '../../lib/ui-store'
import { cn } from '../../lib/utils'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import { signOutConsoleSession, useConsoleSessionStore } from '../../runtime/session-bridge'

import { ProjectsSettings } from './projects-settings'
import { SETTINGS_SECTIONS, signInLabel, type SettingsSectionId } from './settings-model'
import { SettingRow, SettingsSection } from './settings-section'

const SECTION_ICONS: Record<SettingsSectionId, LucideIcon> = {
  account: UserRound,
  security: ShieldCheck,
  preferences: Palette,
  workspace: Building2,
  projects: FolderKanban,
}

const SECTION_VIEWS: Record<SettingsSectionId, () => React.JSX.Element> = {
  account: AccountSettings,
  security: SecuritySettings,
  preferences: PreferenceSettings,
  workspace: WorkspaceSettings,
  projects: ProjectsSettings,
}

export function SettingsPage({ section }: { section: SettingsSectionId }) {
  const features = useConsoleFeatures()
  const visibleSections = SETTINGS_SECTIONS.filter(
    (entry) => entry.id !== 'workspace' || features.multiWorkspace,
  )
  const effectiveSection = visibleSections.some((entry) => entry.id === section)
    ? section
    : visibleSections[0]!.id
  const selected = visibleSections.find((entry) => entry.id === effectiveSection)!
  const Content = SECTION_VIEWS[effectiveSection]

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-6xl px-4 py-7 sm:px-8 sm:py-9">
        <header className="mb-7 border-b border-border-subtle pb-6">
          <h1 className="text-2xl font-semibold tracking-tight text-text-primary">Settings</h1>
          <p className="mt-2 text-sm text-text-muted">
            {features.multiWorkspace
              ? 'Your account, your preferences, your workspace.'
              : 'Your account, preferences, projects, and Velos Agent credentials.'}
          </p>
        </header>
        <div className="grid min-w-0 gap-7 lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-12">
          <nav aria-label="Settings sections" className="self-start lg:sticky lg:top-6">
            <ul className="grid grid-cols-2 gap-1 rounded-xl border border-border-subtle p-1.5 sm:grid-cols-3 lg:grid-cols-1">
              {visibleSections.map((entry) => {
                const Icon = SECTION_ICONS[entry.id]
                const active = effectiveSection === entry.id
                return (
                  <li key={entry.id}>
                    <ConsoleLink
                      to="/settings"
                      search={{ section: entry.id }}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                        active
                          ? 'bg-surface-selected text-text-primary'
                          : 'text-text-muted hover:bg-surface-hover hover:text-text-primary',
                      )}
                    >
                      <Icon
                        className={cn('size-4 shrink-0', active && 'text-brand-500')}
                        aria-hidden
                      />
                      {entry.label}
                    </ConsoleLink>
                  </li>
                )
              })}
            </ul>
          </nav>
          <div key={effectiveSection} aria-labelledby={`settings-${effectiveSection}`} className="min-w-0">
            <header className="mb-6">
              <h2
                id={`settings-${effectiveSection}`}
                className="text-lg font-semibold tracking-tight text-text-primary"
              >
                {selected.label}
              </h2>
              <p className="mt-1 text-sm leading-relaxed text-text-muted">{selected.description}</p>
            </header>
            <div className="flex flex-col gap-6">
              <Content />
              {effectiveSection === 'account' && features.velosByoc ? (
                <VelosByocCredentialsPanel />
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function AccountSettings() {
  const name = useConsoleSessionStore((state) => state.actorName)
  const email = useConsoleSessionStore((state) => state.actorEmail)
  const emailVerified = useConsoleSessionStore((state) => state.emailVerified)
  return (
    <SettingsSection
      title="Personal details"
      description="These details come from the account you use to sign in."
    >
      <div className="flex items-center gap-4 px-5 py-6 sm:px-6">
        <div
          className="flex size-12 shrink-0 items-center justify-center rounded-full bg-surface-selected text-brand-500"
          aria-hidden
        >
          <UserRound className="size-6" />
        </div>
        <div className="min-w-0">
          <p className="break-words text-base font-semibold text-text-primary">
            {name || 'Your account'}
          </p>
          <p className="mt-0.5 break-all text-sm text-text-muted">{email || 'Signed in'}</p>
        </div>
      </div>
      <SettingRow title="Name" description="Your name on your sign-in account.">
        <p className="break-words text-sm text-text-secondary">{name || 'Not provided'}</p>
      </SettingRow>
      <SettingRow title="Email address" description="The email associated with your account.">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all text-sm text-text-secondary">{email || 'Not provided'}</span>
          {emailVerified ? (
            <Badge variant="running">
              <Check className="size-3" aria-hidden />
              Verified
            </Badge>
          ) : null}
        </div>
      </SettingRow>
    </SettingsSection>
  )
}

function SecuritySettings() {
  const slots = useConsoleSlots()
  const method = useConsoleSessionStore((state) => state.authenticationMethod)

  return (
    <>
      <SettingsSection title="Sign-in & access">
        <SettingRow title="Sign-in method" description="How you signed in to this account.">
          <span className="text-sm text-text-secondary">{signInLabel(method)}</span>
        </SettingRow>
        {slots.settingsSecurityExtra ?? null}
        <SettingRow
          title="API keys"
          description="Review and revoke keys that give applications access to your workspace."
        >
          <Button asChild size="sm">
            <ConsoleLink to="/keys" search={{}}>
              Manage keys
              <ArrowUpRight aria-hidden />
            </ConsoleLink>
          </Button>
        </SettingRow>
      </SettingsSection>
      <SettingsSection title="This browser">
        <SettingRow
          title="Sign out"
          description="End your session on this browser. Your running machines will keep running."
        >
          <Button size="sm" variant="outline" onClick={() => signOutConsoleSession()}>
            <LogOut aria-hidden />
            Sign out
          </Button>
        </SettingRow>
      </SettingsSection>
    </>
  )
}

const THEMES: readonly { value: ThemePreference; label: string; beta?: boolean; Icon: LucideIcon }[] = [
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'light', label: 'Light', beta: true, Icon: Sun },
  { value: 'system', label: 'Device default', Icon: Laptop },
]

function PreferenceSettings() {
  const theme = usePreferences((state) => state.theme)
  const setTheme = usePreferences((state) => state.setTheme)
  const setShortcutsOpen = useUiStore((state) => state.setShortcutsOpen)

  return (
    <>
      <SettingsSection
        title="Appearance"
        description="Choose a theme. Changes apply immediately in this browser."
      >
        <fieldset className="grid grid-cols-1 gap-3 px-5 py-5 sm:grid-cols-3 sm:px-6">
          <legend className="sr-only">Theme</legend>
          {THEMES.map(({ value, label, beta, Icon }) => (
            <label key={value} className="min-w-0 cursor-pointer">
              <input
                type="radio"
                name="settings-theme"
                value={value}
                checked={theme === value}
                onChange={() => setTheme(value)}
                className="peer sr-only"
              />
              <span className="flex flex-col gap-4 rounded-lg border border-border-default p-3 transition-colors hover:border-border-strong peer-checked:border-brand-500 peer-checked:bg-surface-selected peer-focus-visible:outline-2 peer-focus-visible:outline-focus-ring peer-focus-visible:outline-offset-2">
                <span
                  aria-hidden
                  className={cn(
                    'flex h-16 overflow-hidden rounded-md border border-border-subtle',
                    value === 'light'
                      ? 'bg-ink-100'
                      : value === 'system'
                        ? 'bg-linear-to-r from-ink-950 from-50% to-ink-100 to-50%'
                        : 'bg-ink-950',
                  )}
                >
                  <span
                    className={cn(
                      'w-1/4 border-r border-border-subtle p-2',
                      value === 'light' ? 'bg-ink-200' : 'bg-ink-900',
                    )}
                  >
                    <span className="block h-1 w-full rounded-xs bg-brand-500" />
                  </span>
                  <span className="flex flex-1 flex-col gap-1.5 p-2.5">
                    <span
                      className={cn(
                        'h-1 w-3/4 rounded-xs',
                        value === 'light' ? 'bg-ink-400' : 'bg-ink-700',
                      )}
                    />
                    <span
                      className={cn(
                        'h-1 w-1/2 rounded-xs',
                        value === 'light' ? 'bg-ink-300' : 'bg-ink-800',
                      )}
                    />
                    <span className="mt-auto h-2 w-1/3 rounded-sm bg-primary" />
                  </span>
                </span>
                <span className="flex items-center gap-2 text-sm font-medium text-text-primary">
                  <Icon className="size-4 shrink-0 text-text-muted" aria-hidden />
                  <span>{label}</span>
                  {beta ? (
                    <span className="text-xs font-medium tracking-wide text-tone-brand">Beta</span>
                  ) : null}
                  {theme === value ? (
                    <Check className="ml-auto size-4 shrink-0 text-brand-500" aria-hidden />
                  ) : null}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      </SettingsSection>
      <SettingsSection title="Keyboard">
        <SettingRow
          title="Keyboard shortcuts"
          description="Move around the console and get things done faster."
        >
          <Button size="sm" onClick={() => setShortcutsOpen(true)}>
            <Keyboard aria-hidden />
            View shortcuts
          </Button>
        </SettingRow>
      </SettingsSection>
    </>
  )
}

function WorkspaceSettings() {
  const slots = useConsoleSlots()
  if (slots.settingsWorkspaceSection !== undefined) {
    return <>{slots.settingsWorkspaceSection}</>
  }
  return (
    <SettingsSection title="Workspace">
      <p className="px-5 py-5 text-sm leading-relaxed text-text-muted sm:px-6">
        Single-workspace self-hosted mode. Organize machines, hosted apps, and API keys using
        Projects.
      </p>
    </SettingsSection>
  )
}

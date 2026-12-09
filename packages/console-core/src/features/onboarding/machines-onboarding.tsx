import { ConsoleLink } from '../../runtime/console-link'
import { useConsoleRuntime } from '../../runtime/console-context'
import { ArrowRight, Bot, Layers, Plus, Rocket, Terminal } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ApiKeyInfo, TemplateSummary } from '@corevelos/contract'

import { Button } from '../../components/ui/button'
import { copyText } from '../../components/ui/copy-button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { cn } from '../../lib/utils'

import {
  DEPLOY_PRESETS,
  MACHINE_PRESETS,
  ONBOARDING_HEADER,
  buildCodingAgentPrompt,
  resolveCodingAgentEndpoints,
  resolveWorkloadTemplateId,
  type CreateMachinePreset,
  type DeployApplicationPreset,
} from './onboarding-config'

export interface MachineOnboardingHandlers {
  onDeployPreset: (preset: DeployApplicationPreset) => void
  onMachinePreset: (preset: CreateMachinePreset, templateId: string) => void
  onSkipOnboarding?: () => void
}

const AGENT_PLATFORMS = [
  {
    id: 'claude',
    name: 'Claude Code',
    src: '/coding-agents/claude.webp',
    lightFilter: '',
  },
  {
    id: 'codex',
    name: 'Codex',
    src: '/coding-agents/codex.webp',
    lightFilter: '[[data-theme=light]_&]:brightness-75 [[data-theme=light]_&]:saturate-150',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    src: '/coding-agents/cursor.webp',
    lightFilter: '[[data-theme=light]_&]:invert',
  },
] as const

export interface MachinesOnboardingProps extends MachineOnboardingHandlers {
  projectId?: string
  projectName?: string
  canDeploy: boolean
  canCreateMachine: boolean
  templates?: readonly TemplateSummary[]
  apiKeys?: readonly ApiKeyInfo[]
  apiKeysLoading?: boolean
  apiKeysError?: boolean
  /** Omit the embedded intro row when the parent route provides a shared PageHeader. */
  showHeader?: boolean
}

const containerSurfaceClass =
  'rounded-lg border border-border-subtle bg-surface-raised transition-colors duration-150'

const interactiveContainerClass = cn(
  containerSurfaceClass,
  'group cursor-pointer text-left hover:border-border-strong hover:bg-surface-hover active:bg-surface-active disabled:pointer-events-none disabled:cursor-default disabled:opacity-55',
)

const cardTitleClass =
  'text-sm font-semibold tracking-tight text-text-primary text-balance'

const cardBodyClass =
  'mt-1.5 text-xs leading-5 text-text-muted text-pretty'

const cardIconClass =
  'size-4 shrink-0 text-text-muted transition-colors duration-150 group-hover:text-tone-brand'

function CardArrow() {
  return (
    <ArrowRight
      aria-hidden
      className="size-3.5 shrink-0 text-text-faint transition-transform duration-150 group-hover:text-text-primary motion-safe:group-hover:translate-x-0.5"
    />
  )
}

export function MachinesOnboarding({
  projectId,
  projectName,
  canDeploy,
  canCreateMachine,
  templates,
  apiKeys,
  apiKeysLoading = false,
  apiKeysError = false,
  showHeader = true,
  onDeployPreset,
  onMachinePreset,
  onSkipOnboarding,
}: MachinesOnboardingProps) {
  const introHeadingId = useId()
  const workloadsHeadingId = useId()

  const handleActionCardClick = (id: 'app' | 'agent') => {
    if (id === 'app' && canDeploy) {
      onDeployPreset(DEPLOY_PRESETS.app)
      return
    }
    const preset = MACHINE_PRESETS[id]
    const templateId = resolveWorkloadTemplateId(templates, preset.candidateAliases)
    onMachinePreset(preset, templateId)
  }

  return (
    <div
      className="space-y-4"
      aria-labelledby={showHeader ? introHeadingId : undefined}
      aria-label={showHeader ? undefined : 'Quickstart'}
    >
      {showHeader ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-4">
          <div className="min-w-0 flex-1">
            <h1
              id={introHeadingId}
              className="text-base font-semibold tracking-tight text-text-primary"
            >
              {ONBOARDING_HEADER.title}
            </h1>
            <p className="mt-1 max-w-[72ch] text-xs leading-5 text-text-muted text-pretty">
              {ONBOARDING_HEADER.description}
            </p>
          </div>
          {onSkipOnboarding ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={onSkipOnboarding}
            >
              {ONBOARDING_HEADER.skipLabel}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.8fr)_minmax(19.5rem,1fr)] lg:items-stretch">
        <section aria-labelledby={workloadsHeadingId} className="min-w-0">
          <h2 id={workloadsHeadingId} className="sr-only">
            Workload options
          </h2>

          <div className="grid h-full grid-cols-1 gap-3 sm:grid-cols-2">
            <button
              type="button"
              disabled={!canDeploy && !canCreateMachine}
              onClick={() => handleActionCardClick('app')}
              className={cn(interactiveContainerClass, 'flex flex-col p-4')}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Rocket className={cardIconClass} aria-hidden />
                  <span className={cardTitleClass}>Deploy an app or website</span>
                </span>
                <CardArrow />
              </div>
              <p className={cardBodyClass}>
                Host backends, APIs, full-stack apps, or static sites from GitHub or Docker with managed HTTPS and
                custom domains.
              </p>
            </button>

            <button
              type="button"
              disabled={!canCreateMachine}
              onClick={() => handleActionCardClick('agent')}
              className={cn(interactiveContainerClass, 'flex flex-col p-4')}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Terminal className={cardIconClass} aria-hidden />
                  <span className={cardTitleClass}>Run an AI agent</span>
                </span>
                <CardArrow />
              </div>
              <p className={cardBodyClass}>
                Launch an isolated cloud VM preinstalled with Claude Code, OpenHands, Hermes, and root shell access.
              </p>
            </button>

            <ConsoleLink
              to="/templates"
              search={{ source: 'all', kind: 'template' }}
              className={cn(interactiveContainerClass, 'flex flex-col p-4')}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Layers className={cardIconClass} aria-hidden />
                  <span className={cardTitleClass}>Browse templates</span>
                </span>
                <CardArrow />
              </div>
              <p className={cardBodyClass}>
                Pick ready-to-boot images for Python, Node.js, SWE-bench, Terminal-Bench, or your saved snapshots.
              </p>
            </ConsoleLink>

            <ConsoleLink
              to="/velos-ai"
              search={{}}
              className={cn(interactiveContainerClass, 'flex flex-col p-4')}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Bot className={cardIconClass} aria-hidden />
                  <span className={cardTitleClass}>Use Velos Agent</span>
                </span>
                <CardArrow />
              </div>
              <p className={cardBodyClass}>
                Describe your goal in plain English—no CLI or setup required. Velos boots a VM to build, test, and
                save reusable templates.
              </p>
            </ConsoleLink>
          </div>
        </section>

        <CodingAgentDock
          projectId={projectId}
          projectName={projectName}
          apiKeys={apiKeys}
          apiKeysLoading={apiKeysLoading}
          apiKeysError={apiKeysError}
        />
      </div>
    </div>
  )
}

export function CodingAgentDock({
  projectId,
  projectName,
  apiKeys,
  apiKeysLoading = false,
  apiKeysError = false,
}: {
  projectId?: string
  projectName?: string
  apiKeys?: readonly ApiKeyInfo[]
  apiKeysLoading?: boolean
  apiKeysError?: boolean
}) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied'>('idle')
  const [manualPromptOpen, setManualPromptOpen] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const timerRef = useRef<number | undefined>(undefined)
  const lastAnnouncementRef = useRef('')
  const dockTitleId = useId()

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const runtime = useConsoleRuntime()
  const { apiUrl, consoleKeysUrl } = useMemo(
    () => resolveCodingAgentEndpoints({ edition: runtime.edition }),
    [runtime.edition],
  )
  const promptText = useMemo(
    () =>
      buildCodingAgentPrompt({
        apiUrl,
        consoleKeysUrl,
        projectId,
        projectName,
      }),
    [apiUrl, consoleKeysUrl, projectId, projectName],
  )

  const activeKeyCount = useMemo(
    () =>
      (apiKeys ?? []).filter(
        key => key.revokedAt === null && key.category !== 'velos-agent',
      ).length,
    [apiKeys],
  )

  const handleCopy = async () => {
    const ok = await copyText(promptText)
    window.clearTimeout(timerRef.current)
    let nextMessage = ok
      ? 'Prompt copied to clipboard. Paste into your coding agent.'
      : 'Clipboard access was blocked. Copy the prompt from the dialog.'
    if (nextMessage === lastAnnouncementRef.current) nextMessage += '\u00A0'
    lastAnnouncementRef.current = nextMessage
    setAnnouncement(nextMessage)
    if (!ok) {
      setCopyStatus('idle')
      setManualPromptOpen(true)
      return
    }
    setCopyStatus('copied')
    timerRef.current = window.setTimeout(() => {
      setCopyStatus('idle')
      setAnnouncement('')
    }, 2400)
  }

  return (
    <aside
      aria-labelledby={dockTitleId}
      className={cn(containerSurfaceClass, 'flex h-full min-w-0 flex-col')}
    >
      <div className="flex flex-1 flex-col justify-between gap-3 p-4">
        <div>
          <h2 id={dockTitleId} className={cardTitleClass}>
            Deploy with your coding agent
          </h2>
          <p className={cardBodyClass}>
            Connect your editor or terminal agent to deploy apps, launch Machines, and manage workflows over MCP.
          </p>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-sunken px-3 py-2">
          <div
            className="flex shrink-0 items-center gap-2"
            role="group"
            aria-label="Compatible with Claude Code, Codex, Cursor, and other AI coding agents"
          >
            {AGENT_PLATFORMS.map(agent => (
              <img
                key={agent.id}
                src={agent.src}
                alt={agent.name}
                title={agent.name}
                width={16}
                height={16}
                className={cn('size-4 shrink-0 object-contain', agent.lightFilter)}
              />
            ))}
            <Plus className="size-3 shrink-0 text-text-faint" aria-hidden />
          </div>
          {!apiKeysLoading && !apiKeysError && activeKeyCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary tabular-nums">
              <span aria-hidden className="size-1.5 rounded-full bg-state-running" />
              {activeKeyCount} API {activeKeyCount === 1 ? 'key' : 'keys'} ready
            </span>
          ) : (
            <span className="text-xs text-text-faint">MCP &amp; CLI ready</span>
          )}
        </div>
      </div>

      <div className="mt-auto border-t border-border-subtle px-4 py-3">
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={() => void handleCopy()}
          className="w-full justify-center"
        >
          {copyStatus === 'copied'
            ? 'Copied — paste into your agent'
            : 'Copy prompt for coding agent'}
        </Button>
        <span role="status" aria-live="polite" className="sr-only">
          {announcement}
        </span>
      </div>

      <Dialog open={manualPromptOpen} onOpenChange={setManualPromptOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Coding agent setup prompt</DialogTitle>
            <DialogDescription>
              Clipboard access was blocked by the browser. Copy this prompt and paste it into your coding agent.
            </DialogDescription>
          </DialogHeader>
          <div className="px-5 pb-5">
            <textarea
              aria-label="Coding agent prompt for manual copy"
              readOnly
              rows={8}
              value={promptText}
              onFocus={event => event.currentTarget.select()}
              className="w-full resize-none rounded-md border border-border-default bg-surface-sunken p-3 font-mono text-xs leading-5 text-text-secondary focus:outline-none"
            />
          </div>
        </DialogContent>
      </Dialog>
    </aside>
  )
}

import {
  AGENT_HARNESSES,
  type AgentCapabilities,
  type AgentConversation,
  type AgentCredentialProfile,
  type AgentHarness,
  type AgentPromptBody,
  type SandboxDto,
} from '@corevelos/contract'
import {
  ArrowRight,
  Bot,
  ChevronRight,
  CircleSlash,
  KeyRound,
  LoaderCircle,
  MessageSquare,
  Plus,
  RefreshCw,
  Terminal,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card'
import { ErrorAlert } from '../components/ui/error-alert'
import { EmptyState, ResourceEmptyState } from '../components/ui/empty-state'
import { Field } from '../components/ui/field'
import { Input, Textarea } from '../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select'
import { Skeleton } from '../components/ui/skeleton'
import { AgentEventList } from '../features/agents/agent-event-list'
import {
  useAgentCapabilities,
  useAgentConversations,
  useInterruptAgent,
  usePromptAgent,
  useSteerAgent,
} from '../features/agents/api'
import { useAgentEventStream } from '../features/agents/use-agent-stream'
import { useAgentCredentialProfiles } from '../features/credentials/api'
import { useSandboxes } from '../lib/api/core-hooks'
import { machineDisplayName } from '../lib/hosting'
import { formatRelative } from '../lib/format'
import { useConsoleFeatures } from '../runtime/console-context'
import { ConsoleLink, useConsoleNavigate } from '../runtime/console-link'
import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { cn } from '../lib/utils'

export const AgentsSearchSchema = z.object({
  sandbox: z.string().trim().min(1).max(200).optional(),
  conversation: z.string().trim().min(1).max(100).optional(),
})

const HARNESS_LABELS: Record<AgentHarness, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
}

const ALL_HARNESSES: readonly AgentHarness[] = AGENT_HARNESSES

const DEFAULT_PROFILE = '__default__'
const NO_PROFILE = 'none'

function parseEnvLines(value: string): { ok: true; env: Record<string, string> } | { ok: false; error: string } {
  const env: Record<string, string> = {}
  for (const rawLine of value.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const equals = line.indexOf('=')
    if (equals <= 0) {
      return { ok: false, error: `Line "${line}" must use KEY=value syntax.` }
    }
    const key = line.slice(0, equals).trim()
    if (key.length === 0 || /\s/.test(key)) {
      return { ok: false, error: `Environment name "${key}" cannot be empty or contain spaces.` }
    }
    env[key] = line.slice(equals + 1)
  }
  return { ok: true, env }
}

function profileDescription(profile: AgentCredentialProfile): string {
  const accounts = profile.accounts.length
  const count = `${accounts} account${accounts === 1 ? '' : 's'}`
  return `${profile.name}${profile.isDefault ? ' (default)' : ''} · ${count}`
}

function CredentialProfileField({
  value,
  onChange,
  profiles,
  loading,
  idPrefix,
}: {
  value: string
  onChange: (value: string) => void
  profiles: readonly AgentCredentialProfile[] | undefined
  loading: boolean
  idPrefix: string
}) {
  const hasChosen =
    value === DEFAULT_PROFILE ||
    value === NO_PROFILE ||
    (profiles ?? []).some((profile) => profile.id === value)
  const effectiveValue = hasChosen ? value : DEFAULT_PROFILE
  return (
    <Field
      id={`${idPrefix}-credential-profile`}
      label="Credential profile"
      hint="Supplies API keys or subscription logins for this turn. Secrets are never exposed to the browser."
    >
      {(control) => (
        <Select value={effectiveValue} onValueChange={onChange} disabled={loading && (profiles ?? []).length === 0}>
          <SelectTrigger id={control.id} aria-describedby={control['aria-describedby']} aria-label="Credential profile">
            <SelectValue placeholder={loading ? 'Loading profiles…' : 'Default profile'} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={DEFAULT_PROFILE}>Default profile</SelectItem>
            {(profiles ?? []).map((profile) => (
              <SelectItem key={profile.id} value={profile.id}>
                {profileDescription(profile)}
              </SelectItem>
            ))}
            <SelectItem value={NO_PROFILE}>No profile (env only)</SelectItem>
          </SelectContent>
        </Select>
      )}
    </Field>
  )
}

function ConversationSidebar({
  conversations,
  loading,
  error,
  selectedId,
  onSelect,
  onNew,
}: {
  conversations: readonly AgentConversation[]
  loading: boolean
  error: unknown
  selectedId: string | null
  onSelect: (conversationId: string) => void
  onNew: () => void
}) {
  return (
    <Card className="min-w-0">
      <CardHeader className="items-center">
        <div className="flex items-center gap-2">
          <CardTitle className="text-sm">Conversations</CardTitle>
          {conversations.length > 0 ? (
            <span className="text-xs text-text-faint tabular-nums">{conversations.length}</span>
          ) : null}
        </div>
        <Button variant="secondary" size="xs" onClick={onNew}>
          <Plus className="size-3.5" aria-hidden />
          New
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-1.5">
        {error !== null && error !== undefined ? <ErrorAlert error={error} /> : null}
        {loading ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 4 }, (_, index) => (
              <Skeleton key={index} className="h-14 w-full" />
            ))}
          </div>
        ) : error !== null && error !== undefined && conversations.length === 0 ? null : conversations.length === 0 ? (
          <p className="px-1 py-4 text-xs leading-relaxed text-text-muted">
            No conversations yet. Send a prompt to start one; it stays available across page reloads
            and machine pause/resume.
          </p>
        ) : (
          <ul className="flex flex-col gap-1" aria-label="Agent conversations">
            {conversations.map((conversation) => {
              const selected = conversation.id === selectedId
              const title =
                conversation.title?.trim() ||
                conversation.lastPromptPreview?.trim() ||
                'Untitled conversation'
              const updated = formatRelative(conversation.updatedAt)
              return (
                <li key={conversation.id}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onSelect(conversation.id)}
                    className={cn(
                      'flex w-full flex-col gap-1 rounded-md px-2.5 py-2 text-left transition-colors',
                      selected
                        ? 'bg-surface-selected ring-1 ring-border-default ring-inset'
                        : 'hover:bg-surface-hover',
                    )}
                  >
                    <span className="flex items-start justify-between gap-2">
                      <span className="line-clamp-1 text-xs font-medium text-text-primary">{title}</span>
                      <Badge variant={conversation.status === 'running' ? 'running' : 'neutral'} size="sm">
                        {conversation.status === 'running' ? 'running' : 'idle'}
                      </Badge>
                    </span>
                    <span className="line-clamp-2 text-[0.7rem] leading-snug text-text-muted">
                      {conversation.lastPromptPreview?.trim() || 'No prompt preview yet.'}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.65rem] text-text-faint">
                      <span>{HARNESS_LABELS[conversation.harness]}</span>
                      <span>{conversation.promptCount} prompt{conversation.promptCount === 1 ? '' : 's'}</span>
                      {updated ? <span>{updated}</span> : null}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

function AgentConversationPanel({
  sandboxId,
  conversation,
  followPromptId,
  capabilities,
  profiles,
  profilesLoading,
  onPromptStarted,
}: {
  sandboxId: string
  conversation: AgentConversation | null
  followPromptId: string | null
  capabilities: AgentCapabilities | undefined
  profiles: readonly AgentCredentialProfile[] | undefined
  profilesLoading: boolean
  onPromptStarted: (conversationId: string, promptId: string) => void
}) {
  const [promptText, setPromptText] = useState('')
  const [promptError, setPromptError] = useState<string | undefined>(undefined)
  const [steerText, setSteerText] = useState('')
  const [steerError, setSteerError] = useState<string | undefined>(undefined)
  const [harness, setHarness] = useState<AgentHarness>(conversation?.harness ?? 'claude')
  const [model, setModel] = useState(conversation?.model ?? '')
  const [cwd, setCwd] = useState('')
  const [title, setTitle] = useState('')
  const [profileChoice, setProfileChoice] = useState(DEFAULT_PROFILE)
  const [envText, setEnvText] = useState('')
  const [envError, setEnvError] = useState<string | undefined>(undefined)

  const feed = useAgentEventStream({
    sandboxId,
    conversationId: conversation?.id ?? null,
    followPromptId,
    enabled: conversation !== null,
  })
  const promptMutation = usePromptAgent()
  const steerMutation = useSteerAgent()
  const interruptMutation = useInterruptAgent()

  const availableHarnesses = useMemo(
    () =>
      capabilities === undefined
        ? []
        : capabilities.harnesses.filter((entry) => entry.available).map((entry) => entry.id),
    [capabilities],
  )

  useEffect(() => {
    if (conversation !== null) return
    if (availableHarnesses.length === 0) return
    if (!availableHarnesses.includes(harness)) setHarness(availableHarnesses[0]!)
  }, [conversation, availableHarnesses, harness])

  const capabilityFor = (id: AgentHarness) =>
    capabilities?.harnesses.find((entry) => entry.id === id)

  const active = feed.active !== null
  const conversationBusy =
    active || feed.streaming || conversation?.status === 'running' || promptMutation.isPending

  const submitPrompt = () => {
    const text = promptText.trim()
    if (text.length === 0) {
      setPromptError('Enter a prompt for the agent.')
      return
    }
    const parsedEnv = parseEnvLines(envText)
    if (!parsedEnv.ok) {
      setEnvError(parsedEnv.error)
      return
    }
    setPromptError(undefined)
    setEnvError(undefined)
    const body: AgentPromptBody = {
      prompt: text,
      harness,
      ...(model.trim().length > 0 ? { model: model.trim() } : {}),
      ...(cwd.trim().length > 0 ? { cwd: cwd.trim() } : {}),
      ...(conversation === null ? {} : { conversationId: conversation.id }),
      ...(conversation === null && title.trim().length > 0 ? { title: title.trim() } : {}),
      ...(profileChoice === DEFAULT_PROFILE ? {} : { credentialProfile: profileChoice }),
      ...(Object.keys(parsedEnv.env).length === 0 ? {} : { env: parsedEnv.env }),
    }
    promptMutation.mutate(
      { sandboxId, body },
      {
        onSuccess: (ack) => {
          setPromptText('')
          onPromptStarted(ack.conversationId, ack.id)
        },
      },
    )
  }

  const submitSteer = () => {
    if (conversation === null) return
    const text = steerText.trim()
    if (text.length === 0) {
      setSteerError('Enter the new direction for the active turn.')
      return
    }
    setSteerError(undefined)
    steerMutation.mutate(
      {
        sandboxId,
        body: {
          conversationId: conversation.id,
          prompt: text,
          ...(profileChoice === DEFAULT_PROFILE ? {} : { credentialProfile: profileChoice }),
        },
      },
      {
        onSuccess: (result) => {
          setSteerText('')
          const promptId = result.prompt.id
          if (promptId) onPromptStarted(conversation.id, promptId)
          else feed.refresh()
        },
      },
    )
  }

  const interruptTurn = () => {
    if (conversation === null) return
    interruptMutation.mutate(
      { sandboxId, body: { conversationId: conversation.id } },
      {
        onSuccess: (result) => {
          if (result.interrupted.length === 0) toast('No active turn to interrupt.')
          else toast.success('Interrupted the active turn.')
          feed.refresh()
        },
      },
    )
  }

  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-center">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm">
              {conversation === null
                ? 'New conversation'
                : conversation.title?.trim() || 'Conversation'}
            </CardTitle>
            {conversation === null ? null : (
              <>
                <Badge variant="neutral" size="sm">
                  {HARNESS_LABELS[conversation.harness]}
                </Badge>
                <Badge
                  variant={conversation.status === 'running' || feed.streaming ? 'running' : 'neutral'}
                  size="sm"
                >
                  {conversation.status === 'running' || feed.streaming ? 'running' : 'idle'}
                </Badge>
              </>
            )}
          </div>
          <p className="pt-0.5 font-mono text-[0.7rem] text-text-faint">
            {conversation === null
              ? `Prompt will start a fresh conversation in ${sandboxId}.`
              : `${conversation.id} · ${HARNESS_LABELS[conversation.harness]}${conversation.model ? ` · ${conversation.model}` : ''} · ${conversation.promptCount} prompt${conversation.promptCount === 1 ? '' : 's'}`}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {conversation === null ? null : (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh events"
              title="Refresh events"
              onClick={() => feed.refresh()}
            >
              <RefreshCw className={cn('size-3.5', feed.streaming && 'motion-safe:animate-spin')} aria-hidden />
            </Button>
          )}
          {conversation !== null && active ? (
            <Button
              variant="outline"
              size="xs"
              loading={interruptMutation.isPending}
              onClick={interruptTurn}
            >
              <CircleSlash className="size-3.5" aria-hidden />
              Interrupt
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {conversation === null ? (
          <div className="rounded-lg border border-dashed border-border-default px-4 py-6 text-sm leading-relaxed text-text-muted">
            <span className="flex items-center gap-2 font-medium text-text-primary">
              <MessageSquare className="size-4" aria-hidden />
              Start a conversation
            </span>
            <p className="pt-1.5">
              Send a prompt below to launch {HARNESS_LABELS[harness]} inside this machine. The
              control plane installs the agent runtime on demand, injects credentials from the
              selected profile, and streams normalized events here.
            </p>
          </div>
        ) : (
          <>
            {followPromptId !== null ? (
              <div className="flex items-center gap-2 text-xs text-text-muted" role="status">
                <LoaderCircle
                  className={cn('size-3.5', feed.streaming && 'motion-safe:animate-spin')}
                  aria-hidden
                />
                Following prompt <span className="font-mono">{followPromptId}</span>
              </div>
            ) : null}
            {feed.loading ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-3/4" />
              </div>
            ) : feed.error !== null && feed.error !== undefined ? (
              <ErrorAlert error={feed.error} title="Could not load agent events" />
            ) : (
              <AgentEventList
                events={feed.events}
                streaming={feed.streaming}
                emptyLabel="No events for this conversation yet. Send a prompt to continue it."
              />
            )}

            {conversationBusy && active ? (
              <div className="flex flex-col gap-2 rounded-lg bg-surface-sunken p-3 ring-1 ring-border-subtle ring-inset">
                <label htmlFor="agent-steer" className="text-xs font-medium text-text-secondary">
                  Redirect the active turn
                </label>
                <div className="flex flex-wrap items-start gap-2">
                  <Textarea
                    id="agent-steer"
                    value={steerText}
                    onChange={(event) => {
                      setSteerText(event.target.value)
                      if (steerError !== undefined) setSteerError(undefined)
                    }}
                    placeholder="Interrupt the current turn and tell the agent what to do instead…"
                    className="min-h-16 flex-1 font-sans"
                    aria-invalid={steerError === undefined ? undefined : true}
                    spellCheck={false}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={steerMutation.isPending}
                    disabled={steerText.trim().length === 0}
                    onClick={submitSteer}
                  >
                    Steer
                  </Button>
                </div>
                {steerError === undefined ? null : <p className="text-xs text-state-error">{steerError}</p>}
                {steerMutation.isError ? (
                  <ErrorAlert error={steerMutation.error} title="Could not steer the turn" />
                ) : null}
              </div>
            ) : null}
          </>
        )}

        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            submitPrompt()
          }}
        >
          <Field
            label={conversation === null ? 'Prompt' : `Continue ${conversation.id}`}
            hint={
              conversation === null
                ? 'Describe the task for the coding agent. It can read and edit files inside this machine.'
                : 'The prompt is queued on this conversation and keeps its harness session history.'
            }
            error={promptError}
            required
          >
            {(control) => (
              <Textarea
                {...control}
                value={promptText}
                onChange={(event) => {
                  setPromptText(event.target.value)
                  if (promptError !== undefined) setPromptError(undefined)
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    submitPrompt()
                  }
                }}
                placeholder={
                  conversation === null
                    ? 'Build a REST API for a todo app, add tests, and run them…'
                    : 'Send a follow-up to this conversation…'
                }
                className="min-h-28 font-sans"
                spellCheck={false}
              />
            )}
          </Field>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Field label="Harness" hint={conversation === null ? undefined : 'Changing harness starts a new session.'}>
              {(control) => (
                <Select value={harness} onValueChange={(value) => setHarness(value as AgentHarness)}>
                  <SelectTrigger id={control.id} aria-describedby={control['aria-describedby']} aria-label="Harness">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ALL_HARNESSES.map((id) => {
                      const info = capabilityFor(id)
                      const suffix =
                        info === undefined ? '' : info.available ? '' : ' (not installed)'
                      return (
                        <SelectItem key={id} value={id}>
                          {HARNESS_LABELS[id]}
                          {suffix}
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label="Model" hint="Optional; uses the harness default when empty.">
              {(control) => (
                <Input
                  {...control}
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder={conversation?.model ?? 'Default model'}
                  autoComplete="off"
                  spellCheck={false}
                />
              )}
            </Field>
            <CredentialProfileField
              value={profileChoice}
              onChange={setProfileChoice}
              profiles={profiles}
              loading={profilesLoading}
              idPrefix={conversation?.id ?? 'new'}
            />
            <Field label="Working directory" hint="Absolute path inside the machine. Defaults to /workspace.">
              {(control) => (
                <Input
                  {...control}
                  value={cwd}
                  onChange={(event) => setCwd(event.target.value)}
                  placeholder="/workspace"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
              )}
            </Field>
          </div>

          {conversation === null ? (
            <Field label="Conversation title" hint="Optional label shown in the conversation list.">
              {(control) => (
                <Input
                  {...control}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Fix failing tests"
                  autoComplete="off"
                />
              )}
            </Field>
          ) : null}

          <details className="rounded-md bg-surface-sunken/60 px-3 py-2 text-xs ring-1 ring-border-subtle ring-inset">
            <summary className="cursor-pointer font-medium text-text-secondary select-none">
              Environment variables (optional)
            </summary>
            <div className="pt-2">
              <Field
                label="Per-turn environment"
                hint="One KEY=value per line. Passed to the harness process for this turn only; never stored in events."
                error={envError}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    value={envText}
                    onChange={(event) => {
                      setEnvText(event.target.value)
                      if (envError !== undefined) setEnvError(undefined)
                    }}
                    placeholder={'DEBUG=1\nMY_FLAG=true'}
                    className="min-h-20 font-mono text-xs"
                    spellCheck={false}
                  />
                )}
              </Field>
            </div>
          </details>

          {promptMutation.isError ? (
            <ErrorAlert error={promptMutation.error} title="Could not send the prompt" />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[0.7rem] text-text-faint">
              Ctrl/⌘ + Enter sends. Credential profiles are managed on the Credentials page.
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" asChild>
                <ConsoleLink to="/credentials">
                  <KeyRound className="size-3.5" aria-hidden />
                  Credentials
                </ConsoleLink>
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={promptMutation.isPending}
                disabled={promptText.trim().length === 0}
              >
                <Terminal className="size-3.5" aria-hidden />
                {conversation === null ? 'Start conversation' : 'Send prompt'}
              </Button>
            </div>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

export function AgentsPage({
  sandbox,
  conversation,
}: {
  sandbox?: string
  conversation?: string
}) {
  const navigate = useConsoleNavigate()
  const features = useConsoleFeatures()
  const sandboxesQuery = useSandboxes({})
  const sandboxes = useMemo(() => {
    const list = [...(sandboxesQuery.data ?? [])]
    const stateOrder: Record<string, number> = { running: 0, paused: 1, pausing: 2, unknown: 3 }
    list.sort((left, right) => {
      const byState = (stateOrder[left.state] ?? 9) - (stateOrder[right.state] ?? 9)
      if (byState !== 0) return byState
      return machineDisplayName(left).localeCompare(machineDisplayName(right))
    })
    return list
  }, [sandboxesQuery.data])

  const selectedSandbox = sandbox === undefined ? undefined : sandboxes.find((entry) => entry.sandboxId === sandbox)
  const [confirmedPausedFor, setConfirmedPausedFor] = useState<string | null>(null)
  const pausedGate =
    selectedSandbox?.state === 'paused' && confirmedPausedFor !== selectedSandbox.sandboxId
  const workspaceReady = selectedSandbox !== undefined && !pausedGate

  const capabilitiesQuery = useAgentCapabilities(sandbox ?? null, workspaceReady)
  const conversationsQuery = useAgentConversations(sandbox ?? null, workspaceReady)
  const profilesQuery = useAgentCredentialProfiles()

  const conversations = conversationsQuery.data?.conversations ?? []
  const selectedConversation =
    conversation === undefined ? null : (conversations.find((entry) => entry.id === conversation) ?? null)
  const missingConversation =
    workspaceReady &&
    conversation !== undefined &&
    conversationsQuery.isSuccess &&
    selectedConversation === null

  const [followPrompt, setFollowPrompt] = useState<{
    conversationId: string
    promptId: string
  } | null>(null)

  const updateSearch = (patch: { sandbox?: string; conversation?: string }) => {
    void navigate({
      search: (previous) => ({ ...previous, ...patch }),
      replace: true,
    })
  }

  const onPromptStarted = (conversationId: string, promptId: string) => {
    setFollowPrompt({ conversationId, promptId })
    if (conversation !== conversationId) {
      updateSearch({ sandbox, conversation: conversationId })
    }
  }

  const pickerValue = sandbox !== undefined && selectedSandbox !== undefined ? sandbox : ''

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Agents</h1>
          <p className="max-w-[70ch]">
            Run Claude Code, Codex, or OpenCode inside a Corevelos machine. Follow normalized
            events, steer active turns, interrupt work, and resume conversations with your
            credential profiles.
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" asChild>
            <ConsoleLink to="/credentials">
              <KeyRound className="size-4" aria-hidden />
              Agent credentials
              <ArrowRight className="size-3.5" aria-hidden />
            </ConsoleLink>
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Agents content">
        <Card>
          <CardContent className="flex flex-col gap-3 pt-4">
            {sandboxesQuery.isError ? (
              <ErrorAlert error={sandboxesQuery.error} title="Could not load machines" />
            ) : null}
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-64 flex-1 sm:max-w-lg">
                <Field
                  label="Machine"
                  hint="The coding agent runs inside this machine. Paused machines are resumed when used."
                >
                  {(control) => (
                    <Select
                      value={pickerValue}
                      disabled={sandboxesQuery.isPending || sandboxes.length === 0}
                      onValueChange={(value) => {
                        setFollowPrompt(null)
                        updateSearch({ sandbox: value || undefined, conversation: undefined })
                      }}
                    >
                      <SelectTrigger id={control.id} aria-describedby={control['aria-describedby']} aria-label="Machine">
                        <SelectValue
                          placeholder={
                            sandboxesQuery.isPending
                              ? 'Loading machines…'
                              : sandboxes.length === 0
                                ? 'No machines available'
                                : 'Select a machine…'
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {sandboxes.map((entry) => (
                          <SelectItem key={entry.sandboxId} value={entry.sandboxId}>
                            {sandboxOptionLabel(entry)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              </div>
              {selectedSandbox !== undefined ? (
                <div className="flex flex-wrap items-center gap-2 pb-0.5">
                  <Badge
                    variant={
                      selectedSandbox.state === 'running'
                        ? 'running'
                        : selectedSandbox.state === 'paused'
                          ? 'paused'
                          : 'neutral'
                    }
                    size="sm"
                  >
                    {selectedSandbox.state}
                  </Badge>
                  <Button variant="ghost" size="xs" asChild>
                    <ConsoleLink to="/machines/$sandboxId" params={{ sandboxId: selectedSandbox.sandboxId }}>
                      Open machine
                      <ChevronRight className="size-3.5" aria-hidden />
                    </ConsoleLink>
                  </Button>
                </div>
              ) : null}
            </div>

            {sandbox !== undefined && sandboxesQuery.isSuccess && selectedSandbox === undefined ? (
              <Alert variant="warn" title="Machine not found">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    <span className="font-mono">{sandbox}</span> is not in this workspace&apos;s
                    machine list.
                  </span>
                  <Button variant="ghost" size="xs" onClick={() => updateSearch({ sandbox: undefined, conversation: undefined })}>
                    Clear selection
                  </Button>
                </div>
              </Alert>
            ) : null}

            {workspaceReady && sandbox !== undefined ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-subtle pt-3 text-xs text-text-muted">
                <span className="flex items-center gap-1.5 font-medium text-text-secondary">
                  <Bot className="size-3.5" aria-hidden />
                  Agent runtime
                </span>
                {capabilitiesQuery.isPending ? (
                  <span className="flex items-center gap-1.5">
                    <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
                    Checking harnesses…
                  </span>
                ) : capabilitiesQuery.isError ? (
                  <span className="text-text-muted">Runtime unavailable</span>
                ) : capabilitiesQuery.data !== undefined ? (
                  <>
                    {capabilitiesQuery.data.harnesses.map((entry) => (
                      <Badge key={entry.id} variant={entry.available ? 'running' : 'neutral'} size="sm">
                        {HARNESS_LABELS[entry.id]}
                        {entry.available
                          ? entry.version
                            ? ` ${entry.version}`
                            : ''
                          : ' not installed'}
                      </Badge>
                    ))}
                    <span className="tabular-nums">
                      {capabilitiesQuery.data.activeRuns}/{capabilitiesQuery.data.maxParallelConversations}{' '}
                      active
                    </span>
                  </>
                ) : null}
              </div>
            ) : null}

            {workspaceReady && capabilitiesQuery.isError ? (
              <ErrorAlert error={capabilitiesQuery.error} title="Could not start the agent runtime" />
            ) : null}
          </CardContent>
        </Card>

        {sandboxesQuery.isPending ? (
          <Skeleton className="h-48 w-full" />
        ) : sandboxes.length === 0 ? (
          <ResourceEmptyState
            icon={Bot}
            title="No machines yet"
            description="Coding agents run inside Corevelos machines. Create a machine first, then open this page to prompt an agent in it."
            action={
              <Button variant="primary" size="sm" asChild>
                <ConsoleLink to="/machines" search={{ create: 'vm' }}>
                  Create a machine
                </ConsoleLink>
              </Button>
            }
            highlights={[
              {
                icon: MessageSquare,
                title: 'Claude Code, Codex, OpenCode',
                description: 'Drive your installed coding harness with normalized events and steering.',
              },
              {
                icon: KeyRound,
                title: 'Credential profiles',
                description: 'Inject API keys and subscription logins at turn time without exposing secrets.',
              },
              {
                icon: Terminal,
                title: 'Persistent conversations',
                description: 'Conversations survive pause, resume and page reloads inside the machine.',
              },
            ]}
          />
        ) : selectedSandbox === undefined ? (
          <EmptyState
            icon={Bot}
            title="Select a machine"
            description="Choose a machine from the selector above to view its agent conversations and start prompting."
          />
        ) : pausedGate ? (
          <Card>
            <CardContent className="pt-4">
              <Alert variant="warn" title="This machine is paused">
                <p>
                  Opening the agent workspace resumes the machine first. It stays running until it
                  is paused again or its lifetime ends
                  {features.billing ? ', and running compute is billed.' : '.'}
                </p>
                <div className="pt-2">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => setConfirmedPausedFor(selectedSandbox.sandboxId)}
                  >
                    Resume and use agent
                  </Button>
                </div>
              </Alert>
            </CardContent>
          </Card>
        ) : (
          <>
            {missingConversation ? (
              <Alert variant="warn" title="Conversation not found">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    Conversation <span className="font-mono">{conversation}</span> is not on{' '}
                    {machineDisplayName(selectedSandbox)}. You can start a new one below.
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => updateSearch({ sandbox, conversation: undefined })}
                  >
                    Dismiss
                  </Button>
                </div>
              </Alert>
            ) : null}
            <div className="grid items-start gap-4 xl:grid-cols-[19rem_minmax(0,1fr)]">
              <ConversationSidebar
                conversations={conversations}
                loading={conversationsQuery.isPending}
                error={conversationsQuery.error ?? null}
                selectedId={selectedConversation?.id ?? null}
                onSelect={(conversationId) => {
                  if (conversationId === conversation) return
                  setFollowPrompt(null)
                  updateSearch({ sandbox, conversation: conversationId })
                }}
                onNew={() => {
                  setFollowPrompt(null)
                  updateSearch({ sandbox, conversation: undefined })
                }}
              />
              <AgentConversationPanel
                key={`${selectedSandbox.sandboxId}:${selectedConversation?.id ?? 'new'}`}
                sandboxId={selectedSandbox.sandboxId}
                conversation={selectedConversation}
                followPromptId={
                  selectedConversation !== null && followPrompt?.conversationId === selectedConversation.id
                    ? followPrompt.promptId
                    : null
                }
                capabilities={capabilitiesQuery.data}
                profiles={profilesQuery.data}
                profilesLoading={profilesQuery.isPending}
                onPromptStarted={onPromptStarted}
              />
            </div>
          </>
        )}
      </PageBody>
    </PageShell>
  )
}

function sandboxOptionLabel(sandbox: SandboxDto): string {
  const name = sandbox.metadata.name?.trim() || sandbox.sandboxId
  if (name === sandbox.sandboxId) return `${sandbox.sandboxId} (${sandbox.state})`
  return `${name} — ${sandbox.sandboxId} (${sandbox.state})`
}

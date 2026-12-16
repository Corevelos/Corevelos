/**
 * Velos AI — the chat surface.
 *
 * Rendering is driven by two sources that never leave a gap between them:
 *   - the mirrored transcript (TanStack Query, polled while the turn is live) is
 *     the source of truth for anything finished;
 *   - the in-flight turn (Zustand, fed by the SSE stream) overlays the live reply
 *     as it streams, and is deduped against the mirror by message id so the
 *     hand-off at `session.idle` is seamless — no "thinking → blank → pop".
 *
 * Composer drafts and the live-turn buffer live in the Zustand store (`./store`)
 * because they are ephemeral and shared across the composer, transcript and
 * status chip; server data stays in Query and the selection stays in the URL.
 */
import { useEffect, useId, useMemo, useRef } from 'react'
import { ArrowUp, KeyRound, Square } from 'lucide-react'
import { toast } from 'sonner'

import { Alert } from '../../components/ui/alert'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Button } from '../../components/ui/button'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeBillingNoticeText, describeError } from '../../lib/api/errors'
import { cn } from '../../lib/utils'
import { useConsoleFeatures, useUsageGuard } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import {
  useRefreshMessages,
  useSendMessage,
  useVelosConversation,
  useVelosMessages,
  useVelosProviders,
  useUpdateConversation,
} from './api'
import { ModelPicker } from './model-picker'
import { agentConfigurationPatch, isVelosModelAvailable } from './workspace-model'
import { WorkspaceHeader } from './workspace-header'
import { VirtualTranscript } from './virtual-transcript'
import { useVelosEventStream } from './stream'
import { buildVelosTranscript } from './transcript'
import { WorkStatus } from './work-status'
import { isTurnRunning, reconcileTurn, useVelosStore } from './store'
import { ConversationRestoring, velosRestorationState } from './restoration'
import { useTranscriptWindow } from './use-transcript-window'
import { interruptVelosTurn } from './interrupt'

function errorMessage(error: unknown): string {
  const desc = describeError(error)
  return desc.hint ? `${desc.title} ${desc.hint}` : desc.title
}

function renderVelosFailureAlert(message: string, fallbackTitle: string) {
  const billingNotice = describeBillingNoticeText(message)
  if (billingNotice) return <ErrorAlert failure={billingNotice} />
  return <Alert variant="danger" title={fallbackTitle}>{message}</Alert>
}

const EXAMPLE_PROMPTS = [
  'Build and test a task manager with a database and REST API',
  'Review my code for bugs and security issues, then fix the highest-impact issue',
  'Create a reusable machine template with Node.js, Python, and Git',
]

/** The product wordmark — text, no icon. */
function Wordmark({ className }: { className?: string }): React.ReactNode {
  return <span className={cn('font-semibold tracking-tight text-text-primary', className)}>Velos Agent</span>
}

function ThinkingIndicator({ label }: { label: string }): React.ReactNode {
  return (
    <div className="flex animate-velos-in flex-col gap-1.5">
      <div className="flex items-center gap-2 text-xs text-text-muted">
        <span className="flex gap-1" aria-hidden>
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="size-1.5 rounded-full bg-brand-500 animate-velos-dot"
              style={{ animationDelay: `${i * 0.16}s` }}
            />
          ))}
        </span>
        {label}
      </div>
    </div>
  )
}

function Composer({
  conversationId,
  disabled,
  streaming,
  stopping,
  onSend,
  onStop,
  modelPicker,
}: {
  conversationId: string
  disabled: boolean
  streaming: boolean
  stopping: boolean
  onSend: (text: string) => boolean | void
  onStop: () => void
  modelPicker: React.ReactNode
}): React.ReactNode {
  const inputId = useId()
  const draft = useVelosStore((s) => s.drafts[conversationId] ?? '')
  const setDraft = useVelosStore((s) => s.setDraft)
  const ref = useRef<HTMLTextAreaElement>(null)

  const resize = (el: HTMLTextAreaElement | null): void => {
    if (el === null) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }
  useEffect(() => resize(ref.current), [draft])

  const submit = (): void => {
    const value = draft.trim()
    if (value === '' || disabled || streaming) return
    if (onSend(value) === false) return
    setDraft(conversationId, '')
  }

  return (
    <div className="px-4 pb-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-1.5 rounded-2xl border border-border-default bg-surface-control p-2 shadow-sm">
        <label htmlFor={inputId} className="sr-only">
          Message Velos Agent
        </label>
        <textarea
          id={inputId}
          ref={ref}
          rows={1}
          className="max-h-52 w-full resize-none bg-surface-control px-2 pt-1.5 text-sm text-text-primary placeholder:text-text-faint focus:outline-none"
          placeholder="Message the agent — ask it to build, fix, or explain…"
          value={draft}
          onChange={(e) => setDraft(conversationId, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="flex items-center justify-between gap-2 px-1">
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {modelPicker}
            {streaming ? (
              <button
                type="button"
                onClick={onStop}
                disabled={stopping}
                aria-label="Stop"
                className="flex size-8 items-center justify-center rounded-md bg-surface-active text-text-secondary transition hover:bg-surface-selected hover:text-text-primary"
              >
                <Square className="size-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={disabled || draft.trim() === ''}
                aria-label="Send"
                className="flex size-8 items-center justify-center rounded-md bg-primary text-text-on-brand font-semibold tracking-[-0.01em] shadow-sm transition hover:bg-primary-hover active:bg-primary-active disabled:cursor-not-allowed disabled:bg-ink-700 disabled:text-text-faint disabled:shadow-none"
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Does this part render to something a human can see? `step-start`/`step-finish`
 * (and empty text/reasoning) render to nothing, so a live message holding only
 * those is blank. opencode emits a `message.updated` (→ a `step-start`
 * placeholder) the moment the assistant message is born, well before any token —
 * gating the "Thinking…" hand-off on real content, not on the message merely
 * existing, is what closes the blank window between the dots and the first words.
 */
function ChatPanel({ conversationId }: { conversationId: string }): React.ReactNode {
  const features = useConsoleFeatures()
  const guardUsage = useUsageGuard()
  const conversationQuery = useVelosConversation(conversationId)
  const conversation = conversationQuery.data
  const active = conversation?.state === 'active'
  // The live tail remains observed while a bounded historical window moves
  // through the same scrollport. Sending never depends on where the user reads.
  const latest = useVelosMessages(conversationId, active)
  const history = useTranscriptWindow(conversationId, latest.data)
  const aheadOfLiveSnapshot = (history.messages.at(-1)?.seq ?? 0) > (latest.data?.messages.at(-1)?.seq ?? 0)
  const latestMirrored = useMemo(() => latest.data?.context ? [latest.data.context, ...latest.data.messages] : latest.data?.messages ?? [], [latest.data])
  const refresh = useRefreshMessages(conversationId)
  const send = useSendMessage(conversationId)
  const providers = useVelosProviders()
  const update = useUpdateConversation(conversationId)

  const turn = useVelosStore((s) => s.turns[conversationId])
  const stopping = turn?.stopping ?? false
  const beginTurn = useVelosStore((s) => s.beginTurn)
  useVelosEventStream(conversationId, conversation?.state, refresh)

  useEffect(() => { if (aheadOfLiveSnapshot) void latest.refetch() }, [aheadOfLiveSnapshot, latest.refetch])

  useEffect(() => {
    if (latest.isFetchedAfterMount && !latest.isError && latest.data !== undefined) reconcileTurn(conversationId, latest.data)
  }, [conversationId, latest.data, latest.dataUpdatedAt, latest.isFetchedAfterMount, latest.isError, turn?.accepted])

  useEffect(() => {
    if (conversation?.state === 'error') useVelosStore.getState().setError(conversationId, conversation.lastError ?? 'Agent startup failed')
    if (conversation?.state === 'paused' || conversation?.state === 'stopped') useVelosStore.getState().cancelTurn(conversationId)
  }, [conversationId, conversation?.state, conversation?.lastError])

  const inFlight = isTurnRunning(turn)
  const restoration = velosRestorationState({ hasTranscript: latest.data !== undefined, fetchedAfterMount: latest.isFetchedAfterMount,
    failed: latest.isError, conversationState: conversation?.state, runtimeStatus: latest.data?.runtime?.status,
    pendingRequest: latest.data?.turns?.some(summary => summary.isLatest && summary.outcome === null) })
  const pendingText = turn?.pendingText ?? null
  const presentation = useMemo(() => buildVelosTranscript(history.messages, turn, history.atLive, { turns: history.turns, runtime: latest.data?.runtime, conversationState: conversation?.state }), [history.messages, history.turns, history.atLive, turn, latest.data?.runtime, conversation?.state])
  const { mirrorAnswerVisible } = presentation

  if (conversation === undefined) {
    return <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-text-muted"><p role={conversationQuery.error ? 'alert' : 'status'}>{conversationQuery.error ? errorMessage(conversationQuery.error) : 'Opening conversation…'}</p>{conversationQuery.error ? <Button variant="outline" size="sm" loading={conversationQuery.isFetching} onClick={() => void conversationQuery.refetch()}>Try again</Button> : null}</div>
  }
  if (restoration.loading) return <ConversationRestoring />

  const availableProviders = providers.data ?? []
  const hasAnyModel = availableProviders.some((provider) => provider.models.length > 0)
  const canSend = !aheadOfLiveSnapshot && isVelosModelAvailable(conversation, providers.data)
  const showThinking = history.atLive && inFlight && !stopping && !presentation.liveResponseVisible && !mirrorAnswerVisible
  const stopped = turn && turn.requestId !== 0 ? turn.interrupted : latest.data?.turns?.some(summary => summary.isLatest && summary.outcome === 'stopped')
  const streaming = inFlight || conversation.state === 'starting' || (active && latest.isFetchedAfterMount && !latest.isError && ['busy', 'retry'].includes(latest.data?.runtime?.status ?? ''))

  const handleSend = (text: string): boolean => {
    if (!guardUsage('velos-agent')) return false
    if (!canSend || restoration.checking || restoration.runtimeBusy || stopping || update.isPending || isTurnRunning(useVelosStore.getState().turns[conversationId])) return false
    history.scroll.returnToLive()
    const requestId = beginTurn(conversationId, text, [...latestMirrored.map(m => m.opencodeMessageId), ...(turn?.order ?? [])])
    void send.mutateAsync({ text }).then(result => {
      useVelosStore.getState().acceptTurn(conversationId, requestId, result.messageId)
    }).catch((error) => {
      const current = useVelosStore.getState().turns[conversationId]
      if (current?.requestId !== requestId || current.stopping || current.interrupted) return
      const desc = describeError(error)
      const toastOpts = desc.hint ? { description: desc.hint } : undefined
      if (desc.tone === 'neutral') toast(desc.title, toastOpts)
      else if (desc.tone === 'warn') toast.warning(desc.title, toastOpts)
      else toast.error(desc.title, toastOpts)
      useVelosStore.getState().setError(conversationId, desc.hint ? `${desc.title} — ${desc.hint}` : desc.title, requestId)
    })
    return true
  }

  const handleInterrupt = (): void => {
    if (stopping) return
    const startup = conversation.state === 'starting' || conversation.state === 'draft' || (!turn?.accepted && conversation.state !== 'active')
    void interruptVelosTurn(conversationId, () => startup ? api.stopVelos(conversationId) : api.abortVelos(conversationId), refresh, !startup)
      .catch(() => toast('Could not stop the response. Please try again.'))
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {latest.error ? <div role="alert" className="flex items-center justify-center gap-3 px-5 py-3 text-xs text-state-error"><p>Could not refresh the conversation.</p><Button variant="outline" size="xs" loading={latest.isFetching} onClick={() => void latest.refetch()}>Try again</Button></div> : null}
      <VirtualTranscript messages={presentation.rows} conversationId={conversationId} history={history.scroll} onReturnToLive={() => void latest.refetch()}>
          {latest.data !== undefined && !restoration.checking && history.messages.length === 0 && pendingText === null && !streaming && conversation.state === 'draft' ? (
            <WelcomeState
              canSend={canSend}
              needsByocSetup={features.velosByoc && !providers.isPending && !providers.isError && !hasAnyModel}
              onPick={text => useVelosStore.getState().setDraft(conversationId, text)}
            />
          ) : null}
          {showThinking ? (
            <ThinkingIndicator
              label={
                conversation.state === 'paused'
                  ? 'Resuming the agent…'
                  : conversation.state === 'draft' || conversation.state === 'starting' || conversation.state === 'stopped' || conversation.state === 'error'
                    ? 'Starting the agent…'
                    : 'Thinking…'
              }
            />
          ) : null}

          {history.atLive && presentation.showEmptyResponse ? <p className="text-sm text-text-muted">The agent finished without a visible response. You can send a follow-up.</p> : null}
          {history.atLive && (stopping || stopped) ? <p role="status" className="text-xs text-text-muted">{stopping ? 'Stopping…' : 'Response stopped.'}</p> : null}
          {history.atLive && conversation.state === 'paused' && conversation.lastError ? <Alert variant="neutral" title="Run paused">{conversation.lastError}</Alert> : null}
          {history.atLive && turn?.error != null && !(conversation.state === 'error' && (turn.error === conversation.lastError || (describeBillingNoticeText(turn.error) !== null && conversation.lastError !== null && describeBillingNoticeText(conversation.lastError) !== null))) ? renderVelosFailureAlert(turn.error, 'The agent request had a problem') : null}
          {history.atLive && conversation.state === 'error' && !inFlight && conversation.lastError !== null
            ? renderVelosFailureAlert(conversation.lastError, 'The agent could not start')
            : null}

          {history.atLive && turn?.permission != null ? (
            <Alert variant="neutral" title="Retrying automatic tool approval">
              The machine connection is delaying a tool call. Velos retries automatically as progress updates reconnect.
            </Alert>
          ) : null}

      </VirtualTranscript>

      <WorkStatus conversationId={conversationId} />
      <Composer
        conversationId={conversationId}
        disabled={!canSend || restoration.checking || stopping || update.isPending}
        streaming={streaming}
        stopping={stopping}
        onSend={handleSend}
        onStop={handleInterrupt}
        modelPicker={<ModelPicker conversation={conversation} providers={availableProviders} loading={providers.isPending} loadError={providers.isError}
          busy={streaming || restoration.checking || aheadOfLiveSnapshot} saving={update.isPending} onRetry={() => void providers.refetch()}
          onSelect={modelId => {
            const fallbackProvider = availableProviders.find(provider => provider.models.some(model => model.id === modelId))
            return update.mutateAsync(agentConfigurationPatch({ providerId: fallbackProvider?.providerId ?? conversation.providerId ?? 'corevelos', modelId, ...(fallbackProvider?.credentialId ? { credentialId: fallbackProvider.credentialId } : {}) }, availableProviders))
          }}
          onSelectModel={selection => update.mutateAsync(agentConfigurationPatch(selection, availableProviders))} />}
      />
    </div>
  )
}

export function WelcomeState({
  canSend,
  needsByocSetup,
  onPick,
}: {
  canSend: boolean
  needsByocSetup: boolean
  onPick: (text: string) => void
}): React.ReactNode {
  return (
    <div className="flex animate-velos-in flex-col items-center gap-5 py-10 text-center">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight text-text-primary">What should we build?</h2>
        <p className="max-w-md text-sm text-text-muted">
          {canSend
            ? 'The agent plans, writes, and runs code in its own machine. Describe a task.'
            : needsByocSetup
              ? 'Add an Anthropic, OpenAI, Google Gemini, OpenRouter, or OpenAI-compatible API key in Settings to start using Velos Agent.'
              : 'Choose an available model beside the send button to get started.'}
        </p>
      </div>
      {needsByocSetup ? (
        <Button asChild variant="secondary" size="sm">
          <ConsoleLink to="/settings">
            <KeyRound className="size-3.5" aria-hidden />
            Configure LLM credentials
          </ConsoleLink>
        </Button>
      ) : canSend ? (
        <div className="flex w-full max-w-md flex-col gap-2">
          {EXAMPLE_PROMPTS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => onPick(prompt)}
              className="rounded-lg border border-border-subtle bg-secondary-bg px-3 py-2 text-left text-xs text-text-secondary transition hover:border-brand-500/40 hover:bg-secondary-bg-hover hover:text-text-primary"
            >
              {prompt}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function VelosChat({
  conversationId,
  onSelect,
  entryState,
}: {
  conversationId: string | null
  onSelect: (id: string | null) => void
  entryState?: { pending: boolean; error?: string; retry: () => void }
}): React.ReactNode {
  return (
    <section aria-label="Velos Agent workspace" className="flex h-full min-h-0 min-w-0 flex-col">
      <WorkspaceHeader conversationId={conversationId} onSelect={onSelect} entryPending={entryState?.pending} />
      <main className="min-h-0 min-w-0 flex-1">
        {conversationId === null && entryState ? entryState.error ? <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-text-muted"><p role="alert">{entryState.error}</p><Button variant="outline" size="sm" onClick={entryState.retry}>Try again</Button></div> : <ConversationRestoring /> : conversationId === null ? (
          <div className="flex h-full animate-velos-in flex-col items-center justify-center gap-5 overflow-y-auto px-6 py-10 text-center motion-reduce:animate-none">
            <div className="space-y-3">
              <p className="text-xs font-medium tracking-wide text-brand-400">YOUR CODING WORKSPACE</p>
              <Wordmark className="text-3xl" />
              <p className="mx-auto max-w-md text-sm leading-relaxed text-text-muted">Bring an idea, a bug or a repository. Work with an agent that can plan, write and run code in its own machine.</p>
            </div>
            <p className="max-w-sm rounded-xl border border-border-subtle bg-surface-hover px-5 py-4 text-sm leading-relaxed text-text-secondary">Start with <span className="font-semibold text-text-primary">+</span> in the header, then describe what you want to build. You can choose a different model in the composer.</p>
          </div>
        ) : (
          <ChatPanel key={conversationId} conversationId={conversationId} />
        )}
      </main>
    </section>
  )
}

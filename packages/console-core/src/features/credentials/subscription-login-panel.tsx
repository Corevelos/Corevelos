import type { AgentLoginSession } from '@corevelos/contract'
import { useQueryClient } from '@tanstack/react-query'
import { ExternalLink, KeyRound, LoaderCircle, X } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Badge, type BadgeProps } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card'
import { CopyButton } from '../../components/ui/copy-button'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { credentialKeys, useAgentLoginSession, useCancelAgentLogin, useSubmitAgentLogin } from './api'

function loginStatusTone(status: AgentLoginSession['status']): BadgeProps['variant'] {
  switch (status) {
    case 'completed':
      return 'running'
    case 'failed':
      return 'error'
    case 'expired':
      return 'paused'
    case 'starting':
    case 'pending':
      return 'info'
    case 'cancelled':
      return 'neutral'
    default:
      return 'neutral'
  }
}

function isActiveStatus(status: AgentLoginSession['status']): boolean {
  return status === 'starting' || status === 'pending'
}

export function SubscriptionLoginPanel({
  sessionId,
  onClose,
}: {
  sessionId: string
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const query = useAgentLoginSession(sessionId)
  const session = query.data
  const submit = useSubmitAgentLogin()
  const cancel = useCancelAgentLogin()
  const [input, setInput] = useState('')
  const [inputError, setInputError] = useState<string | undefined>(undefined)

  const completed = session?.status === 'completed'
  useEffect(() => {
    if (!completed) return
    void queryClient.invalidateQueries({ queryKey: credentialKeys.profilesAll })
  }, [completed, queryClient])

  const submitInput = () => {
    const value = input.trim()
    if (value.length === 0) {
      setInputError('Paste the verification code or input from the sign-in page.')
      return
    }
    setInputError(undefined)
    submit.mutate(
      { sessionId, input: value },
      {
        onSuccess: () => setInput(''),
      },
    )
  }

  const closePanel = () => {
    if (session !== undefined && isActiveStatus(session.status)) {
      cancel.mutate(sessionId, {
        onSuccess: () => onClose(),
        onError: () => onClose(),
      })
      return
    }
    onClose()
  }

  const active = session !== undefined && isActiveStatus(session.status)

  return (
    <Card>
      <CardHeader className="flex-wrap items-center">
        <div className="min-w-0">
          <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
            <KeyRound className="size-4 text-tone-brand" aria-hidden />
            Subscription sign-in
            {session ? (
              <Badge variant={loginStatusTone(session.status)} size="sm">
                {session.status}
              </Badge>
            ) : null}
          </CardTitle>
          <p className="pt-0.5 font-mono text-[0.7rem] text-text-faint">{sessionId}</p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={active ? 'Cancel sign-in' : 'Close sign-in panel'}
          title={active ? 'Cancel sign-in' : 'Close sign-in panel'}
          loading={cancel.isPending}
          onClick={closePanel}
        >
          <X className="size-4" aria-hidden />
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {query.isPending ? (
          <div className="flex items-center gap-2 text-xs text-text-muted" role="status">
            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
            Starting the guided sign-in sandbox…
          </div>
        ) : query.isError ? (
          <ErrorAlert error={query.error} title="Could not load the sign-in session" />
        ) : session === undefined ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <>
            {active ? (
              <div className="flex items-center gap-2 text-xs text-text-muted" role="status">
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden />
                Waiting for the vendor sign-in to finish. This panel checks every few seconds.
              </div>
            ) : null}

            <p className="text-sm leading-relaxed text-text-secondary">{session.instructions}</p>

            {session.url !== null ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-surface-sunken px-3 py-2 ring-1 ring-border-subtle ring-inset">
                <a
                  href={session.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex min-w-0 items-center gap-1.5 text-sm font-medium break-all text-text-link underline-offset-4 hover:underline"
                >
                  Open authorization page
                  <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                </a>
                <code className="sr-only">{session.url}</code>
                <CopyButton value={session.url} label="authorization URL" />
              </div>
            ) : null}

            {session.code !== null ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-surface-sunken px-3 py-2 ring-1 ring-border-subtle ring-inset">
                <span className="text-xs text-text-muted">Device code</span>
                <code className="font-mono text-base font-semibold tracking-wide text-text-primary">
                  {session.code}
                </code>
                <CopyButton value={session.code} label="device code" />
              </div>
            ) : null}

            {active ? (
              <form
                className="flex flex-col gap-2 rounded-md bg-surface-sunken/60 p-3 ring-1 ring-border-subtle ring-inset"
                onSubmit={(event) => {
                  event.preventDefault()
                  submitInput()
                }}
              >
                <Field
                  label="Verification code or sign-in input"
                  hint="Only needed when the vendor CLI prompts for a code. Submitting forwards your input to the waiting CLI."
                  error={inputError}
                >
                  {(control) => (
                    <Input
                      {...control}
                      value={input}
                      onChange={(event) => {
                        setInput(event.target.value)
                        if (inputError !== undefined) setInputError(undefined)
                      }}
                      placeholder="Paste code from the authorization page"
                      autoComplete="one-time-code"
                      spellCheck={false}
                      className="font-mono text-xs"
                    />
                  )}
                </Field>
                {submit.isError ? (
                  <ErrorAlert error={submit.error} title="Could not submit the sign-in input" />
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[0.7rem] text-text-faint">
                    Closing this panel while pending cancels the sign-in.
                  </span>
                  <Button
                    type="submit"
                    variant="secondary"
                    size="sm"
                    loading={submit.isPending}
                    disabled={input.trim().length === 0}
                  >
                    Send input
                  </Button>
                </div>
              </form>
            ) : null}

            {session.error !== null ? (
              <ErrorAlert failure={{ title: 'Sign-in did not complete', hint: session.error, tone: 'danger' }} />
            ) : null}

            {session.status === 'completed' && session.account !== null ? (
              <div className="rounded-md bg-state-running-bg px-3 py-2.5 text-xs text-state-running ring-1 ring-state-running/25 ring-inset">
                <p className="font-medium">
                  Signed in as {session.account.label || session.account.credentialId}.
                </p>
                <p className="pt-0.5">
                  Account <span className="font-mono">{session.account.id}</span> saved to the
                  credential profile{active ? '' : ' and ready for new agent turns'}.
                </p>
              </div>
            ) : null}

            {session.status === 'cancelled' ? (
              <p className="text-xs text-text-muted">Sign-in was cancelled and the relay sandbox cleaned up.</p>
            ) : null}

            {cancel.isError ? (
              <ErrorAlert error={cancel.error} title="Could not cancel the sign-in session" />
            ) : null}

            {!active ? (
              <div className="flex justify-end">
                <Button variant="secondary" size="sm" onClick={onClose}>
                  Close
                </Button>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  )
}

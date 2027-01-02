import type {
  AgentCredentialProfile,
  AgentCredentialProvider,
  AgentLoginSession,
  AgentLoginRelayCredentialId,
} from '@corevelos/contract'
import { useEffect, useState } from 'react'

import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { useStartAgentLogin } from './api'

export function StartAgentLoginDialog({
  open,
  onOpenChange,
  loginProviders,
  profiles,
  onStarted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  loginProviders: readonly AgentCredentialProvider[]
  profiles: readonly AgentCredentialProfile[]
  onStarted: (session: AgentLoginSession) => void
}) {
  const defaultProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0]
  const [credentialId, setCredentialId] = useState<string>('')
  const [profileId, setProfileId] = useState<string>('')
  const [label, setLabel] = useState('')
  const [template, setTemplate] = useState('')
  const [validationError, setValidationError] = useState<string | undefined>(undefined)
  const mutation = useStartAgentLogin()

  useEffect(() => {
    if (!open) return
    setCredentialId(loginProviders[0]?.id ?? '')
    setProfileId(defaultProfile?.id ?? '')
    setLabel('')
    setTemplate('')
    setValidationError(undefined)
    mutation.reset()
    // Reset only when opened; profiles/providers may load after opening without wiping input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open) return
    if (credentialId === '' && loginProviders[0] !== undefined) setCredentialId(loginProviders[0].id)
    if (profileId === '' && defaultProfile !== undefined) setProfileId(defaultProfile.id)
  }, [open, loginProviders, credentialId, profileId, defaultProfile])

  const submit = () => {
    if (!loginProviders.some((provider) => provider.id === credentialId)) {
      setValidationError('Choose a subscription provider.')
      return
    }
    if (profileId.length === 0) {
      setValidationError('Choose a credential profile.')
      return
    }
    setValidationError(undefined)
    mutation.mutate(
      {
        credentialId: credentialId as AgentLoginRelayCredentialId,
        profile: profileId,
        ...(label.trim().length === 0 ? {} : { label: label.trim() }),
        ...(template.trim().length === 0 ? {} : { template: template.trim() }),
      },
      {
        onSuccess: (session) => {
          onStarted(session)
          onOpenChange(false)
        },
      },
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (mutation.isPending) return
        onOpenChange(next)
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect a subscription</DialogTitle>
          <DialogDescription>
            Starts a short-lived guided sign-in inside a temporary sandbox running the vendor CLI.
            Open the authorization link, approve access, and paste any verification code back here.
            The resulting account is encrypted into the selected profile and the relay sandbox is
            cleaned up.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <Field label="Subscription" required>
            {(control) => (
              <Select value={credentialId} onValueChange={setCredentialId}>
                <SelectTrigger id={control.id} aria-label="Subscription provider">
                  <SelectValue placeholder="Select a provider" />
                </SelectTrigger>
                <SelectContent>
                  {loginProviders.map((provider) => (
                    <SelectItem key={provider.id} value={provider.id}>
                      {provider.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>

          <Field label="Credential profile" required error={validationError}>
            {(control) => (
              <Select value={profileId} onValueChange={setProfileId}>
                <SelectTrigger id={control.id} aria-label="Credential profile">
                  <SelectValue placeholder="Select a profile" />
                </SelectTrigger>
                <SelectContent>
                  {profiles.map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.name}
                      {profile.isDefault ? ' (default)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>

          <Field label="Label" hint="Optional name shown on the resulting account.">
            {(control) => (
              <Input
                {...control}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="Claude Pro"
                autoComplete="off"
              />
            )}
          </Field>

          <Field
            label="Login template"
            hint="Optional template that ships the vendor CLI. Leave empty to use the deployment's configured login template; the relay reports an actionable error if none is configured."
          >
            {(control) => (
              <Input
                {...control}
                value={template}
                onChange={(event) => setTemplate(event.target.value)}
                placeholder="corevelos-claude-login"
                autoComplete="off"
                spellCheck={false}
                className="font-mono text-xs"
              />
            )}
          </Field>

          {loginProviders.length === 0 ? (
            <p className="text-xs text-text-muted">No subscription providers are available.</p>
          ) : null}

          {mutation.isError ? (
            <ErrorAlert error={mutation.error} title="Could not start the sign-in session" />
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-muted">
            <Badge variant="info" size="sm">
              Guided relay
            </Badge>
            <span>Only OAuth tokens or credential files produced by the vendor CLI are stored.</span>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={mutation.isPending}
              disabled={loginProviders.length === 0 || credentialId.length === 0 || profileId.length === 0}
            >
              Start sign-in
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

import {
  AddAgentCredentialAccountBodySchema,
  type AddAgentCredentialAccountBody,
  type AgentCredentialAccount,
  type AgentCredentialProfile,
  type AgentCredentialProvider,
  type AgentCredentialId,
} from '@corevelos/contract'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { Alert } from '../../components/ui/alert'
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
import { Input, Textarea } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { describeError } from '../../lib/api/errors'
import { useAddAgentCredentialAccount } from './api'

const METADATA_LABELS: Record<string, string> = {
  baseUrl: 'Base URL',
  model: 'Model',
  region: 'Region',
  email: 'Account email',
}

const METADATA_HINTS: Record<string, string> = {
  baseUrl: 'Required by compatible-endpoint providers: the API base URL including scheme.',
  model: 'Optional default model name for harnesses that accept one.',
  region: 'Required by Amazon Bedrock: the AWS region, e.g. us-east-1.',
  email: 'Optional metadata shown on the account; never used as a secret.',
}

function metadataRequired(provider: AgentCredentialProvider, key: string): boolean {
  if (key === 'baseUrl') {
    return (
      provider.id === 'corevelos-ai-key' ||
      provider.id === 'custom-api-key'
    )
  }
  if (key === 'region') return provider.id === 'aws-bedrock'
  return false
}

export function AddAgentCredentialDialog({
  open,
  onOpenChange,
  profiles,
  providers,
  initialProfileId,
  initialCredentialId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  profiles: readonly AgentCredentialProfile[]
  providers: readonly AgentCredentialProvider[]
  initialProfileId?: string
  initialCredentialId?: AgentCredentialProvider['id']
}) {
  const defaultProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0]
  const [credentialId, setCredentialId] = useState<string>('')
  const [profileId, setProfileId] = useState<string>('')
  const [label, setLabel] = useState('')
  const [secretValues, setSecretValues] = useState<Record<string, string>>({})
  const [metadataValues, setMetadataValues] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [generalError, setGeneralError] = useState<string | undefined>(undefined)
  const mutation = useAddAgentCredentialAccount()

  useEffect(() => {
    if (!open) return
    setCredentialId(
      initialCredentialId !== undefined && providers.some((entry) => entry.id === initialCredentialId)
        ? initialCredentialId
        : (providers[0]?.id ?? ''),
    )
    setProfileId(initialProfileId ?? defaultProfile?.id ?? '')
    setLabel('')
    setSecretValues({})
    setMetadataValues({})
    setErrors({})
    setGeneralError(undefined)
    mutation.reset()
    // Reset only when the dialog opens; changing profiles while open must not wipe typed secrets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open) return
    if (credentialId !== '' && providers.some((provider) => provider.id === credentialId)) return
    if (providers[0] !== undefined) setCredentialId(providers[0].id)
  }, [open, providers, credentialId])

  useEffect(() => {
    if (!open) return
    if (profileId !== '' && profiles.some((profile) => profile.id === profileId)) return
    const fallback = initialProfileId ?? defaultProfile?.id
    if (fallback !== undefined) setProfileId(fallback)
  }, [open, profiles, profileId, initialProfileId, defaultProfile?.id])

  const provider = providers.find((entry) => entry.id === credentialId)

  const clearError = (key: string) => {
    setErrors((previous) => {
      if (!(key in previous)) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
  }

  const requestClose = (next: boolean) => {
    if (mutation.isPending) return
    if (!next) {
      setSecretValues({})
      setMetadataValues({})
      setLabel('')
    }
    onOpenChange(next)
  }

  const submit = () => {
    if (provider === undefined) {
      setGeneralError('Choose a credential provider.')
      return
    }
    const nextErrors: Record<string, string> = {}
    const secret: Record<string, string> = {}
    for (const field of provider.fields) {
      const value = (secretValues[field.key] ?? '').trim()
      if (value.length > 0) secret[field.key] = value
      if (field.required && value.length === 0) {
        nextErrors[`field:${field.key}`] = `${field.label} is required.`
      }
    }
    if (
      provider.fields.length > 0 &&
      provider.fields.every((field) => (secretValues[field.key] ?? '').trim().length === 0)
    ) {
      nextErrors['fields'] = `${
        provider.id === 'claude-subscription'
          ? 'Provide a setup token or the contents of ~/.claude/.credentials.json.'
          : 'Provide at least one credential field.'
      }`
    }
    const metadata: Record<string, string> = {}
    for (const key of provider.metadataKeys) {
      const value = (metadataValues[key] ?? '').trim()
      if (value.length > 0) metadata[key] = value
      if (metadataRequired(provider, key) && value.length === 0) {
        nextErrors[`metadata:${key}`] = `${METADATA_LABELS[key] ?? key} is required for ${provider.label}.`
      }
    }
    if (profileId.length === 0) nextErrors.profile = 'Choose a credential profile.'
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      setGeneralError(undefined)
      return
    }

    const candidate: AddAgentCredentialAccountBody = {
      credentialId: provider.id as AgentCredentialId,
      ...(profileId.length === 0 ? {} : { profile: profileId }),
      ...(label.trim().length === 0 ? {} : { label: label.trim() }),
      ...(Object.keys(secret).length === 0 ? {} : { secret }),
      ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
    }
    const parsed = AddAgentCredentialAccountBodySchema.safeParse(candidate)
    if (!parsed.success) {
      const mapped: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const path = issue.path.join('.')
        mapped[path] = issue.message
      }
      setErrors(mapped)
      setGeneralError('Check the highlighted fields.')
      return
    }
    setErrors({})
    setGeneralError(undefined)
    mutation.mutate(parsed.data, {
      onSuccess: (account: AgentCredentialAccount) => {
        const profileName =
          profiles.find((profile) => profile.id === account.profileId)?.name ?? account.profileId
        toast.success(`Added ${provider.label} to ${profileName}.`)
        setSecretValues({})
        setMetadataValues({})
        setLabel('')
        onOpenChange(false)
      },
      onError: (error) => {
        setGeneralError(describeError(error).hint ?? describeError(error).title)
      },
    })
  }

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add credential account</DialogTitle>
          <DialogDescription>
            Store an API key, cloud credential, or login file in a profile. Secret values are
            write-only: they are sent once to the control plane, encrypted at rest, and never
            returned by the API or shown again.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <Field label="Provider" required error={errors.credentialId}>
            {(control) => (
              <Select
                value={credentialId}
                onValueChange={(value) => {
                  setCredentialId(value)
                  setSecretValues({})
                  setMetadataValues({})
                  setErrors({})
                  setGeneralError(undefined)
                }}
              >
                <SelectTrigger id={control.id} aria-label="Credential provider">
                  <SelectValue placeholder="Select a provider" />
                </SelectTrigger>
                <SelectContent>
                  {providers.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>

          {provider === undefined ? null : (
            <div className="rounded-lg bg-surface-sunken/70 px-3 py-2.5 text-xs leading-relaxed text-text-muted ring-1 ring-border-subtle ring-inset">
              <p>{provider.description}</p>
              <div className="flex flex-wrap items-center gap-1.5 pt-2">
                <span className="text-text-faint">Harnesses:</span>
                {provider.harnesses.map((harness) => (
                  <Badge key={harness} variant="neutral" size="sm">
                    {harness}
                  </Badge>
                ))}
                {provider.loginRelay ? (
                  <Badge variant="info" size="sm">
                    Guided sign-in available
                  </Badge>
                ) : null}
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Credential profile" required error={errors.profile}>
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
            <Field label="Label" hint="Optional human name, e.g. personal or team.">
              {(control) => (
                <Input
                  {...control}
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder="Main account"
                  autoComplete="off"
                />
              )}
            </Field>
          </div>

          {provider === undefined ? null : provider.fields.length === 0 ? null : (
            <div className="flex flex-col gap-3">
              {provider.fields.map((field) => {
                const multiline = field.key === 'content' || field.label.includes('{') || field.label.includes('/')
                const error = errors[`field:${field.key}`] ?? (field.key === provider.fields[0]?.key ? errors.fields : undefined)
                const value = secretValues[field.key] ?? ''
                return (
                  <Field
                    key={`${provider.id}:${field.key}`}
                    label={field.label}
                    required={field.required}
                    hint={field.placeholder ? `Example: ${field.placeholder}` : undefined}
                    error={error}
                  >
                    {(control) =>
                      multiline ? (
                        <Textarea
                          {...control}
                          value={value}
                          onChange={(event) => {
                            setSecretValues((previous) => ({ ...previous, [field.key]: event.target.value }))
                            clearError(`field:${field.key}`)
                            clearError('fields')
                          }}
                          placeholder={field.placeholder}
                          className="min-h-24 font-mono text-xs"
                          autoComplete="off"
                          spellCheck={false}
                        />
                      ) : (
                        <Input
                          {...control}
                          type="password"
                          value={value}
                          onChange={(event) => {
                            setSecretValues((previous) => ({ ...previous, [field.key]: event.target.value }))
                            clearError(`field:${field.key}`)
                            clearError('fields')
                          }}
                          placeholder={field.placeholder}
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono text-xs"
                        />
                      )
                    }
                  </Field>
                )
              })}
              {errors.fields === undefined ? null : (
                <p className="text-xs text-state-error">{errors.fields}</p>
              )}
            </div>
          )}

          {provider === undefined || provider.metadataKeys.length === 0 ? null : (
            <div className="grid gap-3 sm:grid-cols-2">
              {provider.metadataKeys.map((key) => (
                <Field
                  key={`${provider.id}:metadata:${key}`}
                  label={METADATA_LABELS[key] ?? key}
                  required={metadataRequired(provider, key)}
                  hint={METADATA_HINTS[key] ?? 'Optional non-secret metadata.'}
                  error={errors[`metadata:${key}`]}
                >
                  {(control) => (
                    <Input
                      {...control}
                      value={metadataValues[key] ?? ''}
                      onChange={(event) => {
                        const value = event.target.value
                        setMetadataValues((previous) => ({ ...previous, [key]: value }))
                        clearError(`metadata:${key}`)
                      }}
                      placeholder={key === 'baseUrl' ? 'https://api.example.com/v1' : key === 'region' ? 'us-east-1' : undefined}
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono text-xs"
                    />
                  )}
                </Field>
              ))}
            </div>
          )}

          {generalError === undefined ? null : (
            <Alert variant="danger" title="Could not add credential account">
              {generalError}
            </Alert>
          )}
          {mutation.isError && generalError === undefined ? (
            <ErrorAlert error={mutation.error} title="Could not add credential account" />
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={mutation.isPending}
              onClick={() => requestClose(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={mutation.isPending}
              disabled={provider === undefined || profileId.length === 0}
            >
              Add account
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

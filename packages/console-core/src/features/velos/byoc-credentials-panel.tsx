import {
  CreateVelosCredentialBodySchema,
  VELOS_BYOC_PROVIDERS,
  type VelosByocProviderId,
} from '@corevelos/contract'
import { KeyRound, Plus, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { toast } from 'sonner'

import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { describeError } from '../../lib/api/errors'
import {
  useCreateVelosCredential,
  useDeleteVelosCredential,
  useVelosCredentials,
} from '../../lib/api/core-hooks'
import { formatRelative } from '../../lib/format'

const PROVIDER_LABELS: Readonly<Record<VelosByocProviderId, string>> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI (GPT / o-series)',
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  'openai-compatible': 'OpenAI-Compatible (Ollama / vLLM / LiteLLM)',
}

/**
 * Bring-Your-Own-Credentials (BYOC) LLM key management panel for Velos AI Agent.
 *
 * Keys are encrypted at rest with AES-256-GCM on the control plane and are never
 * echoed back after save. Used in OSS self-hosted mode (zero managed AI gateway).
 */
export function VelosByocCredentialsPanel() {
  const credentials = useVelosCredentials()
  const createCredential = useCreateVelosCredential()
  const deleteCredential = useDeleteVelosCredential()

  const [providerId, setProviderId] = useState<VelosByocProviderId>('anthropic')
  const [label, setLabel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [defaultModel, setDefaultModel] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<{ id: string; label: string } | null>(null)

  const labelRef = useRef<HTMLInputElement>(null)
  const apiKeyRef = useRef<HTMLInputElement>(null)
  const baseUrlRef = useRef<HTMLInputElement>(null)
  const defaultModelRef = useRef<HTMLInputElement>(null)

  const requiresBaseUrl = providerId === 'openai-compatible'

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setSubmitError(null)

    const payload = {
      providerId,
      label: label.trim(),
      apiKey: apiKey.trim(),
      ...(baseUrl.trim() !== '' ? { baseUrl: baseUrl.trim() } : {}),
      ...(defaultModel.trim() !== '' ? { defaultModel: defaultModel.trim() } : {}),
    }
    const parsed = CreateVelosCredentialBodySchema.safeParse(payload)
    const fieldErrors: Record<string, string> = {}

    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '')
        if (key && !(key in fieldErrors)) fieldErrors[key] = issue.message
      }
    }
    if (requiresBaseUrl && !payload.baseUrl) {
      fieldErrors.baseUrl = 'A base URL (e.g. http://127.0.0.1:11434/v1) is required for OpenAI-compatible providers.'
    }

    if (Object.keys(fieldErrors).length > 0) {
      setErrors(fieldErrors)
      if (fieldErrors.label) labelRef.current?.focus()
      else if (fieldErrors.apiKey) apiKeyRef.current?.focus()
      else if (fieldErrors.baseUrl) baseUrlRef.current?.focus()
      else if (fieldErrors.defaultModel) defaultModelRef.current?.focus()
      return
    }

    setErrors({})
    try {
      const created = await createCredential.mutateAsync(parsed.data!)
      setLabel('')
      setApiKey('')
      setBaseUrl('')
      setDefaultModel('')
      toast.success(`Saved ${PROVIDER_LABELS[providerId]} credential "${created.label}"`)
    } catch (error) {
      const desc = describeError(error)
      setSubmitError(desc.hint ?? desc.title)
    }
  }

  const handleDelete = async (credentialId: string, credLabel: string) => {
    try {
      await deleteCredential.mutateAsync(credentialId)
      setPendingDelete(null)
      toast.success(`Removed credential "${credLabel}"`)
    } catch (error) {
      const desc = describeError(error)
      toast.error(desc.hint ?? desc.title)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-4 text-text-muted" aria-hidden />
          Velos Agent LLM Credentials (BYOC)
        </CardTitle>
        <CardDescription>
          Connect your own Anthropic, OpenAI, Google Gemini, OpenRouter, or self-hosted
          OpenAI-compatible endpoint. Keys are encrypted at rest with AES-256-GCM and injected
          only into your agent sandbox runtime.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-6">
        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Provider">
              {(control) => (
                <Select
                  value={providerId}
                  onValueChange={(next) => {
                    setProviderId(next as VelosByocProviderId)
                    setErrors((prev) => ({ ...prev, baseUrl: '' }))
                  }}
                >
                  <SelectTrigger {...control}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {VELOS_BYOC_PROVIDERS.map((id) => (
                      <SelectItem key={id} value={id}>
                        {PROVIDER_LABELS[id]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>

            <Field
              label="Label"
              hint="A friendly name shown in the model picker."
              error={errors.label || undefined}
            >
              {(control) => (
                <Input
                  {...control}
                  ref={labelRef}
                  value={label}
                  autoComplete="off"
                  placeholder="Personal key"
                  aria-invalid={Boolean(errors.label)}
                  onChange={(e) => {
                    setLabel(e.target.value)
                    if (errors.label) setErrors((prev) => ({ ...prev, label: '' }))
                  }}
                />
              )}
            </Field>
          </div>

          <Field
            label={requiresBaseUrl ? 'API Key (optional for local servers)' : 'API Key'}
            hint={
              requiresBaseUrl
                ? 'Optional for local Ollama or vLLM servers; stored encrypted if provided.'
                : 'Stored encrypted; never displayed again after saving.'
            }
            error={errors.apiKey || undefined}
          >
            {(control) => (
              <Input
                {...control}
                ref={apiKeyRef}
                type="password"
                value={apiKey}
                autoComplete="new-password"
                spellCheck={false}
                placeholder={requiresBaseUrl ? 'Optional' : 'sk-...'}
                aria-invalid={Boolean(errors.apiKey)}
                onChange={(e) => {
                  setApiKey(e.target.value)
                  if (errors.apiKey) setErrors((prev) => ({ ...prev, apiKey: '' }))
                }}
              />
            )}
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={requiresBaseUrl ? 'Base URL' : 'Custom Base URL (optional)'}
              hint={
                requiresBaseUrl
                  ? 'Required for Ollama, vLLM, LiteLLM, or proxies (e.g. http://host.docker.internal:11434/v1).'
                  : 'Leave blank to use the provider’s official endpoint.'
              }
              error={errors.baseUrl || undefined}
            >
              {(control) => (
                <Input
                  {...control}
                  ref={baseUrlRef}
                  type="url"
                  value={baseUrl}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={requiresBaseUrl ? 'http://host.docker.internal:11434/v1' : 'https://...'}
                  aria-invalid={Boolean(errors.baseUrl)}
                  onChange={(e) => {
                    setBaseUrl(e.target.value)
                    if (errors.baseUrl) setErrors((prev) => ({ ...prev, baseUrl: '' }))
                  }}
                />
              )}
            </Field>

            <Field
              label={requiresBaseUrl ? 'Model ID' : 'Custom Model ID (optional)'}
              hint={
                requiresBaseUrl
                  ? 'Model exposed by your endpoint (e.g. qwen2.5-coder:14b, llama3.2).'
                  : 'Optional custom model ID added alongside the provider’s presets.'
              }
              error={errors.defaultModel || undefined}
            >
              {(control) => (
                <Input
                  {...control}
                  ref={defaultModelRef}
                  value={defaultModel}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={requiresBaseUrl ? 'qwen2.5-coder:14b' : 'Optional model ID'}
                  aria-invalid={Boolean(errors.defaultModel)}
                  onChange={(e) => {
                    setDefaultModel(e.target.value)
                    if (errors.defaultModel) setErrors((prev) => ({ ...prev, defaultModel: '' }))
                  }}
                />
              )}
            </Field>
          </div>

          {submitError ? (
            <Alert variant="danger" title="Could not save credential">
              {submitError}
            </Alert>
          ) : null}

          <div className="flex justify-end">
            <Button type="submit" size="sm" loading={createCredential.isPending}>
              <Plus className="size-3.5" aria-hidden />
              Save credential
            </Button>
          </div>
        </form>

        <div className="space-y-2 border-t border-border-subtle pt-4">
          <h3 className="text-xs font-medium uppercase tracking-wide text-text-muted">
            Saved credentials
          </h3>

          {credentials.isPending ? (
            <Skeleton className="h-12 w-full" />
          ) : credentials.isError ? (
            <Alert variant="danger" title="Could not load saved credentials">
              {describeError(credentials.error).hint ?? describeError(credentials.error).title}
            </Alert>
          ) : credentials.data.length === 0 ? (
            <p className="text-xs text-text-muted">
              No credentials saved yet. Add one above or configure provider API keys via server
              environment variables (
              <code className="rounded-xs bg-surface-sunken px-1 py-0.5 font-mono text-[0.9em]">
                ANTHROPIC_API_KEY
              </code>
              ,{' '}
              <code className="rounded-xs bg-surface-sunken px-1 py-0.5 font-mono text-[0.9em]">
                OPENAI_API_KEY
              </code>
              , etc.).
            </p>
          ) : (
            <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle">
              {credentials.data.map((cred) => (
                <li
                  key={cred.id}
                  className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-text-primary">{cred.label}</span>
                      <Badge variant="neutral">{cred.providerId}</Badge>
                      {cred.defaultModel ? <Badge variant="neutral">{cred.defaultModel}</Badge> : null}
                    </div>
                    <p className="truncate text-text-muted">
                      {cred.baseUrl ? `${cred.baseUrl} · ` : ''}
                      Added {formatRelative(cred.createdAt)}
                      {cred.lastUsedAt ? ` · Last used ${formatRelative(cred.lastUsedAt)}` : ''}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={deleteCredential.isPending}
                    aria-label={`Delete ${cred.label}`}
                    onClick={() => setPendingDelete({ id: cred.id, label: cred.label })}
                  >
                    <Trash2 className="size-3.5 text-text-muted" aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <Dialog
          open={pendingDelete !== null}
          onOpenChange={(open) => {
            if (!open && !deleteCredential.isPending) setPendingDelete(null)
          }}
        >
          <DialogContent
            className="w-[calc(100%_-_2rem)] max-w-md"
            showClose={!deleteCredential.isPending}
          >
            <DialogHeader>
              <DialogTitle>Delete credential?</DialogTitle>
              <DialogDescription>
                Remove “{pendingDelete?.label}” from saved Velos LLM credentials? Conversations
                using this key will need another credential or model selected before their next run.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={deleteCredential.isPending}
                onClick={() => setPendingDelete(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={deleteCredential.isPending}
                onClick={() => {
                  if (pendingDelete) void handleDelete(pendingDelete.id, pendingDelete.label)
                }}
              >
                Delete credential
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}

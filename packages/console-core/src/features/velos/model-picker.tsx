import { useState } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown, LoaderCircle } from 'lucide-react'
import type { VelosConversation, VelosProviderInfo } from '@corevelos/contract'
import { useConsoleFeatures } from '../../runtime/console-context'
import { ConsoleLink } from '../../runtime/console-link'
import { isVelosModelAvailable } from './workspace-model'

export interface SelectedVelosModel {
  providerId: string
  modelId: string
  credentialId?: string | null
}

const FALLBACK_MODEL_NAMES: Readonly<Record<string, string>> = {
  'muse-ember-1.1': 'Muse Ember 1.1',
  'muse-ember-1.0': 'Muse Ember 1.0',
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
}

export function modelDisplayName(
  id: string | null,
  providers: readonly VelosProviderInfo[],
  providerId?: string | null,
): string {
  const matchingProvider = providerId
    ? providers.find((provider) => provider.providerId === providerId)
    : undefined
  const model =
    matchingProvider?.models.find((item) => item.id === id) ??
    providers.flatMap((provider) => provider.models).find((item) => item.id === id)
  return model?.name ?? (id !== null ? FALLBACK_MODEL_NAMES[id] ?? id : 'Choose model')
}

export function ModelPicker({
  conversation,
  providers,
  loading,
  loadError,
  busy,
  saving,
  onRetry,
  onSelect,
  onSelectModel,
}: {
  conversation: VelosConversation
  providers: readonly VelosProviderInfo[]
  loading: boolean
  loadError: boolean
  busy: boolean
  saving: boolean
  onRetry: () => void
  onSelect: (modelId: string) => Promise<unknown>
  /** Optional multi-provider callback for BYOC deployments. */
  onSelectModel?: (selection: SelectedVelosModel) => Promise<unknown>
}) {
  const features = useConsoleFeatures()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const multiProvider =
    providers.length > 1 || providers.some((provider) => provider.providerId !== 'corevelos')
  const flatItems = providers.flatMap((provider) =>
    provider.models.map((model) => ({
      key: `${provider.providerId}:${provider.credentialId ?? 'default'}:${model.id}`,
      providerId: provider.providerId,
      providerName: provider.name,
      credentialId: provider.credentialId,
      modelId: model.id,
      modelName: model.name,
    })),
  )

  const selectedProviderId = conversation.providerId ?? ''
  const selectionValid = loading || loadError || isVelosModelAvailable(conversation, providers)
  const selectedId = selectionValid ? conversation.modelId : null
  const selectedKey =
    selectedId === null || selectedProviderId === ''
      ? ''
      : (flatItems.find(
          (item) =>
            item.modelId === selectedId &&
            item.providerId === selectedProviderId &&
            (conversation.credentialId == null || item.credentialId === conversation.credentialId),
        )?.key ?? `${selectedProviderId}:default:${selectedId}`)

  const label = modelDisplayName(selectedId, providers, selectionValid ? conversation.providerId : null)

  const choose = async (item: (typeof flatItems)[number]): Promise<void> => {
    if (busy || saving) return
    if (item.key === selectedKey) {
      setOpen(false)
      return
    }
    setError(null)
    try {
      if (onSelectModel) {
        const nextCredentialId =
          item.credentialId !== undefined
            ? item.credentialId
            : conversation.credentialId != null
              ? null
              : undefined
        await onSelectModel({
          providerId: item.providerId,
          modelId: item.modelId,
          ...(nextCredentialId !== undefined ? { credentialId: nextCredentialId } : {}),
        })
      } else {
        await onSelect(item.modelId)
      }
      setOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not change model. Try again.')
    }
  }

  return (
    <Menu.Root
      open={open}
      onOpenChange={(value) => {
        if (!saving) {
          setOpen(value)
          if (value) setError(null)
        }
      }}
    >
      <Menu.Trigger asChild>
        <button
          type="button"
          aria-label={`Choose model, selected ${label}`}
          disabled={saving}
          className="inline-flex h-8 min-w-0 max-w-44 items-center gap-1.5 border-0 bg-transparent px-1 text-xs font-medium text-text-muted outline-none transition-colors hover:text-text-primary focus-visible:text-text-primary focus-visible:underline focus-visible:decoration-brand-400 focus-visible:underline-offset-4 disabled:cursor-wait data-[state=open]:text-text-primary sm:max-w-56"
        >
          <span className="truncate">{label}</span>
          {saving ? (
            <LoaderCircle aria-hidden className="size-3 shrink-0 animate-spin motion-reduce:animate-none" />
          ) : (
            <ChevronDown aria-hidden className="size-3 shrink-0 text-text-faint" />
          )}
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={16}
          aria-label="Available models"
          className="z-50 max-h-(--radix-dropdown-menu-content-available-height) w-[min(17rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-border-default bg-secondary-bg p-1 shadow-overlay outline-none duration-100 data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:animate-none"
        >
          {loading ? (
            <p role="status" className="px-2.5 py-2 text-xs text-text-muted">
              Loading models…
            </p>
          ) : loadError ? (
            <div role="alert" className="space-y-1 px-2.5 py-2 text-xs text-text-muted">
              <p>Could not load models.</p>
              <Menu.Item
                onSelect={(event) => {
                  event.preventDefault()
                  onRetry()
                }}
                className="cursor-pointer py-1 text-text-link outline-none data-highlighted:underline"
              >
                Try again
              </Menu.Item>
            </div>
          ) : flatItems.length === 0 ? (
            <div role="status" className="space-y-1.5 px-2.5 py-2 text-xs leading-relaxed text-text-muted">
              <p>No models are available for this workspace yet.</p>
              {features.velosByoc ? (
                <ConsoleLink
                  to="/settings"
                  onClick={() => setOpen(false)}
                  className="inline-block font-medium text-text-link hover:underline"
                >
                  Add an LLM API key in Settings →
                </ConsoleLink>
              ) : null}
            </div>
          ) : (
            <Menu.RadioGroup value={selectedKey}>
              {providers.map((provider) => {
                const providerItems = flatItems.filter(
                  (item) =>
                    item.providerId === provider.providerId &&
                    item.credentialId === provider.credentialId,
                )
                if (providerItems.length === 0) return null
                return (
                  <div key={`${provider.providerId}:${provider.credentialId ?? 'default'}`}>
                    {multiProvider ? (
                      <Menu.Label className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-text-faint">
                        {provider.name}
                      </Menu.Label>
                    ) : null}
                    {providerItems.map((item) => (
                      <Menu.RadioItem
                        key={item.key}
                        value={item.key}
                        textValue={item.modelName}
                        disabled={busy || saving}
                        onSelect={(event) => {
                          event.preventDefault()
                          void choose(item)
                        }}
                        className="flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-sm px-2.5 py-1.5 text-xs text-text-secondary outline-none transition-colors data-highlighted:bg-surface-hover data-highlighted:text-text-primary data-disabled:cursor-not-allowed data-disabled:opacity-50"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium">{item.modelName}</span>
                        <Menu.ItemIndicator>
                          <Check aria-hidden className="size-3.5 shrink-0 text-text-primary" />
                        </Menu.ItemIndicator>
                      </Menu.RadioItem>
                    ))}
                  </div>
                )
              })}
            </Menu.RadioGroup>
          )}
          {busy ? (
            <p className="px-2.5 py-2 text-xs leading-relaxed text-text-muted">
              You can change models after this task finishes.
            </p>
          ) : null}
          {saving ? (
            <p role="status" className="px-2.5 py-2 text-xs text-text-muted">
              Changing model…
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="px-2.5 py-2 text-xs text-state-error">
              {error}
            </p>
          ) : null}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}

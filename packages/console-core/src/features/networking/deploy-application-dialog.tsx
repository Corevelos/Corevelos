import {
  CreateHostedReleaseSchema,
  CreateHostedServiceSchema,
  HostedAppPortSchema,
  HostedPortSuggestionRequestSchema,
  HostedReleaseSchema,
  type CreateHostedService,
  type HostedService,
} from '@corevelos/contract'
import { ConsoleLink } from '../../runtime/console-link'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Box,
  Check,
  ExternalLink,
  GitBranch,
  Globe,
  Layers,
  Lock,
  LockKeyhole,
  RefreshCw,
  Waypoints,
  Workflow,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { z } from 'zod'
import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { SERVICE_ACCESS } from '../../lib/hosting'
import { cn } from '../../lib/utils'
import {
  createHostedService,
  hostingKeys,
  hostingPath,
  startGitHubConnect,
  useGitHubBranches,
  useGitHubInstallations,
  useGitHubPortSuggestion,
  useGitHubRepositories,
} from './api'
import { networkSelectClass } from './service-dialogs'

const sources = [
  { kind: 'github', label: 'GitHub', description: 'Build & deploy from a repo', icon: GitBranch },
  { kind: 'image', label: 'Docker image', description: 'Run a registry image digest', icon: Box },
  { kind: 'template', label: 'Machine template', description: 'Boot a saved image template', icon: Layers },
] as const

const accessModes: readonly {
  mode: HostedService['mode']
  icon: typeof Globe
}[] = [
  { mode: 'https', icon: Globe },
  { mode: 'private', icon: LockKeyhole },
  { mode: 'tcp', icon: Waypoints },
  { mode: 'worker', icon: Workflow },
]

function imageRegistry(image: string) {
  const first = image.trim().split('/')[0]!
  return image.includes('/') && /[.:]/.test(first) ? first.toLowerCase() : 'docker.io'
}

function defaultServiceName(repoFullName: string) {
  const raw = repoFullName.split('/').pop() ?? ''
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return cleaned || ''
}

type Request = z.output<typeof CreateHostedReleaseSchema>

export interface DeployApplicationInitialPreset {
  id: string
  title?: string
  description?: string
  defaultSource?: (typeof sources)[number]['kind']
  mode?: HostedService['mode']
  port?: string
  readinessPath?: string
  prPreviews?: boolean
  namePlaceholder?: string
}

export interface DeployApplicationViewProps {
  projectId: string
  projectName?: string
  service?: HostedService
  imageAvailable: boolean
  githubAvailable: boolean
  githubAppAvailable?: boolean
  releaseTargetPortsAvailable?: boolean
  buildRegistry?: string
  buildRegistryManaged?: boolean
  publicTcpAvailable?: boolean
  initialPreset?: DeployApplicationInitialPreset
  backLabel?: string
  onClose: (created?: HostedService) => void
  onDeployed: (service: HostedService) => void
}

/**
 * Dedicated full-page workflow for deploying a new application or publishing a new release.
 */
export function DeployApplicationView({
  projectId,
  projectName,
  service,
  imageAvailable,
  githubAvailable,
  githubAppAvailable,
  releaseTargetPortsAvailable,
  buildRegistry,
  buildRegistryManaged,
  publicTcpAvailable,
  initialPreset,
  backLabel,
  onClose,
  onDeployed,
}: DeployApplicationViewProps) {
  const formId = useId()
  const client = useQueryClient()
  const created = useRef<HostedService | undefined>(service)
  const pendingCredentials = useRef<{ registry: string; username: string; password: string } | undefined>(undefined)
  const request = useRef<{ fingerprint: string; id: string } | undefined>(undefined)
  const initialSource = service?.sourceConfig
  const [kind, setKind] = useState<(typeof sources)[number]['kind']>(() => {
    const preferred = initialPreset?.defaultSource
    if (preferred === 'github' && githubAvailable) return 'github'
    if (preferred === 'image' && imageAvailable) return 'image'
    if (preferred === 'template') return 'template'
    return githubAvailable ? 'github' : imageAvailable ? 'image' : 'template'
  })
  const [name, setName] = useState('')
  const [mode, setMode] = useState<HostedService['mode']>(service?.mode ?? initialPreset?.mode ?? 'https')
  const [portMode, setPortMode] = useState<'auto' | 'manual'>(
    initialSource?.targetPort === 'auto' || (!service && initialPreset?.port === undefined) ? 'auto' : 'manual',
  )
  const [manualPort, setManualPort] = useState<{ source: string; value: string }>()
  const [source, setSource] = useState(initialSource?.repository ?? '')
  const [ref, setRef] = useState(initialSource?.branch ?? 'main')
  const [directory, setDirectory] = useState(initialSource?.directory ?? '')
  const [builder, setBuilder] = useState(initialSource?.builder ?? 'auto')
  const [dockerfile, setDockerfile] = useState(initialSource?.dockerfile ?? '')
  const [command, setCommand] = useState(initialSource?.command ? JSON.stringify(initialSource.command) : '')
  const [readiness, setReadiness] = useState(initialSource?.readinessPath ?? initialPreset?.readinessPath ?? '/')
  const [registryUser, setRegistryUser] = useState('')
  const [registryPassword, setRegistryPassword] = useState('')
  const [manualGitHub, setManualGitHub] = useState(false)
  const [repoSearch, setRepoSearch] = useState('')
  const [selectedInstallation, setSelectedInstallation] = useState<number | undefined>(initialSource?.installationId)
  const [autoDeploy, setAutoDeploy] = useState(initialSource?.autoDeploy ?? true)
  const [prPreviews, setPrPreviews] = useState(initialSource?.prPreviews ?? initialPreset?.prPreviews ?? false)
  const [customSha, setCustomSha] = useState(false)
  const [error, setError] = useState('')

  const useGitHubApp = kind === 'github' && Boolean(githubAppAvailable) && !manualGitHub
  const installations = useGitHubInstallations(useGitHubApp)
  const activeInstallation = selectedInstallation ?? installations.data?.[0]?.installationId
  const repositories = useGitHubRepositories(useGitHubApp ? activeInstallation : undefined, repoSearch)
  const branches = useGitHubBranches(useGitHubApp ? activeInstallation : undefined, source)
  const installationId = useGitHubApp ? activeInstallation : undefined
  const githubSource = useMemo(
    () => ({
      kind: 'github' as const,
      installationId,
      repository: source.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, ''),
      ref: ref.trim(),
      directory: directory.trim() || undefined,
      builder,
      dockerfile: builder === 'railpack' ? undefined : dockerfile.trim() || undefined,
    }),
    [installationId, source, ref, directory, builder, dockerfile],
  )
  const canAutoPort = Boolean(releaseTargetPortsAvailable) && kind === 'github' && mode === 'https'
  const autoPort = canAutoPort && portMode === 'auto'
  const canSuggestPort = kind === 'github' && mode !== 'worker' && (!useGitHubApp || Boolean(installationId))
  const portRequest = useMemo(() => {
    if (!canSuggestPort) return undefined
    try {
      const parsed = HostedPortSuggestionRequestSchema.safeParse({
        projectId,
        source: githubSource,
        command: command.trim() ? JSON.parse(command) : undefined,
      })
      if (parsed.success) return parsed.data
    } catch {
      /* Invalid command JSON is surfaced clearly on form submit. */
    }
    return undefined
  }, [canSuggestPort, projectId, githubSource, command])
  const { suggestion, checking, unavailable } = useGitHubPortSuggestion(portRequest)
  const suggestedPort = HostedAppPortSchema.safeParse(suggestion?.port).data
  const portSource = kind === 'github' ? JSON.stringify(githubSource) : kind
  const savedPort = typeof initialSource?.targetPort === 'number' ? initialSource.targetPort : service?.port
  const port =
    manualPort?.source === portSource
      ? manualPort.value
      : savedPort?.toString() ??
        initialPreset?.port ??
        (kind === 'github' ? suggestedPort?.toString() ?? '' : '3000')
  const portHint = autoPort
    ? 'Corevelos detects the listening port automatically after the app starts.'
    : kind !== 'github'
      ? 'Enter the port your application binds to on 0.0.0.0.'
      : checking
        ? 'Inspecting the repository for a listening port…'
        : unavailable
          ? 'Could not inspect the repository automatically. Verify the branch or enter the port manually.'
          : suggestedPort != null
            ? suggestion?.kind === 'environment'
              ? `Detected port ${suggestedPort} from runtime configuration.`
              : suggestion?.kind === 'expose'
                ? `Detected port ${suggestedPort} from Dockerfile EXPOSE.`
                : `Suggested port ${suggestedPort} from startup config.`
            : 'Enter the port your application listens on at startup.'

  useEffect(() => {
    if (!selectedInstallation && installations.data?.[0]) {
      setSelectedInstallation(installations.data[0].installationId)
    }
  }, [installations.data, selectedInstallation])

  const connectGitHub = useMutation({
    mutationFn: () => startGitHubConnect({ projectId, ...(service ? { serviceId: service.id } : {}) }),
    onSuccess: ({ url }) => {
      if (url) window.location.assign(url)
      else setError('GitHub App integration is unavailable on this deployment.')
    },
  })

  const deploy = useMutation({
    mutationFn: async ({ app, release }: { app?: CreateHostedService; release: Request }) => {
      const credentials = pendingCredentials.current
      pendingCredentials.current = undefined
      const target = created.current ?? (await createHostedService(app!))
      created.current = target
      if (credentials) {
        const { registry, ...body } = credentials
        await apiRequestVoid({
          method: 'PUT',
          path: `${hostingPath}/${target.id}/registries/${encodeURIComponent(registry)}`,
          body,
        })
        setRegistryUser('')
        setRegistryPassword('')
      }
      await apiRequest(HostedReleaseSchema, {
        method: 'POST',
        path: `${hostingPath}/${target.id}/releases`,
        body: release,
      })
      return target
    },
    onSuccess: onDeployed,
    onSettled: () => void client.invalidateQueries({ queryKey: hostingKeys.all }),
  })

  const registry =
    kind === 'github'
      ? buildRegistryManaged
        ? undefined
        : buildRegistry
      : kind === 'image'
        ? imageRegistry(source)
        : undefined
  const close = () => onClose(service ? undefined : created.current)
  const busy = deploy.isPending || connectGitHub.isPending

  const availableSources = sources.filter(
    (item) => item.kind === 'template' || (item.kind === 'github' ? githubAvailable : imageAvailable),
  )

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    if (busy) return
    let argv: unknown
    try {
      if (command.trim()) argv = JSON.parse(command)
    } catch {
      setError('Enter the command as a JSON array of strings.')
      return
    }
    const app = created.current
      ? undefined
      : CreateHostedServiceSchema.safeParse({
          projectId,
          name: name.trim(),
          mode,
          ...(mode === 'worker' ? {} : { port: autoPort ? suggestedPort ?? 3000 : Number(port) }),
        })
    if (app && !app.success) {
      setError(app.error.issues[0]?.message ?? 'Check the application settings.')
      return
    }
    const spec = {
      source:
        kind === 'github'
          ? githubSource
          : kind === 'image'
            ? { kind, image: source.trim() }
            : { kind, templateId: source.trim() },
      command: argv,
      ...(mode === 'https' ? { readinessPath: readiness.trim() } : {}),
      ...(canAutoPort ? { targetPort: autoPort ? 'auto' : Number(port) } : {}),
    }
    const fingerprint = JSON.stringify({
      spec,
      autoDeploy: useGitHubApp && !customSha ? autoDeploy : undefined,
      prPreviews: useGitHubApp && !customSha ? prPreviews : undefined,
    })
    const requestId = request.current?.fingerprint === fingerprint ? request.current.id : crypto.randomUUID()
    const parsed = CreateHostedReleaseSchema.safeParse({
      requestId,
      spec,
      ...(useGitHubApp && activeInstallation && !customSha ? { autoDeploy, prPreviews } : {}),
    })
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the deployment settings.')
      return
    }
    if (registry && Boolean(registryUser.trim()) !== Boolean(registryPassword)) {
      setError('Enter both registry username and password.')
      return
    }
    request.current = { fingerprint, id: requestId }
    setError('')
    pendingCredentials.current =
      registry && registryUser.trim() && registryPassword
        ? { registry, username: registryUser.trim(), password: registryPassword }
        : undefined
    deploy.mutate({ app: app?.data, release: parsed.data })
  }

  const returnLabel = backLabel ?? (service ? service.name : 'Machines')
  const headingTitle = service ? `Deploy ${service.name}` : initialPreset?.title ?? 'Deploy application'
  const headingDescription =
    (!service && initialPreset?.description) ||
    'Configure your source, runtime access, and build pipeline in one workspace.'
  const sourceSummary =
    kind === 'github'
      ? githubSource.repository
        ? `${githubSource.repository}${githubSource.ref ? `@${githubSource.ref}` : ''}`
        : 'Select a repository'
      : source.trim() || (kind === 'image' ? 'No image reference set' : 'No template ID set')

  return (
    <PageShell>
      <PageHeader className="py-3">
        <div className="min-w-0">
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className="mb-1 inline-flex items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary disabled:opacity-50"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>{returnLabel}</span>
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <h1>{headingTitle}</h1>
            {projectName ? <Badge variant="outline">{projectName}</Badge> : null}
          </div>
          <p className="mt-0.5 text-xs text-text-muted">{headingDescription}</p>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-5xl">
        <form
          id={formId}
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_17.5rem] lg:items-start"
          onSubmit={handleSubmit}
        >
          <div className="min-w-0 space-y-4">
            {/* 1. Source */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Source</h2>
                <span className="text-xs text-text-faint">Code repository or artifact</span>
              </div>
              <fieldset disabled={busy} className="space-y-4 p-4">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {availableSources.map((item) => {
                    const active = item.kind === kind
                    return (
                      <button
                        key={item.kind}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setKind(item.kind)
                          setSource('')
                          setRegistryUser('')
                          setRegistryPassword('')
                          setError('')
                          deploy.reset()
                        }}
                        className={cn(
                          'flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                          active
                            ? 'border-border-brand bg-surface-selected text-text-primary'
                            : 'border-border-subtle bg-transparent text-text-secondary hover:border-border-default hover:bg-surface-hover',
                        )}
                      >
                        <item.icon
                          className={cn('mt-0.5 size-3.5 shrink-0', active ? 'text-tone-brand' : 'text-text-muted')}
                          aria-hidden
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-text-primary">{item.label}</span>
                          <span className="mt-0.5 block text-xs leading-snug text-text-muted">{item.description}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>

                {kind === 'github' && githubAppAvailable ? (
                  <div className="space-y-3 border-t border-border-subtle pt-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-text-secondary">
                        {manualGitHub ? 'Public GitHub repository URL' : 'Connected GitHub account'}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setManualGitHub(!manualGitHub)
                            setError('')
                          }}
                        >
                          {manualGitHub ? 'Use connected GitHub' : 'Public repo URL'}
                        </Button>
                        {!manualGitHub ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            loading={connectGitHub.isPending}
                            onClick={() => connectGitHub.mutate()}
                          >
                            <ExternalLink className="size-3" />{' '}
                            {installations.data?.length ? 'Configure repos' : 'Connect GitHub'}
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {!manualGitHub ? (
                      installations.isPending ? (
                        <p className="text-xs text-text-muted">Loading GitHub connections…</p>
                      ) : !installations.data?.length ? (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border-subtle bg-secondary-bg p-3 text-xs text-text-muted">
                          <p className="min-w-0 flex-1">
                            Connect GitHub to deploy private repositories with auto-deploy and PR previews.
                          </p>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            loading={connectGitHub.isPending}
                            onClick={() => connectGitHub.mutate()}
                          >
                            <GitBranch /> Connect GitHub
                          </Button>
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <select
                              aria-label="GitHub account"
                              className={cn(networkSelectClass, 'flex-1')}
                              value={activeInstallation ?? ''}
                              onChange={(event) => {
                                setSelectedInstallation(Number(event.target.value))
                                setSource('')
                              }}
                            >
                              {installations.data.map((item) => (
                                <option key={item.id} value={item.installationId}>
                                  {item.accountLogin} ({item.accountType})
                                  {item.suspendedAt ? ' — suspended' : ''}
                                </option>
                              ))}
                            </select>
                            <Input
                              aria-label="Filter repositories"
                              placeholder="Filter owner/repo…"
                              value={repoSearch}
                              onChange={(event) => setRepoSearch(event.target.value)}
                              className="sm:w-56"
                            />
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              aria-label="Refresh repositories"
                              onClick={() => void repositories.refetch()}
                            >
                              <RefreshCw
                                className={cn('size-3.5', repositories.isFetching && 'motion-safe:animate-spin')}
                              />
                            </Button>
                          </div>

                          {repositories.isPending ? (
                            <p className="text-xs text-text-muted">Loading repositories…</p>
                          ) : repositories.error ? (
                            <Alert variant="danger">{describeError(repositories.error).title}</Alert>
                          ) : !repositories.data?.repositories.length ? (
                            <p className="text-xs text-text-muted">
                              No repositories granted for this installation. Use Configure repos to grant access.
                            </p>
                          ) : (
                            <div
                              className="max-h-48 divide-y divide-border-subtle overflow-y-auto rounded-md border border-border-default bg-surface-sunken/70"
                              role="listbox"
                              aria-label="GitHub repositories"
                            >
                              {repositories.data.repositories.map((repo) => {
                                const selected = source === repo.fullName
                                return (
                                  <button
                                    key={repo.id}
                                    type="button"
                                    role="option"
                                    aria-selected={selected}
                                    onClick={() => {
                                      setSource(repo.fullName)
                                      setRef(repo.defaultBranch)
                                      setCustomSha(false)
                                      if (!service && !created.current && !name.trim()) {
                                        setName(defaultServiceName(repo.fullName))
                                      }
                                    }}
                                    className={cn(
                                      'flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors',
                                      selected
                                        ? 'bg-surface-selected font-medium text-text-primary'
                                        : 'text-text-secondary hover:bg-surface-hover',
                                    )}
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <Check
                                        className={cn('size-3.5 shrink-0 text-tone-brand', !selected && 'invisible')}
                                        aria-hidden
                                      />
                                      <span className="truncate font-mono">{repo.fullName}</span>
                                    </span>
                                    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-text-muted">
                                      {repo.private ? (
                                        <>
                                          <Lock className="size-3" /> Private
                                        </>
                                      ) : (
                                        'Public'
                                      )}
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          )}

                          {source ? (
                            <div className="space-y-2.5 border-t border-border-subtle pt-3">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-medium text-text-secondary">Branch or commit</span>
                                <button
                                  type="button"
                                  className="text-xs text-text-link hover:underline"
                                  onClick={() => setCustomSha(!customSha)}
                                >
                                  {customSha ? 'Pick a branch' : 'Use commit SHA'}
                                </button>
                              </div>
                              {!customSha && branches.data?.branches.length ? (
                                <select
                                  aria-label="Branch"
                                  className={networkSelectClass}
                                  value={ref}
                                  onChange={(event) => setRef(event.target.value)}
                                >
                                  {!branches.data.branches.some((item) => item.name === ref) && ref ? (
                                    <option value={ref}>{ref}</option>
                                  ) : null}
                                  {branches.data.branches.map((item) => (
                                    <option key={item.name} value={item.name}>
                                      {item.name}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <Input
                                  aria-label="Branch or commit SHA"
                                  value={ref}
                                  placeholder="main or 40-char commit SHA"
                                  onChange={(event) => setRef(event.target.value)}
                                />
                              )}
                              {!customSha ? (
                                <div className="flex flex-wrap gap-x-5 gap-y-2 pt-0.5 text-xs text-text-secondary">
                                  <label className="flex cursor-pointer items-center gap-2">
                                    <input
                                      type="checkbox"
                                      checked={autoDeploy}
                                      onChange={(event) => setAutoDeploy(event.target.checked)}
                                    />
                                    <span>
                                      Auto-deploy on push to <code className="text-text-primary">{ref || 'main'}</code>
                                    </span>
                                  </label>
                                  <label className="flex cursor-pointer items-center gap-2">
                                    <input
                                      type="checkbox"
                                      checked={prPreviews}
                                      onChange={(event) => setPrPreviews(event.target.checked)}
                                    />
                                    <span>
                                      PR previews for <code className="text-text-primary">{ref || 'main'}</code>
                                    </span>
                                  </label>
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      )
                    ) : null}
                  </div>
                ) : null}

                {kind !== 'github' || !githubAppAvailable || manualGitHub ? (
                  <div className="grid gap-3.5 border-t border-border-subtle pt-3.5 sm:grid-cols-2">
                    <Field
                      className={kind !== 'github' ? 'sm:col-span-2' : undefined}
                      required
                      label={
                        kind === 'github'
                          ? 'Public GitHub repository'
                          : kind === 'image'
                            ? 'Image reference with SHA-256 digest'
                            : 'Machine template ID'
                      }
                    >
                      {(control) => (
                        <Input
                          {...control}
                          placeholder={
                            kind === 'github'
                              ? 'owner/repository'
                              : kind === 'image'
                                ? 'registry.example.com/app@sha256:…'
                                : 'tpl-…'
                          }
                          value={source}
                          onChange={(event) => {
                            const value = event.target.value
                            if (kind === 'image' && registry !== imageRegistry(value)) {
                              setRegistryUser('')
                              setRegistryPassword('')
                            }
                            setSource(value)
                          }}
                        />
                      )}
                    </Field>
                    {kind === 'github' ? (
                      <Field required label="Branch or commit SHA">
                        {(control) => (
                          <Input {...control} value={ref} onChange={(event) => setRef(event.target.value)} />
                        )}
                      </Field>
                    ) : null}
                  </div>
                ) : null}

                {registry ? (
                  <div className="space-y-3 border-t border-border-subtle pt-3.5">
                    <div>
                      <p className="text-xs font-medium text-text-primary">
                        {kind === 'github' ? 'Build registry credentials' : 'Private image credentials'}
                      </p>
                      <p className="text-xs text-text-muted">Optional credentials scoped on {registry}.</p>
                    </div>
                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <Field label="Registry username">
                        {(control) => (
                          <Input
                            {...control}
                            autoComplete="off"
                            value={registryUser}
                            onChange={(event) => setRegistryUser(event.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="Registry password">
                        {(control) => (
                          <Input
                            {...control}
                            type="password"
                            autoComplete="new-password"
                            value={registryPassword}
                            onChange={(event) => setRegistryPassword(event.target.value)}
                          />
                        )}
                      </Field>
                    </div>
                  </div>
                ) : null}
              </fieldset>
            </section>

            {/* 2. Application & Access */}
            {!service ? (
              <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
                <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                  <h2 className="text-sm font-medium text-text-primary">Application &amp; Access</h2>
                  <span className="text-xs text-text-faint">Name, exposure, and port</span>
                </div>
                <div className="space-y-4 p-4">
                  <fieldset disabled={deploy.isPending || Boolean(created.current)} className="space-y-4">
                    <Field label="Application name" hint="Lowercase letters, numbers, and hyphens." required>
                      {(control) => (
                        <Input
                          {...control}
                          placeholder={initialPreset?.namePlaceholder ?? 'my-app'}
                          maxLength={32}
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                        />
                      )}
                    </Field>

                    <div className="space-y-2">
                      <p className="text-xs font-medium text-text-secondary">Access tier</p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {accessModes
                          .filter((item) => item.mode !== 'tcp' || publicTcpAvailable)
                          .map(({ mode: itemMode, icon: ModeIcon }) => {
                            const selected = mode === itemMode
                            const meta = SERVICE_ACCESS[itemMode]
                            return (
                              <button
                                key={itemMode}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => setMode(itemMode)}
                                className={cn(
                                  'flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                                  selected
                                    ? 'border-border-brand bg-surface-selected'
                                    : 'border-border-subtle bg-transparent hover:border-border-default hover:bg-surface-hover',
                                )}
                              >
                                <ModeIcon
                                  className={cn(
                                    'mt-0.5 size-3.5 shrink-0',
                                    selected ? 'text-tone-brand' : 'text-text-muted',
                                  )}
                                  aria-hidden
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="block text-sm font-medium text-text-primary">{meta.label}</span>
                                  <span className="mt-0.5 block text-xs leading-snug text-text-muted">
                                    {meta.description}
                                  </span>
                                </span>
                              </button>
                            )
                          })}
                      </div>
                    </div>
                  </fieldset>

                  {mode !== 'worker' ? (
                    <fieldset
                      disabled={busy}
                      className="grid gap-3.5 border-t border-border-subtle pt-3.5 sm:grid-cols-2"
                    >
                      {canAutoPort ? (
                        <Field label="App port" hint={autoPort ? portHint : undefined}>
                          {(control) => (
                            <select
                              {...control}
                              className={networkSelectClass}
                              value={portMode}
                              onChange={(event) => setPortMode(event.target.value === 'auto' ? 'auto' : 'manual')}
                            >
                              <option value="auto">Automatic</option>
                              <option value="manual">Set manually</option>
                            </select>
                          )}
                        </Field>
                      ) : null}
                      {!autoPort ? (
                        <Field
                          label={canAutoPort ? 'Port number' : 'App port'}
                          hint={<span aria-live="polite">{portHint}</span>}
                          required
                        >
                          {(control) => (
                            <Input
                              {...control}
                              type="number"
                              min={1}
                              max={65535}
                              value={port}
                              onChange={(event) => setManualPort({ source: portSource, value: event.target.value })}
                            />
                          )}
                        </Field>
                      ) : null}
                    </fieldset>
                  ) : null}
                </div>
              </section>
            ) : canAutoPort ? (
              <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
                <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                  <h2 className="text-sm font-medium text-text-primary">Port Configuration</h2>
                  <span className="text-xs text-text-faint">Listening port</span>
                </div>
                <div className="p-4">
                  <fieldset disabled={busy} className="grid gap-3.5 sm:grid-cols-2">
                    <Field label="App port" hint={autoPort ? portHint : undefined}>
                      {(control) => (
                        <select
                          {...control}
                          className={networkSelectClass}
                          value={portMode}
                          onChange={(event) => setPortMode(event.target.value === 'auto' ? 'auto' : 'manual')}
                        >
                          <option value="auto">Automatic</option>
                          <option value="manual">Set manually</option>
                        </select>
                      )}
                    </Field>
                    {!autoPort ? (
                      <Field label="Port number" hint={<span aria-live="polite">{portHint}</span>} required>
                        {(control) => (
                          <Input
                            {...control}
                            type="number"
                            min={1}
                            max={65535}
                            value={port}
                            onChange={(event) => setManualPort({ source: portSource, value: event.target.value })}
                          />
                        )}
                      </Field>
                    ) : null}
                  </fieldset>
                </div>
              </section>
            ) : null}

            {/* 3. Build & Readiness */}
            <section className="overflow-hidden rounded-lg border border-border-default bg-transparent">
              <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
                <h2 className="text-sm font-medium text-text-primary">Build &amp; Readiness</h2>
                <span className="text-xs text-text-faint">Build pipeline and health probe</span>
              </div>
              <fieldset disabled={busy} className="grid gap-3.5 p-4 sm:grid-cols-2">
                {kind === 'github' ? (
                  <>
                    <Field label="Build directory">
                      {(control) => (
                        <Input
                          {...control}
                          placeholder="apps/web"
                          value={directory}
                          onChange={(event) => setDirectory(event.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="Builder">
                      {(control) => (
                        <select
                          {...control}
                          className={networkSelectClass}
                          value={builder}
                          onChange={(event) => setBuilder(event.target.value as 'auto' | 'dockerfile' | 'railpack')}
                        >
                          <option value="auto">Auto-detect</option>
                          <option value="dockerfile">Dockerfile</option>
                          <option value="railpack">Railpack</option>
                        </select>
                      )}
                    </Field>
                    {builder !== 'railpack' ? (
                      <Field label="Dockerfile path">
                        {(control) => (
                          <Input
                            {...control}
                            placeholder="Dockerfile"
                            value={dockerfile}
                            onChange={(event) => setDockerfile(event.target.value)}
                          />
                        )}
                      </Field>
                    ) : null}
                  </>
                ) : null}
                <Field
                  className={kind !== 'github' || builder === 'railpack' ? 'sm:col-span-2' : undefined}
                  required={kind === 'template'}
                  label={kind === 'template' ? 'Command and arguments' : 'Override command'}
                  hint='JSON array, e.g. ["./start", "--port", "8080"].'
                >
                  {(control) => (
                    <Input
                      {...control}
                      placeholder='["./start", "--verbose"]'
                      value={command}
                      onChange={(event) => setCommand(event.target.value)}
                    />
                  )}
                </Field>
                {mode === 'https' ? (
                  <Field label="Readiness path" required hint="HTTP GET checked before live cutover.">
                    {(control) => (
                      <Input
                        {...control}
                        value={readiness}
                        onChange={(event) => setReadiness(event.target.value)}
                      />
                    )}
                  </Field>
                ) : null}
              </fieldset>
            </section>
          </div>

          {/* Right sticky pre-flight summary column — selective documented dark secondary-bg */}
          <aside className="lg:sticky lg:top-4">
            <div className="rounded-lg border border-border-default bg-secondary-bg p-4">
              <h2 className="text-sm font-semibold text-text-primary">Deployment summary</h2>
              <p className="mt-0.5 text-xs text-text-muted">Configuration overview</p>

              <dl className="mt-3 divide-y divide-border-subtle text-xs">
                {projectName ? (
                  <div className="flex items-center justify-between gap-2 py-2 first:pt-0">
                    <dt className="text-text-faint">Project</dt>
                    <dd className="font-medium text-text-primary">{projectName}</dd>
                  </div>
                ) : null}
                <div className="flex items-start justify-between gap-2 py-2 first:pt-0">
                  <dt className="text-text-faint">Source</dt>
                  <dd className="min-w-0 break-all text-right font-mono text-text-primary">{sourceSummary}</dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Application</dt>
                  <dd className="truncate font-medium text-text-primary">
                    {service?.name ?? (name.trim() || (initialPreset?.namePlaceholder ?? 'my-app'))}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-2">
                  <dt className="text-text-faint">Access</dt>
                  <dd className="text-text-secondary">{SERVICE_ACCESS[mode].label}</dd>
                </div>
                {mode !== 'worker' ? (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <dt className="text-text-faint">Port</dt>
                    <dd className="font-mono text-text-secondary">
                      {autoPort ? (suggestedPort ? `Auto (${suggestedPort})` : 'Automatic') : port || 'Unset'}
                    </dd>
                  </div>
                ) : null}
                {mode === 'https' ? (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <dt className="text-text-faint">Health probe</dt>
                    <dd className="font-mono text-text-secondary">{readiness.trim() || '/'}</dd>
                  </div>
                ) : null}
                {kind === 'github' ? (
                  <div className="flex items-center justify-between gap-2 py-2 last:pb-0">
                    <dt className="text-text-faint">Automation</dt>
                    <dd className="text-text-secondary">
                      {useGitHubApp && !customSha
                        ? `${autoDeploy ? 'Auto-deploy' : 'Manual'}${prPreviews ? ' · PR previews' : ''}`
                        : 'Manual release'}
                    </dd>
                  </div>
                ) : null}
              </dl>

              {error || deploy.error || connectGitHub.error ? (
                <Alert variant="danger" className="mt-3">
                  {error || describeError(deploy.error ?? connectGitHub.error).title}
                  {!service && created.current ? (
                    <p className="mt-1">The application was created. Retry the deployment or open the application.</p>
                  ) : null}
                </Alert>
              ) : null}

              <div className="mt-4 flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" className="flex-1 justify-center" disabled={busy} onClick={close}>
                  {!service && created.current ? 'Open application' : 'Cancel'}
                </Button>
                <Button type="submit" variant="primary" size="sm" className="flex-[1.5] justify-center" loading={deploy.isPending}>
                  Deploy application
                </Button>
              </div>

              {!service && !initialPreset ? (
                <div className="mt-3 border-t border-border-subtle pt-3 text-center">
                  <ConsoleLink to="/templates" search={{ type: 'apps' }} className="text-xs text-text-link hover:underline">
                    Browse app templates →
                  </ConsoleLink>
                </div>
              ) : null}
            </div>
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

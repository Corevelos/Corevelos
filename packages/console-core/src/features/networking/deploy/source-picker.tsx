import { stripTrailingSlashes } from '../../../lib/text-normalize'
import { HostedHostnameSchema, HostedImageReferenceSchema } from '@corevelos/contract'
import {
  Box,
  Boxes,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Globe,
  KeyRound,
  Lock,
  LockKeyhole,
  RefreshCw,
  Search,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'

import { Alert } from '../../../components/ui/alert'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Field } from '../../../components/ui/field'
import { Input } from '../../../components/ui/input'
import { Skeleton } from '../../../components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs'
import { describeError, isApiError, isNotFound } from '../../../lib/api/errors'
import { formatRelative } from '../../../lib/format'
import { resolveAppIconId } from '../../../lib/template-icons'
import { formatAppResources } from '../../../lib/unified-templates'
import { cn } from '../../../lib/utils'
import { useHostedCatalog, type CatalogApp } from '../../catalog/hosted-apps'
import { SelectionDot, choiceCardClassName } from '../../sandboxes/create-vm/form-primitives'
import { TemplateIcon, TemplateIconTile } from '../../templates/template-icons'
import {
  inspectPublicGitHubRepo,
  resolveHostedImage,
  useGitHubInstallations,
  useGitHubRepositories,
} from '../api'
import { networkSelectClass } from '../service-dialogs'
import { GitHubMark } from './github-mark'

export type SourceKind = 'github' | 'image' | 'apps' | 'template'

export type SourceTab = 'github' | 'image' | 'apps'

export type SourcePick =
  | { kind: 'github'; repository: string; branch: string; installationId?: number; private?: boolean }
  | {
      kind: 'image'
      image: string
      sourceTag?: string
      registryCredentials?: { username: string; password: string }
    }
  | { kind: 'catalog'; app: CatalogApp }
  | { kind: 'template'; templateId: string; templateName?: string }

export interface SourceTabOption {
  readonly id: SourceTab
  readonly label: string
  readonly stepHint: string
  readonly icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
}

const DOCKER_HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io'])
const OCI_REPOSITORY_PATTERN =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/
const OCI_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/
const OCI_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/

export type ParsedContainerImageInput =
  | {
      ok: true
      normalized: string
      registry: string
      repository: string
      tag?: string
      digest?: string
      pinned: boolean
    }
  | { ok: false; error: string }

function stripDockerPullCommand(input: string): string {
  let value = input.trim()
  if (/^docker\s+pull\s+/i.test(value)) {
    value = value.replace(/^docker\s+pull\s+/i, '').trim()
    while (value.startsWith('--platform')) {
      const eqMatch = /^--platform=[^\s]+\s+/.exec(value)
      if (eqMatch) {
        value = value.slice(eqMatch[0].length).trim()
        continue
      }
      const spaceMatch = /^--platform\s+[^\s]+\s+/.exec(value)
      if (spaceMatch) {
        value = value.slice(spaceMatch[0].length).trim()
        continue
      }
      break
    }
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim()
  }
  return value
}

/**
 * Parses and normalizes user-entered OCI image references for instant UI
 * feedback before calling the server-side digest resolver.
 * Accepts `ghcr.io/org/app:v1`, `nginx:1.27`, `docker pull ...`, and
 * already-pinned `@sha256:...` digests.
 */
export function parseContainerImageInput(input: string): ParsedContainerImageInput | undefined {
  const cleaned = stripDockerPullCommand(input)
  if (!cleaned) return undefined
  if (cleaned.length > 512) {
    return { ok: false, error: 'Image reference is too long (maximum 512 characters).' }
  }
  if (/[\s\x00-\x1f\x7f?#]/.test(cleaned) || cleaned.includes('://')) {
    return { ok: false, error: 'Enter an image reference without schemes, spaces, or query strings.' }
  }

  let nameAndTag = cleaned
  let digest: string | undefined
  const atIndex = cleaned.indexOf('@')
  if (atIndex !== -1) {
    if (cleaned.indexOf('@', atIndex + 1) !== -1) {
      return { ok: false, error: 'Enter a valid OCI image reference.' }
    }
    nameAndTag = cleaned.slice(0, atIndex)
    const rawDigest = cleaned.slice(atIndex + 1).toLowerCase()
    if (!OCI_DIGEST_PATTERN.test(rawDigest)) {
      return { ok: false, error: 'Digests must use sha256:<64 hex characters>.' }
    }
    digest = rawDigest
  }

  const lastSlash = nameAndTag.lastIndexOf('/')
  const lastColon = nameAndTag.lastIndexOf(':')
  let name = nameAndTag
  let tag: string | undefined
  if (lastColon > lastSlash) {
    name = nameAndTag.slice(0, lastColon)
    const rawTag = nameAndTag.slice(lastColon + 1)
    if (!OCI_TAG_PATTERN.test(rawTag)) {
      return { ok: false, error: 'Enter a valid image tag (letters, numbers, ., _, and -).' }
    }
    tag = rawTag
  }

  if (!name || name.startsWith('/') || name.endsWith('/')) {
    return { ok: false, error: 'Enter an image like ghcr.io/org/app:v1 or nginx:1.27.' }
  }

  const segments = name.split('/')
  let registry: string
  let repository: string

  if (segments.length === 1) {
    registry = 'docker.io'
    repository = `library/${segments[0]!.toLowerCase()}`
  } else {
    const first = segments[0]!
    const looksLikeRegistry = first.includes('.') || first.includes(':') || first.toLowerCase() === 'localhost'
    if (looksLikeRegistry) {
      const lowered = first.toLowerCase()
      const hostMatch = /^([^:]+)(?::([1-9][0-9]{0,4}))?$/.exec(lowered)
      const port = hostMatch?.[2] ? Number(hostMatch[2]) : undefined
      if (!hostMatch || !HostedHostnameSchema.safeParse(hostMatch[1]).success || (port !== undefined && port > 65535)) {
        return { ok: false, error: 'Use a public registry hostname, such as ghcr.io or docker.io.' }
      }
      const rest = segments.slice(1).join('/').toLowerCase()
      if (DOCKER_HUB_HOSTS.has(lowered)) {
        registry = 'docker.io'
        repository = rest.includes('/') ? rest : `library/${rest}`
      } else {
        registry = lowered
        repository = rest
      }
    } else {
      registry = 'docker.io'
      repository = name.toLowerCase()
    }
  }

  if (!repository || repository.length > 255 || !OCI_REPOSITORY_PATTERN.test(repository)) {
    return { ok: false, error: 'Enter a valid OCI repository name.' }
  }

  if (digest) {
    const pinned = `${registry}/${repository}@${digest}`
    if (!HostedImageReferenceSchema.safeParse(pinned).success) {
      return { ok: false, error: 'Image reference exceeds the maximum supported length.' }
    }
    return {
      ok: true,
      normalized: pinned,
      registry,
      repository,
      ...(tag ? { tag } : {}),
      digest,
      pinned: true,
    }
  }

  const resolvedTag = tag ?? 'latest'
  return {
    ok: true,
    normalized: `${registry}/${repository}:${resolvedTag}`,
    registry,
    repository,
    tag: resolvedTag,
    pinned: false,
  }
}

/** Accepts `owner/repo`, `https://github.com/owner/repo(.git)` and `.../tree/<branch>` links. */
export function parseGitHubUrl(input: string): { repository: string; branch?: string } | undefined {
  const text = stripTrailingSlashes(stripTrailingSlashes(input.trim()).replace(/\.git$/i, ''))
  const match = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})(?:\/tree\/([^\s?#]+))?$/i.exec(text)
  if (!match || match[2] === '.' || match[2] === '..') return undefined
  let branch: string | undefined
  if (match[3]) {
    try {
      branch = decodeURIComponent(match[3])
    } catch {
      return undefined
    }
  }
  return { repository: `${match[1]}/${match[2]}`.toLowerCase(), ...(branch ? { branch } : {}) }
}

/** Ordered deployment source options supported by the current control plane. */
export function getAvailableSourceTabs({
  githubAvailable,
  githubAppAvailable,
  imageAvailable,
  appsAvailable = true,
}: {
  githubAvailable: boolean
  githubAppAvailable: boolean
  imageAvailable: boolean
  appsAvailable?: boolean
}): SourceTabOption[] {
  return [
    ...(githubAvailable
      ? [{
          id: 'github' as const,
          label: 'GitHub',
          stepHint: githubAppAvailable
            ? 'Import a connected or public repository'
            : 'Deploy any public GitHub repository',
          icon: GitHubMark,
        }]
      : []),
    ...(imageAvailable
      ? [{ id: 'image' as const, label: 'Container image', stepHint: 'Paste a tagged image or SHA-256 digest', icon: Box }]
      : []),
    ...(appsAvailable
      ? [{ id: 'apps' as const, label: 'Apps', stepHint: 'Pick a pre-configured app to launch', icon: Boxes }]
      : []),
  ]
}

/** Resolves the initial source tab from the available options and optional preset. */
export function resolveInitialSourceTab(
  tabs: readonly SourceTabOption[],
  defaultSource?: SourceKind,
): SourceTab | undefined {
  if (defaultSource === 'github' && tabs.some((item) => item.id === 'github')) return 'github'
  if (defaultSource === 'image' && tabs.some((item) => item.id === 'image')) return 'image'
  if ((defaultSource === 'apps' || defaultSource === 'template') && tabs.some((item) => item.id === 'apps')) {
    return 'apps'
  }
  return tabs[0]?.id
}

/** Maps a chosen source back to its corresponding source tab when returning to Import. */
export function sourceTabForPick(
  pick: SourcePick,
  tabs: readonly SourceTabOption[],
): SourceTab | undefined {
  const preferred: SourceTab =
    pick.kind === 'github' ? 'github' : pick.kind === 'image' ? 'image' : 'apps'
  return tabs.some((item) => item.id === preferred) ? preferred : tabs[0]?.id
}

/**
 * Top-of-page deployment source switcher, styled with Corevelos's workspace
 * tab bar so mutually exclusive deployment sources never read as sequential
 * wizard steps. Must be rendered inside a Radix `<Tabs>` root.
 */
export function SourceTabsBar({
  tabs,
  value,
}: {
  tabs: readonly SourceTabOption[]
  value: SourceTab
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    const active = listRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [value])

  return (
    <div className="shrink-0 overflow-x-auto border-b border-border-subtle bg-surface-base px-4 py-2 sm:px-5">
      <div className="inline-flex min-w-max items-center gap-3">
        <span
          aria-hidden
          className="hidden text-xs font-medium text-text-faint select-none sm:inline"
        >
          Deploy from
        </span>
        <span aria-hidden className="hidden h-4 w-px bg-border-subtle sm:block" />
        <TabsList ref={listRef} variant="workspace" aria-label="Deployment source">
          {tabs.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              variant="workspace"
              className="group/tab cursor-pointer"
            >
              <item.icon
                className="size-4 shrink-0 text-text-faint transition-colors group-hover/tab:text-text-secondary group-data-[state=active]/tab:text-text-primary"
                aria-hidden
              />
              <span>{item.label}</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
    </div>
  )
}

/** Renders the active deployment source panel inside a Radix `<Tabs>` root. */
export function SourceTabPanels({
  tabs,
  projectId,
  githubAppAvailable,
  connecting,
  initialAppId,
  onConnectGitHub,
  onPick,
}: {
  tabs: readonly SourceTabOption[]
  projectId?: string
  githubAppAvailable: boolean
  connecting: boolean
  initialAppId?: string
  onConnectGitHub: () => void
  onPick: (pick: SourcePick) => void
}) {
  return (
    <div>
      {tabs.map((item) => (
        <TabsContent key={item.id} value={item.id} className="flex-none">
          {item.id === 'github' ? (
            <GitHubSource
              projectId={projectId}
              githubAppAvailable={githubAppAvailable}
              connecting={connecting}
              onConnect={onConnectGitHub}
              onPick={onPick}
            />
          ) : item.id === 'image' ? (
            <ContainerImageSource projectId={projectId} onPick={onPick} />
          ) : (
            <CatalogAppSource initialAppId={initialAppId} onPick={onPick} />
          )}
        </TabsContent>
      ))}
    </div>
  )
}

/**
 * Step 1 — Import. Three orthogonal sources: GitHub (connected or public URL,
 * both built with Railpack or Dockerfile), Container image (tagged or
 * digest-pinned), and pre-configured Apps.
 */
export function SourcePicker({
  projectId,
  githubAppAvailable,
  githubAvailable,
  imageAvailable,
  appsAvailable = true,
  defaultSource,
  connecting,
  onConnectGitHub,
  onPick,
  beforePanel,
}: {
  projectId?: string
  githubAppAvailable: boolean
  githubAvailable: boolean
  imageAvailable: boolean
  appsAvailable?: boolean
  defaultSource?: SourceKind
  connecting: boolean
  onConnectGitHub: () => void
  onPick: (pick: SourcePick) => void
  beforePanel?: ReactNode
}) {
  const tabs = getAvailableSourceTabs({
    githubAvailable,
    githubAppAvailable,
    imageAvailable,
    appsAvailable,
  })
  const initial = resolveInitialSourceTab(tabs, defaultSource)
  const [tab, setTab] = useState<SourceTab | undefined>(initial)
  const activeTab = tab && tabs.some((item) => item.id === tab) ? tab : initial

  if (!activeTab) return null

  return (
    <Tabs value={activeTab} onValueChange={(next) => setTab(next as SourceTab)} className="space-y-4">
      <SourceTabsBar tabs={tabs} value={activeTab} />
      {beforePanel}
      <SourceTabPanels
        tabs={tabs}
        projectId={projectId}
        githubAppAvailable={githubAppAvailable}
        connecting={connecting}
        onConnectGitHub={onConnectGitHub}
        onPick={onPick}
      />
    </Tabs>
  )
}

function GitHubSource({
  projectId,
  githubAppAvailable,
  connecting,
  onConnect,
  onPick,
}: {
  projectId?: string
  githubAppAvailable: boolean
  connecting: boolean
  onConnect: () => void
  onPick: (pick: SourcePick) => void
}) {
  if (!githubAppAvailable) {
    return <PublicRepository projectId={projectId} githubAppAvailable={false} onPick={onPick} />
  }
  return (
    <div className="space-y-4">
      <GitHubRepositories connecting={connecting} onConnect={onConnect} onPick={onPick} />
      <PublicRepository projectId={projectId} githubAppAvailable onPick={onPick} />
    </div>
  )
}

function GitHubRepositories({
  connecting,
  onConnect,
  onPick,
}: {
  connecting: boolean
  onConnect: () => void
  onPick: (pick: SourcePick) => void
}) {
  const installations = useGitHubInstallations(true)
  const [selected, setSelected] = useState<number>()
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(search), 250)
    return () => window.clearTimeout(timer)
  }, [search])
  const active = selected ?? installations.data?.find((item) => !item.suspendedAt)?.installationId ?? installations.data?.[0]?.installationId
  const repositories = useGitHubRepositories(active, debounced)
  const installation = installations.data?.find((item) => item.installationId === active)

  if (installations.isPending) {
    return (
      <div className="space-y-2" role="status" aria-label="Loading GitHub connections">
        <Skeleton className="h-9 rounded-md" />
        {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-14 rounded-md" />)}
      </div>
    )
  }

  if (!installations.data?.length) {
    return (
      <div className="flex flex-col items-center gap-4 rounded-xl border border-border-default bg-surface-base px-6 py-8 text-center">
        <span className="flex size-11 items-center justify-center rounded-xl bg-surface-hover ring-1 ring-border-default ring-inset">
          <GitHubMark className="size-5.5 text-text-primary" />
        </span>
        <div className="max-w-md">
          <h2 className="text-base font-semibold text-text-primary">Connect GitHub to import a repository</h2>
          <p className="mt-1 text-sm leading-relaxed text-text-muted">
            Private repos, auto-deploy on push, and PR previews.
          </p>
        </div>
        <Button type="button" variant="primary" loading={connecting} onClick={onConnect}>
          <GitHubMark className="size-4" />
          Connect GitHub
        </Button>
        <p className="text-xs text-text-faint">Read-only. Disconnect anytime.</p>
      </div>
    )
  }

  const list = repositories.data?.repositories ?? []
  return (
    <div className="overflow-hidden rounded-xl border border-border-default bg-surface-base">
      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle p-3">
        <select
          aria-label="GitHub account"
          className={cn(networkSelectClass, 'h-9 min-w-40 flex-none sm:w-56')}
          value={active ?? ''}
          onChange={(event) => {
            setSelected(Number(event.target.value))
            setSearch('')
          }}
        >
          {installations.data.map((item) => (
            <option key={item.id} value={item.installationId}>
              {item.accountLogin}
              {item.suspendedAt ? ' (suspended)' : ''}
            </option>
          ))}
        </select>
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
          <Input
            type="search"
            aria-label="Search repositories"
            placeholder="Search repositories…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault()
            }}
            className="h-9 pl-8 text-sm"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh repositories"
          onClick={() => void repositories.refetch()}
        >
          <RefreshCw className={cn('size-3.5', repositories.isFetching && 'motion-safe:animate-spin')} aria-hidden />
        </Button>
      </div>

      {installation?.suspendedAt ? (
        <p role="status" className="border-b border-border-subtle bg-warn-500/10 px-4 py-2 text-xs text-tone-warning">
          This GitHub installation is suspended. Re-enable it on GitHub to deploy its repositories.
        </p>
      ) : null}

      <div className="max-h-[26rem] overflow-y-auto" role="list" aria-label="Repositories" aria-busy={repositories.isFetching}>
        {repositories.isPending ? (
          Array.from({ length: 5 }, (_, index) => (
            <div key={index} className="flex items-center gap-3 border-b border-border-subtle px-4 py-3 last:border-b-0">
              <Skeleton className="size-8 rounded-md" />
              <Skeleton className="h-4 flex-1 rounded" />
            </div>
          ))
        ) : repositories.error ? (
          <p role="alert" className="px-4 py-6 text-center text-sm text-text-muted">
            {describeError(repositories.error).title}
          </p>
        ) : list.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <p className="text-sm text-text-primary">{debounced ? `No repositories match “${debounced}”.` : 'No repositories shared yet.'}</p>
            <p className="mt-1 text-xs text-text-muted">Grant access to more repositories on GitHub, then refresh.</p>
          </div>
        ) : (
          list.map((repo) => {
            const updated = formatRelative(repo.pushedAt ?? undefined)
            return (
              <div
                key={repo.id}
                role="listitem"
                className="group flex items-center gap-3 border-b border-border-subtle px-4 py-3 transition-colors last:border-b-0 hover:bg-surface-hover"
              >
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface-hover text-xs font-semibold text-text-secondary uppercase ring-1 ring-border-subtle ring-inset"
                >
                  {repo.name.slice(0, 1)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex min-w-0 items-center gap-1.5 text-sm">
                    <span className="truncate text-text-muted">{repo.owner}/</span>
                    <span className="truncate font-medium text-text-primary">{repo.name}</span>
                    {repo.private ? <Lock className="size-3 shrink-0 text-text-faint" aria-label="Private" /> : null}
                  </p>
                  <p className="mt-0.5 flex items-center gap-1.5 text-xs text-text-muted">
                    <GitBranch className="size-3" aria-hidden />
                    <span className="font-mono">{repo.defaultBranch}</span>
                    {updated ? <span>· Updated {updated}</span> : null}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={Boolean(installation?.suspendedAt)}
                  aria-label={`Import ${repo.fullName}`}
                  onClick={() =>
                    onPick({
                      kind: 'github',
                      repository: repo.fullName,
                      branch: repo.defaultBranch,
                      installationId: active,
                      private: repo.private,
                    })
                  }
                >
                  Import
                </Button>
              </div>
            )
          })
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-surface-sunken/50 px-4 py-2.5">
        <p className="text-xs text-text-muted">Missing a repository?</p>
        <Button type="button" size="xs" variant="ghost" loading={connecting} onClick={onConnect}>
          Adjust GitHub access
          <ExternalLink className="size-3" aria-hidden />
        </Button>
      </div>
    </div>
  )
}

function PublicRepository({
  projectId,
  githubAppAvailable,
  onPick,
}: {
  projectId?: string
  githubAppAvailable: boolean
  onPick: (pick: SourcePick) => void
}) {
  const [url, setUrl] = useState('')
  const [branch, setBranch] = useState('')
  const [error, setError] = useState<string>()
  const [checking, setChecking] = useState(false)
  const parsed = parseGitHubUrl(url)

  async function handleSubmit() {
    if (checking) return
    if (!parsed) {
      setError('Enter a GitHub repository like https://github.com/owner/repo.')
      return
    }
    const explicitBranch = branch.trim() || parsed.branch
    if (explicitBranch || !projectId) {
      onPick({ kind: 'github', repository: parsed.repository, branch: explicitBranch || 'main' })
      return
    }
    setChecking(true)
    setError(undefined)
    try {
      const info = await inspectPublicGitHubRepo(projectId, parsed.repository)
      onPick({ kind: 'github', repository: info.repository, branch: info.defaultBranch })
    } catch (err) {
      if (isNotFound(err)) {
        setError(
          githubAppAvailable
            ? 'Repository not found or private. Connect GitHub above to import private repositories.'
            : 'Repository not found or private. Check the URL and make sure the repository is public.',
        )
        return
      }
      // GitHub rate limits or transient lookup issues should never block a deploy.
      onPick({ kind: 'github', repository: parsed.repository, branch: 'main' })
    } finally {
      setChecking(false)
    }
  }

  return (
    <form
      className="space-y-3.5 rounded-xl border border-border-default bg-surface-base p-4 sm:p-5"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void handleSubmit()
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Globe className="size-4 shrink-0 text-text-muted" aria-hidden />
            <h2 className="text-sm font-semibold tracking-tight text-text-primary">Public Git URL</h2>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">
            Railpack or your Dockerfile. Stack and port are detected.
          </p>
        </div>
        {githubAppAvailable ? (
          <Badge variant="outline" size="sm">
            No connection needed
          </Badge>
        ) : null}
      </div>

      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <Field label="Public GitHub repository" error={error} required>
          {(control) => (
            <Input
              {...control}
              value={url}
              disabled={checking}
              onChange={(event) => {
                setUrl(event.target.value)
                setError(undefined)
              }}
              placeholder="https://github.com/owner/repo"
              spellCheck={false}
              autoComplete="off"
              className="h-9 font-mono text-[0.8125rem]"
            />
          )}
        </Field>
        <Field label="Branch or commit" hint="Optional; detects default.">
          {(control) => (
            <Input
              {...control}
              value={branch}
              disabled={checking}
              onChange={(event) => setBranch(event.target.value)}
              placeholder={parsed?.branch ?? 'default branch'}
              spellCheck={false}
              autoComplete="off"
              className="h-9 font-mono text-[0.8125rem]"
            />
          )}
        </Field>
      </div>

      {parsed ? (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-border-subtle bg-secondary-bg px-3 py-2 text-xs text-text-muted">
          <span className="inline-flex items-center gap-1.5 font-mono text-text-primary">
            <GitHubMark className="size-3.5 shrink-0 text-text-secondary" aria-hidden />
            {parsed.repository}
          </span>
          <span aria-hidden className="text-text-faint">·</span>
          <span className="inline-flex items-center gap-1 font-mono">
            <GitBranch className="size-3 shrink-0 text-text-faint" aria-hidden />
            {branch.trim() || parsed.branch || 'default branch'}
          </span>
          <span aria-hidden className="text-text-faint">·</span>
          <span>Railpack / Dockerfile</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-text-faint">
          Public repos deploy on demand. Connect GitHub for private repos and push deploys.
        </p>
        <Button type="submit" variant="primary" loading={checking}>
          {checking ? 'Checking repository…' : 'Continue'}
          {!checking ? <ChevronRight className="size-4" aria-hidden /> : null}
        </Button>
      </div>
    </form>
  )
}

function ContainerImageSource({
  projectId,
  onPick,
}: {
  projectId?: string
  onPick: (pick: SourcePick) => void
}) {
  const [value, setValue] = useState('')
  const [showAuth, setShowAuth] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string>()
  const [resolving, setResolving] = useState(false)

  const parsed = useMemo(() => parseContainerImageInput(value), [value])
  const parsedRegistry = parsed?.ok ? parsed.registry : undefined

  async function handleSubmit() {
    if (resolving) return
    const trimmed = value.trim()
    if (!trimmed) {
      setError('Enter a container image like ghcr.io/org/app:v1 or nginx:1.27.')
      return
    }
    const check = parseContainerImageInput(trimmed)
    if (!check || !check.ok) {
      setError(check?.error ?? 'Enter a valid container image reference.')
      return
    }

    const trimmedUser = username.trim()
    if (Boolean(trimmedUser) !== Boolean(password)) {
      setShowAuth(true)
      setError('Enter both the registry username and password or token.')
      return
    }
    const registryCredentials = trimmedUser && password ? { username: trimmedUser, password } : undefined

    if (check.pinned) {
      onPick({
        kind: 'image',
        image: check.normalized,
        ...(registryCredentials ? { registryCredentials } : {}),
      })
      return
    }

    if (!projectId) {
      setError('Select a project before resolving a container image tag.')
      return
    }

    setResolving(true)
    setError(undefined)
    try {
      const resolved = await resolveHostedImage({
        projectId,
        image: trimmed,
        ...(registryCredentials ? { username: registryCredentials.username, password: registryCredentials.password } : {}),
      })
      onPick({
        kind: 'image',
        image: resolved.image,
        ...(resolved.tag ? { sourceTag: `${resolved.registry}/${resolved.repository}:${resolved.tag}` } : {}),
        ...(registryCredentials ? { registryCredentials } : {}),
      })
    } catch (err) {
      if (isApiError(err)) {
        const details = err.details && typeof err.details === 'object' ? (err.details as Record<string, unknown>) : undefined
        const reason = typeof details?.reason === 'string' ? details.reason : undefined
        if (reason === 'registry_auth_required' || reason === 'registry_auth_failed') {
          setShowAuth(true)
        }
        setError(err.message || describeError(err).title)
      } else {
        setError(describeError(err).title)
      }
    } finally {
      setResolving(false)
    }
  }

  return (
    <form
      className="space-y-4 rounded-xl border border-border-default bg-surface-base p-5"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void handleSubmit()
      }}
    >
      <div>
        <h2 className="text-sm font-semibold tracking-tight text-text-primary">Container image</h2>
        <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
          Any public OCI registry. Tags resolve to an immutable digest.
        </p>
      </div>

      <Field
        label="Image reference"
        hint="Paste a tag (ghcr.io/acme/api:v1.2), a Docker Hub name (nginx:1.27), a docker pull command, or a @sha256: digest. Uses the image’s default entrypoint and detects its web port automatically."
        error={error && !showAuth ? error : undefined}
        required
      >
        {(control) => (
          <Input
            {...control}
            value={value}
            disabled={resolving}
            onChange={(event) => {
              setValue(event.target.value)
              setError(undefined)
            }}
            placeholder="ghcr.io/acme/api:latest"
            spellCheck={false}
            autoComplete="off"
            className="h-9 font-mono text-[0.8125rem]"
          />
        )}
      </Field>

      {parsed?.ok ? (
        <div
          data-image-preview="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-secondary-bg px-3 py-2 text-xs"
        >
          <span className="min-w-0 truncate font-mono text-text-primary">
            {parsed.registry}/{parsed.repository}
          </span>
          <Badge variant="outline" size="sm">
            {parsed.pinned ? 'Digest pinned' : `Tag :${parsed.tag ?? 'latest'} · pins SHA-256`}
          </Badge>
        </div>
      ) : null}

      <div className="space-y-3">
        <button
          type="button"
          aria-expanded={showAuth}
          onClick={() => setShowAuth((open) => !open)}
          className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-text-muted transition-colors hover:text-text-primary"
        >
          <KeyRound className="size-3.5 shrink-0" aria-hidden />
          {showAuth ? 'Hide private registry sign-in' : 'Private registry? Add sign-in'}
        </button>

        {showAuth ? (
          <div className="space-y-3 rounded-lg border border-border-subtle bg-secondary-bg p-3.5">
            <p className="text-xs leading-relaxed text-text-muted">
              {parsedRegistry === 'ghcr.io'
                ? 'For private GHCR packages, enter your GitHub username and a personal access token with read:packages scope. Reused when deploying this app.'
                : `Used to look up the digest${parsedRegistry ? ` on ${parsedRegistry}` : ''}; saved encrypted for this app.`}
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Username">
                {(control) => (
                  <Input
                    {...control}
                    value={username}
                    disabled={resolving}
                    onChange={(event) => {
                      setUsername(event.target.value)
                      setError(undefined)
                    }}
                    placeholder={parsedRegistry === 'ghcr.io' ? 'github-username' : 'username'}
                    autoComplete="off"
                    spellCheck={false}
                    className="h-9"
                  />
                )}
              </Field>
              <Field label="Password or token">
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    value={password}
                    disabled={resolving}
                    onChange={(event) => {
                      setPassword(event.target.value)
                      setError(undefined)
                    }}
                    placeholder={parsedRegistry === 'ghcr.io' ? 'ghp_…' : '••••••••'}
                    autoComplete="new-password"
                    className="h-9"
                  />
                )}
              </Field>
            </div>
          </div>
        ) : null}

        {error && showAuth ? (
          <Alert variant="danger" role="alert">
            {error}
          </Alert>
        ) : null}
      </div>

      <Button type="submit" variant="primary" loading={resolving}>
        {resolving ? 'Resolving digest…' : 'Continue with image'}
        {!resolving ? <ChevronRight className="size-4" aria-hidden /> : null}
      </Button>
    </form>
  )
}

function CatalogAppSource({
  initialAppId,
  onPick,
}: {
  initialAppId?: string
  onPick: (pick: SourcePick) => void
}) {
  const catalog = useHostedCatalog()
  const [selectedId, setSelectedId] = useState(initialAppId ?? '')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState<string>()
  const groupName = useId()

  const ordered = useMemo(() => {
    const items = catalog.data ?? []
    return [...items].sort((left, right) => Number(right.enabled) - Number(left.enabled))
  }, [catalog.data])

  const filtered = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length === 0) return ordered
    return ordered.filter((app) => {
      const haystack = `${app.name} ${app.id} ${app.description} ${app.version}`.toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
  }, [ordered, query])

  const enabledApps = useMemo(() => ordered.filter((app) => app.enabled), [ordered])
  const selectedApp =
    (selectedId ? enabledApps.find((app) => app.id === selectedId) : undefined) ?? enabledApps[0]
  const searching = query.trim() !== ''
  const showSearch = ordered.length > 3 && (expanded || searching)
  const canToggle = !searching && ordered.length > 3
  let visible = filtered
  if (!expanded && !searching && ordered.length > 3) {
    visible = filtered.slice(0, 3)
    // Keep the active choice visible even when the list collapses again.
    if (
      selectedApp &&
      enabledApps.some((app) => app.id === selectedApp.id) &&
      !visible.some((app) => app.id === selectedApp.id)
    ) {
      visible = [...visible.slice(0, 2), selectedApp]
    }
  }

  return (
    <form
      className="space-y-4 rounded-xl border border-border-default bg-surface-base p-5"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!selectedApp) {
          setError('Select an available app to continue.')
          return
        }
        onPick({ kind: 'catalog', app: selectedApp })
      }}
    >
      <div>
        <h2 className="text-sm font-semibold tracking-tight text-text-primary">
          Pre-configured apps
        </h2>
        <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
          Ready to run.
        </p>
      </div>

      {showSearch ? (
        <div className="relative max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
          <Input
            type="search"
            aria-label="Search apps"
            placeholder={`Search ${ordered.length} apps…`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.preventDefault()
            }}
            autoComplete="off"
            spellCheck={false}
            className="h-8 pl-8 text-xs"
          />
        </div>
      ) : null}

      {catalog.isPending ? (
        <div className="grid gap-2.5 sm:grid-cols-2" role="status" aria-label="Loading apps">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-24 rounded-lg" />
          ))}
        </div>
      ) : catalog.isError ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle px-3.5 py-3">
          <p role="status" className="text-xs text-text-muted">
            {describeError(catalog.error).title}
          </p>
          <Button size="xs" variant="outline" loading={catalog.isFetching} onClick={() => void catalog.refetch()}>
            Retry
          </Button>
        </div>
      ) : filtered.length === 0 ? (
        <p role="status" className="rounded-lg border border-dashed border-border-default px-3.5 py-5 text-center text-xs text-text-muted">
          {searching
            ? `No apps match “${query.trim()}”.`
            : 'No pre-configured apps are available on this installation yet.'}
        </p>
      ) : (
        <div role="radiogroup" aria-label="Pre-configured apps" className="grid gap-2.5 sm:grid-cols-2">
          {visible.map((app) => {
            const disabled = !app.enabled
            const checked = !disabled && selectedApp?.id === app.id
            const AccessIcon = app.access === 'private' ? LockKeyhole : Globe
            const resources = formatAppResources(app)
            const iconId = resolveAppIconId(app)
            return (
              <label
                key={app.id}
                data-catalog-app-card={app.id}
                className={cn(choiceCardClassName(checked, disabled), 'flex-col p-3.5')}
              >
                <input
                  type="radio"
                  name={groupName}
                  value={app.id}
                  checked={checked}
                  disabled={disabled}
                  onChange={() => {
                    setSelectedId(app.id)
                    setError(undefined)
                  }}
                  className="sr-only"
                />
                <span className="flex w-full min-w-0 items-center gap-3">
                  <TemplateIconTile id={iconId} size="md" tone="app" selected={checked} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-baseline gap-1.5">
                        <span className="truncate text-sm font-semibold text-text-primary">{app.name}</span>
                        <span className="shrink-0 font-mono text-xs text-text-faint">{app.version}</span>
                        {disabled ? (
                          <Badge variant="outline" size="sm">Unavailable</Badge>
                        ) : null}
                      </span>
                      <SelectionDot selected={checked} disabled={disabled} />
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.72rem] leading-snug text-text-faint">
                      <span className="inline-flex items-center gap-1">
                        <AccessIcon className="size-3 shrink-0" aria-hidden />
                        {app.access === 'private' ? 'Private' : 'Public HTTPS'}
                      </span>
                      <span className="font-mono">Port {app.port}</span>
                      {resources ? <span className="font-mono">{resources}</span> : null}
                    </span>
                  </span>
                </span>
                <span className="mt-2 block text-xs leading-relaxed text-text-muted">
                  {app.description}
                </span>
              </label>
            )
          })}
        </div>
      )}

      {canToggle ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          className="w-full justify-center text-text-muted hover:text-text-primary"
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? 'Show fewer apps' : `Show all ${ordered.length} apps`}
          <ChevronDown
            className={cn(
              'size-3.5 transition-transform motion-safe:duration-150',
              expanded && 'rotate-180',
            )}
            aria-hidden
          />
        </Button>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-state-error">{error}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
        <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-text-muted">
          {selectedApp ? (
            <>
              <span>Selected:</span>
              <TemplateIcon id={resolveAppIconId(selectedApp)} className="size-4 shrink-0" />
              <span className="truncate font-medium text-text-primary">{selectedApp.name}</span>
              <span className="shrink-0 font-mono text-text-faint">{selectedApp.version}</span>
            </>
          ) : catalog.isPending ? (
            'Loading apps…'
          ) : (
            'No deployable apps available.'
          )}
        </p>
        <Button type="submit" variant="primary" disabled={!selectedApp}>
          {selectedApp ? `Continue with ${selectedApp.name}` : 'Continue'}
          <ChevronRight className="size-4" aria-hidden />
        </Button>
      </div>
    </form>
  )
}

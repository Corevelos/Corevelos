import { GitBranch, Box, ChevronRight, ExternalLink, Globe, Layers, Lock, RefreshCw, Search } from 'lucide-react'
import { useEffect, useId, useState, type ComponentType } from 'react'

import { Button } from '../../../components/ui/button'
import { Field } from '../../../components/ui/field'
import { Input } from '../../../components/ui/input'
import { Skeleton } from '../../../components/ui/skeleton'
import { describeError } from '../../../lib/api/errors'
import { formatRelative } from '../../../lib/format'
import { cn } from '../../../lib/utils'
import { useGitHubInstallations, useGitHubRepositories } from '../api'
import { networkSelectClass } from '../service-dialogs'
import { GitHubMark } from './github-mark'

export type SourceKind = 'github' | 'image' | 'template'

export type SourcePick =
  | { kind: 'github'; repository: string; branch: string; installationId?: number; private?: boolean }
  | { kind: 'image'; image: string }
  | { kind: 'template'; templateId: string }

type Tab = 'repos' | 'url' | 'image' | 'template'

/** Accepts `owner/repo`, `https://github.com/owner/repo(.git)` and `.../tree/<branch>` links. */
export function parseGitHubUrl(input: string): { repository: string; branch?: string } | undefined {
  const text = input.trim().replace(/\.git$/i, '').replace(/\/+$/, '')
  const match = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})(?:\/tree\/([^\s?#]+))?$/i.exec(text)
  if (!match || match[2] === '.' || match[2] === '..') return undefined
  return { repository: `${match[1]}/${match[2]}`.toLowerCase(), ...(match[3] ? { branch: decodeURIComponent(match[3]) } : {}) }
}

/**
 * Step 1 — Import. Repository-first like the best PaaS flows: choose what to
 * deploy before anything is created. GitHub repos come first; a public URL,
 * a container image, or a machine template are one tab away.
 */
export function SourcePicker({
  githubAppAvailable,
  githubAvailable,
  imageAvailable,
  defaultSource,
  connecting,
  onConnectGitHub,
  onPick,
}: {
  githubAppAvailable: boolean
  githubAvailable: boolean
  imageAvailable: boolean
  defaultSource?: SourceKind
  connecting: boolean
  onConnectGitHub: () => void
  onPick: (pick: SourcePick) => void
}) {
  const tabs: { id: Tab; label: string; icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }> }[] = [
    ...(githubAvailable && githubAppAvailable ? [{ id: 'repos' as const, label: 'GitHub', icon: GitHubMark }] : []),
    ...(githubAvailable ? [{ id: 'url' as const, label: 'Public Git URL', icon: Globe }] : []),
    ...(imageAvailable ? [{ id: 'image' as const, label: 'Container image', icon: Box }] : []),
    { id: 'template' as const, label: 'Machine template', icon: Layers },
  ]
  const initial: Tab =
    defaultSource === 'image' && imageAvailable ? 'image'
      : defaultSource === 'template' ? 'template'
        : tabs[0]!.id
  const [tab, setTab] = useState<Tab>(initial)
  const tabsId = useId()

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Source" className="flex flex-wrap gap-1 rounded-lg bg-surface-sunken p-1 ring-1 ring-border-subtle ring-inset">
        {tabs.map((item) => {
          const active = item.id === tab
          return (
            <button
              key={item.id}
              id={`${tabsId}-${item.id}`}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={`${tabsId}-${item.id}-panel`}
              onClick={() => setTab(item.id)}
              className={cn(
                'inline-flex min-h-8 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors',
                active
                  ? 'bg-surface-raised text-text-primary shadow-sm ring-1 ring-border-default ring-inset'
                  : 'text-text-muted hover:text-text-primary',
              )}
            >
              <item.icon className="size-4" aria-hidden />
              {item.label}
            </button>
          )
        })}
      </div>

      <div role="tabpanel" id={`${tabsId}-${tab}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
        {tab === 'repos' ? (
          <GitHubRepositories connecting={connecting} onConnect={onConnectGitHub} onPick={onPick} />
        ) : tab === 'url' ? (
          <PublicRepository onPick={onPick} />
        ) : tab === 'image' ? (
          <SingleValueSource
            label="Image reference"
            hint="Pin the exact build with a SHA-256 digest so every deploy runs the same bits."
            placeholder="ghcr.io/acme/api@sha256:…"
            action="Continue with image"
            validate={(value) => (/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(value) ? undefined : 'Use an image pinned by digest, like registry/app@sha256:…')}
            onSubmit={(image) => onPick({ kind: 'image', image })}
          />
        ) : (
          <SingleValueSource
            label="Machine template ID"
            hint="Boot a saved template as a long-running app. Find IDs on the Templates page."
            placeholder="tpl-…"
            action="Continue with template"
            validate={(value) => (/^tpl-[a-z0-9]+$/.test(value) ? undefined : 'Template IDs look like tpl-1a2b3c.')}
            onSubmit={(templateId) => onPick({ kind: 'template', templateId })}
          />
        )}
      </div>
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
      <div className="flex flex-col items-center gap-4 rounded-xl border border-border-default bg-surface-base px-6 py-10 text-center">
        <span className="flex size-12 items-center justify-center rounded-xl bg-surface-hover ring-1 ring-border-default ring-inset">
          <GitHubMark className="size-6 text-text-primary" />
        </span>
        <div className="max-w-md">
          <h3 className="text-base font-semibold text-text-primary">Connect GitHub to import a repository</h3>
          <p className="mt-1 text-sm leading-relaxed text-text-muted">
            Choose exactly which repositories Corevelos can read. You get private repos, automatic deploys on every push,
            and preview URLs for pull requests.
          </p>
        </div>
        <Button type="button" variant="primary" loading={connecting} onClick={onConnect}>
          <GitHubMark className="size-4" />
          Connect GitHub
        </Button>
        <p className="text-xs text-text-faint">Read-only access to the repositories you select. Disconnect any time.</p>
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

function PublicRepository({ onPick }: { onPick: (pick: SourcePick) => void }) {
  const [url, setUrl] = useState('')
  const [branch, setBranch] = useState('')
  const [error, setError] = useState<string>()
  const parsed = parseGitHubUrl(url)
  return (
    <form
      className="space-y-4 rounded-xl border border-border-default bg-surface-base p-5"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!parsed) {
          setError('Enter a GitHub repository like https://github.com/owner/repo.')
          return
        }
        onPick({ kind: 'github', repository: parsed.repository, branch: branch.trim() || parsed.branch || 'main' })
      }}
    >
      <Field
        label="Public GitHub repository"
        hint="Anyone can read public repositories, so no connection is needed. Deploys run when you trigger them."
        error={error}
        required
      >
        {(control) => (
          <Input
            {...control}
            value={url}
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
      <Field label="Branch or commit" hint="Defaults to main.">
        {(control) => (
          <Input
            {...control}
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder={parsed?.branch ?? 'main'}
            spellCheck={false}
            autoComplete="off"
            className="h-9 max-w-xs font-mono text-[0.8125rem]"
          />
        )}
      </Field>
      <Button type="submit" variant="primary">
        Continue
        <ChevronRight className="size-4" aria-hidden />
      </Button>
    </form>
  )
}

function SingleValueSource({
  label,
  hint,
  placeholder,
  action,
  validate,
  onSubmit,
}: {
  label: string
  hint: string
  placeholder: string
  action: string
  validate: (value: string) => string | undefined
  onSubmit: (value: string) => void
}) {
  const [value, setValue] = useState('')
  const [error, setError] = useState<string>()
  return (
    <form
      className="space-y-4 rounded-xl border border-border-default bg-surface-base p-5"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        const trimmed = value.trim()
        const problem = validate(trimmed)
        if (problem) setError(problem)
        else onSubmit(trimmed)
      }}
    >
      <Field label={label} hint={hint} error={error} required>
        {(control) => (
          <Input
            {...control}
            value={value}
            onChange={(event) => {
              setValue(event.target.value)
              setError(undefined)
            }}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            className="h-9 font-mono text-[0.8125rem]"
          />
        )}
      </Field>
      <Button type="submit" variant="primary">
        {action}
        <ChevronRight className="size-4" aria-hidden />
      </Button>
    </form>
  )
}

import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Archive,
  Database,
  GitBranch,
  Layers,
  MapPin,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'

import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { CopyButton } from '../components/ui/copy-button'
import { ErrorAlert } from '../components/ui/error-alert'
import { Input } from '../components/ui/input'
import { Skeleton } from '../components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table'
import {
  databaseKeys,
  pauseDatabase,
  resumeDatabase,
  useDatabases,
} from '../features/databases/api'
import { CreateDatabaseView } from '../features/databases/create-database-dialog'
import {
  DATABASE_STARTERS,
  formatDatabaseStorageGb,
  type DatabaseStarterId,
} from '../features/databases/database-creation'
import {
  DatabaseStateBadge,
  formatComputeLabel,
  formatIdleDuration,
  formatStorageMib,
} from '../features/databases/database-state'
import { SegmentedControl } from '../features/sandboxes/create-vm/form-primitives'
import { useActiveProject } from '../features/workspace/workspace-state'
import { cn } from '../lib/utils'
import { useUsageGuard } from '../runtime/console-context'
import { useConsoleNavigate } from '../runtime/console-link'

type StateFilter = 'all' | 'running' | 'paused' | 'archived'

const STARTER_ICONS = {
  app: Layers,
  ai: Sparkles,
  geo: MapPin,
  minimal: Database,
} as const

export function DatabasesPage({
  projectId: suppliedProjectId,
  initialCreate = false,
}: {
  projectId?: string | null
  initialCreate?: boolean
}) {
  const navigate = useConsoleNavigate()
  const guardUsage = useUsageGuard()
  const queryClient = useQueryClient()
  const active = useActiveProject()
  const effectiveProjectId = suppliedProjectId ?? active.activeProjectId ?? undefined
  const activeProject = active.projects.find((item) => item.id === effectiveProjectId)

  const [createStarter, setCreateStarter] = useState<DatabaseStarterId | null>(
    initialCreate ? 'app' : null,
  )
  const [searchQuery, setSearchQuery] = useState('')
  const [stateFilter, setStateFilter] = useState<StateFilter>('all')

  const query = useDatabases(effectiveProjectId)
  const databases = query.data?.databases ?? []

  const pauseMutation = useMutation({
    mutationFn: (id: string) => pauseDatabase(id),
    onSuccess: (db) => {
      toast.success(`Paused "${db.name}". Compute billing stopped.`)
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
    },
  })

  const resumeMutation = useMutation({
    mutationFn: (id: string) => resumeDatabase(id),
    onSuccess: (db) => {
      toast.success(`Woke "${db.name}".`)
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
    },
  })

  const counts = useMemo(() => {
    let running = 0
    let paused = 0
    let archived = 0
    for (const db of databases) {
      if (db.state === 'running') running += 1
      else if (db.state === 'paused') paused += 1
      else if (db.state === 'archived') archived += 1
    }
    return { total: databases.length, running, paused, archived }
  }, [databases])

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return databases.filter((db) => {
      if (stateFilter !== 'all' && db.state !== stateFilter) return false
      if (!q) return true
      return (
        db.name.toLowerCase().includes(q) ||
        db.id.toLowerCase().includes(q) ||
        db.connection.host.toLowerCase().includes(q) ||
        (db.branchName?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [databases, searchQuery, stateFilter])

  // Full-page guided Create Database workflow (mirrors Create a VM & Deploy an App)
  if (createStarter !== null) {
    return (
      <CreateDatabaseView
        key={createStarter}
        projectId={effectiveProjectId}
        projectName={activeProject?.name}
        policy={query.data?.policy}
        backupConfigured={query.data?.backupConfigured ?? true}
        initialStarter={createStarter}
        backLabel="Databases"
        onClose={() => setCreateStarter(null)}
        onOpenStudio={(db) => {
          setCreateStarter(null)
          void navigate({ to: '/databases/$databaseId', params: { databaseId: db.id } })
        }}
      />
    )
  }

  return (
    <PageShell>
      <PageHeader>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1>Databases</h1>
            <span className="shrink-0 text-xs font-medium tracking-wide text-tone-brand">Beta</span>
            {activeProject ? <Badge variant="outline">{activeProject.name}</Badge> : null}
          </div>
          <p className="max-w-[70ch]">
            Managed PostgreSQL 17 on dedicated microVMs with scale-to-zero, PgBouncer pooling, instant CoW branching, and off-host PITR backups.
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Refresh databases"
            title="Refresh databases"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className={cn('size-4', query.isFetching && 'motion-safe:animate-spin')} aria-hidden />
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              if (!guardUsage('create-database')) return
              setCreateStarter('app')
            }}
          >
            <Plus className="size-3.5" aria-hidden />
            New database
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Managed PostgreSQL databases" contentClassName="max-w-6xl">
        {query.isError ? <ErrorAlert error={query.error} /> : null}
        {pauseMutation.isError ? <ErrorAlert error={pauseMutation.error} /> : null}
        {resumeMutation.isError ? <ErrorAlert error={resumeMutation.error} /> : null}

        {query.isPending ? (
          <div className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-44 w-full" />
          </div>
        ) : databases.length === 0 ? (
          <div className="space-y-5">
            <section className="rounded-xl border border-border-default bg-surface-base px-6 py-8 sm:px-8">
              <div className="max-w-2xl">
                <div className="mb-3 inline-flex size-10 items-center justify-center rounded-lg bg-brand-500/12 text-tone-brand ring-1 ring-brand-500/25 ring-inset">
                  <Database className="size-5" aria-hidden />
                </div>
                <h2 className="text-base font-semibold tracking-tight text-text-primary">
                  Launch your first PostgreSQL 17 database
                </h2>
                <p className="mt-1 text-sm leading-relaxed text-text-muted">
                  Every database runs in its own isolated microVM with automatic TLS 1.3, built-in SQL Studio, scale-to-zero idle pause, and continuous off-host backups.
                </p>
              </div>

              <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {DATABASE_STARTERS.map((starter) => {
                  const Icon = STARTER_ICONS[starter.id]
                  return (
                    <button
                      key={starter.id}
                      type="button"
                      onClick={() => {
                        if (!guardUsage('create-database')) return
                        setCreateStarter(starter.id)
                      }}
                      className="group flex cursor-pointer flex-col items-start rounded-lg border border-border-default bg-surface-sunken/50 p-4 text-left transition-colors hover:border-border-brand hover:bg-surface-hover"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="flex size-8 items-center justify-center rounded-md bg-surface-base text-text-secondary ring-1 ring-border-subtle ring-inset group-hover:text-tone-brand">
                          <Icon className="size-4" aria-hidden />
                        </span>
                        {starter.badge ? <Badge variant="brand">{starter.badge}</Badge> : null}
                      </div>
                      <span className="mt-3 text-sm font-medium text-text-primary">{starter.title}</span>
                      <span className="mt-1 text-xs leading-relaxed text-text-muted">
                        {starter.description}
                      </span>
                      <span className="mt-3 flex flex-wrap gap-1">
                        {starter.extensions.slice(0, 2).map((ext) => (
                          <span
                            key={ext}
                            className="rounded bg-surface-base px-1.5 py-0.5 font-mono text-[0.65rem] text-text-secondary ring-1 ring-border-subtle ring-inset"
                          >
                            {ext}
                          </span>
                        ))}
                      </span>
                    </button>
                  )
                })}
              </div>

              <div className="mt-6 grid gap-4 border-t border-border-subtle pt-5 text-xs sm:grid-cols-3">
                <div className="flex items-start gap-2.5">
                  <Sparkles className="mt-0.5 size-4 shrink-0 text-tone-brand" aria-hidden />
                  <div>
                    <p className="font-medium text-text-primary">Auto-pause &amp; wake on connect</p>
                    <p className="mt-0.5 text-text-muted">
                      Stops compute billing when idle and thaws transparently on the next query.
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-2.5">
                  <GitBranch className="mt-0.5 size-4 shrink-0 text-tone-brand" aria-hidden />
                  <div>
                    <p className="font-medium text-text-primary">Instant copy-on-write branching</p>
                    <p className="mt-0.5 text-text-muted">
                      Clone schemas and data in seconds for staging or PR migration previews.
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-tone-brand" aria-hidden />
                  <div>
                    <p className="font-medium text-text-primary">Continuous WAL &amp; R2 cold archive</p>
                    <p className="mt-0.5 text-text-muted">
                      Point-in-time recovery and off-host cold storage protect data while cutting idle disk cost.
                    </p>
                  </div>
                </div>
              </div>
            </section>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Search & state filter bar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <search className="relative min-w-[14rem] flex-1 max-w-sm">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-text-faint"
                  aria-hidden
                />
                <Input
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Filter by name, ID, or hostname…"
                  aria-label="Filter databases"
                  className="h-8 pl-8 text-xs"
                />
              </search>

              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl<StateFilter>
                  label="Filter by state"
                  value={stateFilter}
                  onChange={setStateFilter}
                  options={[
                    { value: 'all', label: `All (${counts.total})` },
                    { value: 'running', label: `Running (${counts.running})` },
                    { value: 'paused', label: `Paused (${counts.paused})` },
                    { value: 'archived', label: `Archived (${counts.archived})` },
                  ]}
                />
              </div>
            </div>

            {filtered.length === 0 ? (
              <div className="rounded-xl border border-border-default bg-surface-base px-6 py-10 text-center">
                <p className="text-sm font-medium text-text-primary">No matching databases</p>
                <p className="mt-1 text-xs text-text-muted">
                  Try clearing your search or state filter.
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-3"
                  onClick={() => {
                    setSearchQuery('')
                    setStateFilter('all')
                  }}
                >
                  Clear filters
                </Button>
              </div>
            ) : (
              <TableContainer>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">Database</TableHead>
                      <TableHead scope="col">Status</TableHead>
                      <TableHead scope="col">Compute &amp; Storage</TableHead>
                      <TableHead scope="col">Scale-to-Zero</TableHead>
                      <TableHead scope="col">Endpoint</TableHead>
                      <TableHead scope="col" className="text-right">
                        Actions
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.map((db) => {
                      const usagePct =
                        db.storageMib > 0
                          ? Math.min(100, Math.round((db.diskUsedMib / db.storageMib) * 100))
                          : 0
                      return (
                        <TableRow key={db.id}>
                          <TableCell>
                            <button
                              type="button"
                              onClick={() =>
                                void navigate({
                                  to: '/databases/$databaseId',
                                  params: { databaseId: db.id },
                                })
                              }
                              className="flex cursor-pointer flex-col items-start text-left hover:underline"
                            >
                              <span className="flex flex-wrap items-center gap-1.5 font-medium text-text-primary">
                                <Database className="size-3.5 text-tone-brand" aria-hidden />
                                {db.name}
                                <Badge variant="outline">PG {db.version}</Badge>
                                {db.parentDatabaseId ? (
                                  <Badge variant="info">
                                    <GitBranch className="size-3" aria-hidden />
                                    {db.branchName ?? 'branch'}
                                  </Badge>
                                ) : null}
                              </span>
                              <span className="font-mono text-[11px] text-text-faint">{db.id}</span>
                            </button>
                          </TableCell>
                          <TableCell>
                            <DatabaseStateBadge state={db.state} />
                          </TableCell>
                          <TableCell className="text-xs text-text-secondary">
                            <div className="font-medium tabular-nums">
                              {formatComputeLabel(db.cpuMilli, db.memoryMib)}
                            </div>
                            <div className="mt-1 flex items-center gap-2">
                              <div
                                aria-hidden
                                className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-sunken ring-1 ring-border-subtle ring-inset"
                              >
                                <div
                                  className="h-full rounded-full bg-primary"
                                  style={{ width: `${Math.max(4, usagePct)}%` }}
                                />
                              </div>
                              <span className="text-[11px] tabular-nums text-text-faint">
                                {formatStorageMib(db.diskUsedMib)} / {formatDatabaseStorageGb(db.storageMib)}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-xs text-text-secondary">
                            {db.autoPause ? (
                              <div>
                                <span>Idle {formatIdleDuration(db.idleTimeoutSeconds)}</span>
                                {db.coldArchiveAfterPauseSeconds > 0 && db.pitrEnabled ? (
                                  <div className="flex items-center gap-1 text-[11px] text-text-faint">
                                    <Archive className="size-3" aria-hidden />
                                    Archive {formatIdleDuration(db.coldArchiveAfterPauseSeconds)}
                                  </div>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-text-faint">Always on</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-1.5">
                              <span
                                className="max-w-[14rem] truncate font-mono text-xs text-text-muted"
                                title={db.connection.host}
                              >
                                {db.connection.host}
                              </span>
                              <CopyButton
                                value={db.connection.host}
                                label="hostname"
                                size="icon-xs"
                              />
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="inline-flex items-center gap-1.5">
                              {db.state === 'running' ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={pauseMutation.isPending}
                                  onClick={() => pauseMutation.mutate(db.id)}
                                >
                                  <Pause className="size-3.5" aria-hidden />
                                  Pause
                                </Button>
                              ) : db.state === 'paused' || db.state === 'archived' ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={resumeMutation.isPending}
                                  onClick={() => {
                                    if (!guardUsage('wake-database')) return
                                    resumeMutation.mutate(db.id)
                                  }}
                                >
                                  <Play className="size-3.5" aria-hidden />
                                  Wake
                                </Button>
                              ) : null}
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  void navigate({
                                    to: '/databases/$databaseId',
                                    params: { databaseId: db.id },
                                  })
                                }
                              >
                                Studio
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </TableContainer>
            )}
          </div>
        )}
      </PageBody>
    </PageShell>
  )
}

import type { DatabaseConnectionInfo } from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  Archive,
  ArrowLeft,
  Blocks,
  Code2,
  Database,
  Eye,
  EyeOff,
  GitBranch,
  History,
  KeyRound,
  Pause,
  Play,
  RefreshCw,
  Settings,
  Table2,
  Trash2,
} from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card'
import { CopyButton } from '../components/ui/copy-button'
import { ErrorAlert } from '../components/ui/error-alert'
import { Field } from '../components/ui/field'
import { Input } from '../components/ui/input'
import { Skeleton } from '../components/ui/skeleton'
import { Switch } from '../components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import {
  archiveDatabase,
  databaseKeys,
  deleteDatabase,
  pauseDatabase,
  resumeDatabase,
  revealDatabaseConnection,
  rotateDatabasePassword,
  updateDatabase,
  useDatabase,
  useDatabaseLogs,
  useDatabaseMetrics,
} from '../features/databases/api'
import { BackupsPanel } from '../features/databases/backups-panel'
import { BranchesPanel } from '../features/databases/branches-panel'
import {
  DatabaseStateBadge,
  formatComputeLabel,
  formatIdleDuration,
  formatStorageMib,
} from '../features/databases/database-state'
import { ExtensionsPanel } from '../features/databases/extensions-panel'
import { TableExplorerPanel } from '../features/databases/table-explorer-panel'

const SqlEditorPanel = lazy(() =>
  import('../features/databases/sql-editor-panel').then((m) => ({ default: m.SqlEditorPanel })),
)
import { formatBytes } from '../lib/format'
import { useConsoleNavigate } from '../runtime/console-link'

export const DATABASE_DETAIL_TABS = [
  'overview',
  'tables',
  'sql',
  'branches',
  'backups',
  'extensions',
  'settings',
] as const

export type DatabaseDetailTab = (typeof DATABASE_DETAIL_TABS)[number]

export const DatabaseDetailSearchSchema = z.object({
  tab: z.enum(DATABASE_DETAIL_TABS).optional(),
})

export function DatabaseDetailPage({
  databaseId,
  tab = 'overview',
}: {
  databaseId: string
  tab?: DatabaseDetailTab
}) {
  const navigate = useConsoleNavigate()
  const queryClient = useQueryClient()
  const dbQuery = useDatabase(databaseId)
  const db = dbQuery.data
  const metricsQuery = useDatabaseMetrics(databaseId, tab === 'overview' && Boolean(db))
  const logsQuery = useDatabaseLogs(databaseId, 80, tab === 'overview' && Boolean(db))

  const [usePoolerUri, setUsePoolerUri] = useState(true)
  const [revealedConn, setRevealedConn] = useState<DatabaseConnectionInfo | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState('')

  // Settings form state synced from server record
  const [autoPause, setAutoPause] = useState(true)
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(300)
  const [coldArchiveSeconds, setColdArchiveSeconds] = useState(1800)
  const [publicAccess, setPublicAccess] = useState(true)
  const [poolingEnabled, setPoolingEnabled] = useState(true)
  const [ipAllowlistRaw, setIpAllowlistRaw] = useState('')

  useEffect(() => {
    if (!db) return
    setAutoPause(db.autoPause)
    setIdleTimeoutSeconds(db.idleTimeoutSeconds)
    setColdArchiveSeconds(db.coldArchiveAfterPauseSeconds)
    setPublicAccess(db.publicAccess)
    setPoolingEnabled(db.poolingEnabled)
    setIpAllowlistRaw(db.ipAllowlist.join(', '))
  }, [db])

  const setTab = (next: string) => {
    void navigate({
      to: '/databases/$databaseId',
      params: { databaseId },
      search: { tab: next as DatabaseDetailTab },
      replace: true,
    })
  }

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
  }

  const pauseMutation = useMutation({
    mutationFn: () => pauseDatabase(databaseId),
    onSuccess: () => {
      toast.success('Database paused. Compute billing stopped.')
      refreshAll()
    },
  })

  const resumeMutation = useMutation({
    mutationFn: () => resumeDatabase(databaseId),
    onSuccess: () => {
      toast.success('Database is running.')
      refreshAll()
    },
  })

  const archiveMutation = useMutation({
    mutationFn: () => archiveDatabase(databaseId),
    onSuccess: () => {
      toast.success('Database cold-archived to S3/R2 object storage.')
      refreshAll()
    },
  })

  const revealMutation = useMutation({
    mutationFn: () => revealDatabaseConnection(databaseId),
    onSuccess: (info) => setRevealedConn(info),
  })

  const rotateMutation = useMutation({
    mutationFn: () => rotateDatabasePassword(databaseId),
    onSuccess: (info) => {
      setRevealedConn(info)
      toast.success('Password rotated and PgBouncer reloaded.')
      refreshAll()
    },
  })

  const updateMutation = useMutation({
    mutationFn: () => {
      const ipAllowlist = ipAllowlistRaw
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
      return updateDatabase(databaseId, {
        autoPause,
        idleTimeoutSeconds,
        coldArchiveAfterPauseSeconds: coldArchiveSeconds,
        publicAccess,
        poolingEnabled,
        ipAllowlist,
      })
    },
    onSuccess: () => {
      toast.success('Database settings updated.')
      refreshAll()
    },
  })

  const deleteMutation = useMutation({
    mutationFn: () => deleteDatabase(databaseId),
    onSuccess: () => {
      toast.success('Database deleted.')
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
      void navigate({ to: '/databases' })
    },
  })

  if (dbQuery.isPending) {
    return (
      <PageShell>
        <PageBody>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </PageBody>
      </PageShell>
    )
  }

  if (dbQuery.isError || !db) {
    return (
      <PageShell>
        <PageBody>
          <ErrorAlert error={dbQuery.error ?? new Error('Database not found.')} />
          <Button size="sm" variant="ghost" onClick={() => void navigate({ to: '/databases' })}>
            <ArrowLeft className="size-3.5" aria-hidden />
            Back to Databases
          </Button>
        </PageBody>
      </PageShell>
    )
  }

  const conn = revealedConn ?? db.connection
  const activeUri = usePoolerUri
    ? (conn.poolerUri ?? conn.poolerUriMasked)
    : (conn.directUri ?? conn.directUriMasked)

  return (
    <PageShell>
      <PageHeader>
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              aria-label="Back to databases"
              onClick={() => void navigate({ to: '/databases' })}
            >
              <ArrowLeft className="size-3.5" aria-hidden />
            </Button>
            <Database className="size-5 text-tone-brand" aria-hidden />
            <h1>{db.name}</h1>
            <Badge variant="outline">PostgreSQL {db.version}</Badge>
            <DatabaseStateBadge state={db.state} />
            {db.parentDatabaseId ? (
              <Badge variant="info">
                <GitBranch className="size-3" aria-hidden />
                Branch
              </Badge>
            ) : null}
          </div>
          <p className="font-mono text-xs text-text-faint">
            {db.id} · {formatComputeLabel(db.cpuMilli, db.memoryMib)} · {formatStorageMib(db.storageMib)} max
          </p>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {db.state === 'running' ? (
            <Button
              size="sm"
              variant="outline"
              disabled={pauseMutation.isPending}
              onClick={() => pauseMutation.mutate()}
            >
              <Pause className="size-3.5" aria-hidden />
              {pauseMutation.isPending ? 'Pausing...' : 'Pause'}
            </Button>
          ) : null}
          {db.state === 'paused' || db.state === 'archived' ? (
            <Button
              size="sm"
              variant="primary"
              disabled={resumeMutation.isPending}
              onClick={() => resumeMutation.mutate()}
            >
              <Play className="size-3.5" aria-hidden />
              {resumeMutation.isPending ? 'Waking...' : 'Resume'}
            </Button>
          ) : null}
          {(db.state === 'running' || db.state === 'paused') && db.pitrEnabled ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={archiveMutation.isPending}
              onClick={() => archiveMutation.mutate()}
            >
              <Archive className="size-3.5" aria-hidden />
              {archiveMutation.isPending ? 'Archiving...' : 'Cold Archive'}
            </Button>
          ) : null}
        </div>
      </PageHeader>

      <PageBody aria-label="Database Studio">
        {pauseMutation.isError ? <ErrorAlert error={pauseMutation.error} /> : null}
        {resumeMutation.isError ? <ErrorAlert error={resumeMutation.error} /> : null}
        {archiveMutation.isError ? <ErrorAlert error={archiveMutation.error} /> : null}
        {db.lastError ? (
          <div className="rounded-md bg-state-error-bg px-3 py-2 text-xs text-state-error ring-1 ring-state-error/30">
            Last lifecycle error: {db.lastError}
          </div>
        ) : null}

        <Tabs value={tab} onValueChange={setTab} className="flex flex-col gap-4">
          <div className="overflow-x-auto">
            <TabsList variant="workspace">
              <TabsTrigger variant="workspace" value="overview">
                <Activity className="size-3.5" aria-hidden />
                Overview
              </TabsTrigger>
              <TabsTrigger variant="workspace" value="tables">
                <Table2 className="size-3.5" aria-hidden />
                Table Explorer
              </TabsTrigger>
              <TabsTrigger variant="workspace" value="sql">
                <Code2 className="size-3.5" aria-hidden />
                SQL Editor
              </TabsTrigger>
              <TabsTrigger variant="workspace" value="branches">
                <GitBranch className="size-3.5" aria-hidden />
                Branches ({db.branchCount})
              </TabsTrigger>
              <TabsTrigger variant="workspace" value="backups">
                <History className="size-3.5" aria-hidden />
                Backups &amp; PITR
              </TabsTrigger>
              <TabsTrigger variant="workspace" value="extensions">
                <Blocks className="size-3.5" aria-hidden />
                Extensions
              </TabsTrigger>
              <TabsTrigger variant="workspace" value="settings">
                <Settings className="size-3.5" aria-hidden />
                Settings
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="overview" className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card>
                <CardContent className="pt-4">
                  <div className="text-xs text-text-muted">Active connections</div>
                  <div className="mt-1 text-2xl font-semibold text-text-primary">
                    {metricsQuery.data?.activeConnections ?? db.activeConnections}
                    {metricsQuery.data?.maxConnections ? (
                      <span className="ml-1 text-xs font-normal text-text-faint">
                        / {metricsQuery.data.maxConnections}
                      </span>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-4">
                  <div className="text-xs text-text-muted">Storage used</div>
                  <div className="mt-1 text-2xl font-semibold text-text-primary">
                    {metricsQuery.data
                      ? formatBytes(metricsQuery.data.databaseSizeBytes)
                      : formatStorageMib(db.diskUsedMib)}
                    <span className="ml-1 text-xs font-normal text-text-faint">
                      / {formatStorageMib(db.storageMib)}
                    </span>
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-4">
                  <div className="text-xs text-text-muted">Cache hit ratio</div>
                  <div className="mt-1 text-2xl font-semibold text-text-primary">
                    {metricsQuery.data?.cacheHitRatio != null
                      ? `${metricsQuery.data.cacheHitRatio.toFixed(1)}%`
                      : '—'}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-4">
                  <div className="text-xs text-text-muted">Auto-pause / Last wake</div>
                  <div className="mt-1 text-lg font-semibold text-text-primary">
                    {db.autoPause ? formatIdleDuration(db.idleTimeoutSeconds) : 'Always on'}
                  </div>
                  <div className="text-[11px] text-text-faint">
                    {db.lastWakeLatencyMs ? `Last wake: ${db.lastWakeLatencyMs} ms` : 'No wake recorded yet'}
                  </div>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <div>
                  <CardTitle className="flex items-center gap-2">
                    <KeyRound className="size-4 text-tone-brand" aria-hidden />
                    Connect to PostgreSQL
                  </CardTitle>
                  <CardDescription>
                    SNI-routed TLS endpoint. Sleeping databases wake automatically on the first connection.
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={usePoolerUri ? 'primary' : 'ghost'}
                    onClick={() => setUsePoolerUri(true)}
                    disabled={!db.poolingEnabled}
                  >
                    Pooled (PgBouncer)
                  </Button>
                  <Button
                    size="sm"
                    variant={!usePoolerUri ? 'primary' : 'ghost'}
                    onClick={() => setUsePoolerUri(false)}
                  >
                    Direct
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={revealMutation.isPending}
                    onClick={() => {
                      if (revealedConn) setRevealedConn(null)
                      else revealMutation.mutate()
                    }}
                  >
                    {revealedConn ? (
                      <>
                        <EyeOff className="size-3.5" aria-hidden />
                        Hide password
                      </>
                    ) : (
                      <>
                        <Eye className="size-3.5" aria-hidden />
                        Reveal password
                      </>
                    )}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={rotateMutation.isPending}
                    onClick={() => rotateMutation.mutate()}
                  >
                    <RefreshCw className="size-3.5" aria-hidden />
                    Rotate password
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {revealMutation.isError ? <ErrorAlert error={revealMutation.error} /> : null}
                {rotateMutation.isError ? <ErrorAlert error={rotateMutation.error} /> : null}

                <div className="flex items-center gap-2 rounded-md bg-surface-sunken px-3 py-2 ring-1 ring-border-subtle">
                  <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-text-primary">
                    {activeUri}
                  </code>
                  <CopyButton value={activeUri} label="Copy connection URI" />
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-md bg-surface-sunken p-2.5 ring-1 ring-border-subtle">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-text-muted">
                      <span>psql CLI</span>
                      <CopyButton value={`psql "${activeUri}"`} label="Copy psql command" />
                    </div>
                    <code className="block truncate font-mono text-xs text-text-secondary">
                      psql &quot;{activeUri}&quot;
                    </code>
                  </div>
                  <div className="rounded-md bg-surface-sunken p-2.5 ring-1 ring-border-subtle">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-text-muted">
                      <span>.env</span>
                      <CopyButton value={`DATABASE_URL="${activeUri}"`} label="Copy .env snippet" />
                    </div>
                    <code className="block truncate font-mono text-xs text-text-secondary">
                      DATABASE_URL=&quot;{activeUri}&quot;
                    </code>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div>
                  <CardTitle>PostgreSQL Server Logs</CardTitle>
                  <CardDescription>Most recent lines from the database MicroVM.</CardDescription>
                </div>
                <Button size="sm" variant="ghost" onClick={() => void logsQuery.refetch()}>
                  <RefreshCw className="size-3.5" aria-hidden />
                  Refresh
                </Button>
              </CardHeader>
              <CardContent>
                <pre className="max-h-60 overflow-auto rounded-md bg-surface-sunken p-3 font-mono text-xs text-text-secondary ring-1 ring-border-subtle">
                  {logsQuery.data?.lines.length
                    ? logsQuery.data.lines.join('\n')
                    : db.state === 'running'
                      ? 'No recent log output.'
                      : `Database is currently ${db.state}. Resume to inspect live logs.`}
                </pre>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="tables">
            <TableExplorerPanel databaseId={databaseId} />
          </TabsContent>

          <TabsContent value="sql">
            {tab === 'sql' ? (
              <Suspense fallback={<Skeleton className="h-64 w-full" />}>
                <SqlEditorPanel databaseId={databaseId} />
              </Suspense>
            ) : null}
          </TabsContent>

          <TabsContent value="branches">
            <BranchesPanel database={db} />
          </TabsContent>

          <TabsContent value="backups">
            <BackupsPanel database={db} />
          </TabsContent>

          <TabsContent value="extensions">
            <ExtensionsPanel databaseId={databaseId} />
          </TabsContent>

          <TabsContent value="settings" className="flex flex-col gap-4">
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Auto-Pause, Archival &amp; Networking</CardTitle>
                  <CardDescription>
                    Control scale-to-zero timers, PgBouncer pooling, public TLS exposure, and CIDR IP allowlists.
                  </CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {updateMutation.isError ? <ErrorAlert error={updateMutation.error} /> : null}

                <div className="flex flex-col gap-3 rounded-md bg-surface-sunken p-3 ring-1 ring-border-subtle">
                  <label className="flex items-center justify-between gap-3 text-sm">
                    <div>
                      <div className="font-medium text-text-primary">Idle Auto-Pause</div>
                      <div className="text-xs text-text-muted">
                        Pause MicroVM after zero active connections for the idle window.
                      </div>
                    </div>
                    <Switch checked={autoPause} onCheckedChange={setAutoPause} />
                  </label>
                  <label className="flex items-center justify-between gap-3 text-sm">
                    <div>
                      <div className="font-medium text-text-primary">PgBouncer Connection Pooling</div>
                      <div className="text-xs text-text-muted">
                        Allow connections through <code className="font-mono">{db.connection.poolerHost}</code>.
                      </div>
                    </div>
                    <Switch checked={poolingEnabled} onCheckedChange={setPoolingEnabled} />
                  </label>
                  <label className="flex items-center justify-between gap-3 text-sm">
                    <div>
                      <div className="font-medium text-text-primary">Public TLS Endpoint</div>
                      <div className="text-xs text-text-muted">
                        Disable to reject all external connections through the PostgreSQL SNI proxy.
                      </div>
                    </div>
                    <Switch checked={publicAccess} onCheckedChange={setPublicAccess} />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field id="pg-settings-idle" label="Idle timeout (seconds)">
                    {(control) => (
                      <Input
                        {...control}
                        type="number"
                        min={60}
                        max={86400}
                        disabled={!autoPause}
                        value={idleTimeoutSeconds}
                        onChange={(e) => setIdleTimeoutSeconds(Number(e.target.value) || 300)}
                      />
                    )}
                  </Field>
                  <Field id="pg-settings-cold" label="Cold archive after pause (seconds, 0 disables)">
                    {(control) => (
                      <Input
                        {...control}
                        type="number"
                        min={0}
                        max={90 * 86400}
                        value={coldArchiveSeconds}
                        onChange={(e) => setColdArchiveSeconds(Number(e.target.value) || 0)}
                      />
                    )}
                  </Field>
                </div>

                <Field
                  id="pg-settings-allowlist"
                  label="IP Allowlist (comma-separated CIDRs; leave blank to allow any IP)"
                >
                  {(control) => (
                    <Input
                      {...control}
                      placeholder="203.0.113.10/32, 198.51.100.0/24"
                      value={ipAllowlistRaw}
                      onChange={(e) => setIpAllowlistRaw(e.target.value)}
                    />
                  )}
                </Field>

                <div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={updateMutation.isPending}
                    onClick={() => updateMutation.mutate()}
                  >
                    {updateMutation.isPending ? 'Saving...' : 'Save changes'}
                  </Button>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div>
                  <CardTitle className="text-state-error">Danger Zone</CardTitle>
                  <CardDescription>
                    Permanently destroy this database instance and terminate its MicroVM. Type{' '}
                    <code className="font-mono text-text-primary">{db.name}</code> to confirm.
                  </CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex flex-wrap items-center gap-3">
                {deleteMutation.isError ? <ErrorAlert error={deleteMutation.error} /> : null}
                <Input
                  className="max-w-xs"
                  placeholder={db.name}
                  value={deleteConfirm}
                  onChange={(e) => setDeleteConfirm(e.target.value)}
                  aria-label="Confirm database name to delete"
                />
                <Button
                  size="sm"
                  variant="danger"
                  disabled={deleteConfirm !== db.name || deleteMutation.isPending}
                  onClick={() => deleteMutation.mutate()}
                >
                  <Trash2 className="size-3.5" aria-hidden />
                  {deleteMutation.isPending ? 'Deleting...' : 'Delete database'}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </PageBody>
    </PageShell>
  )
}

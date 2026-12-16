import type { DatabaseConnectionInfo } from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  Archive,
  ArrowLeft,
  Blocks,
  Code2,
  Database,
  GitBranch,
  History,
  Pause,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  Table2,
  Trash2,
} from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { ErrorAlert } from '../components/ui/error-alert'
import { Field } from '../components/ui/field'
import { Input, Textarea } from '../components/ui/input'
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
import { ConnectionCard } from '../features/databases/connection-card'
import {
  DatabaseSizePicker,
  DatabaseStoragePicker,
} from '../features/databases/database-compute-picker'
import {
  COLD_ARCHIVE_PRESETS,
  IDLE_PAUSE_PRESETS,
  formatDatabaseStorageGb,
  formatDurationReadable,
  getDatabaseSize,
  matchDatabaseSizeId,
  parseIpAllowlistDraft,
  type DatabaseSizeId,
} from '../features/databases/database-creation'
import {
  DatabaseStateBadge,
  formatComputeLabel,
  formatStorageMib,
} from '../features/databases/database-state'
import { ExtensionsPanel } from '../features/databases/extensions-panel'
import { TableExplorerPanel } from '../features/databases/table-explorer-panel'
import { FormSection, SettingRow } from '../features/sandboxes/create-vm/form-primitives'
import { formatBytes } from '../lib/format'
import { cn } from '../lib/utils'
import { useConsoleFeatures, useConsoleSlots, useUsageGuard } from '../runtime/console-context'
import { useConsoleNavigate } from '../runtime/console-link'

const SqlEditorPanel = lazy(() =>
  import('../features/databases/sql-editor-panel').then((m) => ({ default: m.SqlEditorPanel })),
)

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
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const guardUsage = useUsageGuard()

  const dbQuery = useDatabase(databaseId)
  const db = dbQuery.data
  const metricsQuery = useDatabaseMetrics(databaseId, tab === 'overview' && Boolean(db))
  const logsQuery = useDatabaseLogs(databaseId, 80, tab === 'overview' && Boolean(db))

  const [revealedConn, setRevealedConn] = useState<DatabaseConnectionInfo | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState('')

  // Compute & storage resize draft
  const [sizeDraft, setSizeDraft] = useState<DatabaseSizeId>('S')
  const [storageDraftMib, setStorageDraftMib] = useState(4_096)

  // Lifecycle & networking settings draft
  const [autoPause, setAutoPause] = useState(true)
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(300)
  const [coldArchiveSeconds, setColdArchiveSeconds] = useState(1_800)
  const [publicAccess, setPublicAccess] = useState(true)
  const [poolingEnabled, setPoolingEnabled] = useState(true)
  const [ipAllowlistRaw, setIpAllowlistRaw] = useState('')
  const [allowlistError, setAllowlistError] = useState<string | undefined>()

  useEffect(() => {
    if (!db) return
    setSizeDraft(matchDatabaseSizeId(db.cpuMilli, db.memoryMib))
    setStorageDraftMib(db.storageMib)
    setAutoPause(db.autoPause)
    setIdleTimeoutSeconds(db.idleTimeoutSeconds)
    setColdArchiveSeconds(db.coldArchiveAfterPauseSeconds)
    setPublicAccess(db.publicAccess)
    setPoolingEnabled(db.poolingEnabled)
    setIpAllowlistRaw(db.ipAllowlist.join('\n'))
    setAllowlistError(undefined)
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
      toast.success('Database cold-archived to object storage.')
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

  const resizeSpec = getDatabaseSize(sizeDraft)
  const computeDirty = Boolean(
    db &&
      (resizeSpec.cpuMilli !== db.cpuMilli ||
        resizeSpec.memoryMib !== db.memoryMib ||
        storageDraftMib !== db.storageMib),
  )

  const resizeMutation = useMutation({
    mutationFn: () =>
      updateDatabase(databaseId, {
        cpuMilli: resizeSpec.cpuMilli,
        memoryMib: resizeSpec.memoryMib,
        storageMib: storageDraftMib,
      }),
    onSuccess: () => {
      toast.success('Compute and storage updated.')
      refreshAll()
    },
  })

  const allowlistParsed = useMemo(() => parseIpAllowlistDraft(ipAllowlistRaw), [ipAllowlistRaw])
  const settingsDirty = Boolean(
    db &&
      (autoPause !== db.autoPause ||
        idleTimeoutSeconds !== db.idleTimeoutSeconds ||
        coldArchiveSeconds !== db.coldArchiveAfterPauseSeconds ||
        publicAccess !== db.publicAccess ||
        poolingEnabled !== db.poolingEnabled ||
        allowlistParsed.entries.join(',') !== db.ipAllowlist.join(',')),
  )

  const updateMutation = useMutation({
    mutationFn: () => {
      if (publicAccess && allowlistParsed.error) {
        setAllowlistError(allowlistParsed.error)
        return Promise.reject(new Error(allowlistParsed.error))
      }
      setAllowlistError(undefined)
      return updateDatabase(databaseId, {
        autoPause,
        idleTimeoutSeconds,
        coldArchiveAfterPauseSeconds: autoPause ? coldArchiveSeconds : 0,
        publicAccess,
        poolingEnabled,
        ipAllowlist: allowlistParsed.entries,
      })
    },
    onSuccess: () => {
      toast.success('Database settings saved.')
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
        <PageBody contentClassName="max-w-6xl">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
        </PageBody>
      </PageShell>
    )
  }

  if (dbQuery.isError || !db) {
    return (
      <PageShell>
        <PageBody contentClassName="max-w-6xl">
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
  const storagePct =
    db.storageMib > 0 ? Math.min(100, Math.round((db.diskUsedMib / db.storageMib) * 100)) : 0

  return (
    <PageShell>
      <PageHeader className="py-3.5">
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => void navigate({ to: '/databases' })}
            className="mb-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            <span>Databases</span>
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <span
              aria-hidden
              className="flex size-7 shrink-0 items-center justify-center rounded-md bg-brand-500/12 text-tone-brand ring-1 ring-brand-500/25 ring-inset"
            >
              <Database className="size-4" />
            </span>
            <h1>{db.name}</h1>
            <Badge variant="outline">PostgreSQL {db.version}</Badge>
            <span className="shrink-0 text-xs font-medium tracking-wide text-tone-brand">Beta</span>
            <DatabaseStateBadge state={db.state} />
            {db.parentDatabaseId ? (
              <Badge variant="info">
                <GitBranch className="size-3" aria-hidden />
                {db.branchName ?? 'Branch'}
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 font-mono text-xs text-text-faint">
            {db.id} · {formatComputeLabel(db.cpuMilli, db.memoryMib)} · {formatDatabaseStorageGb(db.storageMib)} cap
            {db.pitrEnabled ? ' · PITR active' : ''}
          </p>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {db.state === 'running' ? (
            <Button
              size="sm"
              variant="outline"
              loading={pauseMutation.isPending}
              onClick={() => pauseMutation.mutate()}
            >
              <Pause className="size-3.5" aria-hidden />
              {pauseMutation.isPending ? 'Pausing…' : 'Pause'}
            </Button>
          ) : null}
          {db.state === 'paused' || db.state === 'archived' ? (
            <Button
              size="sm"
              variant="primary"
              loading={resumeMutation.isPending}
              onClick={() => {
                if (!guardUsage('wake-database')) return
                resumeMutation.mutate()
              }}
            >
              <Play className="size-3.5" aria-hidden />
              {resumeMutation.isPending ? 'Waking…' : 'Resume'}
            </Button>
          ) : null}
          {(db.state === 'running' || db.state === 'paused') && db.pitrEnabled ? (
            <Button
              size="sm"
              variant="ghost"
              loading={archiveMutation.isPending}
              onClick={() => archiveMutation.mutate()}
            >
              <Archive className="size-3.5" aria-hidden />
              {archiveMutation.isPending ? 'Archiving…' : 'Cold Archive'}
            </Button>
          ) : null}
        </div>
      </PageHeader>

      <PageBody aria-label="Database Studio" contentClassName="max-w-6xl">
        {pauseMutation.isError ? <ErrorAlert error={pauseMutation.error} /> : null}
        {resumeMutation.isError ? <ErrorAlert error={resumeMutation.error} /> : null}
        {archiveMutation.isError ? <ErrorAlert error={archiveMutation.error} /> : null}
        {db.lastError ? (
          <Alert variant="danger" title="Last lifecycle error">
            {db.lastError}
          </Alert>
        ) : null}

        <Tabs value={tab} onValueChange={setTab} className="flex flex-col gap-5">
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

          <TabsContent value="overview" className="flex flex-col gap-5">
            {/* Clean KPI summary strip */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl border border-border-default bg-surface-base p-4">
                <p className="text-xs font-medium text-text-muted">Active connections</p>
                <p data-numeric className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
                  {metricsQuery.data?.activeConnections ?? db.activeConnections}
                  {metricsQuery.data?.maxConnections ? (
                    <span className="ml-1 text-xs font-normal text-text-faint">
                      / {metricsQuery.data.maxConnections}
                    </span>
                  ) : null}
                </p>
                <p className="mt-1 text-xs text-text-muted">
                  {db.poolingEnabled ? 'PgBouncer + direct enabled' : 'Direct connections only'}
                </p>
              </div>

              <div className="rounded-xl border border-border-default bg-surface-base p-4">
                <p className="text-xs font-medium text-text-muted">Storage used</p>
                <p data-numeric className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
                  {metricsQuery.data
                    ? formatBytes(metricsQuery.data.databaseSizeBytes)
                    : formatStorageMib(db.diskUsedMib)}
                  <span className="ml-1 text-xs font-normal text-text-faint">
                    / {formatDatabaseStorageGb(db.storageMib)}
                  </span>
                </p>
                <div
                  aria-hidden
                  className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken ring-1 ring-border-subtle ring-inset"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-300"
                    style={{ width: `${Math.max(3, storagePct)}%` }}
                  />
                </div>
              </div>

              <div className="rounded-xl border border-border-default bg-surface-base p-4">
                <p className="text-xs font-medium text-text-muted">Cache hit ratio</p>
                <p data-numeric className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
                  {metricsQuery.data?.cacheHitRatio != null
                    ? `${metricsQuery.data.cacheHitRatio.toFixed(1)}%`
                    : '—'}
                </p>
                <p className="mt-1 flex items-center gap-1 text-xs text-text-muted">
                  <ShieldCheck className="size-3.5 text-state-running" aria-hidden />
                  {db.pitrEnabled ? 'R2 / S3 PITR active' : 'Local storage only'}
                </p>
              </div>

              <div className="rounded-xl border border-border-default bg-surface-base p-4">
                <p className="text-xs font-medium text-text-muted">Scale-to-zero</p>
                <p className="mt-1.5 text-lg font-semibold tracking-tight text-text-primary">
                  {db.autoPause ? `Idle ${formatDurationReadable(db.idleTimeoutSeconds)}` : 'Always on'}
                </p>
                <p className="mt-1 text-xs text-text-muted">
                  {db.lastWakeLatencyMs
                    ? `Last wake: ${db.lastWakeLatencyMs} ms`
                    : db.autoPause && db.coldArchiveAfterPauseSeconds > 0 && db.pitrEnabled
                      ? `Cold archive after ${formatDurationReadable(db.coldArchiveAfterPauseSeconds)}`
                      : 'Wakes automatically on connect'}
                </p>
              </div>
            </div>

            {/* Unified Connect card */}
            <ConnectionCard
              connection={conn}
              poolingEnabled={db.poolingEnabled}
              publicAccess={db.publicAccess}
              revealed={Boolean(revealedConn)}
              revealPending={revealMutation.isPending}
              revealError={revealMutation.error}
              onToggleReveal={() => {
                if (revealedConn) setRevealedConn(null)
                else revealMutation.mutate()
              }}
              rotatePending={rotateMutation.isPending}
              rotateError={rotateMutation.error}
              onRotatePassword={() => rotateMutation.mutate()}
            />

            {/* Server logs */}
            <section
              aria-label="PostgreSQL server logs"
              className="overflow-hidden rounded-xl border border-border-default bg-surface-base"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-5 py-3.5 sm:px-6">
                <div>
                  <h2 className="text-sm font-semibold tracking-tight text-text-primary">
                    PostgreSQL server logs
                  </h2>
                  <p className="mt-0.5 text-xs text-text-muted">
                    Most recent log lines from the database microVM.
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={logsQuery.isFetching}
                  onClick={() => void logsQuery.refetch()}
                >
                  <RefreshCw
                    className={cn('size-3.5', logsQuery.isFetching && 'motion-safe:animate-spin')}
                    aria-hidden
                  />
                  Refresh
                </Button>
              </div>
              <div className="p-4 sm:px-6">
                <pre
                  role="region"
                  aria-label="PostgreSQL log output"
                  tabIndex={0}
                  className="max-h-64 overflow-auto rounded-lg bg-surface-sunken p-3.5 font-mono text-xs leading-relaxed text-text-secondary ring-1 ring-border-subtle ring-inset"
                >
                  <code>
                    {logsQuery.data?.lines.length
                      ? logsQuery.data.lines.join('\n')
                      : db.state === 'running'
                        ? 'No recent log output.'
                        : `Database is currently ${db.state}. Resume to inspect live logs.`}
                  </code>
                </pre>
              </div>
            </section>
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

          <TabsContent value="settings" className="flex flex-col gap-5">
            {/* Compute & storage resize */}
            <div className="divide-y divide-border-subtle rounded-xl border border-border-default bg-surface-base">
              <FormSection
                labelledBy="pg-settings-compute-heading"
                title="Compute & storage"
                description="Resize vCPU, memory, or storage limit. PostgreSQL tuning parameters recalculate automatically."
                action={
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!computeDirty || resizeMutation.isPending}
                    loading={resizeMutation.isPending}
                    onClick={() => resizeMutation.mutate()}
                  >
                    {resizeMutation.isPending ? 'Resizing…' : 'Apply resize'}
                  </Button>
                }
              >
                {resizeMutation.isError ? (
                  <div className="mb-3">
                    <ErrorAlert error={resizeMutation.error} />
                  </div>
                ) : null}
                <DatabaseSizePicker
                  value={sizeDraft}
                  disabled={resizeMutation.isPending}
                  onChange={(nextId) => {
                    setSizeDraft(nextId)
                    const nextDefault = getDatabaseSize(nextId).defaultStorageMib
                    setStorageDraftMib((prev) => Math.max(prev, nextDefault))
                  }}
                />
                <DatabaseStoragePicker
                  storageMib={storageDraftMib}
                  sizeId={sizeDraft}
                  minMib={db.diskUsedMib}
                  disabled={resizeMutation.isPending}
                  note={
                    features.billing
                      ? 'Thin-provisioned NVMe — you pay only for actual database bytes stored, plus off-host backups.'
                      : 'Storage cap can be increased anytime without data loss.'
                  }
                  onChange={setStorageDraftMib}
                />
                {slots.createDatabaseCostSummary ? (
                  <div className="mt-3">
                    {slots.createDatabaseCostSummary({
                      cpuMilli: resizeSpec.cpuMilli,
                      memoryMib: resizeSpec.memoryMib,
                      storageMib: storageDraftMib,
                      autoPause,
                      coldArchiveEnabled: autoPause && coldArchiveSeconds > 0 && db.pitrEnabled,
                      compact: true,
                    })}
                  </div>
                ) : null}
              </FormSection>

              {/* Scale-to-zero, archival, and networking */}
              <div className="divide-y divide-border-subtle">
                <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-6">
                  <div>
                    <h2 className="text-sm font-semibold tracking-tight text-text-primary">
                      Scale-to-zero &amp; networking
                    </h2>
                    <p className="mt-0.5 text-xs text-text-muted">
                      Control idle auto-pause, object storage cold archival, connection pooling, and CIDR IP allowlists.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!settingsDirty || updateMutation.isPending}
                    loading={updateMutation.isPending}
                    onClick={() => updateMutation.mutate()}
                  >
                    {updateMutation.isPending ? 'Saving…' : 'Save changes'}
                  </Button>
                </div>

                {updateMutation.isError ? (
                  <div className="px-5 py-3 sm:px-6">
                    <ErrorAlert error={updateMutation.error} />
                  </div>
                ) : null}

                <SettingRow
                  title="Idle auto-pause"
                  description="Freeze compute when zero clients are connected; wakes transparently on the next query."
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm text-text-primary">
                        {autoPause
                          ? `Pause after ${formatDurationReadable(idleTimeoutSeconds)} idle`
                          : 'Always on (never pauses)'}
                      </span>
                      <Switch checked={autoPause} onCheckedChange={setAutoPause} aria-label="Idle auto-pause" />
                    </div>
                    {autoPause ? (
                      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Idle timeout presets">
                        {IDLE_PAUSE_PRESETS.map((preset) => {
                          const active = idleTimeoutSeconds === preset.seconds
                          return (
                            <button
                              key={preset.seconds}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setIdleTimeoutSeconds(preset.seconds)}
                              className={cn(
                                'h-8 min-w-13 cursor-pointer rounded-md px-2.5 text-xs font-medium tabular-nums ring-1 ring-inset transition-colors',
                                active
                                  ? 'bg-surface-selected text-text-primary ring-border-brand'
                                  : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                              )}
                            >
                              {preset.label}
                            </button>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                </SettingRow>

                {db.pitrEnabled ? (
                  <SettingRow
                    title="Cold archive after pause"
                    description="Move paused databases to off-host object storage so host NVMe usage drops to zero."
                  >
                    {!autoPause ? (
                      <p className="text-xs text-text-muted">Enable idle auto-pause to schedule cold archival.</p>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Cold archive presets">
                        {COLD_ARCHIVE_PRESETS.map((preset) => {
                          const active = coldArchiveSeconds === preset.seconds
                          return (
                            <button
                              key={preset.seconds}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setColdArchiveSeconds(preset.seconds)}
                              className={cn(
                                'h-8 min-w-13 cursor-pointer rounded-md px-2.5 text-xs font-medium tabular-nums ring-1 ring-inset transition-colors',
                                active
                                  ? 'bg-surface-selected text-text-primary ring-border-brand'
                                  : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                              )}
                            >
                              {preset.label}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </SettingRow>
                ) : null}

                <SettingRow
                  title="PgBouncer pooling"
                  description="Expose a transaction-pooled endpoint alongside direct PostgreSQL connections."
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate font-mono text-xs text-text-secondary">
                      {db.connection.poolerHost}
                    </span>
                    <Switch
                      checked={poolingEnabled}
                      onCheckedChange={setPoolingEnabled}
                      aria-label="PgBouncer connection pooling"
                    />
                  </div>
                </SettingRow>

                <SettingRow
                  title="Public TLS endpoint"
                  description="Disable to block all external traffic through the PostgreSQL SNI proxy."
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm text-text-primary">
                      {publicAccess ? 'Public TLS 1.3 enabled' : 'Private only'}
                    </span>
                    <Switch
                      checked={publicAccess}
                      onCheckedChange={setPublicAccess}
                      aria-label="Public TLS endpoint"
                    />
                  </div>
                </SettingRow>

                <SettingRow
                  title="IP allowlist"
                  htmlFor="pg-settings-allowlist"
                  description="Comma- or newline-separated CIDRs. Leave blank to allow any IP with valid credentials."
                >
                  <Field id="pg-settings-allowlist" label="Allowed CIDRs" error={allowlistError}>
                    {(control) => (
                      <Textarea
                        {...control}
                        rows={3}
                        disabled={!publicAccess}
                        placeholder={'203.0.113.10/32\n198.51.100.0/24'}
                        value={ipAllowlistRaw}
                        onChange={(event) => {
                          setIpAllowlistRaw(event.target.value)
                          setAllowlistError(undefined)
                        }}
                        spellCheck={false}
                        className="min-h-20 bg-surface-sunken font-mono text-xs leading-relaxed"
                      />
                    )}
                  </Field>
                </SettingRow>
              </div>
            </div>

            {/* Danger Zone */}
            <section
              aria-label="Danger Zone"
              className="rounded-xl border border-danger-500/35 bg-surface-base px-5 py-5 sm:px-6"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="max-w-xl">
                  <h2 className="text-sm font-semibold tracking-tight text-state-error">Danger Zone</h2>
                  <p className="mt-1 text-xs leading-relaxed text-text-muted">
                    Permanently destroy this PostgreSQL instance, terminate its microVM, and purge all off-host backups and WAL archives. Type{' '}
                    <code className="font-mono text-text-primary">{db.name}</code> to confirm.
                  </p>
                </div>
              </div>
              {deleteMutation.isError ? (
                <div className="mt-3">
                  <ErrorAlert error={deleteMutation.error} />
                </div>
              ) : null}
              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <Input
                  className="h-9 max-w-xs font-mono text-xs"
                  placeholder={db.name}
                  value={deleteConfirm}
                  onChange={(event) => setDeleteConfirm(event.target.value)}
                  aria-label="Confirm database name to delete"
                />
                <Button
                  size="sm"
                  variant="danger"
                  disabled={deleteConfirm !== db.name || deleteMutation.isPending}
                  loading={deleteMutation.isPending}
                  onClick={() => deleteMutation.mutate()}
                >
                  <Trash2 className="size-3.5" aria-hidden />
                  {deleteMutation.isPending ? 'Deleting…' : 'Delete database'}
                </Button>
              </div>
            </section>
          </TabsContent>
        </Tabs>
      </PageBody>
    </PageShell>
  )
}

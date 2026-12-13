import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Archive,
  Database,
  GitBranch,
  Pause,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { ResourceEmptyState } from '../components/ui/empty-state'
import { ErrorAlert } from '../components/ui/error-alert'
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
import { CreateDatabaseDialog } from '../features/databases/create-database-dialog'
import {
  DatabaseStateBadge,
  formatComputeLabel,
  formatIdleDuration,
  formatStorageMib,
} from '../features/databases/database-state'
import { useConsoleNavigate } from '../runtime/console-link'

export function DatabasesPage({ projectId }: { projectId?: string | null }) {
  const navigate = useConsoleNavigate()
  const queryClient = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const query = useDatabases(projectId)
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

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Databases</h1>
          <p className="max-w-[70ch]">
            Managed PostgreSQL 17 on dedicated MicroVMs with auto-pause, PgBouncer pooling, instant branching, and S3/R2 point-in-time recovery.
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-text-faint">
            {query.isPending
              ? 'Loading...'
              : `${databases.length} database${databases.length === 1 ? '' : 's'}`}
          </span>
          <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden />
            New database
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Managed PostgreSQL databases">
        {query.isError ? <ErrorAlert error={query.error} /> : null}
        {pauseMutation.isError ? <ErrorAlert error={pauseMutation.error} /> : null}
        {resumeMutation.isError ? <ErrorAlert error={resumeMutation.error} /> : null}

        {query.isPending ? (
          <Skeleton className="h-36 w-full" />
        ) : databases.length === 0 ? (
          <ResourceEmptyState
            icon={Database}
            title="No managed databases yet"
            description="Launch a dedicated PostgreSQL 17 MicroVM with built-in SQL Studio, auto-pause scale-to-zero, and R2/S3 backups."
            action={
              <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" aria-hidden />
                New database
              </Button>
            }
            highlights={[
              {
                icon: Sparkles,
                title: 'Auto-pause & sub-second wake',
                description: 'Quiesces WAL and freezes idle MicroVMs so compute drops to zero until the next query.',
              },
              {
                icon: GitBranch,
                title: 'Instant CoW branching',
                description: 'Clone production schemas and data in seconds for staging or PR preview environments.',
              },
              {
                icon: ShieldCheck,
                title: 'Cloudflare R2 / S3 PITR',
                description: 'Continuous WAL archiving and physical incremental backups protect against host loss.',
              },
            ]}
          />
        ) : (
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Database</TableHead>
                  <TableHead scope="col">Status</TableHead>
                  <TableHead scope="col">Compute &amp; Storage</TableHead>
                  <TableHead scope="col">Auto-Pause</TableHead>
                  <TableHead scope="col">Endpoint</TableHead>
                  <TableHead scope="col" className="text-right">
                    Actions
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {databases.map((db) => (
                  <TableRow key={db.id}>
                    <TableCell>
                      <button
                        type="button"
                        onClick={() =>
                          void navigate({ to: '/databases/$databaseId', params: { databaseId: db.id } })
                        }
                        className="flex flex-col items-start text-left hover:underline"
                      >
                        <span className="flex items-center gap-1.5 font-medium text-text-primary">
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
                      <div>{formatComputeLabel(db.cpuMilli, db.memoryMib)}</div>
                      <div className="text-text-faint">
                        {formatStorageMib(db.diskUsedMib)} / {formatStorageMib(db.storageMib)}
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
                    <TableCell className="font-mono text-xs text-text-muted">
                      {db.connection.host}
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
                            onClick={() => resumeMutation.mutate(db.id)}
                          >
                            <Play className="size-3.5" aria-hidden />
                            Wake
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void navigate({ to: '/databases/$databaseId', params: { databaseId: db.id } })
                          }
                        >
                          Studio
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </PageBody>

      <CreateDatabaseDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        projectId={projectId}
        policy={query.data?.policy}
        onCreated={(db) => {
          void navigate({ to: '/databases/$databaseId', params: { databaseId: db.id } })
        }}
      />
    </PageShell>
  )
}

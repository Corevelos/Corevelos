import { DatabaseNameSchema, type ManagedDatabaseDetail } from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArchiveRestore, HardDriveDownload, History } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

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
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table'
import { formatBytes } from '../../lib/format'
import { useUsageGuard } from '../../runtime/console-context'
import { useConsoleNavigate } from '../../runtime/console-link'
import {
  createDatabaseBackup,
  databaseKeys,
  restoreDatabase,
  useDatabaseBackups,
} from './api'

export function BackupsPanel({ database }: { database: ManagedDatabaseDetail }) {
  const navigate = useConsoleNavigate()
  const guardUsage = useUsageGuard()
  const queryClient = useQueryClient()
  const backupsQuery = useDatabaseBackups(database.id)
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoreBackupId, setRestoreBackupId] = useState<string>('')
  const [restorePitr, setRestorePitr] = useState<string>('')
  const [targetName, setTargetName] = useState<string>('')
  const [nameError, setNameError] = useState<string | null>(null)

  const backupMutation = useMutation({
    mutationFn: (type: 'full' | 'incr') =>
      createDatabaseBackup(database.id, { type, label: `manual-${type}` }),
    onSuccess: () => {
      toast.success('Backup completed and uploaded to object storage.')
      void queryClient.invalidateQueries({ queryKey: databaseKeys.backups(database.id) })
      void queryClient.invalidateQueries({ queryKey: databaseKeys.detail(database.id) })
    },
  })

  const restoreMutation = useMutation({
    mutationFn: () =>
      restoreDatabase(database.id, {
        targetName: targetName.trim().toLowerCase(),
        ...(restoreBackupId ? { backupId: restoreBackupId } : {}),
        ...(restorePitr.trim() ? { pointInTime: new Date(restorePitr.trim()).toISOString() } : {}),
      }),
    onSuccess: (restored) => {
      toast.success(`Restored into new database "${restored.name}".`)
      setRestoreOpen(false)
      setTargetName('')
      setRestoreBackupId('')
      setRestorePitr('')
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
      void navigate({ to: '/databases/$databaseId', params: { databaseId: restored.id } })
    },
  })

  const onRestoreSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const parsed = DatabaseNameSchema.safeParse(targetName)
    if (!parsed.success) {
      setNameError(parsed.error.issues[0]?.message ?? 'Invalid target database name')
      return
    }
    setNameError(null)
    restoreMutation.mutate()
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle className="flex items-center gap-2">
              <History className="size-4 text-tone-brand" aria-hidden />
              Backups &amp; Point-in-Time Recovery (pgBackRest / R2)
            </CardTitle>
            <CardDescription>
              Continuous WAL archiving and physical base backups stored off-host in S3-compatible object storage (Cloudflare R2 / S3 / MinIO).
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={!database.pitrEnabled || backupMutation.isPending}
              onClick={() => {
                if (!guardUsage('backup-database')) return
                backupMutation.mutate('incr')
              }}
            >
              <HardDriveDownload className="size-3.5" aria-hidden />
              Incremental backup
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!database.pitrEnabled || backupMutation.isPending}
              onClick={() => {
                if (!guardUsage('backup-database')) return
                backupMutation.mutate('full')
              }}
            >
              {backupMutation.isPending ? 'Backing up...' : 'Full backup now'}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          {backupMutation.isError ? <ErrorAlert error={backupMutation.error} /> : null}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-surface-sunken p-3 ring-1 ring-border-subtle">
            <div className="flex flex-col gap-1 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-medium text-text-primary">PITR Status</span>
                <Badge variant={database.pitrEnabled ? 'running' : 'neutral'}>
                  {database.pitrEnabled ? 'Enabled (continuous WAL)' : 'Not configured'}
                </Badge>
              </div>
              {database.pitrEnabled && database.pitrEarliestAt ? (
                <span className="text-text-muted">
                  Recovery window: <code className="font-mono">{database.pitrEarliestAt}</code> →{' '}
                  <code className="font-mono">{database.pitrLatestAt ?? 'now'}</code>
                </span>
              ) : (
                <span className="text-text-muted">
                  Configure <code className="font-mono">MANAGED_PG_BACKUP_S3_*</code> (Cloudflare R2 / S3) to enable continuous WAL archiving, PITR, and cold archival.
                </span>
              )}
            </div>

            {database.pitrEnabled ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  if (!guardUsage('create-database')) return
                  setRestoreBackupId('')
                  setRestoreOpen(true)
                }}
              >
                <ArchiveRestore className="size-3.5" aria-hidden />
                Restore to timestamp
              </Button>
            ) : null}
          </div>

          {backupsQuery.isPending ? (
            <Skeleton className="h-32 w-full" />
          ) : backupsQuery.isError ? (
            <ErrorAlert error={backupsQuery.error} />
          ) : backupsQuery.data.backups.length === 0 ? (
            <p className="py-6 text-center text-sm text-text-muted">
              No physical backups recorded yet.
            </p>
          ) : (
            <TableContainer>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Backup</TableHead>
                    <TableHead scope="col">Type</TableHead>
                    <TableHead scope="col">Status</TableHead>
                    <TableHead scope="col">Logical / Repo Size</TableHead>
                    <TableHead scope="col">Completed</TableHead>
                    <TableHead scope="col" className="text-right">
                      Restore
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {backupsQuery.data.backups.map((b) => (
                    <TableRow key={b.id}>
                      <TableCell className="font-mono text-xs text-text-primary">
                        {b.stanzaLabel ?? b.id}
                        {b.label ? <span className="ml-2 text-text-faint">({b.label})</span> : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{b.type.toUpperCase()}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            b.status === 'completed' ? 'running' : b.status === 'failed' ? 'error' : 'pausing'
                          }
                        >
                          {b.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-text-secondary">
                        {formatBytes(b.sizeBytes)} / {formatBytes(b.repoSizeBytes)}
                      </TableCell>
                      <TableCell className="text-xs text-text-muted">
                        {b.completedAt ? new Date(b.completedAt).toLocaleString() : 'In progress'}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={b.status !== 'completed'}
                          onClick={() => {
                            if (!guardUsage('create-database')) return
                            setRestoreBackupId(b.id)
                            setRestorePitr('')
                            setRestoreOpen(true)
                          }}
                        >
                          Restore
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </CardContent>
      </Card>

      <Dialog open={restoreOpen} onOpenChange={setRestoreOpen}>
        <DialogContent>
          <form onSubmit={onRestoreSubmit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Restore into a new database</DialogTitle>
              <DialogDescription>
                Restores safely into a brand-new PostgreSQL instance without modifying <strong className="text-text-primary">{database.name}</strong>.
              </DialogDescription>
            </DialogHeader>
            {restoreMutation.isError ? <ErrorAlert error={restoreMutation.error} /> : null}
            <Field id="pg-restore-target" label="Target database name" required error={nameError ?? undefined}>
              {(control) => (
                <Input
                  {...control}
                  placeholder={`${database.name}-restored`}
                  value={targetName}
                  onChange={(e) => setTargetName(e.target.value)}
                />
              )}
            </Field>
            {restoreBackupId ? (
              <div className="rounded bg-surface-sunken px-3 py-2 text-xs text-text-secondary">
                Restoring from backup <code className="font-mono text-text-primary">{restoreBackupId}</code>
              </div>
            ) : (
              <Field id="pg-restore-pitr" label="Point-in-Time UTC timestamp (RFC 3339)" required>
                {(control) => (
                  <Input
                    {...control}
                    placeholder="2026-12-13T12:00:00Z"
                    value={restorePitr}
                    onChange={(e) => setRestorePitr(e.target.value)}
                  />
                )}
              </Field>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setRestoreOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={restoreMutation.isPending}>
                {restoreMutation.isPending ? 'Restoring...' : 'Restore database'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}

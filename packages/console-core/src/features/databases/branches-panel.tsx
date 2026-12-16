import { DatabaseNameSchema, type ManagedDatabaseDetail } from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { GitBranch, Plus } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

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
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table'
import { useUsageGuard } from '../../runtime/console-context'
import { useConsoleNavigate } from '../../runtime/console-link'
import { branchDatabase, databaseKeys, useDatabases } from './api'
import { DatabaseStateBadge, formatComputeLabel } from './database-state'

export function BranchesPanel({ database }: { database: ManagedDatabaseDetail }) {
  const navigate = useConsoleNavigate()
  const guardUsage = useUsageGuard()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [branchName, setBranchName] = useState('')
  const [pointInTime, setPointInTime] = useState('')
  const [nameError, setNameError] = useState<string | null>(null)

  const allQuery = useDatabases()
  const branches = (allQuery.data?.databases ?? []).filter((d) => d.parentDatabaseId === database.id)

  const createMutation = useMutation({
    mutationFn: () =>
      branchDatabase(database.id, {
        name: name.trim().toLowerCase(),
        ...(branchName.trim() ? { branchName: branchName.trim().toLowerCase() } : {}),
        ...(pointInTime.trim() ? { pointInTime: new Date(pointInTime.trim()).toISOString() } : {}),
      }),
    onSuccess: (child) => {
      toast.success(`Branch "${child.name}" created.`)
      setOpen(false)
      setName('')
      setBranchName('')
      setPointInTime('')
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
      void navigate({ to: '/databases/$databaseId', params: { databaseId: child.id } })
    },
  })

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const parsed = DatabaseNameSchema.safeParse(name)
    if (!parsed.success) {
      setNameError(parsed.error.issues[0]?.message ?? 'Invalid branch instance name')
      return
    }
    setNameError(null)
    createMutation.mutate()
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle className="flex items-center gap-2">
              <GitBranch className="size-4 text-tone-brand" aria-hidden />
              Database Branches
            </CardTitle>
            <CardDescription>
              Clone this database in seconds with copy-on-write snapshots (CubeCoW) or branch from a point-in-time timestamp for safe preview and migration testing.
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              if (!guardUsage('branch-database')) return
              setOpen(true)
            }}
          >
            <Plus className="size-3.5" aria-hidden />
            New branch
          </Button>
        </CardHeader>
        <CardContent>
          {branches.length === 0 ? (
            <p className="py-6 text-center text-sm text-text-muted">
              No child branches yet. Create an instant branch to test schema migrations or PR previews without touching production data.
            </p>
          ) : (
            <TableContainer>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Branch</TableHead>
                    <TableHead scope="col">Status</TableHead>
                    <TableHead scope="col">Compute</TableHead>
                    <TableHead scope="col">Endpoint</TableHead>
                    <TableHead scope="col" className="text-right">
                      Studio
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {branches.map((branch) => (
                    <TableRow key={branch.id}>
                      <TableCell className="font-medium text-text-primary">
                        {branch.name}
                        {branch.branchName && branch.branchName !== branch.name ? (
                          <span className="ml-2 font-mono text-xs text-text-faint">({branch.branchName})</span>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <DatabaseStateBadge state={branch.state} />
                      </TableCell>
                      <TableCell className="text-xs text-text-secondary">
                        {formatComputeLabel(branch.cpuMilli, branch.memoryMib)}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-text-muted">
                        {branch.connection.host}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            void navigate({ to: '/databases/$databaseId', params: { databaseId: branch.id } })
                          }
                        >
                          Open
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

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <form onSubmit={onSubmit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Create branch from {database.name}</DialogTitle>
              <DialogDescription>
                Gets its own isolated credentials, hostname, and pgBackRest backup prefix so writes never affect the parent.
              </DialogDescription>
            </DialogHeader>
            {createMutation.isError ? <ErrorAlert error={createMutation.error} /> : null}
            <Field id="pg-branch-name" label="New database name" required error={nameError ?? undefined}>
              {(control) => (
                <Input
                  {...control}
                  placeholder={`${database.name}-staging`}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
            <Field id="pg-branch-label" label="Branch label (optional)">
              {(control) => (
                <Input
                  {...control}
                  placeholder="pr-42"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                />
              )}
            </Field>
            {database.pitrEnabled ? (
              <Field
                id="pg-branch-pitr"
                label="Point-in-Time UTC timestamp (optional — leave blank for instant CoW clone)"
              >
                {(control) => (
                  <Input
                    {...control}
                    placeholder="2026-12-13T12:00:00Z"
                    value={pointInTime}
                    onChange={(e) => setPointInTime(e.target.value)}
                  />
                )}
              </Field>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={createMutation.isPending}>
                {createMutation.isPending ? 'Creating branch...' : 'Create branch'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}

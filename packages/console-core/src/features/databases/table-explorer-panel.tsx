import { useMutation, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Plus, RefreshCw, Table2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent } from '../../components/ui/card'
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
import {
  databaseKeys,
  deleteTableRow,
  insertTableRow,
  useDatabaseTableDetail,
  useDatabaseTableRows,
  useDatabaseTables,
} from './api'

function formatCell(val: unknown): string {
  if (val === null || val === undefined) return 'NULL'
  if (typeof val === 'object') return JSON.stringify(val)
  return String(val)
}

export function TableExplorerPanel({ databaseId }: { databaseId: string }) {
  const queryClient = useQueryClient()
  const [schema, setSchema] = useState('public')
  const [search, setSearch] = useState('')
  const [selectedTable, setSelectedTable] = useState<string | null>(null)
  const [subView, setSubView] = useState<'data' | 'schema'>('data')
  const [offset, setOffset] = useState(0)
  const [insertOpen, setInsertOpen] = useState(false)
  const [draftValues, setDraftValues] = useState<Record<string, string>>({})
  const limit = 50

  const tablesQuery = useDatabaseTables(databaseId, schema)
  const tables = (tablesQuery.data?.tables ?? []).filter((t) =>
    search.trim() ? t.name.toLowerCase().includes(search.trim().toLowerCase()) : true,
  )
  const schemas = tablesQuery.data?.schemas ?? ['public']

  useEffect(() => {
    const first = tablesQuery.data?.tables[0]?.name ?? null
    if (!selectedTable && first) {
      setSelectedTable(first)
    } else if (selectedTable && tablesQuery.data && !tablesQuery.data.tables.some((t) => t.name === selectedTable)) {
      setSelectedTable(first)
    }
  }, [selectedTable, tablesQuery.data])

  const detailQuery = useDatabaseTableDetail(databaseId, schema, selectedTable, subView === 'schema')
  const rowsQuery = useDatabaseTableRows(
    databaseId,
    schema,
    selectedTable,
    { limit, offset },
    subView === 'data',
  )

  const insertMutation = useMutation({
    mutationFn: async () => {
      if (!selectedTable) throw new Error('No table selected')
      const values: Record<string, unknown> = {}
      for (const [k, raw] of Object.entries(draftValues)) {
        if (raw === '') continue
        values[k] = raw === 'null' ? null : raw
      }
      return insertTableRow(databaseId, selectedTable, { schema, values })
    },
    onSuccess: () => {
      toast.success('Row inserted.')
      setInsertOpen(false)
      setDraftValues({})
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (primaryKey: Record<string, unknown>) => {
      if (!selectedTable) throw new Error('No table selected')
      return deleteTableRow(databaseId, selectedTable, { schema, primaryKey })
    },
    onSuccess: () => {
      toast.success('Row deleted.')
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
    },
  })

  const activeColumns = rowsQuery.data?.columns ?? detailQuery.data?.columns ?? []
  const primaryKeyColumns = rowsQuery.data?.primaryKeyColumns ?? detailQuery.data?.primaryKeyColumns ?? []

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
      <Card className="h-fit">
        <CardContent className="flex flex-col gap-3 pt-4">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-text-secondary" htmlFor="pg-schema-select">
              Schema
            </label>
            <select
              id="pg-schema-select"
              value={schema}
              onChange={(e) => {
                setSchema(e.target.value)
                setSelectedTable(null)
                setOffset(0)
              }}
              className="rounded-md bg-surface-sunken px-2 py-1 text-xs text-text-primary ring-1 ring-border-subtle"
            >
              {schemas.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <Input
            placeholder="Filter tables..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter tables"
          />

          {tablesQuery.isPending ? (
            <Skeleton className="h-32 w-full" />
          ) : tablesQuery.isError ? (
            <ErrorAlert error={tablesQuery.error} />
          ) : tables.length === 0 ? (
            <p className="py-4 text-center text-xs text-text-muted">
              No tables in schema <code className="font-mono">{schema}</code>. Create one in the SQL Editor tab.
            </p>
          ) : (
            <div className="flex max-h-[28rem] flex-col gap-1 overflow-y-auto">
              {tables.map((t) => {
                const active = t.name === selectedTable
                return (
                  <button
                    key={`${t.schema}.${t.name}`}
                    type="button"
                    onClick={() => {
                      setSelectedTable(t.name)
                      setOffset(0)
                    }}
                    className={`flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                      active
                        ? 'bg-brand-500/14 text-text-primary ring-1 ring-brand-500/35'
                        : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 font-mono">
                      <Table2 className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                      <span className="truncate">{t.name}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-text-faint">{t.estimatedRows}</span>
                  </button>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex min-w-0 flex-col gap-3">
        {!selectedTable ? (
          <Card>
            <CardContent className="py-12 text-center text-sm text-text-muted">
              Select a table on the left to inspect rows, columns, and indexes.
            </CardContent>
          </Card>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="font-mono text-sm font-semibold text-text-primary">
                  {schema}.{selectedTable}
                </h2>
                {rowsQuery.data ? (
                  <Badge variant="neutral">{rowsQuery.data.totalRows} rows</Badge>
                ) : null}
                {detailQuery.data ? (
                  <Badge variant="outline">{formatBytes(detailQuery.data.totalBytes)}</Badge>
                ) : null}
              </div>

              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant={subView === 'data' ? 'primary' : 'ghost'}
                  onClick={() => setSubView('data')}
                >
                  Data
                </Button>
                <Button
                  size="sm"
                  variant={subView === 'schema' ? 'primary' : 'ghost'}
                  onClick={() => setSubView('schema')}
                >
                  Schema &amp; Indexes
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void rowsQuery.refetch()
                    void detailQuery.refetch()
                  }}
                >
                  <RefreshCw className="size-3.5" aria-hidden />
                  Refresh
                </Button>
                {subView === 'data' ? (
                  <Button size="sm" onClick={() => setInsertOpen(true)}>
                    <Plus className="size-3.5" aria-hidden />
                    Add row
                  </Button>
                ) : null}
              </div>
            </div>

            {deleteMutation.isError ? <ErrorAlert error={deleteMutation.error} /> : null}

            {subView === 'data' ? (
              rowsQuery.isPending ? (
                <Skeleton className="h-48 w-full" />
              ) : rowsQuery.isError ? (
                <ErrorAlert error={rowsQuery.error} />
              ) : (
                <>
                  <TableContainer className="max-h-[30rem] overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          {rowsQuery.data.columns.map((col) => (
                            <TableHead key={col.name} scope="col" className="font-mono text-xs">
                              <span className="inline-flex items-center gap-1">
                                {col.isPrimaryKey ? (
                                  <KeyRound className="size-3 text-tone-brand" aria-label="Primary key" />
                                ) : null}
                                {col.name}
                              </span>
                            </TableHead>
                          ))}
                          {primaryKeyColumns.length > 0 ? (
                            <TableHead scope="col" className="w-16 text-right text-xs">
                              Actions
                            </TableHead>
                          ) : null}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {rowsQuery.data.rows.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={rowsQuery.data.columns.length + (primaryKeyColumns.length > 0 ? 1 : 0)}
                              className="py-8 text-center text-xs text-text-muted"
                            >
                              This table has no rows yet.
                            </TableCell>
                          </TableRow>
                        ) : (
                          rowsQuery.data.rows.map((row, idx) => {
                            const pkObj = Object.fromEntries(primaryKeyColumns.map((k) => [k, row[k]]))
                            return (
                              <TableRow key={idx}>
                                {rowsQuery.data.columns.map((col) => {
                                  const v = row[col.name]
                                  return (
                                    <TableCell
                                      key={col.name}
                                      className={`max-w-[260px] truncate font-mono text-xs ${
                                        v === null || v === undefined ? 'italic text-text-faint' : 'text-text-primary'
                                      }`}
                                      title={formatCell(v)}
                                    >
                                      {formatCell(v)}
                                    </TableCell>
                                  )
                                })}
                                {primaryKeyColumns.length > 0 ? (
                                  <TableCell className="text-right">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      aria-label="Delete row"
                                      disabled={deleteMutation.isPending}
                                      onClick={() => deleteMutation.mutate(pkObj)}
                                    >
                                      <Trash2 className="size-3.5 text-state-error" aria-hidden />
                                    </Button>
                                  </TableCell>
                                ) : null}
                              </TableRow>
                            )
                          })
                        )}
                      </TableBody>
                    </Table>
                  </TableContainer>

                  <div className="flex items-center justify-between text-xs text-text-muted">
                    <span>
                      Showing {rowsQuery.data.rows.length === 0 ? 0 : offset + 1}–
                      {offset + rowsQuery.data.rows.length} of {rowsQuery.data.totalRows}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={offset === 0}
                        onClick={() => setOffset(Math.max(0, offset - limit))}
                      >
                        Previous
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={offset + limit >= rowsQuery.data.totalRows}
                        onClick={() => setOffset(offset + limit)}
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                </>
              )
            ) : detailQuery.isPending ? (
              <Skeleton className="h-48 w-full" />
            ) : detailQuery.isError ? (
              <ErrorAlert error={detailQuery.error} />
            ) : (
              <div className="flex flex-col gap-4">
                <TableContainer>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">Column</TableHead>
                        <TableHead scope="col">Type</TableHead>
                        <TableHead scope="col">Nullable</TableHead>
                        <TableHead scope="col">Default</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detailQuery.data.columns.map((col) => (
                        <TableRow key={col.name}>
                          <TableCell className="font-mono text-xs text-text-primary">
                            {col.name} {col.isPrimaryKey ? <Badge variant="brand">PK</Badge> : null}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-text-secondary">{col.dataType}</TableCell>
                          <TableCell className="text-xs text-text-muted">{col.nullable ? 'YES' : 'NO'}</TableCell>
                          <TableCell className="font-mono text-xs text-text-faint">
                            {col.defaultValue ?? '—'}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>

                {detailQuery.data.indexes.length > 0 ? (
                  <Card>
                    <CardContent className="flex flex-col gap-2 pt-4">
                      <h3 className="text-xs font-semibold text-text-secondary">Indexes</h3>
                      {detailQuery.data.indexes.map((idx) => (
                        <div key={idx.name} className="rounded bg-surface-sunken p-2">
                          <div className="mb-1 flex items-center gap-2 text-xs font-medium text-text-primary">
                            <span className="font-mono">{idx.name}</span>
                            {idx.isPrimary ? <Badge variant="brand">PRIMARY</Badge> : null}
                            {idx.isUnique && !idx.isPrimary ? <Badge variant="info">UNIQUE</Badge> : null}
                          </div>
                          <code className="block overflow-x-auto font-mono text-[11px] text-text-muted">
                            {idx.definition}
                          </code>
                        </div>
                      ))}
                    </CardContent>
                  </Card>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>

      <Dialog open={insertOpen} onOpenChange={setInsertOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Insert row into {selectedTable}</DialogTitle>
            <DialogDescription>
              Leave fields blank to use PostgreSQL defaults or sequences. Enter <code className="font-mono">null</code> for NULL.
            </DialogDescription>
          </DialogHeader>
          {insertMutation.isError ? <ErrorAlert error={insertMutation.error} /> : null}
          <div className="flex flex-col gap-3">
            {activeColumns.map((col) => (
              <Field
                key={col.name}
                id={`insert-col-${col.name}`}
                label={`${col.name} (${col.dataType})`}
              >
                {(control) => (
                  <Input
                    {...control}
                    placeholder={col.defaultValue ?? (col.nullable ? 'NULL' : '')}
                    value={draftValues[col.name] ?? ''}
                    onChange={(e) =>
                      setDraftValues((prev) => ({ ...prev, [col.name]: e.target.value }))
                    }
                  />
                )}
              </Field>
            ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setInsertOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={insertMutation.isPending}
              onClick={() => insertMutation.mutate()}
            >
              {insertMutation.isPending ? 'Inserting...' : 'Insert row'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

import type { DatabaseQueryResult } from '@corevelos/contract'
import Editor, { type OnMount } from '@monaco-editor/react'
import { useMutation } from '@tanstack/react-query'
import { Clock, Download, Play, Shield } from 'lucide-react'
import { useRef, useState } from 'react'
import { toast } from 'sonner'

import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card, CardContent } from '../../components/ui/card'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Switch } from '../../components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table'
import { MONACO_FONT_FAMILY, MONACO_THEME } from '../../lib/monaco'
import { runDatabaseQuery } from './api'

const SAMPLE_QUERIES = [
  { label: 'Version & uptime', sql: 'SELECT version(), now() - pg_postmaster_start_time() AS uptime;' },
  {
    label: 'List user tables',
    sql: "SELECT schemaname, tablename, pg_size_pretty(pg_total_relation_size(schemaname || '.' || tablename)) AS total_size\nFROM pg_tables\nWHERE schemaname NOT IN ('pg_catalog', 'information_schema')\nORDER BY 1, 2;",
  },
  {
    label: 'Active connections',
    sql: 'SELECT pid, usename, state, wait_event_type, left(query, 80) AS query\nFROM pg_stat_activity\nWHERE datname = current_database()\nORDER BY backend_start DESC;',
  },
] as const

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function downloadCsv(result: DatabaseQueryResult) {
  const headers = result.columns.map((c) => c.name)
  const escape = (v: unknown) => {
    const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
  }
  const lines = [
    headers.map(escape).join(','),
    ...result.rows.map((row) => headers.map((h) => escape(row[h])).join(',')),
  ]
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `query-result-${Date.now()}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

export function SqlEditorPanel({ databaseId }: { databaseId: string }) {
  const [sqlText, setSqlText] = useState<string>(SAMPLE_QUERIES[0].sql)
  const [readOnly, setReadOnly] = useState(false)
  const [history, setHistory] = useState<string[]>([])
  const [result, setResult] = useState<DatabaseQueryResult | null>(null)

  const runMutation = useMutation({
    mutationFn: (query: string) =>
      runDatabaseQuery(databaseId, {
        sql: query,
        readOnly,
        maxRows: 250,
        timeoutMs: 10_000,
      }),
    onSuccess: (data, query) => {
      setResult(data)
      setHistory((prev) => [query, ...prev.filter((q) => q !== query)].slice(0, 8))
    },
  })

  const runRef = useRef<() => void>(() => {})
  runRef.current = () => {
    const trimmed = sqlText.trim()
    if (!trimmed || runMutation.isPending) return
    runMutation.mutate(trimmed)
  }

  const handleEditorMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      runRef.current()
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-3 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {SAMPLE_QUERIES.map((sample) => (
                <Button
                  key={sample.label}
                  size="sm"
                  variant="ghost"
                  onClick={() => setSqlText(sample.sql)}
                >
                  {sample.label}
                </Button>
              ))}
            </div>

            <div className="flex items-center gap-3">
              <label className="flex items-center gap-2 text-xs text-text-secondary">
                <Shield className="size-3.5 text-text-muted" aria-hidden />
                Read-only
                <Switch checked={readOnly} onCheckedChange={setReadOnly} />
              </label>
              <Button
                size="sm"
                variant="primary"
                disabled={runMutation.isPending || !sqlText.trim()}
                onClick={() => runRef.current()}
              >
                <Play className="size-3.5" aria-hidden />
                {runMutation.isPending ? 'Running...' : 'Run SQL (⌘↵)'}
              </Button>
            </div>
          </div>

          <div className="h-56 overflow-hidden rounded-md ring-1 ring-border-subtle">
            <Editor
              height="100%"
              defaultLanguage="sql"
              theme={MONACO_THEME}
              value={sqlText}
              onChange={(val) => setSqlText(val ?? '')}
              onMount={handleEditorMount}
              options={{
                fontFamily: MONACO_FONT_FAMILY,
                fontSize: 13,
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                lineNumbersMinChars: 3,
                padding: { top: 10, bottom: 10 },
                automaticLayout: true,
              }}
            />
          </div>

          {history.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-text-faint">Recent:</span>
              {history.map((item, idx) => (
                <button
                  key={`${idx}-${item.slice(0, 20)}`}
                  type="button"
                  onClick={() => setSqlText(item)}
                  className="max-w-[260px] truncate rounded bg-surface-sunken px-2 py-0.5 font-mono text-[11px] text-text-secondary ring-1 ring-border-subtle hover:text-text-primary"
                >
                  {item.replace(/\s+/g, ' ')}
                </button>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {runMutation.isError ? <ErrorAlert error={runMutation.error} /> : null}

      {result ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted">
            <div className="flex items-center gap-2">
              <Badge variant="running">{result.command}</Badge>
              <span>
                {result.rowCount} row{result.rowCount === 1 ? '' : 's'}
                {result.truncated ? ' (capped at 250)' : ''}
              </span>
              <span className="inline-flex items-center gap-1">
                <Clock className="size-3" aria-hidden />
                {result.durationMs} ms
              </span>
            </div>
            {result.columns.length > 0 ? (
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard.writeText(JSON.stringify(result.rows, null, 2))
                    toast.success('Copied rows as JSON.')
                  }}
                >
                  Copy JSON
                </Button>
                <Button size="sm" variant="ghost" onClick={() => downloadCsv(result)}>
                  <Download className="size-3.5" aria-hidden />
                  Export CSV
                </Button>
              </div>
            ) : null}
          </div>

          {result.columns.length > 0 ? (
            <TableContainer className="max-h-[28rem] overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    {result.columns.map((col) => (
                      <TableHead key={col.name} scope="col" className="font-mono text-xs">
                        {col.name}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={result.columns.length} className="text-center text-xs text-text-muted">
                        Query returned 0 rows.
                      </TableCell>
                    </TableRow>
                  ) : (
                    result.rows.map((row, idx) => (
                      <TableRow key={idx}>
                        {result.columns.map((col) => {
                          const val = row[col.name]
                          const isNull = val === null || val === undefined
                          return (
                            <TableCell
                              key={col.name}
                              className={`max-w-[320px] truncate font-mono text-xs ${
                                isNull ? 'italic text-text-faint' : 'text-text-primary'
                              }`}
                              title={formatCellValue(val)}
                            >
                              {formatCellValue(val)}
                            </TableCell>
                          )
                        })}
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </TableContainer>
          ) : (
            <Card>
              <CardContent className="pt-4 text-sm text-text-secondary">
                Statement executed cleanly ({result.command}, {result.rowCount} affected).
                {result.notice ? (
                  <pre className="mt-2 rounded bg-surface-sunken p-2 font-mono text-xs text-text-muted">
                    {result.notice}
                  </pre>
                ) : null}
              </CardContent>
            </Card>
          )}
        </div>
      ) : null}
    </div>
  )
}

import { FilterSelect } from '../components/ui/filter-select'
import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { useConsoleNavigate } from '../runtime/console-link'
import { ConfirmDialog } from '../components/confirm-dialog'
import { useCoreAction as useAction } from '../lib/actions/core-use-action'
import { FolderKanban, KeyRound, Plus, ShieldCheck, Terminal } from 'lucide-react'
import { useState } from 'react'

import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { CopyButton } from '../components/ui/copy-button'
import { EmptyState, ResourceEmptyState } from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import {
  Table,
  TableContainer,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table'
import { Tooltip } from '../components/ui/tooltip'
import { CreateKeyDialog } from '../features/keys/create-key-dialog'
import { useActiveProject } from '../features/workspace/workspace-state'
import { describeError } from '../lib/api/errors'
import { useApiKeys } from '../lib/api/core-hooks'
import { formatAbsolute, formatRelative } from '../lib/format'
import type { CoreKeysSearchSchema } from '../lib/core-url-state'
import { useConsoleFeatures, useConsoleSlots } from '../runtime/console-context'

/**
 * Machine credentials: mint, inspect, revoke — and per-key metering.
 *
 * The list is deliberately one request. Each key's cost is a separate read, and
 * the request budget is shared with every other surface (the deployment allows
 * 120 requests a minute per subject), so a cost-per-row column would spend up to
 * 50 of them the moment this page opened. Per-key figures therefore load for the
 * *selected* key only — the same "list is cheap, detail pays" split the volumes
 * page makes — and `?key=` is the deep link to one key's usage, because a keyId
 * is stable in a way a sandbox id is not.
 *
 * Revoked keys stay listed with their history: revocation ends a credential, not
 * the record of what it did, and hiding the row would quietly erase attribution
 * an invoice might still be checked against.
 */

export type KeysPageSearch = ReturnType<typeof CoreKeysSearchSchema.parse> & Record<string, unknown>

export function KeysPage({ search }: { search: KeysPageSearch }) {
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const { key: selected, category, history, ...filter } = search
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null)
  const revokeKey = useAction('key.revoke', {
    onSuccess: () => setRevokingKeyId(null),
  })
  const navigate = useConsoleNavigate()
  const [createOpen, setCreateOpen] = useState(false)
  const query = useApiKeys()
  const allKeys = query.data ?? []
  const keys = allKeys.filter(key => (!category || key.category === category)
    && (history || key.managed || key.category !== 'velos-agent' || key.revokedAt === null || key.keyId === selected))

  // A key is bound to one project; show its name where we can resolve it from the
  // active workspace. A null binding is a legacy key (pre-binding); an id we can't
  // resolve (a key bound in another workspace) falls back to the raw id.
  const active = useActiveProject()
  const projectLabel = (id: string | null): string | null =>
    id === null ? null : (active.projects.find((project) => project.id === id)?.name ?? id)

  const select = (keyId: string | undefined) =>
    void navigate({ search: (previous) => ({ ...previous, key: keyId }), replace: true })

  const setFilter = (patch: Record<string, string | undefined>) =>
    void navigate({ search: (previous) => ({ ...previous, ...patch }), replace: true })

  const selectedRecord = allKeys.find((key) => key.keyId === selected)

  return (
    // Keep scrolling on a bounded region, with normal block flow inside it.
    // A shrinkable, overflow-hidden table wrapper in a full-height flex column
    // clips long lists before they can contribute to the parent's scroll height.
    <PageShell>
      <PageHeader>
        <div>
          <h1>API keys</h1>
          <p className="max-w-[70ch]">
            {features.billing
              ? 'Application keys and managed Velos Agent identities, with usage tracked by project and credential.'
              : 'Application API keys scoped to a project, with optional automatic expiration.'}
          </p>
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-text-faint">
            {query.isPending
              ? 'Loading...'
              : `${keys.length} key${keys.length === 1 ? '' : 's'}`}
          </span>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-3.5" aria-hidden />
            New key
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="API keys content">
        <div className="flex flex-wrap items-end gap-4">
          <FilterSelect label="Category" value={category}
            options={[{ value: 'general', label: 'General' }, { value: 'velos-agent', label: 'Velos Agent' }]}
            onChange={value => setFilter({ category: value })} />
          <label className="flex items-center gap-2 text-xs text-text-muted">
            <input type="checkbox" checked={history}
              onChange={event => void navigate({ search: previous => ({ ...previous, history: event.target.checked }), replace: true })} />
            Show retired conversation keys
          </label>
        </div>
        {query.isError ? (
          <Alert variant="danger" title={describeError(query.error).title}>
            {describeError(query.error).hint}
          </Alert>
        ) : null}

        {selectedRecord === undefined || !slots.keyDetailPanel ? null : (
          slots.keyDetailPanel({
            keyId: selectedRecord.keyId,
            filter: filter as Record<string, string | undefined>,
            onFilterChange: setFilter,
            onClose: () => select(undefined),
          })
        )}

        {query.isPending ? (
          <Skeleton className="h-32 w-full" />
        ) : query.isError && query.data === undefined ? null : keys.length === 0 ? (
          allKeys.length > 0 && category ? (
            <EmptyState
              className="rounded-lg border border-border-subtle bg-secondary-bg"
              icon={KeyRound}
              title="No matching API keys"
              description="No keys match the selected category filter."
              action={
                <Button variant="ghost" size="sm" onClick={() => setFilter({ category: undefined })}>
                  Clear filter
                </Button>
              }
            />
          ) : (
            <ResourceEmptyState
              icon={KeyRound}
              title="No API keys yet"
              description="Authenticate SDKs, CI pipelines, and agents without a browser session."
              action={
                <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                  <Plus className="size-3.5" aria-hidden />
                  New key
                </Button>
              }
              highlights={[
                {
                  icon: FolderKanban,
                  title: 'Project-scoped access',
                  description: 'Bind each credential to a specific project with optional expiration.',
                },
                {
                  icon: Terminal,
                  title: 'REST, SDK & MCP ready',
                  description: 'Works with the CLI, TypeScript and Python SDKs, and MCP clients.',
                },
                {
                  icon: ShieldCheck,
                  title: 'Instant revocation',
                  description: 'Revoke compromised keys immediately while preserving usage attribution.',
                },
              ]}
            />
          )
        ) : (
          <TableContainer aria-label="API keys list">
            <Table aria-label="API keys" className="min-w-[56rem] table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead>Key</TableHead>
                  <TableHead className="w-32">Category</TableHead>
                  <TableHead className="w-40">Project</TableHead>
                  <TableHead className="w-44">Created</TableHead>
                  <TableHead className="w-44">Last used</TableHead>
                  <TableHead className="w-28">Status</TableHead>
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.map((key) => {
                  const lastUsed = formatRelative(key.lastUsedAt ?? undefined)
                  return (
                    <TableRow
                      key={key.keyId}
                      className={key.keyId === selected ? 'bg-surface-selected' : undefined}
                    >
                      <TableCell>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate font-medium text-text-primary" title={key.name}>{key.name}</span>
                          <CopyButton className="shrink-0" value={key.keyId} label="key ID" />
                        </div>
                        <p className="pt-0.5 font-mono text-xs text-text-faint">
                          {key.keyId}
                        </p>
                      </TableCell>

                      <TableCell className="text-text-muted">
                        {key.category === 'velos-agent' ? 'Velos Agent' : 'General'}
                        {key.managed ? <span className="block text-xs text-text-faint">Managed identity</span> : null}
                      </TableCell>
                      <TableCell className="text-text-muted">
                        {key.projectId === null ? <span className="text-text-faint">—</span> : <span className="block truncate" title={projectLabel(key.projectId) ?? key.projectId}>{projectLabel(key.projectId)}</span>}
                      </TableCell>

                      <TableCell className="text-text-muted">
                        {formatAbsolute(key.createdAt)}
                      </TableCell>

                      <TableCell className="text-text-muted">
                        {lastUsed === null ? (
                          <span className="text-text-faint">never</span>
                        ) : (
                          lastUsed
                        )}
                      </TableCell>

                      <TableCell>
                        {key.revokedAt === null ? (
                          <Badge variant="running" size="sm">
                            Active
                          </Badge>
                        ) : (
                          <Tooltip
                            content={`Revoked ${formatAbsolute(key.revokedAt ?? undefined)}. Usage it recorded is still attributed to it.`}
                          >
                            <Badge variant="neutral" size="sm">
                              Revoked
                            </Badge>
                          </Tooltip>
                        )}
                      </TableCell>

                      <TableCell>
                        {slots.keyDetailPanel ? (
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => select(key.keyId === selected ? undefined : key.keyId)}
                          >
                            {key.keyId === selected ? 'Hide' : 'Usage'}
                          </Button>
                        ) : key.revokedAt === null && !key.managed ? (
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => setRevokingKeyId(key.keyId)}
                          >
                            Revoke
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </PageBody>

      <CreateKeyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(created) => {
          if (slots.keyDetailPanel) select(created.keyId)
        }}
      />
      <ConfirmDialog
        open={revokingKeyId !== null}
        onOpenChange={(open) => { if (!open) setRevokingKeyId(null) }}
        title="Revoke API key?"
        description="Any script, SDK, or MCP client presenting this key will immediately receive 401 Unauthorized. This cannot be undone."
        confirmLabel="Revoke key"
        destructive
        busy={revokeKey.isPending}
        onConfirm={() => {
          if (revokingKeyId) revokeKey.mutate({ keyId: revokingKeyId })
        }}
      />
    </PageShell>
  )
}

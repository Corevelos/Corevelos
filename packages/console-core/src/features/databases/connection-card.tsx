import type { DatabaseConnectionInfo } from '@corevelos/contract'
import { Eye, EyeOff, KeyRound, Lock, RefreshCw, ShieldCheck } from 'lucide-react'
import { useMemo, useState } from 'react'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { SegmentedControl } from '../sandboxes/create-vm/form-primitives'
import {
  CONNECTION_SNIPPET_TABS,
  buildConnectionSnippets,
  type ConnectionSnippetTab,
} from './database-creation'

export interface ConnectionCardProps {
  connection: DatabaseConnectionInfo
  poolingEnabled: boolean
  publicAccess: boolean
  /** True when the plaintext password is currently populated in `connection`. */
  revealed: boolean
  revealPending?: boolean
  revealError?: unknown
  onToggleReveal?: () => void
  rotatePending?: boolean
  rotateError?: unknown
  onRotatePassword?: () => void
  /** Highlight banner shown immediately after creation when plaintext password is visible once. */
  justCreated?: boolean
}

/**
 * Unified PostgreSQL connection & framework snippet card shared by the
 * post-creation Ready screen and Database Studio Overview.
 */
export function ConnectionCard({
  connection,
  poolingEnabled,
  publicAccess,
  revealed,
  revealPending,
  revealError,
  onToggleReveal,
  rotatePending,
  rotateError,
  onRotatePassword,
  justCreated,
}: ConnectionCardProps) {
  const [mode, setMode] = useState<'pooled' | 'direct'>(poolingEnabled ? 'pooled' : 'direct')
  const [tab, setTab] = useState<ConnectionSnippetTab>('uri')
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false)

  const effectivePooled = poolingEnabled && mode === 'pooled'
  const snippets = useMemo(
    () => buildConnectionSnippets(connection, { pooled: effectivePooled }),
    [connection, effectivePooled],
  )
  const activeHost = effectivePooled ? connection.poolerHost : connection.host

  return (
    <section
      aria-label="Connect to PostgreSQL"
      className="overflow-hidden rounded-xl border border-border-default bg-surface-base"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle px-5 py-4 sm:px-6">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <KeyRound className="size-4 shrink-0 text-tone-brand" aria-hidden />
            <h2 className="text-sm font-semibold tracking-tight text-text-primary">
              Connect to PostgreSQL
            </h2>
            <Badge variant={publicAccess ? 'outline' : 'neutral'}>
              {publicAccess ? (
                <>
                  <ShieldCheck className="size-3 text-state-running" aria-hidden />
                  TLS 1.3 required
                </>
              ) : (
                <>
                  <Lock className="size-3" aria-hidden />
                  Private only
                </>
              )}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
            {effectivePooled
              ? 'Transaction-pooled via PgBouncer — ideal for web apps, serverless functions, and high concurrency.'
              : 'Direct connection to PostgreSQL 17 — ideal for schema migrations, psql, and long-lived sessions.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {poolingEnabled ? (
            <SegmentedControl
              label="Connection mode"
              value={mode}
              options={[
                { value: 'pooled', label: 'Pooled' },
                { value: 'direct', label: 'Direct' },
              ]}
              onChange={setMode}
            />
          ) : (
            <Badge variant="outline">Direct</Badge>
          )}

          {onToggleReveal ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={revealPending}
              onClick={onToggleReveal}
            >
              {revealed ? (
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
          ) : null}

          {onRotatePassword ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={rotatePending}
              onClick={() => setConfirmRotateOpen(true)}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              Rotate
            </Button>
          ) : null}
        </div>
      </div>

      <div className="space-y-4 px-5 py-4 sm:px-6">
        {justCreated ? (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-lg bg-state-running/10 px-3.5 py-2.5 text-xs leading-relaxed text-text-secondary ring-1 ring-state-running/25 ring-inset"
          >
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-state-running" aria-hidden />
            <span>
              Your admin password is visible below so you can copy it straight into your app. You can reveal or rotate it anytime from the Overview tab.
            </span>
          </div>
        ) : null}

        {revealError ? <ErrorAlert error={revealError} /> : null}
        {rotateError ? <ErrorAlert error={rotateError} /> : null}

        <Tabs value={tab} onValueChange={(next) => setTab(next as ConnectionSnippetTab)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="overflow-x-auto">
              <TabsList aria-label="Connection format">
                {CONNECTION_SNIPPET_TABS.map((item) => (
                  <TabsTrigger key={item.id} value={item.id}>
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            <CopyButton
              value={snippets[tab]}
              label={`${CONNECTION_SNIPPET_TABS.find((t) => t.id === tab)?.label ?? 'connection'} snippet`}
              size="sm"
              variant="outline"
            >
              <span>Copy</span>
            </CopyButton>
          </div>

          {CONNECTION_SNIPPET_TABS.map((item) => (
            <TabsContent key={item.id} value={item.id} className="mt-2.5">
              <pre
                role="region"
                aria-label={`${item.label} connection snippet`}
                tabIndex={0}
                className="overflow-x-auto rounded-lg bg-surface-sunken px-3.5 py-3 font-mono text-xs leading-relaxed text-text-primary ring-1 ring-border-subtle ring-inset"
              >
                <code>{snippets[item.id]}</code>
              </pre>
            </TabsContent>
          ))}
        </Tabs>

        {/* Compact connection parameters grid */}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg bg-surface-sunken/60 px-3.5 py-3 text-xs ring-1 ring-border-subtle ring-inset sm:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-text-muted">Host</dt>
            <dd className="mt-0.5 truncate font-mono text-text-primary" title={activeHost}>
              {activeHost}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">Port</dt>
            <dd className="mt-0.5 font-mono tabular-nums text-text-primary">{connection.port}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-text-muted">Database</dt>
            <dd className="mt-0.5 truncate font-mono text-text-primary">{connection.database}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-text-muted">Role</dt>
            <dd className="mt-0.5 truncate font-mono text-text-primary">{connection.username}</dd>
          </div>
        </dl>
      </div>

      {onRotatePassword ? (
        <ConfirmDialog
          open={confirmRotateOpen}
          onOpenChange={setConfirmRotateOpen}
          title="Rotate database password?"
          description="Generates a new admin password and reloads PgBouncer immediately. Existing apps using the previous password will need to update DATABASE_URL."
          confirmLabel="Rotate password"
          destructive
          busy={rotatePending}
          onConfirm={() => {
            onRotatePassword()
            setConfirmRotateOpen(false)
          }}
        />
      ) : null}
    </section>
  )
}

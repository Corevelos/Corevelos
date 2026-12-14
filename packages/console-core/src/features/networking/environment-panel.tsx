import {
  HostedEnvironmentSchema,
  HostedEnvironmentRevisionsSchema,
  HostedReleaseSchema,
  HostedEnvNameSchema,
  HostedEnvironmentRotationResultSchema,
  type HostedEnvironment,
  type HostedEnvironmentPatch,
  type HostedService,
} from '@corevelos/contract'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Lock, Plus, Upload } from 'lucide-react'
import { useState } from 'react'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { EmptyState } from '../../components/ui/empty-state'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import { apiRequest, apiRequestVoid } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { formatAbsolute, formatRelative } from '../../lib/format'
import { hostingKeys, hostingPath } from './api'
import { QuietStatus } from './status-dot'
import { networkSelectClass } from './service-dialogs'

type Entry = HostedEnvironment['entries'][number]
type Editor = { mode: 'entry'; entry?: Entry } | { mode: 'import' }

export function EnvironmentPanel({ service }: { service: HostedService }) {
  const client = useQueryClient()
  const user = useConsoleSessionStore((state) => state.userId ?? undefined)
  const organization = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role ?? undefined)
  const root = `${hostingPath}/${service.id}`
  const path = `${root}/environment`
  const key = ['hosting-environment', service.projectId, service.id, user, organization, role]
  const [editor, setEditor] = useState<Editor>()
  const [history, setHistory] = useState(false)
  const [revoke, setRevoke] = useState<{ id: string; older?: boolean }>()
  const [remove, setRemove] = useState<string>()
  const environment = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiRequest(HostedEnvironmentSchema, { path, signal }),
    refetchInterval: 5000,
  })
  const revisions = useQuery({
    queryKey: [...key, 'history'],
    enabled: history,
    queryFn: ({ signal }) => apiRequest(HostedEnvironmentRevisionsSchema, { path: `${path}/revisions`, signal }),
  })
  const data = environment.data
  const changed = () => {
    void client.invalidateQueries({ queryKey: key })
    void client.invalidateQueries({ queryKey: ['hosting-releases', service.projectId, service.id] })
    void client.invalidateQueries({ queryKey: hostingKeys.all })
  }
  const unset = useMutation({
    mutationFn: (name: string) =>
      apiRequest(HostedEnvironmentSchema, {
        path,
        method: 'PATCH',
        body: { baseRevision: data?.draftRevision ?? null, changes: [{ op: 'remove', name }] },
      }),
    onSuccess: (updated) => {
      client.setQueryData(key, updated)
      setRemove(undefined)
      changed()
    },
  })
  const revokeMutation = useMutation({
    mutationFn: async (revision: { id: string; older?: boolean }) => {
      if (revision.older)
        return apiRequest(HostedEnvironmentRotationResultSchema, {
          path: `${path}/revisions/revoke-older`,
          method: 'POST',
          body: { keepRevision: revision.id },
        })
      await apiRequestVoid({ path: `${path}/revisions/${revision.id}`, method: 'DELETE' })
    },
    onSuccess: () => {
      setRevoke(undefined)
      changed()
    },
  })
  const deploy = useMutation({
    mutationFn: ({ activeReleaseId, requestId }: { activeReleaseId: string; requestId: string }) =>
      apiRequest(HostedReleaseSchema, {
        path: `${root}/releases/${activeReleaseId}/rollback`,
        method: 'POST',
        body: { requestId, useCurrentEnvironment: true },
      }),
    onSuccess: changed,
  })
  const latestDeploy = useQuery({
    queryKey: [...key, 'deployment', deploy.data?.id],
    enabled: !!deploy.data?.id,
    queryFn: ({ signal }) =>
      apiRequest(HostedReleaseSchema, { path: `${root}/releases/${deploy.data!.id}`, signal }),
    refetchInterval: (query) =>
      !query.state.data || ['queued', 'deploying'].includes(query.state.data.status) ? 3000 : false,
  })
  const staged = !!data?.draftRevision && data.draftRevision !== data.activeRevision
  const launched = latestDeploy.data ?? deploy.data
  const queued =
    launched?.environmentRevision === data?.draftRevision &&
    !!launched &&
    ['queued', 'deploying'].includes(launched.status)

  return (
    <div className="space-y-4">
      {staged && !data?.latestRevoked ? (
        <Alert variant="info" title={queued ? 'Environment deployment queued' : 'Unpublished draft changes'}>
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span>
              {queued
                ? 'A deployment with the updated environment revision is currently starting.'
                : 'Changes are saved to your draft and take effect on the next deployment.'}
            </span>
            {data?.activeReleaseId ? (
              <Button
                size="xs"
                variant="primary"
                disabled={queued || deploy.isPending}
                loading={deploy.isPending}
                onClick={() =>
                  deploy.mutate({
                    activeReleaseId: data.activeReleaseId!,
                    requestId:
                      deploy.isError && deploy.variables?.activeReleaseId === data.activeReleaseId
                        ? deploy.variables.requestId
                        : crypto.randomUUID(),
                  })
                }
              >
                Deploy changes
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}

      <section className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h3 className="text-sm font-medium text-text-primary">Environment variables</h3>
              {data?.latestRevoked ? (
                <QuietStatus tone="outline">Draft revoked</QuietStatus>
              ) : staged ? (
                <QuietStatus tone="brand">Staged changes</QuietStatus>
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-text-muted">
              Encrypted secrets and configuration variables injected into running containers.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => setHistory(!history)} aria-expanded={history}>
              {history ? 'Hide revisions' : 'Revisions'}
            </Button>
            {data?.canManage ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => setEditor({ mode: 'import' })}>
                  <Upload className="size-3.5" aria-hidden /> Import .env
                </Button>
                <Button size="sm" variant="primary" onClick={() => setEditor({ mode: 'entry' })}>
                  <Plus className="size-3.5" aria-hidden /> Add variable
                </Button>
              </>
            ) : null}
          </div>
        </div>

        <div>
          {environment.error || deploy.error || (launched?.status === 'failed' && launched.environmentRevision === data?.draftRevision) ? (
            <div className="space-y-2 border-b border-border-subtle p-4">
              {environment.error ? <Alert variant="danger">{describeError(environment.error).title}</Alert> : null}
              {deploy.error ? <Alert variant="danger">{describeError(deploy.error).title}</Alert> : null}
              {launched?.status === 'failed' && launched.environmentRevision === data?.draftRevision ? (
                <Alert variant="danger">{launched.failure ?? 'The environment deployment failed.'}</Alert>
              ) : null}
            </div>
          ) : null}

          {environment.isPending ? (
            <div className="space-y-2 p-4" aria-label="Loading environment variables">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : data?.entries.length === 0 ? (
            <div className="p-4">
              <EmptyState
                icon={KeyRound}
                title="No environment variables"
                description="Add variables individually or import a .env file into the draft."
                action={
                  data.canManage ? (
                    <Button size="sm" variant="secondary" onClick={() => setEditor({ mode: 'entry' })}>
                      <Plus className="size-3.5" aria-hidden /> Add variable
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : data?.entries.length ? (
            <ul className="divide-y divide-border-subtle">
              {data.entries.map((entry) => (
                <li key={entry.name} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-xs">
                  <code className="min-w-40 break-all font-medium text-text-primary">{entry.name}</code>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {entry.kind === 'secret' ? (
                      <span className="inline-flex items-center gap-1.5 text-text-muted">
                        <Lock className="size-3" aria-hidden /> Sealed secret
                      </span>
                    ) : (
                      <span className="whitespace-pre-wrap break-all font-mono text-text-muted">
                        {entry.value || 'Empty value'}
                      </span>
                    )}
                  </div>
                  {data.canManage ? (
                    <div className="flex items-center gap-1">
                      <Button size="xs" variant="ghost" onClick={() => setEditor({ mode: 'entry', entry })}>
                        {entry.kind === 'secret' ? 'Replace' : 'Edit'}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          unset.reset()
                          setRemove(entry.name)
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </section>

      {history ? (
        <section className="overflow-hidden rounded-lg border border-border-default bg-secondary-bg">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-2.5">
            <div>
              <h3 className="text-sm font-medium text-text-primary">Revision history</h3>
              <p className="mt-0.5 text-xs text-text-muted">Immutable snapshots of previous variable revisions.</p>
            </div>
            {data?.canManage &&
            data.draftRevision &&
            data.draftRevision === data.activeRevision &&
            !data.latestRevoked &&
            (revisions.data?.nextCursor ||
              revisions.data?.revisions.some(
                (revision) => revision.id !== data.draftRevision && !revision.revokedAt,
              )) ? (
              <Button
                size="xs"
                variant="secondary"
                onClick={() => {
                  revokeMutation.reset()
                  setRevoke({ id: data.draftRevision!, older: true })
                }}
              >
                Revoke older revisions
              </Button>
            ) : null}
          </div>
          <div>
            {revisions.error ? (
              <div className="border-b border-border-subtle p-4">
                <Alert variant="danger">{describeError(revisions.error).title}</Alert>
              </div>
            ) : null}
            {revisions.isPending ? (
              <div className="space-y-2 p-4" aria-label="Loading revision history">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
              </div>
            ) : revisions.data?.revisions.length === 0 ? (
              <p className="px-4 py-3 text-xs text-text-muted">No revisions recorded yet.</p>
            ) : revisions.data?.revisions.length ? (
              <ul className="divide-y divide-border-subtle">
                {revisions.data.revisions.map((revision) => (
                  <li key={revision.id} className="flex flex-wrap items-center gap-2.5 px-4 py-2.5 text-xs text-text-muted">
                    <time
                      dateTime={revision.createdAt}
                      title={formatAbsolute(revision.createdAt)}
                      className="text-text-secondary"
                    >
                      {formatRelative(revision.createdAt) ?? formatAbsolute(revision.createdAt)}
                    </time>
                    {revision.id === data?.activeRevision ? (
                      <QuietStatus tone="running">Active</QuietStatus>
                    ) : null}
                    {revision.id === data?.draftRevision ? (
                      <QuietStatus tone="outline">Draft</QuietStatus>
                    ) : null}
                    {revision.revokedAt ? (
                      <span className="ml-auto text-text-faint">Revoked</span>
                    ) : data?.canManage ? (
                      <Button
                        className="ml-auto"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          revokeMutation.reset()
                          setRevoke({ id: revision.id })
                        }}
                      >
                        Revoke
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </section>
      ) : null}

      {editor && data ? (
        <EnvironmentEditor
          editor={editor}
          baseRevision={data.draftRevision}
          path={path}
          onClose={() => setEditor(undefined)}
          onSaved={(updated) => {
            client.setQueryData(key, updated)
            setEditor(undefined)
            changed()
          }}
        />
      ) : null}
      {revoke || remove ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !revokeMutation.isPending && !unset.isPending) {
              setRevoke(undefined)
              setRemove(undefined)
            }
          }}
        >
          <DialogContent showClose={!revokeMutation.isPending && !unset.isPending}>
            <DialogHeader>
              <DialogTitle>
                {revoke
                  ? revoke.older
                    ? 'Revoke all older revisions?'
                    : 'Revoke environment revision?'
                  : `Remove ${remove}?`}
              </DialogTitle>
              <DialogDescription>
                {revoke?.older
                  ? 'Older sealed values will be erased. To roll back to an earlier app version, use the current environment draft.'
                  : revoke
                    ? 'Revocation cancels pending deployments using this revision and blocks future reuse. Running processes keep their current values until replaced. Rotate exposed credentials at their provider.'
                    : 'This removes the variable from the draft. Deploy the draft to apply the change.'}
              </DialogDescription>
            </DialogHeader>
            {revokeMutation.error || unset.error ? (
              <Alert variant="danger">{describeError(revoke ? revokeMutation.error : unset.error).title}</Alert>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={revokeMutation.isPending || unset.isPending}
                onClick={() => {
                  setRevoke(undefined)
                  setRemove(undefined)
                }}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                loading={revokeMutation.isPending || unset.isPending}
                onClick={() => (revoke ? revokeMutation.mutate(revoke) : unset.mutate(remove!))}
              >
                {revoke ? (revoke.older ? 'Revoke older revisions' : 'Revoke revision') : 'Remove from draft'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  )
}

function EnvironmentEditor({
  editor,
  baseRevision,
  path,
  onClose,
  onSaved,
}: {
  editor: Editor
  baseRevision: string | null
  path: string
  onClose: () => void
  onSaved: (data: HostedEnvironment) => void
}) {
  const entry = editor.mode === 'entry' ? editor.entry : undefined
  const [base] = useState(baseRevision)
  const [name, setName] = useState(entry?.name ?? '')
  const [kind, setKind] = useState<Entry['kind']>(entry?.kind ?? 'secret')
  const [value, setValue] = useState(entry?.kind === 'variable' ? entry.value : '')
  const [multiline, setMultiline] = useState(entry?.kind === 'variable' && entry.value.includes('\n'))
  const [invalid, setInvalid] = useState('')
  const save = useMutation({
    gcTime: 0,
    mutationFn: (body: HostedEnvironmentPatch | { baseRevision: string | null; kind: Entry['kind']; dotenv: string }) =>
      apiRequest(HostedEnvironmentSchema, {
        path: 'dotenv' in body ? `${path}/import` : path,
        method: 'dotenv' in body ? 'POST' : 'PATCH',
        body,
      }),
    onSuccess: (updated) => {
      setValue('')
      onSaved(updated)
    },
  })
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !save.isPending) onClose() }}>
      <DialogContent showClose={!save.isPending}>
        <DialogHeader>
          <DialogTitle>
            {editor.mode === 'import'
              ? 'Import an .env file'
              : entry
                ? `Update ${entry.name}`
                : 'Add an environment variable'}
          </DialogTitle>
          <DialogDescription>
            Changes save to the draft. Sealed values are never shown here after saving.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (save.isPending) return
            if (editor.mode === 'import') {
              save.mutate({ baseRevision: base, kind, dotenv: value })
              return
            }
            const key = HostedEnvNameSchema.safeParse(name.trim())
            if (!key.success) {
              setInvalid(key.error.issues[0]?.message ?? 'Enter a valid variable name.')
              return
            }
            setInvalid('')
            save.mutate({ baseRevision: base, changes: [{ op: 'set', name: key.data, kind, value }] })
          }}
        >
          {editor.mode === 'entry' ? (
            <Field label="Name" required>
              {(control) => (
                <Input
                  {...control}
                  readOnly={!!entry}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="DATABASE_URL"
                  maxLength={128}
                />
              )}
            </Field>
          ) : null}
          <Field label="Visibility">
            {(control) => (
              <select
                {...control}
                className={networkSelectClass}
                value={kind}
                onChange={(event) => setKind(event.target.value === 'variable' ? 'variable' : 'secret')}
              >
                <option value="secret">Sealed secret</option>
                <option value="variable">Visible variable</option>
              </select>
            )}
          </Field>
          {editor.mode === 'entry' ? (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
              <Switch
                checked={multiline}
                onCheckedChange={setMultiline}
                aria-label="Multiline value"
              />
              <span>Multiline value</span>
            </label>
          ) : null}
          {editor.mode === 'import' || multiline ? (
            <Field label={editor.mode === 'import' ? '.env contents' : 'Multiline value'}>
              {(control) => (
                <Textarea
                  {...control}
                  rows={6}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={editor.mode === 'import' ? 65_536 : 16_384}
                  className="font-mono text-xs leading-relaxed"
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                />
              )}
            </Field>
          ) : (
            <Field label={entry?.kind === 'secret' ? 'Replacement value' : 'Value'}>
              {(control) => (
                <Input
                  {...control}
                  type={kind === 'secret' ? 'password' : 'text'}
                  autoComplete="new-password"
                  spellCheck={false}
                  maxLength={16_384}
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                />
              )}
            </Field>
          )}
          {invalid || save.error ? (
            <Alert variant="danger">{invalid || describeError(save.error).title}</Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={save.isPending}>
              Save to draft
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

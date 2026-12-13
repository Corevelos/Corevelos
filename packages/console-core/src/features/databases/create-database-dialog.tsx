import {
  CURATED_POSTGRES_EXTENSIONS,
  DatabaseNameSchema,
  type DatabasePolicySummary,
  type ManagedDatabaseDetail,
} from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, Database, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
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
import { Switch } from '../../components/ui/switch'
import { createDatabase, databaseKeys } from './api'

const COMPUTE_PRESETS = [
  { id: 'starter', label: 'Starter', cpuMilli: 1000, memoryMib: 2048, storageMib: 4096, hint: '1 vCPU · 2 GiB · Default & Trial' },
  { id: 'small', label: 'Small', cpuMilli: 2000, memoryMib: 4096, storageMib: 10240, hint: '2 vCPU · 4 GiB · Production' },
  { id: 'medium', label: 'Medium', cpuMilli: 4000, memoryMib: 8192, storageMib: 20480, hint: '4 vCPU · 8 GiB · High Load' },
  { id: 'large', label: 'Large', cpuMilli: 8000, memoryMib: 16384, storageMib: 20480, hint: '8 vCPU · 16 GiB · Analytics' },
  { id: 'scale', label: 'Scale', cpuMilli: 16000, memoryMib: 32768, storageMib: 20480, hint: '16 vCPU · 32 GiB · Peak Throughput' },
] as const

const QUICK_EXTENSIONS = ['vector', 'postgis', 'pg_trgm', 'pgcrypto', 'uuid-ossp', 'pg_cron', 'citext'] as const

export function CreateDatabaseDialog({
  open,
  onOpenChange,
  projectId,
  policy,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId?: string | null
  policy?: DatabasePolicySummary | null
  onCreated?: (db: ManagedDatabaseDetail) => void
}) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [databaseName, setDatabaseName] = useState('app')
  const [presetId, setPresetId] = useState<string>('starter')
  const [storageMib, setStorageMib] = useState(4096)
  const [autoPause, setAutoPause] = useState(true)
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(policy?.defaultIdlePauseSeconds ?? 300)
  const [coldArchiveSeconds, setColdArchiveSeconds] = useState(policy?.defaultColdArchiveSeconds ?? 1800)
  const [publicAccess, setPublicAccess] = useState(policy ? policy.allowPublicEndpoint : true)
  const [poolingEnabled, setPoolingEnabled] = useState(true)
  const [selectedExtensions, setSelectedExtensions] = useState<string[]>(['pg_stat_statements'])
  const [nameError, setNameError] = useState<string | null>(null)
  const [createdDb, setCreatedDb] = useState<ManagedDatabaseDetail | null>(null)

  const selectedPreset = COMPUTE_PRESETS.find((p) => p.id === presetId) ?? COMPUTE_PRESETS[0]

  const mutation = useMutation({
    mutationFn: () =>
      createDatabase({
        name: name.trim().toLowerCase(),
        ...(projectId ? { projectId } : {}),
        version: '17',
        databaseName: databaseName.trim() || 'app',
        cpuMilli: selectedPreset.cpuMilli,
        memoryMib: selectedPreset.memoryMib,
        storageMib,
        autoPause,
        idleTimeoutSeconds,
        coldArchiveAfterPauseSeconds: coldArchiveSeconds,
        publicAccess,
        poolingEnabled,
        extensions: selectedExtensions,
      }),
    onSuccess: (db) => {
      setCreatedDb(db)
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
      toast.success(`PostgreSQL 17 database "${db.name}" is ready.`)
      onCreated?.(db)
    },
  })

  const resetAndClose = () => {
    setCreatedDb(null)
    setName('')
    setDatabaseName('app')
    setNameError(null)
    mutation.reset()
    onOpenChange(false)
  }

  const toggleExt = (ext: string) => {
    setSelectedExtensions((prev) =>
      prev.includes(ext) ? prev.filter((e) => e !== ext) : [...prev, ext],
    )
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const check = DatabaseNameSchema.safeParse(name)
    if (!check.success) {
      setNameError(check.error.issues[0]?.message ?? 'Invalid database name')
      return
    }
    setNameError(null)
    mutation.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : resetAndClose())}>
      <DialogContent className="max-w-xl">
        {createdDb ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <ShieldCheck className="size-5 text-state-running" aria-hidden />
                Database created
              </DialogTitle>
              <DialogDescription>
                Copy your connection string now. You can reveal or rotate credentials anytime from the Overview tab.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-3 rounded-md bg-surface-sunken p-3 ring-1 ring-border-subtle">
              <div>
                <div className="mb-1 flex items-center justify-between text-xs font-medium text-text-secondary">
                  <span>Pooled URI (PgBouncer — recommended for apps)</span>
                  <CopyButton
                    value={createdDb.connection.poolerUri ?? createdDb.connection.poolerUriMasked}
                    label="Copy pooled URI"
                  />
                </div>
                <code className="block overflow-x-auto rounded bg-surface-base px-2.5 py-2 font-mono text-xs text-text-primary">
                  {createdDb.connection.poolerUri ?? createdDb.connection.poolerUriMasked}
                </code>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-xs font-medium text-text-secondary">
                  <span>Direct URI (migrations &amp; psql)</span>
                  <CopyButton
                    value={createdDb.connection.directUri ?? createdDb.connection.directUriMasked}
                    label="Copy direct URI"
                  />
                </div>
                <code className="block overflow-x-auto rounded bg-surface-base px-2.5 py-2 font-mono text-xs text-text-primary">
                  {createdDb.connection.directUri ?? createdDb.connection.directUriMasked}
                </code>
              </div>
            </div>

            <DialogFooter>
              <Button variant="primary" onClick={resetAndClose}>
                Open Database Studio
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Database className="size-4 text-tone-brand" aria-hidden />
                New Managed PostgreSQL 17
              </DialogTitle>
              <DialogDescription>
                Dedicated KVM MicroVM with local NVMe ACID storage, PgBouncer pooling, auto-pause, and R2/S3 backups.
              </DialogDescription>
            </DialogHeader>

            {mutation.isError ? <ErrorAlert error={mutation.error} /> : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field id="pg-create-name" label="Instance name" required error={nameError ?? undefined}>
                {(control) => (
                  <Input
                    {...control}
                    placeholder="prod-app-db"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoFocus
                  />
                )}
              </Field>
              <Field id="pg-create-dbname" label="Initial database">
                {(control) => (
                  <Input
                    {...control}
                    placeholder="app"
                    value={databaseName}
                    onChange={(e) => setDatabaseName(e.target.value)}
                  />
                )}
              </Field>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-text-secondary">Compute size</span>
              <div className="grid grid-cols-2 gap-2">
                {COMPUTE_PRESETS.map((preset) => {
                  const disabled =
                    policy !== null &&
                    policy !== undefined &&
                    (preset.cpuMilli > policy.maxCpuMilli || preset.memoryMib > policy.maxMemoryMib)
                  const active = preset.id === presetId
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setPresetId(preset.id)
                        setStorageMib(
                          policy ? Math.min(preset.storageMib, policy.maxStorageMib) : preset.storageMib,
                        )
                      }}
                      className={`flex flex-col items-start rounded-md p-2.5 text-left ring-1 transition-colors ${
                        active
                          ? 'bg-brand-500/12 ring-brand-500/50 text-text-primary'
                          : 'bg-surface-sunken ring-border-subtle text-text-secondary hover:text-text-primary'
                      } disabled:cursor-not-allowed disabled:opacity-45`}
                    >
                      <span className="text-xs font-semibold">{preset.label}</span>
                      <span className="text-[11px] text-text-muted">{preset.hint}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field id="pg-create-storage" label="Storage (MiB)">
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={512}
                    max={policy?.maxStorageMib ?? 262144}
                    step={512}
                    value={storageMib}
                    onChange={(e) => setStorageMib(Number(e.target.value) || 1024)}
                  />
                )}
              </Field>
              <Field id="pg-create-idle" label="Idle auto-pause (sec)">
                {(control) => (
                  <Input
                    {...control}
                    type="number"
                    min={60}
                    max={policy?.maxIdlePauseSeconds ?? 86400}
                    value={idleTimeoutSeconds}
                    disabled={!autoPause}
                    onChange={(e) => setIdleTimeoutSeconds(Number(e.target.value) || 300)}
                  />
                )}
              </Field>
              <Field id="pg-create-archive" label="Cold archive after pause (s)">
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

            <div className="flex flex-col gap-2.5 rounded-md bg-surface-sunken p-3 ring-1 ring-border-subtle">
              <label className="flex items-center justify-between gap-3 text-sm">
                <div>
                  <div className="font-medium text-text-primary">Auto-pause when idle</div>
                  <div className="text-xs text-text-muted">
                    Stops compute billing when zero connections are active; wakes automatically on connect.
                  </div>
                </div>
                <Switch
                  checked={autoPause}
                  disabled={policy ? !policy.allowDisableAutoPause : false}
                  onCheckedChange={setAutoPause}
                />
              </label>
              <label className="flex items-center justify-between gap-3 text-sm">
                <div>
                  <div className="font-medium text-text-primary">PgBouncer connection pooling</div>
                  <div className="text-xs text-text-muted">
                    Provides a dedicated transaction-pooled endpoint for serverless and high-concurrency apps.
                  </div>
                </div>
                <Switch checked={poolingEnabled} onCheckedChange={setPoolingEnabled} />
              </label>
              <label className="flex items-center justify-between gap-3 text-sm">
                <div>
                  <div className="font-medium text-text-primary">Public TLS endpoint</div>
                  <div className="text-xs text-text-muted">
                    Reachable over SNI-routed TLS (:5432); restrict further with IP allowlists anytime.
                  </div>
                </div>
                <Switch
                  checked={publicAccess}
                  disabled={policy ? !policy.allowPublicEndpoint : false}
                  onCheckedChange={setPublicAccess}
                />
              </label>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-text-secondary">Initial extensions</span>
              <div className="flex flex-wrap gap-1.5">
                {QUICK_EXTENSIONS.map((extName) => {
                  const extMeta = CURATED_POSTGRES_EXTENSIONS.find((e) => e.name === extName)
                  const active = selectedExtensions.includes(extName)
                  return (
                    <button
                      key={extName}
                      type="button"
                      title={extMeta?.description}
                      onClick={() => toggleExt(extName)}
                      className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs ring-1 transition-colors ${
                        active
                          ? 'bg-brand-500/15 text-tone-brand ring-brand-500/40'
                          : 'bg-surface-sunken text-text-muted ring-border-subtle hover:text-text-primary'
                      }`}
                    >
                      {active ? <Check className="size-3" aria-hidden /> : null}
                      {extName}
                    </button>
                  )
                })}
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={resetAndClose}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={mutation.isPending}>
                {mutation.isPending ? 'Provisioning PostgreSQL 17...' : 'Create database'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

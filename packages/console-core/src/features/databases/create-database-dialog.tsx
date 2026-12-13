import {
  CURATED_POSTGRES_EXTENSIONS,
  type DatabasePolicySummary,
  type ManagedDatabaseDetail,
} from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleDashed,
  Database,
  Globe,
  Layers,
  Lock,
  MapPin,
  Moon,
  Rocket,
  Server,
  ShieldCheck,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Field } from '../../components/ui/field'
import { Input, Textarea } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { cn } from '../../lib/utils'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'
import { ChoiceCard, FormSection, SettingRow } from '../sandboxes/create-vm/form-primitives'
import { createDatabase, databaseKeys } from './api'
import { ConnectionCard } from './connection-card'
import { DatabaseCodePanel } from './database-code-panel'
import { DatabaseSizePicker, DatabaseStoragePicker } from './database-compute-picker'
import {
  COLD_ARCHIVE_PRESETS,
  DATABASE_STARTERS,
  DEFAULT_DATABASE_SIZE_ID,
  IDLE_PAUSE_PRESETS,
  buildCreateDatabasePayload,
  clampStorageMibForPolicy,
  evaluateDatabaseSizing,
  formatDatabaseStorageGb,
  formatDurationReadable,
  generateDatabaseName,
  getDatabaseSize,
  parseIpAllowlistDraft,
  validateDatabaseCreateDraft,
  type DatabaseSizeId,
  type DatabaseStarterId,
} from './database-creation'
import { DatabaseStateBadge, formatComputeLabel } from './database-state'

const STARTER_ICONS = {
  app: Layers,
  ai: Sparkles,
  geo: MapPin,
  minimal: Database,
} as const

export interface CreateDatabaseViewProps {
  projectId?: string | null
  projectName?: string
  policy?: DatabasePolicySummary | null
  backupConfigured?: boolean
  initialStarter?: DatabaseStarterId
  backLabel?: string
  onClose: () => void
  onOpenStudio: (db: ManagedDatabaseDetail) => void
}

function CreateSteps({ current }: { current: 'configure' | 'provision' | 'connect' }) {
  const steps = [
    { id: 'configure', label: 'Configure' },
    { id: 'provision', label: 'Provision' },
    { id: 'connect', label: 'Connect' },
  ] as const
  const index = steps.findIndex((step) => step.id === current)
  return (
    <ol aria-label="Database creation steps" className="flex flex-wrap items-center gap-2 text-xs">
      {steps.map((step, position) => {
        const completed = position < index
        const active = position === index
        return (
          <li key={step.id} className="flex items-center gap-2">
            <span
              aria-current={active ? 'step' : undefined}
              className={cn(
                'inline-flex items-center gap-1.5 font-medium',
                active ? 'text-text-primary' : completed ? 'text-text-secondary' : 'text-text-faint',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'flex size-5 items-center justify-center rounded-full text-[0.6875rem] tabular-nums ring-1 ring-inset',
                  completed
                    ? 'bg-primary text-text-on-brand ring-primary'
                    : active
                      ? 'bg-surface-selected font-semibold text-tone-brand ring-border-brand'
                      : 'text-text-faint ring-border-default',
                )}
              >
                {completed ? <Check className="size-2.5 stroke-[3]" /> : position + 1}
              </span>
              <span>{step.label}</span>
            </span>
            {position < steps.length - 1 ? <ChevronRight className="size-3 text-text-faint" aria-hidden /> : null}
          </li>
        )
      })}
    </ol>
  )
}

function BackButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="mb-1 inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-muted transition-colors hover:text-text-primary disabled:opacity-50"
    >
      <ArrowLeft className="size-3.5" aria-hidden />
      <span>{label}</span>
    </button>
  )
}

/**
 * Full-page guided workflow for creating a Managed PostgreSQL 17 database.
 *
 * Mirrors Corevelos's `Create a VM` and `Deploy an app` visual craft:
 *   - Pre-filled valid defaults on arrival so you can create in one click
 *   - Single calm hairline-divided document organized into four clear decisions
 *   - Collapsible Advanced settings + collapsible "Create with the API" snippet rail
 *   - Sticky right-hand "What happens next" timeline, spec summary, and live cost estimate
 *   - Seamless transition to a full-page Ready & Connect screen with framework snippets
 */
export function CreateDatabaseView({
  projectId,
  projectName,
  policy,
  backupConfigured = true,
  initialStarter = 'app',
  backLabel = 'Databases',
  onClose,
  onOpenStudio,
}: CreateDatabaseViewProps) {
  const formId = useId()
  const ids = {
    name: useId(),
    starter: useId(),
    size: useId(),
    scaling: useId(),
    access: useId(),
    dbName: useId(),
    username: useId(),
    allowlist: useId(),
  }
  const formRef = useRef<HTMLFormElement>(null)
  const queryClient = useQueryClient()
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()

  const starterSpec = DATABASE_STARTERS.find((item) => item.id === initialStarter) ?? DATABASE_STARTERS[0]!
  const [name, setName] = useState(() => generateDatabaseName())
  const [starterId, setStarterId] = useState<DatabaseStarterId>(starterSpec.id)
  const [selectedExtensions, setSelectedExtensions] = useState<string[]>(() => [...starterSpec.extensions])
  const [extensionsExpanded, setExtensionsExpanded] = useState(false)

  const [sizeId, setSizeId] = useState<DatabaseSizeId>(DEFAULT_DATABASE_SIZE_ID)
  const [storageMib, setStorageMib] = useState(() =>
    clampStorageMibForPolicy(getDatabaseSize(DEFAULT_DATABASE_SIZE_ID).defaultStorageMib, policy),
  )

  const [autoPause, setAutoPause] = useState(true)
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(policy?.defaultIdlePauseSeconds ?? 300)
  const [coldArchiveSeconds, setColdArchiveSeconds] = useState(policy?.defaultColdArchiveSeconds ?? 1_800)

  const [publicAccess, setPublicAccess] = useState(policy ? policy.allowPublicEndpoint : true)
  const [poolingEnabled, setPoolingEnabled] = useState(true)

  const [databaseName, setDatabaseName] = useState('app')
  const [username, setUsername] = useState('corevelos_admin')
  const [ipAllowlistRaw, setIpAllowlistRaw] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [createdDb, setCreatedDb] = useState<ManagedDatabaseDetail | null>(null)

  // Sync policy-provided defaults on initial load if the user hasn't customized them yet
  const policySynced = useRef(false)
  useEffect(() => {
    if (!policy || policySynced.current) return
    policySynced.current = true
    setStorageMib((prev) => clampStorageMibForPolicy(prev, policy))
    if (policy.defaultIdlePauseSeconds > 0) setIdleTimeoutSeconds(policy.defaultIdlePauseSeconds)
    if (policy.defaultColdArchiveSeconds !== null && policy.defaultColdArchiveSeconds !== undefined) {
      setColdArchiveSeconds(policy.defaultColdArchiveSeconds)
    }
    if (!policy.allowPublicEndpoint) setPublicAccess(false)
    if (!policy.allowDisableAutoPause) setAutoPause(true)
  }, [policy])

  const sizeAvailability = useMemo(() => evaluateDatabaseSizing(policy), [policy])
  const activeSizeId: DatabaseSizeId = sizeAvailability[sizeId].supported ? sizeId : DEFAULT_DATABASE_SIZE_ID
  const selectedSize = getDatabaseSize(activeSizeId)
  const effectiveStorageMib = clampStorageMibForPolicy(storageMib, policy)
  const effectiveColdArchive = autoPause && backupConfigured ? coldArchiveSeconds : 0
  const allowlistParsed = useMemo(() => parseIpAllowlistDraft(ipAllowlistRaw), [ipAllowlistRaw])

  const livePayload = useMemo(
    () =>
      buildCreateDatabasePayload({
        name: name || 'my-database',
        projectId,
        databaseName,
        username,
        cpuMilli: selectedSize.cpuMilli,
        memoryMib: selectedSize.memoryMib,
        storageMib: effectiveStorageMib,
        autoPause,
        idleTimeoutSeconds,
        coldArchiveAfterPauseSeconds: effectiveColdArchive,
        publicAccess,
        poolingEnabled,
        ipAllowlist: allowlistParsed.entries,
        extensions: selectedExtensions,
      }),
    [
      name,
      projectId,
      databaseName,
      username,
      selectedSize.cpuMilli,
      selectedSize.memoryMib,
      effectiveStorageMib,
      autoPause,
      idleTimeoutSeconds,
      effectiveColdArchive,
      publicAccess,
      poolingEnabled,
      allowlistParsed.entries,
      selectedExtensions,
    ],
  )

  const mutation = useMutation({
    mutationFn: () => createDatabase(livePayload),
    onSuccess: (db) => {
      setCreatedDb(db)
      void queryClient.invalidateQueries({ queryKey: databaseKeys.all })
      toast.success(`PostgreSQL 17 database "${db.name}" is ready.`)
    },
  })
  const busy = mutation.isPending

  function clearError(...keys: string[]) {
    setErrors((prev) => {
      if (keys.every((k) => prev[k] === undefined)) return prev
      const next = { ...prev }
      for (const k of keys) delete next[k]
      return next
    })
  }

  function applyStarter(id: DatabaseStarterId) {
    const preset = DATABASE_STARTERS.find((item) => item.id === id)
    if (!preset) return
    setStarterId(id)
    setSelectedExtensions([...preset.extensions])
  }

  function toggleExtension(extName: string) {
    setSelectedExtensions((prev) =>
      prev.includes(extName) ? prev.filter((item) => item !== extName) : [...prev, extName],
    )
  }

  function handleSubmit() {
    if (busy) return
    const fieldErrors = validateDatabaseCreateDraft({
      name,
      databaseName,
      username,
      publicAccess,
      ipAllowlistRaw,
    })
    if (fieldErrors.databaseName || fieldErrors.username || fieldErrors.ipAllowlist) {
      setAdvancedOpen(true)
    }
    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0) {
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      )
      return
    }
    mutation.mutate()
  }

  function resetForAnother() {
    setCreatedDb(null)
    setName(generateDatabaseName())
    setErrors({})
    mutation.reset()
  }

  // ── Step 3: Post-Creation Ready & Connect Handoff View ──────────────────────
  if (createdDb) {
    return (
      <PageShell>
        <PageHeader className="py-3.5">
          <div className="min-w-0">
            <BackButton label={backLabel} onClick={onClose} />
            <div className="flex flex-wrap items-center gap-2">
              <h1>{createdDb.name}</h1>
              <Badge variant="outline">PostgreSQL {createdDb.version}</Badge>
              <span className="shrink-0 text-xs font-medium tracking-wide text-tone-brand">Beta</span>
              <DatabaseStateBadge state={createdDb.state} />
              {projectName ? <Badge variant="outline">{projectName}</Badge> : null}
            </div>
            <p className="mt-0.5 text-xs text-text-muted">
              Your dedicated PostgreSQL 17 instance is live. Copy a connection snippet below or open Database Studio to create tables and run SQL.
            </p>
          </div>
        </PageHeader>

        <PageBody contentClassName="max-w-6xl">
          <CreateSteps current="connect" />

          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start xl:gap-6">
            <div className="min-w-0 space-y-4">
              <ConnectionCard
                connection={createdDb.connection}
                poolingEnabled={createdDb.poolingEnabled}
                publicAccess={createdDb.publicAccess}
                revealed={Boolean(createdDb.connection.password)}
                justCreated
              />
            </div>

            <aside aria-label="Created database summary" className="space-y-4 lg:sticky lg:top-4">
              <div className="rounded-xl border border-border-default bg-secondary-bg">
                <div className="flex items-center justify-between gap-2 border-b border-border-subtle p-4">
                  <h2 className="text-sm font-semibold text-text-primary">Instance ready</h2>
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-state-running">
                    <span aria-hidden className="size-1.5 rounded-full bg-state-running" />
                    Live
                  </span>
                </div>

                <dl className="divide-y divide-border-subtle px-4 text-xs">
                  {[
                    { label: 'ID', value: createdDb.id, mono: true },
                    { label: 'Compute', value: formatComputeLabel(createdDb.cpuMilli, createdDb.memoryMib) },
                    { label: 'Storage cap', value: formatDatabaseStorageGb(createdDb.storageMib) },
                    {
                      label: 'Scale to zero',
                      value: createdDb.autoPause
                        ? `Pause ${formatDurationReadable(createdDb.idleTimeoutSeconds)}${
                            createdDb.coldArchiveAfterPauseSeconds > 0 && createdDb.pitrEnabled
                              ? ` · Archive ${formatDurationReadable(createdDb.coldArchiveAfterPauseSeconds)}`
                              : ''
                          }`
                        : 'Always on',
                    },
                    {
                      label: 'Backups & PITR',
                      value: createdDb.pitrEnabled ? 'Continuous WAL active' : 'Local storage',
                    },
                  ].map((row) => (
                    <div key={row.label} className="flex items-start justify-between gap-3 py-2.5">
                      <dt className="shrink-0 text-text-muted">{row.label}</dt>
                      <dd className={cn('min-w-0 text-right text-text-primary [overflow-wrap:anywhere]', row.mono && 'font-mono')}>
                        {row.value}
                      </dd>
                    </div>
                  ))}
                </dl>

                <div className="space-y-2.5 border-t border-border-subtle p-4">
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    className="w-full justify-center"
                    onClick={() => onOpenStudio(createdDb)}
                  >
                    Open Database Studio
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full justify-center"
                    onClick={resetForAnother}
                  >
                    Create another database
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full justify-center"
                    onClick={onClose}
                  >
                    Back to Databases
                  </Button>
                </div>
              </div>
            </aside>
          </div>
        </PageBody>
      </PageShell>
    )
  }

  // ── Live readiness & summary derivations ────────────────────────────────────
  const liveDraftErrors = validateDatabaseCreateDraft({
    name,
    databaseName,
    username,
    publicAccess,
    ipAllowlistRaw,
  })
  const liveIssues = [
    liveDraftErrors.name ? 'name' : null,
    liveDraftErrors.databaseName ? 'database name' : null,
    liveDraftErrors.username ? 'username' : null,
    liveDraftErrors.ipAllowlist ? 'IP allowlist' : null,
  ].filter((item): item is string => item !== null)

  const advancedErrors = ['databaseName', 'username', 'ipAllowlist'].filter((key) => errors[key])
  const advancedSummary = [
    `Database ${databaseName.trim() || 'app'}`,
    `Role ${username.trim() || 'corevelos_admin'}`,
    publicAccess
      ? allowlistParsed.entries.length > 0
        ? `${allowlistParsed.entries.length} IP rule${allowlistParsed.entries.length === 1 ? '' : 's'}`
        : 'Open IP allowlist'
      : 'Private network',
  ]

  const cleanSlugPreview = (name.trim().toLowerCase() || 'my-database').replace(/[^a-z0-9-]/g, '')
  const nextSteps = [
    {
      icon: Server,
      label: 'Provision microVM',
      detail: `${selectedSize.name} · ${selectedSize.vcpu} vCPU · ${selectedSize.ramGb} GB RAM · ${formatDatabaseStorageGb(effectiveStorageMib)} cap`,
    },
    {
      icon: Database,
      label: 'Initialize PostgreSQL 17',
      detail: `${databaseName.trim() || 'app'} database${selectedExtensions.length > 0 ? ` · ${selectedExtensions.length} extension${selectedExtensions.length === 1 ? '' : 's'}` : ''}`,
    },
    {
      icon: ShieldCheck,
      label: backupConfigured ? 'Baseline backup & PITR' : 'Configure ACID storage',
      detail: backupConfigured
        ? 'Continuous WAL archiving & encrypted off-host snapshot'
        : 'Local NVMe storage with data checksums enabled',
    },
    {
      icon: Rocket,
      label: 'Go live',
      detail: publicAccess
        ? poolingEnabled
          ? 'TLS 1.3 direct + PgBouncer pooled endpoints'
          : 'TLS 1.3 direct endpoint'
        : 'Private access via Studio & internal network',
    },
  ]

  const scalingSummary = autoPause
    ? `Pause ${formatDurationReadable(idleTimeoutSeconds)}${
        effectiveColdArchive > 0 ? ` · Archive ${formatDurationReadable(effectiveColdArchive)}` : ''
      }`
    : 'Always on (24/7)'

  const summaryRows: readonly { label: string; value: string; mono?: boolean }[] = [
    { label: 'Instance', value: name.trim().toLowerCase() || '—', mono: true },
    ...(projectName ? [{ label: 'Project', value: projectName }] : []),
    {
      label: 'Compute',
      value: `${selectedSize.name} · ${selectedSize.vcpu} vCPU · ${selectedSize.ramGb} GB`,
    },
    { label: 'Storage cap', value: formatDatabaseStorageGb(effectiveStorageMib) },
    { label: 'Idle scaling', value: scalingSummary },
    {
      label: 'Access',
      value: publicAccess
        ? poolingEnabled
          ? 'Public TLS · PgBouncer'
          : 'Public TLS · Direct'
        : 'Private only',
    },
    {
      label: 'Extensions',
      value:
        selectedExtensions.length > 0
          ? selectedExtensions.slice(0, 3).join(', ') +
            (selectedExtensions.length > 3 ? ` +${selectedExtensions.length - 3}` : '')
          : 'None',
      mono: selectedExtensions.length > 0,
    },
  ]

  const maxIdleSeconds = policy?.maxIdlePauseSeconds ?? 86_400

  return (
    <PageShell>
      <PageHeader className="py-3.5">
        <div className="min-w-0">
          <BackButton label={backLabel} disabled={busy} onClick={onClose} />
          <div className="flex flex-wrap items-center gap-2">
            <h1>Create a database</h1>
            <span className="shrink-0 text-xs font-medium tracking-wide text-tone-brand">Beta</span>
            {projectName ? <Badge variant="outline">{projectName}</Badge> : null}
            {policy?.tierName ? <Badge variant="outline">{policy.tierName}</Badge> : null}
          </div>
          <p className="mt-0.5 text-xs text-text-muted">
            Dedicated PostgreSQL 17 microVM with scale-to-zero, PgBouncer pooling, and off-host PITR backups. Everything is pre-filled — create now or customize below.
          </p>
        </div>
      </PageHeader>

      <PageBody contentClassName="max-w-6xl">
        <CreateSteps current={busy ? 'provision' : 'configure'} />

        <form
          id={formId}
          ref={formRef}
          noValidate
          aria-label="Create a database"
          className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start xl:gap-6"
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            if (event.metaKey || event.ctrlKey) {
              event.preventDefault()
              handleSubmit()
              return
            }
            if (event.target instanceof HTMLInputElement) event.preventDefault()
          }}
          onSubmit={(event) => {
            event.preventDefault()
            handleSubmit()
          }}
        >
          <div className="min-w-0 space-y-4">
            <fieldset
              disabled={busy}
              className="min-w-0 divide-y divide-border-subtle rounded-xl border border-border-default bg-surface-base"
            >
              {/* Engine & Name header — ready on arrival */}
              <div className="space-y-4 px-5 py-4 sm:px-6">
                <div className="flex flex-wrap items-center gap-3">
                  <span
                    aria-hidden
                    className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-brand-500/12 text-tone-brand ring-1 ring-brand-500/25 ring-inset"
                  >
                    <Database className="size-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-text-primary">PostgreSQL 17</span>
                      <Badge variant="outline">v17 · Dedicated KVM</Badge>
                    </div>
                    <p className="text-xs text-text-muted">
                      Local NVMe ACID storage, automatic SCRAM-SHA-256 auth, and zero-config TLS 1.3.
                    </p>
                  </div>
                </div>

                <Field
                  id={ids.name}
                  label="Instance name"
                  required
                  error={errors.name}
                  hint={
                    publicAccess ? (
                      <>
                        Endpoint preview:{' '}
                        <code className="font-mono text-text-secondary">
                          {cleanSlugPreview}-&lt;id&gt;.db.corevelos.com
                        </code>
                      </>
                    ) : (
                      'Lowercase letters, numbers, and hyphens starting with a letter.'
                    )
                  }
                  className="max-w-md"
                >
                  {(control) => (
                    <div className="flex items-center gap-2">
                      <Input
                        {...control}
                        name="database-instance-name"
                        value={name}
                        onChange={(event) => {
                          setName(event.target.value.toLowerCase())
                          clearError('name')
                        }}
                        maxLength={48}
                        placeholder="prod-app-db"
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        className="h-9 font-mono text-[0.8125rem]"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="shrink-0"
                        aria-label="Suggest another database name"
                        title="Suggest another database name"
                        onClick={() => {
                          setName(generateDatabaseName())
                          clearError('name')
                        }}
                      >
                        <Shuffle className="size-4" aria-hidden />
                      </Button>
                    </div>
                  )}
                </Field>
              </div>

              {/* Step 1: Workload starter & extensions */}
              <FormSection
                step={1}
                labelledBy={ids.starter}
                title="What are you building?"
                description="Choose a starter bundle of curated PostgreSQL extensions. You can toggle any extension later in Studio."
              >
                <div role="radiogroup" aria-label="Database workload starter" className="grid gap-2.5 sm:grid-cols-2">
                  {DATABASE_STARTERS.map((starter) => (
                    <ChoiceCard
                      key={starter.id}
                      name={`${formId}-starter`}
                      value={starter.id}
                      checked={starterId === starter.id}
                      onSelect={() => applyStarter(starter.id)}
                      icon={STARTER_ICONS[starter.id]}
                      title={starter.title}
                      badge={starter.badge ? <Badge variant="brand">{starter.badge}</Badge> : undefined}
                      description={starter.description}
                    />
                  ))}
                </div>

                <div className="mt-3 rounded-lg bg-surface-sunken/60 px-3.5 py-3 ring-1 ring-border-subtle ring-inset">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-text-secondary">Enabled extensions:</span>
                      {selectedExtensions.length === 0 ? (
                        <span className="text-xs text-text-faint">None</span>
                      ) : (
                        selectedExtensions.map((ext) => (
                          <span
                            key={ext}
                            className="inline-flex items-center rounded-md bg-brand-500/12 px-2 py-0.5 font-mono text-[0.7rem] font-medium text-tone-brand ring-1 ring-brand-500/30 ring-inset"
                          >
                            {ext}
                          </span>
                        ))
                      )}
                    </div>
                    <button
                      type="button"
                      aria-expanded={extensionsExpanded}
                      onClick={() => setExtensionsExpanded((open) => !open)}
                      className="cursor-pointer rounded-sm px-1.5 py-0.5 text-xs text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary"
                    >
                      {extensionsExpanded ? 'Hide extensions' : 'Customize extensions'}
                    </button>
                  </div>

                  {extensionsExpanded ? (
                    <div className="mt-3 flex flex-wrap gap-1.5 border-t border-border-subtle pt-3">
                      {CURATED_POSTGRES_EXTENSIONS.map((ext) => {
                        const active = selectedExtensions.includes(ext.name)
                        return (
                          <button
                            key={ext.name}
                            type="button"
                            aria-pressed={active}
                            title={ext.description}
                            onClick={() => toggleExtension(ext.name)}
                            className={cn(
                              'inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 font-mono text-xs ring-1 ring-inset transition-colors',
                              active
                                ? 'bg-surface-selected font-medium text-text-primary ring-border-brand'
                                : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                            )}
                          >
                            {active ? <Check className="size-3 text-tone-brand" aria-hidden /> : null}
                            {ext.name}
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              </FormSection>

              {/* Step 2: Compute & Storage */}
              <FormSection
                step={2}
                labelledBy={ids.size}
                title="How much power does it need?"
                description="Dedicated vCPU, memory, and storage limit. PostgreSQL parameters auto-tune to match."
              >
                <DatabaseSizePicker
                  value={activeSizeId}
                  policy={policy}
                  disabled={busy}
                  onChange={(nextId) => {
                    setSizeId(nextId)
                    setStorageMib(
                      clampStorageMibForPolicy(getDatabaseSize(nextId).defaultStorageMib, policy),
                    )
                  }}
                />
                <DatabaseStoragePicker
                  storageMib={effectiveStorageMib}
                  sizeId={activeSizeId}
                  policy={policy}
                  disabled={busy}
                  note={
                    features.billing
                      ? 'Thin-provisioned local NVMe — billed only on actual database bytes used. Off-host backups and cold archives bill at the standard storage rate.'
                      : 'Thin-provisioned local NVMe storage with checksums. You can resize compute and storage anytime from Settings.'
                  }
                  onChange={setStorageMib}
                />
              </FormSection>

              {/* Step 3: Scale-to-zero & Cold Archive */}
              <FormSection
                step={3}
                labelledBy={ids.scaling}
                title="How should it scale when idle?"
                description="Automatically pause compute when no clients are connected so you never pay for idle databases."
              >
                <div role="radiogroup" aria-label="Idle scaling behavior" className="grid gap-2.5 sm:grid-cols-2">
                  <ChoiceCard
                    name={`${formId}-scaling`}
                    value="scale-to-zero"
                    checked={autoPause}
                    onSelect={() => setAutoPause(true)}
                    icon={Moon}
                    title="Scale to zero"
                    badge={<Badge variant="brand">Recommended</Badge>}
                    description="Freezes idle compute ($0/hr) and wakes transparently when the next query arrives."
                  />
                  <ChoiceCard
                    name={`${formId}-scaling`}
                    value="always-on"
                    checked={!autoPause}
                    disabled={policy ? !policy.allowDisableAutoPause : false}
                    tooltip={
                      policy && !policy.allowDisableAutoPause
                        ? `${policy.tierName ?? 'Current'} tier requires auto-pause. Upgrade in Billing to keep databases always on.`
                        : undefined
                    }
                    onSelect={() => setAutoPause(false)}
                    icon={Zap}
                    title="Always on"
                    description="Keeps PostgreSQL hot in memory 24/7 with zero wake latency for continuous workloads."
                  />
                </div>

                {autoPause ? (
                  <div className="mt-3 space-y-4 rounded-lg bg-surface-sunken/60 p-4 ring-1 ring-border-subtle ring-inset">
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-medium text-text-secondary">Pause compute after idle</p>
                        <span className="font-mono text-xs text-text-muted">
                          {formatDurationReadable(idleTimeoutSeconds)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Idle pause presets">
                        {IDLE_PAUSE_PRESETS.map((preset) => {
                          const exceeds = preset.seconds > maxIdleSeconds
                          const matched = idleTimeoutSeconds === preset.seconds
                          return (
                            <button
                              key={preset.seconds}
                              type="button"
                              disabled={busy || exceeds}
                              aria-pressed={matched}
                              title={
                                exceeds
                                  ? `${policy?.tierName ?? 'Plan'} maximum idle timeout is ${formatDurationReadable(maxIdleSeconds)}.`
                                  : undefined
                              }
                              onClick={() => setIdleTimeoutSeconds(preset.seconds)}
                              className={cn(
                                'h-8 min-w-13 cursor-pointer rounded-md px-2.5 text-xs font-medium tabular-nums ring-1 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                                matched
                                  ? 'bg-surface-selected text-text-primary ring-border-brand'
                                  : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                              )}
                            >
                              {preset.label}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    {backupConfigured ? (
                      <div className="space-y-2 border-t border-border-subtle pt-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-medium text-text-secondary">
                            Cold archive to object storage after pause
                          </p>
                          <span className="font-mono text-xs text-text-muted">
                            {formatDurationReadable(coldArchiveSeconds)}
                          </span>
                        </div>
                        <div
                          className="flex flex-wrap items-center gap-1.5"
                          role="group"
                          aria-label="Cold archive presets"
                        >
                          {COLD_ARCHIVE_PRESETS.map((preset) => {
                            const matched = coldArchiveSeconds === preset.seconds
                            return (
                              <button
                                key={preset.seconds}
                                type="button"
                                disabled={busy}
                                aria-pressed={matched}
                                onClick={() => setColdArchiveSeconds(preset.seconds)}
                                className={cn(
                                  'h-8 min-w-13 cursor-pointer rounded-md px-2.5 text-xs font-medium tabular-nums ring-1 ring-inset transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                                  matched
                                    ? 'bg-surface-selected text-text-primary ring-border-brand'
                                    : 'bg-surface-base text-text-secondary ring-border-default hover:bg-surface-hover hover:text-text-primary',
                                )}
                              >
                                {preset.label}
                              </button>
                            )
                          })}
                        </div>
                        <p className="text-xs leading-relaxed text-text-muted">
                          Reclaims host NVMe disk while keeping full backups in object storage. Rehydrates automatically when your app reconnects.
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </FormSection>

              {/* Step 4: Connectivity & Pooling */}
              <FormSection
                step={4}
                labelledBy={ids.access}
                title="How will apps connect?"
                description="Control public TLS exposure and transaction connection pooling."
              >
                <div role="radiogroup" aria-label="Database network access" className="grid gap-2.5 sm:grid-cols-2">
                  <ChoiceCard
                    name={`${formId}-access`}
                    value="public"
                    checked={publicAccess}
                    disabled={policy ? !policy.allowPublicEndpoint : false}
                    tooltip={
                      policy && !policy.allowPublicEndpoint
                        ? `Public endpoints are disabled on ${policy.tierName ?? 'this tier'}.`
                        : undefined
                    }
                    onSelect={() => setPublicAccess(true)}
                    icon={Globe}
                    title="Public TLS endpoint"
                    badge={<Badge variant="brand">Recommended</Badge>}
                    description="Encrypted SNI-routed TLS 1.3 on port 5432. Add CIDR IP allowlists anytime."
                  />
                  <ChoiceCard
                    name={`${formId}-access`}
                    value="private"
                    checked={!publicAccess}
                    onSelect={() => setPublicAccess(false)}
                    icon={Lock}
                    title="Private only"
                    description="Rejects all external proxy traffic. Access via Database Studio and internal workspace apps."
                  />
                </div>

                <div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-surface-sunken/60 px-4 py-3 ring-1 ring-border-subtle ring-inset">
                  <label htmlFor={`${formId}-pooling`} className="min-w-0 cursor-pointer">
                    <span className="block text-sm font-medium text-text-primary">PgBouncer connection pooling</span>
                    <span className="block text-xs text-text-muted">
                      Adds a transaction-pooled endpoint (<code className="font-mono">-pooler</code>) alongside direct connections for serverless apps and high concurrency.
                    </span>
                  </label>
                  <Switch
                    id={`${formId}-pooling`}
                    checked={poolingEnabled}
                    onCheckedChange={setPoolingEnabled}
                  />
                </div>
              </FormSection>
            </fieldset>

            {/* Collapsible Advanced settings */}
            <fieldset disabled={busy} className="min-w-0 rounded-xl border border-border-default bg-surface-base">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-5 py-4 text-left transition-colors hover:bg-surface-hover sm:px-6"
              >
                <SlidersHorizontal className="size-4 shrink-0 text-text-muted" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold tracking-tight text-text-primary">Advanced settings</span>
                    {advancedErrors.length > 0 ? (
                      <Badge variant="error">
                        {advancedErrors.length} {advancedErrors.length === 1 ? 'issue' : 'issues'}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-text-muted">
                    {advancedOpen
                      ? 'Initial database name, admin role username, and IP allowlist'
                      : advancedSummary.join(' · ')}
                  </span>
                </span>
                <ChevronRight
                  className={cn(
                    'size-4 shrink-0 text-text-faint motion-safe:transition-transform motion-safe:duration-150',
                    advancedOpen && 'rotate-90',
                  )}
                  aria-hidden
                />
              </button>

              {advancedOpen ? (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  <SettingRow
                    title="Initial database"
                    htmlFor={ids.dbName}
                    description="The default PostgreSQL database created inside the cluster."
                  >
                    <Field id={ids.dbName} label="Database name" error={errors.databaseName} className="max-w-xs">
                      {(control) => (
                        <Input
                          {...control}
                          value={databaseName}
                          onChange={(event) => {
                            setDatabaseName(event.target.value)
                            clearError('databaseName')
                          }}
                          placeholder="app"
                          spellCheck={false}
                          autoComplete="off"
                          className="h-9 font-mono text-xs"
                        />
                      )}
                    </Field>
                  </SettingRow>

                  <SettingRow
                    title="Admin role"
                    htmlFor={ids.username}
                    description="Non-superuser owner role for your database. A 256-bit SCRAM password is generated automatically."
                  >
                    <Field id={ids.username} label="Username" error={errors.username} className="max-w-xs">
                      {(control) => (
                        <Input
                          {...control}
                          value={username}
                          onChange={(event) => {
                            setUsername(event.target.value)
                            clearError('username')
                          }}
                          placeholder="corevelos_admin"
                          spellCheck={false}
                          autoComplete="off"
                          className="h-9 font-mono text-xs"
                        />
                      )}
                    </Field>
                  </SettingRow>

                  <SettingRow
                    title="IP allowlist"
                    htmlFor={ids.allowlist}
                    description="Optional comma- or newline-separated IPv4/IPv6 CIDR ranges permitted through the public TLS proxy."
                  >
                    {!publicAccess ? (
                      <p className="text-xs leading-relaxed text-text-muted">
                        Public TLS access is disabled, so external connections are already blocked.
                      </p>
                    ) : (
                      <Field
                        id={ids.allowlist}
                        label="Allowed CIDRs"
                        error={errors.ipAllowlist}
                        hint="Leave empty to allow any IP with valid credentials."
                      >
                        {(control) => (
                          <Textarea
                            {...control}
                            value={ipAllowlistRaw}
                            onChange={(event) => {
                              setIpAllowlistRaw(event.target.value)
                              clearError('ipAllowlist')
                            }}
                            rows={3}
                            spellCheck={false}
                            autoComplete="off"
                            placeholder={'203.0.113.10/32\n198.51.100.0/24'}
                            className="min-h-20 bg-surface-sunken font-mono text-xs leading-relaxed"
                          />
                        )}
                      </Field>
                    )}
                  </SettingRow>
                </div>
              ) : null}
            </fieldset>
          </div>

          {/* Sticky summary rail */}
          <aside aria-label="Database creation summary" className="space-y-4 lg:sticky lg:top-4">
            <div className="rounded-xl border border-border-default bg-secondary-bg">
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle p-4">
                <h2 className="text-sm font-semibold text-text-primary">What happens next</h2>
                <span
                  role="status"
                  className={cn(
                    'inline-flex items-center gap-1.5 text-xs font-medium',
                    liveIssues.length === 0 ? 'text-state-running' : 'text-tone-warning',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'size-1.5 rounded-full',
                      liveIssues.length === 0 ? 'bg-state-running' : 'bg-warn-500',
                    )}
                  />
                  {liveIssues.length === 0 ? 'Ready to create' : `Check ${liveIssues.join(', ')}`}
                </span>
              </div>

              <ol className="space-y-0 p-4">
                {nextSteps.map((step, index) => (
                  <li key={step.label} className="relative flex gap-3 pb-4 last:pb-0">
                    {index < nextSteps.length - 1 ? (
                      <span aria-hidden className="absolute top-7 bottom-0 left-[0.8125rem] w-px bg-border-default" />
                    ) : null}
                    <span
                      aria-hidden
                      className="relative flex size-6.5 shrink-0 items-center justify-center rounded-full bg-surface-base ring-1 ring-border-default ring-inset"
                    >
                      <step.icon className="size-3.5 text-text-secondary" />
                    </span>
                    <span className="min-w-0 pt-0.5">
                      <span className="block text-sm font-medium text-text-primary">{step.label}</span>
                      <span className="block text-xs break-words text-text-muted">{step.detail}</span>
                    </span>
                  </li>
                ))}
              </ol>

              <dl className="divide-y divide-border-subtle border-t border-border-subtle px-4 text-xs">
                {summaryRows.map((row) => (
                  <div key={row.label} className="flex items-start justify-between gap-3 py-2.5">
                    <dt className="shrink-0 text-text-muted">{row.label}</dt>
                    <dd
                      className={cn(
                        'min-w-0 text-right text-text-primary [overflow-wrap:anywhere]',
                        row.mono && 'font-mono',
                      )}
                    >
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>

              {slots.createDatabaseCostSummary?.({
                cpuMilli: selectedSize.cpuMilli,
                memoryMib: selectedSize.memoryMib,
                storageMib: effectiveStorageMib,
                autoPause,
                coldArchiveEnabled: effectiveColdArchive > 0,
              })}

              <div className="space-y-3 border-t border-border-subtle p-4">
                {mutation.isError ? (
                  <ErrorAlert error={mutation.error} />
                ) : Object.keys(errors).length > 0 ? (
                  <Alert variant="danger" role="alert">
                    Fix the highlighted fields to create your database.
                  </Alert>
                ) : null}

                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full justify-center"
                  loading={busy}
                >
                  {busy ? 'Provisioning PostgreSQL 17…' : 'Create database'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-center"
                  disabled={busy}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <p className="flex items-start gap-1.5 text-xs leading-relaxed text-text-muted">
                  <CircleDashed className="mt-0.5 size-3 shrink-0" aria-hidden />
                  Resize compute, branch data, or adjust timers anytime from Database Studio.
                </p>
              </div>
            </div>

            <DatabaseCodePanel payload={livePayload} />
          </aside>
        </form>
      </PageBody>
    </PageShell>
  )
}

/**
 * Legacy compatibility export: renders `CreateDatabaseView` when `open` is true.
 * Prefer rendering `<CreateDatabaseView />` directly as a full-page workflow.
 */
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
  if (!open) return null
  return (
    <CreateDatabaseView
      projectId={projectId}
      policy={policy}
      onClose={() => onOpenChange(false)}
      onOpenStudio={(db) => {
        onOpenChange(false)
        onCreated?.(db)
      }}
    />
  )
}

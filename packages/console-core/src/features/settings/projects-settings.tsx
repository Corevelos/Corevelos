import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Archive, ChevronLeft, FolderKanban, Plus, RefreshCw, Search } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import type {
  CreateProjectBody,
  ListProjectsResponse,
  Project,
  ProjectLimits,
  UpdateProjectBody,
} from '@corevelos/contract'

import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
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
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Spinner } from '../../components/ui/spinner'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError } from '../../lib/api/errors'
import { useProjects } from '../../lib/api/core-hooks'
import { coreQueryKeys as queryKeys } from '../../lib/api/core-keys'
import { formatAbsolute } from '../../lib/format'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'
import { useConsoleNavigate, useConsoleSearch } from '../../runtime/console-link'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { useCurrentWorkspaceId } from '../workspace/workspace-state'

import { SettingsSection } from './settings-section'

/** Spend caps are entered and shown in whole currency; micros are the wire form. */
const CURRENCY = 'USD'

function formatMicros(micros: number, currency = CURRENCY): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(micros / 1_000_000)
}

function parseMicros(raw: string): number | null {
  const cleaned = raw.trim().replaceAll(',', '')
  if (!/^\d+(?:\.\d{1,6})?$/.test(cleaned)) return null
  const [whole, frac = ''] = cleaned.split('.')
  const micros = Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'))
  return Number.isSafeInteger(micros) ? micros : null
}

function Failure({ error }: { error: unknown }) {
  if (error === null || error === undefined) return null
  const description = describeError(error)
  return (
    <Alert variant="danger" title={description.title}>
      {description.hint}
    </Alert>
  )
}

/** A spend cap's editable seed: micros as a plain decimal, or '' for no cap. */
function microsToInput(micros: number | null | undefined): string {
  if (micros === null || micros === undefined) return ''
  return String(micros / 1_000_000)
}

function describeLimits(limits: ProjectLimits, showSpendCap = true): string {
  const concurrency =
    limits.maxConcurrentSandboxes === null || limits.maxConcurrentSandboxes === undefined
      ? 'No machine ceiling'
      : `Up to ${limits.maxConcurrentSandboxes} concurrent`
  if (!showSpendCap) return concurrency
  const cap =
    limits.monthlySpendCapMicros === null || limits.monthlySpendCapMicros === undefined
      ? 'no spend cap'
      : `${formatMicros(limits.monthlySpendCapMicros, CURRENCY)} / mo budget`
  return `${concurrency} · ${cap}`
}

/**
 * Turn the two limit text fields into a `ProjectLimits`.
 *
 * `includeCleared` is the create/edit difference: on create a blank field means
 * "do not set this ceiling" and is omitted; on edit a blank field means "clear it"
 * and is sent as an explicit `null`, so the edit panel can actually remove a cap.
 * A blank whole form on create yields `undefined` (no limits object at all).
 */
function buildLimits(
  maxText: string,
  capText: string,
  includeCleared: boolean,
): { limits: ProjectLimits | undefined; error: string | null } {
  const limits: ProjectLimits = {}
  let touched = false

  const maxTrimmed = maxText.trim()
  if (maxTrimmed !== '') {
    const parsed = Number(maxTrimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { limits: undefined, error: 'Concurrent-sandbox limit must be a whole number of 0 or more.' }
    }
    limits.maxConcurrentSandboxes = parsed
    touched = true
  } else if (includeCleared) {
    limits.maxConcurrentSandboxes = null
    touched = true
  }

  const capTrimmed = capText.trim()
  if (capTrimmed !== '') {
    const micros = parseMicros(capTrimmed)
    if (micros === null || micros < 0) {
      return { limits: undefined, error: 'Monthly spend cap must be zero or more.' }
    }
    limits.monthlySpendCapMicros = micros
    touched = true
  } else if (includeCleared) {
    limits.monthlySpendCapMicros = null
    touched = true
  }

  return { limits: touched ? limits : undefined, error: null }
}

/** Default first, then live projects by name, archived last. */
function compareProjects(a: Project, b: Project): number {
  const aArchived = a.archivedAt !== null
  const bArchived = b.archivedAt !== null
  if (aArchived !== bArchived) return aArchived ? 1 : -1
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
  return a.name.localeCompare(b.name)
}

/** Apply a successful server response to its exact workspace before navigation. */
function cacheProject(client: QueryClient, project: Project) {
  client.setQueryData<ListProjectsResponse>(queryKeys.projects.list(project.workspaceId), (current) => ({
    items: [...(current?.items ?? []).filter((item) => item.id !== project.id), project],
  }))
  client.setQueryData(queryKeys.projects.detail(project.id), project)
}

export function ProjectsSettings() {
  const workspaceId = useCurrentWorkspaceId()
  // Forms and selection data cannot carry over to a different workspace.
  return <WorkspaceProjects key={workspaceId ?? 'none'} workspaceId={workspaceId} />
}

function WorkspaceProjects({ workspaceId }: { workspaceId: string | null }) {
  const search = useConsoleSearch<{ project?: string; create?: string; projectTab?: string }>()
  const navigate = useConsoleNavigate()
  const projects = useProjects(workspaceId ?? '', { enabled: workspaceId !== null })
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const [filter, setFilter] = useState('')
  const items = [...(projects.data ?? [])].sort(compareProjects)
  const selected = items.find((project) => project.id === search.project) ?? null
  const needle = filter.trim().toLocaleLowerCase()
  const visible = items.filter((project) => `${project.name} ${project.slug} ${project.id}`.toLocaleLowerCase().includes(needle))
  const openDetail = (projectId: string | undefined) =>
    void navigate({ to: '/settings', search: { section: 'projects', project: projectId } })
  const closeCreate = () =>
    void navigate({ to: '/settings', search: { section: 'projects', project: search.project }, replace: true })

  return (
    <>
      <Failure error={projects.error} />
      {workspaceId === null ? (
        <Alert variant="neutral" title="No workspace selected">Select a workspace to manage its projects.</Alert>
      ) : projects.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : projects.isError && projects.data === undefined ? (
        <Button size="sm" className="self-start" onClick={() => void projects.refetch()}>Try again</Button>
      ) : selected !== null ? (
        <ProjectDetail key={selected.id} project={selected} onClose={() => openDetail(undefined)} />
      ) : (
        <>
          {search.project ? (
            <Alert variant="warn" title="Project unavailable">
              This project no longer exists or is not accessible in this workspace.
              <Button size="xs" variant="ghost" className="ml-2" onClick={() => openDetail(undefined)}>Back to projects</Button>
            </Alert>
          ) : null}
          <SettingsSection title="Workspace projects" description="Group resources and set project-level limits. Archived projects keep their existing resources.">
            <div className="flex flex-wrap items-center gap-2 px-5 py-3 sm:px-6">
              <label className="relative min-w-40 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-text-faint" aria-hidden />
                <Input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} className="h-8 pl-8 text-xs" placeholder="Search projects" aria-label="Search projects" />
              </label>
              <Button variant="ghost" size="icon-sm" aria-label="Refresh projects" onClick={() => void projects.refetch()}>
                <RefreshCw className={projects.isFetching ? 'animate-spin' : undefined} />
              </Button>
              <Button size="sm" onClick={() => void navigate({ search: { section: 'projects', create: 'project' } })}><Plus /> New project</Button>
            </div>
            {visible.length === 0 ? (
              <EmptyState icon={FolderKanban} title={items.length === 0 ? 'No projects yet' : 'No matching projects'}
                description={items.length === 0 ? 'Create a project to group your resources and manage limits.' : 'Try a different name, slug, or project ID.'} />
            ) : (
              <ul className="divide-y divide-border-subtle" aria-label="Projects">
                {visible.map((project) => (
                  <li key={project.id} className="flex min-w-0 items-center gap-3 px-5 py-3 sm:px-6">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-semibold text-text-primary" title={project.name}>{project.name}</span>
                        {project.isDefault ? <span className="shrink-0 text-xs text-text-muted">Default</span> : null}
                        {project.archivedAt !== null ? <span className="shrink-0 text-xs text-text-muted">Archived</span> : null}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-text-muted" title={`${project.slug} · ${describeLimits(project.limits)}`}>
                        <span className="font-mono text-xs">{project.slug}</span><span className="mx-1.5 text-text-faint">·</span>{describeLimits(project.limits)}
                      </p>
                    </div>
                    <Button variant="secondary" size="xs" className="shrink-0" aria-label={`Manage ${project.name}`} onClick={() => openDetail(project.id)}>Manage</Button>
                  </li>
                ))}
              </ul>
            )}
            <p className="px-5 py-2.5 text-xs text-text-faint sm:px-6" role="status">{needle ? `${visible.length} of ${items.length}` : items.length} project{items.length === 1 ? '' : 's'}</p>
          </SettingsSection>
        </>
      )}
      <CreateProjectDialog open={search.create === 'project' && workspaceId !== null} onOpenChange={(open) => { if (!open) closeCreate() }} isOrg={organizationId !== null} onCreated={(project) => void navigate({ search: { section: 'projects', project: project.id }, replace: true })} />
    </>
  )
}

function CreateProjectDialog({
  open,
  onOpenChange,
  isOrg,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  isOrg: boolean
  onCreated: (project: Project) => void
}) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [maxConcurrent, setMaxConcurrent] = useState('')
  const [spendCap, setSpendCap] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  function reset() {
    setName('')
    setSlug('')
    setMaxConcurrent('')
    setSpendCap('')
    setFormError(null)
  }

  const create = useMutation({
    mutationFn: (body: CreateProjectBody) => api.createProject(body),
    onSuccess: (project) => {
      reset()
      cacheProject(queryClient, project)
      onCreated(project)
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.listAll })
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.workspaces })
      toast.success(`Project ${project.name} created`)
    },
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    const trimmed = name.trim()
    if (trimmed.length < 2) {
      setFormError('Name needs at least 2 characters.')
      return
    }
    const built = buildLimits(maxConcurrent, spendCap, false)
    if (built.error !== null) {
      setFormError(built.error)
      return
    }
    setFormError(null)
    create.mutate({
      name: trimmed,
      ...(slug.trim() === '' ? {} : { slug: slug.trim() }),
      ...(built.limits === undefined ? {} : { limits: built.limits }),
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (create.isPending) return
        if (!next) { reset(); create.reset() }
        onOpenChange(next)
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            A project groups resources inside {isOrg ? 'this organization' : 'your personal workspace'}{' '}
            and carries its own access and ceilings.
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={submit}>
          <Field label="Name" required>
            {(control) => (
              <Input
                {...control}
                value={name}
                placeholder="Data pipeline"
                maxLength={100}
                disabled={create.isPending}
                onChange={(event) => setName(event.target.value)}
              />
            )}
          </Field>
          <Field
            label="Slug"
            hint="Optional. Lowercase letters, digits and hyphens; derived from the name when blank."
          >
            {(control) => (
              <Input
                {...control}
                value={slug}
                placeholder="data-pipeline"
                maxLength={63}
                spellCheck={false}
                autoComplete="off"
                disabled={create.isPending}
                onChange={(event) => setSlug(event.target.value)}
              />
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Concurrent machines" hint="Optional ceiling.">
              {(control) => (
                <Input
                  {...control}
                  inputMode="numeric"
                  value={maxConcurrent}
                  placeholder="No limit"
                  disabled={create.isPending}
                  onChange={(event) => setMaxConcurrent(event.target.value)}
                />
              )}
            </Field>
            <Field label={`Monthly resource budget (${CURRENCY})`} hint="Optional. Pauses compute at the budget; retained disks continue storage billing.">
              {(control) => (
                <Input
                  {...control}
                  inputMode="decimal"
                  value={spendCap}
                  placeholder="No cap"
                  disabled={create.isPending}
                  onChange={(event) => setSpendCap(event.target.value)}
                />
              )}
            </Field>
          </div>
          {formError === null ? null : (
            <Alert variant="danger" title="Check the form">
              {formError}
            </Alert>
          )}
          <Failure error={create.error} />
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={create.isPending}
              onClick={() => { reset(); create.reset(); onOpenChange(false) }}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || name.trim().length < 2}>
              {create.isPending ? <Spinner className="size-4" /> : <Plus />}
              {create.isPending ? 'Creating…' : 'Create project'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ProjectDetail({ project, onClose }: { project: Project; onClose: () => void }) {
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const queryClient = useQueryClient()
  const currentUserSub = useConsoleSessionStore((state) => state.userId)
  const currentScopeId = useConsoleSessionStore((state) => state.scopeId)
  const role = useConsoleSessionStore((state) => state.role)
  const canManage =
    !features.multiWorkspace ||
    (project.workspaceKind === 'personal' && (project.workspaceId === currentUserSub || project.workspaceId === currentScopeId)) ||
    role === 'owner' ||
    role === 'admin'
  const [name, setName] = useState(project.name)
  const [maxConcurrent, setMaxConcurrent] = useState(
    project.limits.maxConcurrentSandboxes === null ||
      project.limits.maxConcurrentSandboxes === undefined
      ? ''
      : String(project.limits.maxConcurrentSandboxes),
  )
  const [spendCap, setSpendCap] = useState(microsToInput(project.limits.monthlySpendCapMicros))
  const [formError, setFormError] = useState<string | null>(null)
  const archived = project.archivedAt !== null
  const search = useConsoleSearch<{ projectTab?: string }>()
  const navigate = useConsoleNavigate()
  const showMembersTab =
    features.projectMembers &&
    project.workspaceKind === 'organization' &&
    slots.projectMembersTab !== undefined
  const tab = showMembersTab ? search.projectTab ?? 'general' : 'general'
  const [confirmArchive, setConfirmArchive] = useState(false)

  const save = useMutation({
    mutationFn: (body: UpdateProjectBody) => api.updateProject(project.id, body),
    onSuccess: (updated) => {
      cacheProject(queryClient, updated)
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.listAll })
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(project.id) })
      toast.success(`Project ${updated.name} saved`)
    },
  })

  const archive = useMutation({
    mutationFn: () => api.archiveProject(project.id),
    onSuccess: (updated) => {
      cacheProject(queryClient, updated)
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.listAll })
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.workspaces })
      toast.success('Project archived')
      onClose()
    },
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!canManage) return
    const trimmed = name.trim()
    if (trimmed.length < 2) {
      setFormError('Name needs at least 2 characters.')
      return
    }
    const built = buildLimits(maxConcurrent, spendCap, true)
    if (built.error !== null) {
      setFormError(built.error)
      return
    }
    setFormError(null)
    save.mutate({ name: trimmed, limits: built.limits })
  }

  const busy = save.isPending || archive.isPending
  return (
    <div className="space-y-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button variant="ghost" size="xs" disabled={busy} onClick={onClose}><ChevronLeft /> All projects</Button>
        <span className="text-text-faint" aria-hidden>/</span>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary" title={project.name}>{project.name}</span>
        {project.isDefault ? <span className="text-xs text-text-muted">Default</span> : null}
        {archived ? <span className="text-xs text-text-muted">Archived</span> : null}
      </div>
      <Tabs value={tab} onValueChange={(next) => void navigate({ search: (previous) => ({ ...previous, projectTab: next as 'general' | 'access' }), replace: true })} className="space-y-4">
        {showMembersTab ? (
          <TabsList aria-label="Project settings"><TabsTrigger value="general" disabled={busy}>General</TabsTrigger><TabsTrigger value="access" disabled={busy}>Access</TabsTrigger></TabsList>
        ) : null}
        <TabsContent value="general" className="space-y-4">
          <SettingsSection title="Project details" description="Manage the name and resource limits for this project.">
            <form className="space-y-4 px-5 py-4 sm:px-6" onSubmit={submit}>
              <Field label="Name" required>
                {(control) => <Input {...control} value={name} maxLength={100} disabled={busy || archived || !canManage} onChange={(event) => setName(event.target.value)} />}
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Concurrent machines" hint="Leave blank for no project limit.">
                  {(control) => <Input {...control} inputMode="numeric" value={maxConcurrent} placeholder="No limit" disabled={busy || archived || !canManage} onChange={(event) => setMaxConcurrent(event.target.value)} />}
                </Field>
                {features.projectSpendCaps ? (
                  <Field label={`Monthly resource budget (${CURRENCY})`} hint="Pauses compute and blocks new resources at the budget. Retained disks continue storage billing. Leave blank for no budget.">
                    {(control) => <Input {...control} inputMode="decimal" value={spendCap} placeholder="No cap" disabled={busy || archived || !canManage} onChange={(event) => setSpendCap(event.target.value)} />}
                  </Field>
                ) : null}
              </div>
              {formError ? <Alert variant="danger" title="Check the form">{formError}</Alert> : null}
              <Failure error={save.error} />
              {!archived ? <div className="flex justify-end"><Button type="submit" size="sm" loading={save.isPending} disabled={busy || name.trim().length < 2}>Save changes</Button></div> : null}
            </form>
            <dl className="grid gap-3 px-5 py-3 text-xs sm:grid-cols-2 sm:px-6">
              <div className="min-w-0"><dt className="text-text-muted">Project ID</dt><dd className="mt-1 break-all font-mono text-text-secondary">{project.id}</dd></div>
              <div className="min-w-0"><dt className="text-text-muted">Slug</dt><dd className="mt-1 break-all font-mono text-text-secondary">{project.slug}</dd></div>
            </dl>
            {features.billing && slots.projectUsageRow ? slots.projectUsageRow(project.id) : null}
          </SettingsSection>
          {archived ? <p className="text-xs leading-5 text-text-muted">Archived {formatAbsolute(project.archivedAt ?? undefined)}. Existing resources continue until they are stopped.</p> : !project.isDefault ? (
            <div className="space-y-3 border-t border-border-subtle pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-52"><h3 className="text-sm font-medium text-text-primary">Archive project</h3><p className="mt-1 text-xs leading-5 text-text-muted">Stop new resources. Existing resources continue until stopped.</p></div>
                {!confirmArchive ? <Button variant="outline" size="sm" disabled={busy || !canManage} onClick={() => setConfirmArchive(true)}><Archive /> Archive project</Button> : null}
              </div>
              {confirmArchive ? (
                <Alert variant="warn" title={`Archive ${project.name}?`}>
                  This project will no longer accept new resources. You cannot restore it from the console.
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirmArchive(false)}>Cancel</Button>
                    <Button variant="danger" size="sm" disabled={busy || !canManage} loading={archive.isPending} onClick={() => archive.mutate()}>Confirm archive</Button>
                  </div>
                </Alert>
              ) : null}
              <Failure error={archive.error} />
            </div>
          ) : null}
        </TabsContent>
        {showMembersTab ? <TabsContent value="access">{slots.projectMembersTab!(project)}</TabsContent> : null}
      </Tabs>
    </div>
  )
}

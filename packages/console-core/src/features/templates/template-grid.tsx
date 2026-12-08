import { useTemplateBuildCapabilities } from '../../lib/api/core-hooks'
import { TemplateGettingStarted } from './template-guide'
import { ArrowRight, Globe, LockKeyhole, MoreHorizontal, Plus, RotateCw, Tag, Trash2 } from 'lucide-react'
import { useState } from 'react'

import { SetTemplateAliasBodySchema, type TemplateSummary } from '@corevelos/contract'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
import { BrandMark } from '../../components/brand-mark'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../../components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { Field } from '../../components/ui/field'
import { Input } from '../../components/ui/input'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { truncateId } from '../../lib/format'
import { isTemplateBuilding, templateName, templateSourceLabel, templateUpdateTime } from '../../lib/templates'
import { formatAppResources, type HostedCatalogApp, type UnifiedTemplateItem } from '../../lib/unified-templates'

/** Failure details live outside the grid so even very long errors cannot resize a card. */
function TemplateFailure({ template }: { template: TemplateSummary }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label={`View failure details for ${templateName(template)}`}
          title="View failure details"
          className="mt-0.5 shrink-0 rounded-sm bg-state-error-bg px-1.5 py-0.5 text-[0.75rem] font-medium leading-snug text-tone-danger transition-colors hover:bg-danger-500/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        >
          Failed
        </button>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%_-_2rem)] max-w-xl">
        <DialogHeader>
          <DialogTitle>{templateName(template)}</DialogTitle>
          <DialogDescription>This build failed. It cannot start a machine until a build succeeds.</DialogDescription>
        </DialogHeader>
        <p className="break-all font-mono text-xs text-text-faint">{template.templateId}</p>
        <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md bg-surface-sunken p-3 text-xs leading-5 text-text-secondary [overflow-wrap:anywhere]">
          {template.lastError || 'No failure details were reported. View the build status from the actions menu for more information.'}
        </pre>
        <p className="text-xs leading-5 text-text-muted">Prepare and capture a fresh build machine to create a new revision.</p>
      </DialogContent>
    </Dialog>
  )
}

function TemplateUpdatedAt({ template }: { template: TemplateSummary }) {
  const timestamp = templateUpdateTime(template)
  if (!timestamp) return <span className="ml-auto shrink-0 pl-1 text-[0.75rem] text-text-faint" title="No template modification time was recorded">Updated —</span>
  const date = new Date(timestamp)
  const full = date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'long' })
  return (
    <time dateTime={date.toISOString()} title={`Last template change: ${full}`} aria-label={`Last template change: ${full}`}
      className="ml-auto shrink-0 whitespace-nowrap pl-1 text-[0.75rem] tabular-nums text-text-muted">
      Updated {date.toLocaleString([], { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit' })}
    </time>
  )
}

function TemplatePublisher({ template }: { template: TemplateSummary }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-text-muted" title={templateSourceLabel(template)}>
      {template.source === 'platform' ? (
        <><BrandMark className="size-3.5 shrink-0" id={`template-${template.templateId}`} /><span>Corevelos</span></>
      ) : template.source === 'user' || template.kind === 'snapshot' ? (
        <><LockKeyhole className="size-3 shrink-0 text-text-faint" aria-hidden /><span className="truncate">Private{template.createdBy === 'velos' ? ' · Velos' : template.kind === 'snapshot' ? ' · Snapshot' : ''}</span></>
      ) : <span>Source unavailable</span>}
    </span>
  )
}

function AliasDialog({
  template,
  onOpenChange,
  onSubmit,
  busy,
}: {
  template: TemplateSummary | null
  onOpenChange: (open: boolean) => void
  onSubmit: (alias: string) => void
  busy: boolean
}) {
  const [alias, setAlias] = useState(template?.aliases[0] ?? '')
  const [error, setError] = useState<string>()

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = alias.trim()
    const parsed = SetTemplateAliasBodySchema.safeParse({ alias: trimmed })
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'That alias is not allowed.')
      return
    }
    setError(undefined)
    onSubmit(trimmed)
  }

  return (
    <Dialog
      open={template !== null}
      onOpenChange={(open) => {
        if (!open) {
          setAlias('')
          setError(undefined)
        }
        onOpenChange(open)
      }}
    >
      <DialogContent className="max-w-md">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Point an alias here</DialogTitle>
            <DialogDescription>
              An alias is a private name your workspace can use to start a machine.
              Each template can have one alias. Choose a name another template in this
              workspace is not already using.
            </DialogDescription>
          </DialogHeader>

          <div className="px-5 py-4">
            <Field
              label="Alias"
              hint="Lowercase letters, digits and hyphens. Leave empty to clear the alias."
              error={error}
            >
              {(control) => (
                <Input
                  {...control}
                  value={alias}
                  autoFocus
                  spellCheck={false}
                  placeholder="node-22-base"
                  onChange={(event) => setAlias(event.target.value)}
                />
              )}
            </Field>
            {template === null || template.aliases.length === 0 ? null : (
              <p className="pt-2 text-xs text-text-muted">
                Currently: <span className="font-mono">{template.aliases.join(', ')}</span>
              </p>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              {alias.trim() === '' ? 'Clear alias' : 'Set alias'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const cardShellClass =
  'group/template flex min-w-0 flex-col overflow-hidden rounded-md border border-border-subtle bg-surface-raised transition-colors hover:border-border-strong'
const cardBodyClass = 'flex-1 px-3 pt-2.5 pb-2'
const cardFooterClass =
  'mt-auto flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-border-subtle py-1 pr-1.5 pl-3'
const cardTitleClass =
  'line-clamp-2 min-w-0 text-sm font-semibold leading-snug text-text-primary [overflow-wrap:anywhere]'
const cardTypeBadgeClass = 'min-h-5 px-1.5 py-0 text-[0.75rem]'

function AppMeta({ app }: { app: HostedCatalogApp }) {
  const AccessIcon = app.access === 'private' ? LockKeyhole : Globe
  const resources = formatAppResources(app)
  const accessLabel = app.access === 'private' ? 'Private' : 'HTTPS'
  const summary = resources ? `${accessLabel} · ${resources}` : accessLabel
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-text-muted" title={summary}>
      <AccessIcon className="size-3 shrink-0 text-text-faint" aria-hidden />
      <span className="truncate">{summary}</span>
    </span>
  )
}

export function TemplateGrid({
  items,
  canDeployApps,
  canCreateVm = true,
  onDeployApp,
  onCreateVm,
  onBuildStarted,
}: {
  items: readonly UnifiedTemplateItem[]
  canDeployApps: boolean
  canCreateVm?: boolean
  onDeployApp: (app: HostedCatalogApp) => void
  onCreateVm?: (template: TemplateSummary) => void
  onBuildStarted: (templateId: string, buildId: string) => void
}) {
  const [aliasTarget, setAliasTarget] = useState<TemplateSummary | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<TemplateSummary | null>(null)
  const [deleteError, setDeleteError] = useState<{ title: string; hint?: string }>()

  const capabilities = useTemplateBuildCapabilities()
  const rebuild = useAction('template.rebuild', {
    onSuccess: (job) => onBuildStarted(job.templateId, job.buildId),
  })
  const alias = useAction('template.alias', {
    successMessage: (_result, input) =>
      input.alias === '' || input.alias === null ? 'Alias cleared.' : `Alias points at ${truncateId(input.templateId, 10, 4)}.`,
    onSuccess: () => setAliasTarget(null),
  })
  // The refusal is the useful part: a 409 names the sandbox still built on this
  // template, so the dialog stays open and repeats it instead of closing on a toast.
  const remove = useAction('template.delete', {
    notifyErrors: false,
    onSuccess: () => {
      setDeleteTarget(null)
      setDeleteError(undefined)
    },
    onError: (error) => setDeleteError(describeError(error)),
  })

  return (
    <>
      <ul aria-label="Templates" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-2.5">
        {items.map((item) => {
          if (item.kind === 'app') {
            const { app } = item
            return (
              <li key={item.id} className={cardShellClass}>
                <article className="flex min-w-0 flex-1 flex-col">
                  <div className={cardBodyClass}>
                    <div className="flex min-h-5 items-start gap-2">
                      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <h2 className="line-clamp-1 min-w-0 text-sm font-semibold leading-snug text-text-primary [overflow-wrap:anywhere]" title={app.name}>
                          {app.name}
                        </h2>
                        <span className="shrink-0 font-mono text-[0.75rem] leading-snug text-text-faint" title={`Version ${app.version}`}>
                          {app.version}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-start gap-1">
                        {!app.enabled ? (
                          <span
                            className="rounded-sm bg-surface-hover px-1.5 py-0.5 text-[0.75rem] font-medium leading-snug text-text-muted"
                            title="This app is currently unavailable"
                          >
                            Unavailable
                          </span>
                        ) : null}
                        <Badge variant="cyan" size="sm" className={cardTypeBadgeClass}>
                          App
                        </Badge>
                      </div>
                    </div>
                    <p className="mt-1.5 line-clamp-2 min-h-9 text-xs leading-snug text-text-muted" title={app.description}>
                      {app.description}
                    </p>
                  </div>
                  <div className={cardFooterClass}>
                    <AppMeta app={app} />
                    <Button
                      variant="ghost"
                      size="xs"
                      className="shrink-0 text-text-secondary"
                      disabled={!app.enabled || !canDeployApps}
                      aria-label={app.enabled ? `Deploy ${app.name}` : `${app.name} is unavailable`}
                      title={
                        !app.enabled
                          ? 'This app is currently unavailable.'
                          : !canDeployApps
                            ? 'Select an active project to deploy this app.'
                            : undefined
                      }
                      onClick={() => onDeployApp(app)}
                    >
                      {app.enabled ? (
                        <>
                          Deploy <ArrowRight className="size-3.5" aria-hidden />
                        </>
                      ) : (
                        'Unavailable'
                      )}
                    </Button>
                  </div>
                </article>
              </li>
            )
          }

          const { template } = item
          const ready = template.status.toUpperCase() === 'READY'
          const active = isTemplateBuilding(template.status)
          const failed = ['FAILED', 'ERROR'].includes(template.status.toUpperCase())
          const name = templateName(template)
          return (
            <li key={item.id} className={cardShellClass}>
              <article className="flex min-w-0 flex-1 flex-col">
                <div className={cardBodyClass}>
                  <div className="flex min-h-8 items-start gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-1.5">
                      <h2 className={cardTitleClass} title={name}>{name}</h2>
                      {failed ? <TemplateFailure template={template} /> : null}
                    </div>
                    <div className="flex shrink-0 items-start gap-1">
                      <Badge variant="neutral" size="sm" className={cardTypeBadgeClass}>
                        {template.kind === 'snapshot' ? 'Snapshot' : 'Image'}
                      </Badge>
                      {template.canManage === true || (template.source === 'user' && template.jobId) ? <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-xs" className="-mt-0.5 -mr-1 shrink-0" aria-label={`Actions for ${name}`}>
                            <MoreHorizontal className="size-4" aria-hidden />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {onCreateVm ? (
                            <>
                              <DropdownMenuItem disabled={!ready || !canCreateVm} onSelect={() => onCreateVm(template)}>
                                <Plus className="size-3.5" aria-hidden /> Create VM from template
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                            </>
                          ) : null}
                          {template.source === 'user' && template.jobId ? <DropdownMenuItem onSelect={() => onBuildStarted(template.templateId, template.jobId!)}>
                            <RotateCw className="size-3.5" aria-hidden /> View build status
                          </DropdownMenuItem> : null}
                          <DropdownMenuItem disabled={capabilities.data?.ociImport !== true || template.canManage !== true || active || rebuild.isPending} onSelect={() => rebuild.mutate({ templateId: template.templateId })}>
                            <RotateCw className="size-3.5" aria-hidden /> Rebuild from the same spec
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={template.canManage !== true || template.status.toUpperCase() !== 'READY'} onSelect={() => setAliasTarget(template)}>
                            <Tag className="size-3.5" aria-hidden /> {template.aliases.length === 0 ? 'Set an alias' : 'Change the alias'}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem disabled={template.canManage !== true || active} className="text-tone-danger" onSelect={() => { setDeleteError(undefined); setDeleteTarget(template) }}>
                            <Trash2 className="size-3.5" aria-hidden /> Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu> : null}
                    </div>
                  </div>
                  <div className="flex min-h-6 min-w-0 items-center gap-1">
                    <span className="truncate font-mono text-[0.75rem] leading-snug text-text-faint" title={template.templateId}>{template.templateId}</span>
                    <CopyButton
                      value={template.templateId}
                      label={`image ID for ${name}`}
                      title="Copy image ID"
                      className="size-[1.375rem] shrink-0 transition-opacity [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover/template:pointer-events-auto group-hover/template:opacity-100 group-focus-within/template:pointer-events-auto group-focus-within/template:opacity-100 [&_svg]:size-3!"
                    />
                    <TemplateUpdatedAt template={template} />
                  </div>
                </div>
                <div className={cardFooterClass}>
                  <TemplatePublisher template={template} />
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <TemplateGettingStarted
                      template={template}
                      canCreateVm={canCreateVm}
                      onCreateVm={onCreateVm}
                    />
                    {onCreateVm ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="shrink-0 text-text-primary"
                        disabled={!ready || !canCreateVm}
                        aria-label={`Create VM from ${name}`}
                        title={
                          !ready
                            ? 'This template is not ready to launch a VM yet.'
                            : !canCreateVm
                              ? 'Unarchive or select an active project to create a VM.'
                              : undefined
                        }
                        onClick={() => onCreateVm(template)}
                      >
                        Create VM <ArrowRight className="size-3.5" aria-hidden />
                      </Button>
                    ) : null}
                  </div>
                </div>
              </article>
            </li>
          )
        })}
      </ul>

      <AliasDialog
        key={aliasTarget?.templateId ?? 'none'}
        template={aliasTarget}
        busy={alias.isPending}
        onOpenChange={(open) => {
          if (!open) setAliasTarget(null)
        }}
        onSubmit={(value) => {
          if (aliasTarget !== null) alias.mutate({ templateId: aliasTarget.templateId, alias: value })
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null)
            setDeleteError(undefined)
          }
        }}
        title="Delete this image?"
        confirmLabel="Delete image"
        busy={remove.isPending}
        description={
          <span className="flex flex-col gap-2">
            <span>
              <span className="font-mono text-text-primary">{deleteTarget?.templateId}</span> goes
              from the registry, and the rootfs artifact behind it is reclaimed. Machines already
              running keep running; nothing new can start from it.
            </span>
            {deleteError === undefined ? null : (
              <Alert variant="danger" title={deleteError.title}>
                {deleteError.hint ??
                  'A machine still uses this image. Delete those machines first, then try again.'}
              </Alert>
            )}
          </span>
        }
        onConfirm={() => {
          if (deleteTarget !== null) remove.mutate({ templateId: deleteTarget.templateId })
        }}
      />
    </>
  )
}

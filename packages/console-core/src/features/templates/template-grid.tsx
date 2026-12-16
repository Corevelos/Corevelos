import { useTemplateBuildCapabilities } from '../../lib/api/core-hooks'
import { ArrowRight, Globe, Info, LockKeyhole, MoreHorizontal, Plus, RotateCw, Tag, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { SetTemplateAliasBodySchema, type TemplateSummary } from '@corevelos/contract'

import { ConfirmDialog } from '../../components/confirm-dialog'
import { Alert } from '../../components/ui/alert'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { CopyButton } from '../../components/ui/copy-button'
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
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { useCoreAction as useAction } from '../../lib/actions/core-use-action'
import { describeError } from '../../lib/api/errors'
import { truncateId } from '../../lib/format'
import {
  resolveAppIconId,
  resolveTemplateIconId,
  templateCardDescription,
  templateCategoryHint,
  type TemplateIconId,
} from '../../lib/template-icons'
import { isTemplateBuilding, templateName, templateSourceLabel, templateUpdateTime } from '../../lib/templates'
import { formatAppResources, type HostedCatalogApp, type UnifiedTemplateItem } from '../../lib/unified-templates'
import { cn } from '../../lib/utils'
import { useUsageGuard } from '../../runtime/console-context'
import { TemplateIconTile } from './template-icons'

/** Failure details live outside the grid so even very long errors cannot resize a card. */
function TemplateFailure({ template }: { template: TemplateSummary }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label={`View failure details for ${templateName(template)}`}
          title="View failure details"
          className="shrink-0 rounded-sm bg-state-error-bg px-1.5 py-0.5 text-[0.7rem] font-medium leading-snug text-tone-danger transition-colors hover:bg-danger-500/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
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

/**
 * Hover-and-click info popover for a catalog app or machine image card.
 *
 * Hovering reveals the full description and structured metadata with a short
 * leave grace period so pointer users can move onto the popover safely
 * (WCAG 1.4.13); clicking pins it open for keyboard, touch, or copying IDs.
 */
function CardInfoButton({
  title,
  iconId,
  tone,
  badge,
  description,
  children,
}: {
  title: string
  iconId: TemplateIconId
  tone: 'app' | 'image' | 'snapshot'
  badge?: ReactNode
  description: string
  children?: ReactNode
}) {
  const [hoverOpen, setHoverOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const open = pinned || hoverOpen

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const scheduleClose = () => {
    if (pinned) return
    cancelClose()
    closeTimer.current = setTimeout(() => {
      setHoverOpen(false)
      closeTimer.current = null
    }, 150)
  }

  useEffect(() => () => cancelClose(), [])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        cancelClose()
        if (!next) {
          setPinned(false)
          setHoverOpen(false)
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-card-info-trigger
          aria-label={`Details for ${title}`}
          aria-expanded={open}
          onMouseEnter={() => {
            cancelClose()
            setHoverOpen(true)
          }}
          onMouseLeave={scheduleClose}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            cancelClose()
            setPinned((prev) => {
              const next = !prev
              if (!next) setHoverOpen(false)
              return next
            })
          }}
          className={cn(
            'inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-text-faint transition-colors',
            'hover:bg-surface-hover hover:text-text-primary',
            'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
            open && 'bg-surface-hover text-text-primary',
          )}
        >
          <Info className="size-3.5" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-80 rounded-lg border border-border-default bg-secondary-bg p-3.5 text-xs shadow-overlay ring-0"
      >
        <div className="flex items-start gap-2.5">
          <TemplateIconTile id={iconId} size="sm" tone={tone} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-sm font-semibold text-text-primary" title={title}>
                {title}
              </p>
              {badge}
            </div>
            <p className="mt-1.5 leading-relaxed text-text-secondary">{description}</p>
          </div>
        </div>
        {children ? (
          <div className="mt-3 space-y-1.5 border-t border-border-subtle pt-2.5 text-[0.72rem] text-text-muted">
            {children}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

function TemplateUpdatedAt({ template, hidePlaceholder = false }: { template: TemplateSummary; hidePlaceholder?: boolean }) {
  const timestamp = templateUpdateTime(template)
  if (!timestamp) {
    if (hidePlaceholder) return null
    return (
      <span className="truncate text-xs text-text-faint" title="No template modification time was recorded">
        Updated —
      </span>
    )
  }
  const date = new Date(timestamp)
  const full = date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'long' })
  return (
    <time
      dateTime={date.toISOString()}
      title={`Last template change: ${full}`}
      aria-label={`Last template change: ${full}`}
      className="truncate whitespace-nowrap text-xs tabular-nums text-text-muted"
    >
      Updated {date.toLocaleDateString([], { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })}
    </time>
  )
}

function TemplatePublisher({ template }: { template: TemplateSummary }) {
  if (template.source !== 'user' && template.kind !== 'snapshot') return null
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-text-muted" title="Private">
      <LockKeyhole className="size-3 shrink-0 text-text-faint" aria-hidden />
      <span className="truncate">Private</span>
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
  'group/template flex min-w-0 flex-col overflow-hidden rounded-md border border-border-subtle bg-secondary-bg transition-[border-color,background-color] duration-150 hover:border-border-strong hover:bg-secondary-bg-hover/40 focus-within:border-border-strong'
const cardBodyClass = 'flex flex-1 items-center gap-3 px-3.5 py-3.5'
const cardFooterClass =
  'mt-auto flex min-h-10 min-w-0 items-center justify-between gap-2 border-t border-border-subtle bg-surface-sunken/35 py-1.5 pr-2 pl-3.5'
const cardTitleClass =
  'truncate text-sm font-semibold tracking-[-0.012em] leading-snug text-text-primary'
const cardTypeBadgeClass = 'min-h-[1.125rem] px-1.5 py-0 text-[0.6875rem] leading-none'
const cardCtaClass =
  'group/cta h-7 shrink-0 rounded-md border border-transparent px-2.5 text-xs font-medium text-text-primary transition-colors group-hover/template:border-border-subtle group-hover/template:bg-surface-hover/80 hover:border-border-default! hover:bg-surface-active! disabled:group-hover/template:border-transparent disabled:group-hover/template:bg-transparent'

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
  const guardUsage = useUsageGuard()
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
      <ul
        aria-label="Templates"
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17.5rem),1fr))] gap-3"
      >
        {items.map((item) => {
          if (item.kind === 'app') {
            const { app } = item
            const iconId = resolveAppIconId(app)
            const resources = formatAppResources(app)
            return (
              <li key={item.id} className={cardShellClass}>
                <article className="@container flex min-w-0 flex-1 flex-col">
                  <header className={cardBodyClass}>
                    <TemplateIconTile id={iconId} tone="app" />
                    <div className="min-w-0 flex-1">
                      <h2 className={cardTitleClass} title={app.name}>
                        {app.name}
                      </h2>
                      <div className="mt-1 flex min-w-0 items-center gap-1.5">
                        <Badge variant="cyan" size="sm" className={cardTypeBadgeClass}>
                          App
                        </Badge>
                        <span
                          className="truncate font-mono text-[0.72rem] leading-none text-text-faint"
                          title={`Version ${app.version}`}
                        >
                          {app.version}
                        </span>
                        {!app.enabled ? (
                          <span
                            className="shrink-0 rounded-sm bg-surface-hover px-1.5 py-0.5 text-[0.6875rem] font-medium leading-none text-text-muted"
                            title="This app is currently unavailable"
                          >
                            Unavailable
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="-mt-0.5 -mr-1 flex shrink-0 items-center gap-0.5 self-start">
                      <CardInfoButton
                        title={app.name}
                        iconId={iconId}
                        tone="app"
                        badge={
                          <span className="shrink-0 font-mono text-[0.7rem] text-text-faint">
                            {app.version}
                          </span>
                        }
                        description={app.description}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-text-faint">Access</span>
                          <span className="text-text-secondary">
                            {app.access === 'private' ? 'Private connector' : 'Public HTTPS'} · :{app.port}
                          </span>
                        </div>
                        {resources ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-text-faint">Minimum compute</span>
                            <span className="font-mono text-text-secondary">{resources}</span>
                          </div>
                        ) : null}
                      </CardInfoButton>
                    </div>
                  </header>
                  <footer className={cardFooterClass}>
                    <AppMeta app={app} />
                    <Button
                      variant="ghost"
                      size="xs"
                      className={cardCtaClass}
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
                          Deploy <ArrowRight className="size-3.5 transition-transform motion-safe:group-hover/cta:translate-x-0.5" aria-hidden />
                        </>
                      ) : (
                        'Unavailable'
                      )}
                    </Button>
                  </footer>
                </article>
              </li>
            )
          }

          const { template } = item
          const ready = template.status.toUpperCase() === 'READY'
          const active = isTemplateBuilding(template.status)
          const failed = ['FAILED', 'ERROR'].includes(template.status.toUpperCase())
          const name = templateName(template)
          const iconId = resolveTemplateIconId(template)
          const description = templateCardDescription(template)
          const categoryHint = templateCategoryHint(template)
          const isPrivate = template.source === 'user' || template.kind === 'snapshot'
          const hasTimestamp = Boolean(templateUpdateTime(template))
          const canManageMenu = template.canManage === true || (template.source === 'user' && Boolean(template.jobId))
          const primaryAlias = template.aliases[0]
          const tone = template.kind === 'snapshot' ? 'snapshot' : 'image'

          return (
            <li key={item.id} className={cardShellClass}>
              <article className="@container flex min-w-0 flex-1 flex-col">
                <header className={cardBodyClass}>
                  <TemplateIconTile id={iconId} tone={tone} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <h2 className={cardTitleClass} title={name}>{name}</h2>
                    </div>
                    <div className="mt-1 flex min-w-0 items-center gap-1.5">
                      <Badge variant="neutral" size="sm" className={cardTypeBadgeClass}>
                        {template.kind === 'snapshot' ? 'Snapshot' : 'Image'}
                      </Badge>
                      {failed ? (
                        <TemplateFailure template={template} />
                      ) : active ? (
                        <span
                          className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-state-pausing-bg px-1.5 py-0.5 text-[0.6875rem] font-medium leading-none text-state-pausing"
                          title={`Status: ${template.status}`}
                        >
                          <span
                            className="size-1.5 rounded-full bg-state-pausing motion-safe:animate-pulse-state"
                            aria-hidden="true"
                          />
                          Building
                        </span>
                      ) : categoryHint ? (
                        <span className="truncate text-[0.72rem] leading-none text-text-faint">
                          {categoryHint}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="-mt-0.5 -mr-1 flex shrink-0 items-center gap-0.5 self-start">
                    <CardInfoButton
                      title={name}
                      iconId={iconId}
                      tone={tone}
                      badge={
                        <Badge variant="neutral" size="sm" className={cardTypeBadgeClass}>
                          {template.kind === 'snapshot' ? 'Snapshot' : 'Image'}
                        </Badge>
                      }
                      description={description}
                    >
                      {primaryAlias ? (
                        <div className="flex items-center justify-between gap-2">
                          <span className="shrink-0 text-text-faint">Alias</span>
                          <span className="flex min-w-0 items-center gap-1">
                            <code className="truncate font-mono text-text-secondary" title={primaryAlias}>
                              {primaryAlias}
                            </code>
                            <CopyButton
                              value={primaryAlias}
                              label={`alias for ${name}`}
                              title="Copy alias"
                              className="size-5 shrink-0 [&_svg]:size-3!"
                            />
                          </span>
                        </div>
                      ) : null}
                      <div className="flex items-center justify-between gap-2">
                        <span className="shrink-0 text-text-faint">Image ID</span>
                        <span className="flex min-w-0 items-center gap-1">
                          <code className="truncate font-mono text-text-secondary" title={template.templateId}>
                            {truncateId(template.templateId, 12, 6)}
                          </code>
                          <CopyButton
                            value={template.templateId}
                            label={`image ID for ${name}`}
                            title="Copy image ID"
                            className="size-5 shrink-0 [&_svg]:size-3!"
                          />
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="shrink-0 text-text-faint">Source</span>
                        <span className="truncate text-text-secondary">{templateSourceLabel(template)}</span>
                      </div>
                    </CardInfoButton>
                    {canManageMenu ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-xs" className="size-7 shrink-0 text-text-faint hover:text-text-primary" aria-label={`Actions for ${name}`}>
                            <MoreHorizontal className="size-3.5" aria-hidden />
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
                          {template.source === 'user' && template.jobId ? (
                            <DropdownMenuItem onSelect={() => onBuildStarted(template.templateId, template.jobId!)}>
                              <RotateCw className="size-3.5" aria-hidden /> View build status
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuItem
                            disabled={capabilities.data?.ociImport !== true || template.canManage !== true || active || rebuild.isPending}
                            onSelect={() => {
                              if (!guardUsage('build-template')) return
                              rebuild.mutate({ templateId: template.templateId })
                            }}
                          >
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
                      </DropdownMenu>
                    ) : null}
                  </div>
                </header>
                <footer className={cardFooterClass}>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <TemplatePublisher template={template} />
                    {isPrivate && hasTimestamp ? (
                      <span className="text-text-faint" aria-hidden="true">·</span>
                    ) : null}
                    <TemplateUpdatedAt template={template} hidePlaceholder={isPrivate} />
                  </div>
                  {onCreateVm ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className={cardCtaClass}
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
                      Create VM <ArrowRight className="size-3.5 transition-transform motion-safe:group-hover/cta:translate-x-0.5" aria-hidden />
                    </Button>
                  ) : null}
                </footer>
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

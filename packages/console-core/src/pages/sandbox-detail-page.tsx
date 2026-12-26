import { PageShell } from '../components/layout/page'
import { useConsoleFeatures } from '../runtime/console-context'
import { ConsoleLink as Link, useConsoleNavigate } from '../runtime/console-link'
import {
  Activity,
  ArrowLeft,
  Camera,
  CirclePlay,
  FileCode,
  Globe,
  Info,
  KeyRound,
  ListTree,
  Monitor,
  PackageX,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { Suspense, lazy, useEffect, useState } from 'react'
import { Group, Panel, Separator as PanelSeparator } from 'react-resizable-panels'
import { z } from 'zod'

import { ErrorAlert } from '../components/ui/error-alert'
import { Button } from '../components/ui/button'
import { toolbarControlClassName } from '../components/ui/control-styles'
import { CopyButton } from '../components/ui/copy-button'
import { EmptyState } from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import { Spinner } from '../components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import { Tooltip } from '../components/ui/tooltip'
import { FileExplorer } from '../features/sandboxes/file-explorer'
import { Inspector } from '../features/sandboxes/inspector'
import { SandboxActionsMenu } from '../features/sandboxes/sandbox-actions'
import { Lifetime, StateBadge } from '../features/sandboxes/sandbox-state'
import { SnapshotsPanel } from '../features/sandboxes/snapshots-panel'
import { SshAccessPanel } from '../features/sandboxes/ssh-access-panel'
import { isNotFound } from '../lib/api/errors'
import { useGuestRoots, useSandbox } from '../lib/api/core-hooks'
import { truncateId } from '../lib/format'
import { isDesktopCuaSandbox } from '../lib/templates'
import { WorkspaceSearchSchema } from '../lib/core-url-state'
import { cn } from '../lib/utils'

/**
 * One sandbox, up close.
 *
 * `?tab=` and `?file=` are search params rather than component state because they are
 * the two things an operator shares in a message — "look at the traceback in
 * /home/user/app.py" is a link, not a set of instructions. That is console guardrail
 * 2, and it also makes the browser's Back button do the obvious thing.
 *
 * The terminal mounts on its first visit and then remains force-mounted. It owns an
 * xterm instance, scrollback and command history in memory, so unmounting it on a tab
 * switch would throw away work. Opening Overview never starts a shell. Other panels
 * are cheap to
 * rebuild and is unmounted, which matters most for metrics: its sampling loop should
 * stop when it is not being watched.
 *
 * A 404 is not an error state here. Sandboxes are reclaimed on a timeout by design,
 * so "this one is gone" is an expected outcome and gets a page that says so, not a
 * red alert suggesting the console is broken.
 */

/*
 * Monaco and recharts are loaded per tab, not per route. Both are heavy — the editor
 * alone is over 4 MB — and neither is on screen when the workspace opens, so making
 * them static imports would have the terminal wait on an editor nobody asked for.
 * `lazy` wants a default export, hence the re-shaping; the tab bodies unmount on
 * switch, so the import is triggered by the first visit to the tab and cached after.
 */
const EditorPanel = lazy(() =>
  import('../features/sandboxes/editor-panel').then((m) => ({ default: m.EditorPanel })),
)
const RunnerPanel = lazy(() =>
  import('../features/sandboxes/runner-panel').then((m) => ({ default: m.RunnerPanel })),
)
const ProcessesPanel = lazy(() =>
  import('../features/sandboxes/processes-panel').then((m) => ({ default: m.ProcessesPanel })),
)
const MetricsPanel = lazy(() =>
  import('../features/sandboxes/metrics-panel').then((m) => ({ default: m.MetricsPanel })),
)
const PreviewPanel = lazy(() =>
  import('../features/sandboxes/preview-panel').then((m) => ({ default: m.PreviewPanel })),
)
const DesktopPanel = lazy(() =>
  import('../features/sandboxes/desktop-panel').then((m) => ({ default: m.DesktopPanel })),
)
const MachineOverview = lazy(() => import('../features/sandboxes/machine-overview').then(m => ({ default: m.MachineOverview })))
const TerminalPanel = lazy(() => import('../features/sandboxes/terminal-panel').then(m => ({ default: m.TerminalPanel })))

/** Shown while a tab's code is in flight. Labelled, because it is the only signal. */
function PanelLoading() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Spinner label="Loading panel" />
    </div>
  )
}


type WorkspaceTab = z.infer<typeof WorkspaceSearchSchema>['tab']

const TABS: readonly { value: WorkspaceTab; label: string; icon: typeof Info }[] = [
  { value: 'overview', label: 'Overview', icon: Info },
  { value: 'desktop', label: 'Desktop', icon: Monitor },
  { value: 'metrics', label: 'Metrics', icon: Activity },
  { value: 'terminal', label: 'Terminal', icon: TerminalIcon },
  { value: 'ssh', label: 'SSH', icon: KeyRound },
  { value: 'files', label: 'Files', icon: FileCode },
  { value: 'code', label: 'Run code', icon: CirclePlay },
  { value: 'processes', label: 'Processes', icon: ListTree },
  { value: 'preview', label: 'Preview', icon: Globe },
  { value: 'snapshots', label: 'Snapshots', icon: Camera },
  { value: 'inspect', label: 'Details', icon: Info },
]

/** The explorer's root has to be discovered before the tree can open anywhere. */
function ExplorerPane({
  sandboxId,
  paused,
  selectedPath,
  onSelect,
  onClearSelection,
}: {
  sandboxId: string
  paused: boolean
  selectedPath: string | null
  onSelect: (path: string) => void
  onClearSelection: () => void
}) {
  const roots = useGuestRoots(sandboxId, { enabled: !paused })

  if (paused) {
    return (
      <div className="p-3 text-xs leading-relaxed text-text-muted">
        Machine is paused. Resume it to browse or edit files.
      </div>
    )
  }

  if (roots.isPending) {
    return (
      <div className="flex flex-col gap-2 p-3">
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className="h-5 w-full" />
        ))}
      </div>
    )
  }

  if (roots.isError) {
    return (
      <div className="p-3">
        <ErrorAlert error={roots.error} />
      </div>
    )
  }

  const root = roots.data?.cwd ?? roots.data?.home
  if (root === undefined) return null

  return (
    <FileExplorer
      sandboxId={sandboxId}
      root={root}
      selectedPath={selectedPath}
      onSelect={onSelect}
      onClearSelection={onClearSelection}
    />
  )
}

export type SandboxDetailSearch = z.infer<typeof WorkspaceSearchSchema>

export function SandboxDetailPage({
  sandboxId,
  search,
}: {
  sandboxId: string
  search: SandboxDetailSearch
}) {
  const { tab, file } = search
  const navigate = useConsoleNavigate()
  const features = useConsoleFeatures()
  const query = useSandbox(sandboxId)
  // Only the CUA desktop template ships the port-6080 Desktop Studio, so the tab
  // is absent for every other template. A shared `?tab=desktop` link falls back
  // to the workspace's default terminal tab instead of an empty panel.
  const showDesktopTab = query.data !== undefined && isDesktopCuaSandbox(query.data)
  const activeTab: WorkspaceTab = tab === 'desktop' && query.data !== undefined && !showDesktopTab
    ? 'terminal'
    : tab
  const [terminalFor, setTerminalFor] = useState<string | undefined>(tab === 'terminal' ? sandboxId : undefined)
  useEffect(() => { if (activeTab === 'terminal') setTerminalFor(sandboxId) }, [activeTab, sandboxId])

  useEffect(() => {
    if (query.data !== undefined && tab === 'desktop' && !showDesktopTab) {
      void navigate({ search: (previous) => ({ ...previous, tab: 'terminal' }), replace: true })
    }
  }, [navigate, query.data, showDesktopTab, tab])

  const setTab = (next: string) => {
    void navigate({
      search: (previous) => ({ ...previous, tab: next as WorkspaceTab }),
      replace: true,
    })
  }

  const clearOpenFile = () => {
    void navigate({ search: (previous) => ({ ...previous, file: undefined }), replace: true })
  }

  const openFile = (path: string) => {
    // Opening a file switches to the editor: selecting in the tree and then having
    // to find the tab would be a two-step version of one intention.
    void navigate({ search: (previous) => ({ ...previous, tab: 'files', file: path }) })
  }

  if (query.isPending) {
    return (
      <div className="flex h-full flex-col gap-3 p-6">
        <Skeleton className="h-8 w-72" />
        <Skeleton className="h-8 w-full max-w-md" />
        <Skeleton className="min-h-0 flex-1 w-full" />
      </div>
    )
  }

  if (query.isError && isNotFound(query.error)) {
    return (
      <EmptyState
        className="h-full"
        icon={PackageX}
        title="This machine was cleaned up or removed"
        description={
          features.billing ? (
            <>
              <span className="font-mono text-text-secondary">{sandboxId}</span> is no longer
              active. Temporary trial machines stop automatically — add credits in Billing for
              unlimited uptime and persistent storage.
            </>
          ) : (
            <>
              <span className="font-mono text-text-secondary">{sandboxId}</span> is no longer
              available in this workspace.
            </>
          )
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {features.billing ? (
              <Button variant="primary" size="sm" asChild>
                <Link to="/billing">Add credits in Billing</Link>
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" asChild>
              <Link to="/machines">
                <ArrowLeft />
                Back to machines
              </Link>
            </Button>
          </div>
        }
      />
    )
  }

  const sandbox = query.data
  if (query.isError && sandbox === undefined) {
    return (
      <div className="p-6">
        <ErrorAlert error={query.error} />
      </div>
    )
  }

  if (sandbox === undefined) return null
  const pollError = query.isError ? query.error : undefined
  const name = sandbox.metadata.name?.trim()
  const paused = sandbox.state === 'paused' || sandbox.state === 'pausing'

  return (
    <PageShell>
      <header className="flex min-h-16 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border-subtle bg-surface-base px-4 py-3">
        <Button variant="ghost" size="icon-sm" className={toolbarControlClassName} aria-label="Back to machines" asChild>
          <Link to="/machines">
            <ArrowLeft />
          </Link>
        </Button>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <Tooltip content={name ? `${name} · ${sandbox.sandboxId}` : sandbox.sandboxId}>
              <h1 className={cn('min-w-0 truncate text-xl font-semibold tracking-tight text-text-primary', !name && 'font-mono')}>
                {name || truncateId(sandbox.sandboxId, 16, 6)}
              </h1>
            </Tooltip>
            <CopyButton value={sandbox.sandboxId} label="machine ID" className={toolbarControlClassName} />
            <span className="shrink-0"><StateBadge state={sandbox.state} /></span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
            <span className="min-w-0 truncate" title={sandbox.template}>
              Template <span className="font-mono text-text-secondary">{sandbox.template}</span>
            </span>
            <span className="shrink-0"><Lifetime sandbox={sandbox} /></span>
          </div>
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          <SandboxActionsMenu
            sandbox={sandbox}
            triggerClassName={toolbarControlClassName}
            onDeleted={() => void navigate({ to: '/machines', search: {} })}
          />
        </div>
      </header>

      {pollError !== undefined ? (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-surface-base px-4 py-2">
          <ErrorAlert error={pollError} className="min-w-0 flex-1" />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : null}

      <Tabs value={activeTab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 overflow-x-auto border-b border-border-subtle bg-surface-base px-4 py-2">
          <TabsList variant="workspace" aria-label="Machine tools">
            {(showDesktopTab ? TABS : TABS.filter(({ value }) => value !== 'desktop')).map(({ value, label, icon: Icon }) => (
              <TabsTrigger key={value} value={value} variant="workspace">
                <Icon />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <div className="flex min-h-0 flex-1 flex-col bg-surface-base">
          <TabsContent value="overview" className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
            <Suspense fallback={<PanelLoading />}><MachineOverview sandbox={sandbox} /></Suspense>
          </TabsContent>
          {showDesktopTab ? (
            <TabsContent value="desktop" className="flex min-h-0 flex-1 flex-col">
              <Suspense fallback={<PanelLoading />}>
                <DesktopPanel sandboxId={sandbox.sandboxId} paused={paused} autoResume={sandbox.autoResume} />
              </Suspense>
            </TabsContent>
          ) : null}
          {/*
           * After the first Terminal visit, force-mounted and hidden by `data-[state=inactive]`.
           * rule. The xterm host is 0×0 while hidden, which the panel's ResizeObserver
           * is written to expect.
           */}
          {activeTab === 'terminal' || terminalFor === sandboxId ? <TabsContent value="terminal" forceMount className="flex min-h-0 flex-1 flex-col">
            <Suspense fallback={<PanelLoading />}><TerminalPanel sandboxId={sandbox.sandboxId} paused={paused} /></Suspense>
          </TabsContent> : null}

          <TabsContent value="files" className="flex min-h-0 flex-1">
            {/* Resizable rather than fixed: guest paths are long, and how much of one
                is readable should be the operator's call, not a chosen pixel width. */}
            <Group orientation="horizontal" className="min-h-0 flex-1">
              <Panel defaultSize="26" minSize="14" collapsible collapsedSize={0}>
                <div className="h-full min-h-0 overflow-y-auto">
                  <ExplorerPane
                    sandboxId={sandbox.sandboxId}
                    paused={paused}
                    selectedPath={file ?? null}
                    onSelect={openFile}
                    onClearSelection={clearOpenFile}
                  />
                </div>
              </Panel>

              <PanelSeparator className="w-px bg-border-subtle transition-colors data-[separator]:hover:bg-border-default" />

              <Panel minSize="30">
                <Suspense fallback={<PanelLoading />}>
                  <EditorPanel sandboxId={sandbox.sandboxId} path={file ?? null} />
                </Suspense>
              </Panel>
            </Group>
          </TabsContent>

          <TabsContent value="code" className="flex min-h-0 flex-1 flex-col">
            <Suspense fallback={<PanelLoading />}>
              <RunnerPanel sandboxId={sandbox.sandboxId} paused={paused} />
            </Suspense>
          </TabsContent>

          <TabsContent value="processes" className="flex min-h-0 flex-1 flex-col">
            <Suspense fallback={<PanelLoading />}>
              <ProcessesPanel sandboxId={sandbox.sandboxId} paused={paused} />
            </Suspense>
          </TabsContent>

          <TabsContent value="ssh" className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
            <SshAccessPanel
              sandboxId={sandbox.sandboxId}
              paused={paused}
              autoResume={sandbox.autoResume}
            />
          </TabsContent>

          <TabsContent value="metrics" className="flex min-h-0 flex-1 flex-col">
            <Suspense fallback={<PanelLoading />}>
              <MetricsPanel sandboxId={sandbox.sandboxId} paused={paused} />
            </Suspense>
          </TabsContent>

          <TabsContent value="preview" className="flex min-h-0 flex-1 flex-col">
            <Suspense fallback={<PanelLoading />}>
              <PreviewPanel sandboxId={sandbox.sandboxId} paused={paused} />
            </Suspense>
          </TabsContent>

          <TabsContent value="snapshots" className="flex min-h-0 flex-1 flex-col">
            <SnapshotsPanel sandbox={sandbox} />
          </TabsContent>

          <TabsContent value="inspect" className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
              <Inspector sandbox={sandbox} />
            </div>
          </TabsContent>
        </div>
      </Tabs>
    </PageShell>
  )
}

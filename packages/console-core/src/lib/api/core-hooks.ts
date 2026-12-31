import { templatePollInterval } from '../templates'
import {
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseInfiniteQueryResult,
  type InfiniteData,
  type UseQueryResult,
} from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'

import {
  DEFAULT_LIMITS,
  type ApiKeyInfo,
  type BulkKillSandboxesBodyInput,
  type BulkKillSandboxesResponse,
  type BulkSandboxActionBodyInput,
  type BulkSandboxActionResponse,
  type CodeLanguagesResponse,
  type CreateVelosCredentialBody,
  type EffectiveLimits,
  type FileEntry,
  type HealthResponse,
  type ListSandboxGroupsQueryInput,
  type ListSandboxGroupsResponse,
  type ListSandboxesQueryInput,
  type ListSandboxesResponse,
  type ListSnapshotsQuery,
  type ListSnapshotsResponse,
  type ListTemplatesQuery,
  type LogsQuery,
  type OnboardingState,
  type PreviewUrlsResponse,
  type ProcessInfoDto,
  type ProcessOutputResponse,
  type Project,
  type SandboxDetailDto,
  type SandboxDto,
  type SandboxLogsResponse,
  type SandboxNetworkState,
  type SandboxQuotaSummaryResponse,
  type Schedule,
  type SnapshotListItem,
  type TemplateBuildLogs,
  type TemplateBuildStatus,
  type TemplateDetail,
  type TemplateSummary,
  type VelosCredentialInfo,
  type Volume,
  type VolumeDetail,
  type WebhookDelivery,
  type WebhookEndpoint,
} from '@corevelos/contract'

import { consoleEnv } from '../../runtime/env'
import { useConsoleSessionStore } from '../../runtime/session-bridge'
import { useOnboardingStore } from '../../features/onboarding/onboarding-state'
import {
  fileSystemTransport,
  type DirectoryListing,
  type GuestRoots,
} from '../transport/filesystem'
import { metricsTransport, type ResourceSample } from '../transport/metrics'
import { appendResourceReading, type ResourceReading } from '../resource-history'

import { coreApi as api } from './core-endpoints'
import { isNotFound } from './errors'
import { coreQueryKeys as queryKeys } from './core-keys'

const FLEET_POLL_MS = consoleEnv.fleetPollMs

export function useHealth(): UseQueryResult<HealthResponse> {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => api.health(signal),
    // Public and cheap, and it is how the shell reports that Cube is reachable.
    refetchInterval: 15_000,
    staleTime: 10_000,
    // A failing health check is information, not an error to shout about; the
    // status pill renders the failure itself.
    retry: 1,
  })
}

/** The served ceilings, and whether they were actually served. */
export interface DeploymentLimits {
  limits: EffectiveLimits
  /**
   * False when the read failed and `limits` is the contract's own default set.
   * Surfaced rather than hidden: a ceiling this console cannot confirm is worth
   * labelling, because the number a user plans a 40 MiB upload around has to be
   * the number the service will actually accept.
   */
  served: boolean
}

/**
 * What this deployment and workspace policy will accept, read from the service
 * rather than assumed.
 *
 * Refreshed after 60s (and invalidated on billing/workspace changes) so tier
 * upgrades unlock higher runtime ceilings without a full reload. A failed read
 * falls back to `DEFAULT_LIMITS` — the contract's own published defaults, not
 * an invented number — and says so through `served`.
 */
export function useLimits(): DeploymentLimits {
  const query = useQuery({
    queryKey: queryKeys.limits,
    queryFn: ({ signal }) => api.limits(signal),
    staleTime: 60_000,
    gcTime: 5 * 60_000,
    retry: 1,
  })
  return { limits: query.data ?? DEFAULT_LIMITS, served: query.data !== undefined }
}

/** Role changes must not reuse an owner's organization totals for a member. */
function useSandboxViewer() {
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const role = useConsoleSessionStore((state) => state.role)
  return { userId, organizationId, role }
}

export function useSandboxes(
  query: ListSandboxesQueryInput = {},
  options: { enabled?: boolean } = {},
): UseQueryResult<readonly SandboxDto[]> {
  const enabled = options.enabled ?? true
  const viewer = useSandboxViewer()
  return useQuery({
    queryKey: queryKeys.sandboxes.listForViewer(query, viewer),
    queryFn: ({ signal }) => api.listSandboxes(query, signal),
    // Off by request, so a surface that only needs the fleet while it is open — the
    // command palette — does not add a poll to every page in the console.
    enabled,
    refetchInterval: enabled ? FLEET_POLL_MS : false,
    staleTime: FLEET_POLL_MS,
    select: (response) => response.sandboxes,
  })
}

/**
 * One page of the fleet, cursor included.
 *
 * Shares its cache entry with `useSandboxes` — same key, no `select` — so the fleet
 * page can read `nextToken` while everything that only wants rows keeps the simpler
 * shape, and neither causes a second fetch.
 *
 * No `limit` is sent: the page size is whatever the service serves, so the view
 * reports what arrived instead of a number this console picked.
 */
export function useSandboxPage(
  query: ListSandboxesQueryInput = {},
): UseQueryResult<ListSandboxesResponse> {
  const viewer = useSandboxViewer()
  return useQuery({
    queryKey: queryKeys.sandboxes.listForViewer(query, viewer),
    queryFn: ({ signal }) => api.listSandboxes(query, signal),
    refetchInterval: FLEET_POLL_MS,
    staleTime: FLEET_POLL_MS,
  })
}

export function useSandboxQuotaSummary(
  options: { enabled?: boolean } = {},
): UseQueryResult<SandboxQuotaSummaryResponse> {
  const enabled = options.enabled ?? true
  return useQuery({
    queryKey: queryKeys.sandboxes.summary,
    queryFn: ({ signal }) => api.sandboxQuotaSummary(signal),
    enabled,
    refetchInterval: enabled ? 15_000 : false,
    staleTime: 10_000,
    retry: 1,
  })
}

export function useSandboxGroups(
  query: ListSandboxGroupsQueryInput = {},
  options: { enabled?: boolean } = {},
): UseQueryResult<ListSandboxGroupsResponse> {
  const enabled = options.enabled ?? true
  return useQuery({
    queryKey: queryKeys.sandboxes.groups(query as Record<string, unknown>),
    queryFn: ({ signal }) => api.listSandboxGroups(query, signal),
    enabled,
    refetchInterval: enabled ? FLEET_POLL_MS : false,
    staleTime: FLEET_POLL_MS,
  })
}

export function useBulkKillSandboxes() {
  const queryClient = useQueryClient()
  return useMutation<BulkKillSandboxesResponse, unknown, BulkKillSandboxesBodyInput>({
    mutationFn: (body) => api.bulkKillSandboxes(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.listAll })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.summary })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.groupsAll })
    },
  })
}

/**
 * Apply one lifecycle action to an explicit selection of VMs.
 *
 * The server answers per-ID outcomes rather than throwing on a partial miss, so
 * the callers can report exactly what succeeded and keep failed rows selected.
 */
export function useBulkSandboxAction() {
  const queryClient = useQueryClient()
  return useMutation<BulkSandboxActionResponse, unknown, BulkSandboxActionBodyInput>({
    mutationFn: (body) => api.bulkSandboxAction(body),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.listAll })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.summary })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.groupsAll })
      for (const sandboxId of result.succeededIds) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.sandboxes.detail(sandboxId) })
      }
    },
  })
}

/** Inspect capabilities on entry without waking a paused sandbox. */
export function useCodeLanguages(sandboxId: string, paused: boolean): UseQueryResult<CodeLanguagesResponse> {
  return useQuery({
    queryKey: queryKeys.sandboxes.codeLanguages(sandboxId),
    queryFn: ({ signal }) => api.codeLanguages(sandboxId, signal),
    enabled: !paused,
    staleTime: 30_000,
    retry: 1,
    // Recheck on revisiting the runner; kernels may have been installed in Terminal.
    refetchOnMount: 'always',
  })
}

/**
 * One sandbox, polled while its page is open.
 *
 * Deliberately a separate query from the list rather than a lookup inside it: the
 * workspace is deep-linkable, so it has to work on a cold load with no list in the
 * cache, and `GET /sandboxes/{id}` answers 404 for an expired guest — which is how
 * the page learns to stop pretending the sandbox is still there.
 */
export function useSandbox(sandboxId: string): UseQueryResult<SandboxDetailDto> {
  return useQuery({
    queryKey: queryKeys.sandboxes.detail(sandboxId),
    queryFn: ({ signal }) => api.getSandbox(sandboxId, signal),
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : FLEET_POLL_MS),
    staleTime: FLEET_POLL_MS,
  })
}

/**
 * The snapshot catalogue, page by page.
 *
 * Paginated rather than flattened into one call because the catalogue only ever
 * grows: there is no snapshot-delete route, so every snapshot ever taken is still
 * listed. An infinite query keeps `nextToken` available, which is what lets the view
 * say "there are more" instead of quietly showing the first page as if it were all
 * of them.
 *
 * Not polled. A snapshot appears only when someone takes one, and that invalidates
 * this key, so a refetch on focus is enough.
 */
export function useSnapshotPages(
  query: Omit<ListSnapshotsQuery, 'nextToken'> = {},
): UseInfiniteQueryResult<InfiniteData<ListSnapshotsResponse, string | undefined>> {
  return useInfiniteQuery({
    queryKey: queryKeys.snapshots.list(query),
    queryFn: ({ pageParam, signal }) =>
      api.listSnapshots({ ...query, nextToken: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextToken,
    staleTime: 30_000,
  })
}

/** Every snapshot fetched so far, in catalogue order. */
export function flattenSnapshots(
  data: InfiniteData<ListSnapshotsResponse> | undefined,
): readonly SnapshotListItem[] {
  return data?.pages.flatMap((page) => page.snapshots) ?? []
}

/**
 * Where the file tree should open.
 *
 * Cached hard — `staleTime: Infinity` — because neither path can change while the
 * sandbox exists, and each refetch would cost an exec. A rollback cannot alter them
 * either: the template's user and default directory are baked in before any snapshot
 * was taken.
 */
export function useGuestRoots(
  sandboxId: string,
  options: { enabled?: boolean } = {},
): UseQueryResult<GuestRoots> {
  return useQuery({
    queryKey: queryKeys.sandboxes.roots(sandboxId),
    queryFn: ({ signal }) => fileSystemTransport.roots(sandboxId, signal),
    enabled: options.enabled ?? true,
    staleTime: Infinity,
    retry: 1,
  })
}

/**
 * A guest directory, through the filesystem transport.
 *
 * Query is still the right owner even though this is not a REST route: it is a
 * request/response read with a cache key, which is exactly what guardrail 3 reserves
 * Query for. Only the streaming transports are kept out of it.
 *
 * Never polled. Each listing costs a `python3` exec inside the guest, so a file tree
 * with eight directories expanded would otherwise mean eight execs per interval;
 * writes and commands invalidate `directoryAll` instead, which refetches only the
 * listings actually on screen.
 */
/**
 * One directory's listing, as options rather than a hook.
 *
 * Extracted because the file tree asks for *n* directories at once — one per expanded
 * node — and `useQueries` needs the options object, not a hook call it cannot make in
 * a loop. `useDirectory` below is the same query for the single-path callers.
 */
export function directoryQueryOptions(sandboxId: string, path: string) {
  return queryOptions({
    queryKey: queryKeys.sandboxes.directory(sandboxId, path),
    queryFn: ({ signal }) => fileSystemTransport.listDirectory(sandboxId, path, signal),
    staleTime: 15_000,
  })
}

export function useDirectory(
  sandboxId: string,
  path: string | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<DirectoryListing> {
  return useQuery({
    queryKey: queryKeys.sandboxes.directory(sandboxId, path ?? ''),
    // `skipToken` rather than `enabled` for the null case: it is what narrows `path`
    // to a string inside the closure, so no cast is needed to satisfy the compiler.
    queryFn:
      path === null
        ? skipToken
        : ({ signal }) => fileSystemTransport.listDirectory(sandboxId, path, signal),
    enabled: options.enabled ?? true,
    staleTime: 15_000,
  })
}

/** What a tree row needs to know about the directory beneath it. */
export interface DirectoryState {
  readonly listing: DirectoryListing | undefined
  readonly isPending: boolean
  readonly error: unknown
}

/**
 * Every open directory, in one hook call.
 *
 * `useQueries` rather than a query per mounted row: the rows are virtualised, so a row
 * that scrolls out of view unmounts, and a hook living on it would drop a listing the
 * tree is still drawing children from. Hoisting the fetches to the tree makes the
 * cache follow what is *expanded*, which is the thing the operator actually chose.
 */
export function useDirectories(
  sandboxId: string,
  paths: readonly string[],
): ReadonlyMap<string, DirectoryState> {
  return useQueries({
    queries: paths.map((path) => directoryQueryOptions(sandboxId, path)),
    combine: (results) =>
      new Map(
        results.map((result, index) => [
          paths[index] ?? '',
          { listing: result.data, isPending: result.isPending, error: result.error },
        ]),
      ),
  })
}

/**
 * `stat` for one path, straight from the route.
 *
 * 404 is a normal answer here — describing a path that has been deleted from under a
 * stale tree is half the job — so it is not retried.
 */
export function useFileInfo(sandboxId: string, path: string | null): UseQueryResult<FileEntry> {
  return useQuery({
    queryKey: queryKeys.sandboxes.fileInfo(sandboxId, path ?? ''),
    queryFn:
      path === null ? skipToken : ({ signal }) => fileSystemTransport.info(sandboxId, path, signal),
    staleTime: 15_000,
    retry: false,
  })
}

/**
 * A guest file's contents.
 *
 * `gcTime` is long and `staleTime` short on purpose: switching between two files in
 * the editor should be instant from cache, but coming back to a tab after a command
 * ran should show what the file says now, not what it said ten minutes ago.
 */
export function useFile(
  sandboxId: string,
  path: string | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<string> {
  return useQuery({
    queryKey: queryKeys.sandboxes.file(sandboxId, path ?? ''),
    queryFn:
      path === null
        ? skipToken
        : ({ signal }) => fileSystemTransport.readFile(sandboxId, path, signal),
    enabled: options.enabled ?? true,
    staleTime: 5_000,
    gcTime: 10 * 60_000,
  })
}

/** Five minutes of history at the default interval — enough to see a shape. */
const DEFAULT_SAMPLE_WINDOW = 60

export interface ResourceSeries {
  /** Oldest first, so a chart can render it without reversing. */
  readonly samples: readonly ResourceReading[]
  readonly latest: ResourceSample | undefined
  readonly isFetching: boolean
  readonly error: unknown
  readonly refresh: () => void
}

export interface UseResourceSeriesOptions {
  source?: 'host' | 'guest-workload'
  /** Automatic updates run only while the panel is open and the sandbox is running. */
  enabled?: boolean
  intervalMs?: number
  /** How many samples to keep. Older ones are dropped, not aggregated. */
  window?: number
}

/**
 * A rolling series of resource samples.
 *
 * Query does the fetching — for the abort signal, the shared retry policy, and
 * because it stops the interval while the tab is hidden — but Query holds one value
 * per key, and a chart needs history, so the series is accumulated here. Samples are
 * appended by `atMs`, which also makes a double-invoked effect in development
 * harmless.
 *
 * Stopping automatic updates keeps the last reading and history visible. The next
 * update starts a new chart segment, so a stopped or failed refresh is never bridged.
 * History is scoped to this sandbox and this visit; nothing is persisted on unmount.
 */
export function useResourceSeries(
  sandboxId: string,
  options: UseResourceSeriesOptions = {},
): ResourceSeries {
  const enabled = options.enabled ?? false
  const intervalMs = options.intervalMs ?? 5_000
  const windowSize = options.window ?? DEFAULT_SAMPLE_WINDOW
  const source = options.source ?? 'host'
  const historyKey = sandboxId + ':' + source

  const query = useQuery({
    queryKey: [...queryKeys.sandboxes.metrics(sandboxId), source],
    queryFn: ({ signal }) => metricsTransport.sample(sandboxId, signal, source),
    enabled,
    // The first runtime reading has no CPU rate yet; poll faster briefly so the
    // first complete reading arrives promptly, then settle into the normal cadence.
    refetchInterval: (query) => {
      if (!enabled) return false
      const data = query.state.data
      const warming =
        data !== undefined &&
        query.state.dataUpdateCount < 10 &&
        (data.cpuPercent === null || data.memUsedMiB === undefined)
      return warming ? Math.min(1_500, intervalMs) : intervalMs
    },
    // Each sample is a moment, not a cacheable fact: never serve it a second time.
    staleTime: 0,
    gcTime: 0,
    // A failed probe is reported in place; retrying would smear the interval.
    retry: false,
  })

  const [history, setHistory] = useState<{ sandboxId: string; readings: readonly ResourceReading[] }>({
    sandboxId: historyKey, readings: [],
  })
  const interrupted = useRef(false)

  useEffect(() => {
    if (!enabled) interrupted.current = true
    return () => { interrupted.current = true }
  }, [enabled, sandboxId])

  useEffect(() => {
    if (query.error) interrupted.current = true
  }, [query.error])

  useEffect(() => {
    const sample = query.data
    if (sample === undefined) return
    const breakBefore = interrupted.current
    interrupted.current = false
    setHistory(previous => ({
      sandboxId: historyKey,
      readings: appendResourceReading(previous.sandboxId === historyKey ? previous.readings : [], sample, {
        limit: windowSize, intervalMs, interrupted: breakBefore,
      }),
    }))
  }, [query.data, windowSize, intervalMs, historyKey])

  const samples = history.sandboxId === historyKey ? history.readings : []

  return {
    samples,
    latest: samples.at(-1),
    isFetching: query.isFetching,
    error: query.error,
    refresh: () => { void query.refetch({ cancelRefetch: false }) },
  }
}




// ── Processes ─────────────────────────────────────────────────────────────────

/**
 * Everything envd is running in the guest.
 *
 * Includes processes this console did not start — PTY sessions, the template's own
 * start command — which is the point: an operator debugging a sandbox needs to see
 * what is actually in it, not only what they launched. `captured` on each row says
 * whether its output can be read back.
 *
 * Polled while the panel is open because a background command can exit at any moment
 * and a stale list would offer to kill a pid the guest has already reused.
 */
export function useProcesses(
  sandboxId: string,
  options: { enabled?: boolean } = {},
): UseQueryResult<readonly ProcessInfoDto[]> {
  return useQuery({
    queryKey: queryKeys.sandboxes.processes(sandboxId),
    queryFn: ({ signal }) => api.listProcesses(sandboxId, signal),
    enabled: options.enabled ?? true,
    refetchInterval: 4_000,
    staleTime: 2_000,
    select: (response) => response.processes,
  })
}

/**
 * The retained tail of one background command.
 *
 * Only a process this control plane started has anything to return — envd streams
 * output to whoever launched the command and keeps none of it — so a row with
 * `captured: false` should not be offering this view in the first place.
 *
 * Polling stops on its own once the process has exited: the last body carries the
 * exit code, and re-reading a finished process's tail forever would be pure cost.
 */
export function useProcessOutput(
  sandboxId: string,
  pid: number | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<ProcessOutputResponse> {
  return useQuery({
    queryKey: queryKeys.sandboxes.processOutput(sandboxId, pid ?? -1),
    queryFn:
      pid === null ? skipToken : ({ signal }) => api.processOutput(sandboxId, pid, signal),
    enabled: options.enabled ?? true,
    refetchInterval: (query) => (query.state.data?.running === false ? false : 2_000),
    staleTime: 0,
  })
}

// ── Logs ──────────────────────────────────────────────────────────────────────

/**
 * Cubelet's lifecycle record for one sandbox.
 *
 * Polled, not streamed, and the view says so: upstream has no streaming route and
 * ignores every cursor it accepts, so the control plane reads the whole record and
 * returns the newest `limit` lines with a `total` beside them. Following means asking
 * again; there is no tail to hold open.
 *
 * `retry: false` because the common failure here is a 404 from a sandbox that has
 * been killed — logs die with it — and retrying that is just three more 404s.
 */
export function useSandboxLogs(
  sandboxId: string,
  query: LogsQuery,
  options: { enabled?: boolean; follow?: boolean; intervalMs?: number } = {},
): UseQueryResult<SandboxLogsResponse> {
  return useQuery({
    queryKey: queryKeys.sandboxes.logs(sandboxId, query),
    queryFn: ({ signal }) => api.logs(sandboxId, query, signal),
    enabled: options.enabled ?? true,
    refetchInterval: options.follow === true ? (options.intervalMs ?? 3_000) : false,
    staleTime: 1_000,
    retry: false,
  })
}

// ── Network policy ────────────────────────────────────────────────────────────

/**
 * The egress policy in force, and how much of it this control plane is sure about.
 *
 * Not polled: it changes when someone changes it, and that invalidates this key. The
 * response distinguishes what was applied at boot from what has been set since, which
 * is the difference between "the guest cannot reach that" and "we asked for it".
 */
export function useNetworkPolicy(
  sandboxId: string,
  options: { enabled?: boolean; refetchOnWindowFocus?: boolean } = {},
): UseQueryResult<SandboxNetworkState> {
  return useQuery({
    queryKey: queryKeys.sandboxes.network(sandboxId),
    queryFn: ({ signal }) => api.getNetworkPolicy(sandboxId, signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    ...(options.refetchOnWindowFocus === undefined ? {} : { refetchOnWindowFocus: options.refetchOnWindowFocus }),
  })
}

// ── Preview URLs ──────────────────────────────────────────────────────────────

/**
 * What preview URLs for this sandbox are built from: the domain, the exposure, and
 * the traffic token while restricted.
 *
 * Not polled — exposure is chosen at create and nothing can change it afterwards, so
 * the only thing that could move is the token, and it cannot. `retry: false` because
 * the one expected failure is the sandbox being gone (a 404 this page already
 * renders as its own state) or invisible to this caller (org-scoped, also a 404),
 * and neither improves on a second attempt.
 */
export function usePreviewUrls(
  sandboxId: string,
  options: { enabled?: boolean } = {},
): UseQueryResult<PreviewUrlsResponse> {
  return useQuery({
    queryKey: queryKeys.sandboxes.previewUrls(sandboxId),
    queryFn: ({ signal }) => api.getPreviewUrls(sandboxId, signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    retry: false,
  })
}

// ── Templates ─────────────────────────────────────────────────────────────────

/** A build is finished when upstream stops calling it queued or building. */
function isBuildInFlight(state: string): boolean {
  return state === 'queued' || state === 'building'
}

/**
 * The template catalogue: the operator's base images plus whatever this caller built.
 *
 * Polled every 15 seconds only while a known build is active — a build takes minutes
 * and the list is the only place a `BUILDING` row or a `FAILED` one with its
 * `lastError` appears, because the detail route 404s until the build finishes.
 */
export function useTemplateBuildCapabilities(enabled = true) {
  return useQuery({ queryKey: ['templates', 'capabilities'], queryFn: ({ signal }) => api.templateBuildCapabilities(signal), enabled, staleTime: 60_000 })
}

export function useTemplates(
  query: Partial<ListTemplatesQuery> = {},
  options: { enabled?: boolean } = {},
): UseQueryResult<readonly TemplateSummary[]> {
  return useQuery({
    queryKey: queryKeys.templates.list(query),
    queryFn: ({ signal }) => api.listTemplates(query, signal),
    enabled: options.enabled ?? true,
    refetchInterval: (result) => templatePollInterval(
      result.state.data?.templates ?? [], result.state.status === 'error',
    ),
    refetchIntervalInBackground: false,
    refetchOnReconnect: true,
    staleTime: 60_000,
    select: (response) => response.templates,
  })
}

/**
 * One template's document.
 *
 * `retry: false` on purpose: the expected failure is a 404, either because the build
 * has not finished or because the id belongs to another tenant, and neither improves
 * on a second attempt.
 */
export function useTemplate(
  templateId: string | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<TemplateDetail> {
  return useQuery({
    queryKey: queryKeys.templates.detail(templateId ?? ''),
    queryFn:
      templateId === null ? skipToken : ({ signal }) => api.getTemplate(templateId, signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    retry: false,
  })
}

/**
 * Where a build has got to. The one read that answers before the template exists.
 *
 * Polling stops as soon as the state is terminal, so a finished build costs nothing to
 * leave on screen. CubeSandbox v0.9.1+ attaches structured failure `diagnostics` to
 * the status document.
 */
export function useTemplateBuild(
  templateId: string,
  buildId: string | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<TemplateBuildStatus> {
  return useQuery({
    queryKey: queryKeys.templates.build(templateId, buildId ?? ''),
    queryFn:
      buildId === null
        ? skipToken
        : ({ signal }) => api.templateBuildStatus(templateId, buildId, signal),
    enabled: options.enabled ?? true,
    refetchInterval: (result) =>
      result.state.status !== 'error' && (result.state.data === undefined || isBuildInFlight(result.state.data.state)) ? 5_000 : false,
    staleTime: 0,
  })
}

/**
 * Build logs and failure output for one build job.
 *
 * CubeSandbox v0.9.1+ returns a cursor-paginated transcript: formatted `lines`,
 * structured `events`/`live` (timestamp/component/phase/level/node/stream), plus
 * `phase`, `nextCursor`, `hasMore` and `availability`. Older runtimes return only
 * phase lines. Polled while the build is in flight so live tails appear as the
 * build progresses, and stopped when state is terminal or unknown.
 */
export function useTemplateBuildLogs(
  templateId: string,
  buildId: string | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<TemplateBuildLogs> {
  return useQuery({
    queryKey: queryKeys.templates.buildLogs(templateId, buildId ?? ''),
    queryFn:
      buildId === null
        ? skipToken
        : ({ signal }) => api.templateBuildLogs(templateId, buildId, signal),
    enabled: options.enabled ?? false,
    refetchInterval: (result) =>
      result.state.status !== 'error' && (result.state.data === undefined || isBuildInFlight(result.state.data.state)) ? 5_000 : false,
    staleTime: 0,
  })
}

// ── Volumes ───────────────────────────────────────────────────────────────────

/**
 * Persistent volumes for this caller.
 *
 * Unfiltered and unpaginated upstream, so there is one list. Not polled: a volume
 * appears when someone creates one, and that invalidates this key.
 */
export function useVolumes(options: { enabled?: boolean } = {}): UseQueryResult<readonly Volume[]> {
  return useQuery({
    queryKey: queryKeys.volumes.listAll,
    queryFn: ({ signal }) => api.listVolumes(signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    select: (response) => response.volumes,
  })
}

export function useVolume(
  volumeId: string | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<VolumeDetail> {
  return useQuery({
    queryKey: queryKeys.volumes.detail(volumeId ?? ''),
    queryFn: volumeId === null ? skipToken : ({ signal }) => api.getVolume(volumeId, signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    retry: false,
  })
}


export function useApiKeys(options: { enabled?: boolean } = {}): UseQueryResult<readonly ApiKeyInfo[]> {
  return useQuery({
    queryKey: queryKeys.keys.listAll,
    queryFn: ({ signal }) => api.listApiKeys(signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    select: (response) => response.keys,
  })
}

/**
 * Lifecycle-event endpoints.
 *
 * Not polled for the same reason the key list is not: an endpoint appears,
 * changes or goes away only when someone in this tenant acts, and every one of
 * those is a mutation that invalidates this key.
 */
export function useWebhooks(options: { enabled?: boolean } = {}): UseQueryResult<readonly WebhookEndpoint[]> {
  return useQuery({
    queryKey: queryKeys.webhooks.listAll,
    queryFn: ({ signal }) => api.listWebhooks(signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    select: (response) => response.webhooks,
  })
}

/**
 * One endpoint's delivery history.
 *
 * Polled only while its panel is open, and on a slow cadence: the retry
 * backoff is minutes at its shortest, so a faster poll would spend the shared
 * request budget re-learning that nothing has moved. `enabled` is how the
 * panel gates it — an unselected webhook fetches nothing.
 */
export function useWebhookDeliveries(
  webhookId: string | null,
): UseQueryResult<readonly WebhookDelivery[]> {
  return useQuery({
    queryKey: queryKeys.webhooks.deliveries(webhookId ?? ''),
    // `skipToken` rather than `enabled` for the null case: it is what narrows
    // `webhookId` to a string inside the closure, so no cast is needed.
    queryFn:
      webhookId === null
        ? skipToken
        : ({ signal }) => api.listWebhookDeliveries(webhookId, { limit: 100 }, signal),
    refetchInterval: 15_000,
    staleTime: 10_000,
    select: (response: { deliveries: WebhookDelivery[] }) => response.deliveries,
  })
}

/**
 * Scheduled sandbox creates.
 *
 * Polled, unlike the endpoint list beside it, because the rows move without
 * anyone in this tenant acting: every tick can stamp a new `lastRunStatus`
 * and advance `nextRunAt`. The cadence is deliberately slow — a cron's
 * finest grain is a minute, so a faster poll would spend the shared request
 * budget re-learning that nothing has fired yet.
 */
export function useSchedules(options: { enabled?: boolean } = {}): UseQueryResult<readonly Schedule[]> {
  return useQuery({
    queryKey: queryKeys.schedules.listAll,
    queryFn: ({ signal }) => api.listSchedules(signal),
    enabled: options.enabled ?? true,
    refetchInterval: 30_000,
    staleTime: 15_000,
    select: (response) => response.schedules,
  })
}

// ── Workspaces & projects ───────────────────────────────────────────────────

/**
 * The switcher feed: one entry per workspace this caller belongs to (their
 * personal account plus each org membership), with the count of projects they can
 * see inside it. In token dev mode the API returns only the personal workspace —
 * there is no WorkOS session to enumerate orgs from — so this hook works
 * unchanged in both modes.
 *
 * Not polled: workspaces change when an org is created or a membership changes,

/**
 * The projects visible in the caller's active workspace.
 *
 * Keyed by workspace id so a workspace switch reads a different cache entry rather
 * than showing the previous workspace's projects for a beat. The server resolves
 * the active workspace from the session, so the id here is only the cache axis —
 * pass the id the session is currently on.
 *
 * Not polled: a project appears, is renamed or is archived only through a mutation
 * that invalidates the `projects.list` prefix.
 */
export function useProjects(
  workspaceId: string,
  options: { enabled?: boolean } = {},
): UseQueryResult<readonly Project[]> {
  return useQuery({
    queryKey: queryKeys.projects.list(workspaceId),
    queryFn: ({ signal }) => api.listProjects(signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    retry: 1,
    select: (response) => response.items,
  })
}

// ── Velos AI BYOC credentials (OSS self-host) ───────────────────────────────

export function useVelosCredentials(
  options: { enabled?: boolean } = {},
): UseQueryResult<readonly VelosCredentialInfo[]> {
  return useQuery({
    queryKey: queryKeys.velos.credentials,
    queryFn: ({ signal }) => api.listVelosCredentials(signal),
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    retry: false,
    select: (response) => response.credentials,
  })
}

export function useCreateVelosCredential() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateVelosCredentialBody) => api.createVelosCredential(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.velos.credentials })
      void queryClient.invalidateQueries({ queryKey: queryKeys.velos.providers })
    },
  })
}

export function useDeleteVelosCredential() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (credentialId: string) => api.deleteVelosCredential(credentialId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.velos.credentials })
      void queryClient.invalidateQueries({ queryKey: queryKeys.velos.providers })
    },
  })
}

// ── Quickstart onboarding graduation ────────────────────────────────────────

export function useOnboarding(
  options: { enabled?: boolean } = {},
): UseQueryResult<OnboardingState> {
  const authenticated = useConsoleSessionStore((state) => state.authenticated)
  const userId = useConsoleSessionStore((state) => state.userId)
  const organizationId = useConsoleSessionStore((state) => state.organizationId)
  const enabled = authenticated && userId !== null && (options.enabled ?? true)

  return useQuery({
    queryKey: queryKeys.onboarding.state({ userId, organizationId }),
    queryFn: ({ signal }) => api.getOnboarding(signal),
    enabled,
    staleTime: (query) => (query.state.data?.graduated ? Infinity : 60_000),
    retry: false,
  })
}

export function useDismissQuickstart() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => api.dismissQuickstart(),
    onMutate: () => {
      const { userId, organizationId } = useConsoleSessionStore.getState()
      if (userId) useOnboardingStore.getState().markGraduated(userId)
      const key = queryKeys.onboarding.state({ userId, organizationId })
      const now = new Date().toISOString()
      queryClient.setQueryData<OnboardingState>(key, (previous) => ({
        graduated: true,
        workspaceHasApps: previous?.workspaceHasApps ?? false,
        firstVmAt: previous?.firstVmAt ?? null,
        firstAppAt: previous?.firstAppAt ?? null,
        quickstartDismissedAt: previous?.quickstartDismissedAt ?? now,
      }))
    },
    onSuccess: (updated) => {
      const { userId, organizationId } = useConsoleSessionStore.getState()
      if (userId && updated.graduated) useOnboardingStore.getState().markGraduated(userId)
      queryClient.setQueryData(queryKeys.onboarding.state({ userId, organizationId }), updated)
    },
  })
}

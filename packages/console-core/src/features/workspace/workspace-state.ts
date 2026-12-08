import type { Project } from '@corevelos/contract'
import { create } from 'zustand'

import { useProjects } from '../../lib/api/core-hooks'
import { consoleEnv } from '../../runtime/env'
import { useConsoleSessionStore } from '../../runtime/session-bridge'

/**
 * The active project, per workspace, held in the browser.
 *
 * Which project is active is a per-viewer preference, not shared state and not
 * worth a round trip: it decides what the fleet filters to and what a new sandbox
 * is attributed to, and it should survive a reload. So it lives in `localStorage`,
 * keyed by workspace id — switching workspaces reads a different slot, and the
 * default project is the fallback whenever the stored id is missing or no longer
 * points at a project the caller can see (archived, deleted, or access revoked).
 *
 * The billing subject *is* the workspace id (`organizationId ?? sub`), which is
 * why `currentWorkspaceId` derives it the same way the API's `subjectOf` does — a
 * personal account is keyed by the user's `sub`, an organization by its id.
 */

const STORAGE_KEY = 'corevelos.console.activeProject.v1'

/** `localStorage` throws in a sandboxed iframe and in private-mode Safari. */
function safeStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readMap(): Record<string, string> {
  const storage = safeStorage()
  if (storage === null) return {}
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (raw === null) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function writeMap(map: Record<string, string>): void {
  const storage = safeStorage()
  if (storage === null) return
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // A full or unavailable quota must not break project switching; the choice
    // simply does not survive a reload.
  }
}

interface ActiveProjectState {
  /** workspace id → the project id the viewer last chose there. */
  byWorkspace: Record<string, string>
  /** Records the viewer's choice for one workspace and persists it. */
  setActiveProject: (workspaceId: string, projectId: string) => void
  /** Forgets a workspace's choice (used when the stored project is gone). */
  clearActiveProject: (workspaceId: string) => void
}

export const useActiveProjectStore = create<ActiveProjectState>((set, get) => ({
  byWorkspace: readMap(),
  setActiveProject: (workspaceId, projectId) => {
    const next = { ...get().byWorkspace, [workspaceId]: projectId }
    writeMap(next)
    set({ byWorkspace: next })
  },
  clearActiveProject: (workspaceId) => {
    const next = { ...get().byWorkspace }
    if (next[workspaceId] === undefined) return
    delete next[workspaceId]
    writeMap(next)
    set({ byWorkspace: next })
  },
}))

/**
 * The billing subject of the signed-in session — the workspace id.
 *
 * An organization session is keyed by its `org_id`; a personal session by the
 * user's `sub`. Mirrors the API's `subjectOf(user)` exactly so the id the console
 * groups by is the id the service bills and scopes against.
 */
export function currentWorkspaceId(): string | null {
  const { scopeId, organizationId, userId } = useConsoleSessionStore.getState()
  return scopeId ?? organizationId ?? userId
}

/** The reactive form of {@link currentWorkspaceId} for use inside components. */
export function useCurrentWorkspaceId(): string | null {
  return useConsoleSessionStore((state) => state.scopeId ?? state.organizationId ?? state.userId)
}

/**
 * The active project for a workspace, resolved against what the caller can see.
 *
 * The stored choice wins only while it still points at a live, unarchived project;
 * otherwise the workspace's default project is used, so a deleted or archived
 * selection degrades to the catch-all rather than to nothing. Returns `null` only
 * while the project list has not loaded yet.
 */
export function resolveActiveProject(
  stored: string | undefined,
  projects: readonly Project[],
): Project | null {
  if (projects.length === 0) return null
  const selectable = projects.filter((project) => project.archivedAt === null)
  const pool = selectable.length > 0 ? selectable : projects
  if (stored !== undefined) {
    const match = pool.find((project) => project.id === stored)
    if (match !== undefined) return match
  }
  return pool.find((project) => project.isDefault) ?? pool[0] ?? null
}

/** What the active-project surfaces need in one call. */
export interface ActiveProjectView {
  readonly workspaceId: string | null
  readonly projects: readonly Project[]
  readonly activeProject: Project | null
  readonly activeProjectId: string | null
  readonly isLoading: boolean
  readonly error: unknown
  /** Records a choice for the current workspace; no-op with no workspace loaded. */
  readonly select: (projectId: string) => void
}

/**
 * The one hook the shell and the create dialogs read: the current workspace's
 * projects, the resolved active one, and a setter.
 *
 * Gated to authenticated sessions so it makes no request on the sign-in screen.
 * The resolution runs against the freshest project list, so a project that is
 * archived out from under the stored choice falls back to the default on the next
 * render without any explicit reconciliation.
 */
export function useActiveProject(): ActiveProjectView {
  const workspaceId = useCurrentWorkspaceId()
  const authenticated = useConsoleSessionStore((state) => state.authenticated)
  const query = useProjects(workspaceId ?? '', { enabled: authenticated && workspaceId !== null })
  const stored = useActiveProjectStore((state) =>
    workspaceId === null ? undefined : state.byWorkspace[workspaceId],
  )
  const setActiveProject = useActiveProjectStore((state) => state.setActiveProject)

  const projects = query.data ?? []
  const activeProject = resolveActiveProject(stored, projects)

  return {
    workspaceId,
    projects,
    activeProject,
    activeProjectId: activeProject?.id ?? null,
    isLoading: query.isPending && authenticated && workspaceId !== null,
    // React Query reports "no error" as `null`, not `undefined`. Normalise it so a
    // consumer's `error !== undefined` check does not read a healthy query as failed
    // (`null !== undefined` is `true`), which would show an error and hide the data.
    error: query.error ?? undefined,
    select: (projectId) => {
      if (workspaceId !== null) setActiveProject(workspaceId, projectId)
    },
  }
}

/** True when the console should show workspace/project switching at all. */
export const workspaceSwitchingEnabled = consoleEnv.usesCookieAuth


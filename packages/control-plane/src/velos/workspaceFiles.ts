/**
 * Read-only workspace file browser proxy for Velos Agent sandboxes.
 *
 * Executes the isolated descriptor-based Python reader (`O_NOFOLLOW`, bounded
 * entries/preview bytes) directly against the running sandbox without touching
 * OpenCode's tool stream, and also retains legacy OpenCode file reads.
 */
import {
  VELOS_FILE_PREVIEW_BYTES,
  VelosFilePreviewSchema,
  VelosWorkspaceFileListSchema,
  VelosWorkspacePathSchema,
  type VelosFileContentResponse,
  type VelosFileListResponse,
  type VelosFileNode,
} from '@corevelos/contract'

import { AppError } from '../errors.js'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { asVelosRuntimeActor } from '../services/internalActors.js'
import { VelosConflictError, VelosNotFoundError, VelosUpstreamError, VelosValidationError } from './errors.js'
import type { OpencodeClient, OpencodeTarget } from './opencodeClient.js'
import type { VelosConversationRecord, VelosStore } from './store.js'
import { workspaceCommand } from './workspace.js'

export interface VelosWorkspaceFilesDeps {
  store: VelosStore
  sandboxes: CubeSandboxService
  opencode: OpencodeClient
  assertOwned: (user: AuthenticatedUser, conv: VelosConversationRecord | null) => Promise<VelosConversationRecord>
  acquireTarget: (user: AuthenticatedUser, conv: VelosConversationRecord) => Promise<OpencodeTarget>
}

export class VelosWorkspaceFilesManager {
  private readonly workspaceReads = new Map<string, number>()

  constructor(private readonly deps: VelosWorkspaceFilesDeps) {}

  private async readWorkspace(
    user: AuthenticatedUser,
    id: string,
    operation: 'list' | 'read',
    path: string,
    offset = 0,
  ): Promise<unknown> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    if (conv.state !== 'active' || conv.sandboxId === null) {
      throw new VelosConflictError('Workspace files are available while the agent is running.')
    }
    if (!VelosWorkspacePathSchema.safeParse(path).success) {
      throw new VelosValidationError('Use a relative workspace path without traversal or control characters.')
    }
    const running = this.workspaceReads.get(id) ?? 0
    if (running >= 2) {
      throw new AppError(429, 'rate_limited', 'Another workspace read is finishing. Try again shortly.')
    }
    this.workspaceReads.set(id, running + 1)
    try {
      const runtimeActor = asVelosRuntimeActor(user)
      const sandbox = await this.deps.sandboxes.getSandbox(runtimeActor, conv.sandboxId)
      if (sandbox.state !== 'running') {
        throw new VelosConflictError('Workspace files are available while the sandbox is running.')
      }
      const result = await this.deps.sandboxes.runCommand(runtimeActor, conv.sandboxId, {
        command: workspaceCommand({ operation, path, offset }),
        timeoutMs: 5_000,
        background: false,
        stdin: false,
      })
      if (result.exitCode !== 0 || result.stdout.length > 2 * 1024 * 1024) {
        throw new VelosUpstreamError('The workspace reader could not finish. Try again.')
      }
      let data: { error?: string }
      try {
        data = JSON.parse(result.stdout) as { error?: string }
      } catch {
        throw new VelosUpstreamError('The workspace reader returned an invalid response.')
      }
      if (!data || typeof data !== 'object') {
        throw new VelosUpstreamError('The workspace reader returned an invalid response.')
      }
      if (data.error === 'not_found') throw new VelosNotFoundError('This workspace path no longer exists.')
      if (data.error === 'forbidden') {
        throw new AppError(
          403,
          'forbidden',
          'This path cannot be opened. Symbolic links and paths outside the workspace are unavailable.',
        )
      }
      if (data.error === 'directory_too_large') {
        throw new AppError(
          413,
          'payload_too_large',
          'This folder exceeds the 10,000-entry browsing limit. Use the agent to inspect a smaller folder.',
        )
      }
      if (data.error) throw new VelosUpstreamError('The workspace is temporarily unavailable.')
      return data
    } finally {
      const remaining = (this.workspaceReads.get(id) ?? 1) - 1
      if (remaining === 0) this.workspaceReads.delete(id)
      else this.workspaceReads.set(id, remaining)
    }
  }

  async listWorkspaceFiles(
    user: AuthenticatedUser,
    id: string,
    path: string,
    offset: number,
  ): Promise<VelosFileListResponse> {
    const data = VelosWorkspaceFileListSchema.safeParse(
      await this.readWorkspace(user, id, 'list', path, offset),
    )
    if (
      !data.success ||
      data.data.page.offset !== offset ||
      (data.data.page.nextOffset !== null && data.data.page.nextOffset <= offset)
    ) {
      throw new VelosUpstreamError('The workspace returned an invalid directory listing.')
    }
    return data.data
  }

  async previewWorkspaceFile(
    user: AuthenticatedUser,
    id: string,
    path: string,
  ): Promise<VelosFileContentResponse> {
    const data = VelosFilePreviewSchema.safeParse(await this.readWorkspace(user, id, 'read', path))
    if (
      !data.success ||
      data.data.path !== path ||
      Buffer.byteLength(data.data.content, 'utf8') > VELOS_FILE_PREVIEW_BYTES
    ) {
      throw new VelosUpstreamError('The workspace returned an invalid file preview.')
    }
    return data.data
  }

  async listFiles(user: AuthenticatedUser, id: string, path: string): Promise<VelosFileNode[]> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    if (conv.sandboxId === null) return []
    const raw = await this.deps.opencode.listFiles(await this.deps.acquireTarget(user, conv), path)
    if (!Array.isArray(raw)) return []
    return raw.map((node) => {
      const n = node as Record<string, unknown>
      const type = n.type === 'directory' || n.directory === true ? 'directory' : 'file'
      return { name: String(n.name ?? ''), path: String(n.path ?? n.name ?? ''), type }
    })
  }

  async readFile(
    user: AuthenticatedUser,
    id: string,
    path: string,
  ): Promise<{ path: string; content: string }> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    if (conv.sandboxId === null) throw new VelosConflictError('conversation has no live sandbox')
    const raw = (await this.deps.opencode.readFile(
      await this.deps.acquireTarget(user, conv),
      path,
    )) as Record<string, unknown>
    const content =
      typeof raw?.content === 'string' ? raw.content : typeof raw === 'string' ? raw : ''
    return { path, content }
  }
}

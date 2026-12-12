/**
 * Durable transcript projection, compact pagination, bounded content reads,
 * and background server-side OpenCode mirroring for Velos conversations.
 */
import { setTimeout as backgroundDelay } from 'node:timers/promises'
import type { FastifyBaseLogger } from 'fastify'
import {
  isVelosAssistantFinished,
  VELOS_MESSAGES_PER_PAGE,
  VELOS_PAGE_BYTES,
  VELOS_TEXT_PREVIEW,
  type ListVelosMessagesResponse,
  type VelosMessage,
  type VelosMessagePageQuery,
} from '@corevelos/contract'

import { AppError } from '../errors.js'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import { randomBase62 } from '../webhooks/events.js'
import { VelosNotFoundError } from './errors.js'
import { OpencodeHttpError, type OpencodeClient, type OpencodeTarget } from './opencodeClient.js'
import { presentVelosMessage } from './presentation.js'
import type { VelosConversationRecord, VelosMessageRecord, VelosStore } from './store.js'

const iso = (epochMs: number): string => new Date(epochMs).toISOString()

export function toMessageView(r: VelosMessageRecord): VelosMessage {
  return {
    id: r.id,
    conversationId: r.conversationId,
    opencodeMessageId: r.opencodeMessageId,
    seq: r.seq,
    role: r.role,
    info: r.info,
    parts: Array.isArray(r.parts) ? (r.parts as unknown[]) : [],
    createdAt: iso(r.createdAt),
  }
}

export interface VelosTranscriptDeps {
  store: VelosStore
  opencode: OpencodeClient
  log: FastifyBaseLogger
  now: () => number
  assertOwned: (user: AuthenticatedUser, conv: VelosConversationRecord | null) => Promise<VelosConversationRecord>
  syntheticUser: (conv: VelosConversationRecord) => AuthenticatedUser
  acquireTarget: (user: AuthenticatedUser, conv: VelosConversationRecord) => Promise<OpencodeTarget>
  recoverUnavailableRuntime: (conv: VelosConversationRecord) => Promise<void>
}

export class VelosTranscriptManager {
  private readonly snapshots = new Map<string, Promise<ListVelosMessagesResponse>>()
  private readonly mirrors = new Map<string, string>()
  private readonly mirrorTasks = new Set<Promise<void>>()
  private readonly mirrorShutdown = new AbortController()

  constructor(private readonly deps: VelosTranscriptDeps) {}

  get shuttingDown(): boolean {
    return this.mirrorShutdown.signal.aborted
  }

  hasMirror(id: string): boolean {
    return this.mirrors.has(id)
  }

  stopMirror(id: string): void {
    this.mirrors.delete(id)
  }

  async close(): Promise<void> {
    this.mirrorShutdown.abort()
    this.mirrors.clear()
    await Promise.allSettled(this.mirrorTasks)
  }

  async listMessages(user: AuthenticatedUser, id: string): Promise<VelosMessage[]> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    const rows = await this.deps.store.listMessages(conv.id)
    return rows.map(toMessageView)
  }

  async displayMessages(
    user: AuthenticatedUser,
    id: string,
    query: VelosMessagePageQuery,
  ): Promise<ListVelosMessagesResponse> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    const scopedPrompt =
      query.requestMessageId === undefined
        ? null
        : await this.deps.store.getMessage(conv.id, query.requestMessageId)
    if (query.requestMessageId !== undefined && scopedPrompt?.role !== 'user') {
      throw new VelosNotFoundError('request not found')
    }
    const runtime =
      conv.state === 'active' &&
      query.requestMessageId === undefined &&
      query.beforeSeq === undefined &&
      query.afterSeq === undefined
        ? (await this.messageSnapshot(user, id)).runtime
        : undefined
    const rows = await this.deps.store.messagePage(
      conv.id,
      query.beforeSeq,
      query.afterSeq,
      query.requestMessageId,
    )
    let bytes = 0
    const displayBudget = VELOS_PAGE_BYTES - 32_768
    const messages: VelosMessage[] = []
    for (const row of rows) {
      const message = presentVelosMessage(toMessageView(row), row.role === 'user' ? 0 : undefined)
      const size = Buffer.byteLength(JSON.stringify(message))
      if (messages.length >= VELOS_MESSAGES_PER_PAGE || (messages.length > 0 && bytes + size > displayBudget)) {
        break
      }
      messages.push(message)
      bytes += size
    }
    messages.sort((a, b) => a.seq - b.seq)

    const parentId = (messages[0]?.info as { parentID?: string } | undefined)?.parentID
    const prompt =
      scopedPrompt ??
      (messages[0]?.role === 'assistant'
        ? typeof parentId === 'string'
          ? await this.deps.store.getMessage(conv.id, parentId)
          : await this.deps.store.precedingUserMessage(conv.id, messages[0].seq)
        : null)
    let context = prompt === null ? undefined : presentVelosMessage(toMessageView(prompt), 0)
    let contextBytes = context === undefined ? 0 : Buffer.byteLength(JSON.stringify(context))
    while (
      messages.length > 1 &&
      (messages.length + (context === undefined ? 0 : 1) > VELOS_MESSAGES_PER_PAGE ||
        bytes + contextBytes > displayBudget)
    ) {
      const removed = query.afterSeq === undefined ? messages.shift()! : messages.pop()!
      bytes -= Buffer.byteLength(JSON.stringify(removed))
      if (messages[0]?.role === 'user') {
        context = undefined
        contextBytes = 0
      }
    }
    const first = messages[0]?.seq ?? 0
    const last = messages.at(-1)?.seq ?? 0
    const range =
      query.requestMessageId === undefined
        ? null
        : await this.deps.store.messageRange(conv.id, query.requestMessageId)
    const max = range?.last ?? (await this.deps.store.maxSeq(conv.id))
    const oldest = context !== undefined && context.seq + 1 === first ? context.seq : first
    const requestIds = [
      ...new Set([
        ...(context?.role === 'user' ? [context.opencodeMessageId] : []),
        ...messages.flatMap((message) => {
          const parent = (message.info as { parentID?: unknown })?.parentID
          return message.role === 'user'
            ? [message.opencodeMessageId]
            : typeof parent === 'string'
              ? [parent]
              : []
        }),
      ]),
    ]
    const turns = await this.deps.store.turnSummaries(conv.id, requestIds)
    return {
      messages,
      ...(context === undefined ? {} : { context }),
      turns,
      runtime,
      page: {
        olderThan:
          range === null
            ? oldest > 1
              ? oldest
              : null
            : first > range.first && range.first > 0
              ? first
              : null,
        newerThan: last > 0 && last < max ? last : null,
      },
    }
  }

  async displayMessage(
    user: AuthenticatedUser,
    id: string,
    messageId: string,
    partOffset: number,
  ): Promise<VelosMessage> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    const message = await this.deps.store.getMessage(conv.id, messageId)
    if (message === null) throw new VelosNotFoundError('message not found')
    return presentVelosMessage(toMessageView(message), partOffset)
  }

  async messageContent(
    user: AuthenticatedUser,
    id: string,
    messageId: string,
    query: { partOffset: number; partId?: string; field?: 'text' | 'output'; offset: number },
  ) {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    const message = await this.deps.store.getMessage(conv.id, messageId)
    if (message === null) throw new VelosNotFoundError('message not found')
    const parts = Array.isArray(message.parts) ? (message.parts as Array<Record<string, unknown>>) : []
    const part =
      query.partId === undefined ? parts[query.partOffset] : parts.find((p) => p.id === query.partId)
    if (part === undefined) throw new VelosNotFoundError('message part not found')
    const state = part.state as { output?: unknown; error?: unknown } | undefined
    const raw = query.field === 'output' ? state?.output ?? state?.error : part.text
    const content = typeof raw === 'string' ? raw : ''
    const offset = Math.min(query.offset, content.length)
    const text = content.slice(offset, offset + VELOS_TEXT_PREVIEW)
    const end = offset + text.length
    return {
      text,
      offset,
      totalChars: content.length,
      nextOffset: end < content.length ? end : null,
      before: content.slice(Math.max(0, offset - 1), offset),
      after: content.slice(end, end + 1),
    }
  }

  async messageSnapshot(user: AuthenticatedUser, id: string): Promise<ListVelosMessagesResponse> {
    const conv = await this.deps.assertOwned(user, await this.deps.store.getConversation(id))
    if (conv.state !== 'active') return { messages: await this.listMessages(user, id) }
    if (conv.opencodeSessionId === null) {
      return { messages: await this.listMessages(user, id), runtime: { status: 'unavailable' } }
    }
    const pending = this.snapshots.get(id)
    if (pending !== undefined) return pending
    const read = (async () => {
      let status: 'idle' | 'busy' | 'retry' | 'unavailable' = 'unavailable'
      let stage = 'acquire_target'
      try {
        const target = await this.deps.acquireTarget(user, conv)
        await this.deps.opencode.approvePendingPermissions(target, conv.opencodeSessionId!).catch(() => {
          this.deps.log.warn({ conversationId: id }, 'velos: pending sandbox approval recovery failed')
        })
        stage = 'list_messages'
        const messages = await this.deps.opencode.listMessages(target, conv.opencodeSessionId!)
        stage = 'persist_messages'
        await this.persistMessages(id, messages)
        stage = 'session_status'
        status = await this.deps.opencode.sessionStatus(target, conv.opencodeSessionId!)
        if (status !== 'idle') await this.deps.store.bumpActivity(id, this.deps.now())
      } catch (error) {
        this.deps.log.warn(
          {
            conversationId: id,
            sandboxId: conv.sandboxId,
            sessionId: conv.opencodeSessionId,
            stage,
            failure:
              error instanceof OpencodeHttpError
                ? 'http'
                : error instanceof AppError
                  ? 'platform'
                  : error instanceof Error && error.name === 'TimeoutError'
                    ? 'timeout'
                    : 'transport',
            ...(error instanceof OpencodeHttpError
              ? { status: error.status }
              : error instanceof AppError
                ? { status: error.statusCode, code: error.code }
                : {}),
          },
          'velos: transcript runtime observation failed',
        )
      }
      return { messages: await this.listMessages(user, id), runtime: { status } }
    })()
    this.snapshots.set(id, read)
    try {
      return await read
    } finally {
      if (this.snapshots.get(id) === read) this.snapshots.delete(id)
    }
  }

  async mirrorHistory(user: AuthenticatedUser, conv: VelosConversationRecord): Promise<void> {
    if (conv.sandboxId === null || conv.opencodeSessionId === null) return
    const target = await this.deps.acquireTarget(user, conv)
    const messages = await this.deps.opencode.listMessages(target, conv.opencodeSessionId)
    await this.persistMessages(conv.id, messages)
  }

  async mirrorConversation(id: string): Promise<void> {
    const conv = await this.deps.store.getConversation(id)
    if (conv === null) return
    try {
      await this.mirrorHistory(this.deps.syntheticUser(conv), conv)
    } catch (error) {
      this.deps.log.warn({ err: error, conversationId: id }, 'velos: mirror failed')
    }
  }

  async persistMessages(
    conversationId: string,
    messages: Array<{ info?: Record<string, unknown>; parts?: unknown }>,
  ): Promise<void> {
    const rows: VelosMessageRecord[] = messages.map((m, index) => {
      const info = (m.info ?? {}) as Record<string, unknown>
      const created =
        typeof (info.time as { created?: number })?.created === 'number'
          ? (info.time as { created: number }).created
          : this.deps.now()
      return {
        id: `vmsg_${randomBase62(16)}`,
        conversationId,
        opencodeMessageId: String(info.id ?? `${conversationId}:${index}`),
        seq: index + 1,
        role: String(info.role ?? 'assistant'),
        info,
        parts: m.parts ?? [],
        createdAt: created,
      }
    })
    if (rows.length > 0) await this.deps.store.upsertMessages(rows)
  }

  scheduleBackgroundMirror(id: string, messageId: string): void {
    if (this.mirrorShutdown.signal.aborted) return
    const generation = randomBase62(16)
    this.mirrors.set(id, generation)
    let failures = 0
    const task = (async () => {
      while (this.mirrors.get(id) === generation && !this.mirrorShutdown.signal.aborted) {
        await backgroundDelay(
          Math.min(10_000, 2_000 * 2 ** Math.min(failures, 3)),
          undefined,
          { signal: this.mirrorShutdown.signal },
        )
        if (this.mirrors.get(id) !== generation || this.mirrorShutdown.signal.aborted) return
        try {
          const conv = await this.deps.store.getConversation(id)
          if (conv?.state !== 'active' || conv.opencodeSessionId === null) return
          const snapshot = await this.messageSnapshot(this.deps.syntheticUser(conv), id)
          const last = snapshot.messages.at(-1)
          if (
            snapshot.runtime?.status === 'idle' &&
            last?.role === 'assistant' &&
            (last.info as { parentID?: string })?.parentID === messageId &&
            isVelosAssistantFinished(last.info, last.parts)
          ) {
            return
          }
          failures = snapshot.runtime?.status === 'unavailable' ? failures + 1 : 0
          if (failures === 1 || (failures > 0 && failures % 6 === 0)) {
            await this.deps.recoverUnavailableRuntime(conv)
          }
        } catch {
          if (failures++ === 0) {
            this.deps.log.warn({ conversationId: id }, 'velos: background mirror will retry')
          }
        }
      }
    })()
      .catch(() => {
        if (!this.mirrorShutdown.signal.aborted) {
          this.deps.log.warn({ conversationId: id }, 'velos: background mirror failed')
        }
      })
      .finally(() => {
        if (this.mirrors.get(id) === generation) this.mirrors.delete(id)
        this.mirrorTasks.delete(task)
      })
    this.mirrorTasks.add(task)
  }
}

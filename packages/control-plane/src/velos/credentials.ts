/**
 * BYOC LLM credential CRUD manager for self-hosted Velos deployments.
 *
 * Encrypts API keys with AES-256-GCM bound via AAD to
 * `(subjectId, providerId, credentialId)` and strips all secret material before
 * returning DTO views.
 */
import type { CreateVelosCredentialBody, VelosCredentialInfo } from '@corevelos/contract'

import type { AuditRecorder } from '../audit/service.js'
import { scopeOf as subjectOf, type AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { ProjectResolver } from '../projects/service.js'
import { randomBase62 } from '../webhooks/events.js'
import type { VelosCipher } from './crypto.js'
import {
  credentialAadContext,
  type VelosCredentialRecord,
  type VelosCredentialsStore,
} from './credentialsStore.js'
import { VelosConflictError, VelosNotFoundError, VelosValidationError } from './errors.js'

const iso = (epochMs: number): string => new Date(epochMs).toISOString()

export function toCredentialView(r: VelosCredentialRecord): VelosCredentialInfo {
  return {
    id: r.id,
    providerId: r.providerId,
    label: r.label,
    baseUrl: r.baseUrl,
    defaultModel: r.defaultModel,
    projectId: r.projectId,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    lastUsedAt: r.lastUsedAt === null ? null : iso(r.lastUsedAt),
  }
}

export class VelosCredentialsManager {
  constructor(
    private readonly store: VelosCredentialsStore | null,
    private readonly cipher: VelosCipher,
    private readonly projects: ProjectResolver,
    private readonly audit: AuditRecorder,
    private readonly now: () => number,
  ) {}

  get enabled(): boolean {
    return this.store !== null
  }

  async list(user: AuthenticatedUser): Promise<VelosCredentialInfo[]> {
    if (!this.store) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    const rows = await this.store.listBySubject(subjectOf(user))
    return rows.map(toCredentialView)
  }

  async create(
    user: AuthenticatedUser,
    body: CreateVelosCredentialBody,
  ): Promise<VelosCredentialInfo> {
    if (!this.store) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    if (body.providerId === 'openai-compatible' && !body.baseUrl) {
      throw new VelosValidationError('OpenAI-compatible credentials require a baseUrl.')
    }
    if (body.providerId !== 'openai-compatible' && !body.apiKey.trim()) {
      throw new VelosValidationError('API key is required for this provider.')
    }
    const subjectId = subjectOf(user)
    const projectId =
      body.projectId !== undefined ? await this.projects.resolveForCreate(user, body.projectId) : null
    const id = `vcred_${randomBase62(20)}`
    const now = this.now()
    const secret = this.cipher.seal(
      body.apiKey.trim(),
      credentialAadContext(subjectId, body.providerId, id),
    )
    try {
      await this.store.insert({
        id,
        subjectId,
        ownerSub: user.sub,
        organizationId: user.organizationId ?? null,
        projectId,
        providerId: body.providerId,
        label: body.label,
        baseUrl: body.baseUrl ?? null,
        defaultModel: body.defaultModel ?? null,
        secret,
        createdAt: now,
      })
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === '23505') {
        throw new VelosConflictError(
          `A ${body.providerId} credential labeled "${body.label}" already exists.`,
        )
      }
      throw error
    }
    this.audit.record(user, {
      action: 'velos.credential.create',
      resourceType: 'velos_credential',
      resourceId: id,
      details: { providerId: body.providerId, label: body.label },
    })
    const created = await this.store.getBySubjectAndId(subjectId, id)
    return toCredentialView(created!)
  }

  async remove(user: AuthenticatedUser, credentialId: string): Promise<void> {
    if (!this.store) {
      throw new VelosValidationError('BYOC credentials are not enabled on this deployment.')
    }
    const subjectId = subjectOf(user)
    const deleted = await this.store.delete(subjectId, credentialId)
    if (!deleted) throw new VelosNotFoundError('credential not found')
    this.audit.record(user, {
      action: 'velos.credential.delete',
      resourceType: 'velos_credential',
      resourceId: credentialId,
    })
  }
}

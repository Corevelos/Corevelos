/**
 * AgentCredentialService — account-level credential profiles for coding agents.
 *
 * Implements the {@link AgentCredentialResolver} port consumed by AgentService
 * (and through it, SwarmService): for one harness it decrypts only the active
 * accounts of the selected profile that apply to that harness, injects the
 * exact environment variables / login files the vendor CLI expects, and never
 * exposes secret material in any API response.
 */
import type { FastifyBaseLogger } from 'fastify'

import type {
  AddAgentCredentialAccountBody,
  AgentCredentialAccount,
  AgentCredentialId,
  AgentCredentialProfile,
  AgentHarness,
  AgentLoginFile,
  CreateAgentCredentialProfileBody,
  ListAgentCredentialProfilesResponse,
  ListAgentCredentialProvidersResponse,
  TestAgentCredentialAccountResponse,
  UpdateAgentCredentialProfileBody,
} from '@corevelos/contract'

import { badRequest, conflict, notFound } from '../../errors.js'
import type { AuthActor } from '../../ports/auth.js'
import type { AgentCredentialInjection, AgentCredentialResolver } from '../credentialPort.js'
import {
  AGENT_CREDENTIAL_PRIORITY,
  injectForHarness,
  normalizeCredentialAccountInput,
  providerDef,
  publicProviderCatalog,
  tryProviderDef,
} from './catalog.js'
import type { SecretBox } from './crypto.js'
import type {
  AgentCredentialAccountRecord,
  AgentCredentialProfileRecord,
  AgentCredentialStore,
} from './store.js'

export interface AgentCredentialServiceOptions {
  store: AgentCredentialStore
  cipher: SecretBox
  logger?: FastifyBaseLogger
  now?: () => number
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function subjectOf(user: AuthActor): string {
  return user.organizationId ?? user.sub
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === '23505'
  )
}

function parseSealedSecret(cipher: SecretBox, envelope: string): Record<string, string> | null {
  try {
    const parsed = JSON.parse(cipher.open(envelope)) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  } catch {
    return null
  }
}

export class AgentCredentialService implements AgentCredentialResolver {
  private readonly store: AgentCredentialStore
  private readonly cipher: SecretBox
  private readonly log: FastifyBaseLogger | undefined
  private readonly now: () => number

  constructor(options: AgentCredentialServiceOptions) {
    this.store = options.store
    this.cipher = options.cipher
    this.log = options.logger
    this.now = options.now ?? (() => Date.now())
  }

  // ── DTO mapping (secrets never leave the service) ─────────────────────────

  private accountDto(account: AgentCredentialAccountRecord): AgentCredentialAccount {
    return {
      id: account.id,
      profileId: account.profileId,
      credentialId: account.credentialId,
      label: account.label,
      summary: account.summary,
      active: account.active,
      metadata: account.metadata,
      createdAt: iso(account.createdAt),
      updatedAt: iso(account.updatedAt),
      lastUsedAt: account.lastUsedAt === null ? null : iso(account.lastUsedAt),
    }
  }

  private async profileDto(profile: AgentCredentialProfileRecord): Promise<AgentCredentialProfile> {
    const accounts = await this.store.listAccounts(profile.id)
    return {
      id: profile.id,
      name: profile.name,
      isDefault: profile.isDefault,
      accounts: accounts.map((account) => this.accountDto(account)),
      createdAt: iso(profile.createdAt),
      updatedAt: iso(profile.updatedAt),
    }
  }

  private ownerInput(
    user: AuthActor,
    subjectId: string,
    now: number,
  ): { subjectId: string; ownerSub: string; organizationId: string | null; now: number } {
    return {
      subjectId,
      ownerSub: user.sub,
      organizationId: user.organizationId ?? null,
      now,
    }
  }

  // ── Providers ─────────────────────────────────────────────────────────────

  listProviders(): ListAgentCredentialProvidersResponse {
    return { providers: publicProviderCatalog() }
  }

  // ── Profiles ──────────────────────────────────────────────────────────────

  async listProfiles(user: AuthActor): Promise<ListAgentCredentialProfilesResponse> {
    const subjectId = subjectOf(user)
    const now = this.now()
    await this.store.ensureDefaultProfile(this.ownerInput(user, subjectId, now))
    const records = await this.store.listProfiles(subjectId)
    const profiles: AgentCredentialProfile[] = []
    for (const record of records) profiles.push(await this.profileDto(record))
    return { profiles }
  }

  async getProfile(user: AuthActor, ref: string): Promise<AgentCredentialProfile> {
    const profile = await this.store.getProfileForSubject(subjectOf(user), ref)
    if (profile === null) throw notFound(`Credential profile "${ref}" was not found.`)
    return this.profileDto(profile)
  }

  async createProfile(
    user: AuthActor,
    body: CreateAgentCredentialProfileBody,
  ): Promise<AgentCredentialProfile> {
    const subjectId = subjectOf(user)
    const name = body.name.trim()
    if (name.length === 0) throw badRequest('Profile name is required.')
    const now = this.now()
    await this.store.ensureDefaultProfile(this.ownerInput(user, subjectId, now))
    let source: AgentCredentialProfileRecord | null = null
    if (body.copyFrom !== undefined) {
      source = await this.store.getProfileForSubject(subjectId, body.copyFrom.trim())
      if (source === null) throw notFound(`Credential profile "${body.copyFrom}" was not found.`)
    }
    let created: AgentCredentialProfileRecord
    try {
      created = await this.store.createProfile({ ...this.ownerInput(user, subjectId, now), name })
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw conflict(`A credential profile named "${name}" already exists.`)
      }
      throw error
    }
    if (source !== null) await this.copyApiKeyAccounts(source, created, now)
    return this.profileDto(created)
  }

  /** Copy API-key accounts only; subscription logins are per-account by design. */
  private async copyApiKeyAccounts(
    source: AgentCredentialProfileRecord,
    target: AgentCredentialProfileRecord,
    now: number,
  ): Promise<void> {
    const accounts = await this.store.listAccounts(source.id)
    for (const account of accounts) {
      const def = tryProviderDef(account.credentialId)
      if (def === null) continue
      if (def.kind === 'subscription' || def.kind === 'login') continue
      const secret = parseSealedSecret(this.cipher, account.secretEnvelope)
      if (secret === null) continue
      const envelope = this.cipher.seal(JSON.stringify(secret))
      try {
        await this.store.addAccount({
          profileId: target.id,
          credentialId: account.credentialId,
          label: account.label,
          summary: account.summary,
          secretEnvelope: envelope,
          metadata: account.metadata,
          active: account.active,
          now,
        })
      } catch (error) {
        this.log?.warn(
          { err: error, profileId: target.id, credentialId: account.credentialId },
          'failed to copy credential account into new profile',
        )
      }
    }
  }

  async updateProfile(
    user: AuthActor,
    ref: string,
    body: UpdateAgentCredentialProfileBody,
  ): Promise<AgentCredentialProfile> {
    const subjectId = subjectOf(user)
    const profile = await this.store.getProfileForSubject(subjectId, ref)
    if (profile === null) throw notFound(`Credential profile "${ref}" was not found.`)
    const name = body.name.trim()
    if (name.length === 0) throw badRequest('Profile name is required.')
    let updated: AgentCredentialProfileRecord | null
    try {
      updated = await this.store.updateProfileName(subjectId, profile.id, name, this.now())
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw conflict(`A credential profile named "${name}" already exists.`)
      }
      throw error
    }
    if (updated === null) throw notFound(`Credential profile "${ref}" was not found.`)
    return this.profileDto(updated)
  }

  async deleteProfile(user: AuthActor, ref: string): Promise<void> {
    const subjectId = subjectOf(user)
    const profile = await this.store.getProfileForSubject(subjectId, ref)
    if (profile === null) throw notFound(`Credential profile "${ref}" was not found.`)
    if (profile.isDefault) {
      throw conflict(
        'The default credential profile cannot be deleted. Make another profile the default first.',
      )
    }
    const deleted = await this.store.deleteProfile(subjectId, profile.id)
    if (!deleted) throw notFound(`Credential profile "${ref}" was not found.`)
  }

  async setDefaultProfile(user: AuthActor, ref: string): Promise<AgentCredentialProfile> {
    const subjectId = subjectOf(user)
    const profile = await this.store.getProfileForSubject(subjectId, ref)
    if (profile === null) throw notFound(`Credential profile "${ref}" was not found.`)
    const updated = await this.store.setDefaultProfile(subjectId, profile.id, this.now())
    if (updated === null) throw notFound(`Credential profile "${ref}" was not found.`)
    return this.profileDto(updated)
  }

  // ── Accounts ──────────────────────────────────────────────────────────────

  async listAccounts(user: AuthActor, profileRef?: string): Promise<AgentCredentialAccount[]> {
    const subjectId = subjectOf(user)
    const profile =
      profileRef === undefined
        ? await this.store.ensureDefaultProfile(this.ownerInput(user, subjectId, this.now()))
        : await this.store.getProfileForSubject(subjectId, profileRef)
    if (profile === null) throw notFound(`Credential profile "${profileRef ?? 'default'}" was not found.`)
    const accounts = await this.store.listAccounts(profile.id)
    return accounts.map((account) => this.accountDto(account))
  }

  async addAccount(
    user: AuthActor,
    body: AddAgentCredentialAccountBody,
  ): Promise<AgentCredentialAccount> {
    const subjectId = subjectOf(user)
    const now = this.now()
    const normalized = normalizeCredentialAccountInput(body)
    const profile =
      body.profile !== undefined
        ? await this.store.getProfileForSubject(subjectId, body.profile)
        : await this.store.ensureDefaultProfile(this.ownerInput(user, subjectId, now))
    if (profile === null) {
      throw notFound(`Credential profile "${body.profile ?? 'default'}" was not found.`)
    }
    const existing = await this.store.countAccountsByCredential(profile.id, body.credentialId)
    const activate = body.activate ?? existing === 0
    const account = await this.store.addAccount({
      profileId: profile.id,
      credentialId: body.credentialId,
      label: normalized.label,
      summary: normalized.summary,
      secretEnvelope: this.cipher.seal(JSON.stringify(normalized.secret)),
      metadata: normalized.metadata,
      active: activate,
      now,
    })
    return this.accountDto(account)
  }

  async activateAccount(user: AuthActor, accountId: string): Promise<AgentCredentialAccount> {
    const account = await this.store.activateAccount(subjectOf(user), accountId, this.now())
    if (account === null) throw notFound(`Credential account ${accountId} was not found.`)
    return this.accountDto(account)
  }

  async deleteAccount(user: AuthActor, accountId: string): Promise<void> {
    const deleted = await this.store.deleteAccount(subjectOf(user), accountId, this.now())
    if (!deleted) throw notFound(`Credential account ${accountId} was not found.`)
  }

  async testAccount(user: AuthActor, accountId: string): Promise<TestAgentCredentialAccountResponse> {
    const found = await this.store.getAccountForSubject(subjectOf(user), accountId)
    if (found === null) throw notFound(`Credential account ${accountId} was not found.`)
    const { account } = found
    const def = tryProviderDef(account.credentialId)
    if (def === null) {
      return {
        accountId: account.id,
        credentialId: account.credentialId,
        ok: false,
        envKeys: [],
        loginFiles: [],
        message: `Unknown credential provider "${account.credentialId}".`,
      }
    }
    const secret = parseSealedSecret(this.cipher, account.secretEnvelope)
    if (secret === null) {
      return {
        accountId: account.id,
        credentialId: account.credentialId,
        ok: false,
        envKeys: [],
        loginFiles: [],
        message: 'The stored secret could not be decrypted with the current deployment key.',
      }
    }
    let envKeys: string[] = []
    let loginFiles: string[] = []
    let matchedHarness: AgentHarness | null = null
    for (const harness of def.harnesses) {
      let injection: AgentCredentialInjection | null = null
      try {
        injection = injectForHarness(account.credentialId, secret, account.metadata, harness)
      } catch (error) {
        return {
          accountId: account.id,
          credentialId: account.credentialId,
          ok: false,
          envKeys: [],
          loginFiles: [],
          message: error instanceof Error ? error.message : 'Credential validation failed.',
        }
      }
      if (injection === null) continue
      const keys = Object.keys(injection.env).sort()
      const files = injection.loginFiles.map((file) => file.path)
      if (keys.length === 0 && files.length === 0) continue
      matchedHarness = harness
      envKeys = keys
      loginFiles = files
      break
    }
    if (matchedHarness === null) {
      return {
        accountId: account.id,
        credentialId: account.credentialId,
        ok: false,
        envKeys: [],
        loginFiles: [],
        message: `This account does not produce any injection for ${def.harnesses.join(', ')}.`,
      }
    }
    return {
      accountId: account.id,
      credentialId: account.credentialId,
      ok: true,
      envKeys,
      loginFiles,
      message: `Maps to ${envKeys.length} environment variable(s) and ${loginFiles.length} login file(s) for ${matchedHarness}.`,
    }
  }

  // ── Resolution (AgentCredentialResolver) ─────────────────────────────────

  async resolveHarnessCredentials(
    user: AuthActor,
    profileRef: string | undefined,
    harness: AgentHarness,
    _explicitEnv?: Record<string, string>,
  ): Promise<AgentCredentialInjection> {
    if (profileRef === 'none') return { env: {}, loginFiles: [] }
    const subjectId = subjectOf(user)
    const profile =
      profileRef === undefined
        ? await this.store.ensureDefaultProfile(
            this.ownerInput(user, subjectId, this.now()),
          )
        : await this.store.getProfileForSubject(subjectId, profileRef)
    if (profile === null) {
      throw badRequest(`Credential profile "${profileRef ?? 'default'}" was not found.`)
    }
    const accounts = await this.store.listAccounts(profile.id)
    const activeByCredential = new Map<AgentCredentialId, AgentCredentialAccountRecord>()
    for (const account of accounts) {
      if (account.active) activeByCredential.set(account.credentialId, account)
    }
    if (activeByCredential.size === 0) return { env: {}, loginFiles: [] }

    const env: Record<string, string> = {}
    const loginFiles: AgentLoginFile[] = []
    const seenPaths = new Set<string>()
    const usedAccountIds: string[] = []
    let primaryUsed = false

    for (const credentialId of AGENT_CREDENTIAL_PRIORITY[harness]) {
      const account = activeByCredential.get(credentialId)
      if (account === undefined) continue
      const def = tryProviderDef(credentialId)
      if (def === null || !def.harnesses.includes(harness)) continue
      if (def.primary && primaryUsed) continue
      const secret = parseSealedSecret(this.cipher, account.secretEnvelope)
      if (secret === null) {
        this.log?.warn(
          { credentialId, accountId: account.id },
          'skipping agent credential account whose secret could not be decrypted',
        )
        continue
      }
      let injection: AgentCredentialInjection | null
      try {
        injection = def.inject(secret, account.metadata, harness)
      } catch (error) {
        this.log?.warn(
          { err: error, credentialId, accountId: account.id },
          'skipping agent credential account that failed to map for harness',
        )
        continue
      }
      if (injection === null) continue
      let contributed = false
      for (const [key, value] of Object.entries(injection.env)) {
        if (env[key] === undefined && value.length > 0) {
          env[key] = value
          contributed = true
        }
      }
      for (const file of injection.loginFiles) {
        if (!seenPaths.has(file.path)) {
          seenPaths.add(file.path)
          loginFiles.push(file)
          contributed = true
        }
      }
      if (contributed) {
        usedAccountIds.push(account.id)
        if (def.primary) primaryUsed = true
      }
    }

    if (usedAccountIds.length > 0) {
      try {
        await this.store.markAccountsUsed(usedAccountIds, this.now())
      } catch (error) {
        this.log?.debug({ err: error }, 'failed to record credential last-used timestamp')
      }
    }
    return { env, loginFiles }
  }
}

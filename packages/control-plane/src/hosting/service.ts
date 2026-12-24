import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { z } from 'zod'
import {
  HostedHostnameSchema, HostedServiceIdSchema, HostingPortSchema,
  type CreateHostedService, type DeployCatalogApp, type HostedDeployHook, type HostedDomain, type HostedPortSuggestionRequest,
  type HostedRelease, type HostedReleaseSpec, type HostedRuntimeTemplateBounds, type HostedService, type HostingConnector,
  type ResizeHostedService, type ResolveHostedImageRequest, type TriggerHostedDeploy, type WebhookEventType,
} from '@corevelos/contract'
import type { Db, Queryable } from '../db/pool.js'
import { noopResourcePolicyHooks, type ResourcePolicyHooks } from '../ports/policy.js'
import type { ProjectActor, ProjectService } from '../projects/service.js'
import { noopOnboardingTracker, type OnboardingTracker } from '../onboarding/service.js'
import type { AuthActor } from '../ports/auth.js'
import { WildcardEdgeDnsAdapter, type HostingDnsConnectAdapter, type HostingEdgeDnsAdapter } from '../ports/hosting.js'
import { noopLifecycleEvents, type LifecycleEventPublisher } from '../webhooks/events.js'
import { AppError, badRequest, conflict, forbidden, notFound } from '../errors.js'
import type { HostingConfig } from './config.js'
import { GitHubAppClient, listGitHubSourceDirectory, readGitHubSourceFile, readPublicGitHubRepository, type GitHubCommitChecks, type SourceDirectoryEntry } from './github.js'
import { resolveOciImageDigest } from './imageResolve.js'
import { HostedReleaseStore, type HostedCiGateRow, type ReleaseWork } from './releases.js'
import { HostedRegistryCredentials } from './registry.js'
import { HostedEnvironmentStore } from './environment.js'
import { suggestSourcePort } from './sourcePort.js'
import { detectSource } from './sourceDetect.js'
import { catalogApp, hostedCatalog, catalogReleaseSpec, catalogEnvironment, type CatalogApp } from './catalog.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { evaluateCiGate } from './ciGate.js'
import { HostedDeployHooks } from './deployHooks.js'
import {
  changedPathsFromPullRequestFiles, changedPathsFromPushPayload, compileHostedPathFilters,
  hasHostedPathFilters, matchesHostedPathFilters,
} from './pathFilter.js'

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const edgeQuery = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('health') }),
  z.object({ kind: z.literal('hostname'), value: HostedHostnameSchema }),
  z.object({ kind: z.literal('port'), value: HostingPortSchema }),
  z.object({ kind: z.literal('publisher-preview'), value: tokenSchema }),
  z.object({ kind: z.literal('publisher'), value: tokenSchema }),
  z.object({ kind: z.literal('client'), value: tokenSchema }),
  z.object({ kind: z.literal('check'), value: HostedServiceIdSchema, revision: z.number().int().nonnegative() }),
])
export const edgeResult = z.object({
  id: HostedServiceIdSchema,
  revision: z.number().int().nonnegative(),
  tier: z.enum(['free', 'paid']).optional(),
  clientFingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
})
export type EdgeQuery = z.infer<typeof edgeQuery>
export type EdgeRoute = z.infer<typeof edgeResult>

type ServiceRow = {
  id: string
  project_id: string
  name: string
  mode: CreateHostedService['mode']
  port: number | null
  active_port?: number | null
  cpu?: number | null
  memory?: number | null
  rootfs_size?: string | null
  hostname: string | null
  public_port: number | null
  dns_id: string | null
  sandbox_id: string | null
  worker_sandbox_id?: string | null
  candidate_sandbox_id: string | null
  created_at: Date
  latest_deployment?: HostedService['latestDeployment'] | null
  source_config?: HostedService['sourceConfig'] | null
  preview_of_service_id?: string | null
  pull_request_number?: number | null
  catalog_app?: string | null
  catalog_volume_id?: string | null
  catalog_request_id?: string | null
}
type GitHubInstallationRow = {
  id: string
  subject_id: string
  installation_id: string | number
  account_login: string
  account_type: 'User' | 'Organization'
  avatar_url: string | null
  suspended_at: Date | null
  created_at: Date
}
type GitHubAuthorizationRow = {
  id: string
  subject_id: string
  project_id: string | null
  service_id: string | null
}
type ServiceSourceRow = {
  service_id: string
  installation_id: string | number
  repository: string
  branch: string
  directory: string | null
  builder: 'auto' | 'dockerfile' | 'railpack'
  dockerfile: string | null
  readiness_path: string | null
  target_port: HostedReleaseSpec['targetPort'] | null
  command: string[] | null
  cpu?: number | null
  memory?: number | null
  rootfs_size?: string | null
  auto_deploy: boolean
  pr_previews: boolean
  wait_for_ci?: boolean
  cancel_in_progress?: boolean
  build_paths?: string[] | null
  ignored_paths?: string[] | null
  actor_sub: string
  organization_id: string | null
  key_id: string | null
  actor_role: string | null
  updated_at: Date
}
type DomainRow = {
  hostname: string
  service_id: string
  verification_token: string
  claimed: boolean
  provider_id: string | null
  status: HostedDomain['status']
}
type DomainAuthorization = {
  service_id: string
  hostname: string
  code_verifier: string
  verification_token: string
  zone: string
}

const newToken = () => randomBytes(32).toString('base64url')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const uniqueViolation = (error: unknown) => (error as { code?: unknown } | null)?.code === '23505'
function uuidV5(name: string): string {
  const bytes = createHash('sha1').update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex')).update(name).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function edgeAuthorized(header: string | undefined, token: string) {
  return header !== undefined && timingSafeEqual(
    createHash('sha256').update(header).digest(),
    createHash('sha256').update(`Bearer ${token}`).digest(),
  )
}

export class HostingService {
  readonly releases: HostedReleaseStore
  readonly registries: HostedRegistryCredentials
  readonly environment: HostedEnvironmentStore
  readonly github: GitHubAppClient | undefined
  private readonly edgeDns: HostingEdgeDnsAdapter
  private readonly dnsConnect: HostingDnsConnectAdapter | undefined
  private readonly releaseSyncQueue = new Map<string, Promise<void>>()
  private readonly policy: ResourcePolicyHooks
  private readonly onboarding: OnboardingTracker
  private readonly events: LifecycleEventPublisher
  private readonly deployHooks: HostedDeployHooks
  constructor(private readonly db: Db, private readonly projects: ProjectService, private readonly settings: HostingConfig,
    overrides?: {
      github?: GitHubAppClient
      billing?: ResourcePolicyHooks
      policy?: ResourcePolicyHooks
      edgeDns?: HostingEdgeDnsAdapter
      dnsConnect?: HostingDnsConnectAdapter
      protectedDomains?: readonly string[]
      onboarding?: OnboardingTracker
      /** Lifecycle webhook publisher for release events; no-op when omitted. */
      events?: LifecycleEventPublisher
    }) {
    this.policy = overrides?.policy ?? overrides?.billing ?? noopResourcePolicyHooks
    this.onboarding = overrides?.onboarding ?? noopOnboardingTracker
    this.events = overrides?.events ?? noopLifecycleEvents
    this.releases = new HostedReleaseStore(
      db,
      settings.HOSTING_TRIAL_BUILD_OVERRIDE,
      this.policy.formatBuildQuotaError?.bind(this.policy),
      settings.HOSTING_CI_WAIT_TIMEOUT_SECONDS ?? 7200,
    )
    this.releases.setTransitionHook(releaseId => { void this.scheduleReleaseTransition(releaseId) })
    this.deployHooks = new HostedDeployHooks(db)
    const namespace = settings.HOSTING_BUILD_REGISTRY_NAMESPACE
    const platformAuth = namespace && settings.HOSTING_BUILD_REGISTRY_USERNAME && settings.HOSTING_BUILD_REGISTRY_PASSWORD
      ? { namespace, username: settings.HOSTING_BUILD_REGISTRY_USERNAME, password: settings.HOSTING_BUILD_REGISTRY_PASSWORD }
      : undefined
    this.registries = new HostedRegistryCredentials(db, settings.HOSTING_REGISTRY_ENCRYPTION_KEY, platformAuth)
    this.environment = new HostedEnvironmentStore(db, settings.HOSTING_ENV_KEY_RING)
    this.github = overrides?.github ?? (settings.HOSTING_GITHUB_APP_ID && settings.HOSTING_GITHUB_APP_SLUG &&
      settings.HOSTING_GITHUB_APP_CLIENT_ID && settings.HOSTING_GITHUB_APP_CLIENT_SECRET &&
      settings.HOSTING_GITHUB_APP_PRIVATE_KEY && settings.HOSTING_GITHUB_WEBHOOK_SECRET && settings.HOSTING_GITHUB_REDIRECT_URI
      ? new GitHubAppClient({
        appId: settings.HOSTING_GITHUB_APP_ID,
        slug: settings.HOSTING_GITHUB_APP_SLUG,
        clientId: settings.HOSTING_GITHUB_APP_CLIENT_ID,
        clientSecret: settings.HOSTING_GITHUB_APP_CLIENT_SECRET,
        privateKeyPem: settings.HOSTING_GITHUB_APP_PRIVATE_KEY,
        webhookSecret: settings.HOSTING_GITHUB_WEBHOOK_SECRET,
        redirectUri: settings.HOSTING_GITHUB_REDIRECT_URI,
        ...(settings.HOSTING_GITHUB_API_URL ? { apiBase: settings.HOSTING_GITHUB_API_URL } : {}),
        ...(settings.HOSTING_GITHUB_OAUTH_URL ? { oauthBase: settings.HOSTING_GITHUB_OAUTH_URL } : {}),
      })
      : undefined)
    if (overrides?.edgeDns) {
      this.edgeDns = overrides.edgeDns
    } else {
      this.edgeDns = new WildcardEdgeDnsAdapter({
        hostingDomain: settings.HOSTING_DOMAIN,
        extraProtectedDomains: overrides?.protectedDomains,
        customDomainsEnabled: settings.HOSTING_CUSTOM_DOMAINS !== 'false',
        customDomainLimit: settings.HOSTING_CF_CUSTOM_DOMAIN_LIMIT,
      })
    }
    this.dnsConnect = overrides?.dnsConnect
  }

  private dto(row: ServiceRow): HostedService {
    return {
      id: row.id, projectId: row.project_id, name: row.name, mode: row.mode, port: row.port,
      ...(row.active_port != null ? { activePort: row.active_port } : {}),
      ...(row.cpu != null ? { cpu: row.cpu } : {}),
      ...(row.memory != null ? { memory: row.memory } : {}),
      ...(row.rootfs_size != null ? { rootfsSize: row.rootfs_size } : {}),
      endpoint: row.hostname && (row.dns_id || !this.edgeDns.requiresAliasRecord) ? `https://${row.hostname}` :
        row.public_port !== null && this.settings.HOSTING_TCP_HOST ? `${this.settings.HOSTING_TCP_HOST}:${row.public_port}` : null,
      sandboxId: row.sandbox_id ?? row.worker_sandbox_id ?? null, pendingSandboxId: row.candidate_sandbox_id, createdAt: row.created_at.toISOString(),
      ...(row.catalog_app ? { catalogAppId: row.catalog_app } : {}),
      ...(row.catalog_app && row.catalog_volume_id ? { catalog: { appId: row.catalog_app, volumeId: row.catalog_volume_id } } : {}),
      ...(row.latest_deployment ? { latestDeployment: row.latest_deployment } : {}),
      ...(row.source_config !== undefined ? { sourceConfig: row.source_config } : {}),
      ...(row.preview_of_service_id ? { previewOfServiceId: row.preview_of_service_id } : {}),
      ...(row.pull_request_number ? { pullRequestNumber: row.pull_request_number } : {}),
    }
  }

  private get connectorGateway() {
    const { HOSTING_CONNECT_HOST: host, HOSTING_CONNECT_PORT: port } = this.settings
    return port === 443 ? `wss://${host}` : `wss://${host}:${port}`
  }

  private async access(actor: ProjectActor, id: string, writable = true, includeDeleted = false) {
    const { rows } = await this.db.query<ServiceRow>(
      `SELECT s.*, (SELECT r.sandbox_id FROM hosted_releases r WHERE r.service_id=s.id AND r.status='active'
        AND s.mode='worker') AS worker_sandbox_id,
        (SELECT r.resolved_port FROM hosted_releases r WHERE r.service_id=s.id AND r.sandbox_id=s.sandbox_id
          AND r.status='active') AS active_port,
        (SELECT jsonb_build_object(
          'installationId', src.installation_id::int,
          'repository', src.repository,
          'branch', src.branch,
          'directory', src.directory,
          'builder', src.builder,
          'dockerfile', src.dockerfile,
          'readinessPath', src.readiness_path,
          'command', src.command,
          'cpu', src.cpu,
          'memory', src.memory,
          'rootfsSize', src.rootfs_size,
          'autoDeploy', src.auto_deploy,
          'prPreviews', src.pr_previews,
          'waitForCi', src.wait_for_ci,
          'cancelInProgress', src.cancel_in_progress,
          'buildPaths', src.build_paths,
          'ignoredPaths', src.ignored_paths,
          'updatedAt', to_char(src.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) || CASE WHEN src.target_port IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('targetPort', src.target_port) END
        FROM hosting_service_sources src WHERE src.service_id=s.id) AS source_config,
        gp.parent_service_id AS preview_of_service_id,
        gp.pr_number AS pull_request_number
        FROM hosted_services s
        LEFT JOIN hosting_github_previews gp ON gp.preview_service_id=s.id
        WHERE s.id=$1 AND ($2::bool OR s.deleted_at IS NULL)`, [id, includeDeleted],
    )
    const row = rows[0]
    if (!row) throw notFound('Hosted service not found.')
    const project = await this.projects.getAccessible(actor, row.project_id)
    if (writable && project.archivedAt !== null) throw conflict('This project is archived.')
    return row
  }

  async get(actor: ProjectActor, id: string) {
    return this.dto(await this.access(actor, id, false))
  }

  async list(
    actor: ProjectActor,
    requestedProjectId?: string,
    inspectTemplateBounds?: (templateId: string) => Promise<HostedRuntimeTemplateBounds | undefined>,
  ) {
    const projectId = requestedProjectId ?? await this.projects.resolveForCreate(actor, undefined)
    if (!projectId) throw notFound('Project not found.')
    await this.projects.getAccessible(actor, projectId)
    const [{ rows }, runtimeTemplateBounds] = await Promise.all([
      this.db.query<ServiceRow>(
        `SELECT s.*, (SELECT r.sandbox_id FROM hosted_releases r WHERE r.service_id=s.id AND r.status='active'
          AND s.mode='worker') AS worker_sandbox_id,
          (SELECT r.resolved_port FROM hosted_releases r WHERE r.service_id=s.id AND r.sandbox_id=s.sandbox_id
            AND r.status='active') AS active_port,
          (SELECT jsonb_build_object('id', r.id, 'status', r.status) FROM hosted_releases r WHERE r.service_id=s.id
            ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS latest_deployment,
          (SELECT jsonb_build_object(
            'installationId', src.installation_id::int,
            'repository', src.repository,
            'branch', src.branch,
            'directory', src.directory,
            'builder', src.builder,
            'dockerfile', src.dockerfile,
            'readinessPath', src.readiness_path,
            'command', src.command,
            'cpu', src.cpu,
            'memory', src.memory,
            'rootfsSize', src.rootfs_size,
            'autoDeploy', src.auto_deploy,
            'prPreviews', src.pr_previews,
            'waitForCi', src.wait_for_ci,
            'cancelInProgress', src.cancel_in_progress,
            'buildPaths', src.build_paths,
            'ignoredPaths', src.ignored_paths,
            'updatedAt', to_char(src.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ) || CASE WHEN src.target_port IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('targetPort', src.target_port) END
          FROM hosting_service_sources src WHERE src.service_id=s.id) AS source_config,
          gp.parent_service_id AS preview_of_service_id,
          gp.pr_number AS pull_request_number
          FROM hosted_services s
          LEFT JOIN hosting_github_previews gp ON gp.preview_service_id=s.id
          WHERE s.project_id=$1 AND s.deleted_at IS NULL ORDER BY s.created_at DESC`, [projectId],
      ),
      this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE && inspectTemplateBounds
        ? inspectTemplateBounds(this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE).catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    return {
      services: rows.map(row => this.dto(row)), sharedOutboundIpv4: this.settings.HOSTING_SHARED_OUTBOUND_IPV4 ?? null,
      customDomainsAvailable: this.edgeDns.customDomainsEnabled,
      publicTcpAvailable: this.settings.HOSTING_TCP_RANGE !== undefined,
      managedReleasesAvailable: this.settings.HOSTING_RELEASES_ENABLED === 'true',
      releaseTargetPortsAvailable: this.settings.HOSTING_RELEASES_ENABLED === 'true',
      imageReleasesAvailable: this.settings.HOSTING_RELEASES_ENABLED === 'true' && Boolean(this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE),
      githubReleasesAvailable: Boolean(this.settings.HOSTING_BUILD_TEMPLATE),
      githubAppAvailable: Boolean(this.github),
      buildRegistry: this.settings.HOSTING_BUILD_REGISTRY_NAMESPACE?.split('/')[0],
      buildRegistryManaged: Boolean(this.registries.platformRegistry),
      environmentAvailable: this.settings.HOSTING_RELEASES_ENABLED === 'true' && this.environment.available,
      ...(runtimeTemplateBounds ? { runtimeTemplateBounds } : {}),
    }
  }

  async create(actor: ProjectActor, body: CreateHostedService, requireNew = false) {
    await this.projects.resolveForCreate(actor, body.projectId)
    const port = body.mode === 'worker' ? null : body.port
    if (body.mode === 'worker' && this.settings.HOSTING_RELEASES_ENABLED !== 'true') throw conflict('Managed workers are disabled.')
    if (port === 49983 || port === 49999) throw badRequest('Choose an application port. This port is reserved for sandbox management.')
    const range = this.settings.HOSTING_TCP_RANGE
    if (body.mode === 'tcp' && !range) throw conflict('Public TCP is not configured.')
    const row = await this.db.withTransaction(async tx => {
      const project = await tx.query('SELECT id FROM projects WHERE id=$1 AND archived_at IS NULL FOR UPDATE', [body.projectId])
      if (!project.rowCount) throw conflict('This project is archived.')
      const existing = (await tx.query<ServiceRow>(
        'SELECT * FROM hosted_services WHERE project_id=$1 AND name=$2 AND deleted_at IS NULL', [body.projectId, body.name],
      )).rows[0]
      if (existing) {
        if (requireNew || existing.mode !== body.mode || existing.port !== port) throw conflict('That application name is already in use in this project.')
        return existing
      }
      const { rows: [count] } = await tx.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM hosted_services WHERE project_id=$1 AND deleted_at IS NULL', [body.projectId],
      )
      if (count!.count >= 25) throw new AppError(409, 'quota_exceeded', 'This project has reached its hosted service limit.')
      let publicPort: number | null = null
      if (body.mode === 'tcp' && range) {
        await tx.query('SELECT pg_advisory_xact_lock(627184, 1)')
        const { rows: [next] } = await tx.query<{ port: number }>(`
          SELECT candidate AS port FROM generate_series($1::int,$2::int) candidate
          LEFT JOIN hosted_services s ON s.public_port=candidate AND s.deleted_at IS NULL
          WHERE s.public_port IS NULL ORDER BY candidate LIMIT 1`, [range.start, range.end])
        if (!next) throw new AppError(503, 'cluster_at_capacity', 'No public TCP endpoints are currently available.')
        publicPort = next.port
      }
      const id = randomUUID().replaceAll('-', '')
      const hostname = body.mode === 'https' ? `app-${body.name}-${id.slice(0, 16)}.${this.settings.HOSTING_DOMAIN}` : null
      return (await tx.query<ServiceRow>(`
        INSERT INTO hosted_services (id,project_id,name,mode,port,hostname,public_port,cpu,memory,rootfs_size)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [
          `svc_${id}`, body.projectId, body.name, body.mode, port, hostname, publicPort,
          body.cpu ?? null, body.memory ?? null, body.rootfsSize ?? null,
        ])).rows[0]!
    })
    const created = await this.ensureServiceDns(row)
    this.onboarding.markAppCreated(actor.sub)
    return created
  }

  private catalogAppEnabled(app: CatalogApp) {
    return this.catalogEnabled && (!app.templateSetting || Boolean(this.settings[app.templateSetting]))
  }

  private get catalogEnabled() {
    return this.settings.HOSTING_RELEASES_ENABLED === 'true' &&
      Boolean(this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE) && this.environment.available
  }

  async catalog(
    inspectTemplateBounds?: (templateId: string) => Promise<HostedRuntimeTemplateBounds | undefined>,
  ) {
    const [dockerBounds, openclawBounds] = inspectTemplateBounds
      ? await Promise.all([
          this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE
            ? inspectTemplateBounds(this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE).catch(() => undefined)
            : Promise.resolve(undefined),
          this.settings.HOSTING_RELEASE_OPENCLAW_TEMPLATE
            ? inspectTemplateBounds(this.settings.HOSTING_RELEASE_OPENCLAW_TEMPLATE).catch(() => undefined)
            : Promise.resolve(undefined),
        ])
      : [undefined, undefined]
    return hostedCatalog.map(app => {
      const bounds = app.templateSetting === 'HOSTING_RELEASE_OPENCLAW_TEMPLATE'
        ? openclawBounds
        : dockerBounds
      return {
        id: app.id, name: app.name, version: app.version, access: app.access, port: app.port,
        description: app.unavailableReason ? `${app.description} ${app.unavailableReason}` : app.description,
        enabled: !app.unavailableReason && this.catalogAppEnabled(app),
        ...(app.requiredVcpu ? { requiredVcpu: app.requiredVcpu } : {}),
        ...(app.requiredMemoryMib ? { requiredMemoryMib: app.requiredMemoryMib } : {}),
        ...(bounds ? { templateBounds: bounds } : {}),
        ...(app.defaultUsername ? { defaultAdminUsername: app.defaultUsername } : {}),
        ...(app.usernameVariable ? { usernameVariable: app.usernameVariable } : {}),
      }
    })
  }

  private assertCatalogComputeMinimums(app: CatalogApp, cpu: number | undefined, memory: number | undefined) {
    if (cpu !== undefined && app.requiredVcpu !== undefined && cpu < app.requiredVcpu * 1000) {
      throw badRequest(`${app.name} requires at least ${app.requiredVcpu} vCPU.`)
    }
    if (memory !== undefined && app.requiredMemoryMib !== undefined && memory < app.requiredMemoryMib) {
      throw badRequest(`${app.name} requires at least ${app.requiredMemoryMib} MiB RAM.`)
    }
  }

  async deployCatalog(actor: AuthActor, sandboxes: CubeSandboxService, appId: string, input: DeployCatalogApp) {
    const app = catalogApp(appId)
    if (!app) throw notFound('Catalog app not found.')
    if (app.unavailableReason) throw conflict(app.unavailableReason)
    if (!this.catalogEnabled) throw conflict('Catalog deployments are unavailable.')
    if (!this.catalogAppEnabled(app)) throw conflict(`${app.name} requires a configured runtime template.`)
    this.assertCatalogComputeMinimums(app, input.cpu, input.memory)
    if (app.id === 'openclaw' && (!input.modelProvider || !input.providerApiKey)) {
      throw badRequest('Choose a model provider and provide its API key to start OpenClaw.')
    }
    if (app.id !== 'openclaw' && (input.modelProvider || input.providerApiKey)) {
      throw badRequest(`${app.name} does not accept a model provider key.`)
    }
    if (input.adminUsername !== undefined && !app.usernameVariable) {
      throw badRequest(`${app.name} does not accept an initial admin username.`)
    }
    const adminUsername = app.usernameVariable ? (input.adminUsername ?? app.defaultUsername) : undefined
    if (app.id === 'n8n') {
      if (!adminUsername || !z.email().safeParse(adminUsername).success) {
        throw badRequest('n8n requires a valid email address for the initial admin username.')
      }
      if (input.adminPassword.length > 64 || !/[A-Z]/.test(input.adminPassword) || !/\d/.test(input.adminPassword)) {
        throw badRequest('n8n requires a 16-64 character password containing an uppercase letter and a number.')
      }
    }
    const volumeId = input.volumeId ?? null
    if (volumeId && !sandboxes.catalogStorageAvailable) throw conflict('Persistent storage is unavailable. Choose temporary storage to try the app.')
    await this.projects.resolveForCreate(actor, input.projectId)
    if (actor.viaApiKey || !await this.projects.canManageProject(actor, input.projectId)) {
      throw forbidden('Sign in as a project administrator or owner to deploy a catalog app.')
    }
    const runtimeTemplate = app.templateSetting ? this.settings[app.templateSetting] : this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE
    await sandboxes.validateHostedCompute(actor, {
      ...(runtimeTemplate ? { template: runtimeTemplate } : {}),
      ...(input.cpu !== undefined ? { cpu: input.cpu } : {}),
      ...(input.memory !== undefined ? { memory: input.memory } : {}),
      ...(input.rootfsSize !== undefined ? { rootfsSize: input.rootfsSize } : {}),
      isReplacement: false,
    })

    const create = (assertUnmounted?: () => Promise<void>) => this.db.withTransaction(async tx => {
      const project = await tx.query('SELECT id FROM projects WHERE id=$1 AND archived_at IS NULL FOR UPDATE', [input.projectId])
      if (!project.rowCount) throw conflict('This project is archived.')
      const { rows: [existing] } = await tx.query<ServiceRow>(`
        SELECT * FROM hosted_services WHERE project_id=$1 AND catalog_request_id=$2`, [input.projectId, input.requestId])
      if (existing) {
        if (existing.name !== input.name || existing.catalog_app !== app.id || existing.catalog_volume_id !== volumeId ||
          (existing.cpu ?? null) !== (input.cpu ?? null) || (existing.memory ?? null) !== (input.memory ?? null) ||
          (existing.rootfs_size ?? null) !== (input.rootfsSize ?? null) ||
          !(await tx.query('SELECT 1 FROM hosted_services WHERE id=$1 AND deleted_at IS NULL', [existing.id])).rowCount) {
          throw conflict('This request ID already belongs to a different or deleted deployment.')
        }
        return { row: existing, release: await this.releases.byRequest(tx, existing.id, input.requestId) }
      }
      const { rows: [limits] } = await tx.query<{ count: number, name_taken: boolean, volume_taken: boolean }>(`
        SELECT (SELECT count(*)::int FROM hosted_services WHERE project_id=$1 AND deleted_at IS NULL) AS count,
          EXISTS (SELECT 1 FROM hosted_services WHERE project_id=$1 AND name=$2 AND deleted_at IS NULL) AS name_taken,
          EXISTS (SELECT 1 FROM hosted_services WHERE catalog_volume_id=$3 AND deleted_at IS NULL) AS volume_taken`,
      [input.projectId, input.name, volumeId])
      if (limits!.name_taken) throw conflict('That application name is already in use in this project.')
      if (limits!.volume_taken) throw conflict('This volume is already reserved for an application.')
      if (limits!.count >= 25) throw new AppError(409, 'quota_exceeded', 'This project has reached its hosted service limit.')
      await assertUnmounted?.()
      const id = randomUUID().replaceAll('-', '')
      const hostname = app.access === 'https' ? `app-${input.name}-${id.slice(0, 16)}.${this.settings.HOSTING_DOMAIN}` : null
      const { rows: [row] } = await tx.query<ServiceRow>(`
        INSERT INTO hosted_services (id,project_id,name,mode,port,hostname,catalog_app,catalog_volume_id,catalog_request_id,cpu,memory,rootfs_size)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [`svc_${id}`, input.projectId, input.name, app.access, app.port, hostname, app.id, volumeId, input.requestId,
        input.cpu ?? null, input.memory ?? null, input.rootfsSize ?? null])
      await this.environment.write(tx, row!.id, catalogEnvironment(app, input.adminPassword, adminUsername, input))
      const release = await this.releases.enqueue(
        actor, row!.id, input.requestId,
        catalogReleaseSpec(app, this.settings, {
          ...(input.cpu !== undefined ? { cpu: input.cpu } : {}),
          ...(input.memory !== undefined ? { memory: input.memory } : {}),
          ...(input.rootfsSize !== undefined ? { rootfsSize: input.rootfsSize } : {}),
        }),
        false, { catalogTransaction: tx },
      )
      return { row: row!, release }
    })
    const result = volumeId
      ? await sandboxes.withCatalogVolume(actor, volumeId, input.projectId, create)
      : await create()
    const service = await this.ensureServiceDns(result.row)
    this.onboarding.markAppCreated(actor.sub)
    return { service, release: result.release }
  }

  private async ensureServiceDns(row: ServiceRow) {
    if (!row.hostname || row.dns_id || !this.edgeDns.requiresAliasRecord) return this.dto(row)
    const dnsId = await this.edgeDns.ensureAlias(row.hostname, row.id)
    if (!dnsId) return this.dto(row)
    const updated = await this.db.query<ServiceRow>(
      'UPDATE hosted_services SET dns_id=$2 WHERE id=$1 AND deleted_at IS NULL RETURNING *', [row.id, dnsId],
    )
    if (!updated.rows[0]) {
      await this.edgeDns.removeAlias(row.hostname, row.id, dnsId)
      throw notFound('Hosted service not found.')
    }
    return this.dto(updated.rows[0])
  }

  async bind(
    actor: ProjectActor, id: string, sandboxId: string,
    inspect: (id: string) => Promise<{ projectId?: string, state: string }>,
    prepare?: (id: string, port: number) => Promise<(config: HostingConnector) => Promise<void>>,
    initial = false,
  ) {
    const row = await this.access(actor, id)
    if (row.catalog_app) throw conflict('Catalog apps can only connect to their managed runtime.')
    if (row.port === null) throw conflict('Workers run managed releases without attaching a machine to an address.')
    const sandbox = await inspect(sandboxId)
    if (sandbox.projectId !== row.project_id) throw notFound('Sandbox not found in this project.')
    if (sandbox.state !== 'running') throw conflict('Start the sandbox before attaching a hosted service.')
    if (initial && (row.sandbox_id || row.candidate_sandbox_id))
      throw conflict('This application already has a machine connection. Open its access settings to manage it.')
    const launch = await prepare?.(sandboxId, row.port)
    const token = newToken()
    const updated = await this.db.withTransaction(async tx => {
      const { rows: [locked] } = await tx.query<Pick<ServiceRow, 'sandbox_id' | 'candidate_sandbox_id'>>(
        'SELECT sandbox_id,candidate_sandbox_id FROM hosted_services WHERE id=$1 FOR UPDATE', [id],
      )
      if (initial && (locked?.sandbox_id || locked?.candidate_sandbox_id))
        throw conflict('This application already has a machine connection. Open its access settings to manage it.')
      const managed = await tx.query(`SELECT 1 FROM hosted_releases
        WHERE (service_id=$1 AND status IN ('queued','deploying','active')) OR sandbox_id=$2`, [id, sandboxId])
      if (managed.rowCount) throw conflict('Stop the managed release before attaching a sandbox manually.')
      return tx.query(`UPDATE hosted_services SET candidate_sandbox_id=$2,candidate_hash=$3
        WHERE id=$1 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM projects p WHERE p.id=project_id AND p.archived_at IS NULL)`,
      [id, sandboxId, digest(token)])
    })
    if (!updated.rowCount) throw notFound('Hosted service not found.')
    const connector = { gateway: this.connectorGateway, serviceId: id, port: row.port, token }
    try {
      await launch?.(connector)
      return connector
    } catch (error) {
      await this.db.query(`
        UPDATE hosted_services SET candidate_sandbox_id=NULL,candidate_hash=NULL
        WHERE id=$1 AND candidate_hash=$2 AND deleted_at IS NULL`, [id, digest(token)])
      throw error
    }
  }

  async stageRelease(release: ReleaseWork, sandboxId: string, port = release.port): Promise<HostingConnector> {
    if (port === null) throw conflict('A worker release has no publisher port.')
    const token = newToken()
    await this.db.withTransaction(async tx => {
      await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [release.service_id])
      const { rowCount } = await tx.query(`WITH candidate AS (
        UPDATE hosted_services s SET candidate_sandbox_id=$2,candidate_hash=$3
        FROM hosted_releases r, projects p WHERE s.id=$1 AND s.deleted_at IS NULL AND s.candidate_sandbox_id IS NULL
          AND p.id=s.project_id AND p.archived_at IS NULL AND r.service_id=s.id AND r.id=$4 AND r.lease_token=$5
          AND r.sandbox_id=$2 AND r.status='deploying' AND r.lease_until>now()
        RETURNING s.id
      )
      UPDATE hosted_releases r SET resolved_port=$6 FROM candidate WHERE r.id=$4 AND r.service_id=candidate.id
        AND r.lease_token=$5 AND r.status='deploying' AND r.lease_until>now()`,
      [release.service_id, sandboxId, digest(token), release.id, release.lease_token, port])
      if (!rowCount) throw conflict('The release can no longer attach to this service.')
    })
    return {
      gateway: this.connectorGateway, serviceId: release.service_id, port, token,
      ...(release.spec.readinessPath ? { readinessPath: release.spec.readinessPath } : {}),
    }
  }

  async activateWorker(release: ReleaseWork, sandboxId: string) {
    const promoted = await this.db.withTransaction(async tx => {
      const { rowCount } = await tx.query(`SELECT s.id FROM hosted_services s JOIN projects p ON p.id=s.project_id
        WHERE s.id=$1 AND s.mode='worker' AND s.deleted_at IS NULL AND p.archived_at IS NULL FOR UPDATE OF s`, [release.service_id])
      return rowCount > 0 && this.releases.promote(tx, release.service_id, sandboxId)
    })
    if (promoted) void this.scheduleReleaseTransition(release.id)
    return promoted
  }

  async privateCredentials(actor: ProjectActor, id: string, revoke = false) {
    const row = await this.access(actor, id)
    if (row.mode !== 'private' || row.port === null) throw conflict('Only private services use client credentials.')
    const token = newToken()
    const update = await this.db.query(
      'UPDATE hosted_services SET client_hash=$2 WHERE id=$1 AND deleted_at IS NULL', [id, revoke ? null : digest(token)],
    )
    if (!update.rowCount) throw notFound('Hosted service not found.')
    return { gateway: this.connectorGateway, serviceId: id, port: row.port, token }
  }

  async disconnect(actor: ProjectActor, id: string) {
    const row = await this.access(actor, id)
    await this.db.withTransaction(async tx => {
      await tx.query(`UPDATE hosted_services SET sandbox_id=NULL,publisher_hash=NULL,
        candidate_sandbox_id=NULL,candidate_hash=NULL,revision=revision+1
        WHERE id=$1 AND deleted_at IS NULL`, [row.id])
      await this.releases.retire(tx, row.id)
    })
  }

  private async domains(tx: Queryable, id: string) {
    return (await tx.query<DomainRow>('SELECT * FROM hosted_domains WHERE service_id=$1 ORDER BY created_at', [id])).rows
  }

  private certificateRecord(hostname: string) {
    const id = this.settings.HOSTING_CF_DCV_DELEGATION_ID
    if (!id) return undefined
    const value = hostname + '.' + id + '.dcv.cloudflare.com'
    if (value.length > 253) return undefined
    return { type: 'CNAME' as const, name: '_acme-challenge.' + hostname, value }
  }

  private ownershipRecord(row: DomainRow) {
    return { type: 'TXT' as const, name: '_corevelos-challenge.' + row.hostname, value: row.verification_token }
  }

  private domainDto(row: DomainRow, validation: HostedDomain['validation'] = []): HostedDomain {
    const certificate = this.certificateRecord(row.hostname)
    if (!row.claimed) {
      validation = [this.ownershipRecord(row)]
      if (certificate) validation.push(certificate)
    }
    return {
      hostname: row.hostname, status: row.status, cnameTarget: this.settings.HOSTING_CONNECT_HOST,
      validation: row.status === 'pending' ? validation : [],
      dnsConnectAvailable: Boolean(this.dnsConnect && certificate && row.status === 'pending'),
    }
  }

  async listDomains(actor: ProjectActor, id: string) {
    await this.access(actor, id, false)
    return (await this.domains(this.db, id)).map(row => this.domainDto(row))
  }

  async connectDomain(actor: ProjectActor, id: string, hostname: string) {
    await this.access(actor, id)
    const { rows: [row] } = await this.db.query<DomainRow>(
      'SELECT * FROM hosted_domains WHERE service_id=$1 AND hostname=$2', [id, hostname],
    )
    if (!row) throw notFound('Custom domain not found.')
    const record = this.certificateRecord(hostname)
    if (!this.dnsConnect || !record || row.status !== 'pending') return { url: null }
    const zone = await this.dnsConnect.detectZone(hostname).catch(() => null)
    if (!zone) return { url: null }
    const state = newToken()
    const verifier = newToken()
    await this.db.query('DELETE FROM hosting_dns_authorizations WHERE expires_at <= now()')
    const pending = await this.db.query(`
      INSERT INTO hosting_dns_authorizations
        (service_id, hostname, actor_sub, organization_id, state_hash, code_verifier, verification_token, zone, expires_at)
      SELECT service_id, hostname, $3, $4, $5, $6, verification_token, $7, now() + interval '10 minutes'
      FROM hosted_domains WHERE service_id=$1 AND hostname=$2 AND status='pending' AND verification_token=$8
      ON CONFLICT (service_id, hostname, actor_sub) DO UPDATE SET
        organization_id=excluded.organization_id, state_hash=excluded.state_hash, code_verifier=excluded.code_verifier,
        verification_token=excluded.verification_token, zone=excluded.zone, expires_at=excluded.expires_at
    `, [id, hostname, actor.sub, actor.organizationId ?? null, digest(state), verifier, zone, row.verification_token])
    if (!pending.rowCount) return { url: null }
    return { url: this.dnsConnect.consent(state, verifier) }
  }

  async completeDnsConnect(actor: ProjectActor, state: string, code: string | undefined) {
    const dns = this.dnsConnect
    if (!dns) throw notFound('Automatic DNS setup is unavailable.')
    const { rows: [pending] } = await this.db.query<DomainAuthorization>(`
      DELETE FROM hosting_dns_authorizations
      WHERE state_hash=$1 AND actor_sub=$2 AND organization_id IS NOT DISTINCT FROM $3::text AND expires_at > now()
      RETURNING service_id, hostname, code_verifier, verification_token, zone
    `, [digest(state), actor.sub, actor.organizationId ?? null])
    if (!pending) throw badRequest('DNS authorization has expired. Start again from Hosting.')
    const { hostname, service_id: id, zone } = pending
    await this.access(actor, id)
    const result = { serviceId: id, hostname }
    if (!code) return { ...result, status: 'cancelled' as const }
    const certificate = this.certificateRecord(hostname)
    if (!certificate || (await dns.detectZone(hostname).catch(() => null)) !== zone) {
      throw conflict('This hostname no longer uses the same Cloudflare DNS zone. Start again or use manual setup.')
    }
    await dns.withToken(code, pending.code_verifier, token => this.db.withTransaction(async tx => {
      const { rows: [row] } = await tx.query<DomainRow>(`
        SELECT d.* FROM hosted_domains d JOIN hosted_services s ON d.service_id=s.id JOIN projects p ON s.project_id=p.id
        WHERE d.service_id=$1 AND d.hostname=$2 AND s.deleted_at IS NULL AND p.archived_at IS NULL
        FOR UPDATE OF d
      `, [id, hostname])
      if (!row || row.status !== 'pending' || row.verification_token !== pending.verification_token) {
        throw conflict('The domain changed during DNS authorization. Start again from Hosting.')
      }
      await dns.apply(zone, [
        this.ownershipRecord(row),
        { type: 'CNAME', name: hostname, value: this.settings.HOSTING_CONNECT_HOST },
        certificate,
      ], token)
    }))
    return { ...result, status: 'applied' as const }
  }

  async claimDomain(actor: ProjectActor, id: string, hostname: string) {
    const row = await this.access(actor, id)
    if (!this.edgeDns.customDomainsEnabled || row.mode !== 'https') {
      throw conflict('Custom domains are available for public HTTPS services.')
    }
    if (row.preview_of_service_id) {
      throw conflict('Custom domains cannot be attached to temporary pull request preview services.')
    }
    const protectedDomains = this.edgeDns.protectedDomains
    if (protectedDomains.some(root => hostname === root || hostname.endsWith('.' + root)) || hostname.length > 230) {
      throw badRequest('Use a domain you manage outside the reserved platform domains.')
    }
    return this.db.withTransaction(async tx => {
      const service = await tx.query('SELECT id FROM hosted_services WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id])
      if (!service.rowCount) throw notFound('Hosted service not found.')
      const domains = await this.domains(tx, id)
      const existing = domains.find(domain => domain.hostname === hostname)
      if (existing) return this.domainDto(existing)
      if (domains.length >= 3) throw new AppError(409, 'quota_exceeded', 'This service has reached its custom domain limit.')
      const { rows } = await tx.query<DomainRow>(`
        INSERT INTO hosted_domains (service_id,hostname,verification_token)
        VALUES ($1,$2,$3) RETURNING *`, [id, hostname, newToken()])
      return this.domainDto(rows[0]!)
    })
  }

  private async verifyDnsRouting(hostname: string, targetHost: string): Promise<boolean> {
    const resolver = new Resolver({ timeout: 1500, tries: 2 })
    const normalizedTarget = targetHost.toLowerCase().replace(/\.$/, '')
    const cnames = await resolver.resolveCname(hostname + '.').catch(() => [] as string[])
    if (cnames.some(value => value.toLowerCase().replace(/\.$/, '') === normalizedTarget)) {
      return true
    }
    // Support apex / root domains using CNAME flattening, ALIAS, ANAME, or direct edge A/AAAA
    // records where DNS resolves directly to the target host's IPs instead of returning a CNAME RR.
    const [targetV4, targetV6] = await Promise.all([
      resolver.resolve4(normalizedTarget + '.').catch(() => [] as string[]),
      resolver.resolve6(normalizedTarget + '.').catch(() => [] as string[]),
    ])
    const targetIps = new Set([...targetV4, ...targetV6].map(ip => ip.toLowerCase()))
    if (targetIps.size === 0) return false
    const [hostV4, hostV6] = await Promise.all([
      resolver.resolve4(hostname + '.').catch(() => [] as string[]),
      resolver.resolve6(hostname + '.').catch(() => [] as string[]),
    ])
    const hostIps = [...hostV4, ...hostV6].map(ip => ip.toLowerCase())
    return hostIps.length > 0 && hostIps.every(ip => targetIps.has(ip))
  }

  private async verifyDomain(id: string, hostname: string): Promise<DomainRow> {
    const query = 'SELECT * FROM hosted_domains WHERE service_id=$1 AND hostname=$2'
    const { rows: [requested] } = await this.db.query<DomainRow>(query, [id, hostname])
    if (!requested) throw notFound('Custom domain not found.')
    if (requested.claimed || requested.status === 'removing') return requested
    const dns = new Resolver({ timeout: 1500, tries: 2 })
    const entries = await dns.resolveTxt(`_corevelos-challenge.${hostname}.`).catch(() => [])
    if (!entries.some(parts => parts.join('') === requested.verification_token)) return requested
    try {
      return await this.db.withTransaction(async tx => {
        const { rows: [row] } = await tx.query<DomainRow>(query + ' FOR UPDATE', [id, hostname])
        if (!row) throw notFound('Custom domain not found.')
        if (row.claimed || row.status === 'removing' || row.verification_token !== requested.verification_token) return row
        await tx.query('SELECT pg_advisory_xact_lock(627184, 2)')
        const { rows: [usage] } = await tx.query<{ count: number }>('SELECT count(*)::int AS count FROM hosted_domains WHERE claimed')
        if (usage!.count >= this.edgeDns.customDomainLimit) {
          throw new AppError(409, 'quota_exceeded', 'Custom domain capacity is currently full.')
        }
        return (await tx.query<DomainRow>(
          'UPDATE hosted_domains SET claimed=true WHERE service_id=$1 AND hostname=$2 RETURNING *', [id, hostname],
        )).rows[0]!
      })
    } catch (error) {
      if (uniqueViolation(error)) throw conflict('This domain is already linked to another hosted service.')
      throw error
    }
  }

  async refreshDomain(actor: ProjectActor, id: string, hostname: string) {
    await this.access(actor, id)
    if (!this.edgeDns.customDomainsEnabled) throw conflict('Custom domains are not configured.')
    const claim = await this.verifyDomain(id, hostname)
    if (claim.status === 'removing') throw conflict('This domain is being removed.')
    if (!claim.claimed) return this.domainDto(claim)
    const certificate = this.certificateRecord(hostname)
    const conflicting = certificate && this.dnsConnect
      ? await this.dnsConnect.certificateRecordConflicts(certificate.name, certificate.value).catch(() => true)
      : false
    return this.db.withTransaction(async tx => {
      const { rows: [row] } = await tx.query<DomainRow>(`
        SELECT * FROM hosted_domains WHERE service_id=$1 AND hostname=$2 FOR UPDATE`, [id, hostname])
      if (!row) throw notFound('Custom domain not found.')
      if (row.status === 'removing' || row.verification_token !== claim.verification_token) throw conflict('This domain registration changed. Refresh and check again.')
      const state = await this.edgeDns.ensureCustomDomain(hostname, row.provider_id)
      const routed = state.active
        ? await this.verifyDnsRouting(hostname, this.settings.HOSTING_CONNECT_HOST)
        : false
      row.status = routed ? 'active' : 'pending'
      await tx.query(`
        UPDATE hosted_domains SET provider_id=$3,status=$4 WHERE service_id=$1 AND hostname=$2`, [id, hostname, state.id, row.status])
      if (row.status !== 'pending' || !certificate) return this.domainDto(row, state.validation)
      const validation = conflicting ? state.validation : [
        ...state.validation.filter(record => record.name.toLowerCase().replace(/\.$/, '') !== certificate.name),
        certificate,
      ]
      return this.domainDto(row, validation)
    })
  }

  async removeDomain(actor: ProjectActor, id: string, hostname: string) {
    await this.access(actor, id, false)
    await this.db.query(
      "UPDATE hosted_domains SET status='removing' WHERE service_id=$1 AND hostname=$2", [id, hostname],
    )
    await this.db.withTransaction(async tx => {
      const { rows: [row] } = await tx.query<DomainRow>(`
        SELECT * FROM hosted_domains WHERE service_id=$1 AND hostname=$2 AND status='removing' FOR UPDATE`, [id, hostname])
      if (!row) return
      if (row.claimed) {
        await this.edgeDns.removeCustomDomain(hostname, row.provider_id)
      }
      await tx.query('DELETE FROM hosted_domains WHERE service_id=$1 AND hostname=$2', [id, hostname])
    })
  }

  private async retireAndDeleteService(tx: Queryable, id: string) {
    await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [id])
    await tx.query(`
      UPDATE hosted_services SET deleted_at=now(),publisher_hash=NULL,client_hash=NULL,sandbox_id=NULL,
        candidate_hash=NULL,candidate_sandbox_id=NULL,revision=revision+1
      WHERE id=$1 AND deleted_at IS NULL`, [id])
    await this.releases.retire(tx, id)
    await tx.query('DELETE FROM hosted_registry_credentials WHERE service_id=$1', [id])
    await tx.query('DELETE FROM hosting_service_sources WHERE service_id=$1', [id])
    await tx.query('DELETE FROM hosting_deploy_hooks WHERE service_id=$1', [id])
    await tx.query(`UPDATE hosted_environment_revisions SET revoked_at=COALESCE(revoked_at,now()),iv=NULL,auth_tag=NULL,ciphertext=NULL
      WHERE service_id=$1 AND revoked_at IS NULL`, [id])
  }

  async remove(actor: ProjectActor & { viaApiKey?: true }, id: string) {
    const row = await this.access(actor, id, false, true)
    const canManage = !actor.viaApiKey && await this.projects.canManageProject(actor, row.project_id)
    const previewChildren = await this.db.withTransaction(async tx => {
      await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [id])
      if ((await this.domains(tx, id)).length) throw conflict('Remove custom domains before deleting this service.')
      if (!canManage && (await tx.query(`SELECT 1 FROM hosted_environment_revisions
        WHERE service_id=$1 AND revoked_at IS NULL LIMIT 1`, [id])).rowCount) {
        throw forbidden('A project administrator must delete a service with hosted environment values.')
      }
      const { rows: children } = await tx.query<{ id: string, hostname: string | null, dns_id: string | null }>(`
        SELECT s.id, s.hostname, s.dns_id FROM hosting_github_previews gp
        JOIN hosted_services s ON s.id=gp.preview_service_id
        WHERE gp.parent_service_id=$1 AND s.deleted_at IS NULL FOR UPDATE OF s`, [id])
      await this.retireAndDeleteService(tx, id)
      for (const child of children) {
        await this.retireAndDeleteService(tx, child.id)
      }
      return children
    })
    for (const target of [{ id: row.id, hostname: row.hostname, dns_id: row.dns_id }, ...previewChildren]) {
      await this.deactivateGitHubDeployments(target.id).catch(() => {})
      if (target.hostname && this.edgeDns.requiresAliasRecord) {
        await this.edgeDns.removeAlias(target.hostname, target.id, target.dns_id ?? undefined)
        await this.db.query('UPDATE hosted_services SET dns_id=NULL WHERE id=$1', [target.id]).catch(() => {})
      }
    }
  }

  async expirePreviews() {
    const removed = await this.db.withTransaction(async tx => {
      const { rows } = await tx.query<{ id: string; hostname: string | null; dns_id: string | null }>(`
        SELECT s.id,s.hostname,s.dns_id FROM hosted_services s
        JOIN hosting_github_previews p ON p.preview_service_id=s.id
        WHERE s.deleted_at IS NULL AND s.created_at<now()-interval '72 hours'
          AND p.updated_at<now()-interval '72 hours'
          AND NOT EXISTS (SELECT 1 FROM hosted_releases r WHERE r.service_id=s.id
            AND (r.created_at>=now()-interval '72 hours' OR r.status IN ('queued','deploying')))
          AND NOT EXISTS (SELECT 1 FROM hosted_domains d WHERE d.service_id=s.id)
        ORDER BY s.created_at LIMIT 10 FOR UPDATE OF s SKIP LOCKED`)
      const expired: typeof rows = []
      for (const row of rows) {
        // A build can finish queuing while the discovery statement waits on the service lock.
        if ((await tx.query(`SELECT 1 FROM hosted_releases WHERE service_id=$1
          AND (created_at>=now()-interval '72 hours' OR status IN ('queued','deploying'))
          UNION ALL SELECT 1 FROM hosting_github_previews WHERE preview_service_id=$1 AND updated_at>=now()-interval '72 hours'`, [row.id])).rowCount) continue
        await this.retireAndDeleteService(tx, row.id)
        await tx.query('DELETE FROM hosting_github_previews WHERE preview_service_id=$1', [row.id])
        expired.push(row)
      }
      return expired
    })
    for (const row of removed) await this.deactivateGitHubDeployments(row.id).catch(() => {})
    // The tombstone is durable. Keep the per-host DNS identity until its removal is confirmed.
    if (this.edgeDns.requiresAliasRecord) {
      const { rows } = await this.db.query<{ id: string; hostname: string; dns_id: string }>(`
        SELECT id,hostname,dns_id FROM hosted_services WHERE deleted_at IS NOT NULL
          AND hostname IS NOT NULL AND dns_id IS NOT NULL
        ORDER BY deleted_at LIMIT 10`)
      const results = await Promise.allSettled(rows.map(async row => {
        await this.edgeDns.removeAlias(row.hostname, row.id, row.dns_id)
        await this.db.query('UPDATE hosted_services SET dns_id=NULL WHERE id=$1 AND deleted_at IS NOT NULL AND dns_id=$2', [row.id, row.dns_id])
      }))
      if (results.some(result => result.status === 'rejected')) throw new Error('Preview DNS cleanup remains pending.')
    }
  }

  async edge(input: EdgeQuery, verifySandbox: (sandboxId: string) => Promise<boolean>): Promise<EdgeRoute | null> {
    if (input.kind === 'health') return null
    if (input.kind === 'publisher-preview' || input.kind === 'publisher') {
      return this.publisher(input.value, input.kind === 'publisher-preview' ? undefined : verifySandbox)
    }
    const where = {
      hostname: `s.mode='https' AND (s.hostname=$1 OR EXISTS (
        SELECT 1 FROM hosted_domains d WHERE d.service_id=s.id AND d.hostname=$1 AND d.status='active'
      ))`,
      port: "s.mode='tcp' AND s.public_port=$1",
      client: "s.mode='private' AND s.client_hash=$1",
      check: 's.id=$1 AND s.revision=$2',
    }[input.kind]
    const value = input.kind === 'client' ? digest(input.value) : input.value
    const { rows } = await this.db.query<Omit<EdgeRoute, 'tier'> & { workspace_id: string, sandbox_id: string, client_hash: string | null }>(`
      SELECT s.id,s.revision,s.sandbox_id,s.client_hash,p.workspace_id
      FROM hosted_services s
      JOIN projects p ON p.id=s.project_id
      WHERE s.deleted_at IS NULL AND p.archived_at IS NULL AND s.publisher_hash IS NOT NULL AND ${where}
        AND NOT EXISTS (SELECT 1 FROM hosted_releases r WHERE r.sandbox_id=s.sandbox_id AND r.expires_at<=now())`,
    input.kind === 'check' ? [value, input.revision] : [value])
    const row = rows[0]
    if (!row) return null
    if (input.kind === 'check' && !await verifySandbox(row.sandbox_id)) return null
    const tier = await this.policy.hostingEdgeTierFor?.(row.workspace_id) ?? 'paid'
    return { id: row.id, revision: row.revision, tier,
      ...(input.kind === 'check' ? { clientFingerprint: row.client_hash } : {}) }
  }

  private async publisher(value: string, verifySandbox?: (sandboxId: string) => Promise<boolean>): Promise<EdgeRoute | null> {
    const hash = digest(value)
    const { rows: [row] } = await this.db.query<Omit<EdgeRoute, 'tier'> & { workspace_id: string, candidate: boolean, sandbox_id: string }>(`
      SELECT s.id,s.revision,p.workspace_id,(s.candidate_hash IS NOT DISTINCT FROM $1) AS candidate,
        CASE WHEN s.candidate_hash=$1 THEN s.candidate_sandbox_id ELSE s.sandbox_id END AS sandbox_id
      FROM hosted_services s
      JOIN projects p ON p.id=s.project_id
      WHERE s.deleted_at IS NULL AND p.archived_at IS NULL AND (s.publisher_hash=$1 OR s.candidate_hash=$1)
        AND NOT EXISTS (SELECT 1 FROM hosted_releases r WHERE r.expires_at<=now()
          AND r.sandbox_id=CASE WHEN s.candidate_hash=$1 THEN s.candidate_sandbox_id ELSE s.sandbox_id END)`, [hash])
    if (!row) return null
    const tier = await this.policy.hostingEdgeTierFor?.(row.workspace_id) ?? 'paid'
    if (!verifySandbox) return { id: row.id, revision: row.revision, tier }
    if (!await verifySandbox(row.sandbox_id)) throw new AppError(503, 'upstream_unavailable', 'The bound sandbox is unavailable.')
    if (!row.candidate) return { id: row.id, revision: row.revision, tier }
    const promoted = await this.db.withTransaction(async tx => {
      const { rows: [candidate] } = await tx.query<{ candidate_sandbox_id: string, release_id: string | null }>(`
        SELECT s.candidate_sandbox_id,
          (SELECT r.id FROM hosted_releases r WHERE r.service_id=s.id AND r.sandbox_id=s.candidate_sandbox_id LIMIT 1) AS release_id
        FROM hosted_services s JOIN projects p ON p.id=s.project_id
        WHERE s.id=$1 AND s.candidate_hash=$2 AND s.deleted_at IS NULL AND p.archived_at IS NULL FOR UPDATE OF s`, [row.id, hash])
      if (!candidate || !await this.releases.promote(tx, row.id, candidate.candidate_sandbox_id)) return null
      const { rows } = await tx.query<EdgeRoute>(`UPDATE hosted_services SET sandbox_id=candidate_sandbox_id,
        publisher_hash=candidate_hash,candidate_sandbox_id=NULL,candidate_hash=NULL,revision=revision+1
        WHERE id=$1 RETURNING id,revision`, [row.id])
      return rows[0] ? { route: rows[0], releaseId: candidate.release_id } : null
    })
    if (!promoted) return null
    if (promoted.releaseId) void this.scheduleReleaseTransition(promoted.releaseId)
    return { ...promoted.route, tier }
  }

  private subjectOf(actor: ProjectActor) {
    return actor.organizationId ?? actor.sub
  }

  private requireWorkspaceManager(actor: AuthActor) {
    if (actor.viaApiKey) {
      throw forbidden('Sign in with a browser session to manage GitHub connections.')
    }
    if (actor.organizationId !== undefined && actor.role !== 'owner' && actor.role !== 'admin') {
      throw forbidden('Only an organization owner or administrator can manage GitHub connections.')
    }
  }

  private installationDto(row: GitHubInstallationRow) {
    return {
      id: row.id,
      installationId: Number(row.installation_id),
      accountLogin: row.account_login,
      accountType: row.account_type,
      avatarUrl: row.avatar_url,
      suspendedAt: row.suspended_at?.toISOString() ?? null,
      createdAt: row.created_at.toISOString(),
    }
  }

  private sourceDto(row: ServiceSourceRow) {
    return {
      installationId: Number(row.installation_id),
      repository: row.repository,
      branch: row.branch,
      directory: row.directory,
      builder: row.builder,
      dockerfile: row.dockerfile,
      readinessPath: row.readiness_path,
      ...(row.target_port != null ? { targetPort: row.target_port } : {}),
      command: row.command,
      ...(row.cpu !== undefined ? { cpu: row.cpu } : {}),
      ...(row.memory !== undefined ? { memory: row.memory } : {}),
      ...(row.rootfs_size !== undefined ? { rootfsSize: row.rootfs_size } : {}),
      autoDeploy: row.auto_deploy,
      prPreviews: row.pr_previews,
      waitForCi: row.wait_for_ci ?? false,
      cancelInProgress: row.cancel_in_progress ?? false,
      buildPaths: row.build_paths ?? [],
      ignoredPaths: row.ignored_paths ?? [],
      updatedAt: row.updated_at.toISOString(),
    }
  }

  private async getWorkspaceInstallation(subjectId: string, installationId: number) {
    const { rows: [row] } = await this.db.query<GitHubInstallationRow>(
      'SELECT * FROM hosting_github_installations WHERE subject_id=$1 AND installation_id=$2',
      [subjectId, installationId],
    )
    if (!row) throw notFound('GitHub installation not found in this workspace.')
    if (row.suspended_at) throw conflict('This GitHub installation is suspended. Resume it on GitHub first.')
    return row
  }

  async assertServiceInstallation(actor: ProjectActor, projectId: string, installationId: number) {
    await this.projects.getAccessible(actor, projectId)
    const subjectId = this.subjectOf(actor)
    await this.getWorkspaceInstallation(subjectId, installationId)
  }

  async gitHubInstallationToken(projectId: string, installationId: number, repositoryName: string): Promise<string> {
    if (!this.github) throw conflict('GitHub App integration is disabled.')
    const { rows: [row] } = await this.db.query<{ suspended_at: Date | null }>(
      `SELECT i.suspended_at FROM hosting_github_installations i
       JOIN projects p ON p.workspace_id=i.subject_id
       WHERE p.id=$1 AND i.installation_id=$2`,
      [projectId, installationId],
    )
    if (!row) throw notFound('GitHub installation is no longer connected to this workspace.')
    if (row.suspended_at) throw conflict('This GitHub installation is suspended.')
    const { token } = await this.github.createInstallationToken(installationId, [repositoryName], { contents: 'read' })
    return token
  }

  async startGitHubConnect(actor: AuthActor, input: { projectId?: string, serviceId?: string }) {
    this.requireWorkspaceManager(actor)
    if (!this.github) return { url: null }
    let projectId = input.projectId ?? null
    if (input.serviceId) {
      const service = await this.access(actor, input.serviceId)
      projectId = service.project_id
    } else if (projectId) {
      if (!await this.projects.canManageProject(actor, projectId)) {
        throw forbidden('Sign in as a project administrator or owner to connect GitHub.')
      }
    }
    const state = `gh_${newToken()}`
    await this.db.query('DELETE FROM hosting_github_authorizations WHERE expires_at <= now()')
    await this.db.query(
      `INSERT INTO hosting_github_authorizations
        (id, subject_id, actor_sub, organization_id, project_id, service_id, state_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '10 minutes')`,
      [randomUUID(), this.subjectOf(actor), actor.sub, actor.organizationId ?? null, projectId, input.serviceId ?? null, digest(state)],
    )
    return { url: this.github.installUrl(state) }
  }

  async completeGitHubConnect(actor: AuthActor, input: {
    state: string
    code?: string
    installationId?: number
    setupAction?: 'install' | 'update' | 'request'
  }) {
    this.requireWorkspaceManager(actor)
    if (!this.github) throw notFound('GitHub App integration is unavailable.')
    const subjectId = this.subjectOf(actor)
    const { rows: [pending] } = await this.db.query<GitHubAuthorizationRow>(
      `DELETE FROM hosting_github_authorizations
       WHERE state_hash=$1 AND actor_sub=$2 AND subject_id=$3 AND organization_id IS NOT DISTINCT FROM $4::text AND expires_at > now()
       RETURNING id, subject_id, project_id, service_id`,
      [digest(input.state), actor.sub, subjectId, actor.organizationId ?? null],
    )
    if (!pending) throw badRequest('GitHub authorization has expired. Start again from Machines.')
    if (input.setupAction === 'request') {
      return { status: 'requested' as const, projectId: pending.project_id, serviceId: pending.service_id }
    }
    if (!input.code || !input.installationId) {
      return { status: 'cancelled' as const, projectId: pending.project_id, serviceId: pending.service_id }
    }
    const userToken = await this.github.exchangeUserCode(input.code)
    const authorized = await this.github.userHasInstallation(userToken, input.installationId)
    if (!authorized) {
      throw forbidden('Your GitHub account does not have access to that GitHub App installation.')
    }
    const details = await this.github.getInstallation(input.installationId)
    const { rows: [saved] } = await this.db.query<GitHubInstallationRow>(
      `INSERT INTO hosting_github_installations
        (id, subject_id, installation_id, account_login, account_type, avatar_url, created_by_sub, suspended_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (subject_id, installation_id) DO UPDATE SET
        account_login=excluded.account_login,
        account_type=excluded.account_type,
        avatar_url=excluded.avatar_url,
        suspended_at=excluded.suspended_at,
        updated_at=now()
       RETURNING *`,
      [
        randomUUID(), subjectId, details.installationId, details.accountLogin,
        details.accountType, details.avatarUrl, actor.sub, details.suspendedAt ? new Date(details.suspendedAt) : null,
      ],
    )
    return {
      status: 'connected' as const,
      installation: this.installationDto(saved!),
      projectId: pending.project_id,
      serviceId: pending.service_id,
    }
  }

  async listGitHubInstallations(actor: ProjectActor) {
    const subjectId = this.subjectOf(actor)
    const { rows } = await this.db.query<GitHubInstallationRow>(
      'SELECT * FROM hosting_github_installations WHERE subject_id=$1 ORDER BY created_at DESC',
      [subjectId],
    )
    return rows.map(row => this.installationDto(row))
  }

  async disconnectGitHubInstallation(actor: AuthActor, installationId: number) {
    this.requireWorkspaceManager(actor)
    const subjectId = this.subjectOf(actor)
    const deleted = await this.db.withTransaction(async tx => {
      const result = await tx.query(
        'DELETE FROM hosting_github_installations WHERE subject_id=$1 AND installation_id=$2',
        [subjectId, installationId],
      )
      if (!result.rowCount) return false
      await tx.query(
        `UPDATE hosting_service_sources src SET auto_deploy=false, pr_previews=false, updated_at=now()
         FROM hosted_services s JOIN projects p ON p.id=s.project_id
         WHERE src.service_id=s.id AND src.installation_id=$1 AND p.workspace_id=$2`,
        [installationId, subjectId],
      )
      return true
    })
    if (!deleted) throw notFound('GitHub installation not found in this workspace.')
  }

  async listGitHubRepositories(actor: ProjectActor, installationId: number, page = 1, query?: string) {
    if (!this.github) throw conflict('GitHub App integration is unavailable.')
    await this.getWorkspaceInstallation(this.subjectOf(actor), installationId)
    return this.github.listInstallationRepositories(installationId, page, query)
  }

  async listGitHubBranches(actor: ProjectActor, installationId: number, owner: string, repo: string) {
    if (!this.github) throw conflict('GitHub App integration is unavailable.')
    await this.getWorkspaceInstallation(this.subjectOf(actor), installationId)
    return { branches: await this.github.listBranches(installationId, owner, repo) }
  }

  async suggestGitHubPort(actor: ProjectActor, { projectId, source, command }: HostedPortSuggestionRequest) {
    const { repository, ref, installationId } = source
    await this.projects.getAccessible(actor, projectId)
    let readFile: (path: string) => Promise<string | undefined>
    let listDirectory: (path: string) => Promise<SourceDirectoryEntry[] | undefined>
    const signal = AbortSignal.timeout(8_000)
    if (installationId === undefined) {
      readFile = path => readGitHubSourceFile(repository, path, ref, { signal })
      listDirectory = path => listGitHubSourceDirectory(repository, path, ref, { signal })
    } else {
      const github = this.github
      if (!github) throw conflict('GitHub App integration is unavailable.')
      await this.getWorkspaceInstallation(this.subjectOf(actor), installationId)
      const { token } = await github.createInstallationToken(installationId, [repository.split('/')[1]!], { contents: 'read' })
      readFile = path => github.readSourceFile(repository, path, ref, token, signal)
      listDirectory = path => github.listSourceDirectory(repository, path, ref, token, signal)
    }
    // Port inference and detection read overlapping manifests; fetch each file once.
    const cache = new Map<string, Promise<string | undefined>>()
    const read = (path: string) => {
      let pending = cache.get(path)
      if (!pending) {
        pending = readFile(path)
        cache.set(path, pending)
      }
      return pending
    }
    const [suggestion, detection] = await Promise.all([
      suggestSourcePort(source, read, command),
      // Detection is a convenience: it must never fail or delay the port answer's error semantics.
      detectSource(source, read, listDirectory).catch(() => undefined),
    ])
    return detection ? { ...suggestion, detection } : suggestion
  }

  async inspectPublicGitHubRepo(actor: ProjectActor, projectId: string, repository: string) {
    await this.projects.getAccessible(actor, projectId)
    return readPublicGitHubRepository(repository, { signal: AbortSignal.timeout(4_000) })
  }

  async resolveImage(actor: ProjectActor, input: ResolveHostedImageRequest) {
    await this.projects.getAccessible(actor, input.projectId)
    return resolveOciImageDigest({
      image: input.image,
      ...(input.username && input.password ? { username: input.username, password: input.password } : {}),
    })
  }

  async setServiceCompute(
    serviceId: string,
    cpu: number | null,
    memory: number | null,
    rootfsSize?: string | null,
  ) {
    if (rootfsSize !== undefined) {
      await this.db.query(
        'UPDATE hosted_services SET cpu=$2, memory=$3, rootfs_size=$4 WHERE id=$1 AND deleted_at IS NULL',
        [serviceId, cpu, memory, rootfsSize],
      )
      return
    }
    await this.db.query(
      'UPDATE hosted_services SET cpu=$2, memory=$3 WHERE id=$1 AND deleted_at IS NULL',
      [serviceId, cpu, memory],
    )
  }

  async saveServiceSource(
    actor: AuthActor,
    serviceId: string,
    input: {
      installationId: number
      repository: string
      branch: string
      directory?: string | null
      builder: 'auto' | 'dockerfile' | 'railpack'
      dockerfile?: string | null
      readinessPath?: string | null
      targetPort?: HostedReleaseSpec['targetPort'] | null
      command?: string[] | null
      cpu?: number | null
      memory?: number | null
      rootfsSize?: string | null
      autoDeploy?: boolean
      prPreviews?: boolean
      waitForCi?: boolean
      cancelInProgress?: boolean
      buildPaths?: string[]
      ignoredPaths?: string[]
    },
  ) {
    const service = await this.access(actor, serviceId)
    if (service.catalog_app) throw conflict('Catalog apps do not use a GitHub source.')
    if (service.mode === 'https' && input.readinessPath === null) {
      throw badRequest('HTTPS services require a readiness path.')
    }
    if (service.mode !== 'https' && input.targetPort != null) throw badRequest('A release target port is only available for HTTPS services.')
    if (input.buildPaths !== undefined || input.ignoredPaths !== undefined) {
      // Compile once up front so invalid globs fail with a clear 400 before SQL.
      compileHostedPathFilters({ buildPaths: input.buildPaths ?? [], ignoredPaths: input.ignoredPaths ?? [] })
    }
    await this.getWorkspaceInstallation(this.subjectOf(actor), input.installationId)
    const { rows: [saved] } = await this.db.query<ServiceSourceRow>(
      `INSERT INTO hosting_service_sources
        (service_id, installation_id, repository, branch, directory, builder, dockerfile, readiness_path, command, auto_deploy,
         pr_previews, actor_sub, organization_id, key_id, actor_role, updated_at, target_port, cpu, memory, rootfs_size,
         wait_for_ci, cancel_in_progress, build_paths, ignored_paths)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10,true),COALESCE($11,false),$12,$13,$14,$15,now(),$16,$18,$20,$22,
         COALESCE($24,false),COALESCE($25,false),COALESCE($26::text[],'{}'::text[]),COALESCE($27::text[],'{}'::text[]))
       ON CONFLICT (service_id) DO UPDATE SET
        installation_id=excluded.installation_id,
        repository=excluded.repository,
        branch=excluded.branch,
        directory=excluded.directory,
        builder=excluded.builder,
        dockerfile=excluded.dockerfile,
        readiness_path=excluded.readiness_path,
        target_port=CASE WHEN $17 THEN excluded.target_port ELSE hosting_service_sources.target_port END,
        cpu=CASE WHEN $19 THEN excluded.cpu ELSE hosting_service_sources.cpu END,
        memory=CASE WHEN $21 THEN excluded.memory ELSE hosting_service_sources.memory END,
        rootfs_size=CASE WHEN $23 THEN excluded.rootfs_size ELSE hosting_service_sources.rootfs_size END,
        command=excluded.command,
        auto_deploy=COALESCE($10,hosting_service_sources.auto_deploy),
        pr_previews=COALESCE($11,hosting_service_sources.pr_previews),
        wait_for_ci=CASE WHEN $28 THEN excluded.wait_for_ci ELSE hosting_service_sources.wait_for_ci END,
        cancel_in_progress=CASE WHEN $29 THEN excluded.cancel_in_progress ELSE hosting_service_sources.cancel_in_progress END,
        build_paths=CASE WHEN $30 THEN excluded.build_paths ELSE hosting_service_sources.build_paths END,
        ignored_paths=CASE WHEN $31 THEN excluded.ignored_paths ELSE hosting_service_sources.ignored_paths END,
        actor_sub=excluded.actor_sub,
        organization_id=excluded.organization_id,
        key_id=excluded.key_id,
        actor_role=excluded.actor_role,
        updated_at=now()
       RETURNING *`,
      [
        serviceId, input.installationId, input.repository, input.branch,
        input.directory ?? null, input.builder, input.dockerfile ?? null,
        input.readinessPath ?? null, input.command ? JSON.stringify(input.command) : null, input.autoDeploy ?? null,
        input.prPreviews ?? null,
        actor.sub, actor.organizationId ?? null, actor.apiKeyId ?? null, actor.role ?? null,
        input.targetPort == null ? null : JSON.stringify(input.targetPort), input.targetPort !== undefined,
        input.cpu ?? null, input.cpu !== undefined,
        input.memory ?? null, input.memory !== undefined,
        input.rootfsSize ?? null, input.rootfsSize !== undefined,
        input.waitForCi ?? false, input.cancelInProgress ?? false,
        input.buildPaths ?? [], input.ignoredPaths ?? [],
        input.waitForCi !== undefined, input.cancelInProgress !== undefined,
        input.buildPaths !== undefined, input.ignoredPaths !== undefined,
      ],
    )
    if (input.cpu !== undefined || input.memory !== undefined || input.rootfsSize !== undefined) {
      await this.setServiceCompute(serviceId, saved!.cpu ?? null, saved!.memory ?? null, saved!.rootfs_size ?? null)
    }
    return this.sourceDto(saved!)
  }

  async deleteServiceSource(actor: ProjectActor, serviceId: string) {
    await this.access(actor, serviceId)
    await this.db.query('DELETE FROM hosting_service_sources WHERE service_id=$1', [serviceId])
  }

  // ── Deploy hooks & wait-for-CI gates ────────────────────────────────────

  async getDeployHook(actor: ProjectActor, serviceId: string): Promise<HostedDeployHook | null> {
    await this.access(actor, serviceId, false)
    return this.deployHooks.get(serviceId)
  }

  /**
   * Creates or rotates the service's secret deploy hook URL. Returns the token
   * exactly once; only its digest is persisted.
   */
  async rotateDeployHook(actor: AuthActor, serviceId: string): Promise<{ hook: HostedDeployHook; token: string }> {
    await this.access(actor, serviceId)
    if (this.settings.HOSTING_RELEASES_ENABLED !== 'true') throw conflict('Managed releases are disabled.')
    return this.deployHooks.rotate(serviceId, {
      sub: actor.sub,
      ...(actor.organizationId !== undefined ? { organizationId: actor.organizationId } : {}),
      ...(actor.role !== undefined ? { role: actor.role } : {}),
    })
  }

  async revokeDeployHook(actor: AuthActor, serviceId: string): Promise<boolean> {
    await this.access(actor, serviceId)
    return this.deployHooks.revoke(serviceId)
  }

  /**
   * Triggers a deployment from an external CI or automation system holding
   * only the service's deploy hook URL. The hook's creator identity is used as
   * the release actor so quota, billing and audit policies apply unchanged.
   *
   * - GitHub-backed services deploy the branch head (or an explicit Git ref).
   * - Image-backed services redeploy their latest release, or deploy a new
   *   pinned image passed via `image`.
   * - Nothing is superseded unless the source opts into cancel-in-progress.
   */
  async triggerDeployHook(token: string, input: TriggerHostedDeploy): Promise<{ release: HostedRelease; actor: AuthActor }> {
    const hook = await this.deployHooks.findLiveToken(token)
    if (!hook) throw notFound('Deploy hook not found.')
    if (this.settings.HOSTING_RELEASES_ENABLED !== 'true') throw conflict('Managed releases are disabled.')
    const actor: AuthActor = {
      sub: hook.actor_sub,
      claims: {},
      ...(hook.organization_id !== null ? { organizationId: hook.organization_id } : {}),
      ...(hook.actor_role !== null ? { role: hook.actor_role } : {}),
    }
    const service = await this.get(actor, hook.service_id)
    const requestId = input.requestId ?? randomUUID()
    const { rows: [src] } = await this.db.query<ServiceSourceRow>(
      'SELECT * FROM hosting_service_sources WHERE service_id=$1', [hook.service_id],
    )
    let release: HostedRelease
    if (src) {
      if (input.image !== undefined) {
        throw conflict('This service deploys from GitHub. Send a Git ref, or deploy pinned images from an image-backed service.')
      }
      if (!this.settings.HOSTING_BUILD_TEMPLATE) throw conflict('GitHub source builds are disabled.')
      const installationId = Number(src.installation_id)
      let ref = input.ref ?? src.branch
      let commitMessage: string | null = null
      let commitAuthor: string | null = null
      if (input.ref !== undefined && /^[a-f0-9]{40}$/.test(input.ref)) {
        ref = input.ref
      } else if (this.github) {
        const [owner, repo] = src.repository.split('/') as [string, string]
        const head = await this.github.getBranchHead(installationId, owner, repo, input.ref ?? src.branch)
        ref = head.commitSha
        commitMessage = head.commitMessage
        commitAuthor = head.commitAuthor
      } else if (input.ref !== undefined) {
        ref = input.ref
      }
      const spec = this.specFromSource(src, installationId, service.mode, ref, {
        fallbackCpu: service.cpu,
        fallbackMemory: service.memory,
        fallbackRootfsSize: service.rootfsSize,
      })
      release = await this.releases.enqueue(actor, service.id, requestId, spec, false, {
        trigger: 'deploy_hook',
        commitMessage,
        commitAuthor,
        ...(src.cancel_in_progress ? { supersedeQueued: true, supersedeInProgress: true } : {}),
      })
    } else if (input.ref !== undefined) {
      throw badRequest('Only GitHub-backed services accept a Git ref. Send a pinned image digest or omit the body.')
    } else if (input.image !== undefined) {
      if (service.catalogAppId) throw conflict('Catalog apps keep their pinned image. Call the hook without a body to redeploy.')
      if (!this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE) throw conflict('OCI deployments are disabled.')
      const { rows: [latest] } = await this.db.query<{ spec: HostedReleaseSpec }>(
        `SELECT spec FROM hosted_releases WHERE service_id=$1
         ORDER BY (status='active') DESC, created_at DESC, id DESC LIMIT 1`, [service.id],
      )
      if (!latest) throw conflict('Create a release before triggering this deploy hook.')
      const { source: _previousSource, ...base } = latest.spec
      const spec: HostedReleaseSpec = { ...base, source: { kind: 'image', image: input.image } }
      release = await this.releases.enqueue(actor, service.id, requestId, spec, false, { trigger: 'deploy_hook' })
    } else {
      release = await this.redeploy(actor, service.id, requestId, 'deploy_hook')
    }
    await this.deployHooks.markUsed(service.id)
    return { release, actor }
  }

  private ciGateGraceMs(): number {
    return Math.max(0, this.settings.HOSTING_CI_WAIT_GRACE_SECONDS ?? 60) * 1000
  }

  /** Evaluates one waiting gate against GitHub and settles it if decidable. */
  private async evaluateCiGate(gate: HostedCiGateRow): Promise<'passed' | 'failed' | 'pending'> {
    if (!this.github) return 'pending'
    const [owner, repo] = gate.repository.split('/') as [string, string]
    let checks: GitHubCommitChecks
    try {
      checks = await this.github.getCommitChecks(Number(gate.installation_id), owner, repo, gate.head_sha)
    } catch {
      // Upstream failures leave the gate queued; the deadline eventually fails it.
      return 'pending'
    }
    const verdict = evaluateCiGate({
      checkRuns: checks.checkRuns,
      commitStatuses: checks.commitStatuses,
      incomplete: checks.incomplete,
      nowMs: Date.now(),
      createdAtMs: gate.created_at.getTime(),
      deadlineAtMs: gate.deadline_at.getTime(),
      graceMs: this.ciGateGraceMs(),
    })
    if (verdict.state === 'passed') {
      await this.releases.passCiGate(gate.release_id)
      return 'passed'
    }
    if (verdict.state === 'failed') {
      await this.releases.failCiGate(gate, verdict.reason)
      return 'failed'
    }
    return 'pending'
  }

  /** Re-evaluates every waiting gate for a commit after a GitHub check event. */
  async evaluateCiGatesForCommit(installationId: number, repository: string, headSha: string): Promise<number> {
    if (!this.github) return 0
    const gates = await this.releases.findWaitingCiGatesByCommit(installationId, repository, headSha)
    for (const gate of gates) await this.evaluateCiGate(gate)
    return gates.length
  }

  /** Poll fallback for missing GitHub webhooks: evaluates stale waiting gates. */
  async sweepCiGates(limit = 4): Promise<number> {
    if (!this.github) return 0
    const gates = await this.releases.claimDueCiGates(limit)
    for (const gate of gates) await this.evaluateCiGate(gate)
    return gates.length
  }

  async redeploy(actor: AuthActor, serviceId: string, requestId: string, trigger: HostedRelease['trigger'] = 'manual') {
    if (this.settings.HOSTING_RELEASES_ENABLED !== 'true') throw conflict('Managed releases are disabled.')
    const service = await this.access(actor, serviceId)
    const { rows: [linked] } = await this.db.query<ServiceSourceRow>(
      'SELECT * FROM hosting_service_sources WHERE service_id=$1',
      [serviceId],
    )
    if (linked) {
      if (!this.settings.HOSTING_BUILD_TEMPLATE) throw conflict('GitHub source builds are disabled.')
      const buildPolicy = await this.policy.getBuildEntitlements?.(this.subjectOf(actor)) ?? null
      await this.releases.assertBuildAttemptAllowed(actor, buildPolicy)
      const installationId = Number(linked.installation_id)
      await this.getWorkspaceInstallation(this.subjectOf(actor), installationId)
      let ref = linked.branch
      let commitMessage: string | null = null
      let commitAuthor: string | null = null
      if (this.github) {
        const [owner, repo] = linked.repository.split('/') as [string, string]
        const head = await this.github.getBranchHead(installationId, owner, repo, linked.branch)
        ref = head.commitSha
        commitMessage = head.commitMessage
        commitAuthor = head.commitAuthor
      }
      const spec = this.specFromSource(linked, installationId, service.mode, ref, {
        fallbackCpu: service.cpu,
        fallbackMemory: service.memory,
        fallbackRootfsSize: service.rootfs_size,
      })
      const created = await this.releases.enqueue(actor, serviceId, requestId, spec, false, {
        trigger,
        commitMessage,
        commitAuthor,
      })
      await this.flushGitHubSyncs()
      return created
    }
    const catalog = service.catalog_app ? catalogApp(service.catalog_app) : undefined
    if (catalog && !this.catalogAppEnabled(catalog)) {
      throw conflict(`${catalog.name} requires a configured runtime template.`)
    }
    const { rows: [latest] } = await this.db.query<{ id: string; spec: HostedReleaseSpec }>(
      `SELECT id, spec FROM hosted_releases WHERE service_id=$1 AND (activated_at IS NOT NULL OR ($2::boolean AND status IN ('failed','cancelled')))
      ORDER BY created_at DESC,id DESC LIMIT 1`,
      [serviceId, Boolean(service.catalog_app)],
    )
    if (!latest) throw conflict('Link a GitHub repository or create a release before redeploying.')
    // Unlinked public GitHub branch deploys have no hosting_service_sources row; rebuild the branch
    // head from GitHub instead of restarting the previously built image snapshot.
    if (
      !service.catalog_app &&
      latest.spec.source.kind === 'github' &&
      !/^[a-f0-9]{40}$/.test(latest.spec.source.ref)
    ) {
      if (!this.settings.HOSTING_BUILD_TEMPLATE) throw conflict('GitHub source builds are disabled.')
      const buildPolicy = await this.policy.getBuildEntitlements?.(this.subjectOf(actor)) ?? null
      await this.releases.assertBuildAttemptAllowed(actor, buildPolicy)
      const { cpu: _prevCpu, memory: _prevMem, rootfsSize: _prevDisk, ...baseSpec } = latest.spec
      const rebuildSpec: HostedReleaseSpec = {
        ...baseSpec,
        ...(service.cpu !== null ? { cpu: service.cpu } : {}),
        ...(service.memory !== null ? { memory: service.memory } : {}),
        ...(service.rootfs_size !== null ? { rootfsSize: service.rootfs_size } : {}),
      }
      return this.releases.enqueue(actor, serviceId, requestId, rebuildSpec, false, { trigger })
    }
    return this.releases.enqueue(actor, serviceId, requestId, latest.id, true, { trigger, catalogRedeploy: Boolean(service.catalog_app) })
  }

  /**
   * Updates a service's runtime compute size (CPU millicores & memory MiB) and,
   * when a runnable release exists, enqueues a zero-downtime resize release that
   * reuses the already-built image without triggering a GitHub rebuild.
   */
  async resize(actor: AuthActor, sandboxes: CubeSandboxService, serviceId: string, input: ResizeHostedService) {
    const service = await this.access(actor, serviceId)
    const catalog = service.catalog_app ? catalogApp(service.catalog_app) : undefined
    if (catalog) {
      if (!this.catalogAppEnabled(catalog)) throw conflict(`${catalog.name} requires a configured runtime template.`)
      this.assertCatalogComputeMinimums(catalog, input.cpu ?? undefined, input.memory ?? undefined)
    }

    const { rows: [latest] } = await this.db.query<{ id: string; spec: HostedReleaseSpec }>(
      `SELECT id, spec FROM hosted_releases
       WHERE service_id=$1
         AND (
           status='active'
           OR activated_at IS NOT NULL
           OR built_image IS NOT NULL
           OR ($2::boolean AND status IN ('failed','cancelled'))
           OR spec #>> '{source,kind}' <> 'github'
         )
       ORDER BY (status = 'active') DESC, activated_at DESC NULLS LAST, created_at DESC, id DESC
       LIMIT 1`,
      [serviceId, Boolean(service.catalog_app)],
    )

    const runtimeTemplate = catalog?.templateSetting
      ? this.settings[catalog.templateSetting]
      : latest?.spec.source.kind === 'template'
        ? latest.spec.source.templateId
        : this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE

    const nextRootfsSize: string | null =
      input.rootfsSize !== undefined
        ? input.rootfsSize
        : input.cpu === null && input.memory === null
          ? null
          : (service.rootfs_size ?? null)

    await sandboxes.validateHostedCompute(actor, {
      ...(runtimeTemplate ? { template: runtimeTemplate } : {}),
      ...(input.cpu !== null ? { cpu: input.cpu } : {}),
      ...(input.memory !== null ? { memory: input.memory } : {}),
      ...(nextRootfsSize !== null ? { rootfsSize: nextRootfsSize } : {}),
      isReplacement: Boolean(service.sandbox_id ?? service.worker_sandbox_id),
    })

    if (latest && this.settings.HOSTING_RELEASES_ENABLED === 'true') {
      if (latest.spec.source.kind !== 'template' && !this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE) {
        throw conflict('Managed image releases are disabled.')
      }
      const release = await this.releases.enqueue(actor, serviceId, input.requestId, latest.id, true, {
        trigger: 'resize',
        resizeCompute: { cpu: input.cpu, memory: input.memory, rootfsSize: nextRootfsSize },
        catalogRedeploy: Boolean(service.catalog_app),
      })
      await this.db.withTransaction(async tx => {
        await tx.query('UPDATE hosted_services SET cpu=$2, memory=$3, rootfs_size=$4 WHERE id=$1 AND deleted_at IS NULL', [serviceId, input.cpu, input.memory, nextRootfsSize])
        await tx.query('UPDATE hosting_service_sources SET cpu=$2, memory=$3, rootfs_size=$4, updated_at=now() WHERE service_id=$1', [serviceId, input.cpu, input.memory, nextRootfsSize])
      })
      return { service: await this.get(actor, serviceId), release }
    }

    await this.db.withTransaction(async tx => {
      await tx.query('UPDATE hosted_services SET cpu=$2, memory=$3, rootfs_size=$4 WHERE id=$1 AND deleted_at IS NULL', [serviceId, input.cpu, input.memory, nextRootfsSize])
      await tx.query('UPDATE hosting_service_sources SET cpu=$2, memory=$3, rootfs_size=$4, updated_at=now() WHERE service_id=$1', [serviceId, input.cpu, input.memory, nextRootfsSize])
    })
    return { service: await this.get(actor, serviceId), release: null }
  }

  async flushGitHubSyncs() {
    await Promise.all([...this.releaseSyncQueue.values()])
  }

  /**
   * Every release state transition schedules its external side effects:
   * GitHub commit/deployment statuses and PR comments, plus customer delivery
   * webhook events. Both are best-effort and never block a release operation;
   * `flushGitHubSyncs` remains the deterministic test/shutdown await point.
   */
  private scheduleReleaseTransition(releaseId: string): Promise<void> {
    // No GitHub reporting and no lifecycle consumer: nothing to do. Skipping
    // the bookkeeping-query path avoids a pointless row lock on the release
    // (which a concurrent `claim()` would have to SKIP LOCKED past).
    if (!this.github && this.events === noopLifecycleEvents) return Promise.resolve()
    const previous = this.releaseSyncQueue.get(releaseId) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(async () => {
        await Promise.all([
          this.github ? this.syncGitHubRelease(releaseId) : Promise.resolve(),
          this.publishReleaseLifecycleEvent(releaseId),
        ])
      })
      .catch(() => {})
      .finally(() => {
        if (this.releaseSyncQueue.get(releaseId) === next) this.releaseSyncQueue.delete(releaseId)
      })
    this.releaseSyncQueue.set(releaseId, next)
    return next
  }

  /**
   * Emits one customer webhook event per observed release status. A
   * `hosting_release_webhook_events` row makes emission idempotent across
   * processing retries, restarts and duplicate transition hooks. The insert's
   * FK check only takes FOR KEY SHARE on the release row, which coexists with
   * the claim's FOR NO KEY UPDATE SKIP LOCKED candidate lock.
   */
  private async publishReleaseLifecycleEvent(releaseId: string): Promise<void> {
    const { rows: [row] } = await this.db.query<{
      id: string
      service_id: string
      status: NonNullable<HostedRelease['status']>
      trigger_kind: NonNullable<HostedRelease['trigger']>
      pr_number: number | null
      failure: string | null
      actor_sub: string
      organization_id: string | null
      project_id: string
    }>(`
      WITH target AS (
        SELECT r.id, r.service_id, r.status, r.trigger_kind, r.pr_number, r.failure,
               r.actor_sub, r.organization_id, s.project_id
        FROM hosted_releases r JOIN hosted_services s ON s.id=r.service_id
        WHERE r.id=$1 AND r.status IN ('queued','active','failed','cancelled')
      ), claimed AS (
        INSERT INTO hosting_release_webhook_events (release_id, status)
        SELECT id, status FROM target
        ON CONFLICT (release_id, status) DO NOTHING
        RETURNING release_id, status
      )
      SELECT t.id, t.service_id, t.status, t.trigger_kind, t.pr_number, t.failure,
             t.actor_sub, t.organization_id, t.project_id
      FROM target t JOIN claimed c ON c.release_id=t.id AND c.status=t.status`, [releaseId])
    if (!row) return
    const eventType: WebhookEventType | undefined =
      row.status === 'queued' ? 'hosting.release.queued'
        : row.status === 'active' ? 'hosting.release.succeeded'
          : row.status === 'failed' ? 'hosting.release.failed'
            : row.status === 'cancelled' ? 'hosting.release.cancelled'
              : undefined
    if (!eventType) return
    await this.events.publish({
      type: eventType,
      subjectId: row.organization_id ?? row.actor_sub,
      projectId: row.project_id,
      extra: {
        serviceId: row.service_id,
        releaseId: row.id,
        trigger: row.trigger_kind,
        ...(row.pr_number !== null ? { prNumber: String(row.pr_number) } : {}),
        ...(row.failure ? { failure: row.failure.slice(0, 280) } : {}),
      },
    })
  }

  private serviceEndpoint(row: Pick<ServiceRow, 'hostname' | 'dns_id' | 'public_port'>) {
    if (row.hostname && (row.dns_id || !this.edgeDns.requiresAliasRecord)) {
      return `https://${row.hostname}`
    }
    if (row.public_port !== null && this.settings.HOSTING_TCP_HOST) {
      return `${this.settings.HOSTING_TCP_HOST}:${row.public_port}`
    }
    return undefined
  }

  private consoleHostingUrl() {
    if (!this.settings.HOSTING_GITHUB_REDIRECT_URI) return undefined
    try {
      return `${new URL(this.settings.HOSTING_GITHUB_REDIRECT_URI).origin}/hosting`
    } catch {
      return undefined
    }
  }

  private async deactivateGitHubDeployments(serviceId: string) {
    if (!this.github) return
    const { rows } = await this.db.query<{
      github_deployment_id: string | number
      spec: HostedReleaseSpec
    }>(`
      SELECT DISTINCT ON (github_deployment_id) github_deployment_id, spec
      FROM hosted_releases
      WHERE service_id=$1 AND github_deployment_id IS NOT NULL
      ORDER BY github_deployment_id, created_at DESC`, [serviceId])
    for (const row of rows) {
      if (row.spec.source.kind !== 'github' || !row.spec.source.installationId) continue
      const [owner, repo] = row.spec.source.repository.split('/') as [string, string]
      await this.github.createDeploymentStatus(
        row.spec.source.installationId, owner, repo, Number(row.github_deployment_id),
        { state: 'inactive', description: 'Service or preview environment removed.' },
      ).catch(() => {})
    }
  }

  private async syncGitHubRelease(releaseId: string) {
    if (!this.github) return
    const { rows: [row] } = await this.db.query<{
      id: string
      service_id: string
      status: 'queued' | 'deploying' | 'active' | 'retired' | 'failed' | 'cancelled'
      spec: HostedReleaseSpec
      built_image: { commit?: string } | null
      build_phase: string | null
      failure: string | null
      expires_at: Date | null
      github_deployment_id: string | number | null
      pr_number: number | null
      service_name: string
      hostname: string | null
      dns_id: string | null
      public_port: number | null
      service_deleted_at: Date | null
      parent_service_id: string | null
      parent_name: string | null
      github_comment_id: string | number | null
    }>(`
      SELECT r.id, r.service_id, r.status, r.spec, r.built_image, r.build_phase, r.failure, r.expires_at,
             r.github_deployment_id, r.pr_number,
             s.name AS service_name, s.hostname, s.dns_id, s.public_port, s.deleted_at AS service_deleted_at,
             gp.parent_service_id, ps.name AS parent_name, gp.github_comment_id
      FROM hosted_releases r
      JOIN hosted_services s ON s.id=r.service_id
      LEFT JOIN hosting_github_previews gp ON gp.preview_service_id=s.id
      LEFT JOIN hosted_services ps ON ps.id=gp.parent_service_id
      WHERE r.id=$1`, [releaseId])
    if (!row || row.spec.source.kind !== 'github' || !row.spec.source.installationId) return
    const installationId = row.spec.source.installationId
    const { rowCount: activeInstall } = await this.db.query(
      `SELECT 1 FROM hosting_github_installations i
       JOIN projects p ON p.workspace_id=i.subject_id
       JOIN hosted_services s ON s.project_id=p.id
       WHERE s.id=$1 AND i.installation_id=$2 AND i.suspended_at IS NULL`,
      [row.service_id, installationId],
    )
    if (!activeInstall) return

    const [owner, repo] = row.spec.source.repository.split('/') as [string, string]
    const commitSha = /^[a-f0-9]{40}$/.test(row.spec.source.ref) ? row.spec.source.ref : row.built_image?.commit ?? null
    const endpoint = this.serviceEndpoint(row)
    const consoleUrl = this.consoleHostingUrl()
    const isPreview = Boolean(row.pr_number)
    const labelName = row.parent_name ?? row.service_name
    const context = isPreview ? `corevelos / ${labelName} (preview)` : `corevelos / ${row.service_name}`
    const environment = isPreview ? `preview/${labelName}-pr-${row.pr_number}` : row.service_name

    let deploymentId = row.github_deployment_id ? Number(row.github_deployment_id) : null
    if (!deploymentId && row.status !== 'retired' && row.service_deleted_at === null) {
      try {
        const created = await this.github.createDeployment(installationId, owner, repo, {
          ref: commitSha ?? row.spec.source.ref,
          environment,
          description: `Corevelos ${isPreview ? `PR #${row.pr_number} preview` : row.service_name}`,
          transientEnvironment: isPreview,
          productionEnvironment: !isPreview,
        })
        deploymentId = created.id
        await this.releases.setGitHubDeploymentId(row.id, deploymentId)
      } catch {
        // Branch protection or deployment permissions must not suppress commit statuses or PR comments.
      }
    }

    const commitStatusByState: Record<typeof row.status, { state: 'pending' | 'success' | 'failure' | 'error'; description: string; targetUrl?: string } | undefined> = {
      queued: { state: 'pending', description: 'Queued on Corevelos', ...(consoleUrl ? { targetUrl: consoleUrl } : {}) },
      deploying: { state: 'pending', description: row.build_phase ? `Building (${row.build_phase}) on Corevelos` : 'Deploying on Corevelos', ...(consoleUrl ? { targetUrl: consoleUrl } : {}) },
      active: { state: 'success', description: 'Deployed on Corevelos', ...(endpoint ?? consoleUrl ? { targetUrl: endpoint ?? consoleUrl } : {}) },
      failed: { state: 'failure', description: row.failure ?? 'Deployment failed on Corevelos', ...(consoleUrl ? { targetUrl: consoleUrl } : {}) },
      cancelled: row.failure === 'Superseded by a newer commit.' ? undefined : { state: 'error', description: 'Deployment cancelled on Corevelos', ...(consoleUrl ? { targetUrl: consoleUrl } : {}) },
      retired: undefined,
    }
    const commitUpdate = commitStatusByState[row.status]
    if (commitSha && commitUpdate) {
      try {
        await this.github.createCommitStatus(installationId, owner, repo, commitSha, {
          context,
          ...commitUpdate,
        })
      } catch {
        // Best-effort status reporting; continue updating deployment status & PR comment.
      }
    }

    const deploymentStateMap: Record<typeof row.status, 'queued' | 'in_progress' | 'success' | 'failure' | 'inactive' | undefined> = {
      queued: 'queued',
      deploying: 'in_progress',
      active: 'success',
      failed: 'failure',
      cancelled: 'inactive',
      retired: row.service_deleted_at || (row.expires_at && row.expires_at.getTime() <= Date.now()) ? 'inactive' : undefined,
    }
    const deploymentState = deploymentStateMap[row.status]
    if (deploymentId && deploymentState) {
      try {
        await this.github.createDeploymentStatus(installationId, owner, repo, deploymentId, {
          state: deploymentState,
          environment,
          description: commitUpdate?.description ?? (deploymentState === 'inactive' ? 'Deployment superseded or inactive.' : 'Corevelos deployment updated.'),
          ...(deploymentState === 'success' && endpoint ? { environmentUrl: endpoint, autoInactive: true } : {}),
          ...(consoleUrl ? { logUrl: consoleUrl } : {}),
        })
      } catch {
        // Best-effort deployment status reporting.
      }
    }

    if (row.pr_number && row.parent_service_id && row.status !== 'retired') {
      const marker = `<!-- corevelos-preview:${row.parent_service_id} -->`
      const statusText = {
        queued: 'Queued preview build',
        deploying: row.build_phase ? `Building preview (${row.build_phase})` : 'Deploying preview',
        active: 'Preview ready',
        failed: `Preview failed${row.failure ? `: ${row.failure}` : ''}`,
        cancelled: row.failure === 'Superseded by a newer commit.' ? 'Superseded by newer commit' : 'Preview cancelled',
      }[row.status]
      const shaLabel = commitSha ? `\`${commitSha.slice(0, 7)}\`` : 'branch head'
      const previewLink = endpoint
        ? (endpoint.startsWith('https://') ? `[${endpoint}](${endpoint})` : `\`${endpoint}\``)
        : '_Assigned once ready_'
      const body = [
        `### Corevelos Preview — \`${row.parent_name ?? row.service_name}\``,
        '',
        `| Status | Commit | Preview URL |`,
        `| --- | --- | --- |`,
        `| ${statusText} | ${shaLabel} | ${previewLink} |`,
      ].join('\n')
      try {
        const commentId = await this.github.upsertPullRequestComment(
          installationId, owner, repo, row.pr_number, marker, body,
          row.github_comment_id ? Number(row.github_comment_id) : null,
        )
        await this.db.query(
          'UPDATE hosting_github_previews SET github_comment_id=$3, head_sha=COALESCE($4,head_sha), updated_at=now() WHERE parent_service_id=$1 AND pr_number=$2',
          [row.parent_service_id, row.pr_number, commentId, commitSha],
        )
      } catch {
        // Best-effort PR comment reporting.
      }
    }
  }

  private actorFromSource(src: ServiceSourceRow): AuthActor {
    return {
      sub: src.actor_sub,
      claims: {},
      ...(src.organization_id ? { organizationId: src.organization_id } : {}),
      ...(src.actor_role ? { role: src.actor_role } : {}),
      ...(src.key_id ? { apiKeyId: src.key_id, viaApiKey: true as const } : {}),
    }
  }

  private specFromSource(
    src: ServiceSourceRow,
    installationId: number,
    mode: HostedService['mode'],
    ref: string,
    options?: {
      preview?: boolean
      fallbackCpu?: number | null
      fallbackMemory?: number | null
      fallbackRootfsSize?: string | null
    },
  ): HostedReleaseSpec {
    // PR previews deliberately stay on the smallest template baseline rather
    // than inheriting large production VM tiers.
    const cpu = options?.preview ? undefined : (src.cpu ?? options?.fallbackCpu ?? undefined)
    const memory = options?.preview ? undefined : (src.memory ?? options?.fallbackMemory ?? undefined)
    const rootfsSize = options?.preview ? undefined : (src.rootfs_size ?? options?.fallbackRootfsSize ?? undefined)
    return {
      source: {
        kind: 'github',
        installationId,
        repository: src.repository,
        ref,
        ...(src.directory ? { directory: src.directory } : {}),
        builder: src.builder,
        ...(src.dockerfile && src.builder !== 'railpack' ? { dockerfile: src.dockerfile } : {}),
      },
      ...(src.command ? { command: src.command } : {}),
      ...(cpu !== undefined ? { cpu } : {}),
      ...(memory !== undefined ? { memory } : {}),
      ...(rootfsSize !== undefined ? { rootfsSize } : {}),
      ...(mode === 'https' ? {
        readinessPath: src.readiness_path ?? '/',
        ...(src.target_port != null ? { targetPort: src.target_port } : {}),
      } : {}),
      readinessTimeoutSeconds: 60,
    }
  }

  async handleGitHubWebhook(eventType: string, deliveryId: string | undefined, rawPayload: unknown) {
    if (eventType === 'ping') return { handled: true as const, triggered: 0 }
    if (eventType === 'installation') {
      const parsed = z.object({
        action: z.string(),
        installation: z.object({
          id: z.number().int().positive(),
          account: z.object({ login: z.string(), type: z.enum(['User', 'Organization']).optional(), avatar_url: z.url().nullable().optional() }).optional(),
        }),
      }).safeParse(rawPayload)
      if (!parsed.success) return { handled: false as const, triggered: 0 }
      const { action, installation } = parsed.data
      if (action === 'deleted') {
        await this.db.withTransaction(async tx => {
          await tx.query('DELETE FROM hosting_github_installations WHERE installation_id=$1', [installation.id])
          await tx.query('UPDATE hosting_service_sources SET auto_deploy=false, pr_previews=false, updated_at=now() WHERE installation_id=$1', [installation.id])
        })
      } else if (action === 'suspend') {
        await this.db.query('UPDATE hosting_github_installations SET suspended_at=now(), updated_at=now() WHERE installation_id=$1', [installation.id])
      } else if (action === 'unsuspend') {
        await this.db.query('UPDATE hosting_github_installations SET suspended_at=NULL, updated_at=now() WHERE installation_id=$1', [installation.id])
      }
      return { handled: true as const, triggered: 0 }
    }
    if (this.settings.HOSTING_RELEASES_ENABLED !== 'true' || !this.settings.HOSTING_BUILD_TEMPLATE) {
      return { handled: false as const, triggered: 0 }
    }
    if (eventType === 'pull_request') {
      return this.handlePullRequestWebhook(deliveryId, rawPayload)
    }
    if (eventType === 'check_suite' || eventType === 'check_run' || eventType === 'status') {
      return this.handleGitHubCheckWebhook(eventType, rawPayload)
    }
    if (eventType !== 'push') {
      return { handled: false as const, triggered: 0 }
    }
    const parsed = z.object({
      ref: z.string(),
      after: z.string().regex(/^[a-f0-9]{40}$/),
      deleted: z.boolean().optional(),
      repository: z.object({ full_name: z.string().min(1) }),
      installation: z.object({ id: z.number().int().positive() }).optional(),
      head_commit: z.object({
        message: z.string().optional(),
        author: z.object({ name: z.string().optional() }).optional(),
      }).nullable().optional(),
      pusher: z.object({ name: z.string().optional() }).optional(),
      size: z.number().int().nonnegative().optional(),
      commits: z.array(z.object({
        added: z.array(z.string()).optional(),
        modified: z.array(z.string()).optional(),
        removed: z.array(z.string()).optional(),
      })).max(2048).optional(),
    }).safeParse(rawPayload)
    if (!parsed.success || parsed.data.deleted || parsed.data.after === '0'.repeat(40) || !parsed.data.ref.startsWith('refs/heads/')) {
      return { handled: false as const, triggered: 0 }
    }
    const branch = parsed.data.ref.slice('refs/heads/'.length)
    const repository = parsed.data.repository.full_name.toLowerCase()
    const installationId = parsed.data.installation?.id
    if (!installationId) return { handled: false as const, triggered: 0 }

    const { rows } = await this.db.query<ServiceSourceRow & {
      mode: HostedService['mode']
      workspace_id: string
      service_cpu: number | null
      service_memory: number | null
      service_rootfs_size: string | null
    }>(
      `SELECT src.*, s.mode, s.cpu AS service_cpu, s.memory AS service_memory, s.rootfs_size AS service_rootfs_size, p.workspace_id
       FROM hosting_service_sources src
       JOIN hosted_services s ON s.id=src.service_id
       JOIN projects p ON p.id=s.project_id
       JOIN hosting_github_installations i ON i.subject_id=p.workspace_id AND i.installation_id=src.installation_id
       WHERE s.deleted_at IS NULL AND p.archived_at IS NULL AND i.suspended_at IS NULL
         AND src.auto_deploy=true AND src.installation_id=$1 AND lower(src.repository)=$2 AND src.branch=$3`,
      [installationId, repository, branch],
    )
    const commitMessage = parsed.data.head_commit?.message?.split('\n')[0]?.trim().slice(0, 240) ?? null
    const commitAuthor = parsed.data.head_commit?.author?.name?.slice(0, 120) ?? parsed.data.pusher?.name?.slice(0, 120) ?? null
    // Explicit opt-out marker for commits that should never redeploy, e.g.
    // docs-only tweaks in a repository without path filters.
    if (commitMessage?.toLowerCase().includes('[skip corevelos]')) {
      return { handled: true as const, triggered: 0 }
    }
    // `undefined` means the payload did not carry a complete file list; path
    // filters then fail open instead of silently skipping the deployment.
    const changedFiles = changedPathsFromPushPayload(parsed.data)
    let triggered = 0
    for (const src of rows) {
      if (changedFiles !== undefined && !matchesHostedPathFilters(changedFiles, {
        buildPaths: src.build_paths ?? [],
        ignoredPaths: src.ignored_paths ?? [],
      })) {
        continue
      }
      const actor = this.actorFromSource(src)
      const spec = this.specFromSource(src, installationId, src.mode, parsed.data.after, {
        fallbackCpu: src.service_cpu,
        fallbackMemory: src.service_memory,
        fallbackRootfsSize: src.service_rootfs_size,
      })
      const requestId = uuidV5(`github-push:${src.service_id}:${deliveryId ?? parsed.data.after}`)
      try {
        await this.releases.enqueue(actor, src.service_id, requestId, spec, false, {
          trigger: 'push',
          commitMessage,
          commitAuthor,
          supersedeQueued: true,
          supersedeInProgress: src.cancel_in_progress === true,
          ...(src.wait_for_ci
            ? { ciGate: { installationId, repository, headSha: parsed.data.after } }
            : {}),
        })
        triggered += 1
      } catch (error) {
        if (!(error instanceof AppError && error.statusCode === 409)) throw error
      }
    }
    await this.flushGitHubSyncs()
    return { handled: true as const, triggered }
  }

  /**
   * GitHub check_suite / check_run / status deliveries only trigger a fresh
   * evaluation of the gates waiting on that commit. The webhook's own
   * conclusion is not trusted as the complete picture — the service asks
   * GitHub for every check on the commit — so out-of-order deliveries and
   * multiple workflows converge on the same deterministic verdict.
   */
  private async handleGitHubCheckWebhook(eventType: string, rawPayload: unknown) {
    const sha = z.string().regex(/^[a-f0-9]{40}$/)
    const common = {
      repository: z.object({ full_name: z.string().min(1) }),
      installation: z.object({ id: z.number().int().positive() }).optional(),
    }
    let repository: string
    let headSha: string
    let installationId: number | undefined
    if (eventType === 'check_suite') {
      const parsed = z.object({ ...common, check_suite: z.object({ head_sha: sha }) }).safeParse(rawPayload)
      if (!parsed.success) return { handled: false as const, triggered: 0 }
      repository = parsed.data.repository.full_name.toLowerCase()
      headSha = parsed.data.check_suite.head_sha
      installationId = parsed.data.installation?.id
    } else if (eventType === 'check_run') {
      const parsed = z.object({ ...common, check_run: z.object({ head_sha: sha }) }).safeParse(rawPayload)
      if (!parsed.success) return { handled: false as const, triggered: 0 }
      repository = parsed.data.repository.full_name.toLowerCase()
      headSha = parsed.data.check_run.head_sha
      installationId = parsed.data.installation?.id
    } else {
      const parsed = z.object({ ...common, sha }).safeParse(rawPayload)
      if (!parsed.success) return { handled: false as const, triggered: 0 }
      repository = parsed.data.repository.full_name.toLowerCase()
      headSha = parsed.data.sha
      installationId = parsed.data.installation?.id
    }
    if (!installationId) return { handled: true as const, triggered: 0 }
    await this.evaluateCiGatesForCommit(installationId, repository, headSha)
    return { handled: true as const, triggered: 0 }
  }

  private async handlePullRequestWebhook(deliveryId: string | undefined, rawPayload: unknown) {
    const parsed = z.object({
      action: z.string(),
      pull_request: z.object({
        number: z.number().int().positive(),
        title: z.string().optional(),
        user: z.object({ login: z.string().optional() }).optional(),
        head: z.object({
          ref: z.string().min(1),
          sha: z.string().regex(/^[a-f0-9]{40}$/),
          repo: z.object({ full_name: z.string().min(1) }).nullable().optional(),
        }),
        base: z.object({
          ref: z.string().min(1),
          repo: z.object({ full_name: z.string().min(1) }),
        }),
      }),
      repository: z.object({ full_name: z.string().min(1) }),
      installation: z.object({ id: z.number().int().positive() }).optional(),
    }).safeParse(rawPayload)
    if (!parsed.success) return { handled: false as const, triggered: 0 }
    const { action, pull_request: pr, repository: repoObj, installation } = parsed.data
    const installationId = installation?.id
    if (!installationId) return { handled: false as const, triggered: 0 }
    if (!['opened', 'synchronize', 'reopened', 'closed'].includes(action)) {
      return { handled: true as const, triggered: 0 }
    }
    const repository = repoObj.full_name.toLowerCase()
    if (!pr.head.repo || pr.head.repo.full_name.toLowerCase() !== pr.base.repo.full_name.toLowerCase()) {
      return { handled: true as const, triggered: 0 }
    }

    if (action === 'closed') {
      const { rows: previews } = await this.db.query<{
        parent_service_id: string
        parent_name: string
        preview_service_id: string
        hostname: string | null
        dns_id: string | null
        github_comment_id: string | number | null
        repository: string
      }>(`
        SELECT gp.parent_service_id, ps.name AS parent_name, gp.preview_service_id,
               s.hostname, s.dns_id, gp.github_comment_id, src.repository
        FROM hosting_github_previews gp
        JOIN hosting_service_sources src ON src.service_id=gp.parent_service_id
        JOIN hosted_services ps ON ps.id=gp.parent_service_id
        JOIN hosted_services s ON s.id=gp.preview_service_id
        JOIN projects p ON p.id=ps.project_id
        JOIN hosting_github_installations i ON i.subject_id=p.workspace_id AND i.installation_id=src.installation_id
        WHERE gp.pr_number=$1 AND src.installation_id=$2 AND lower(src.repository)=$3 AND i.suspended_at IS NULL`,
      [pr.number, installationId, repository])
      const [owner, repo] = repository.split('/') as [string, string]
      for (const preview of previews) {
        await this.deactivateGitHubDeployments(preview.preview_service_id).catch(() => {})
        await this.db.withTransaction(async tx => {
          await this.retireAndDeleteService(tx, preview.preview_service_id)
          await tx.query('DELETE FROM hosting_github_previews WHERE parent_service_id=$1 AND pr_number=$2', [preview.parent_service_id, pr.number])
        })
        if (preview.hostname && this.edgeDns.requiresAliasRecord) {
          await this.edgeDns.removeAlias(preview.hostname, preview.preview_service_id, preview.dns_id ?? undefined)
            .then(() => this.db.query('UPDATE hosted_services SET dns_id=NULL WHERE id=$1', [preview.preview_service_id]))
            .catch(() => {})
        }
        if (this.github) {
          const [origOwner, origRepo] = preview.repository.split('/') as [string, string]
          await this.github.upsertPullRequestComment(
            installationId,
            origOwner || owner,
            origRepo || repo,
            pr.number,
            `<!-- corevelos-preview:${preview.parent_service_id} -->`,
            `### Corevelos Preview — \`${preview.parent_name}\`\n\nPreview environment removed because pull request #${pr.number} was closed.`,
            preview.github_comment_id ? Number(preview.github_comment_id) : null,
          ).catch(() => {})
        }
      }
      return { handled: true as const, triggered: 0 }
    }

    const { rows: parents } = await this.db.query<ServiceSourceRow & {
      project_id: string
      parent_name: string
      mode: HostedService['mode']
      port: number | null
    }>(
      `SELECT src.*, s.project_id, s.name AS parent_name, s.mode, s.port
       FROM hosting_service_sources src
       JOIN hosted_services s ON s.id=src.service_id
       JOIN projects p ON p.id=s.project_id
       JOIN hosting_github_installations i ON i.subject_id=p.workspace_id AND i.installation_id=src.installation_id
       WHERE s.deleted_at IS NULL AND p.archived_at IS NULL AND i.suspended_at IS NULL
         AND src.pr_previews=true AND src.installation_id=$1 AND lower(src.repository)=$2 AND src.branch=$3`,
      [installationId, repository, pr.base.ref],
    )
    const commitMessage = pr.title?.trim().slice(0, 240) ?? `PR #${pr.number}`
    const commitAuthor = pr.user?.login?.slice(0, 120) ?? null
    // `[skip corevelos]` in the PR title skips preview deployments for that
    // pull request until the title changes.
    if (pr.title?.toLowerCase().includes('[skip corevelos]')) {
      return { handled: true as const, triggered: 0 }
    }
    // Build path filters also gate preview creation/updates. Listing files
    // needs the GitHub API; if it fails or is truncated the filters fail open.
    let prChangedFiles: string[] | undefined
    if (this.github && parents.some(parent =>
      hasHostedPathFilters({ buildPaths: parent.build_paths ?? [], ignoredPaths: parent.ignored_paths ?? [] }))) {
      const [owner, repo] = repository.split('/') as [string, string]
      try {
        const listing = await this.github.listPullRequestFiles(installationId, owner, repo, pr.number)
        if (listing.complete) prChangedFiles = changedPathsFromPullRequestFiles(listing.files)
      } catch {
        prChangedFiles = undefined
      }
    }
    let triggered = 0
    for (const parent of parents) {
      if (prChangedFiles !== undefined && !matchesHostedPathFilters(prChangedFiles, {
        buildPaths: parent.build_paths ?? [],
        ignoredPaths: parent.ignored_paths ?? [],
      })) {
        continue
      }
      const actor = this.actorFromSource(parent)
      let { rows: [existing] } = await this.db.query<{ preview_service_id: string }>(`
        SELECT gp.preview_service_id FROM hosting_github_previews gp
        JOIN hosted_services s ON s.id=gp.preview_service_id
        WHERE gp.parent_service_id=$1 AND gp.pr_number=$2 AND s.deleted_at IS NULL`,
      [parent.service_id, pr.number])
      let previewServiceId = existing?.preview_service_id
      if (!previewServiceId) {
        const suffix = `-pr-${pr.number}`
        const prefix = parent.parent_name.slice(0, Math.max(1, 32 - suffix.length)).replace(/-+$/, '') || 'app'
        const primaryName = `${prefix}${suffix}`.slice(0, 32)
        const disambigTag = createHash('sha256').update(parent.service_id).digest('hex').slice(0, 4)
        const disambigSuffix = `-pr-${pr.number}-${disambigTag}`
        const disambigPrefix = parent.parent_name.slice(0, Math.max(1, 32 - disambigSuffix.length)).replace(/-+$/, '') || 'app'
        const fallbackName = `${disambigPrefix}${disambigSuffix}`.slice(0, 32)
        const makeInput = (name: string): CreateHostedService => parent.mode === 'worker'
          ? { projectId: parent.project_id, name, mode: 'worker' }
          : { projectId: parent.project_id, name, mode: parent.mode, port: parent.port ?? 8080 }
        try {
          let created: HostedService
          try {
            // Always requireNew=true so PR previews can NEVER hijack or delete an unrelated existing service.
            created = await this.create(actor, makeInput(primaryName), true)
          } catch (firstError) {
            if (firstError instanceof AppError && firstError.statusCode === 409 && fallbackName !== primaryName) {
              created = await this.create(actor, makeInput(fallbackName), true)
            } else {
              throw firstError
            }
          }
          previewServiceId = created.id
          await this.db.query(`
            INSERT INTO hosting_github_previews (parent_service_id, pr_number, preview_service_id, head_sha, updated_at)
            VALUES ($1,$2,$3,$4,now())
            ON CONFLICT (parent_service_id, pr_number) DO UPDATE SET
              preview_service_id=excluded.preview_service_id, head_sha=excluded.head_sha, updated_at=now()`,
          [parent.service_id, pr.number, previewServiceId, pr.head.sha])
        } catch (error) {
          if (error instanceof AppError && error.statusCode === 409) continue
          throw error
        }
      }
      const spec = this.specFromSource(parent, installationId, parent.mode, pr.head.sha, { preview: true })
      const requestId = uuidV5(`github-pr:${previewServiceId}:${deliveryId ?? pr.head.sha}`)
      try {
        await this.releases.enqueue(actor, previewServiceId, requestId, spec, false, {
          trigger: 'pull_request',
          commitMessage,
          commitAuthor,
          prNumber: pr.number,
          supersedeQueued: true,
          supersedeInProgress: parent.cancel_in_progress === true,
          ...(parent.wait_for_ci
            ? { ciGate: { installationId, repository, headSha: pr.head.sha } }
            : {}),
        })
        triggered += 1
      } catch (error) {
        if (!(error instanceof AppError && error.statusCode === 409)) throw error
      }
    }
    await this.flushGitHubSyncs()
    return { handled: true as const, triggered }
  }
}

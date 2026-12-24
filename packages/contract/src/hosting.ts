import { z } from 'zod'
import { ProjectIdSchema } from './projects.js'
import { SandboxIdParamsSchema } from './primitives.js'
import { DockerContextPathSchema } from './docker-templates.js'
import { VolumeNameSchema } from './volumes.js'
import { RootfsSizeSchema } from './requests.js'

const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
export const HostedNameSchema = z.string().trim().toLowerCase()
  .min(1, 'Enter an application name.')
  .max(32, 'Use 32 characters or fewer for the application name.')
  .regex(label, 'Use letters, numbers, and hyphens. Start and end with a letter or number, for example grafana-test.')
export const HostingPortSchema = z.number().int().min(1).max(65535)
export const HostedAppPortSchema = HostingPortSchema.refine(port => port !== 49983 && port !== 49999,
  'Choose an application port. This port is reserved for sandbox management.')
const HostedTargetPortSchema = z.union([HostedAppPortSchema, z.literal('auto')])
export const HostedServiceIdSchema = z.string().regex(/^svc_[a-f0-9]{32}$/)
export const HostedHostnameSchema = z.string().trim().toLowerCase().max(253)
  .refine(value => {
    const labels = value.split('.')
    return labels.length >= 2 && /^[a-z]/.test(labels.at(-1)!) &&
      labels.every(part => part.length <= 63 && label.test(part))
  }, 'Enter a DNS hostname, such as api.example.com.')
export const HostedModeSchema = z.enum(['https', 'tcp', 'private', 'worker'])
export const HostedCpuMilliSchema = z.number().int().min(1000).max(64000)
  .refine(value => value % 1000 === 0, 'cpu must be a whole vCPU multiple in millicores (e.g. 1000, 2000, 4000).')
export const HostedMemoryMibSchema = z.number().int().min(128).max(262144)
  .refine(value => value % 128 === 0, 'memory must be a 128 MiB multiple (ACPI DIMM hotplug step).')
export const HostedRuntimeTemplateBoundsSchema = z.object({
  cpu: z.number().int().positive().optional(),
  memory: z.number().int().positive().optional(),
  maxCpu: z.number().int().positive().optional(),
  maxMemory: z.number().int().positive().optional(),
  diskMib: z.number().int().positive().optional(),
})
export type HostedRuntimeTemplateBounds = z.infer<typeof HostedRuntimeTemplateBoundsSchema>
const releaseStatus = z.enum(['queued', 'deploying', 'active', 'retired', 'failed', 'cancelled'])
export const HostedReleaseStatusSchema = releaseStatus
export const HostedReleaseTriggerSchema = z.enum(['manual', 'push', 'pull_request', 'rollback', 'recovery', 'resize', 'deploy_hook'])
const ReleaseCommandSchema = z.array(z.string().min(1).max(2048).regex(/^[^\u0000]*$/)).min(1).max(32)
export const HostedImageReferenceSchema = z.string().max(512)
  .regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/, 'Use an OCI image pinned by SHA-256 digest.')
export const ResolveHostedImageRequestSchema = z.strictObject({
  projectId: ProjectIdSchema,
  image: z.string().trim().min(1, 'Enter a container image reference.').max(512),
  username: z.string().min(1).max(255).regex(/^[^:\x00-\x20\x7f]+$/, 'Enter a valid registry username.').optional(),
  password: z.string().min(1).max(4096).optional(),
}).refine(body => (body.username === undefined) === (body.password === undefined), {
  path: ['username'],
  message: 'Enter both the registry username and password or token.',
})
export const ResolveHostedImageResponseSchema = z.object({
  image: HostedImageReferenceSchema,
  registry: z.string().min(1).max(259),
  repository: z.string().min(1).max(255),
  tag: z.string().min(1).max(128).optional(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  alreadyPinned: z.boolean(),
})
export type ResolveHostedImageRequest = z.output<typeof ResolveHostedImageRequestSchema>
export type ResolveHostedImageResponse = z.output<typeof ResolveHostedImageResponseSchema>
const gitCommit = z.string().regex(/^[a-f0-9]{40}$/)
const gitRef = z.string().max(255).regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/)
  .refine(ref => !ref.includes('..') && !ref.endsWith('.') && ref.split('/').every(part =>
    part && !part.startsWith('.') && !part.endsWith('.lock')), 'Enter a branch or a full commit SHA.')
export const HostedGitHubRepositoryNameSchema = z.string().trim().toLowerCase().max(140)
  .regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/)
  .refine(repository => !/\/(?:\.|\.\.)$/.test(repository) && !repository.endsWith('.git'), 'Enter the GitHub repository as owner/name.')
export const HostedPublicGitHubRepoSchema = z.object({
  repository: HostedGitHubRepositoryNameSchema,
  defaultBranch: gitRef,
})

/**
 * A repository-relative glob for build path filters.
 *
 * Supported wildcards: `?` one character within a segment, `*` any characters
 * within one path segment, `**` as a complete path segment (zero or more
 * segments), and `[abc]` / `[!abc]` / `[lo-hi]` character classes. Patterns
 * use forward slashes relative to the repository root and never contain `.`
 * or `..` segments.
 */
export function hostedPathPatternError(value: string): string | undefined {
  if (!value) return 'Enter a repository-relative path pattern.'
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'Path patterns cannot contain control characters.'
  if (value.startsWith('/')) return 'Path patterns are relative to the repository root, without a leading slash.'
  if (value.includes('\\')) return 'Use forward slashes in path patterns.'
  const segments = value.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    return 'Use non-empty path segments and no single or double dots.'
  }
  if (segments.some(segment => segment.includes('**') && segment !== '**')) {
    return 'Use ** only as a complete path segment.'
  }
  let index = 0
  while (index < value.length) {
    if (value[index] !== '[') {
      index += 1
      continue
    }
    const close = value.indexOf(']', index + 1)
    if (close === -1) return 'Close each [ character class with ].'
    const body = value.slice(index + 1, close)
    if (!body || body === '!' || body === '^') return 'Character classes must not be empty.'
    if (body.includes('[')) return 'Character classes cannot be nested.'
    index = close + 1
  }
  return undefined
}

export const HostedPathPatternSchema = z.string().trim().min(1).max(200)
  .superRefine((value, context) => {
    const message = hostedPathPatternError(value)
    if (message) context.addIssue({ code: 'custom', message })
  })
export type HostedPublicGitHubRepo = z.output<typeof HostedPublicGitHubRepoSchema>
export const GitHubInstallationIdSchema = z.number().int().positive()
export const HostedGitHubSourceSchema = z.strictObject({
  kind: z.literal('github'),
  installationId: GitHubInstallationIdSchema.optional(),
  repository: HostedGitHubRepositoryNameSchema,
  ref: gitRef.default('main'),
  directory: DockerContextPathSchema.optional(),
  builder: z.enum(['auto', 'dockerfile', 'railpack']).default('auto'),
  dockerfile: DockerContextPathSchema.optional(),
}).refine(source => !source.dockerfile || source.builder !== 'railpack', {
  path: ['dockerfile'], message: 'A Dockerfile path requires the auto or Dockerfile builder.',
})
export const HostedPortSuggestionRequestSchema = z.strictObject({
  projectId: ProjectIdSchema,
  source: HostedGitHubSourceSchema,
  command: ReleaseCommandSchema.optional(),
})
/**
 * What a repository looks like before it is built, read from real files only
 * (directory listing plus small manifests). Every field is optional evidence:
 * absence means "not detected", never a guess.
 */
export const HostedSourceDetectionSchema = z.object({
  builder: z.enum(['dockerfile', 'railpack']).describe('Builder the auto mode will choose for this source.'),
  railpackConfig: z.boolean().describe('Whether a railpack.json is present in the build directory.'),
  language: z.string().max(40).optional(),
  framework: z.object({ id: z.string().max(40), name: z.string().max(60) }).optional(),
  packageManager: z.string().max(20).optional(),
  buildCommand: z.string().max(512).optional(),
  startCommand: z.string().max(512).optional(),
  envFile: z.string().max(64).optional().describe('Example environment file the suggested keys were read from.'),
  envKeys: z.array(z.string().max(128)).max(50).describe('Variable names declared in the example environment file.'),
  workspaces: z.array(z.string().max(255)).max(24).describe('Candidate app directories in a monorepo.'),
})
export type HostedSourceDetection = z.output<typeof HostedSourceDetectionSchema>
export const HostedPortSuggestionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['command', 'expose', 'environment']), port: HostingPortSchema,
    detection: HostedSourceDetectionSchema.optional(),
  }),
  z.object({ kind: z.literal('unknown'), port: z.null(), detection: HostedSourceDetectionSchema.optional() }),
])
export type HostedPortSuggestionRequest = z.output<typeof HostedPortSuggestionRequestSchema>
export type HostedPortSuggestion = z.output<typeof HostedPortSuggestionSchema>
export const HostedServiceSourceSchema = z.object({
  installationId: GitHubInstallationIdSchema,
  repository: HostedGitHubRepositoryNameSchema,
  branch: gitRef,
  directory: DockerContextPathSchema.nullable(),
  builder: z.enum(['auto', 'dockerfile', 'railpack']),
  dockerfile: DockerContextPathSchema.nullable(),
  readinessPath: z.string().nullable(),
  targetPort: HostedTargetPortSchema.nullable().optional(),
  command: ReleaseCommandSchema.nullable(),
  cpu: HostedCpuMilliSchema.nullable().optional(),
  memory: HostedMemoryMibSchema.nullable().optional(),
  rootfsSize: RootfsSizeSchema.nullable().optional(),
  autoDeploy: z.boolean(),
  prPreviews: z.boolean(),
  /** Hold push and pull-request deployments until GitHub checks succeed. */
  waitForCi: z.boolean(),
  /** Cancel queued and in-flight deployments when a newer push arrives. */
  cancelInProgress: z.boolean(),
  /** Changed files matching any of these patterns trigger a deployment. */
  buildPaths: z.array(HostedPathPatternSchema),
  /** Changed files matching any of these patterns never trigger a deployment. */
  ignoredPaths: z.array(HostedPathPatternSchema),
  updatedAt: z.iso.datetime(),
})
export const UpdateHostedServiceSourceSchema = z.strictObject({
  installationId: GitHubInstallationIdSchema,
  repository: HostedGitHubRepositoryNameSchema,
  branch: gitRef.default('main'),
  directory: DockerContextPathSchema.nullable().optional(),
  builder: z.enum(['auto', 'dockerfile', 'railpack']).default('auto'),
  dockerfile: DockerContextPathSchema.nullable().optional(),
  readinessPath: z.string().max(512).regex(/^\/(?!\/)[\x21-\x7e]*$/).refine(value => !/[\\#]/.test(value)).nullable().optional(),
  targetPort: HostedTargetPortSchema.nullable().optional(),
  command: ReleaseCommandSchema.nullable().optional(),
  cpu: HostedCpuMilliSchema.nullable().optional(),
  memory: HostedMemoryMibSchema.nullable().optional(),
  rootfsSize: RootfsSizeSchema.nullable().optional(),
  autoDeploy: z.boolean().default(true),
  prPreviews: z.boolean().default(false),
  waitForCi: z.boolean().optional(),
  cancelInProgress: z.boolean().optional(),
  buildPaths: z.array(HostedPathPatternSchema).max(50).optional(),
  ignoredPaths: z.array(HostedPathPatternSchema).max(50).optional(),
}).refine(source => !source.dockerfile || source.builder !== 'railpack', {
  path: ['dockerfile'], message: 'A Dockerfile path requires the auto or Dockerfile builder.',
})
export const HostedServiceSchema = z.object({
  id: HostedServiceIdSchema,
  projectId: ProjectIdSchema,
  name: HostedNameSchema,
  mode: HostedModeSchema,
  port: HostingPortSchema.nullable(),
  activePort: HostedAppPortSchema.optional(),
  cpu: HostedCpuMilliSchema.nullable().optional(),
  memory: HostedMemoryMibSchema.nullable().optional(),
  rootfsSize: RootfsSizeSchema.nullable().optional(),
  endpoint: z.string().nullable(),
  sandboxId: z.string().nullable(),
  pendingSandboxId: z.string().nullable(),
  createdAt: z.string(),
  latestDeployment: z.object({ id: z.uuid(), status: releaseStatus }).optional(),
  sourceConfig: HostedServiceSourceSchema.nullable().optional(),
  previewOfServiceId: HostedServiceIdSchema.nullable().optional(),
  pullRequestNumber: z.number().int().positive().nullable().optional(),
  catalogAppId: z.string().optional(),
  catalog: z.object({ appId: z.string(), volumeId: VolumeNameSchema }).optional(),
})
const serviceIdentity = {
  projectId: ProjectIdSchema,
  name: HostedNameSchema,
  cpu: HostedCpuMilliSchema.optional(),
  memory: HostedMemoryMibSchema.optional(),
  rootfsSize: RootfsSizeSchema.optional(),
}
export const CreateHostedServiceSchema = z.discriminatedUnion('mode', [
  z.strictObject({ ...serviceIdentity, mode: z.enum(['https', 'tcp', 'private']), port: HostingPortSchema }),
  z.strictObject({ ...serviceIdentity, mode: z.literal('worker') }),
])
export const BindHostedServiceSchema = SandboxIdParamsSchema.extend({
  startConnector: z.boolean().optional(),
}).strict()
export const HostedDomainSchema = z.object({
  hostname: HostedHostnameSchema,
  cnameTarget: HostedHostnameSchema,
  status: z.enum(['pending', 'active', 'removing']),
  validation: z.array(z.object({ name: z.string(), type: z.enum(['TXT', 'CNAME']), value: z.string() })),
  dnsConnectAvailable: z.boolean().optional(),
})
export const HostedDomainConnectSchema = z.object({
  url: z.url({ protocol: /^https$/ }).nullable(),
})
export const HostedDomainConnectCallbackSchema = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4096).optional(),
}).strict()
export const HostedDomainConnectResultSchema = z.object({
  serviceId: HostedServiceIdSchema,
  hostname: HostedHostnameSchema,
  status: z.enum(['applied', 'cancelled']),
})
export const GitHubInstallationSchema = z.object({
  id: z.uuid(),
  installationId: GitHubInstallationIdSchema,
  accountLogin: z.string().min(1),
  accountType: z.enum(['User', 'Organization']),
  avatarUrl: z.url().nullable(),
  suspendedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
})
export const GitHubConnectStartSchema = z.strictObject({
  projectId: ProjectIdSchema.optional(),
  serviceId: HostedServiceIdSchema.optional(),
})
export const GitHubConnectUrlSchema = z.object({
  url: z.url({ protocol: /^https?$/ }).nullable(),
})
export const GitHubConnectCallbackSchema = z.strictObject({
  state: z.string().regex(/^gh_[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4096).optional(),
  installationId: GitHubInstallationIdSchema.optional(),
  setupAction: z.enum(['install', 'update', 'request']).optional(),
})
export const GitHubConnectResultSchema = z.object({
  status: z.enum(['connected', 'requested', 'cancelled']),
  installation: GitHubInstallationSchema.optional(),
  projectId: ProjectIdSchema.nullable().optional(),
  serviceId: HostedServiceIdSchema.nullable().optional(),
})
export const GitHubRepositorySchema = z.object({
  id: z.number().int().positive(),
  fullName: HostedGitHubRepositoryNameSchema,
  name: z.string().min(1),
  owner: z.string().min(1),
  private: z.boolean(),
  defaultBranch: z.string().min(1),
  pushedAt: z.iso.datetime().nullable(),
})
export const GitHubRepositoriesResponseSchema = z.object({
  repositories: z.array(GitHubRepositorySchema),
  totalCount: z.number().int().nonnegative(),
  nextPage: z.number().int().positive().nullable(),
})
export const GitHubBranchSchema = z.object({
  name: z.string().min(1),
  commitSha: gitCommit,
  protected: z.boolean(),
})
export const GitHubBranchesResponseSchema = z.object({
  branches: z.array(GitHubBranchSchema),
})
export const HostingListSchema = z.object({
  services: z.array(HostedServiceSchema),
  sharedOutboundIpv4: z.ipv4().nullable(),
  customDomainsAvailable: z.boolean(),
  publicTcpAvailable: z.boolean(),
  managedReleasesAvailable: z.boolean().optional(),
  releaseTargetPortsAvailable: z.boolean().optional(),
  imageReleasesAvailable: z.boolean().optional(),
  githubReleasesAvailable: z.boolean().optional(),
  githubAppAvailable: z.boolean().optional(),
  buildRegistry: z.string().optional(),
  buildRegistryManaged: z.boolean().optional(),
  environmentAvailable: z.boolean().optional(),
  runtimeTemplateBounds: HostedRuntimeTemplateBoundsSchema.optional(),
})
export const HostingConnectorSchema = z.object({
  gateway: z.string(),
  serviceId: HostedServiceIdSchema,
  token: z.string(),
  port: HostingPortSchema,
  readinessPath: z.string().optional(),
})

export const HostedReleaseSpecSchema = z.strictObject({
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('image'), image: HostedImageReferenceSchema }),
    z.strictObject({ kind: z.literal('template'), templateId: z.string().max(128).regex(/^tpl-[a-z0-9]+$/) }),
    HostedGitHubSourceSchema,
  ]),
  command: ReleaseCommandSchema.optional(),
  targetPort: HostedTargetPortSchema.optional(),
  cpu: HostedCpuMilliSchema.optional(),
  memory: HostedMemoryMibSchema.optional(),
  rootfsSize: RootfsSizeSchema.optional(),
  readinessPath: z.string().max(512).regex(/^\/(?!\/)[\x21-\x7e]*$/).refine(value => !/[\\#]/.test(value)).optional(),
  readinessTimeoutSeconds: z.number().int().min(5).max(300).default(60),
}).refine(spec => spec.source.kind !== 'template' || spec.command !== undefined, {
  path: ['command'], message: 'A template release needs an executable and its arguments.',
})
export const CreateHostedReleaseSchema = z.strictObject({
  requestId: z.uuid(),
  spec: HostedReleaseSpecSchema,
  autoDeploy: z.boolean().optional(),
  prPreviews: z.boolean().optional(),
  waitForCi: z.boolean().optional(),
  cancelInProgress: z.boolean().optional(),
  buildPaths: z.array(HostedPathPatternSchema).max(50).optional(),
  ignoredPaths: z.array(HostedPathPatternSchema).max(50).optional(),
})
export const RedeployHostedServiceSchema = z.strictObject({
  requestId: z.uuid(),
})
export const ResizeHostedServiceSchema = z.strictObject({
  requestId: z.uuid(),
  cpu: HostedCpuMilliSchema.nullable(),
  memory: HostedMemoryMibSchema.nullable(),
  rootfsSize: RootfsSizeSchema.nullable().optional(),
}).refine(body => (body.cpu === null) === (body.memory === null), {
  path: ['cpu'], message: 'Specify both cpu and memory, or set both to null to use the template default.',
})
export const RetryHostedReleaseSchema = RedeployHostedServiceSchema.extend({
  targetPort: HostedTargetPortSchema.optional(),
})
export const HostedBuiltImageSchema = z.strictObject({
  image: HostedImageReferenceSchema, commit: gitCommit, builder: z.enum(['dockerfile', 'railpack']),
})
export type HostedBuiltImage = z.infer<typeof HostedBuiltImageSchema>
export const HostedBuildPhaseSchema = z.enum(['checkout', 'build', 'publish', 'complete', 'failed'])
export const HostedBuildLogsSchema = z.object({
  phase: HostedBuildPhaseSchema.nullable(), output: z.string().max(65_536),
})
const toolVersion = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/)
const toolName = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/)
export const HostedRailpackInfoSchema = z.object({
  version: toolVersion.optional(),
  providers: z.array(toolName).max(16),
  packages: z.array(z.object({ name: toolName, version: toolVersion })).max(24),
})
export type HostedRailpackInfo = z.infer<typeof HostedRailpackInfoSchema>
export const HostedReleaseSchema = z.object({
  id: z.uuid(),
  serviceId: HostedServiceIdSchema,
  status: releaseStatus,
  spec: HostedReleaseSpecSchema,
  builtImage: HostedBuiltImageSchema.optional(),
  railpack: HostedRailpackInfoSchema.optional(),
  buildPhase: HostedBuildPhaseSchema.optional(),
  targetPort: HostedTargetPortSchema.optional(),
  resolvedPort: HostedAppPortSchema.optional(),
  trigger: HostedReleaseTriggerSchema.optional(),
  commitMessage: z.string().nullable().optional(),
  commitAuthor: z.string().nullable().optional(),
  pullRequestNumber: z.number().int().positive().nullable().optional(),
  rollbackFrom: z.uuid().nullable(),
  recoveryFrom: z.uuid().nullable(),
  environmentRevision: z.uuid().nullable().optional(),
  sandboxId: z.string().nullable(),
  failure: z.string().nullable(),
  activatedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type HostedRelease = z.infer<typeof HostedReleaseSchema>
export type HostedReleaseSpec = z.infer<typeof HostedReleaseSpecSchema>
export const ResizeHostedServiceResponseSchema = z.object({
  service: HostedServiceSchema,
  release: HostedReleaseSchema.nullable(),
})
export type ResizeHostedService = z.infer<typeof ResizeHostedServiceSchema>
export type ResizeHostedServiceResponse = z.infer<typeof ResizeHostedServiceResponseSchema>
export const HostedReleaseListSchema = z.object({ releases: z.array(HostedReleaseSchema), nextCursor: z.uuid().nullable() })
export const HostedReleaseLogsSchema = z.object({ output: z.string().max(32_768) })

/** The 43-character base64url secret used as the path segment of a deploy hook URL. */
export const hostedDeployHookTokenPattern = /^[A-Za-z0-9_-]{43}$/
export const HostedDeployHookTokenSchema = z.string().regex(hostedDeployHookTokenPattern, 'Use a 43-character deploy hook token.')

/**
 * Extracts a deploy-hook token from a full deploy hook URL (`…/deploy-hooks/<token>`)
 * or returns a bare 43-character token unchanged. Returns `undefined` for anything else.
 *
 * Clients use this to accept the URL printed by create/rotate without trusting its
 * origin: the token is always sent to the configured API endpoint, never to the URL's host.
 */
export function hostedDeployHookToken(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(trimmed)
  if (scheme) {
    // Browser-safe URL path extraction without depending on a DOM `URL` type.
    const withoutScheme = trimmed.slice(scheme[0].length)
    const slash = withoutScheme.indexOf('/')
    if (slash === -1) return undefined
    const path = withoutScheme.slice(slash).split(/[?#]/, 1)[0] ?? ''
    const marker = '/deploy-hooks/'
    const at = path.lastIndexOf(marker)
    if (at === -1) return undefined
    let segment = path.slice(at + marker.length)
    if (segment.endsWith('/')) segment = segment.slice(0, -1)
    if (!segment || segment.includes('/')) return undefined
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return undefined
    }
    return HostedDeployHookTokenSchema.safeParse(decoded).success ? decoded : undefined
  }
  return HostedDeployHookTokenSchema.safeParse(trimmed).success ? trimmed : undefined
}

/**
 * A hosted service's deploy hook. The secret URL is delivered once on create
 * or rotate and is never readable again; only the digest is stored.
 */
export const HostedDeployHookSchema = z.object({
  serviceId: HostedServiceIdSchema,
  createdAt: z.iso.datetime(),
  rotatedAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
})
export type HostedDeployHook = z.infer<typeof HostedDeployHookSchema>
export const HostedDeployHookStatusSchema = z.object({ hook: HostedDeployHookSchema.nullable() })
export const HostedDeployHookRotateResponseSchema = HostedDeployHookSchema.extend({ url: z.url() })
export const TriggerHostedDeploySchema = z.strictObject({
  /** Git branch or full commit SHA to deploy (GitHub-backed services only). */
  ref: gitRef.optional(),
  /** Pinned OCI image digest to deploy instead of the current source. */
  image: HostedImageReferenceSchema.optional(),
  /** Reuse the same UUID when retrying a deploy hook request. */
  requestId: z.uuid().optional(),
}).refine(body => body.ref === undefined || body.image === undefined, {
  message: 'Send a Git ref or a pinned image digest, not both.',
})
export type TriggerHostedDeploy = z.infer<typeof TriggerHostedDeploySchema>
export const HostedDeployHookTriggerResponseSchema = z.object({
  serviceId: HostedServiceIdSchema,
  releaseId: z.uuid(),
  status: HostedReleaseStatusSchema,
})

export const HostedEnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine(name => name !== 'PORT' && !name.startsWith('COREVELOS_'), 'PORT and COREVELOS_* are reserved.')
const envValue = z.string().max(16_384).regex(/^[^\u0000]*$/, 'Environment values cannot contain a NUL byte.')
const envKind = z.enum(['variable', 'secret'])
const envSet = z.strictObject({ op: z.literal('set'), name: HostedEnvNameSchema, kind: envKind, value: envValue })
const envRemove = z.strictObject({ op: z.literal('remove'), name: HostedEnvNameSchema })
export const HostedEnvironmentPatchSchema = z.strictObject({
  baseRevision: z.uuid().nullable(),
  changes: z.array(z.discriminatedUnion('op', [envSet, envRemove])).min(1).max(128),
}).refine(body => new Set(body.changes.map(change => change.name)).size === body.changes.length,
  { path: ['changes'], message: 'Each variable can be changed only once per update.' })
export const HostedEnvironmentImportSchema = z.strictObject({
  baseRevision: z.uuid().nullable(), kind: envKind.default('secret'), dotenv: z.string().min(1).max(65_536),
})
const envManifest = z.array(z.strictObject({ name: HostedEnvNameSchema, kind: envKind }))
export const HostedEnvironmentRevisionSchema = z.object({
  id: z.uuid(), entries: envManifest, createdAt: z.iso.datetime(), revokedAt: z.iso.datetime().nullable(),
})
export const HostedEnvironmentSchema = z.object({
  draftRevision: z.uuid().nullable(), latestRevoked: z.boolean(), activeRevision: z.uuid().nullable(), activeReleaseId: z.uuid().nullable(),
  canManage: z.boolean().optional(),
  entries: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ name: HostedEnvNameSchema, kind: z.literal('variable'), value: envValue }),
    z.strictObject({ name: HostedEnvNameSchema, kind: z.literal('secret') }),
  ])),
})
export type HostedEnvironment = z.infer<typeof HostedEnvironmentSchema>
export type HostedEnvironmentPatch = z.infer<typeof HostedEnvironmentPatchSchema>
export const HostedEnvironmentRevisionsSchema = z.object({
  revisions: z.array(HostedEnvironmentRevisionSchema), nextCursor: z.uuid().nullable(),
})
export const HostedEnvironmentRotationSchema = z.strictObject({ keepRevision: z.uuid() })
export const HostedEnvironmentRotationResultSchema = z.object({ revoked: z.number().int().nonnegative() })

export type CreateHostedService = z.infer<typeof CreateHostedServiceSchema>
export type HostedService = z.infer<typeof HostedServiceSchema>
export type HostedDomain = z.infer<typeof HostedDomainSchema>
export type HostingConnector = z.infer<typeof HostingConnectorSchema>

export const CatalogAppIdSchema = z.string().min(1).max(48).regex(label)
export const CatalogAdminUsernameSchema = z.string().trim()
  .min(1, 'Enter an initial admin username.')
  .max(64, 'Use 64 characters or fewer for the admin username.')
  .regex(/^[A-Za-z0-9._+-][A-Za-z0-9._@+-]*$/, 'Use letters, numbers, and ., _, -, +, or @ without spaces.')
export const HostedCatalogAppSchema = z.object({
  id: CatalogAppIdSchema,
  name: z.string(),
  description: z.string(),
  version: z.string(),
  access: z.enum(['https', 'private']),
  port: HostedAppPortSchema,
  enabled: z.boolean(),
  requiredVcpu: z.number().int().positive().optional(),
  requiredMemoryMib: z.number().int().positive().optional(),
  templateBounds: HostedRuntimeTemplateBoundsSchema.optional(),
  defaultAdminUsername: CatalogAdminUsernameSchema.optional(),
  usernameVariable: HostedEnvNameSchema.optional(),
})
export const HostedCatalogSchema = z.array(HostedCatalogAppSchema)
export const DeployCatalogAppSchema = z.strictObject({
  projectId: ProjectIdSchema,
  name: HostedNameSchema,
  volumeId: VolumeNameSchema.optional().describe('Omit to use temporary storage on the runtime machine.'),
  cpu: HostedCpuMilliSchema.optional(),
  memory: HostedMemoryMibSchema.optional(),
  rootfsSize: RootfsSizeSchema.optional(),
  requestId: z.uuid(),
  adminUsername: CatalogAdminUsernameSchema.optional().describe('Initial administrator username for apps that configure one.'),
  adminPassword: z.string().min(16).max(128).regex(/^[\x20-\x7e]+$/)
    .refine(value => value.trim() === value, 'Use a password without leading or trailing spaces.'),
  modelProvider: z.enum(['openai', 'anthropic', 'openrouter', 'gemini']).optional()
    .describe('Required for OpenClaw: the provider whose API key starts the gateway.'),
  providerApiKey: z.string().min(8).max(4096).regex(/^[\x21-\x7e]+$/).optional()
    .describe('Required for OpenClaw. Stored as an encrypted hosted environment secret.'),
})
export const CatalogDeploymentSchema = z.object({ service: HostedServiceSchema, release: HostedReleaseSchema })
export type DeployCatalogApp = z.infer<typeof DeployCatalogAppSchema>

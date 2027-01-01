import { stripTrailingSlashes } from '../text-normalize.js'
import { createHmac, createSign, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { GitHubBranchSchema, GitHubRepositorySchema, HostedPublicGitHubRepoSchema, type HostedPublicGitHubRepo } from '@corevelos/contract'
import { AppError } from '../errors.js'

const installationAccountSchema = z.object({
  login: z.string().min(1),
  type: z.enum(['User', 'Organization']),
  avatar_url: z.url().nullable().optional(),
})

const installationResponseSchema = z.object({
  id: z.number().int().positive(),
  account: installationAccountSchema,
  suspended_at: z.string().nullable().optional(),
})

const userInstallationsResponseSchema = z.object({
  installations: z.array(z.object({ id: z.number().int().positive() })),
})

const oauthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
})

const installationTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
})

const rawRepoSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  full_name: z.string().min(1),
  private: z.boolean(),
  default_branch: z.string().min(1),
  pushed_at: z.string().nullable().optional(),
  owner: z.object({ login: z.string().min(1) }),
})

const installationReposResponseSchema = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(rawRepoSchema),
})

const rawBranchListSchema = z.array(z.object({
  name: z.string().min(1),
  commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
  protected: z.boolean().optional(),
}))

const singleBranchSchema = z.object({
  name: z.string().min(1),
  commit: z.object({
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    commit: z.object({
      message: z.string().optional(),
      author: z.object({ name: z.string().optional() }).optional(),
    }).optional(),
  }),
})

const commitStatusResponseSchema = z.object({
  id: z.number().int().positive(),
  state: z.string(),
})

const deploymentResponseSchema = z.object({
  id: z.number().int().positive(),
})

const deploymentStatusResponseSchema = z.object({
  id: z.number().int().positive(),
  state: z.string(),
})

const issueCommentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().optional(),
})

const issueCommentListSchema = z.array(issueCommentSchema)

const checkRunSchema = z.object({
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  app: z.object({ slug: z.string().optional() }).nullable().optional(),
})

const checkRunsResponseSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(checkRunSchema),
})

const commitStatusSchema = z.object({
  context: z.string().min(1),
  state: z.string().min(1),
})

const commitStatusesResponseSchema = z.array(commitStatusSchema)

const pullRequestFileSchema = z.object({
  filename: z.string().min(1).max(4096),
  previous_filename: z.string().max(4096).nullable().optional(),
})

const pullRequestFilesResponseSchema = z.array(pullRequestFileSchema)

export interface GitHubCommitChecks {
  checkRuns: Array<{ name: string; status: string; conclusion: string | null; appSlug: string | null }>
  commitStatuses: Array<{ context: string; state: string }>
  /** True when GitHub reported more checks/statuses than could be listed. */
  incomplete: boolean
}

export interface GitHubPullRequestFile {
  filename: string
  previous_filename?: string | null
}

export interface GitHubAppConfig {
  appId: string
  slug: string
  clientId: string
  clientSecret: string
  privateKeyPem: string
  webhookSecret: string
  redirectUri: string
  apiBase?: string
  oauthBase?: string
  fetchImpl?: typeof fetch
}

const sourceFileLimit = 32 * 1024
const sourceFileSchema = z.object({
  type: z.literal('file'),
  encoding: z.literal('base64'),
  size: z.number().int().min(0).max(sourceFileLimit),
  content: z.string(),
})

export async function readGitHubSourceFile(repository: string, path: string, ref: string, options: {
  signal: AbortSignal
  token?: string
  apiBase?: string
  fetchImpl?: typeof fetch
}): Promise<string | undefined> {
  const segments = (repository + '/contents/' + path).split('/').map(encodeURIComponent).join('/')
  const url = (options.apiBase ?? 'https://api.github.com') + '/repos/' + segments + '?ref=' + encodeURIComponent(ref)
  const unavailable = () => new AppError(502, 'upstream_error', 'Could not inspect the source files on GitHub.')
  const response = await (options.fetchImpl ?? fetch)(url, {
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'corevelos',
      ...(options.token ? { authorization: 'Bearer ' + options.token } : {}),
    },
    redirect: 'error',
    signal: options.signal,
  }).catch(() => { throw unavailable() })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 404) return undefined
    throw unavailable()
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > sourceFileLimit * 2) throw unavailable()
      chunks.push(Buffer.from(value))
    }
    const data = sourceFileSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (!data.success) throw unavailable()
    const file = Buffer.from(data.data.content, 'base64')
    if (file.byteLength !== data.data.size) throw unavailable()
    return new TextDecoder('utf-8', { fatal: true }).decode(file)
  } catch {
    throw unavailable()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export interface SourceDirectoryEntry {
  name: string
  type: 'file' | 'dir' | 'symlink' | 'submodule'
}

const sourceDirectorySchema = z.array(z.object({
  name: z.string().min(1).max(255),
  type: z.enum(['file', 'dir', 'symlink', 'submodule']),
})).max(1000)
const sourceDirectoryLimit = 512 * 1024

/**
 * Lists one directory of a repository (names and types only) so detection can
 * learn about lockfiles and layout without downloading large files. Returns
 * `undefined` when the directory does not exist at that ref.
 */
export async function listGitHubSourceDirectory(repository: string, path: string, ref: string, options: {
  signal: AbortSignal
  token?: string
  apiBase?: string
  fetchImpl?: typeof fetch
}): Promise<SourceDirectoryEntry[] | undefined> {
  const segments = (repository + '/contents' + (path ? '/' + path : '')).split('/').map(encodeURIComponent).join('/')
  const url = (options.apiBase ?? 'https://api.github.com') + '/repos/' + segments + '?ref=' + encodeURIComponent(ref)
  const unavailable = () => new AppError(502, 'upstream_error', 'Could not inspect the source files on GitHub.')
  const response = await (options.fetchImpl ?? fetch)(url, {
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'corevelos',
      ...(options.token ? { authorization: 'Bearer ' + options.token } : {}),
    },
    redirect: 'error',
    signal: options.signal,
  }).catch(() => { throw unavailable() })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 404) return undefined
    throw unavailable()
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > sourceDirectoryLimit) throw unavailable()
      chunks.push(Buffer.from(value))
    }
    const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    // A file path answers with an object, not a listing.
    if (!Array.isArray(raw)) return undefined
    const data = sourceDirectorySchema.safeParse(raw)
    if (!data.success) throw unavailable()
    return data.data.map(({ name, type }) => ({ name, type }))
  } catch {
    throw unavailable()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

const publicRepoMetadataLimit = 128 * 1024
const publicRepoMetadataSchema = z.object({
  full_name: z.string().min(1),
  default_branch: z.string().min(1),
  private: z.boolean(),
})

/**
 * Fetches minimal metadata for a public GitHub repository so callers can use
 * its true default branch (e.g. `master` vs `main`) and surface a clear 404
 * when a repository is missing or private.
 */
export async function readPublicGitHubRepository(repository: string, options: {
  signal: AbortSignal
  apiBase?: string
  fetchImpl?: typeof fetch
}): Promise<HostedPublicGitHubRepo> {
  const segments = repository.split('/').map(encodeURIComponent).join('/')
  const url = (options.apiBase ?? 'https://api.github.com') + '/repos/' + segments
  const unavailable = () => new AppError(502, 'upstream_error', 'Could not inspect the repository on GitHub.')
  const response = await (options.fetchImpl ?? fetch)(url, {
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'corevelos',
    },
    redirect: 'error',
    signal: options.signal,
  }).catch(() => { throw unavailable() })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 404) {
      throw new AppError(404, 'not_found', 'Public GitHub repository was not found. If it is private, connect GitHub to import it.')
    }
    throw unavailable()
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > publicRepoMetadataLimit) throw unavailable()
      chunks.push(Buffer.from(value))
    }
    const raw = publicRepoMetadataSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (!raw.success || raw.data.private) {
      throw new AppError(404, 'not_found', 'Public GitHub repository was not found. If it is private, connect GitHub to import it.')
    }
    const parsed = HostedPublicGitHubRepoSchema.safeParse({
      repository: raw.data.full_name,
      defaultBranch: raw.data.default_branch,
    })
    if (!parsed.success) throw unavailable()
    return parsed.data
  } catch (error) {
    if (error instanceof AppError) throw error
    throw unavailable()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export class GitHubAppClient {
  private readonly apiBase: string
  private readonly oauthBase: string
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: GitHubAppConfig) {
    this.apiBase = stripTrailingSlashes(options.apiBase ?? 'https://api.github.com')
    this.oauthBase = stripTrailingSlashes(options.oauthBase ?? 'https://github.com')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  installUrl(state: string): string {
    return `${this.oauthBase}/apps/${encodeURIComponent(this.options.slug)}/installations/new?state=${encodeURIComponent(state)}`
  }

  readSourceFile(repository: string, path: string, ref: string, token: string, signal: AbortSignal) {
    return readGitHubSourceFile(repository, path, ref, { apiBase: this.apiBase, fetchImpl: this.fetchImpl, token, signal })
  }

  listSourceDirectory(repository: string, path: string, ref: string, token: string, signal: AbortSignal) {
    return listGitHubSourceDirectory(repository, path, ref, { apiBase: this.apiBase, fetchImpl: this.fetchImpl, token, signal })
  }

  createAppJwt(nowSeconds = Math.floor(Date.now() / 1000)): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
      iss: this.options.appId,
    })).toString('base64url')
    const signingInput = `${header}.${payload}`
    const signer = createSign('RSA-SHA256')
    signer.update(signingInput)
    const signature = signer.sign(this.options.privateKeyPem, 'base64url')
    return `${signingInput}.${signature}`
  }

  private async request<T>(base: string, path: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${base}${path}`, {
      ...init,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'corevelos',
        ...(init.headers ?? {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!response) {
      throw new AppError(502, 'upstream_error', 'GitHub did not respond in time. Try again shortly.')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 404) {
        throw new AppError(404, 'not_found', 'GitHub installation or repository was not found.')
      }
      if (response.status === 401 || response.status === 403) {
        throw new AppError(403, 'forbidden', 'GitHub denied access to this installation or repository.')
      }
      throw new AppError(502, 'upstream_error', `GitHub returned HTTP ${response.status}.`)
    }
    const parsed = schema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) {
      throw new AppError(502, 'upstream_error', 'GitHub returned an unexpected response.')
    }
    return parsed.data
  }

  async exchangeUserCode(code: string): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
      code,
      redirect_uri: this.options.redirectUri,
    })
    const result = await this.request(this.oauthBase, '/login/oauth/access_token', oauthTokenResponseSchema, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body,
    })
    return result.access_token
  }

  async userHasInstallation(userToken: string, installationId: number): Promise<boolean> {
    for (let page = 1; page <= 10; page += 1) {
      const result = await this.request(
        this.apiBase,
        `/user/installations?per_page=100&page=${page}`,
        userInstallationsResponseSchema,
        { headers: { authorization: `Bearer ${userToken}` } },
      )
      if (result.installations.some(item => item.id === installationId)) return true
      if (result.installations.length < 100) return false
    }
    return false
  }

  async getInstallation(installationId: number) {
    const result = await this.request(
      this.apiBase,
      `/app/installations/${installationId}`,
      installationResponseSchema,
      { headers: { authorization: `Bearer ${this.createAppJwt()}` } },
    )
    return {
      installationId: result.id,
      accountLogin: result.account.login,
      accountType: result.account.type,
      avatarUrl: result.account.avatar_url ?? null,
      suspendedAt: result.suspended_at ?? null,
    }
  }

  async createInstallationToken(installationId: number, repositories?: string[], permissions?: { contents: 'read' }) {
    const result = await this.request(
      this.apiBase,
      `/app/installations/${installationId}/access_tokens`,
      installationTokenSchema,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.createAppJwt()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...(repositories?.length ? { repositories } : {}), ...(permissions ? { permissions } : {}) }),
      },
    )
    return result
  }

  async listInstallationRepositories(installationId: number, page = 1, query?: string) {
    const { token } = await this.createInstallationToken(installationId)
    const normalizedQuery = query?.trim().toLowerCase() ?? ''
    if (!normalizedQuery) {
      const data = await this.request(
        this.apiBase,
        `/installation/repositories?per_page=50&page=${page}`,
        installationReposResponseSchema,
        { headers: { authorization: `Bearer ${token}` } },
      )
      const repositories = data.repositories
        .map(repo => GitHubRepositorySchema.safeParse({
          id: repo.id,
          fullName: repo.full_name,
          name: repo.name,
          owner: repo.owner.login,
          private: repo.private,
          defaultBranch: repo.default_branch,
          pushedAt: repo.pushed_at ?? null,
        }))
        .filter(parsed => parsed.success)
        .map(parsed => parsed.data)
      return {
        repositories,
        totalCount: data.total_count,
        nextPage: page * 50 < data.total_count ? page + 1 : null,
      }
    }

    const matched: z.infer<typeof GitHubRepositorySchema>[] = []
    let totalCount = 0
    for (let currentPage = 1; currentPage <= 5; currentPage += 1) {
      const data = await this.request(
        this.apiBase,
        `/installation/repositories?per_page=100&page=${currentPage}`,
        installationReposResponseSchema,
        { headers: { authorization: `Bearer ${token}` } },
      )
      totalCount = data.total_count
      for (const repo of data.repositories) {
        if (!repo.full_name.toLowerCase().includes(normalizedQuery)) continue
        const parsed = GitHubRepositorySchema.safeParse({
          id: repo.id,
          fullName: repo.full_name,
          name: repo.name,
          owner: repo.owner.login,
          private: repo.private,
          defaultBranch: repo.default_branch,
          pushedAt: repo.pushed_at ?? null,
        })
        if (parsed.success) matched.push(parsed.data)
      }
      if (currentPage * 100 >= data.total_count) break
    }
    return {
      repositories: matched.slice(0, 50),
      totalCount: matched.length,
      nextPage: null,
    }
  }

  async listBranches(installationId: number, owner: string, repo: string) {
    const { token } = await this.createInstallationToken(installationId, [repo])
    const data = await this.request(
      this.apiBase,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
      rawBranchListSchema,
      { headers: { authorization: `Bearer ${token}` } },
    )
    return data.map(branch => GitHubBranchSchema.parse({
      name: branch.name,
      commitSha: branch.commit.sha,
      protected: branch.protected ?? false,
    }))
  }

  /**
   * Every check run and commit status observed on a commit. Check runs are
   * fetched paginated up to 10 pages (1,000 runs); commit statuses are fetched
   * newest-first and reduced to the latest state per context, the same view
   * GitHub's combined status uses.
   */
  async getCommitChecks(installationId: number, owner: string, repo: string, ref: string): Promise<GitHubCommitChecks> {
    const { token } = await this.createInstallationToken(installationId, [repo])
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    const refPath = encodeURIComponent(ref)
    const headers = { authorization: `Bearer ${token}` }

    const checkRuns: GitHubCommitChecks['checkRuns'] = []
    let totalCheckRuns = 0
    for (let page = 1; page <= 10; page += 1) {
      const data = await this.request(
        this.apiBase,
        `${repoPath}/commits/${refPath}/check-runs?per_page=100&page=${page}&filter=latest`,
        checkRunsResponseSchema,
        { headers },
      )
      totalCheckRuns = data.total_count
      for (const run of data.check_runs) {
        checkRuns.push({
          name: run.name,
          status: run.status,
          conclusion: run.conclusion ?? null,
          appSlug: run.app?.slug ?? null,
        })
      }
      if (checkRuns.length >= totalCheckRuns || data.check_runs.length < 100) break
    }
    let incomplete = checkRuns.length < totalCheckRuns

    const statuses: GitHubCommitChecks['commitStatuses'] = []
    for (let page = 1; page <= 10; page += 1) {
      const data = await this.request(
        this.apiBase,
        `${repoPath}/commits/${refPath}/statuses?per_page=100&page=${page}`,
        commitStatusesResponseSchema,
        { headers },
      )
      for (const status of data) statuses.push(status)
      if (data.length < 100) break
      if (page === 10) incomplete = true
    }
    // The statuses API answers newest-first; the latest row per context is the
    // current state of that CI check.
    const latestByContext = new Map<string, { context: string; state: string }>()
    for (const status of statuses) {
      if (!latestByContext.has(status.context)) latestByContext.set(status.context, status)
    }
    return {
      checkRuns,
      commitStatuses: [...latestByContext.values()],
      incomplete,
    }
  }

  /**
   * Changed files of a pull request, paginated up to GitHub's 3,000-file
   * limit. `complete` is false when more files exist than were listed, so a
   * path filter can fail open instead of silently skipping a deployment.
   */
  async listPullRequestFiles(
    installationId: number,
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<{ files: GitHubPullRequestFile[]; complete: boolean }> {
    const { token } = await this.createInstallationToken(installationId, [repo])
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    const files: GitHubPullRequestFile[] = []
    for (let page = 1; page <= 30; page += 1) {
      const data = await this.request(
        this.apiBase,
        `${repoPath}/pulls/${prNumber}/files?per_page=100&page=${page}`,
        pullRequestFilesResponseSchema,
        { headers: { authorization: `Bearer ${token}` } },
      )
      files.push(...data)
      if (data.length < 100) return { files, complete: true }
      if (page === 30) return { files, complete: false }
    }
    return { files, complete: false }
  }

  async getBranchHead(installationId: number, owner: string, repo: string, branch: string) {
    const { token } = await this.createInstallationToken(installationId, [repo])
    const data = await this.request(
      this.apiBase,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}`,
      singleBranchSchema,
      { headers: { authorization: `Bearer ${token}` } },
    )
    const rawMessage = data.commit.commit?.message?.split('\n')[0]?.trim()
    return {
      branch: data.name,
      commitSha: data.commit.sha,
      commitMessage: rawMessage ? rawMessage.slice(0, 240) : null,
      commitAuthor: data.commit.commit?.author?.name?.slice(0, 120) ?? null,
    }
  }

  async createCommitStatus(
    installationId: number,
    owner: string,
    repo: string,
    sha: string,
    input: { state: 'pending' | 'success' | 'failure' | 'error'; context: string; description?: string; targetUrl?: string },
  ) {
    const { token } = await this.createInstallationToken(installationId, [repo])
    return this.request(
      this.apiBase,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/statuses/${encodeURIComponent(sha)}`,
      commitStatusResponseSchema,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          state: input.state,
          context: input.context.slice(0, 255),
          ...(input.description ? { description: input.description.slice(0, 140) } : {}),
          ...(input.targetUrl ? { target_url: input.targetUrl } : {}),
        }),
      },
    )
  }

  async createDeployment(
    installationId: number,
    owner: string,
    repo: string,
    input: {
      ref: string
      environment: string
      description?: string
      transientEnvironment?: boolean
      productionEnvironment?: boolean
    },
  ) {
    const { token } = await this.createInstallationToken(installationId, [repo])
    return this.request(
      this.apiBase,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments`,
      deploymentResponseSchema,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ref: input.ref,
          environment: input.environment,
          auto_merge: false,
          required_contexts: [],
          ...(input.description ? { description: input.description.slice(0, 140) } : {}),
          ...(input.transientEnvironment !== undefined ? { transient_environment: input.transientEnvironment } : {}),
          ...(input.productionEnvironment !== undefined ? { production_environment: input.productionEnvironment } : {}),
        }),
      },
    )
  }

  async createDeploymentStatus(
    installationId: number,
    owner: string,
    repo: string,
    deploymentId: number,
    input: {
      state: 'queued' | 'in_progress' | 'success' | 'failure' | 'error' | 'inactive'
      environment?: string
      environmentUrl?: string
      logUrl?: string
      description?: string
      autoInactive?: boolean
    },
  ) {
    const { token } = await this.createInstallationToken(installationId, [repo])
    return this.request(
      this.apiBase,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments/${deploymentId}/statuses`,
      deploymentStatusResponseSchema,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          state: input.state,
          ...(input.environment ? { environment: input.environment } : {}),
          ...(input.environmentUrl ? { environment_url: input.environmentUrl } : {}),
          ...(input.logUrl ? { log_url: input.logUrl } : {}),
          ...(input.description ? { description: input.description.slice(0, 140) } : {}),
          ...(input.autoInactive !== undefined ? { auto_inactive: input.autoInactive } : {}),
        }),
      },
    )
  }

  async upsertPullRequestComment(
    installationId: number,
    owner: string,
    repo: string,
    prNumber: number,
    marker: string,
    body: string,
    existingCommentId?: number | null,
  ): Promise<number> {
    const { token } = await this.createInstallationToken(installationId, [repo])
    const payload = `${marker}\n${body}`
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    if (existingCommentId) {
      try {
        const updated = await this.request(
          this.apiBase,
          `${repoPath}/issues/comments/${existingCommentId}`,
          issueCommentSchema,
          {
            method: 'PATCH',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ body: payload }),
          },
        )
        return updated.id
      } catch (error) {
        if (!(error instanceof AppError && error.statusCode === 404)) throw error
      }
    }
    const existingList = await this.request(
      this.apiBase,
      `${repoPath}/issues/${prNumber}/comments?per_page=100`,
      issueCommentListSchema,
      { headers: { authorization: `Bearer ${token}` } },
    ).catch(() => [])
    const matched = existingList.find(comment => comment.body?.includes(marker))
    if (matched) {
      const updated = await this.request(
        this.apiBase,
        `${repoPath}/issues/comments/${matched.id}`,
        issueCommentSchema,
        {
          method: 'PATCH',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ body: payload }),
        },
      )
      return updated.id
    }
    const created = await this.request(
      this.apiBase,
      `${repoPath}/issues/${prNumber}/comments`,
      issueCommentSchema,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body: payload }),
      },
    )
    return created.id
  }

  static verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
    if (!signatureHeader || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader)) return false
    const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
    const a = Buffer.from(expected, 'utf8')
    const b = Buffer.from(signatureHeader.toLowerCase(), 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }
}

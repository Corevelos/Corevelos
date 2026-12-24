import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { generateKeyPairSync, randomBytes } from 'node:crypto'

import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { parseOssConfig } from '../../src/config.js'
import { createOssApp } from '../../src/app.js'
import { runOssBootstrap } from '../../src/bootstrap.js'
import { OSS_LOCAL_SUBJECT_ID } from '../../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './inMemoryRuntime.js'

export const HOSTING_TEST_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

export const TEST_INSTALLATION_ID = 42

export interface FakeCommitCheckRun {
  name: string
  status: 'queued' | 'in_progress' | 'completed'
  conclusion?: string | null
  app?: { slug?: string } | null
}

export interface FakeCommitStatus {
  context: string
  state: 'pending' | 'success' | 'failure' | 'error'
}

export interface FakeBranchHead {
  sha: string
  message?: string
  author?: string
}

export interface FakePullRequestFiles {
  files: Array<{ filename: string; previous_filename?: string }>
}

export interface FakeGitHub {
  /** API base URL passed as HOSTING_GITHUB_API_URL. */
  readonly url: string
  /** Branch heads keyed by `owner/repo#branch`. */
  readonly branchHeads: Map<string, FakeBranchHead>
  /** Pull request file lists keyed by PR number; an Error simulates an upstream failure. */
  readonly prFiles: Map<number, FakePullRequestFiles | Error>
  /** Check-run listings keyed by head commit SHA. */
  readonly checks: Map<string, { total_count?: number; check_runs: FakeCommitCheckRun[] }>
  /** Commit-status listings keyed by head commit SHA (newest first). */
  readonly statuses: Map<string, FakeCommitStatus[]>
  /** Every request line (method + path) observed, for assertions. */
  readonly requests: string[]
  /** Branch lookup paths observed, for asserting ref resolution. */
  readonly branchRequests: string[]
  close(): Promise<void>
}

export async function startFakeGitHub(): Promise<FakeGitHub> {
  const branchHeads = new Map<string, FakeBranchHead>()
  const prFiles = new Map<number, FakePullRequestFiles | Error>()
  const checks = new Map<string, { total_count?: number; check_runs: FakeCommitCheckRun[] }>()
  const statuses = new Map<string, FakeCommitStatus[]>()
  const requests: string[] = []
  const branchRequests: string[] = []
  let nextDeploymentId = 5000

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    requests.push(`${req.method} ${url.pathname}`)
    req.resume()

    // Installation access tokens (GitHub App JWT -> installation token).
    if (req.method === 'POST' && segments[0] === 'app' && segments[1] === 'installations' &&
        segments[2] && segments[3] === 'access_tokens') {
      send(res, 201, { token: 'ghs_fake_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      return
    }
    // Deployments / commit statuses / PR comments written by release sync.
    if (segments[0] === 'repos' && segments[1] && segments[2]) {
      const resource = segments[3]
      if (resource === 'branches' && req.method === 'GET' && segments.length === 5) {
        branchRequests.push(url.pathname)
        const branch = segments[4]!
        const head = branchHeads.get(`${segments[1]}/${segments[2]}#${branch}`)
        if (!head) return send(res, 404, { message: 'Not Found' })
        return send(res, 200, {
          name: branch,
          commit: {
            sha: head.sha,
            commit: {
              message: head.message ?? '',
              author: { name: head.author ?? '' },
            },
          },
        })
      }
      if (resource === 'pulls' && segments[5] === 'files' && req.method === 'GET' && segments[4]) {
        const number = Number(segments[4])
        const entry = prFiles.get(number)
        if (!entry) return send(res, 404, { message: 'Not Found' })
        if (entry instanceof Error) return send(res, 500, { message: 'simulated GitHub failure' })
        return send(res, 200, entry.files)
      }
      if (resource === 'commits' && segments[4] && segments[5] === 'check-runs' && req.method === 'GET') {
        const state = checks.get(segments[4]) ?? { check_runs: [] }
        return send(res, 200, {
          total_count: state.total_count ?? state.check_runs.length,
          check_runs: state.check_runs,
        })
      }
      if (resource === 'commits' && segments[4] && segments[5] === 'statuses' && req.method === 'GET') {
        return send(res, 200, statuses.get(segments[4]) ?? [])
      }
      if (resource === 'statuses' && segments[4] && req.method === 'POST') {
        return send(res, 201, { id: 1, state: 'pending' })
      }
      if (resource === 'deployments' && segments.length === 4 && req.method === 'POST') {
        nextDeploymentId += 1
        return send(res, 201, { id: nextDeploymentId })
      }
      if (resource === 'deployments' && segments[4] && segments[5] === 'statuses' && req.method === 'POST') {
        return send(res, 201, { id: 1, state: 'success' })
      }
      if (resource === 'issues' && segments[4] && segments[5] === 'comments' && req.method === 'GET') {
        return send(res, 200, [])
      }
      if (resource === 'issues' && segments[4] && segments[5] === 'comments' && req.method === 'POST') {
        return send(res, 201, { id: 9001, body: 'ok' })
      }
      if (resource === 'issues' && segments[4] === 'comments' && segments[5] && req.method === 'PATCH') {
        return send(res, 200, { id: Number(segments[5]), body: 'ok' })
      }
    }
    return send(res, 404, { message: 'Not Found' })
  }

  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    branchHeads,
    prFiles,
    checks,
    statuses,
    requests,
    branchRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

export interface CookieEntry {
  value: string
  attrs: string
}

export function parseCookies(header: string | string[] | undefined): Record<string, CookieEntry> {
  const out: Record<string, CookieEntry> = {}
  const headers = Array.isArray(header) ? header : header ? [header] : []
  for (const value of headers) {
    const parts = value.split(';').map(part => part.trim())
    const [pair, ...rest] = parts
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    out[pair.slice(0, eq)] = { value: pair.slice(eq + 1), attrs: rest.join('; ') }
  }
  return out
}

export function cookieHeader(jar: Record<string, CookieEntry>): string {
  return Object.entries(jar).map(([key, entry]) => `${key}=${entry.value}`).join('; ')
}

export interface CiCdHarnessOptions {
  /** Seconds a gated commit waits for checks to appear before treating it as having none. */
  ciGraceSeconds?: string
  /** Extra hosting-related environment overrides. */
  extraEnv?: NodeJS.ProcessEnv
}

export interface CiCdHarness {
  schema: Awaited<ReturnType<typeof createOssSchemaDb>>
  github: FakeGitHub
  env: NodeJS.ProcessEnv
  app: Awaited<ReturnType<typeof createOssApp>>
  /** Independent HostingService over the same DB/env for claim/sweep/recording tests. */
  hosting: HostingService
  apiKeyHeaders: { authorization: string }
  browserHeaders: { cookie: string; 'x-csrf-token': string }
  projectId: string
  driver: InMemorySandboxDriver
  cleanup(): Promise<void>
}

const runnerTemplate = {
  templateID: 'tpl-runner',
  status: 'READY' as const,
  public: true,
  aliases: ['hosted-docker-runtime'],
  createdAt: '2026-12-10T00:00:00Z',
}

const builderTemplate = {
  templateID: 'tpl-builder',
  status: 'READY' as const,
  public: true,
  aliases: ['hosted-builder'],
  createdAt: '2026-12-10T00:00:00Z',
}

function templateDetail(templateID: string, aliases: string[], maxCpu: string, maxMemory: string, disk: string) {
  return {
    templateID,
    status: 'READY',
    public: true,
    aliases,
    createdAt: '2026-12-10T00:00:00Z',
    replicas: [{ status: 'READY', node_ip: '127.0.0.1' }],
    createRequest: {
      annotations: {
        'cube.master.vm.max_cpu': maxCpu,
        'cube.master.vm.max_memory_mb': maxMemory,
        'cube.master.rootfs.writable_layer_size': disk,
      },
      containers: [{ resources: { cpu: '1000m', mem: '2048Mi' } }],
    },
  }
}

/**
 * Boots a real OSS control plane against a fresh migrated PostgreSQL schema
 * and a fake GitHub API. Tests exercise HTTP routes, signed webhooks, the
 * release store and the webhook publisher end to end.
 */
export async function startCiCdHarness(options: CiCdHarnessOptions = {}): Promise<CiCdHarness> {
  const schema = await createOssSchemaDb({ connectionString: HOSTING_TEST_DB_URL })
  const github = await startFakeGitHub()
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [runnerTemplate, builderTemplate])
  cube.templateDetails.set('tpl-runner', templateDetail('tpl-runner', ['hosted-docker-runtime'], '16', '32768', '6Gi'))
  cube.templateDetails.set('tpl-builder', templateDetail('tpl-builder', ['hosted-builder'], '16', '32768', '10Gi'))

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const githubPrivateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: HOSTING_TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
    CUBE_TEMPLATE_ID: 'tpl-runner',
    COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
    HOSTING_ENABLED: 'true',
    HOSTING_DOMAIN: 'hosted.example',
    HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'),
    HOSTING_DNS_MODE: 'wildcard',
    HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_RELEASE_DOCKER_TEMPLATE: 'tpl-runner',
    HOSTING_BUILD_TEMPLATE: 'tpl-builder',
    HOSTING_BUILD_REGISTRY_NAMESPACE: 'registry.example.com/builds',
    HOSTING_BUILD_REGISTRY_USERNAME: 'robot',
    HOSTING_BUILD_REGISTRY_PASSWORD: 'registry-password',
    HOSTING_BUILD_RAILPACK_FRONTEND: `ghcr.io/railwayapp/railpack-frontend@sha256:${'b'.repeat(64)}`,
    HOSTING_ENV_KEY_RING: JSON.stringify([{ id: 'k1', key: randomBytes(32).toString('base64') }]),
    HOSTING_GITHUB_APP_ID: '12345',
    HOSTING_GITHUB_APP_SLUG: 'corevelos-test',
    HOSTING_GITHUB_APP_CLIENT_ID: 'Iv1.test-client',
    HOSTING_GITHUB_APP_CLIENT_SECRET: 'client-secret',
    HOSTING_GITHUB_APP_PRIVATE_KEY: githubPrivateKey,
    HOSTING_GITHUB_WEBHOOK_SECRET: 'webhook-secret-1234567890',
    HOSTING_GITHUB_REDIRECT_URI: 'http://localhost:8787/machines',
    HOSTING_GITHUB_API_URL: github.url,
    HOSTING_CI_WAIT_GRACE_SECONDS: options.ciGraceSeconds ?? '60',
    HOSTING_CI_WAIT_TIMEOUT_SECONDS: '7200',
    ...(options.extraEnv ?? {}),
  }

  const config = parseOssConfig(env)
  const app = await createOssApp({
    config,
    env,
    db: schema.db,
    ownsDb: false,
    driver,
    cubeApi: cube.client,
    logger: false,
  })

  const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
  assert.ok(boot.bootstrapApiKey, 'bootstrap key minted')
  const apiKeyHeaders = { authorization: `Bearer ${boot.bootstrapApiKey}` }

  const setupRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { email: 'admin@hosting.test', password: 'super-secure-admin-password-123' },
  })
  assert.equal(setupRes.statusCode, 201, setupRes.body)
  const cookies = parseCookies(setupRes.headers['set-cookie'])
  const csrf = cookies['cv-csrf']?.value
  assert.ok(csrf, 'local auth setup returns a CSRF cookie')
  const browserHeaders = { cookie: cookieHeader(cookies), 'x-csrf-token': csrf }

  const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
  await schema.db.query(
    `INSERT INTO hosting_github_installations (id, subject_id, installation_id, account_login, account_type, created_by_sub)
     VALUES (gen_random_uuid(), $1, $2, 'acme', 'Organization', $1)`,
    [OSS_LOCAL_SUBJECT_ID, TEST_INSTALLATION_ID],
  )

  const hostingSettings = readHostingEnv(env)
  assert.ok(hostingSettings, 'hosting env parses for harness')
  const hosting = new HostingService(schema.db, app.projects, hostingSettings)

  return {
    schema,
    github,
    env,
    app,
    hosting,
    apiKeyHeaders,
    browserHeaders,
    projectId: project.id,
    driver,
    cleanup: async () => {
      await app.close().catch(() => {})
      await cube.close().catch(() => {})
      await github.close().catch(() => {})
      await schema.drop().catch(() => {})
    },
  }
}

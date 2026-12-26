import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { HostedReleaseSpecSchema } from '@corevelos/contract'

import { AppError } from '@corevelos/control-plane/errors.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { releaseActor } from '@corevelos/control-plane/hosting/releases.js'
import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { buildHostedSource, SourceBuildError } from '@corevelos/control-plane/hosting/sourceBuild.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

/** Records builder uploads and commands, and reports a failed worker on the first progress poll. */
class BuilderDriver extends InMemorySandboxDriver {
  readonly uploads: Array<{ path: string, content: string }> = []
  readonly commands: string[] = []

  override async writeFileBytes(sandboxId: string, path: string, content: Uint8Array) {
    this.uploads.push({ path, content: Buffer.from(content).toString('utf8') })
    return super.writeFileBytes(sandboxId, path, content)
  }

  override async runCommand(sandboxId: string, options: Parameters<InMemorySandboxDriver['runCommand']>[1]) {
    this.commands.push(options.command)
    if (options.command.includes('cat status.json')) {
      return { exitCode: 0, stdout: '{"phase":"failed","reason":"stopped by test"}\nbuild output', stderr: '' }
    }
    return super.runCommand(sandboxId, options)
  }
}

test('source builds upload the environment as a protected tmpfs file and pin previous Railpack packages', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new BuilderDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test', COREVELOS_AUTH_MODE: 'local', DATABASE_URL: TEST_DB_URL, DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl, E2B_API_KEY: 'oss-test-cube-key', PUBLIC_API_URL: 'http://localhost:8787',
    // The builder template is the platform default, so the release actor may launch it.
    CUBE_TEMPLATE_ID: 'tpl-builder', COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({ config, env, db: schema.db, ownsDb: false, driver, cubeApi: cube.client, logger: false })
  const settings = readHostingEnv({
    HOSTING_ENABLED: 'true', HOSTING_DOMAIN: 'hosted.example', HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'), HOSTING_DNS_MODE: 'wildcard', HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_RELEASE_DOCKER_TEMPLATE: 'tpl-runner', HOSTING_BUILD_TEMPLATE: 'tpl-builder',
    HOSTING_BUILD_REGISTRY_NAMESPACE: 'registry.example.com/builds',
    HOSTING_BUILD_REGISTRY_USERNAME: 'robot', HOSTING_BUILD_REGISTRY_PASSWORD: 'registry-password',
    HOSTING_BUILD_RAILPACK_FRONTEND: `ghcr.io/railwayapp/railpack-frontend@sha256:${'b'.repeat(64)}`,
    HOSTING_ENV_KEY_RING: JSON.stringify([{ id: 'k1', key: randomBytes(32).toString('base64') }]),
  })!
  const hosting = new HostingService(schema.db, app.projects, settings)
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const service = await hosting.create(actor, { name: 'source-app', projectId: project.id, mode: 'worker' })
    await hosting.environment.patch(service.id, { baseRevision: null, changes: [
      { op: 'set', name: 'NEXT_PUBLIC_API', kind: 'variable', value: 'https://api.example.test' },
      { op: 'set', name: 'DATABASE_URL', kind: 'secret', value: 'postgres://user:hunter22@db/app' },
    ] })

    // A previously live Railpack release whose resolved versions should be reused.
    const spec = HostedReleaseSpecSchema.parse({ source: { kind: 'github', repository: 'example/app', ref: 'main', builder: 'auto' } })
    const live = await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
    await schema.db.query(`UPDATE hosted_releases SET status='retired',activated_at=now()-interval '1 hour',
        railpack_info=$2::jsonb,built_image=$3::jsonb WHERE id=$1`, [live.id,
      JSON.stringify({ providers: ['node'], packages: [{ name: 'node', version: '22.11.0' }] }),
      JSON.stringify({ image: `registry.example.com/builds/x@sha256:${'a'.repeat(64)}`, commit: 'c'.repeat(40), builder: 'railpack' })])

    const queued = await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
    const release = (await hosting.releases.claim(true))!
    assert.equal(release.id, queued.id)
    assert.ok(release.environment_revision_id)

    await assert.rejects(buildHostedSource(settings, hosting, app.sandboxes, release, releaseActor(release),
      new AbortController().signal, async () => undefined), (error: Error) => error instanceof SourceBuildError && error.message === 'stopped by test')

    const envUpload = driver.uploads.find(upload => upload.path === '/dev/shm/corevelos-build-env/env.json')
    assert.ok(envUpload, 'build environment uploaded under /dev/shm')
    assert.deepEqual(JSON.parse(envUpload.content), [
      { name: 'DATABASE_URL', kind: 'secret', value: 'postgres://user:hunter22@db/app' },
      { name: 'NEXT_PUBLIC_API', kind: 'variable', value: 'https://api.example.test' },
    ])
    const specUpload = driver.uploads.find(upload => upload.path === '/var/lib/corevelos-build/spec.json')!
    const workerSpec = JSON.parse(specUpload.content)
    assert.deepEqual(workerSpec.previous, [{ name: 'node', version: '22.11.0' }])
    assert.equal(workerSpec.cacheRef, `registry.example.com/builds/${service.id.replace('_', '-')}:buildcache`)
    assert.ok(!specUpload.content.includes('hunter22'), 'spec.json never carries environment values')

    const order = (needle: string) => driver.commands.findIndex(command => command.includes(needle))
    assert.ok(order('worker.py prefetch-cache') >= 0, 'cache prefetch phase ran before build')
    assert.ok(order('rm -rf /dev/shm/corevelos-build-registry && test ! -e /dev/shm/corevelos-build-registry') > order('worker.py prefetch-cache'),
      'cache credentials wiped immediately after prefetch')
    assert.ok(order('rm -rf /dev/shm/corevelos-build-registry && test ! -e /dev/shm/corevelos-build-registry') < order('worker.py build'),
      'cache credentials guaranteed gone before untrusted build starts')
    assert.ok(order('mkdir /dev/shm/corevelos-build-env') >= 0, 'tmpfs-checked directory created')
    assert.match(driver.commands[order('mkdir /dev/shm/corevelos-build-env')]!, /stat -f -c %T \/dev\/shm\)" = tmpfs && umask 077/)
    assert.ok(order('chmod 0400 /dev/shm/corevelos-build-env/env.json') >= 0)
    assert.ok(order('chmod 0400 /dev/shm/corevelos-build-env/env.json') < order('worker.py build'), 'env protected before the worker starts')
    assert.ok(driver.commands.some(command => command.includes('tail -c 65536 build.log')))
    assert.ok(!driver.commands.some(command => command.includes('hunter22')), 'values never appear in guest commands')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('source builds fail fast when the builder guest stays unreachable instead of hanging until build deadline', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  class UnreachableBuilderDriver extends InMemorySandboxDriver {
    override async runCommand(sandboxId: string, options: Parameters<InMemorySandboxDriver['runCommand']>[1]) {
      if (options.command.includes('cat status.json')) {
        throw new AppError(503, 'upstream_unavailable', 'builder guest unreachable')
      }
      return super.runCommand(sandboxId, options)
    }
  }
  const driver = new UnreachableBuilderDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test', COREVELOS_AUTH_MODE: 'local', DATABASE_URL: TEST_DB_URL, DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl, E2B_API_KEY: 'oss-test-cube-key', PUBLIC_API_URL: 'http://localhost:8787',
    CUBE_TEMPLATE_ID: 'tpl-builder', COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({ config, env, db: schema.db, ownsDb: false, driver, cubeApi: cube.client, logger: false })
  const settings = readHostingEnv({
    HOSTING_ENABLED: 'true', HOSTING_DOMAIN: 'hosted.example', HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'), HOSTING_DNS_MODE: 'wildcard', HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_RELEASE_DOCKER_TEMPLATE: 'tpl-runner', HOSTING_BUILD_TEMPLATE: 'tpl-builder',
    HOSTING_BUILD_REGISTRY_NAMESPACE: 'registry.example.com/builds',
    HOSTING_BUILD_REGISTRY_USERNAME: 'robot', HOSTING_BUILD_REGISTRY_PASSWORD: 'registry-password',
    HOSTING_BUILD_RAILPACK_FRONTEND: `ghcr.io/railwayapp/railpack-frontend@sha256:${'b'.repeat(64)}`,
    HOSTING_BUILD_CACHE_ENABLED: 'false',
  })!
  const hosting = new HostingService(schema.db, app.projects, settings)
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const service = await hosting.create(actor, { name: 'unreachable-app', projectId: project.id, mode: 'worker' })
    const spec = HostedReleaseSpecSchema.parse({ source: { kind: 'github', repository: 'example/app', ref: 'main', builder: 'railpack' } })
    await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
    const release = (await hosting.releases.claim(true))!

    const started = performance.now()
    await assert.rejects(
      buildHostedSource(settings, hosting, app.sandboxes, release, releaseActor(release),
        new AbortController().signal, async () => undefined, null, 86_400, { unreachableTimeoutMs: 120, pollIntervalMs: 30 }),
      (error: Error) => error instanceof SourceBuildError
        && /unreachable/i.test(error.message)
        && /phase:/.test(error.message)
        && /last error: upstream_unavailable/.test(error.message),
    )
    assert.ok(performance.now() - started < 5_000, 'builder fail-fast should not wait for full 20m build deadline')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('source builds retry transient builder provisioning failures and succeed', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  class FlakyBuilderDriver extends BuilderDriver {
    createAttempts = 0
    override async create(options: Parameters<InMemorySandboxDriver['create']>[0]) {
      this.createAttempts += 1
      if (this.createAttempts <= 2) {
        throw new AppError(
          502,
          'upstream_error',
          `create sandbox from template ${options.template}: 500: CubeMaster returned error code 130545: ` +
            'cubestorcli nvme connect nqn.2026-11.io.cubestor:test: Input/output error: exit status 1',
        )
      }
      return super.create(options)
    }
  }
  const driver = new FlakyBuilderDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test', COREVELOS_AUTH_MODE: 'local', DATABASE_URL: TEST_DB_URL, DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl, E2B_API_KEY: 'oss-test-cube-key', PUBLIC_API_URL: 'http://localhost:8787',
    CUBE_TEMPLATE_ID: 'tpl-builder', COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({ config, env, db: schema.db, ownsDb: false, driver, cubeApi: cube.client, logger: false })
  const settings = readHostingEnv({
    HOSTING_ENABLED: 'true', HOSTING_DOMAIN: 'hosted.example', HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'), HOSTING_DNS_MODE: 'wildcard', HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_RELEASE_DOCKER_TEMPLATE: 'tpl-runner', HOSTING_BUILD_TEMPLATE: 'tpl-builder',
    HOSTING_BUILD_REGISTRY_NAMESPACE: 'registry.example.com/builds',
    HOSTING_BUILD_REGISTRY_USERNAME: 'robot', HOSTING_BUILD_REGISTRY_PASSWORD: 'registry-password',
    HOSTING_BUILD_RAILPACK_FRONTEND: `ghcr.io/railwayapp/railpack-frontend@sha256:${'b'.repeat(64)}`,
    HOSTING_BUILD_CACHE_ENABLED: 'false',
  })!
  const hosting = new HostingService(schema.db, app.projects, settings)
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const service = await hosting.create(actor, { name: 'flaky-builder-app', projectId: project.id, mode: 'worker' })
    const spec = HostedReleaseSpecSchema.parse({ source: { kind: 'github', repository: 'example/app', ref: 'main', builder: 'dockerfile', dockerfile: 'Dockerfile' } })
    await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
    const release = (await hosting.releases.claim(true))!

    await assert.rejects(
      buildHostedSource(settings, hosting, app.sandboxes, release, releaseActor(release),
        new AbortController().signal, async () => undefined, null, 86_400, { unreachableTimeoutMs: 120, pollIntervalMs: 30 }),
      (error: Error) => error instanceof SourceBuildError && error.message.includes('stopped by test'),
    )
    assert.equal(driver.createAttempts, 3, 'two transient failures were retried and the third create succeeded')
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('source builds quiesce escaped processes before staging publish registry credentials', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const commit = 'c'.repeat(40)
  const digest = 'd'.repeat(64)
  class PublishDriver extends InMemorySandboxDriver {
    readonly uploads: Array<{ path: string; content: string }> = []
    readonly commands: string[] = []
    polls = 0

    override async writeFileBytes(sandboxId: string, path: string, content: Uint8Array) {
      this.uploads.push({ path, content: Buffer.from(content).toString('utf8') })
      return super.writeFileBytes(sandboxId, path, content)
    }

    override async runCommand(sandboxId: string, options: Parameters<InMemorySandboxDriver['runCommand']>[1]) {
      this.commands.push(options.command)
      if (options.command.includes('cat status.json')) {
        this.polls += 1
        if (this.polls === 1) {
          return { exitCode: 0, stdout: JSON.stringify({ phase: 'built', commit, builder: 'dockerfile' }) + '\nbuilt log', stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            phase: 'published', commit, builder: 'dockerfile', digest: `sha256:${digest}`,
          }) + '\npublished log',
          stderr: '',
        }
      }
      return super.runCommand(sandboxId, options)
    }
  }
  const driver = new PublishDriver()
  const cube = await startInMemoryCubeDouble(driver)
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test', COREVELOS_AUTH_MODE: 'local', DATABASE_URL: TEST_DB_URL, DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl, E2B_API_KEY: 'oss-test-cube-key', PUBLIC_API_URL: 'http://localhost:8787',
    CUBE_TEMPLATE_ID: 'tpl-builder', COREVELOS_AUTO_SYNC_TEMPLATES: 'false',
  }
  const config = parseOssConfig(env)
  const app = await createOssApp({ config, env, db: schema.db, ownsDb: false, driver, cubeApi: cube.client, logger: false })
  const settings = readHostingEnv({
    HOSTING_ENABLED: 'true', HOSTING_DOMAIN: 'hosted.example', HOSTING_CONNECT_HOST: 'connect.hosted.example',
    HOSTING_EDGE_TOKEN: randomBytes(32).toString('base64url'), HOSTING_DNS_MODE: 'wildcard', HOSTING_RELEASES_ENABLED: 'true',
    HOSTING_RELEASE_DOCKER_TEMPLATE: 'tpl-runner', HOSTING_BUILD_TEMPLATE: 'tpl-builder',
    HOSTING_BUILD_REGISTRY_NAMESPACE: 'registry.example.com/builds',
    HOSTING_BUILD_REGISTRY_USERNAME: 'robot', HOSTING_BUILD_REGISTRY_PASSWORD: 'registry-password',
    HOSTING_BUILD_RAILPACK_FRONTEND: `ghcr.io/railwayapp/railpack-frontend@sha256:${'b'.repeat(64)}`,
    HOSTING_BUILD_CACHE_ENABLED: 'false',
  })!
  const hosting = new HostingService(schema.db, app.projects, settings)
  try {
    await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const service = await hosting.create(actor, { name: 'publish-app', projectId: project.id, mode: 'worker' })
    const spec = HostedReleaseSpecSchema.parse({
      source: { kind: 'github', repository: 'example/app', ref: 'main', builder: 'dockerfile' },
    })
    await hosting.releases.enqueue(actor, service.id, randomUUID(), spec)
    const release = (await hosting.releases.claim(true))!

    const built = await buildHostedSource(settings, hosting, app.sandboxes, release, releaseActor(release),
      new AbortController().signal, async () => undefined, null, 86_400, { pollIntervalMs: 1 })
    assert.ok(built)
    const quiesceAt = driver.commands.findIndex(command => command.includes('worker.py quiesce'))
    const authAt = driver.commands.findIndex(command => command.includes('mkdir /dev/shm/corevelos-build-registry'))
    const publishAt = driver.commands.findIndex(command => command.includes('worker.py publish'))
    assert.ok(quiesceAt >= 0, 'quiesce phase ran')
    assert.ok(authAt > quiesceAt, 'quiesce must finish before registry credential directory is created')
    assert.ok(publishAt > authAt, 'publish starts after credentials are staged')
    assert.ok(driver.uploads.some(upload => upload.path === '/dev/shm/corevelos-build-registry/config.json'))
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

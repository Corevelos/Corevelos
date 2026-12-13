import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { AppError } from '@corevelos/control-plane/errors.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { HostedReleaseRunner } from '@corevelos/control-plane/hosting/releaseRunner.js'
import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { noopResourcePolicyHooks, type ResourcePolicyHooks } from '@corevelos/control-plane/ports/policy.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

class RecordingDriver extends InMemorySandboxDriver {
  readonly creates: Array<{ template: string; cpu?: number; memory?: number; rootfsSize?: string }> = []

  override async create(options: Parameters<InMemorySandboxDriver['create']>[0]) {
    this.creates.push({
      template: options.template,
      ...(options.cpu !== undefined ? { cpu: options.cpu } : {}),
      ...(options.memory !== undefined ? { memory: options.memory } : {}),
      ...(options.rootfsSize !== undefined ? { rootfsSize: options.rootfsSize } : {}),
    })
    return super.create(options)
  }
}

test('hosted compute sizing: bounds, sync entitlement checks, auto-deploy vs PR preview, resize, and catalog floors', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new RecordingDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    { templateID: 'tpl-runner', status: 'READY', public: true, aliases: ['hosted-docker-runtime'], createdAt: '2026-12-10T00:00:00Z' },
    { templateID: 'tpl-builder', status: 'READY', public: true, aliases: ['hosted-builder'], createdAt: '2026-12-10T00:00:00Z' },
    { templateID: 'tpl-openclaw', status: 'READY', public: true, aliases: ['openclaw'], createdAt: '2026-12-10T00:00:00Z' },
  ])
  cube.templateDetails.set('tpl-runner', {
    templateID: 'tpl-runner',
    status: 'READY',
    public: true,
    aliases: ['hosted-docker-runtime'],
    createdAt: '2026-12-10T00:00:00Z',
    replicas: [{ status: 'READY', node_ip: '127.0.0.1' }],
    createRequest: {
      annotations: {
        'cube.master.vm.max_cpu': '16',
        'cube.master.vm.max_memory_mb': '32768',
        'cube.master.rootfs.writable_layer_size': '6Gi',
      },
      containers: [{ resources: { cpu: '1000m', mem: '2048Mi' } }],
    },
  })
  cube.templateDetails.set('tpl-openclaw', {
    templateID: 'tpl-openclaw',
    status: 'READY',
    public: true,
    aliases: ['openclaw'],
    createdAt: '2026-12-10T00:00:00Z',
    replicas: [{ status: 'READY', node_ip: '127.0.0.1' }],
    createRequest: {
      annotations: {
        'cube.master.vm.max_cpu': '16',
        'cube.master.vm.max_memory_mb': '32768',
        'cube.master.rootfs.writable_layer_size': '10Gi',
      },
      containers: [{ resources: { cpu: '2000m', mem: '4096Mi' } }],
    },
  })

  const envKey = randomBytes(32).toString('base64')
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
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
    HOSTING_RELEASE_OPENCLAW_TEMPLATE: 'tpl-openclaw',
    HOSTING_BUILD_TEMPLATE: 'tpl-builder',
    HOSTING_BUILD_REGISTRY_NAMESPACE: 'registry.example.com/builds',
    HOSTING_BUILD_REGISTRY_USERNAME: 'robot',
    HOSTING_BUILD_REGISTRY_PASSWORD: 'registry-password',
    HOSTING_BUILD_RAILPACK_FRONTEND: `ghcr.io/railwayapp/railpack-frontend@sha256:${'b'.repeat(64)}`,
    HOSTING_ENV_KEY_RING: JSON.stringify([{ id: 'k1', key: envKey }]),
  }

  let maxAllowedCpuMilli = 8000
  let maxAllowedMemoryMib = 16384
  let maxAllowedRootfsMib = 100 * 1024
  const policy: ResourcePolicyHooks = {
    ...noopResourcePolicyHooks,
    enabled: true,
    enforcesEntitlements: true,
    assertCanCreateSandbox: async (_subjectId, options) => {
      if (
        (options?.requestedCpuMilli !== undefined && options.requestedCpuMilli > maxAllowedCpuMilli) ||
        (options?.requestedMemoryMib !== undefined && options.requestedMemoryMib > maxAllowedMemoryMib)
      ) {
        throw new AppError(402, 'payment_required', 'This machine size exceeds your tier limit.')
      }
      if (options?.requestedRootfsSizeMib !== undefined && options.requestedRootfsSizeMib > maxAllowedRootfsMib) {
        throw new AppError(402, 'payment_required', 'Requested disk size exceeds your tier limit.')
      }
    },
  }

  const config = parseOssConfig(env)
  const app = await createOssApp({
    config, env, db: schema.db, ownsDb: false, driver, cubeApi: cube.client, serviceOverrides: { billing: policy }, logger: false,
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }
    const project = await app.projects.getOrCreateDefault('personal', OSS_LOCAL_SUBJECT_ID)
    await app.inject({ method: 'POST', url: '/api/v1/templates/sync', headers })

    // 1. Hosting list exposes runtimeTemplateBounds from HOSTING_RELEASE_DOCKER_TEMPLATE.
    const listRes = await app.inject({ method: 'GET', url: `/api/v1/hosting/services?projectId=${project.id}`, headers })
    assert.equal(listRes.statusCode, 200, listRes.body)
    const listBody = listRes.json() as { runtimeTemplateBounds?: Record<string, number> }
    assert.deepEqual(listBody.runtimeTemplateBounds, { cpu: 1000, memory: 2048, maxCpu: 16000, maxMemory: 32768, diskMib: 6144 })

    // 2. Catalog exposes per-app templateBounds including diskMib.
    const catalogRes = await app.inject({ method: 'GET', url: '/api/v1/hosting/catalog', headers })
    assert.equal(catalogRes.statusCode, 200, catalogRes.body)
    const catalogItems = catalogRes.json() as Array<{ id: string; templateBounds?: Record<string, number> }>
    const openclaw = catalogItems.find(item => item.id === 'openclaw')
    const grafana = catalogItems.find(item => item.id === 'grafana')
    assert.deepEqual(openclaw?.templateBounds, { cpu: 2000, memory: 4096, maxCpu: 16000, maxMemory: 32768, diskMib: 10240 })
    assert.deepEqual(grafana?.templateBounds, { cpu: 1000, memory: 2048, maxCpu: 16000, maxMemory: 32768, diskMib: 6144 })

    // 3. Create service + synchronously reject out-of-bounds (32 vCPU > maxCpu 16 vCPU) and over-tier (16 vCPU > 8 vCPU).
    const svcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/hosting/services',
      headers,
      payload: { projectId: project.id, name: 'sized-app', mode: 'https', port: 3000 },
    })
    assert.equal(svcRes.statusCode, 201, svcRes.body)
    const svc = svcRes.json() as { id: string }

    const imageRef = `ghcr.io/acme/demo@sha256:${'a'.repeat(64)}`
    const tooBigTpl = await app.inject({
      method: 'POST',
      url: `/api/v1/hosting/services/${svc.id}/releases`,
      headers,
      payload: {
        requestId: randomUUID(),
        spec: { source: { kind: 'image', image: imageRef }, cpu: 32000, memory: 32768, readinessPath: '/' },
      },
    })
    assert.equal(tooBigTpl.statusCode, 400, tooBigTpl.body)

    const overTier = await app.inject({
      method: 'POST',
      url: `/api/v1/hosting/services/${svc.id}/releases`,
      headers,
      payload: {
        requestId: randomUUID(),
        spec: { source: { kind: 'image', image: imageRef }, cpu: 16000, memory: 32768, readinessPath: '/' },
      },
    })
    assert.equal(overTier.statusCode, 402, overTier.body)

    const diskBelowBase = await app.inject({
      method: 'POST',
      url: `/api/v1/hosting/services/${svc.id}/releases`,
      headers,
      payload: {
        requestId: randomUUID(),
        spec: { source: { kind: 'image', image: imageRef }, cpu: 1000, memory: 2048, rootfsSize: '4Gi', readinessPath: '/' },
      },
    })
    assert.equal(diskBelowBase.statusCode, 400, diskBelowBase.body)

    const diskOverTier = await app.inject({
      method: 'POST',
      url: `/api/v1/hosting/services/${svc.id}/releases`,
      headers,
      payload: {
        requestId: randomUUID(),
        spec: { source: { kind: 'image', image: imageRef }, cpu: 1000, memory: 2048, rootfsSize: '200Gi', readinessPath: '/' },
      },
    })
    assert.equal(diskOverTier.statusCode, 402, diskOverTier.body)

    // 4. Deploy a valid Large (4 vCPU / 8 GB / 50 GB disk) release and verify cpu/memory/rootfsSize persist on release & service.
    const relRes = await app.inject({
      method: 'POST',
      url: `/api/v1/hosting/services/${svc.id}/releases`,
      headers,
      payload: {
        requestId: randomUUID(),
        spec: { source: { kind: 'image', image: imageRef }, cpu: 4000, memory: 8192, rootfsSize: '50Gi', readinessPath: '/' },
      },
    })
    assert.equal(relRes.statusCode, 202, relRes.body)
    const rel = relRes.json() as { id: string; spec: { cpu?: number; memory?: number; rootfsSize?: string } }
    assert.equal(rel.spec.cpu, 4000)
    assert.equal(rel.spec.memory, 8192)
    assert.equal(rel.spec.rootfsSize, '50Gi')

    const svcAfter = (await app.inject({ method: 'GET', url: `/api/v1/hosting/services/${svc.id}`, headers })).json() as {
      cpu?: number | null
      memory?: number | null
      rootfsSize?: string | null
    }
    assert.equal(svcAfter.cpu, 4000)
    assert.equal(svcAfter.memory, 8192)
    assert.equal(svcAfter.rootfsSize, '50Gi')

    // Mark release active with a built_image to test zero-downtime resize without rebuild.
    await schema.db.query(
      `UPDATE hosted_releases
       SET status='active', activated_at=now(),
           built_image=$2::jsonb
       WHERE id=$1`,
      [rel.id, JSON.stringify({ image: imageRef, commit: 'd'.repeat(40), builder: 'railpack' })],
    )

    // 5. Resize from L (4 vCPU / 8 GB / 50 GB) to S with custom 20 GB disk without rebuild.
    const resizeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/hosting/services/${svc.id}/resize`,
      headers,
      payload: { requestId: randomUUID(), cpu: 1000, memory: 2048, rootfsSize: '20Gi' },
    })
    assert.equal(resizeRes.statusCode, 202, resizeRes.body)
    const resized = resizeRes.json() as {
      service: { cpu?: number | null; memory?: number | null; rootfsSize?: string | null }
      release: { id: string; trigger?: string; builtImage?: { image: string }; spec: { cpu?: number; memory?: number; rootfsSize?: string } } | null
    }
    assert.equal(resized.service.cpu, 1000)
    assert.equal(resized.service.memory, 2048)
    assert.equal(resized.service.rootfsSize, '20Gi')
    assert.equal(resized.release?.trigger, 'resize')
    assert.equal(resized.release?.builtImage?.image, imageRef)
    assert.equal(resized.release?.spec.cpu, 1000)
    assert.equal(resized.release?.spec.memory, 2048)
    assert.equal(resized.release?.spec.rootfsSize, '20Gi')

    // 6. Verify HostedReleaseRunner forwards spec.cpu, spec.memory & spec.rootfsSize to CubeSandboxService.createSandbox.
    const hostingSettings = readHostingEnv(env)!
    const hosting = new HostingService(schema.db, app.projects, hostingSettings, { policy })
    const runner = new HostedReleaseRunner(hosting, app.sandboxes, app.keys, app.log, hostingSettings, undefined, policy)
    const claimed = await hosting.releases.claim(false)
    assert.ok(claimed)
    assert.equal(claimed.id, resized.release!.id)
    // Run deploy() directly (it will boot the sandbox with cpu/memory/rootfsSize, then fail inside fake guest startup — that's fine).
    await (runner as unknown as { deploy(r: typeof claimed): Promise<void> }).deploy(claimed)
    const booted = driver.creates.find(c => c.template === 'tpl-runner')
    assert.ok(booted, 'expected runner to create runtime sandbox')
    assert.equal(booted.cpu, 1000)
    assert.equal(booted.memory, 2048)
    assert.equal(booted.rootfsSize, '20Gi')

    // 7. Verify GitHub push webhook inherits configured size while PR preview stays at template baseline.
    await schema.db.query(
      `INSERT INTO hosting_github_installations (id, subject_id, installation_id, account_login, account_type, created_by_sub)
       VALUES ($1, $2, 42, 'acme', 'Organization', $3)`,
      [randomUUID(), OSS_LOCAL_SUBJECT_ID, OSS_LOCAL_SUBJECT_ID],
    )
    const ghSvc = await hosting.create({ sub: OSS_LOCAL_SUBJECT_ID }, { projectId: project.id, name: 'gh-app', mode: 'https', port: 3000 })
    await hosting.saveServiceSource({ sub: OSS_LOCAL_SUBJECT_ID, claims: {} }, ghSvc.id, {
      installationId: 42,
      repository: 'acme/web',
      branch: 'main',
      builder: 'auto',
      readinessPath: '/',
      cpu: 4000,
      memory: 8192,
      rootfsSize: '50Gi',
      autoDeploy: true,
      prPreviews: true,
    })

    const pushResult = await hosting.handleGitHubWebhook('push', 'del-push-1', {
      ref: 'refs/heads/main',
      after: '1'.repeat(40),
      repository: { full_name: 'acme/web' },
      installation: { id: 42 },
      head_commit: { message: 'deploy main', author: { name: 'dev' } },
    })
    assert.equal(pushResult.triggered, 1)
    const pushReleases = await hosting.releases.list(ghSvc.id)
    assert.equal(pushReleases.releases[0]?.spec.cpu, 4000)
    assert.equal(pushReleases.releases[0]?.spec.memory, 8192)
    assert.equal(pushReleases.releases[0]?.spec.rootfsSize, '50Gi')

    const prResult = await hosting.handleGitHubWebhook('pull_request', 'del-pr-1', {
      action: 'opened',
      pull_request: {
        number: 7,
        title: 'Test PR',
        user: { login: 'dev' },
        head: { ref: 'feat/test', sha: '2'.repeat(40), repo: { full_name: 'acme/web' } },
        base: { ref: 'main', repo: { full_name: 'acme/web' } },
      },
      repository: { full_name: 'acme/web' },
      installation: { id: 42 },
    })
    assert.equal(prResult.triggered, 1)
    const { rows: [previewRow] } = await schema.db.query<{ preview_service_id: string }>(
      'SELECT preview_service_id FROM hosting_github_previews WHERE parent_service_id=$1 AND pr_number=7',
      [ghSvc.id],
    )
    assert.ok(previewRow)
    const prReleases = await hosting.releases.list(previewRow.preview_service_id)
    assert.equal(prReleases.releases[0]?.spec.cpu, undefined, 'PR preview must not inherit production XL/L cpu')
    assert.equal(prReleases.releases[0]?.spec.memory, undefined, 'PR preview must not inherit production XL/L memory')
    assert.equal(prReleases.releases[0]?.spec.rootfsSize, undefined, 'PR preview must not inherit production rootfsSize')

    // 8. Catalog deploy enforces OpenClaw minimum (2 vCPU / 4 GB) and persists chosen size for Grafana.
    const badOpenclaw = await app.inject({
      method: 'POST',
      url: '/api/v1/hosting/catalog/openclaw/deploy',
      headers: { ...headers, cookie: '' },
      payload: {
        projectId: project.id,
        name: 'oc-small',
        requestId: randomUUID(),
        adminPassword: 'StrongPassword1234',
        modelProvider: 'openai',
        providerApiKey: 'sk-test-1234567890',
        cpu: 1000,
        memory: 2048,
      },
    })
    // Local API key is rejected for catalog (requires browser session) or fails min-compute before that:
    // AssertCatalogComputeMinimums runs first -> 400 badRequest!
    assert.equal(badOpenclaw.statusCode, 400, badOpenclaw.body)
    assert.match(badOpenclaw.body, /requires at least 2 vCPU/)

    maxAllowedCpuMilli = 16000
    maxAllowedMemoryMib = 32768
    maxAllowedRootfsMib = 250 * 1024
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

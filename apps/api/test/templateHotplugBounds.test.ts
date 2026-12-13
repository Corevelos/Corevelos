import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  templateCpuMilli,
  templateDiskMib,
  templateMaxCpuMilli,
  templateMaxMemoryMib,
  templateMemoryMib,
} from '@corevelos/control-plane/services/sandboxStartAdmission.js'
import { MemoryTemplateStore } from '@corevelos/control-plane/templates/store.js'
import type { CubeApiClient, CubeTemplateSummary } from '@corevelos/control-plane/services/cubeApiClient.js'
import { parseOssConfig } from '../src/config.js'
import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { deriveOssTemplateMetadata, syncOssHostTemplates } from '../src/templatesSync.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

test('template resource parsers extract baseline and v0.9 hotplug ceilings across formats', () => {
  const hotplugRequest = {
    annotations: {
      'cube.master.vm.max_cpu': '16',
      'cube.master.vm.max_memory_mb': '32768',
      'cube.master.rootfs.writable_layer_size': '6Gi',
    },
    containers: [
      {
        resources: {
          cpu: '1000m',
          mem: '2048Mi',
        },
      },
    ],
  }
  assert.equal(templateCpuMilli(hotplugRequest), 1000)
  assert.equal(templateMemoryMib(hotplugRequest), 2048)
  assert.equal(templateMaxCpuMilli(hotplugRequest), 16000)
  assert.equal(templateMaxMemoryMib(hotplugRequest), 32768)
  assert.equal(templateDiskMib(hotplugRequest), 6144)

  const suffixFormats = {
    annotations: {
      'cube.master.vm.max_cpu': '8000m',
      'cube.master.vm.max_memory_mb': '16Gi',
      'cube.master.system_disk_size': '20',
    },
    containers: [
      {
        resources: {
          cpu: '2',
          mem: '4Gi',
        },
      },
    ],
  }
  assert.equal(templateCpuMilli(suffixFormats), 2000)
  assert.equal(templateMemoryMib(suffixFormats), 4096)
  assert.equal(templateMaxCpuMilli(suffixFormats), 8000)
  assert.equal(templateMaxMemoryMib(suffixFormats), 16384)
  assert.equal(templateDiskMib(suffixFormats), 20480)
  assert.equal(
    templateDiskMib({
      volumes: [{ volumeSource: { emptyDir: { sizeLimit: '2560Mi' } } }],
    }),
    2560,
  )
  assert.equal(templateDiskMib({ annotations: { 'cube.master.rootfs.writable_layer_size': '1G' } }), 1024)
  assert.equal(templateDiskMib({ annotations: { 'cube.master.system_disk_size': '0' } }), undefined)
  assert.equal(templateDiskMib(null), undefined)

  const legacyFixed = {
    annotations: {
      'cube.master.components.envd.version': '0.5.11',
    },
    containers: [
      {
        resources: {
          cpu: '2000m',
          mem: '2000Mi',
        },
      },
    ],
  }
  assert.equal(templateCpuMilli(legacyFixed), 2000)
  assert.equal(templateMemoryMib(legacyFixed), 2000)
  assert.equal(templateMaxCpuMilli(legacyFixed), undefined)
  assert.equal(templateMaxMemoryMib(legacyFixed), undefined)

  // Invalid / zero values degrade to undefined rather than returning bad ceilings.
  assert.equal(templateMaxCpuMilli({ annotations: { 'cube.master.vm.max_cpu': '0' } }), undefined)
  assert.equal(templateMaxCpuMilli({ annotations: { 'cube.master.vm.max_cpu': 'bogus' } }), undefined)
  assert.equal(templateMaxMemoryMib({ annotations: { 'cube.master.vm.max_memory_mb': '-128' } }), undefined)
  assert.equal(templateMaxMemoryMib(null), undefined)
})

test('GET /api/v1/templates/:id exposes cpu, memory, maxCpu, and maxMemory from CubeMaster createRequest', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    {
      templateID: 'tpl-hotplug001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-base'],
      createdAt: '2026-12-09T10:00:00Z',
    },
    {
      templateID: 'tpl-legacy001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-legacy'],
      createdAt: '2026-11-24T10:00:00Z',
    },
  ])

  cube.templateDetails.set('tpl-hotplug001', {
    templateID: 'tpl-hotplug001',
    status: 'READY',
    public: true,
    aliases: ['corevelos-base'],
    createdAt: '2026-12-09T10:00:00Z',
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
  cube.templateDetails.set('tpl-legacy001', {
    templateID: 'tpl-legacy001',
    status: 'READY',
    public: true,
    aliases: ['corevelos-legacy'],
    createdAt: '2026-11-24T10:00:00Z',
    replicas: [{ status: 'READY', node_ip: '127.0.0.1' }],
    createRequest: {
      annotations: {},
      containers: [{ resources: { cpu: '2000m', mem: '2000Mi' } }],
    },
  })

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    PUBLIC_API_URL: 'http://localhost:8787',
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

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    assert.ok(boot.bootstrapApiKey)
    const headers = { authorization: `Bearer ${boot.bootstrapApiKey}` }

    // Sync runtime templates into template_registry
    const sync = await app.inject({ method: 'POST', url: '/api/v1/templates/sync', headers })
    assert.equal(sync.statusCode, 200, `sync failed: ${sync.body}`)

    const hotplugRes = await app.inject({ method: 'GET', url: '/api/v1/templates/tpl-hotplug001', headers })
    assert.equal(hotplugRes.statusCode, 200, `hotplug detail failed: ${hotplugRes.body}`)
    const hotplug = hotplugRes.json() as Record<string, unknown>
    assert.equal(hotplug.cpu, 1000)
    assert.equal(hotplug.memory, 2048)
    assert.equal(hotplug.maxCpu, 16000)
    assert.equal(hotplug.maxMemory, 32768)
    assert.equal(hotplug.diskMib, 6144)

    const legacyRes = await app.inject({ method: 'GET', url: '/api/v1/templates/tpl-legacy001', headers })
    assert.equal(legacyRes.statusCode, 200, `legacy detail failed: ${legacyRes.body}`)
    const legacy = legacyRes.json() as Record<string, unknown>
    assert.equal(legacy.cpu, 2000)
    assert.equal(legacy.memory, 2000)
    assert.equal(legacy.maxCpu, undefined)
    assert.equal(legacy.maxMemory, undefined)
  } finally {
    await app.close()
    await cube.close()
    await schema.drop()
  }
})

test('deriveOssTemplateMetadata recognizes codex-cli and desktop-cua templates', () => {
  assert.deepEqual(
    deriveOssTemplateMetadata({
      templateID: 'tpl-codex001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-codex-cli'],
      imageInfo: '127.0.0.1:15000/corevelos-local/codex-cli:v1',
    }),
    { name: 'OpenAI Codex CLI', alias: 'corevelos-codex-cli', isBase: false },
  )
  assert.deepEqual(
    deriveOssTemplateMetadata({
      templateID: 'tpl-desktop001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-desktop-cua'],
      imageInfo: '127.0.0.1:15000/corevelos-local/desktop-cua:v1',
    }),
    { name: 'Linux Desktop (Computer-Use)', alias: 'corevelos-desktop-cua', isBase: false },
  )
  assert.deepEqual(
    deriveOssTemplateMetadata({
      templateID: 'tpl-swebench001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-swe-bench'],
      imageInfo: 'ghcr.io/corevelos/templates/swe-bench:v1',
    }),
    { name: 'SWE-bench / mini-swe-agent', alias: 'corevelos-swe-bench', isBase: false },
  )
  assert.deepEqual(
    deriveOssTemplateMetadata({
      templateID: 'tpl-rlvr001',
      status: 'READY',
      public: true,
      aliases: ['corevelos-rlvr-code'],
      imageInfo: 'ghcr.io/corevelos/templates/rlvr-code:v1',
    }),
    { name: 'RLVR Verifiable Code Judge', alias: 'corevelos-rlvr-code', isBase: false },
  )
})

test('syncOssHostTemplates publishes only the newest canonical build per alias and reconciles legacy duplicates', async () => {
  const hostItems: CubeTemplateSummary[] = [
    {
      templateID: 'tpl-baseold001',
      status: 'READY',
      public: true,
      aliases: [],
      imageInfo: '127.0.0.1:15000/corevelos-local/base:clean@sha256:aaa',
      createdAt: '2026-11-24T21:26:30Z',
    },
    {
      templateID: 'tpl-basenew002',
      status: 'READY',
      public: true,
      aliases: [],
      imageInfo: '127.0.0.1:15000/corevelos-local/base:clean@sha256:bbb',
      createdAt: '2026-12-09T22:25:27Z',
    },
    {
      templateID: 'tpl-dockold001',
      status: 'READY',
      public: true,
      aliases: [],
      imageInfo: '127.0.0.1:15000/corevelos-local/docker:clean@sha256:ccc',
      createdAt: '2026-11-24T21:30:59Z',
    },
    {
      templateID: 'tpl-docknew002',
      status: 'READY',
      public: true,
      aliases: [],
      imageInfo: '127.0.0.1:15000/corevelos-local/docker:clean@sha256:ddd',
      createdAt: '2026-12-09T22:28:02Z',
    },
    {
      templateID: 'tpl-rawcustom1',
      status: 'READY',
      public: true,
      aliases: [],
      createdAt: '2026-12-01T00:00:00Z',
    },
  ]
  const fakeCubeApi = {
    listTemplates: async () => hostItems,
  } as unknown as CubeApiClient

  // 1. Fresh sync: only newest Base & Docker are published; superseded builds stay unpublished.
  const store = new MemoryTemplateStore()
  const first = await syncOssHostTemplates({
    cubeApi: fakeCubeApi,
    templateStore: store,
    configuredDefault: 'base',
  })
  assert.equal(first.defaultTemplateId, 'tpl-basenew002')
  const publishedAfterFresh = (await store.all()).filter((record) => record.published)
  assert.deepEqual(
    publishedAfterFresh.map((record) => [record.templateId, record.name, record.alias]).sort(),
    [
      ['tpl-basenew002', 'Base', 'corevelos-base'],
      ['tpl-docknew002', 'Docker', 'corevelos-docker'],
      ['tpl-rawcustom1', 'tpl-rawcustom1', null],
    ],
  )
  assert.equal((await store.get('tpl-baseold001'))?.published, false)
  assert.equal((await store.get('tpl-dockold001'))?.published, false)

  // 2. Legacy DB reconciliation: pre-existing published unaliased duplicate is unpublished cleanly,
  //    while user-owned private templates are never modified.
  const legacyStore = new MemoryTemplateStore()
  await legacyStore.insert({
    templateId: 'tpl-basenew002',
    source: 'platform',
    ownerSub: '',
    organizationId: null,
    projectId: null,
    createdAt: '2026-12-09T22:25:27Z',
    image: '127.0.0.1:15000/corevelos-local/base:clean@sha256:bbb',
    buildId: '',
    name: 'Base',
    alias: 'corevelos-base',
    published: true,
  })
  await legacyStore.insert({
    templateId: 'tpl-baseold001',
    source: 'platform',
    ownerSub: '',
    organizationId: null,
    projectId: null,
    createdAt: '2026-11-24T21:26:30Z',
    image: '127.0.0.1:15000/corevelos-local/base:clean@sha256:aaa',
    buildId: '',
    name: 'Base',
    alias: null,
    published: true,
  })
  await legacyStore.insert({
    templateId: 'tpl-userowned1',
    source: 'user',
    ownerSub: 'user_local',
    organizationId: null,
    projectId: null,
    createdAt: '2026-12-08T00:00:00Z',
    image: '127.0.0.1:15000/corevelos-local/base:clean@sha256:eee',
    buildId: '',
    name: 'Base',
    alias: null,
    published: false,
  })

  await syncOssHostTemplates({
    cubeApi: fakeCubeApi,
    templateStore: legacyStore,
    configuredDefault: 'base',
  })
  assert.equal((await legacyStore.get('tpl-basenew002'))?.published, true)
  assert.equal((await legacyStore.get('tpl-baseold001'))?.published, false)
  assert.equal((await legacyStore.get('tpl-userowned1'))?.source, 'user')

  // 3. Rebuilding a newer Base promotes it and unpublishes the previous holder without duplicating.
  hostItems.push({
    templateID: 'tpl-basev30003',
    status: 'READY',
    public: true,
    aliases: [],
    imageInfo: '127.0.0.1:15000/corevelos-local/base:clean@sha256:fff',
    createdAt: '2026-12-12T01:00:00Z',
  })
  const promoted = await syncOssHostTemplates({
    cubeApi: fakeCubeApi,
    templateStore: store,
    configuredDefault: 'base',
  })
  assert.equal(promoted.defaultTemplateId, 'tpl-basev30003')
  assert.equal((await store.get('tpl-basev30003'))?.published, true)
  assert.equal((await store.get('tpl-basev30003'))?.alias, 'corevelos-base')
  assert.equal((await store.get('tpl-basenew002'))?.published, false)
  assert.equal((await store.get('tpl-basenew002'))?.alias, null)

  // 4. Explicitly pinning configuredDefault preserves that template and never steals its alias.
  const pinnedStore = new MemoryTemplateStore()
  await syncOssHostTemplates({
    cubeApi: fakeCubeApi,
    templateStore: pinnedStore,
    configuredDefault: 'tpl-baseold001',
  })
  assert.equal((await pinnedStore.get('tpl-baseold001'))?.published, true)
  assert.equal((await pinnedStore.get('tpl-baseold001'))?.alias, 'corevelos-base')
  assert.equal((await pinnedStore.get('tpl-basev30003'))?.published, false)
})

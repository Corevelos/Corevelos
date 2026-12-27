import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AppError } from '@corevelos/control-plane/errors.js'
import { generateSshEd25519KeyPair } from '@corevelos/control-plane/ssh/keys.js'

import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import {
  InMemorySandboxDriver,
  startInMemoryCubeDouble,
  type InMemoryCubeDouble,
  type InMemoryDeleteResponse,
} from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

interface ApiHarness {
  app: Awaited<ReturnType<typeof createOssApp>>
  schema: Awaited<ReturnType<typeof createOssSchemaDb>>
  cube: InMemoryCubeDouble
  driver: InMemorySandboxDriver
  headers: { authorization: string }
}

/** Full OSS API with Postgres-backed ownership/idempotency and an in-memory CubeAPI double. */
async function startHarness(envOverrides: NodeJS.ProcessEnv = {}): Promise<ApiHarness> {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    { templateID: 'tpl-base', status: 'READY', public: true, aliases: ['corevelos-base'] },
  ])
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    CUBE_TEMPLATE_ID: 'tpl-base',
    CUBE_TEMPLATE_CAPTURE_MODE: 'api',
    ...envOverrides,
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
  return { app, schema, cube, driver, headers: { authorization: `Bearer ${boot.bootstrapApiKey}` } }
}

async function closeHarness(h: ApiHarness): Promise<void> {
  await h.app.close()
  await h.cube.close()
  await h.schema.drop()
}

async function createBuildSandbox(h: ApiHarness): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/api/v1/sandboxes',
    headers: h.headers,
    payload: {
      template: 'tpl-base',
      exposure: 'restricted',
      autoPause: false,
      metadata: { 'corevelos.templateBuild': 'true' },
    },
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().sandboxId as string
}

async function captureTemplate(
  h: ApiHarness,
  sandboxId: string,
  idempotencyKey: string,
): Promise<{ templateId: string; buildId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/api/v1/templates/from-sandbox',
    headers: { ...h.headers, 'idempotency-key': idempotencyKey },
    payload: { sandboxId, name: 'Captured image', prepared: true },
  })
  assert.equal(res.statusCode, 202, res.body)
  const body = res.json() as { templateId: string; buildId: string }
  assert.ok(body.templateId.startsWith('tpl-'))
  assert.ok(body.buildId.length > 0)
  return body
}

test('template build status diagnostics and paged log events pass through with filters and legacy fallback', async () => {
  const h = await startHarness()
  try {
    const sandboxId = await createBuildSandbox(h)
    const { templateId, buildId } = await captureTemplate(h, sandboxId, 'b1-capture-0001')

    const diagnostics = {
      cause: 'bash: /app/start.sh: /bin/bash^M: bad interpreter',
      phase: 'SNAPSHOTTING',
      lastCompletedStep: 'distribute',
      failingStep: 'AppSnapshot',
      budgetMs: 30_000,
      errors: ['bash: /app/start.sh: /bin/bash^M: bad interpreter'],
      stderr: ['Traceback /app/server.py:13', 'bash: /app/start.sh: /bin/bash^M: bad interpreter'],
      hint: 'Check the entrypoint shebang, interpreter path and CRLF line endings',
      availability: 'available',
    }
    const events = [
      {
        cursor: 3,
        ts: '2026-12-24T10:00:00Z',
        component: 'CubeMaster',
        phase: 'BUILDING_EXT4',
        level: 'info',
        nodeID: 'node-1',
        message: 'Build submitted',
      },
      {
        cursor: 4,
        ts: '2026-12-24T10:00:05Z',
        component: 'container',
        phase: 'SNAPSHOTTING',
        level: 'error',
        nodeID: 'node-1',
        nodeIP: '192.0.2.1',
        stream: 'stderr',
        message: 'bash: /app/start.sh: /bin/bash^M: bad interpreter',
      },
    ]
    const live = [
      {
        ts: '2026-12-24T10:00:06Z',
        component: 'container',
        phase: 'SNAPSHOTTING',
        level: 'info',
        nodeID: 'node-1',
        stream: 'stdout',
        message: 'live tail line',
      },
    ]
    const lines = [
      '[info] [CubeMaster] [BUILDING_EXT4] node-1 Build submitted',
      '[error] [container] [SNAPSHOTTING] node-1 192.0.2.1 bash: /app/start.sh: /bin/bash^M: bad interpreter',
    ]
    h.cube.builds.set(buildId, {
      templateID: templateId,
      buildID: buildId,
      status: 'error',
      phase: 'SNAPSHOTTING',
      progress: 100,
      message: 'bash: /app/start.sh: /bin/bash^M: bad interpreter',
      diagnostics,
      lines,
      events,
      live,
      nextCursor: 4,
      hasMore: true,
      availability: 'available',
    })

    // `diagnostics` on the status document (CubeSandbox v0.9.1+).
    const statusRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/templates/${templateId}/builds/${buildId}/status`,
      headers: h.headers,
    })
    assert.equal(statusRes.statusCode, 200, statusRes.body)
    const status = statusRes.json()
    assert.equal(status.state, 'failed')
    assert.equal(status.progress, 100)
    assert.equal(status.message, 'bash: /app/start.sh: /bin/bash^M: bad interpreter')
    assert.deepEqual(status.diagnostics, diagnostics)

    // Paginated log page: structured events/live, formatted lines and page
    // metadata, with `since`/filters forwarded upstream as query parameters.
    const logsRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/templates/${templateId}/builds/${buildId}/logs?since=2&limit=2&level=error&component=container&node=node-1`,
      headers: h.headers,
    })
    assert.equal(logsRes.statusCode, 200, logsRes.body)
    const logs = logsRes.json()
    assert.equal(logs.templateId, templateId)
    assert.equal(logs.buildId, buildId)
    assert.equal(logs.status, 'error')
    assert.equal(logs.state, 'failed')
    assert.equal(logs.phase, 'SNAPSHOTTING')
    assert.equal(logs.progress, 100)
    assert.deepEqual(logs.lines, lines)
    assert.deepEqual(logs.events, events)
    assert.deepEqual(logs.live, live)
    assert.equal(logs.nextCursor, 4)
    assert.equal(logs.hasMore, true)
    assert.equal(logs.availability, 'available')
    assert.deepEqual(h.cube.buildLogQueries.at(-1), {
      limit: '2',
      since: '2',
      level: 'error',
      component: 'container',
      node: 'node-1',
    })

    // Initial-page offset is forwarded too, and is accepted with no `since`.
    const offsetRes = await h.app.inject({
      method: 'GET',
      url: `/api/v1/templates/${templateId}/builds/${buildId}/logs?offset=3&limit=1`,
      headers: h.headers,
    })
    assert.equal(offsetRes.statusCode, 200, offsetRes.body)
    assert.deepEqual(h.cube.buildLogQueries.at(-1), { limit: '1', offset: '3' })

    // Invalid pagination and the unsupported SSE tail are rejected locally and
    // never reach CubeAPI.
    const before = h.cube.buildLogQueries.length
    for (const [query, pattern] of [
      ['since=2&offset=1', /mutually exclusive/i],
      ['limit=501', /500|Too big|limit/i],
      ['follow=1', /follow|SSE/i],
    ] as const) {
      const res = await h.app.inject({
        method: 'GET',
        url: `/api/v1/templates/${templateId}/builds/${buildId}/logs?${query}`,
        headers: h.headers,
      })
      assert.equal(res.statusCode, 400, `${query}: ${res.body}`)
      assert.match(res.body, pattern, query)
    }
    assert.equal(h.cube.buildLogQueries.length, before, 'invalid queries must not reach CubeAPI')

    // Backward compatibility: an older runtime sends status without diagnostics
    // and logs with only `{buildID, status, progress, lines}`.
    const legacyLines = ['[building] UNPACKING', '[error] UNPACKING failed']
    h.cube.builds.set(buildId, {
      templateID: templateId,
      buildID: buildId,
      status: 'error',
      progress: 40,
      message: 'UNPACKING failed',
      lines: legacyLines,
      legacyLogs: true,
    })
    const legacyStatus = await h.app.inject({
      method: 'GET',
      url: `/api/v1/templates/${templateId}/builds/${buildId}/status`,
      headers: h.headers,
    })
    assert.equal(legacyStatus.statusCode, 200, legacyStatus.body)
    assert.equal(legacyStatus.json().diagnostics, undefined)

    const legacyLogs = await h.app.inject({
      method: 'GET',
      url: `/api/v1/templates/${templateId}/builds/${buildId}/logs`,
      headers: h.headers,
    })
    assert.equal(legacyLogs.statusCode, 200, legacyLogs.body)
    const legacy = legacyLogs.json()
    assert.deepEqual(legacy.lines, legacyLines)
    assert.equal(legacy.events, undefined)
    assert.equal(legacy.live, undefined)
    assert.equal(legacy.nextCursor, undefined)
    assert.equal(legacy.hasMore, undefined)
    assert.equal(legacy.availability, undefined)
    assert.equal(legacy.phase, undefined)
  } finally {
    await closeHarness(h)
  }
})

interface RejectionScenario {
  label: string
  rejection: (id: string) => InMemoryDeleteResponse
  expectedStatus: number
  expectedMessage: RegExp
  forbiddenMessage?: RegExp
  retryAfter?: string
}

test('snapshot and template deletes map 409 subkinds, 400 and retryable 503 distinctly and retain ownership', async () => {
  const h = await startHarness()
  try {
    const sandboxId = await createBuildSandbox(h)

    // ── Snapshots: each failure must be retryable on the same owned id ──────
    const snapshotScenarios: RejectionScenario[] = [
      {
        label: 'snapshot operation already deleting',
        rejection: (id) => ({ status: 409, code: 409, message: `snapshot ${id} is already deleting` }),
        expectedStatus: 409,
        expectedMessage: /A snapshot operation .* is already in progress/i,
        forbiddenMessage: /copy-on-write base/,
      },
      {
        label: 'snapshot name matches multiple snapshots',
        rejection: () => ({
          status: 409,
          code: 409,
          message: 'snapshot name "prod" is ambiguous; delete by snap- id instead',
        }),
        expectedStatus: 409,
        expectedMessage: /ambiguous — it matches multiple snapshots or both a template alias and a snapshot name/i,
        forbiddenMessage: /copy-on-write base/,
      },
      {
        label: 'snapshot still has an active runtime ref',
        rejection: (id) => ({
          status: 409,
          code: 409,
          message: `template ${id} still has 1 active runtime ref(s)`,
        }),
        expectedStatus: 409,
        expectedMessage: /still the copy-on-write base of a running sandbox/,
      },
      {
        label: 'invalid snapshot deletion request',
        rejection: () => ({
          status: 400,
          code: 400,
          message: 'snapshot id or name is required',
        }),
        expectedStatus: 400,
        expectedMessage: /snapshot id or name is required/,
      },
      {
        label: 'snapshot store temporarily unavailable',
        rejection: () => ({
          status: 503,
          code: 503,
          message: 'snapshot store unavailable',
          retryAfter: 1,
        }),
        expectedStatus: 503,
        expectedMessage: /snapshot store unavailable/,
        retryAfter: '1',
      },
    ]

    for (const scenario of snapshotScenarios) {
      const created = await h.app.inject({
        method: 'POST',
        url: `/api/v1/sandboxes/${sandboxId}/snapshots`,
        headers: h.headers,
        payload: {},
      })
      assert.equal(created.statusCode, 201, created.body)
      const snapshotId = created.json().snapshotId as string
      assert.ok(snapshotId.startsWith('snap-'))

      h.cube.deleteTemplateResponses.set(snapshotId, scenario.rejection(snapshotId))
      const failed = await h.app.inject({
        method: 'DELETE',
        url: `/api/v1/snapshots/${snapshotId}`,
        headers: h.headers,
      })
      assert.equal(failed.statusCode, scenario.expectedStatus, `${scenario.label}: ${failed.body}`)
      const message = failed.json().error.message as string
      assert.match(message, scenario.expectedMessage, scenario.label)
      if (scenario.forbiddenMessage) assert.doesNotMatch(message, scenario.forbiddenMessage, scenario.label)
      if (scenario.retryAfter !== undefined) {
        assert.equal(failed.headers['retry-after'], scenario.retryAfter, scenario.label)
      }

      // Ownership survived the failure: clearing the mock makes the same id deletable.
      h.cube.deleteTemplateResponses.delete(snapshotId)
      const retried = await h.app.inject({
        method: 'DELETE',
        url: `/api/v1/snapshots/${snapshotId}`,
        headers: h.headers,
      })
      assert.equal(retried.statusCode, 200, `${scenario.label} retry: ${retried.body}`)
    }

    // ── Templates ──────────────────────────────────────────────────────────
    const { templateId } = await captureTemplate(h, sandboxId, 'b2-capture-0001')
    const templateScenarios: RejectionScenario[] = [
      {
        label: 'template deletion blocked while a build is active',
        rejection: (id) => ({
          status: 409,
          code: 409,
          message: `template ${id} deletion is blocked while a build job is still active`,
        }),
        expectedStatus: 409,
        expectedMessage: /cannot be deleted while a build or snapshot operation is already in progress/i,
        forbiddenMessage: /copy-on-write base|sandbox is busy with another lifecycle operation/,
      },
      {
        label: 'template alias and snapshot name collide',
        rejection: () => ({
          status: 409,
          code: 409,
          message: '"prod" matches both a template alias and a snapshot name; use a tpl- or snap- id',
        }),
        expectedStatus: 409,
        expectedMessage: /ambiguous — it matches multiple snapshots or both a template alias and a snapshot name/i,
        forbiddenMessage: /copy-on-write base|sandbox is busy with another lifecycle operation/,
      },
      {
        label: 'template still has an active runtime ref',
        rejection: (id) => ({
          status: 409,
          code: 409,
          message: `template ${id} still has 1 active runtime ref(s)`,
        }),
        expectedStatus: 409,
        expectedMessage: /still the copy-on-write base of a running sandbox/,
        forbiddenMessage: /sandbox is busy with another lifecycle operation/,
      },
      {
        label: 'invalid template deletion request',
        rejection: () => ({
          status: 400,
          code: 400,
          message: 'invalid snapshot deletion request',
        }),
        expectedStatus: 400,
        expectedMessage: /invalid snapshot deletion request/,
      },
      {
        label: 'template control plane temporarily unavailable',
        rejection: () => ({
          status: 503,
          code: 503,
          message: 'template store unavailable',
          retryAfter: 2,
        }),
        expectedStatus: 503,
        expectedMessage: /template store unavailable/,
        retryAfter: '2',
      },
    ]

    for (const scenario of templateScenarios) {
      h.cube.deleteTemplateResponses.set(templateId, scenario.rejection(templateId))
      const failed = await h.app.inject({
        method: 'DELETE',
        url: `/api/v1/templates/${templateId}`,
        headers: h.headers,
      })
      assert.equal(failed.statusCode, scenario.expectedStatus, `${scenario.label}: ${failed.body}`)
      const message = failed.json().error.message as string
      assert.match(message, scenario.expectedMessage, scenario.label)
      if (scenario.forbiddenMessage) assert.doesNotMatch(message, scenario.forbiddenMessage, scenario.label)
      if (scenario.retryAfter !== undefined) {
        assert.equal(failed.headers['retry-after'], scenario.retryAfter, scenario.label)
      }
    }

    // Ownership survived every failure above: the same template is still
    // deletable, and only the first clear attempt is needed.
    h.cube.deleteTemplateResponses.delete(templateId)
    const finalDelete = await h.app.inject({
      method: 'DELETE',
      url: `/api/v1/templates/${templateId}`,
      headers: h.headers,
    })
    assert.equal(finalDelete.statusCode, 200, finalDelete.body)
    assert.deepEqual(finalDelete.json(), { status: 'deleted', templateId })
  } finally {
    await closeHarness(h)
  }
})

test('CubeApiClient 409 mapping distinguishes template-path conflicts from sandbox lifecycle conflicts', async () => {
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver)
  try {
    for (const [id, upstream, waitFor] of [
      [
        'snap-busy',
        'snapshot snap-busy is already deleting',
        /CubeAPI refused DELETE \/templates\/snap-busy as a conflict because a snapshot or template operation is already in progress/i,
      ],
      [
        'prod',
        'snapshot name "prod" is ambiguous; delete by snap- id instead',
        /CubeAPI refused DELETE \/templates\/prod as a conflict because the name is ambiguous — it matches multiple snapshots or both a template alias and a snapshot name/i,
      ],
      [
        'tpl-in-use',
        'template tpl-in-use still has 1 active runtime ref(s)',
        /CubeAPI refused DELETE \/templates\/tpl-in-use as a conflict because the template or snapshot is still the copy-on-write base of a running sandbox/i,
      ],
      [
        'tpl-other',
        'alias claim conflict',
        /CubeAPI refused DELETE \/templates\/tpl-other as a conflict: alias claim conflict/i,
      ],
    ] as const) {
      cube.deleteTemplateResponses.set(id, { status: 409, code: 409, message: upstream })
      await assert.rejects(
        () => cube.client.deleteTemplate(id),
        (error: unknown) => {
          assert.ok(error instanceof AppError)
          assert.equal(error.statusCode, 409)
          assert.equal(error.code, 'conflict')
          assert.match(error.message, waitFor, upstream)
          return true
        },
      )
    }

    // A sandbox-path 409 keeps its lifecycle wording (not the template wording).
    const created = await driver.create({
      template: 'tpl-base',
      timeoutMs: 60_000,
      metadata: {},
      autoPause: false,
    })
    driver.sandboxes.get(created.sandboxId)!.info.state = 'paused'
    await assert.rejects(
      () => cube.client.updateSandboxNetwork(created.sandboxId, { allowInternetAccess: false }),
      (error: unknown) => {
        assert.ok(error instanceof AppError)
        assert.equal(error.statusCode, 409)
        assert.match(error.message, /The sandbox is busy with another lifecycle operation/i)
        assert.doesNotMatch(error.message, /copy-on-write base|snapshot or template operation/i)
        return true
      },
    )
  } finally {
    await cube.close()
  }
})

test('template capture scrubs SSH trust state and revokes grants before committing the image', async () => {
  const h = await startHarness({ SSH_ACCESS_ENABLED: 'true', SSH_ACCESS_USERNAME: 'corevelos' })
  try {
    const sandboxId = await createBuildSandbox(h)
    const commands: string[] = []
    const originalRunCommand = h.driver.runCommand.bind(h.driver)
    h.driver.runCommand = async (id, options) => {
      commands.push(options.command)
      return originalRunCommand(id, options)
    }

    const tokenRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-tokens`,
      headers: h.headers,
      payload: { label: 'h1-token', ttlSeconds: 300 },
    })
    assert.equal(tokenRes.statusCode, 201, tokenRes.body)
    const keyRes = await h.app.inject({
      method: 'POST',
      url: `/api/v1/sandboxes/${sandboxId}/ssh-keys`,
      headers: h.headers,
      payload: { label: 'h1-key', publicKey: generateSshEd25519KeyPair('h1-template-key').publicKey },
    })
    assert.equal(keyRes.statusCode, 201, keyRes.body)

    const capture = await captureTemplate(h, sandboxId, 'b1-h1-capture')
    assert.ok(capture.templateId.startsWith('tpl-'))

    const terminateIndex = commands.findIndex((command) => command.includes('corevelos-ssh-terminate'))
    const scrubIndex = commands.findIndex((command) => command.includes('corevelos-ssh-template-scrub'))
    assert.ok(scrubIndex >= 0, 'template scrub command ran before commit')
    assert.ok(terminateIndex >= 0 && terminateIndex < scrubIndex, 'active sessions terminated before scrub')
    const scrub = commands[scrubIndex]!
    for (const fragment of [
      'rm -f /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys',
      '/etc/ssh/.corevelos-hostkey-v1',
      '/etc/ssh/.corevelos-nonroot-user-v1',
      '/etc/sudoers.d/90-corevelos',
      '/etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
      'sshd_config\\.d/99-corevelos-nonroot',
      'ssh-keygen -A',
      'COREVELOS_SSH_TEMPLATE_SCRUBBED=1',
    ]) {
      assert.equal(scrub.includes(fragment), true, `scrub missing: ${fragment}`)
    }

    const rows = await h.schema.db.query<{ id: string; kind: string; revoked_at: string | null }>(
      'SELECT id, kind, revoked_at FROM sandbox_ssh_access WHERE sandbox_id = $1',
      [sandboxId],
    )
    assert.equal(rows.rows.length, 2)
    assert.equal(rows.rows.every((row) => row.revoked_at !== null), true, 'all grants revoked by capture')

    const audits = await h.schema.db.query<{ details: string }>(
      `SELECT details FROM audit_events WHERE resource_id = $1 AND action = 'sandbox.ssh_template.scrub'`,
      [sandboxId],
    )
    assert.equal(audits.rows.length, 1)
    const details = JSON.parse(audits.rows[0]!.details) as { tokensRevoked: number; keysRevoked: number }
    assert.equal(details.tokensRevoked, 1)
    assert.equal(details.keysRevoked, 1)
  } finally {
    await closeHarness(h)
  }
})

test('template capture fails closed when the SSH scrub command fails', async () => {
  const h = await startHarness({ SSH_ACCESS_ENABLED: 'true', SSH_ACCESS_USERNAME: 'corevelos' })
  try {
    const sandboxId = await createBuildSandbox(h)
    const originalRunCommand = h.driver.runCommand.bind(h.driver)
    h.driver.runCommand = async (id, options) =>
      options.command.includes('corevelos-ssh-template-scrub')
        ? { exitCode: 1, stdout: '', stderr: 'simulated scrub failure' }
        : originalRunCommand(id, options)
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/v1/templates/from-sandbox',
      headers: { ...h.headers, 'idempotency-key': 'b1-h1-scrub-failure' },
      payload: { sandboxId, name: 'Should not capture', prepared: true },
    })
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'template_source_invalid')
  } finally {
    await closeHarness(h)
  }
})

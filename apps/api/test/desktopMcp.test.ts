import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import { createOssApp } from '../src/app.js'
import { runOssBootstrap } from '../src/bootstrap.js'
import { parseOssConfig } from '../src/config.js'
import { createOssSchemaDb } from '../src/migrate.js'
import { InMemorySandboxDriver, startInMemoryCubeDouble } from './helpers/inMemoryRuntime.js'

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev'

function parseMcpResponse(body: string, contentType?: string) {
  if (contentType?.includes('text/event-stream')) {
    const line = body
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .pop()
    assert.ok(line, `Expected SSE data line in MCP response: ${body}`)
    return JSON.parse(line.slice(6))
  }
  return JSON.parse(body)
}

test('Built-in MCP desktop_* tools proxy cleanly through signed preview routes and return MCP image blocks', async () => {
  const schema = await createOssSchemaDb({ connectionString: TEST_DB_URL })
  const driver = new InMemorySandboxDriver()
  const cube = await startInMemoryCubeDouble(driver, [
    { templateID: 'tpl-desktop', status: 'READY', public: true, aliases: ['corevelos-desktop-cua'] },
  ])

  // Lightweight HTTP stub mimicking the guest desktop-gateway (:6080)
  const seenRequests: Array<{ method: string; url: string; trafficToken?: string }> = []
  let currentPolicy = 'off'
  const gatewayDouble = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    seenRequests.push({
      method: req.method || 'GET',
      url: req.url || '/',
      trafficToken: typeof req.headers['e2b-traffic-access-token'] === 'string'
        ? req.headers['e2b-traffic-access-token']
        : undefined,
    })

    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (req.url === '/cua/health') {
      return send(200, {
        ok: true,
        mode: 'opensky',
        resolution: { width: 1920, height: 1080 },
        approvalPolicy: currentPolicy,
        services: { xvnc: true, xfce: true, pulseaudio: true, opensky: true },
      })
    }
    if (req.url?.startsWith('/cua/screenshot')) {
      return send(200, {
        width: 1920,
        height: 1080,
        mimeType: 'image/jpeg',
        captureMs: 28,
        sha256: 'abc123',
        capturedAt: '2026-12-17T00:00:00.000Z',
        base64: Buffer.from('fake-jpeg-bytes').toString('base64'),
      })
    }
    if (req.url === '/cua/action' && req.method === 'POST') {
      const parsed = JSON.parse(rawBody || '{}') as Record<string, unknown>
      return send(200, {
        ok: true,
        approved: true,
        approvalStatus: 'not_required',
        durationMs: 14,
        result: { echoedType: parsed.type, x: parsed.x, y: parsed.y },
        ...(parsed.captureAfter
          ? {
              screenshot: {
                width: 1920,
                height: 1080,
                mimeType: 'image/jpeg',
                base64: Buffer.from('after-jpeg').toString('base64'),
              },
            }
          : {}),
      })
    }
    if (req.url?.startsWith('/cua/a11y')) {
      return send(200, {
        resolution: { width: 1920, height: 1080 },
        apps: ['xfce4-panel', 'gnome-calculator'],
        controls: [{ app: 'gnome-calculator', role: 'push button', name: '7', x: 10, y: 20, width: 40, height: 30, cx: 30, cy: 35 }],
      })
    }
    if (req.url === '/cua/opensky/status') {
      return send(200, { running: true, cliAvailable: true, binaryAvailable: true })
    }
    if (req.url === '/cua/policy' && req.method === 'POST') {
      const parsed = JSON.parse(rawBody || '{}') as { approvalPolicy?: string }
      currentPolicy = parsed.approvalPolicy || 'off'
      return send(200, { ok: true, approvalPolicy: currentPolicy })
    }
    if (req.url?.startsWith('/cua/audit')) {
      return send(200, { total: 1, items: [{ seq: 1, action: 'click', ok: true }] })
    }
    send(404, { error: 'not found' })
  })
  gatewayDouble.listen(0, '127.0.0.1')
  await once(gatewayDouble, 'listening')
  const gatewayPort = (gatewayDouble.address() as AddressInfo).port

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    COREVELOS_AUTH_MODE: 'local',
    DATABASE_URL: TEST_DB_URL,
    DATABASE_SCHEMA: schema.schema,
    E2B_API_URL: cube.baseUrl,
    E2B_API_KEY: 'oss-test-cube-key',
    CUBE_TEMPLATE_ID: 'tpl-desktop',
    MCP_ENABLED: 'true',
    PUBLIC_API_URL: 'https://api.example.com',
    PREVIEW_PUBLIC_URL: 'https://preview.example.com',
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
    previewUpstreamResolver: ({ trafficToken }) => ({
      httpBaseUrl: `http://127.0.0.1:${gatewayPort}`,
      ...(trafficToken ? { trafficToken } : {}),
    }),
  })

  try {
    const boot = await runOssBootstrap({ db: schema.db, keys: app.keys, projects: app.projects, config })
    const headers = {
      authorization: `Bearer ${boot.bootstrapApiKey}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    }

    const createdVm = await app.inject({
      method: 'POST',
      url: '/api/v1/sandboxes',
      headers: { authorization: `Bearer ${boot.bootstrapApiKey}` },
      payload: { template: 'corevelos-desktop-cua', exposure: 'restricted' },
    })
    assert.equal(createdVm.statusCode, 201, createdVm.body)
    const sandboxId = createdVm.json().sandboxId as string

    let rpcId = 1
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers,
        payload: {
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: { name, arguments: args },
        },
      })
      assert.equal(res.statusCode, 200, res.body)
      const parsed = parseMcpResponse(res.body, String(res.headers['content-type'] || ''))
      assert.equal(parsed.result?.isError, undefined, JSON.stringify(parsed))
      return parsed.result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    }

    // 1. Signed browser preview URL on dedicated preview host with trailing slash
    const urlContent = await callTool('desktop_get_url', { sandboxId, ttlSeconds: 900 })
    const urlData = JSON.parse(urlContent[0]!.text!).data as { url: string; port: number; token: string }
    assert.equal(urlData.port, 6080)
    assert.ok(urlData.url.startsWith(`https://preview.example.com/api/v1/preview/${sandboxId}/6080/?cv_token=`))

    // External non-preview host POST must still be rejected with 421 even though internal MCP bypasses it
    const externalWrongHost = await app.inject({
      method: 'POST',
      url: `/api/v1/preview/${encodeURIComponent(sandboxId)}/6080/cua/action`,
      headers: {
        host: 'api.example.com',
        'x-corevelos-preview-token': urlData.token,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ type: 'click', x: 1, y: 1 }),
    })
    assert.equal(externalWrongHost.statusCode, 421, externalWrongHost.body)

    // 2. Health check proxied through signed preview route (traffic token injected server-side)
    const healthContent = await callTool('desktop_health', { sandboxId })
    const healthData = JSON.parse(healthContent[0]!.text!).data as { ok: boolean; mode: string }
    assert.equal(healthData.ok, true)
    assert.equal(healthData.mode, 'opensky')

    // 3. Screenshot returns native MCP image block + metadata text block
    const shotContent = await callTool('desktop_screenshot', { sandboxId, quality: 80 })
    assert.equal(shotContent.length, 2)
    assert.equal(shotContent[0]!.type, 'image')
    assert.equal(shotContent[0]!.mimeType, 'image/jpeg')
    assert.equal(Buffer.from(shotContent[0]!.data!, 'base64').toString('utf8'), 'fake-jpeg-bytes')
    const shotMeta = JSON.parse(shotContent[1]!.text!).data as { width: number; height: number }
    assert.equal(shotMeta.width, 1920)
    assert.equal(shotMeta.height, 1080)

    // 4. Desktop action with captureAfter returns both image & action result
    const actContent = await callTool('desktop_action', {
      sandboxId,
      type: 'click',
      x: 500,
      y: 300,
      captureAfter: true,
    })
    assert.equal(actContent.length, 2)
    assert.equal(actContent[0]!.type, 'image')
    assert.equal(Buffer.from(actContent[0]!.data!, 'base64').toString('utf8'), 'after-jpeg')

    // 5. AT-SPI2 tree, Opensky status, Safety policy + audit log
    const a11yContent = await callTool('desktop_a11y_tree', { sandboxId })
    assert.ok(JSON.parse(a11yContent[0]!.text!).data.controls.length === 1)

    const openskyContent = await callTool('desktop_opensky', { sandboxId, action: 'status' })
    assert.equal(JSON.parse(openskyContent[0]!.text!).data.running, true)

    const policyContent = await callTool('desktop_safety', {
      sandboxId,
      operation: 'set_policy',
      approvalPolicy: 'risky',
    })
    assert.equal(JSON.parse(policyContent[0]!.text!).data.approvalPolicy, 'risky')

    const auditContent = await callTool('desktop_safety', { sandboxId, operation: 'audit_log' })
    assert.equal(JSON.parse(auditContent[0]!.text!).data.total, 1)

    // Verify server-side traffic token was injected toward upstream gateway on every proxied call
    assert.ok(seenRequests.length >= 6)
    assert.ok(seenRequests.every((r) => Boolean(r.trafficToken)))
  } finally {
    await app.close()
    await new Promise<void>((resolve) => gatewayDouble.close(() => resolve()))
    await cube.close()
    await schema.drop()
  }
})

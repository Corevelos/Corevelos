import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { startCiCdHarness, type CiCdHarness } from './helpers/hostingCiCdHarness.js'

function parseMcpBody(body: string): Record<string, any> {
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  const dataLines = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  assert.ok(dataLines.length > 0, `Expected JSON or SSE data in MCP response: ${body}`)
  return JSON.parse(dataLines[dataLines.length - 1]!)
}

test('OSS /mcp exposes CI/CD source settings, deploy-hook lifecycle and trigger with session permissions', async () => {
  const h: CiCdHarness = await startCiCdHarness()
  try {
    let nextId = 1
    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await h.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          ...h.apiKeyHeaders,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) },
      })
      assert.equal(res.statusCode, 200, `${method} failed: ${res.body}`)
      return parseMcpBody(res.body) as Record<string, any>
    }
    const rawCall = async (name: string, args: Record<string, unknown>) =>
      (await rpc('tools/call', { name, arguments: args })) as {
        result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { data: unknown } }
        error?: unknown
      }
    const callTool = async <T = Record<string, any>>(name: string, args: Record<string, unknown>) => {
      const res = await rawCall(name, args)
      assert.equal(res.result?.isError, undefined, `${name} failed: ${JSON.stringify(res)}`)
      const text = res.result?.content[0]?.text ?? '{}'
      const envelope = JSON.parse(text) as { data: T }
      return envelope.data
    }
    const callToolExpectError = async (name: string, args: Record<string, unknown>) => {
      const res = await rawCall(name, args)
      assert.ok(res.result?.isError === true || res.error, `${name} should fail: ${JSON.stringify(res)}`)
      return res
    }

    // 1. Discovery includes the new deploy-hook tools.
    const listed = await rpc('tools/list')
    const names = new Set((listed.result.tools as Array<{ name: string }>).map((tool) => tool.name))
    for (const required of [
      'get_hosted_deploy_hook',
      'rotate_hosted_deploy_hook',
      'delete_hosted_deploy_hook',
      'trigger_hosted_deploy_hook',
    ]) {
      assert.ok(names.has(required), `missing MCP tool ${required}`)
    }

    // 2. Source settings through MCP, including preservation when omitted.
    const createRes = await h.app.inject({
      method: 'POST',
      url: '/api/v1/hosting/services',
      headers: h.apiKeyHeaders,
      payload: { projectId: h.projectId, name: 'mcp-hooks', mode: 'https', port: 3000 },
    })
    assert.equal(createRes.statusCode, 201, createRes.body)
    const serviceId = (createRes.json() as { id: string }).id

    const saved = await callTool<Record<string, any>>('set_hosted_service_source', {
      serviceId,
      source: {
        installationId: 42,
        repository: 'acme/web',
        branch: 'main',
        builder: 'auto',
        readinessPath: '/health',
        autoDeploy: true,
        prPreviews: true,
        waitForCi: true,
        cancelInProgress: true,
        buildPaths: ['apps/web/**'],
        ignoredPaths: ['docs/**'],
      },
    })
    assert.equal(saved.waitForCi, true)
    assert.equal(saved.cancelInProgress, true)
    assert.deepEqual(saved.buildPaths, ['apps/web/**'])
    assert.deepEqual(saved.ignoredPaths, ['docs/**'])

    const preserved = await callTool<Record<string, any>>('set_hosted_service_source', {
      serviceId,
      source: {
        installationId: 42,
        repository: 'acme/web',
        branch: 'main',
        builder: 'auto',
        readinessPath: '/health',
        autoDeploy: true,
        prPreviews: true,
      },
    })
    assert.equal(preserved.waitForCi, true)
    assert.equal(preserved.cancelInProgress, true)
    assert.deepEqual(preserved.buildPaths, ['apps/web/**'])
    assert.deepEqual(preserved.ignoredPaths, ['docs/**'])

    await callToolExpectError('set_hosted_service_source', {
      serviceId,
      source: {
        installationId: 42,
        repository: 'acme/web',
        branch: 'main',
        autoDeploy: true,
        prPreviews: true,
        buildPaths: ['/absolute/**'],
      },
    })

    // 3. API keys cannot rotate a deploy hook, even through MCP.
    const apiKeyRotate = await callToolExpectError('rotate_hosted_deploy_hook', { serviceId })
    assert.match(JSON.stringify(apiKeyRotate), /403|forbidden|session/i)

    // 4. Interactive session rotation (REST) returns the one-time URL; MCP status never exposes it.
    //    The /mcp endpoint is bearer-only, so OSS API-key MCP cannot mint the secret.
    const rotateRes = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/hosting/services/${serviceId}/deploy-hook`,
      headers: h.browserHeaders,
    })
    assert.equal(rotateRes.statusCode, 200, rotateRes.body)
    const rotated = rotateRes.json() as Record<string, any>
    assert.equal(rotated.serviceId, serviceId)
    assert.match(rotated.url, /\/api\/v1\/hosting\/deploy-hooks\/[A-Za-z0-9_-]{43}$/)
    const status = await callTool<{ hook: Record<string, any> }>('get_hosted_deploy_hook', { serviceId })
    assert.equal(status.hook.serviceId, serviceId)
    assert.equal('url' in status.hook, false)

    // 5. Triggering with the full URL resolves the token against this API and deploys the branch head.
    h.github.branchHeads.set('acme/web#main', { sha: 'd'.repeat(40), message: 'MCP hook deploy', author: 'MCP Dev' })
    const requestId = randomUUID()
    const triggered = await callTool<{ serviceId: string; releaseId: string; status: string }>(
      'trigger_hosted_deploy_hook',
      { deployHook: rotated.url, requestId },
    )
    assert.equal(triggered.serviceId, serviceId)
    assert.equal(triggered.status, 'queued')
    const retried = await callTool<{ serviceId: string; releaseId: string; status: string }>(
      'trigger_hosted_deploy_hook',
      { deployHook: rotated.url, requestId },
    )
    assert.equal(retried.releaseId, triggered.releaseId, 'same requestId reuses the release')
    const { rows: [hookRelease] } = await h.schema.db.query<{
      trigger_kind: string; actor_sub: string; spec: { source: { ref: string } }
    }>('SELECT trigger_kind, actor_sub, spec FROM hosted_releases WHERE id=$1', [triggered.releaseId])
    assert.equal(hookRelease?.trigger_kind, 'deploy_hook')
    assert.equal(hookRelease?.actor_sub, OSS_LOCAL_SUBJECT_ID)
    assert.equal(hookRelease?.spec.source.ref, 'd'.repeat(40))

    // 6. deploy_hosted_service accepts the new CI/CD options and persists them on the source.
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='failed', updated_at=now() WHERE service_id=$1 AND status IN ('queued','deploying')`,
      [serviceId],
    )
    h.github.branchHeads.set('acme/web#feature', {
      sha: 'e'.repeat(40),
      message: 'Feature branch',
      author: 'Feature Dev',
    })
    const deployed = await callTool<{ id: string; status: string }>('deploy_hosted_service', {
      serviceId,
      requestId: randomUUID(),
      spec: {
        source: {
          kind: 'github',
          installationId: 42,
          repository: 'acme/web',
          ref: 'feature',
          builder: 'auto',
        },
        readinessPath: '/health',
      },
      autoDeploy: true,
      prPreviews: true,
      waitForCi: false,
      cancelInProgress: true,
      buildPaths: ['services/**'],
      ignoredPaths: ['**/*.md'],
    })
    assert.equal(deployed.status, 'queued')
    const serviceAfter = await h.app.inject({
      method: 'GET',
      url: `/api/v1/hosting/services/${serviceId}`,
      headers: h.apiKeyHeaders,
    })
    assert.equal(serviceAfter.statusCode, 200, serviceAfter.body)
    const savedSource = (serviceAfter.json() as { sourceConfig: Record<string, any> }).sourceConfig
    assert.equal(savedSource.waitForCi, false)
    assert.equal(savedSource.cancelInProgress, true)
    assert.deepEqual(savedSource.buildPaths, ['services/**'])
    assert.deepEqual(savedSource.ignoredPaths, ['**/*.md'])

    // 7. MCP delete is rejected for API keys, just like rotate; interactive revocation clears it.
    const apiKeyDelete = await callToolExpectError('delete_hosted_deploy_hook', { serviceId })
    assert.match(JSON.stringify(apiKeyDelete), /403|forbidden|session/i)
    const revokeRes = await h.app.inject({
      method: 'DELETE',
      url: `/api/v1/hosting/services/${serviceId}/deploy-hook`,
      headers: h.browserHeaders,
    })
    assert.equal(revokeRes.statusCode, 204, revokeRes.body)
    assert.deepEqual(await callTool('get_hosted_deploy_hook', { serviceId }), { hook: null })
    await callToolExpectError('trigger_hosted_deploy_hook', { deployHook: rotated.url })
    await callToolExpectError('trigger_hosted_deploy_hook', { deployHook: 'not-a-token' })
  } finally {
    await h.cleanup()
  }
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { startCiCdHarness, type CiCdHarness } from './helpers/hostingCiCdHarness.js'

const SHA = (digit: string) => digit.repeat(40)

async function poll<T>(check: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('poll timed out')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

test('deploy hooks: permissions, one-time URLs, rotation, triggers, idempotency, image deploys and cleanup', async () => {
  const h: CiCdHarness = await startCiCdHarness()
  const { app } = h
  try {
    const api = (method: string, url: string, payload?: unknown) =>
      app.inject({ method: method as 'GET', url, headers: h.apiKeyHeaders, ...(payload !== undefined ? { payload: payload as object } : {}) })
    const browser = (method: string, url: string, payload?: unknown) =>
      app.inject({ method: method as 'GET', url, headers: h.browserHeaders, ...(payload !== undefined ? { payload: payload as object } : {}) })
    const trigger = (token: string, body?: unknown, query?: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/hosting/deploy-hooks/${token}${query ? `?${query}` : ''}`,
        ...(body !== undefined ? { payload: body as object } : {}),
      })

    // ── 1. Source automation settings round-trip, preservation and validation.
    const createRes = await api('POST', '/api/v1/hosting/services', { projectId: h.projectId, name: 'hook-app', mode: 'https', port: 3000 })
    assert.equal(createRes.statusCode, 201, createRes.body)
    const service = createRes.json() as { id: string }

    const source = {
      installationId: 42,
      repository: 'acme/web',
      branch: 'main',
      builder: 'auto',
      readinessPath: '/health',
      autoDeploy: true,
      prPreviews: true,
      waitForCi: true,
      cancelInProgress: true,
      buildPaths: ['apps/web/**', 'README.md'],
      ignoredPaths: ['docs/**'],
    }
    const savedRes = await api('PUT', `/api/v1/hosting/services/${service.id}/source`, source)
    assert.equal(savedRes.statusCode, 200, savedRes.body)
    const saved = savedRes.json() as typeof source
    assert.deepEqual(saved.waitForCi, true)
    assert.deepEqual(saved.cancelInProgress, true)
    assert.deepEqual(saved.buildPaths, source.buildPaths)
    assert.deepEqual(saved.ignoredPaths, source.ignoredPaths)

    const getRes = await api('GET', `/api/v1/hosting/services/${service.id}`)
    assert.equal(getRes.statusCode, 200, getRes.body)
    const listedSource = (getRes.json() as { sourceConfig: typeof source }).sourceConfig
    assert.equal(listedSource.waitForCi, true)
    assert.equal(listedSource.cancelInProgress, true)
    assert.deepEqual(listedSource.buildPaths, source.buildPaths)
    assert.deepEqual(listedSource.ignoredPaths, source.ignoredPaths)

    // Omitting the new fields on a later source update must preserve them
    // (older clients never sent these flags).
    const updateRes = await api('PUT', `/api/v1/hosting/services/${service.id}/source`, {
      installationId: 42, repository: 'acme/web', branch: 'main', builder: 'auto',
      readinessPath: '/health', autoDeploy: true, prPreviews: true,
    })
    assert.equal(updateRes.statusCode, 200, updateRes.body)
    const preserved = updateRes.json() as typeof source
    assert.equal(preserved.waitForCi, true, 'waitForCi preserved when omitted')
    assert.equal(preserved.cancelInProgress, true, 'cancelInProgress preserved when omitted')
    assert.deepEqual(preserved.buildPaths, source.buildPaths, 'buildPaths preserved when omitted')
    assert.deepEqual(preserved.ignoredPaths, source.ignoredPaths, 'ignoredPaths preserved when omitted')

    // Invalid globs are rejected before hitting the database.
    for (const [field, pattern] of [['buildPaths', '/absolute/**'], ['buildPaths', '../escape'], ['ignoredPaths', 'src/[unclosed']] as const) {
      const bad = await api('PUT', `/api/v1/hosting/services/${service.id}/source`, {
        ...source, [field]: [pattern],
      })
      assert.equal(bad.statusCode, 400, `${field}=${pattern} should be rejected: ${bad.body}`)
    }

    // ── 2. Hook management requires an interactive project manager.
    const initialHook = await api('GET', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(initialHook.statusCode, 200)
    assert.deepEqual(initialHook.json(), { hook: null })
    const apiKeyRotate = await api('PUT', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(apiKeyRotate.statusCode, 403, 'API keys cannot mint deploy credentials')

    const firstRotate = await browser('PUT', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(firstRotate.statusCode, 200, firstRotate.body)
    const firstHook = firstRotate.json() as {
      serviceId: string; url: string; createdAt: string; rotatedAt: string | null; lastUsedAt: string | null
    }
    assert.equal(firstHook.serviceId, service.id)
    assert.equal(firstHook.createdAt, firstHook.createdAt)
    assert.equal(firstHook.rotatedAt, null)
    assert.equal(firstHook.lastUsedAt, null)
    const token1 = firstHook.url.split('/deploy-hooks/')[1]!
    assert.match(token1, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(firstHook.url, `http://localhost:8787/api/v1/hosting/deploy-hooks/${token1}`)

    const statusAfterRotate = await api('GET', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(statusAfterRotate.statusCode, 200)
    const hookStatus = statusAfterRotate.json() as { hook: Record<string, unknown> }
    assert.equal('url' in hookStatus.hook, false, 'the secret URL is never readable again')
    assert.equal(hookStatus.hook.serviceId, service.id)
    assert.equal(hookStatus.hook.createdAt, firstHook.createdAt)
    assert.equal(hookStatus.hook.rotatedAt, null)

    // ── 3. Triggering a GitHub-backed service deploys its branch head.
    const s1 = SHA('1')
    h.github.branchHeads.set('acme/web#main', { sha: s1, message: 'Deploy main\n\nbody', author: 'Octo Dev' })
    const firstTrigger = await trigger(token1)
    assert.equal(firstTrigger.statusCode, 202, firstTrigger.body)
    const queued = firstTrigger.json() as { serviceId: string; releaseId: string; status: string }
    assert.equal(queued.serviceId, service.id)
    assert.equal(queued.status, 'queued')
    const { rows: [releaseRow] } = await h.schema.db.query<{
      id: string; status: string; trigger_kind: string; spec: { source: { ref: string; repository: string } };
      commit_message: string | null; commit_author: string | null; actor_sub: string; organization_id: string | null
    }>(`SELECT id, status, trigger_kind, spec, commit_message, commit_author, actor_sub, organization_id
        FROM hosted_releases WHERE id=$1`, [queued.releaseId])
    assert.ok(releaseRow)
    assert.equal(releaseRow.status, 'queued')
    assert.equal(releaseRow.trigger_kind, 'deploy_hook')
    assert.equal(releaseRow.spec.source.ref, s1)
    assert.equal(releaseRow.spec.source.repository, 'acme/web')
    assert.equal(releaseRow.commit_message, 'Deploy main')
    assert.equal(releaseRow.commit_author, 'Octo Dev')
    assert.equal(releaseRow.actor_sub, OSS_LOCAL_SUBJECT_ID)
    assert.ok(h.github.branchRequests.some(path => path === '/repos/acme/web/branches/main'))

    const usedStatus = await api('GET', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    const usedHook = (usedStatus.json() as { hook: { lastUsedAt: string | null } }).hook
    assert.ok(usedHook.lastUsedAt, 'last_used_at is stamped on a successful trigger')

    // ── 4. requestId makes a trigger idempotent even while the release is queued.
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='failed', updated_at=now() WHERE service_id=$1 AND status IN ('queued','deploying')`,
      [service.id],
    )
    const requestId = randomUUID()
    const firstIdempotent = await trigger(token1, { requestId })
    assert.equal(firstIdempotent.statusCode, 202, firstIdempotent.body)
    const idemBody = firstIdempotent.json() as { releaseId: string; status: string }
    assert.equal(idemBody.status, 'queued')
    const retried = await trigger(token1, { requestId })
    assert.equal(retried.statusCode, 202, retried.body)
    const retriedBody = retried.json() as { releaseId: string; status: string }
    assert.equal(retriedBody.releaseId, idemBody.releaseId, 'same requestId returns the existing release')
    assert.equal(retriedBody.status, 'queued')
    const { rows: countRows } = await h.schema.db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM hosted_releases WHERE service_id=$1', [service.id])
    assert.equal(Number(countRows[0]?.count ?? '0'), 2, 'a retried deploy hook does not create a second release')

    // ── 5. A queued release blocks a second distinct trigger unless
    //       cancel-in-progress is enabled on the source (it is here).
    const supersededTrigger = await trigger(token1, { requestId: randomUUID() })
    assert.equal(supersededTrigger.statusCode, 202, supersededTrigger.body)
    const supersededBody = supersededTrigger.json() as { releaseId: string; status: string }
    assert.notEqual(supersededBody.releaseId, idemBody.releaseId)
    const { rows: [firstAfterSupersede] } = await h.schema.db.query<{ status: string; failure: string | null }>(
      'SELECT status, failure FROM hosted_releases WHERE id=$1', [idemBody.releaseId])
    assert.equal(firstAfterSupersede?.status, 'cancelled')
    assert.equal(firstAfterSupersede?.failure, 'Superseded by a newer commit.')
    assert.equal(supersededBody.status, 'queued')

    // Reset queued rows directly so subsequent assertions are independent of a runner.
    const reset = () => h.schema.db.query(
      `UPDATE hosted_releases SET status='failed', updated_at=now() WHERE service_id=$1 AND status IN ('queued','deploying')`,
      [service.id],
    )

    // ── 6. Rotation replaces the token; the previous URL stops working.
    await reset()
    const secondRotate = await browser('PUT', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(secondRotate.statusCode, 200, secondRotate.body)
    const secondHook = secondRotate.json() as { url: string; rotatedAt: string | null; createdAt: string }
    const token2 = secondHook.url.split('/deploy-hooks/')[1]!
    assert.notEqual(token2, token1)
    assert.equal(secondHook.createdAt, firstHook.createdAt, 'rotation keeps the creation time')
    assert.ok(secondHook.rotatedAt, 'rotation stamps rotatedAt')
    const oldTrigger = await trigger(token1)
    assert.equal(oldTrigger.statusCode, 404, 'a rotated-out token is revoked')

    // ── 7. Explicit Git ref resolves a branch head / accepts a full SHA.
    const s2 = SHA('2')
    h.github.branchHeads.set('acme/web#release', { sha: s2, message: 'Release branch', author: 'Rel Dev' })
    const branchTrigger = await trigger(token2, { ref: 'release' })
    assert.equal(branchTrigger.statusCode, 202, branchTrigger.body)
    const branchId = (branchTrigger.json() as { releaseId: string }).releaseId
    const { rows: [branchRelease] } = await h.schema.db.query<{ spec: { source: { ref: string } }; commit_message: string | null }>(
      'SELECT spec, commit_message FROM hosted_releases WHERE id=$1', [branchId])
    assert.equal(branchRelease?.spec.source.ref, s2)
    assert.equal(branchRelease?.commit_message, 'Release branch')
    assert.ok(h.github.branchRequests.some(path => path.endsWith('/branches/release')))

    await reset()
    const s3 = SHA('3')
    const branchRequestsBefore = h.github.branchRequests.length
    const shaTrigger = await trigger(token2, { ref: s3 })
    assert.equal(shaTrigger.statusCode, 202, shaTrigger.body)
    const shaId = (shaTrigger.json() as { releaseId: string }).releaseId
    const { rows: [shaRelease] } = await h.schema.db.query<{ spec: { source: { ref: string } }; commit_message: string | null }>(
      'SELECT spec, commit_message FROM hosted_releases WHERE id=$1', [shaId])
    assert.equal(shaRelease?.spec.source.ref, s3)
    assert.equal(h.github.branchRequests.length, branchRequestsBefore, 'a 40-hex ref is used without a branch lookup')

    // ── 8. GET trigger accepts ref as a query parameter too.
    await reset()
    const getTrigger = await app.inject({
      method: 'GET', url: `/api/v1/hosting/deploy-hooks/${token2}?ref=main`,
    })
    assert.equal(getTrigger.statusCode, 202, getTrigger.body)
    const getReleaseId = (getTrigger.json() as { releaseId: string }).releaseId
    const { rows: [getRelease] } = await h.schema.db.query<{ spec: { source: { ref: string } } }>(
      'SELECT spec FROM hosted_releases WHERE id=$1', [getReleaseId])
    assert.equal(getRelease?.spec.source.ref, s1)

    // ── 9. Image overrides are rejected on a GitHub-backed service.
    await reset()
    const imageOnGithub = await trigger(token2, { image: `registry.example.com/apps/demo@sha256:${'a'.repeat(64)}` })
    assert.equal(imageOnGithub.statusCode, 409, imageOnGithub.body)
    const both = await trigger(token2, { ref: 'main', image: `registry.example.com/apps/demo@sha256:${'a'.repeat(64)}` })
    assert.equal(both.statusCode, 400, both.body)
    const badDigest = await trigger(token2, { image: 'registry.example.com/apps/demo:latest' })
    assert.equal(badDigest.statusCode, 400, badDigest.body)
    const badRef = await trigger(token2, { ref: '../main' })
    assert.equal(badRef.statusCode, 400, badRef.body)

    // ── 10. With cancel-in-progress off, a second trigger conflicts instead of superseding.
    const noCancel = await api('PUT', `/api/v1/hosting/services/${service.id}/source`, {
      ...source, cancelInProgress: false,
    })
    assert.equal(noCancel.statusCode, 200, noCancel.body)
    await reset()
    const held = await trigger(token2, { requestId: randomUUID() })
    assert.equal(held.statusCode, 202, held.body)
    const heldId = (held.json() as { releaseId: string }).releaseId
    const blocked = await trigger(token2, { requestId: randomUUID() })
    assert.equal(blocked.statusCode, 409, blocked.body)
    const { rows: [heldRow] } = await h.schema.db.query<{ status: string }>(
      'SELECT status FROM hosted_releases WHERE id=$1', [heldId])
    assert.equal(heldRow?.status, 'queued', 'without cancel-in-progress the pending release stays queued')
    await reset()

    // ── 11. Revoking the hook removes the URL; recreating gives a fresh one.
    const revoke = await browser('DELETE', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(revoke.statusCode, 204)
    assert.equal((await trigger(token2)).statusCode, 404)
    assert.deepEqual((await api('GET', `/api/v1/hosting/services/${service.id}/deploy-hook`)).json(), { hook: null })
    const recreate = await browser('PUT', `/api/v1/hosting/services/${service.id}/deploy-hook`)
    assert.equal(recreate.statusCode, 200)
    const tokenAfterRevoke = (recreate.json() as { url: string }).url.split('/deploy-hooks/')[1]!
    assert.match(tokenAfterRevoke, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(tokenAfterRevoke, token2)

    // ── 12. Image-backed services: deploy a new pinned image, redeploy the
    //        latest release, reject Git refs, and remove hooks with the service.
    const imageServiceRes = await api('POST', '/api/v1/hosting/services', {
      projectId: h.projectId, name: 'image-app', mode: 'https', port: 3000,
    })
    assert.equal(imageServiceRes.statusCode, 201, imageServiceRes.body)
    const imageService = imageServiceRes.json() as { id: string }
    const img1 = `registry.example.com/apps/image-app@sha256:${'1'.repeat(64)}`
    const img2 = `registry.example.com/apps/image-app@sha256:${'2'.repeat(64)}`
    const initialRelease = await api('POST', `/api/v1/hosting/services/${imageService.id}/releases`, {
      requestId: randomUUID(),
      spec: { source: { kind: 'image', image: img1 }, readinessPath: '/health' },
    })
    assert.equal(initialRelease.statusCode, 202, initialRelease.body)
    const initialReleaseId = (initialRelease.json() as { id: string }).id
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='active', activated_at=now(), updated_at=now() WHERE id=$1`, [initialReleaseId])

    const imageHookRes = await browser('PUT', `/api/v1/hosting/services/${imageService.id}/deploy-hook`)
    assert.equal(imageHookRes.statusCode, 200, imageHookRes.body)
    const imageToken = (imageHookRes.json() as { url: string }).url.split('/deploy-hooks/')[1]!

    const imageTrigger = await trigger(imageToken, { image: img2 })
    assert.equal(imageTrigger.statusCode, 202, imageTrigger.body)
    const imageReleaseId = (imageTrigger.json() as { releaseId: string }).releaseId
    const { rows: [imageRelease] } = await h.schema.db.query<{
      trigger_kind: string; status: string; spec: { source: { kind: string; image: string }; readinessPath?: string }
    }>('SELECT trigger_kind, status, spec FROM hosted_releases WHERE id=$1', [imageReleaseId])
    assert.equal(imageRelease?.trigger_kind, 'deploy_hook')
    assert.equal(imageRelease?.status, 'queued')
    assert.equal(imageRelease?.spec.source.kind, 'image')
    assert.equal(imageRelease?.spec.source.image, img2)
    assert.equal(imageRelease?.spec.readinessPath, '/health', 'image override preserves the service readiness path')
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='retired', updated_at=now() WHERE service_id=$1 AND status='active'`,
      [imageService.id],
    )
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='active', activated_at=now(), updated_at=now() WHERE id=$1`, [imageReleaseId])

    const redeployTrigger = await trigger(imageToken)
    assert.equal(redeployTrigger.statusCode, 202, redeployTrigger.body)
    const redeployId = (redeployTrigger.json() as { releaseId: string }).releaseId
    const { rows: [redeployed] } = await h.schema.db.query<{
      trigger_kind: string; spec: { source: { kind: string; image: string } }
    }>('SELECT trigger_kind, spec FROM hosted_releases WHERE id=$1', [redeployId])
    assert.equal(redeployed?.trigger_kind, 'deploy_hook')
    assert.equal(redeployed?.spec.source.kind, 'image')
    assert.equal(redeployed?.spec.source.image, img2, 'no-body trigger redeploys the latest release image')

    const refOnImage = await trigger(imageToken, { ref: 'main' })
    assert.equal(refOnImage.statusCode, 400, refOnImage.body)

    // Deleting the service removes its hook and makes the URL 404.
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='failed', updated_at=now() WHERE service_id=$1 AND status IN ('queued','deploying')`,
      [imageService.id],
    )
    const removeService = await browser('DELETE', `/api/v1/hosting/services/${imageService.id}`)
    assert.equal(removeService.statusCode, 204, removeService.body)
    const { rows: hooksLeft } = await h.schema.db.query(
      'SELECT 1 FROM hosting_deploy_hooks WHERE service_id=$1', [imageService.id])
    assert.equal(hooksLeft.length, 0, 'service deletion removes its deploy hook')
    assert.equal((await trigger(imageToken)).statusCode, 404)

    // ── 13. Unknown and malformed tokens answer the same 404.
    assert.equal((await trigger('A'.repeat(43))).statusCode, 404)
    assert.equal((await trigger('not-a-real-token')).statusCode, 404)

    // ── 14. Rotations, triggers and revocations are audited.
    const actions = await poll(async () => {
      const { rows } = await h.schema.db.query<{ action: string }>(
        `SELECT action FROM audit_events WHERE action LIKE 'hosting.deploy_hook.%' ORDER BY id`)
      return rows.length >= 6 ? rows : undefined
    })
    const actionSet = new Set(actions.map(row => row.action))
    assert.ok(actionSet.has('hosting.deploy_hook.rotate'))
    assert.ok(actionSet.has('hosting.deploy_hook.trigger'))
    assert.ok(actionSet.has('hosting.deploy_hook.revoke'))
  } finally {
    await h.cleanup()
  }
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { HostingService } from '@corevelos/control-plane/hosting/service.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { RecordingLifecycleEvents } from '@corevelos/control-plane/webhooks/events.js'

import { OSS_LOCAL_SUBJECT_ID } from '../src/localAuthPlugin.js'
import { startCiCdHarness, type CiCdHarness } from './helpers/hostingCiCdHarness.js'

const sha = (digit: string) => digit.repeat(40)

test('hosting release lifecycle events are published once per transition with identifiers only', async () => {
  const h = await startCiCdHarness()
  try {
    const recorder = new RecordingLifecycleEvents()
    const hosting = new HostingService(h.schema.db, h.app.projects, readHostingEnv(h.env)!, { events: recorder })
    const actor = { sub: OSS_LOCAL_SUBJECT_ID, claims: {} }
    const service = await hosting.create(actor, { projectId: h.projectId, name: 'events-app', mode: 'https', port: 3000 })
    await hosting.saveServiceSource(actor, service.id, {
      installationId: 42, repository: 'acme/web', branch: 'main', builder: 'auto', readinessPath: '/health',
      autoDeploy: true, prPreviews: false, waitForCi: false, cancelInProgress: false,
    })
    const eventsOf = (type: string) => recorder.events.filter(event => event.type === type)
    const push = (after: string, delivery: string) => hosting.handleGitHubWebhook('push', delivery, {
      ref: 'refs/heads/main',
      after,
      repository: { full_name: 'acme/web' },
      installation: { id: 42 },
      head_commit: { message: `Deploy ${after.slice(0, 7)}`, author: { name: 'Dev' } },
    })

    // 1. Enqueue -> exactly one queued event carrying identifiers.
    const first = await push(sha('1'), 'delivery-1')
    assert.equal(first.triggered, 1)
    assert.equal(eventsOf('hosting.release.queued').length, 1)
    const { rows: [firstRelease] } = await h.schema.db.query<{ id: string }>(
      'SELECT id FROM hosted_releases WHERE service_id=$1', [service.id])
    const { rows: [queuedDedupe] } = await h.schema.db.query<{ status: string }>(
      'SELECT status FROM hosting_release_webhook_events WHERE release_id=$1', [firstRelease!.id])
    assert.equal(queuedDedupe?.status, 'queued')
    const queuedEvent = eventsOf('hosting.release.queued')[0]!
    assert.equal(queuedEvent.subjectId, OSS_LOCAL_SUBJECT_ID)
    assert.equal(queuedEvent.projectId, h.projectId)
    assert.deepEqual(queuedEvent.extra, {
      serviceId: service.id, releaseId: firstRelease!.id, trigger: 'push',
    })

    // Replaying the same delivery is idempotent for events: no queued event
    // twice and no second release.
    const replay = await push(sha('1'), 'delivery-1')
    assert.equal(replay.triggered, 1, 'existing request id is returned by enqueue')
    assert.equal(eventsOf('hosting.release.queued').length, 1)
    const { rows: oneCountRows } = await h.schema.db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM hosted_releases WHERE service_id=$1', [service.id])
    assert.equal(Number(oneCountRows[0]?.count ?? '0'), 1)

    // 2. A superseding push cancels the queued release and queues its replacement.
    const second = await push(sha('2'), 'delivery-2')
    assert.equal(second.triggered, 1)
    const cancelled = eventsOf('hosting.release.cancelled')
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0]!.extra?.releaseId, firstRelease!.id)
    assert.equal(cancelled[0]!.extra?.failure, 'Superseded by a newer commit.')
    assert.equal(eventsOf('hosting.release.queued').length, 2)
    const { rows: [secondRelease] } = await h.schema.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [service.id])
    assert.equal(secondRelease?.status, 'queued')

    // 3. Failure transition publishes a failed event with a bounded failure text.
    const failed = await hosting.releases.fail(
      { id: secondRelease!.id, service_id: service.id, lease_token: null },
      'The build sandbox disappeared.',
    )
    assert.equal(failed, true)
    await hosting.flushGitHubSyncs()
    const failedEvents = eventsOf('hosting.release.failed')
    assert.equal(failedEvents.length, 1)
    assert.deepEqual(failedEvents[0]!.extra, {
      serviceId: service.id, releaseId: secondRelease!.id, trigger: 'push',
      failure: 'The build sandbox disappeared.',
    })

    // 4. Activation publishes succeeded once; a repeated side-effect run (the
    //    transition hook can run on every observed state) does not duplicate it.
    const third = await push(sha('3'), 'delivery-3')
    assert.equal(third.triggered, 1)
    const { rows: [thirdRelease] } = await h.schema.db.query<{ id: string }>(
      `SELECT id FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [service.id])
    await h.schema.db.query(
      `UPDATE hosted_releases SET status='active', activated_at=now(), updated_at=now() WHERE id=$1`, [thirdRelease!.id])
    const internals = hosting as unknown as { scheduleReleaseTransition(releaseId: string): Promise<void> }
    await internals.scheduleReleaseTransition(thirdRelease!.id)
    await internals.scheduleReleaseTransition(thirdRelease!.id)
    assert.equal(eventsOf('hosting.release.succeeded').length, 1)
    const succeeded = eventsOf('hosting.release.succeeded')[0]!
    assert.deepEqual(succeeded.extra, { serviceId: service.id, releaseId: thirdRelease!.id, trigger: 'push' })
    const { rows: activeRows } = await h.schema.db.query<{ status: string }>(
      'SELECT status FROM hosting_release_webhook_events WHERE release_id=$1 ORDER BY status', [thirdRelease!.id])
    assert.deepEqual(activeRows.map(row => row.status), ['active', 'queued'])

    // 5. Explicit cancellation publishes a cancelled event too.
    const fourth = await push(sha('4'), 'delivery-4')
    assert.equal(fourth.triggered, 1)
    const { rows: [fourthRelease] } = await h.schema.db.query<{ id: string }>(
      `SELECT id FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [service.id])
    await hosting.releases.cancel(service.id, fourthRelease!.id)
    await hosting.flushGitHubSyncs()
    const cancelledEvents = eventsOf('hosting.release.cancelled')
    assert.equal(cancelledEvents.length, 2)
    assert.ok(cancelledEvents.some(event => event.extra?.releaseId === fourthRelease!.id))
    assert.equal(eventsOf('hosting.release.queued').length, 4)
  } finally {
    await h.cleanup()
  }
})

test('a deploy-hook trigger publishes a delivery to a matching customer webhook endpoint', async () => {
  const h: CiCdHarness = await startCiCdHarness()
  try {
    const created = await h.app.webhooks.createEndpoint(OSS_LOCAL_SUBJECT_ID, {
      url: 'https://hooks.example.test/deploy',
      events: ['hosting.release.queued', 'hosting.release.failed'],
      description: null,
    })
    const webhookId = created.endpoint.webhookId

    const serviceRes = await h.app.inject({
      method: 'POST', url: '/api/v1/hosting/services', headers: h.apiKeyHeaders,
      payload: { projectId: h.projectId, name: 'notify-app', mode: 'https', port: 3000 },
    })
    assert.equal(serviceRes.statusCode, 201, serviceRes.body)
    const service = serviceRes.json() as { id: string }
    const sourceRes = await h.app.inject({
      method: 'PUT', url: `/api/v1/hosting/services/${service.id}/source`, headers: h.apiKeyHeaders,
      payload: {
        installationId: 42, repository: 'acme/web', branch: 'main', builder: 'auto',
        readinessPath: '/health', autoDeploy: true, prPreviews: false,
        waitForCi: false, cancelInProgress: false,
      },
    })
    assert.equal(sourceRes.statusCode, 200, sourceRes.body)
    const branchSha = sha('a')
    h.github.branchHeads.set('acme/web#main', { sha: branchSha, message: 'Main head', author: 'Dev' })

    const hookRes = await h.app.inject({
      method: 'PUT', url: `/api/v1/hosting/services/${service.id}/deploy-hook`, headers: h.browserHeaders,
    })
    assert.equal(hookRes.statusCode, 200, hookRes.body)
    const token = (hookRes.json() as { url: string }).url.split('/deploy-hooks/')[1]!

    const triggerRes = await h.app.inject({
      method: 'POST', url: `/api/v1/hosting/deploy-hooks/${token}`,
    })
    assert.equal(triggerRes.statusCode, 202, triggerRes.body)
    const releaseId = (triggerRes.json() as { releaseId: string }).releaseId

    // Publishing is fire-and-forget relative to the release response; wait
    // for the queued delivery row the webhook service persisted.
    const deadline = Date.now() + 5_000
    let deliveries: Array<{ event_type: string; payload: string }> = []
    for (;;) {
      const { rows } = await h.schema.db.query<{ event_type: string; payload: string }>(
        `SELECT event_type, payload FROM webhook_deliveries WHERE webhook_id=$1 ORDER BY created_at`, [webhookId])
      deliveries = rows
      if (rows.length > 0) break
      if (Date.now() > deadline) throw new Error('no webhook delivery row appeared')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0]?.event_type, 'hosting.release.queued')
    const payload = JSON.parse(deliveries[0]!.payload) as {
      id: string; type: string; createdAt: string; subjectId: string; data: Record<string, string>
    }
    assert.match(payload.id, /^evt_[A-Za-z0-9]{16}$/)
    assert.equal(payload.type, 'hosting.release.queued')
    assert.equal(payload.subjectId, OSS_LOCAL_SUBJECT_ID)
    assert.deepEqual(payload.data, { serviceId: service.id, releaseId, trigger: 'deploy_hook' })
    assert.equal(JSON.stringify(payload).includes(token), false, 'delivery payload never contains the deploy hook secret')
  } finally {
    await h.cleanup()
  }
})

import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import type { CiCdHarness } from './helpers/hostingCiCdHarness.js'
import { startCiCdHarness } from './helpers/hostingCiCdHarness.js'

const sha = (digit: string) => digit.repeat(40)

test('wait for CI: GitHub check webhooks, polling fallback, failures, timeouts and preview gating', async () => {
  const h: CiCdHarness = await startCiCdHarness({ ciGraceSeconds: '0' })
  const { app } = h
  try {
    const deliver = async (event: string, payload: unknown) => {
      const raw = JSON.stringify(payload)
      const signature = 'sha256=' + createHmac('sha256', h.env.HOSTING_GITHUB_WEBHOOK_SECRET!).update(raw).digest('hex')
      return app.inject({
        method: 'POST',
        url: '/api/v1/integrations/github/webhook',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signature,
          'x-github-event': event,
          'x-github-delivery': randomUUID(),
        },
        payload: raw,
      })
    }
    const createService = async (name: string) => {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/hosting/services', headers: h.apiKeyHeaders,
        payload: { projectId: h.projectId, name, mode: 'https', port: 3000 },
      })
      assert.equal(res.statusCode, 201, res.body)
      return (res.json() as { id: string }).id
    }
    const saveSource = async (serviceId: string, overrides: Record<string, unknown> = {}) => {
      const res = await app.inject({
        method: 'PUT', url: `/api/v1/hosting/services/${serviceId}/source`, headers: h.apiKeyHeaders,
        payload: {
          installationId: 42, repository: 'acme/web', branch: 'main', builder: 'auto',
          readinessPath: '/health', autoDeploy: true, prPreviews: false,
          waitForCi: true, cancelInProgress: false, ...overrides,
        },
      })
      assert.equal(res.statusCode, 200, res.body)
    }
    const push = async (after: string, message = 'Update app') => {
      const res = await deliver('push', {
        ref: 'refs/heads/main',
        after,
        repository: { full_name: 'acme/web' },
        installation: { id: 42 },
        head_commit: { message, author: { name: 'Dev' } },
        commits: [{ modified: ['src/index.ts'] }],
      })
      assert.equal(res.statusCode, 200, res.body)
      return (res.json() as { triggered: number }).triggered
    }
    const gateRows = async (serviceId: string) => {
      const { rows } = await h.schema.db.query<{
        release_id: string; state: string; head_sha: string; deadline_at: Date; last_checked_at: Date | null
      }>(`SELECT release_id, state, head_sha, deadline_at, last_checked_at
            FROM hosting_release_ci_gates WHERE service_id=$1 ORDER BY created_at`, [serviceId])
      return rows
    }
    const releaseRows = async (serviceId: string) => {
      const { rows } = await h.schema.db.query<{
        id: string; status: string; failure: string | null; trigger_kind: string
      }>(`SELECT id, status, failure, trigger_kind FROM hosted_releases
            WHERE service_id=$1 ORDER BY created_at DESC, id DESC`, [serviceId])
      return rows
    }
    const clean = async (serviceId: string) => {
      await h.schema.db.query('DELETE FROM hosting_release_ci_gates WHERE service_id=$1', [serviceId])
      await h.schema.db.query(
        `UPDATE hosted_releases SET status='failed', failure='test cleanup', lease_token=NULL, lease_until=NULL,
           build_claim_until=NULL, updated_at=now()
         WHERE service_id=$1 AND status IN ('queued','deploying')`, [serviceId])
    }
    const checkEvent = (shaValue: string, conclusion: string | null = 'success') => deliver('check_run', {
      action: 'completed',
      check_run: { head_sha: shaValue, status: 'completed', conclusion },
      repository: { full_name: 'acme/web' },
      installation: { id: 42 },
    })
    const suiteEvent = (shaValue: string) => deliver('check_suite', {
      action: 'completed',
      check_suite: { head_sha: shaValue, conclusion: 'failure' },
      repository: { full_name: 'acme/web' },
      installation: { id: 42 },
    })

    const serviceId = await createService('ci-app')
    await saveSource(serviceId)

    // ── 1. A gated deployment is queued but not claimable until checks pass.
    const one = sha('1')
    h.github.checks.set(one, {
      check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    })
    // Our own commit status is pending on this SHA; it must not hold the gate.
    h.github.statuses.set(one, [{ context: 'corevelos / ci-app', state: 'pending' }])
    assert.equal(await push(one), 1)
    const [releaseOne] = await releaseRows(serviceId)
    assert.equal(releaseOne?.status, 'queued')
    const gatesOne = await gateRows(serviceId)
    assert.equal(gatesOne.length, 1)
    assert.equal(gatesOne[0]?.release_id, releaseOne?.id)
    assert.equal(gatesOne[0]?.state, 'waiting')
    assert.equal(gatesOne[0]?.head_sha, one)
    assert.equal(await h.hosting.releases.claim(true), undefined, 'a waiting gate blocks claim')

    const checkRes = await checkEvent(one)
    assert.equal(checkRes.statusCode, 200, checkRes.body)
    assert.equal((checkRes.json() as { handled: boolean }).handled, true)
    assert.equal((await gateRows(serviceId)).length, 0, 'a passing check removes the gate')
    const claimedOne = await h.hosting.releases.claim(true)
    assert.equal(claimedOne?.id, releaseOne?.id)
    assert.equal(claimedOne?.status, 'deploying')
    // Duplicate delivery of the same check event is a harmless no-op.
    assert.equal((await checkEvent(one)).statusCode, 200)
    await clean(serviceId)

    // ── 2. A failing check fails the release with the check's name, leaving
    //       nothing claimable and no gate behind.
    const two = sha('2')
    h.github.checks.set(two, {
      check_runs: [
        { name: 'unit-tests', status: 'completed', conclusion: 'failure' },
        { name: 'docs', status: 'completed', conclusion: 'success' },
      ],
    })
    assert.equal(await push(two), 1)
    assert.equal(await h.hosting.releases.claim(true), undefined)
    const suiteRes = await suiteEvent(two)
    assert.equal(suiteRes.statusCode, 200, suiteRes.body)
    const [failedTwo] = await releaseRows(serviceId)
    assert.equal(failedTwo?.status, 'failed')
    assert.equal(failedTwo?.failure, 'GitHub checks failed: unit-tests.')
    assert.equal((await gateRows(serviceId)).length, 0)
    assert.equal(await h.hosting.releases.claim(true), undefined)
    await clean(serviceId)

    // ── 3. Pending checks hold the gate; the polling fallback releases it
    //       once GitHub reports completion, even without a webhook.
    const three = sha('3')
    h.github.checks.set(three, {
      check_runs: [{ name: 'build', status: 'in_progress', conclusion: null }],
    })
    assert.equal(await push(three), 1)
    const [releaseThree] = await releaseRows(serviceId)
    assert.equal(releaseThree?.status, 'queued')
    assert.ok((await h.hosting.sweepCiGates(4)) >= 1)
    const [stillGated] = await gateRows(serviceId)
    assert.equal(stillGated?.state, 'waiting')
    assert.ok(stillGated?.last_checked_at, 'poller stamped last_checked_at')
    assert.equal(await h.hosting.releases.claim(true), undefined)

    h.github.checks.set(three, {
      check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }],
    })
    // The poller skips freshly checked gates unless stale; age it for the test.
    await h.schema.db.query(
      `UPDATE hosting_release_ci_gates SET last_checked_at=now()-interval '1 minute' WHERE release_id=$1`, [releaseThree!.id])
    await h.hosting.sweepCiGates(4)
    assert.equal((await gateRows(serviceId)).length, 0)
    const claimedThree = await h.hosting.releases.claim(true)
    assert.equal(claimedThree?.id, releaseThree?.id)
    await clean(serviceId)

    // ── 4. A gate whose checks never finish fails at its deadline.
    const four = sha('4')
    h.github.checks.set(four, {
      check_runs: [{ name: 'build', status: 'in_progress', conclusion: null }],
    })
    assert.equal(await push(four), 1)
    const [releaseFour] = await releaseRows(serviceId)
    await h.schema.db.query(
      `UPDATE hosting_release_ci_gates SET deadline_at=now()-interval '1 second', last_checked_at=NULL WHERE release_id=$1`,
      [releaseFour!.id])
    await h.hosting.sweepCiGates(4)
    const [timedOutFour] = await releaseRows(serviceId)
    assert.equal(timedOutFour?.status, 'failed')
    assert.equal(timedOutFour?.failure, 'Timed out waiting for GitHub checks to complete.')
    assert.equal((await gateRows(serviceId)).length, 0)
    await clean(serviceId)

    // ── 4b. A commit with no checks and a passed grace window also times out
    //        at its deadline instead of deploying.
    const fourB = sha('b')
    assert.equal(await push(fourB), 1)
    const [releaseFourB] = await releaseRows(serviceId)
    await h.schema.db.query(
      `UPDATE hosting_release_ci_gates SET deadline_at=now()-interval '1 second', last_checked_at=NULL WHERE release_id=$1`,
      [releaseFourB!.id])
    await h.hosting.sweepCiGates(4)
    const [timedOutFourB] = await releaseRows(serviceId)
    assert.equal(timedOutFourB?.status, 'failed')
    assert.equal(timedOutFourB?.failure, 'Timed out waiting for GitHub checks to start.')
    await clean(serviceId)

    // ── 5. Legacy commit statuses (`status` webhook) hold and then release a gate.
    const five = sha('5')
    h.github.statuses.set(five, [{ context: 'ci/build', state: 'pending' }])
    assert.equal(await push(five), 1)
    const [releaseFive] = await releaseRows(serviceId)
    const pendingStatus = await deliver('status', {
      sha: five, state: 'pending', repository: { full_name: 'acme/web' }, installation: { id: 42 },
    })
    assert.equal(pendingStatus.statusCode, 200, pendingStatus.body)
    assert.equal((await gateRows(serviceId))[0]?.state, 'waiting')
    assert.equal(await h.hosting.releases.claim(true), undefined)
    h.github.statuses.set(five, [{ context: 'ci/build', state: 'success' }])
    const successStatus = await deliver('status', {
      sha: five, state: 'success', repository: { full_name: 'acme/web' }, installation: { id: 42 },
    })
    assert.equal(successStatus.statusCode, 200, successStatus.body)
    assert.equal((await gateRows(serviceId)).length, 0)
    assert.equal((await h.hosting.releases.claim(true))?.id, releaseFive?.id)
    await clean(serviceId)

    // ── 6. With no checks configured at all, the grace period decides and
    //       the poller releases the deployment after it expires.
    const six = sha('6')
    assert.equal(await push(six), 1)
    const [releaseSix] = await releaseRows(serviceId)
    assert.equal(await h.hosting.releases.claim(true), undefined)
    await h.hosting.sweepCiGates(4)
    assert.equal((await gateRows(serviceId)).length, 0)
    assert.equal((await h.hosting.releases.claim(true))?.id, releaseSix?.id)
    await clean(serviceId)

    // ── 7. Poller-only success (missing webhook) also releases the gate.
    const seven = sha('7')
    h.github.checks.set(seven, {
      check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    })
    assert.equal(await push(seven), 1)
    const [releaseSeven] = await releaseRows(serviceId)
    await h.hosting.sweepCiGates(4)
    assert.equal((await gateRows(serviceId)).length, 0)
    assert.equal((await h.hosting.releases.claim(true))?.id, releaseSeven?.id)
    await clean(serviceId)

    // ── 8. Manual API releases bypass wait-for-CI (only push/PR are gated).
    const manualRes = await app.inject({
      method: 'POST', url: `/api/v1/hosting/services/${serviceId}/releases`, headers: h.apiKeyHeaders,
      payload: {
        requestId: randomUUID(),
        spec: {
          source: { kind: 'github', installationId: 42, repository: 'acme/web', ref: sha('8'), builder: 'auto' },
          readinessPath: '/health',
        },
      },
    })
    assert.equal(manualRes.statusCode, 202, manualRes.body)
    const manualId = (manualRes.json() as { id: string }).id
    assert.equal((await gateRows(serviceId)).length, 0, 'manual releases are never gated')
    assert.equal((await h.hosting.releases.claim(true))?.id, manualId)
    await clean(serviceId)

    // ── 9. Pull request previews are gated on the PR head commit too.
    const prRes = await app.inject({
      method: 'PUT', url: `/api/v1/hosting/services/${serviceId}/source`, headers: h.apiKeyHeaders,
      payload: {
        installationId: 42, repository: 'acme/web', branch: 'main', builder: 'auto', readinessPath: '/health',
        autoDeploy: true, prPreviews: true, waitForCi: true, cancelInProgress: false,
      },
    })
    assert.equal(prRes.statusCode, 200, prRes.body)
    const eight = sha('8')
    h.github.prFiles.set(31, { files: [{ filename: 'src/feature.ts' }] })
    h.github.checks.set(eight, {
      check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    })
    const prEvent = await deliver('pull_request', {
      action: 'opened',
      pull_request: {
        number: 31, title: 'Feature', user: { login: 'dev' },
        head: { ref: 'feat/31', sha: eight, repo: { full_name: 'acme/web' } },
        base: { ref: 'main', repo: { full_name: 'acme/web' } },
      },
      repository: { full_name: 'acme/web' },
      installation: { id: 42 },
    })
    assert.equal(prEvent.statusCode, 200, prEvent.body)
    assert.equal((prEvent.json() as { triggered: number }).triggered, 1)
    const { rows: [preview] } = await h.schema.db.query<{ preview_service_id: string }>(
      'SELECT preview_service_id FROM hosting_github_previews WHERE parent_service_id=$1 AND pr_number=31', [serviceId])
    assert.ok(preview)
    const [previewRelease] = await releaseRows(preview.preview_service_id)
    assert.equal(previewRelease?.status, 'queued')
    const previewGate = (await gateRows(preview.preview_service_id))[0]
    assert.equal(previewGate?.head_sha, eight)
    assert.equal(previewGate?.release_id, previewRelease?.id)
    assert.equal(await h.hosting.releases.claim(true), undefined, 'preview stays queued while checks are pending')
    h.github.checks.set(eight, {
      check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    })
    assert.equal((await checkEvent(eight)).statusCode, 200)
    assert.equal((await gateRows(preview.preview_service_id)).length, 0)
    assert.equal((await h.hosting.releases.claim(true))?.id, previewRelease?.id)
    await clean(preview.preview_service_id)
  } finally {
    await h.cleanup()
  }
})

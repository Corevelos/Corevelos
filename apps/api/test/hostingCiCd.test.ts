import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'

import { startCiCdHarness, type CiCdHarness } from './helpers/hostingCiCdHarness.js'

const sha = (digit: string) => digit.repeat(40)

async function setup(h: CiCdHarness) {
  const app = h.app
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
        readinessPath: '/health', autoDeploy: true, prPreviews: true,
        waitForCi: false, cancelInProgress: false, ...overrides,
      },
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json() as { waitForCi: boolean; cancelInProgress: boolean; buildPaths: string[]; ignoredPaths: string[] }
  }
  const pushPayload = (after: string, options: {
    commits?: Array<{ added?: string[]; modified?: string[]; removed?: string[] }>
    size?: number
    message?: string
    author?: string
    branch?: string
    repository?: string
  } = {}) => ({
    ref: `refs/heads/${options.branch ?? 'main'}`,
    after,
    repository: { full_name: options.repository ?? 'acme/web' },
    installation: { id: 42 },
    head_commit: { message: options.message ?? 'Update app', author: { name: options.author ?? 'Dev' } },
    ...(options.commits !== undefined ? { commits: options.commits } : {}),
    ...(options.size !== undefined ? { size: options.size } : {}),
  })
  const prPayload = (action: string, number: number, headSha: string, title = 'Feature') => ({
    action,
    pull_request: {
      number,
      title,
      user: { login: 'dev' },
      head: { ref: `feat/${number}`, sha: headSha, repo: { full_name: 'acme/web' } },
      base: { ref: 'main', repo: { full_name: 'acme/web' } },
    },
    repository: { full_name: 'acme/web' },
    installation: { id: 42 },
  })
  const resetQueued = () => h.schema.db.query(
    `UPDATE hosted_releases SET status='failed', updated_at=now() WHERE status IN ('queued','deploying')`,
  )
  const releaseCount = async (serviceId: string) => {
    const { rows } = await h.schema.db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM hosted_releases WHERE service_id=$1', [serviceId])
    return Number(rows[0]?.count ?? '0')
  }
  return { deliver, createService, saveSource, pushPayload, prPayload, resetQueued, releaseCount }
}

test('build path filters and skip markers gate push deployments', async () => {
  const h = await startCiCdHarness()
  try {
    const { deliver, createService, saveSource, pushPayload, resetQueued, releaseCount } = await setup(h)
    const serviceId = await createService('filter-app')
    const source = await saveSource(serviceId, {
      buildPaths: ['apps/web/**'],
      ignoredPaths: ['apps/web/README.md', 'docs/**'],
    })
    assert.deepEqual(source.buildPaths, ['apps/web/**'])

    const triggerCount = async (payload: unknown) => {
      const res = await deliver('push', payload)
      assert.equal(res.statusCode, 200, res.body)
      const body = res.json() as { handled: boolean; triggered: number }
      assert.equal(body.handled, true)
      return body.triggered
    }

    // Touching an included path deploys the pushed commit.
    assert.equal(await triggerCount(pushPayload(sha('1'), {
      commits: [{ modified: ['apps/web/src/a.ts'] }],
    })), 1)
    const { rows: [pushed] } = await h.schema.db.query<{
      trigger_kind: string; spec: { source: { ref: string } }
    }>('SELECT trigger_kind, spec FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1', [serviceId])
    assert.equal(pushed?.trigger_kind, 'push')
    assert.equal(pushed?.spec.source.ref, sha('1'))
    await resetQueued()

    // Changes outside the included paths (or ignored inside them) never deploy.
    assert.equal(await triggerCount(pushPayload(sha('2'), { commits: [{ modified: ['docs/guide.md'] }] })), 0)
    assert.equal(await triggerCount(pushPayload(sha('3'), { commits: [{ modified: ['apps/web/README.md'] }] })), 0)
    assert.equal(await releaseCount(serviceId), 1, 'ignored/out-of-scope pushes created no releases')

    // A mixed push deploys because one changed file matches and is not ignored.
    assert.equal(await triggerCount(pushPayload(sha('4'), {
      commits: [{ modified: ['docs/guide.md'] }, { added: ['apps/web/src/b.ts'] }],
    })), 1)
    await resetQueued()

    // A payload without a complete file list fails open rather than skipping.
    assert.equal(await triggerCount(pushPayload(sha('5'))), 1, 'missing commits[] fails open')
    await resetQueued()
    assert.equal(await triggerCount(pushPayload(sha('6'), {
      commits: [{ modified: ['docs/x.md'] }],
      size: 2,
    })), 1, 'a truncated commit list fails open')
    await resetQueued()

    // Skip markers in the commit message (case-insensitive) stop the deployment.
    const beforeSkip = await releaseCount(serviceId)
    assert.equal(await triggerCount(pushPayload(sha('7'), {
      commits: [{ modified: ['apps/web/src/a.ts'] }],
      message: 'chore: docs [skip corevelos]',
    })), 0)
    assert.equal(await triggerCount(pushPayload(sha('8'), {
      commits: [{ modified: ['apps/web/src/a.ts'] }],
      message: 'chore: docs [SKIP COREVELOS]',
    })), 0)
    assert.equal(await releaseCount(serviceId), beforeSkip, 'skipped pushes created no release rows')

    // Non-matching branches are still ignored.
    assert.equal(await triggerCount(pushPayload(sha('9'), {
      commits: [{ modified: ['apps/web/src/a.ts'] }], branch: 'feature/elsewhere',
    })), 0)
  } finally {
    await h.cleanup()
  }
})

test('pull request previews honour path filters and skip markers; closing tears them down', async () => {
  const h = await startCiCdHarness()
  try {
    const { deliver, createService, saveSource, prPayload } = await setup(h)
    const serviceId = await createService('preview-app')
    await saveSource(serviceId, {
      buildPaths: ['apps/web/**'],
      ignoredPaths: ['docs/**'],
    })

    const previewRow = async (prNumber: number) => {
      const { rows: [row] } = await h.schema.db.query<{ preview_service_id: string }>(
        'SELECT preview_service_id FROM hosting_github_previews WHERE parent_service_id=$1 AND pr_number=$2',
        [serviceId, prNumber])
      return row
    }
    const deliverPr = async (payload: unknown) => {
      const res = await deliver('pull_request', payload)
      assert.equal(res.statusCode, 200, res.body)
      return (res.json() as { handled: boolean; triggered: number })
    }

    // Docs-only PR: no preview is provisioned.
    h.github.prFiles.set(10, { files: [{ filename: 'docs/guide.md' }] })
    assert.equal((await deliverPr(prPayload('opened', 10, sha('a')))).triggered, 0)
    assert.equal(await previewRow(10), undefined)

    // Code PR: preview deploys the PR head commit.
    h.github.prFiles.set(11, { files: [{ filename: 'apps/web/src/page.tsx' }] })
    assert.equal((await deliverPr(prPayload('opened', 11, sha('b')))).triggered, 1)
    const preview11 = await previewRow(11)
    assert.ok(preview11, 'preview service was created')
    const { rows: [previewRelease] } = await h.schema.db.query<{
      trigger_kind: string; pr_number: number; spec: { source: { ref: string } }
    }>(`SELECT trigger_kind, pr_number, spec FROM hosted_releases
         WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [preview11.preview_service_id])
    assert.equal(previewRelease?.trigger_kind, 'pull_request')
    assert.equal(previewRelease?.pr_number, 11)
    assert.equal(previewRelease?.spec.source.ref, sha('b'))

    // Ignored file inside the included tree still skips preview creation.
    h.github.prFiles.set(12, { files: [{ filename: 'docs/internal.md' }] })
    assert.equal((await deliverPr(prPayload('opened', 12, sha('c')))).triggered, 0)
    assert.equal(await previewRow(12), undefined)

    // PR title skip marker skips previews (without even listing files).
    const requestsBefore = h.github.requests.length
    h.github.prFiles.set(13, { files: [{ filename: 'apps/web/src/x.ts' }] })
    assert.equal((await deliverPr(prPayload('opened', 13, sha('d'), 'Docs tweak [skip corevelos]'))).triggered, 0)
    assert.equal(await previewRow(13), undefined)
    assert.equal(h.github.requests.length, requestsBefore, 'skipped previews make no GitHub API requests')
    // Ensure the exact marker with no trailing space works too.
    assert.equal((await deliverPr(prPayload('opened', 14, sha('e'), 'Skip me [skip corevelos]'))).triggered, 0)
    assert.equal(await previewRow(14), undefined)

    // If GitHub cannot list the PR files, the filter fails open and still deploys.
    h.github.prFiles.set(15, new Error('simulated outage'))
    assert.equal((await deliverPr(prPayload('opened', 15, sha('f')))).triggered, 1)
    assert.ok(await previewRow(15), 'preview still created when the file listing fails')

    // Renames list both paths: a rename out of an included path still counts
    // the previous path as changed for the filter.
    h.github.prFiles.set(16, { files: [{ filename: 'docs/guide.md', previous_filename: 'apps/web/src/moved.ts' }] })
    assert.equal((await deliverPr(prPayload('opened', 16, sha('1')))).triggered, 1)
    assert.ok(await previewRow(16))

    // Closing the PR removes the preview service, its registration and its release.
    const closed = await deliverPr(prPayload('closed', 11, sha('b')))
    assert.equal(closed.triggered, 0)
    assert.equal(await previewRow(11), undefined)
    const { rows: [deletedPreview] } = await h.schema.db.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM hosted_services WHERE id=$1', [preview11.preview_service_id])
    assert.ok(deletedPreview?.deleted_at)
  } finally {
    await h.cleanup()
  }
})

test('cancel-in-progress supersedes in-flight push deployments only when the source opts in', async () => {
  const h = await startCiCdHarness()
  try {
    const { deliver, createService, saveSource, pushPayload, resetQueued, releaseCount } = await setup(h)
    const cancelService = await createService('cancel-app')
    await saveSource(cancelService, { repository: 'acme/cancel', cancelInProgress: true, prPreviews: false })

    const push = async (after: string) => {
      const res = await deliver('push', pushPayload(after, {
        repository: 'acme/cancel', commits: [{ modified: ['src/index.ts'] }],
      }))
      assert.equal(res.statusCode, 200, res.body)
      return (res.json() as { triggered: number }).triggered
    }

    await resetQueued()
    assert.equal(await push(sha('2')), 1)
    const { rows: firstRelease } = await h.schema.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [cancelService])
    assert.equal(firstRelease[0]?.status, 'queued')
    await resetQueued()
    // Re-queue a deployment and claim it as in-flight/deploying.
    assert.equal(await push(sha('3')), 1)
    const { rows: [deploying] } = await h.schema.db.query<{ id: string }>(
      `SELECT id FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [cancelService])
    const claimed = await h.hosting.releases.claim(true)
    assert.equal(claimed?.id, deploying?.id, 'the queued release is claimed as deploying')
    assert.equal(claimed?.status, 'deploying')

    // A newer push supersedes the deploying release and queues its replacement.
    const beforeCount = await releaseCount(cancelService)
    assert.equal(await push(sha('4')), 1)
    assert.equal(await releaseCount(cancelService), beforeCount + 1)
    const { rows: [oldRelease] } = await h.schema.db.query<{ status: string; failure: string | null }>(
      'SELECT status, failure FROM hosted_releases WHERE id=$1', [deploying!.id])
    assert.equal(oldRelease?.status, 'cancelled')
    assert.equal(oldRelease?.failure, 'Superseded by a newer commit.')
    const { rows: [newRelease] } = await h.schema.db.query<{ status: string; spec: { source: { ref: string } } }>(
      `SELECT status, spec FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [cancelService])
    assert.equal(newRelease?.status, 'queued')
    assert.equal(newRelease?.spec.source.ref, sha('4'))

    // Without the opt-in, a new push while deploying is a 409 conflict for the
    // webhook (no cancellation, no replacement release).
    await resetQueued()
    const keepService = await createService('keep-app')
    await saveSource(keepService, { repository: 'acme/keep', cancelInProgress: false, prPreviews: false })
    assert.equal(await deliver('push', pushPayload(sha('5'), {
      repository: 'acme/keep', commits: [{ modified: ['src/index.ts'] }],
    })).then(r => (r.json() as { triggered: number }).triggered), 1)
    // Only the keep-app release should be queued now; claim it.
    const { rows: [keepRelease] } = await h.schema.db.query<{ id: string }>(
      `SELECT id FROM hosted_releases WHERE service_id=$1 ORDER BY created_at DESC LIMIT 1`, [keepService])
    const claimedKeep = await h.hosting.releases.claim(true)
    assert.equal(claimedKeep?.id, keepRelease?.id)
    assert.equal(claimedKeep?.status, 'deploying')
    const keepCountBefore = await releaseCount(keepService)
    const res = await deliver('push', pushPayload(sha('6'), {
      repository: 'acme/keep', commits: [{ modified: ['src/index.ts'] }],
    }))
    assert.equal(res.statusCode, 200, res.body)
    assert.equal((res.json() as { triggered: number }).triggered, 0, 'no cancel-in-progress means the webhook skips on conflict')
    assert.equal(await releaseCount(keepService), keepCountBefore)
    const { rows: [stillDeploying] } = await h.schema.db.query<{ status: string }>(
      'SELECT status FROM hosted_releases WHERE id=$1', [keepRelease!.id])
    assert.equal(stillDeploying?.status, 'deploying')
  } finally {
    await h.cleanup()
  }
})

test('PUT /source preserves autoDeploy, prPreviews and CI/CD settings when optional fields are omitted', async () => {
  const h = await startCiCdHarness()
  try {
    const { createService } = await setup(h)
    const serviceId = await createService('source-preserve')
    const initial = await h.app.inject({
      method: 'PUT', url: `/api/v1/hosting/services/${serviceId}/source`, headers: h.apiKeyHeaders,
      payload: {
        installationId: 42, repository: 'acme/web', branch: 'main', builder: 'dockerfile',
        dockerfile: 'Dockerfile', readinessPath: '/health', autoDeploy: false, prPreviews: true,
        waitForCi: true, cancelInProgress: true,
        buildPaths: ['apps/**'], ignoredPaths: ['**/*.md'],
      },
    })
    assert.equal(initial.statusCode, 200, initial.body)

    const updated = await h.app.inject({
      method: 'PUT', url: `/api/v1/hosting/services/${serviceId}/source`, headers: h.apiKeyHeaders,
      payload: { installationId: 42, repository: 'acme/web', branch: 'main' },
    })
    assert.equal(updated.statusCode, 200, updated.body)
    const source = updated.json() as {
      autoDeploy: boolean
      prPreviews: boolean
      waitForCi: boolean
      cancelInProgress: boolean
      buildPaths: string[]
      ignoredPaths: string[]
    }
    assert.equal(source.autoDeploy, false, 'omitted autoDeploy must preserve the stored value')
    assert.equal(source.prPreviews, true, 'omitted prPreviews must preserve the stored value')
    assert.equal(source.waitForCi, true)
    assert.equal(source.cancelInProgress, true)
    assert.deepEqual(source.buildPaths, ['apps/**'])
    assert.deepEqual(source.ignoredPaths, ['**/*.md'])
  } finally {
    await h.cleanup()
  }
})

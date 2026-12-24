import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  HostedDeployHookTokenSchema,
  HostedPathPatternSchema,
  hostedDeployHookToken,
  hostedPathPatternError,
} from '@corevelos/contract'
import { AppError } from '@corevelos/control-plane/errors.js'
import { readHostingEnv } from '@corevelos/control-plane/hosting/config.js'
import { evaluateCiGate, describePendingCiChecks } from '@corevelos/control-plane/hosting/ciGate.js'
import {
  changedPathsFromPullRequestFiles,
  changedPathsFromPushPayload,
  compileHostedPathFilters,
  compileHostedPathPattern,
  hasHostedPathFilters,
  matchesHostedPathFilters,
} from '@corevelos/control-plane/hosting/pathFilter.js'
import { hostedDeployHookTokenPattern, newHostedDeployHookToken, hostedDeployHookTokenHash } from '@corevelos/control-plane/hosting/deployHooks.js'

// ── Build path filter semantics ───────────────────────────────────────────

test('path filters: no configured filters match any change, including an empty commit', () => {
  const filters = { buildPaths: [], ignoredPaths: [] }
  assert.equal(hasHostedPathFilters(filters), false)
  assert.equal(matchesHostedPathFilters([], filters), true)
  assert.equal(matchesHostedPathFilters(['anything'], filters), true)
})

test('path filters: include patterns require one matching non-ignored changed file', () => {
  const filters = { buildPaths: ['apps/web/**'], ignoredPaths: [] }
  assert.equal(hasHostedPathFilters(filters), true)
  assert.equal(matchesHostedPathFilters(['apps/web/src/page.tsx'], filters), true)
  assert.equal(matchesHostedPathFilters(['apps/api/server.ts'], filters), false)
  assert.equal(matchesHostedPathFilters([], filters), false, 'an empty change with filters configured never triggers')
})

test('path filters: ignored paths win over included paths and work alone', () => {
  const withInclude = { buildPaths: ['apps/web/**'], ignoredPaths: ['apps/web/README.md', 'docs/**'] }
  assert.equal(matchesHostedPathFilters(['apps/web/README.md'], withInclude), false)
  assert.equal(matchesHostedPathFilters(['apps/web/README.md', 'apps/web/src/a.ts'], withInclude), true)

  const ignoreOnly = { buildPaths: [], ignoredPaths: ['docs/**'] }
  assert.equal(matchesHostedPathFilters(['docs/guide.md'], ignoreOnly), false)
  assert.equal(matchesHostedPathFilters(['docs/guide.md', 'src/a.ts'], ignoreOnly), true)
  assert.equal(matchesHostedPathFilters([], ignoreOnly), false, 'no changed files with filters configured never triggers')
})

test('path filters: glob wildcards stay segment-aware and match zero-directory globstars', () => {
  const matches = (pattern: string, file: string) => compileHostedPathPattern(pattern).test(file)

  assert.equal(matches('*.md', 'README.md'), true)
  assert.equal(matches('*.md', 'docs/README.md'), false, '* does not cross a slash')
  assert.equal(matches('**/*.md', 'README.md'), true, '**/ matches zero directories')
  assert.equal(matches('**/*.md', 'docs/guide/README.md'), true)
  assert.equal(matches('src/**/test/*.js', 'src/test/a.js'), true, '**/ matches zero directories in the middle')
  assert.equal(matches('src/**/test/*.js', 'src/a/b/test/unit.js'), true)
  assert.equal(matches('src/?.ts', 'src/a.ts'), true)
  assert.equal(matches('src/?.ts', 'src/ab.ts'), false, '? matches exactly one non-slash character')
  assert.equal(matches('src/[ab].ts', 'src/a.ts'), true)
  assert.equal(matches('src/[ab].ts', 'src/c.ts'), false)
  assert.equal(matches('src/[!ab].ts', 'src/c.ts'), true)
  assert.equal(matches('src/[!ab].ts', 'src/a.ts'), false)
  assert.equal(matches('src/[0-9].ts', 'src/7.ts'), true)
  assert.equal(matches('src/[0-9].ts', 'src/x.ts'), false)
  assert.equal(matches('src/[^0-9].ts', 'src/x.ts'), true)
  assert.equal(matches('frontend/**', 'frontend/src/deep/file.tsx'), true)
  assert.equal(matches('frontend/**', 'backend/src/file.tsx'), false)
  assert.equal(matches('README.md', 'readme.md'), false, 'matching stays case-sensitive like Git paths')
})

test('path filters: reused compiled matchers agree with one-shot compilation and validation rejects unsafe patterns', () => {
  const filters = { buildPaths: ['packages/[a-z]*/src/**', 'README.md'], ignoredPaths: ['**/*.snap'] }
  const compiled = compileHostedPathFilters(filters)
  assert.equal(matchesHostedPathFilters(['packages/control-plane/src/routes.ts'], filters, compiled), true)
  assert.equal(matchesHostedPathFilters(['packages/control-plane/src/__snapshots__/a.snap'], filters, compiled), false)
  assert.equal(matchesHostedPathFilters(['README.md'], filters, compiled), true)

  for (const invalid of ['', '/src/**', 'src/../secret', './src', '../x', 'a//b', 'src/', 'src/[abc', 'src/[]', 'src/[!]', 'a\\b', 'a\u0000b', 'a**b', '***']) {
    assert.ok(hostedPathPatternError(invalid), `expected ${JSON.stringify(invalid)} to be rejected`)
    assert.equal(HostedPathPatternSchema.safeParse(invalid).success, false)
    assert.throws(() => compileHostedPathPattern(invalid), (error: unknown) =>
      error instanceof AppError && error.statusCode === 400 && error.code === 'bad_request')
  }
  for (const valid of ['src/**', 'README.md', '**/*.md', 'apps/[ab]/?', 'packages/[a-z0-9_-]*/src/**', '**']) {
    assert.equal(hostedPathPatternError(valid), undefined)
    assert.equal(HostedPathPatternSchema.safeParse(valid).success, true)
  }
  assert.equal(HostedPathPatternSchema.parse('  src/**  '), 'src/**', 'patterns are trimmed')
})

test('changed file extraction: push payloads fail open when the commit list is absent or truncated', () => {
  assert.equal(changedPathsFromPushPayload({}), undefined, 'no commits field -> unknown, not empty')
  assert.equal(changedPathsFromPushPayload({ commits: [{ added: ['a'] }], size: 3 }), undefined, 'truncated push list -> unknown')
  assert.deepEqual(changedPathsFromPushPayload({ commits: [], size: 0 }), [], 'an explicit empty push changes no files')
  assert.deepEqual(
    changedPathsFromPushPayload({
      size: 2,
      commits: [
        { added: ['a.ts'], modified: ['b.ts'], removed: [] },
        { added: [], modified: ['b.ts', 'c.ts'], removed: ['old.ts'] },
      ],
    }),
    ['a.ts', 'b.ts', 'c.ts', 'old.ts'],
  )
  assert.deepEqual(changedPathsFromPushPayload({ commits: [{ added: [] }, { modified: [] }] }), [])
})

test('changed file extraction: pull request listings include both sides of a rename', () => {
  assert.deepEqual(
    changedPathsFromPullRequestFiles([
      { filename: 'apps/web/a.ts' },
      { filename: 'apps/web/new.ts', previous_filename: 'apps/web/old.ts' },
      { filename: 'apps/web/a.ts' },
    ]),
    ['apps/web/a.ts', 'apps/web/new.ts', 'apps/web/old.ts'],
  )
})

// ── Wait-for-CI verdict rules ─────────────────────────────────────────────

const base = {
  nowMs: 1_000_000,
  createdAtMs: 1_000_000 - 120_000, // two minutes old
  deadlineAtMs: 1_000_000 + 3_600_000,
  graceMs: 60_000,
  incomplete: false,
}

test('CI gate: no checks waits through the grace window then passes as nothing to wait for', () => {
  const fresh = evaluateCiGate({ ...base, checkRuns: [], commitStatuses: [], nowMs: base.createdAtMs + 1_000 })
  assert.equal(fresh.state, 'pending')
  assert.match(fresh.reason, /Waiting for GitHub checks to start/)

  const settled = evaluateCiGate({ ...base, checkRuns: [], commitStatuses: [] })
  assert.equal(settled.state, 'passed')
  assert.match(settled.reason, /No GitHub checks are configured/)
})

test('CI gate: pending checks wait, and a deadline turns waiting into a timeout failure', () => {
  const running = evaluateCiGate({
    ...base,
    checkRuns: [{ name: 'build', status: 'in_progress', conclusion: null }],
    commitStatuses: [],
  })
  assert.equal(running.state, 'pending')
  assert.match(running.reason, /Waiting for 1 GitHub check to complete/)

  const timedOut = evaluateCiGate({
    ...base,
    nowMs: base.deadlineAtMs,
    checkRuns: [{ name: 'build', status: 'in_progress', conclusion: null }],
    commitStatuses: [],
  })
  assert.equal(timedOut.state, 'failed')
  assert.match(timedOut.reason, /Timed out waiting for GitHub checks/)

  const noStartTimeout = evaluateCiGate({
    ...base,
    nowMs: base.deadlineAtMs,
    checkRuns: [],
    commitStatuses: [],
    graceMs: 60_000,
  })
  // Nothing appeared and the deadline passed: nothing to wait for, but the
  // gate still reports the timeout deterministically.
  assert.equal(noStartTimeout.state, 'failed')
  assert.match(noStartTimeout.reason, /Timed out waiting for GitHub checks to start/)
})

test('CI gate: failing check runs and failing commit statuses fail with the failing context names', () => {
  const runFailure = evaluateCiGate({
    ...base,
    checkRuns: [
      { name: 'unit', status: 'completed', conclusion: 'success' },
      { name: 'lint', status: 'completed', conclusion: 'failure' },
      { name: 'e2e', status: 'completed', conclusion: 'timed_out' },
    ],
    commitStatuses: [],
  })
  assert.equal(runFailure.state, 'failed')
  assert.match(runFailure.reason, /GitHub checks failed: lint, e2e\./)

  const statusFailure = evaluateCiGate({
    ...base,
    checkRuns: [],
    commitStatuses: [
      { context: 'corevelos / app', state: 'failure' },
      { context: 'ci/tests', state: 'error' },
    ],
  })
  assert.equal(statusFailure.state, 'failed')
  assert.match(statusFailure.reason, /GitHub checks failed: ci\/tests\./, 'our own commit status is ignored')
})

test('CI gate: all checks must be complete and successful; neutral and skipped are non-blocking', () => {
  const passed = evaluateCiGate({
    ...base,
    checkRuns: [
      { name: 'unit', status: 'completed', conclusion: 'success' },
      { name: 'docs', status: 'completed', conclusion: 'skipped' },
      { name: 'notice', status: 'completed', conclusion: 'neutral' },
    ],
    commitStatuses: [{ context: 'ci/tests', state: 'success' }],
  })
  assert.equal(passed.state, 'passed')

  const pendingStatus = evaluateCiGate({
    ...base,
    checkRuns: [{ name: 'unit', status: 'completed', conclusion: 'success' }],
    commitStatuses: [{ context: 'ci/tests', state: 'pending' }],
  })
  assert.equal(pendingStatus.state, 'pending')
  assert.match(pendingStatus.reason, /Waiting for 1 GitHub check/)
})

test('CI gate: cancelled checks fail only when no other check or status succeeded', () => {
  const cancelledAlone = evaluateCiGate({
    ...base,
    checkRuns: [{ name: 'build', status: 'completed', conclusion: 'cancelled' }],
    commitStatuses: [],
  })
  assert.equal(cancelledAlone.state, 'failed')
  assert.match(cancelledAlone.reason, /cancelled before any succeeded: build/)

  const cancelledWithSuccess = evaluateCiGate({
    ...base,
    checkRuns: [
      { name: 'build', status: 'completed', conclusion: 'cancelled' },
      { name: 'unit', status: 'completed', conclusion: 'success' },
    ],
    commitStatuses: [],
  })
  assert.equal(cancelledWithSuccess.state, 'passed')

  const cancelledWithStatusSuccess = evaluateCiGate({
    ...base,
    checkRuns: [{ name: 'build', status: 'completed', conclusion: 'cancelled' }],
    commitStatuses: [{ context: 'ci/tests', state: 'success' }],
  })
  assert.equal(cancelledWithStatusSuccess.state, 'passed')
})

test('CI gate: the control plane own commit statuses never hold or fail a gate', () => {
  const verdict = evaluateCiGate({
    ...base,
    checkRuns: [],
    commitStatuses: [
      { context: 'corevelos / acme-web', state: 'pending' },
      { context: 'corevelos / acme-web (preview)', state: 'failure' },
    ],
  })
  assert.equal(verdict.state, 'passed')
})

test('CI gate: incomplete or unverifiable check listings stay pending until the deadline', () => {
  const incomplete = evaluateCiGate({ ...base, checkRuns: [], commitStatuses: [], incomplete: true })
  assert.equal(incomplete.state, 'pending')
  assert.match(incomplete.reason, /more checks than could be listed/)

  const incompleteTimedOut = evaluateCiGate({
    ...base, nowMs: base.deadlineAtMs, checkRuns: [], commitStatuses: [], incomplete: true,
  })
  assert.equal(incompleteTimedOut.state, 'failed')

  const unknownConclusion = evaluateCiGate({
    ...base,
    checkRuns: [{ name: 'custom', status: 'completed', conclusion: null }],
    commitStatuses: [],
  })
  assert.equal(unknownConclusion.state, 'pending')

  const unknownAtDeadline = evaluateCiGate({
    ...base,
    nowMs: base.deadlineAtMs,
    checkRuns: [{ name: 'custom', status: 'completed', conclusion: null }],
    commitStatuses: [],
  })
  assert.equal(unknownAtDeadline.state, 'failed')
})

test('describePendingCiChecks lists pending check runs and non-corevelos statuses', () => {
  const description = describePendingCiChecks({
    checkRuns: [
      { name: 'build', status: 'in_progress', conclusion: null },
      { name: 'done', status: 'completed', conclusion: 'success' },
    ],
    commitStatuses: [
      { context: 'ci/tests', state: 'pending' },
      { context: 'corevelos / app', state: 'pending' },
      { context: 'ci/done', state: 'success' },
    ],
  })
  assert.equal(description, 'build, ci/tests')
})

test('wait-for-CI configuration defaults to a 60s grace window and a 2-hour deadline, and stays tunable', () => {
  const base = {
    HOSTING_ENABLED: 'true',
    HOSTING_DOMAIN: 'apps.example.com',
    HOSTING_CONNECT_HOST: 'connect.apps.example.com',
    HOSTING_EDGE_TOKEN: 'x'.repeat(43),
    HOSTING_DNS_MODE: 'wildcard',
  }
  const defaults = readHostingEnv(base)!
  assert.equal(defaults.HOSTING_CI_WAIT_GRACE_SECONDS, 60)
  assert.equal(defaults.HOSTING_CI_WAIT_TIMEOUT_SECONDS, 7200)
  const tuned = readHostingEnv({
    ...base,
    HOSTING_CI_WAIT_GRACE_SECONDS: '0',
    HOSTING_CI_WAIT_TIMEOUT_SECONDS: '120',
  })!
  assert.equal(tuned.HOSTING_CI_WAIT_GRACE_SECONDS, 0)
  assert.equal(tuned.HOSTING_CI_WAIT_TIMEOUT_SECONDS, 120)
})

// ── Deploy hook token helpers ─────────────────────────────────────────────

test('hostedDeployHookToken accepts bare tokens and extracts them from full deploy hook URLs only', () => {
  const token = 'a'.repeat(43)
  assert.equal(hostedDeployHookToken(token), token)
  assert.equal(hostedDeployHookToken(`  ${token}  `), token)
  assert.equal(hostedDeployHookToken(`https://api.corevelos.com/api/v1/hosting/deploy-hooks/${token}`), token)
  assert.equal(hostedDeployHookToken(`http://localhost:8787/api/v1/hosting/deploy-hooks/${token}/`), token)
  assert.equal(hostedDeployHookToken(`https://api.corevelos.com/deploy-hooks/${token}?source=ci#run`), token)
  assert.equal(
    hostedDeployHookToken(`https://api.corevelos.com/api/v1/hosting/deploy-hooks/${encodeURIComponent(token)}`),
    token,
  )
  // The host is never trusted or returned; only the token leaving the final path segment is.
  assert.equal(hostedDeployHookToken('https://evil.example/deploy-hooks/not-our-route'), undefined)

  for (const invalid of [
    '',
    'a'.repeat(42),
    'a'.repeat(44),
    `${token}/extra`,
    'a'.repeat(42) + '!',
    '/deploy-hooks/' + token,
    `https://api.corevelos.com/api/v1/hosting/other/${token}`,
    `https://api.corevelos.com/deploy-hooks/${token}/extra`,
  ]) {
    assert.equal(hostedDeployHookToken(invalid), undefined, `should reject ${JSON.stringify(invalid)}`)
  }
  assert.equal(HostedDeployHookTokenSchema.safeParse(token).success, true)
  assert.equal(HostedDeployHookTokenSchema.safeParse('short').success, false)
})

test('deploy hook tokens are 256-bit URL-safe secrets stored only as SHA-256 digests', () => {
  const token = newHostedDeployHookToken()
  assert.match(token, hostedDeployHookTokenPattern)
  assert.equal(token.length, 43)
  const other = newHostedDeployHookToken()
  assert.notEqual(token, other)
  const digest = hostedDeployHookTokenHash(token)
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(hostedDeployHookTokenHash(token), digest)
  assert.notEqual(hostedDeployHookTokenHash(other), digest)
})

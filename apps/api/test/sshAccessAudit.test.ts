import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseSshAccessAudit } from '@corevelos/control-plane/services/cubeSandbox.js'

test('SSH audit parser: active sessions, accepted and failed logins, invalid-user folding and recent cap', () => {
  const noLog = parseSshAccessAudit('COREVELOS_SSH_ACTIVE=1\nCOREVELOS_SSH_LOG=0\n')
  assert.deepEqual(noLog, {
    activeSessions: 1,
    logAvailable: false,
    accepted: 0,
    failed: 0,
    recent: [],
  })

  const parsed = parseSshAccessAudit(
    [
      'COREVELOS_SSH_ACTIVE=2',
      'COREVELOS_SSH_LOG=1',
      'Accepted publickey for corevelos from 127.0.0.1 port 40000 ssh2: ED25519 SHA256:AAAA',
      'Failed publickey for invalid user bob from 127.0.0.1 port 40001 ssh2: ED25519 SHA256:BBBB',
      'Failed password for corevelos from 127.0.0.1 port 40002',
      'Invalid user mallory from 127.0.0.1 port 40003',
      'Connection closed by invalid user mallory 127.0.0.1 port 40003',
      'COREVELOS_SSH_LOG_END',
    ].join('\n'),
  )
  assert.equal(parsed.activeSessions, 2)
  assert.equal(parsed.logAvailable, true)
  assert.equal(parsed.accepted, 1)
  assert.equal(parsed.failed, 3)
  assert.equal(parsed.recent.length, 4)
  assert.deepEqual(parsed.recent[0], {
    event: 'accepted',
    user: 'corevelos',
    fingerprint: 'SHA256:AAAA',
    source: '127.0.0.1',
    reason: 'publickey',
  })
  assert.deepEqual(parsed.recent[1], {
    event: 'failed',
    user: 'bob',
    fingerprint: 'SHA256:BBBB',
    source: '127.0.0.1',
    reason: 'invalid-user-publickey',
  })
  assert.equal(parsed.recent[2]?.reason, 'password')
  assert.equal(parsed.recent[3]?.reason, 'invalid-user')

  // Matched Invalid user + Failed publickey for the same connection counts once.
  const folded = parseSshAccessAudit(
    [
      'COREVELOS_SSH_ACTIVE=1',
      'COREVELOS_SSH_LOG=1',
      'Invalid user mallory from 127.0.0.1 port 40003',
      'Failed publickey for invalid user mallory from 127.0.0.1 port 40003 ssh2: ED25519 SHA256:CCCC',
      'COREVELOS_SSH_LOG_END',
    ].join('\n'),
  )
  assert.equal(folded.failed, 1)
  assert.equal(folded.recent.length, 1)
  assert.equal(folded.recent[0]?.reason, 'invalid-user-publickey')

  // Recent events are capped; totals still cover every parsed line.
  const many = [
    'COREVELOS_SSH_ACTIVE=0',
    'COREVELOS_SSH_LOG=1',
    ...Array.from(
      { length: 25 },
      (_, index) =>
        `Accepted publickey for corevelos from 127.0.0.1 port ${41000 + index} ssh2: ED25519 SHA256:K${index}`,
    ),
    'COREVELOS_SSH_LOG_END',
  ].join('\n')
  const capped = parseSshAccessAudit(many)
  assert.equal(capped.accepted, 25)
  assert.equal(capped.recent.length, 20)
  assert.equal(capped.recent[0]?.fingerprint, 'SHA256:K5')
  assert.equal(capped.recent[19]?.fingerprint, 'SHA256:K24')

  // Garbage/empty payloads degrade to zero counts instead of throwing.
  assert.deepEqual(parseSshAccessAudit(''), {
    activeSessions: 0,
    logAvailable: false,
    accepted: 0,
    failed: 0,
    recent: [],
  })
})

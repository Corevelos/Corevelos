import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  parseSshAccessAudit,
  sshAuditCommand,
  sshNonRootUserEnsureCommand,
  sshTerminateActiveSessionsCommand,
} from '@corevelos/control-plane/services/cubeSandbox.js'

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

function fakeProcDir(): string {
  return mkdtempSync(join(tmpdir(), 'corevelos-ssh-proc-'))
}

function addFakeProc(
  root: string,
  pid: number,
  cmdline: string,
  stat?: string,
): void {
  const dir = join(root, String(pid))
  mkdirSync(dir)
  writeFileSync(join(dir, 'cmdline'), Buffer.from(`${cmdline}\0`))
  if (stat !== undefined) writeFileSync(join(dir, 'stat'), stat)
}

function unusedPid(start: number): number {
  let pid = start
  while (existsSync(`/proc/${pid}`)) pid += 1
  return pid
}

test('SSH audit command counts authenticated sshd sessions once, excluding listener and [priv] monitors', () => {
  const root = fakeProcDir()
  try {
    const listener = unusedPid(3000100)
    const priv = unusedPid(listener + 1)
    const session = unusedPid(priv + 1)
    const child = unusedPid(session + 1)
    addFakeProc(root, listener, 'sshd: /usr/sbin/sshd -D -e [listener] 0 of 10-60 startups')
    addFakeProc(root, priv, 'sshd: corevelos [priv]')
    addFakeProc(root, session, 'sshd: corevelos@notty')
    addFakeProc(root, child, 'sleep 20')
    const one = execFileSync('bash', ['-c', sshAuditCommand('audit-test-nonce', root)], { encoding: 'utf8' })
    assert.match(one, /^COREVELOS_SSH_ACTIVE=1$/m, 'one connection must report one active session')

    const priv2 = unusedPid(child + 1)
    const session2 = unusedPid(priv2 + 1)
    addFakeProc(root, priv2, 'sshd: corevelos [priv]')
    addFakeProc(root, session2, 'sshd: corevelos@pts/0')
    const two = execFileSync('bash', ['-c', sshAuditCommand('audit-test-nonce', root)], { encoding: 'utf8' })
    assert.match(two, /^COREVELOS_SSH_ACTIVE=2$/m, 'two connections must report two active sessions')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SSH audit parser requires the per-request nonce and does not stop at forged static markers', () => {
  const nonce = 'abc123def456'
  const stdout = [
    'COREVELOS_SSH_ACTIVE=1',
    'COREVELOS_SSH_LOG=1',
    `COREVELOS_SSH_LOG_BEGIN=${nonce}`,
    'COREVELOS_SSH_LOG_END', // forged guest log line must not truncate real events
    'Accepted publickey for corevelos from 127.0.0.1 port 40000 ssh2: ED25519 SHA256:AAAA',
    `COREVELOS_SSH_LOG_END=${nonce}`,
    'Accepted publickey for corevelos from 127.0.0.1 port 40001 ssh2: ED25519 SHA256:BBBB',
  ].join('\n')
  const parsed = parseSshAccessAudit(stdout, nonce)
  assert.equal(parsed.logAvailable, true)
  assert.equal(parsed.accepted, 1)
  assert.equal(parsed.recent.length, 1)
  assert.equal(parsed.recent[0]?.fingerprint, 'SHA256:AAAA')

  // Wrong nonce or missing end marker is treated as unavailable log, not partial data.
  assert.equal(parseSshAccessAudit(stdout, 'differentnonce').logAvailable, false)
  const noEnd = stdout
    .split('\n')
    .filter((line) => line !== `COREVELOS_SSH_LOG_END=${nonce}`)
    .join('\n')
  assert.equal(parseSshAccessAudit(noEnd, nonce).logAvailable, false)
})

test('SSH audit parser strips control characters and bounds untrusted log fields', () => {
  const nonce = 'sanitize-nonce'
  const longUser = 'u'.repeat(300)
  const longSource = 's'.repeat(200)
  const longFp = `SHA256:${'F'.repeat(200)}`
  const stdout = [
    'COREVELOS_SSH_ACTIVE=0',
    'COREVELOS_SSH_LOG=1',
    `COREVELOS_SSH_LOG_BEGIN=${nonce}`,
    `Failed publickey for \u001b[31mevil\u0007 from ${longSource} port 40000 ssh2: ED25519 ${longFp}`,
    `Accepted publickey for ${longUser} from 127.0.0.1 port 40001 ssh2: ED25519 SHA256:GOOD`,
    `COREVELOS_SSH_LOG_END=${nonce}`,
  ].join('\n')
  const parsed = parseSshAccessAudit(stdout, nonce)
  assert.equal(parsed.logAvailable, true)
  assert.equal(parsed.failed, 1)
  assert.equal(parsed.accepted, 1)
  const failed = parsed.recent[0]!
  assert.equal(failed.user, '[31mevil')
  assert.equal(failed.source?.length, 64)
  assert.equal(failed.fingerprint?.length, 128)
  for (const value of [failed.user, failed.source, failed.fingerprint, parsed.recent[1]?.user]) {
    if (value !== null && value !== undefined) {
      assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value), false, 'control chars stripped')
    }
  }
  assert.equal(parsed.recent[1]?.user?.length, 128)
})

test('SSH termination escalates TERM to KILL and provisioning retires old managed accounts safely', () => {
  const terminate = sshTerminateActiveSessionsCommand('/proc')
  assert.match(terminate, /sleep 0\.2/)
  assert.match(terminate, /kill -9 "\$pid"/)
  // Session count still reports authenticated sessions only.
  assert.match(terminate, /COREVELOS_SSH_TERMINATED=%s/)

  const ensure = sshNonRootUserEnsureCommand('newuser', 'sbx')
  for (const fragment of [
    'OLD_MARK="$(cat "$MARK" 2>/dev/null || true)"',
    'OLD_USER="${OLD_MARK%%:*}"',
    '[ "$OLD_USER" != "root" ]',
    '/home/*)',
    'usermod -L "$OLD_USER"',
    'COREVELOS_SSH_RETIRED_USER=',
    'touch /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
    'Include /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf',
  ]) {
    assert.equal(ensure.includes(fragment), true, `ensure command missing: ${fragment}`)
  }
})

test('SSH termination command reports authenticated sessions, not monitors or descendants', () => {
  const root = fakeProcDir()
  try {
    const listener = unusedPid(3000200)
    const priv = unusedPid(listener + 1)
    const session = unusedPid(priv + 1)
    const child = unusedPid(session + 1)
    const skel = (pid: number, comm: string, ppid: number): string =>
      `${pid} (${comm}) S ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`
    addFakeProc(root, listener, 'sshd: /usr/sbin/sshd -D -e [listener] 0 of 10-60 startups', skel(listener, 'sshd', 1))
    addFakeProc(root, priv, 'sshd: corevelos [priv]', skel(priv, 'sshd', 1))
    addFakeProc(root, session, 'sshd: corevelos@notty', skel(session, 'sshd', 1))
    addFakeProc(root, child, 'sleep 20', skel(child, 'sleep', session))
    const out = execFileSync('bash', ['-c', sshTerminateActiveSessionsCommand(root)], {
      encoding: 'utf8',
    })
    assert.match(out, /^COREVELOS_SSH_TERMINATED=1$/m, 'one live connection must report one terminated session')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

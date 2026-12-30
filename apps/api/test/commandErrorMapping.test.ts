import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AppError, mapSdkError } from '@corevelos/control-plane/errors.js'
import { E2bSandboxDriver } from '@corevelos/control-plane/services/e2bDriver.js'

const controlPlaneRequire = createRequire(
  fileURLToPath(new URL('../../../packages/control-plane/package.json', import.meta.url)),
)
const { SandboxNotRunningError, SandboxUnreachableError, TimeoutError } = controlPlaneRequire('e2b') as {
  SandboxNotRunningError: new (message?: string) => Error
  SandboxUnreachableError: new (message?: string) => Error
  TimeoutError: new (message?: string) => Error
}

const CLOUDFLARE_502 =
  '<!DOCTYPE html><html><head><title>corevelos.com | 502: Bad gateway</title></head>' +
  '<body><div id="cf-error-details">Cloudflare</div></body></html>'

function driverWithSandbox(sandbox: unknown): E2bSandboxDriver {
  const driver = new E2bSandboxDriver({ requestTimeoutMs: 5_000, maxBufferedGuestBytes: 128 * 1024 * 1024 })
  ;(driver as unknown as { resolve: () => Promise<unknown> }).resolve = async () => sandbox
  return driver
}

function completedHandle(pid = 1) {
  return {
    pid,
    wait: async () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }),
    kill: async () => true,
    disconnect: async () => {},
  }
}

test('maps guest-unreachable and not-running SDK errors to accurate retryable/non-retryable responses', () => {
  const unreachable = mapSdkError(new SandboxUnreachableError('sandbox port not open'), 'run command in sandbox sbx-1')
  assert.equal(unreachable.statusCode, 503)
  assert.equal(unreachable.code, 'upstream_unavailable')
  assert.equal(unreachable.retryAfterSeconds, 1)
  assert.deepEqual(unreachable.details, { source: 'sandbox_guest_agent' })

  const notRunning = mapSdkError(new SandboxNotRunningError('sandbox was killed'), 'run command in sandbox sbx-1')
  assert.equal(notRunning.statusCode, 409)
  assert.equal(notRunning.code, 'sandbox_not_running')

  const gateway = mapSdkError(new TimeoutError(CLOUDFLARE_502), 'run command in sandbox sbx-1')
  assert.equal(gateway.statusCode, 503)
  assert.equal(gateway.code, 'upstream_unavailable')
  assert.equal(gateway.retryAfterSeconds, 2)
  assert.deepEqual(gateway.details, { source: 'sandbox_guest_gateway', upstreamStatus: 502 })
  assert.doesNotMatch(gateway.message, /<html|cloudflare/i)
})

test('retries a transient guest-gateway failure only while starting a command', async () => {
  let starts = 0
  const driver = driverWithSandbox({
    commands: {
      run: async () => {
        starts += 1
        if (starts === 1) throw new TimeoutError(CLOUDFLARE_502)
        return completedHandle()
      },
    },
  })
  const result = await driver.runCommand('sbx_retry_start', { command: 'echo ok', timeoutMs: 30_000 })
  assert.equal(result.stdout, 'ok\n')
  assert.equal(starts, 2)

  let waitStarts = 0
  const waitDriver = driverWithSandbox({
    commands: {
      run: async () => {
        waitStarts += 1
        return {
          ...completedHandle(2),
          wait: async () => { throw new SandboxUnreachableError('connection lost mid-command') },
        }
      },
    },
  })
  await assert.rejects(
    () => waitDriver.runCommand('sbx_wait_failure', { command: 'echo ok', timeoutMs: 30_000 }),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 503 && error.code === 'upstream_unavailable',
  )
  assert.equal(waitStarts, 1, 'a command already acknowledged must not be retried blindly')

  let unreachableStarts = 0
  const unreachableDriver = driverWithSandbox({
    commands: {
      run: async () => {
        unreachableStarts += 1
        if (unreachableStarts === 1) throw new SandboxUnreachableError('sandbox port not open')
        return completedHandle()
      },
    },
  })
  const unreachableResult = await unreachableDriver.runCommand('sbx_unreachable_retry', { command: 'echo ok', timeoutMs: 30_000 })
  assert.equal(unreachableResult.stdout, 'ok\n')
  assert.equal(unreachableStarts, 2, 'a start-phase unreachable error must be retried before acknowledgement')
})

test('does not retry a start RPC that confirms the sandbox is gone', async () => {
  let starts = 0
  const driver = driverWithSandbox({
    commands: {
      run: async () => {
        starts += 1
        throw new SandboxNotRunningError('sandbox was killed')
      },
    },
  })
  await assert.rejects(
    () => driver.runCommand('sbx_gone_start', { command: 'echo ok', timeoutMs: 30_000 }),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 409 && error.code === 'sandbox_not_running',
  )
  assert.equal(starts, 1, 'a confirmed dead sandbox must not be retried as a transient failure')
})

test('keeps genuine command timeouts as 408 without retrying the start RPC', async () => {
  let starts = 0
  const driver = driverWithSandbox({
    commands: {
      run: async () => {
        starts += 1
        throw new TimeoutError('command timed out after 1000ms')
      },
    },
  })
  await assert.rejects(
    () => driver.runCommand('sbx_real_timeout', { command: 'sleep 10', timeoutMs: 1_000 }),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 408 && error.code === 'request_timeout',
  )
  assert.equal(starts, 1)
})

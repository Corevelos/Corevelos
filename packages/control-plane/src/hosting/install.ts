import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { HostingConnector } from '@corevelos/contract'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { AppError, conflict } from '../errors.js'

export const connectorSource = new URL('../../deploy/corevelos-hosting-connector.py', import.meta.url)

/**
 * Resolves a build-time binary deploy asset (`hosting-websockets.whl`,
 * `hosted-env-exec-amd64`, etc.). Checks `COREVELOS_DEPLOY_ASSETS_DIR`,
 * the package-local `deploy/` directory (used in Docker images), and
 * monorepo `apps/api/deploy/` fallback for local development/tests.
 */
export function resolveDeployAssetPath(filename: string): string {
  const candidates = [
    ...(process.env.COREVELOS_DEPLOY_ASSETS_DIR ? [join(process.env.COREVELOS_DEPLOY_ASSETS_DIR, filename)] : []),
    fileURLToPath(new URL(`../../deploy/${filename}`, import.meta.url)),
    fileURLToPath(new URL(`../../../../apps/api/deploy/${filename}`, import.meta.url)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

export function guestTransportInterrupted(error: unknown) {
  return error instanceof AppError && ['upstream_unavailable', 'upstream_error', 'sandbox_timeout', 'request_timeout'].includes(error.code)
}

export class LocalReadinessTimeoutError extends Error {
  constructor(port: number) {
    super(`The app did not pass readiness on port ${port} before the deployment deadline.`)
    this.name = 'LocalReadinessTimeoutError'
  }
}

export async function preparePublisher(sandboxes: CubeSandboxService, actor: AuthenticatedUser, sandboxId: string, port: number,
  options: { waitSeconds?: number, signal?: AbortSignal, upstreamHost?: 'loopback' | 'interface' } = {}) {
  const artifacts = await Promise.all([
    readFile(connectorSource),
    readFile(resolveDeployAssetPath('hosting-websockets.whl')),
  ]).catch(() => {
    throw new AppError(503, 'upstream_unavailable', 'The managed connector is missing from this release. Use the manual connector or contact support.')
  })
  const path = `/tmp/corevelos-hosting-${randomUUID()}`
  const run = (command: string, envs?: Record<string, string>, timeoutMs = 10_000) =>
    sandboxes.runCommand(actor, sandboxId, { command, envs, timeoutMs, background: false, stdin: false }, options.signal)
  const ready = await run(`python3 -c 'import sys; assert sys.version_info >= (3, 11)' && umask 077 && mkdir ${path}`)
  if (ready.exitCode !== 0) throw conflict('The managed connector needs Python 3.11 or newer in the sandbox.')
  if (options.waitSeconds === undefined) {
    const listener = await run(`python3 -c 'import socket; socket.create_connection(("127.0.0.1", ${port}), 2).close()'`)
    if (listener.exitCode !== 0) throw conflict(`Start the application in the sandbox on port ${port} before attaching.`)
  }
  await sandboxes.uploadFile(actor, sandboxId, `${path}/connector.py`, artifacts[0])
  await sandboxes.uploadFile(actor, sandboxId, `${path}/websockets.whl`, artifacts[1])
  const upstreamFlag = options.upstreamHost === 'interface' ? ' --upstream-host interface' : ''
  return async (config: HostingConnector) => {
    const waitSeconds = options.waitSeconds ?? 10
    const result = await run(`set -eu
umask 077
cd ${path}
printf '%s' "$COREVELOS_HOSTING_CONFIG" > connector.json
unset COREVELOS_HOSTING_CONFIG
nohup env PYTHONPATH=${path}/websockets.whl python3 connector.py publish --config connector.json --ready-file ready${upstreamFlag} > connector.log 2>&1 < /dev/null &
pid=$!
remaining=${waitSeconds}
while test "$remaining" -gt 0; do
  if test -f ready; then exit 0; fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
  remaining=$((remaining - 1))
done
kill "$pid" 2>/dev/null || true
if test -f local-ready; then exit 1; fi
exit 42`, { COREVELOS_HOSTING_CONFIG: JSON.stringify(config) }, (waitSeconds + 8) * 1000)
    if (result.exitCode === 42) {
      throw new LocalReadinessTimeoutError(port)
    }
    if (result.exitCode !== 0) {
      throw new AppError(503, 'upstream_unavailable', 'The connector could not reach the hosting gateway. Check sandbox egress and retry attaching.')
    }
  }
}

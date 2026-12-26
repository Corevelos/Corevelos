import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { HostedBuiltImageSchema, HostedRailpackInfoSchema, type HostedBuiltImage } from '@corevelos/contract'
import { z } from 'zod'
import { AppError, conflict, SandboxPlacementRefused } from '../errors.js'
import type { BuildEntitlementsPolicy } from '../ports/policy.js'
import type { AuthActor } from '../ports/auth.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import type { HostingConfig } from './config.js'
import { hostedBuildActor, hostedBuildSeconds, hostedReleaseActor, hostedSandboxStart, type ReleaseWork } from './releases.js'
import { guestTransportInterrupted } from './install.js'
import type { HostingService } from './service.js'

const root = '/var/lib/corevelos-build'
const auth = '/dev/shm/corevelos-build-registry'
const gitAuth = '/dev/shm/corevelos-build-git'
const buildEnv = '/dev/shm/corevelos-build-env'
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const progress = z.object({
  phase: z.enum(['checkout', 'build', 'built', 'published', 'failed']),
  reason: z.string().max(512).optional(),
  commit: z.string().optional(),
  builder: z.string().optional(),
  digest: digest.optional(),
  railpack: z.unknown().optional(),
})

export class SourceBuildError extends Error {}

const defaultBuilderUnreachableMs = 180_000
const defaultBuilderPollTimeoutMs = 15_000
const transientBuilderProvisioningPattern = /CubeMaster returned error code|Input\/output error/i

function isTransientBuilderProvisioningError(error: unknown): boolean {
  return error instanceof Error
    && !(error instanceof SandboxPlacementRefused)
    && transientBuilderProvisioningPattern.test(error.message)
}

export async function buildHostedSource(settings: HostingConfig, hosting: HostingService, sandboxes: CubeSandboxService,
  release: ReleaseWork, actor: AuthActor, signal: AbortSignal,
  destroy: (id: string) => Promise<void>, buildPolicy?: BuildEntitlementsPolicy | null,
  maxSandboxTimeoutSeconds = 86_400, options?: { unreachableTimeoutMs?: number; pollIntervalMs?: number }): Promise<HostedBuiltImage | undefined> {
  const { HOSTING_BUILD_TEMPLATE: template, HOSTING_BUILD_REGISTRY_NAMESPACE: namespace,
    HOSTING_BUILD_RAILPACK_FRONTEND: frontend } = settings
  if (!template || !namespace || !frontend || release.spec.source.kind !== 'github') {
    throw new SourceBuildError('GitHub source builds are unavailable.')
  }
  const registry = namespace.split('/')[0]!
  const repository = `${namespace}/${release.service_id.replace('_', '-')}`
  if (!await hosting.registries.hasCredentials(release.service_id, repository)) {
    throw new SourceBuildError(`Set this service’s credentials for ${registry} before building.`)
  }
  const githubSource = release.spec.source
  let gitToken: string | undefined
  if (githubSource.installationId) {
    const repoName = githubSource.repository.split('/')[1]!
    try {
      gitToken = await hosting.gitHubInstallationToken(release.project_id, githubSource.installationId, repoName)
    } catch {
      throw new SourceBuildError('GitHub access for this repository is unavailable or disconnected. Reconnect GitHub and retry.')
    }
  }
  signal.throwIfAborted()
  // Build-time variables reach BuildKit only as secrets; they are never baked into image layers.
  let buildEnvironment: Array<{ name: string, kind: 'variable' | 'secret', value: string }>
  try {
    buildEnvironment = (await hosting.environment.runtimeValues(release.service_id, release.environment_revision_id))
      .map(({ name, kind, value }) => ({ name, kind, value }))
  } catch {
    throw new SourceBuildError('The release environment could not be loaded. Check the revision and encryption key.')
  }
  const previous = githubSource.builder === 'dockerfile' ? []
    : await hosting.releases.previousRailpackPackages(release.service_id, release.id)
  const script = await readFile(new URL('../../deploy/corevelos-hosted-build.py', import.meta.url))
  const started = Date.now()
  const deadline = Math.min(started + Math.min(hostedBuildSeconds, maxSandboxTimeoutSeconds) * 1000,
    release.build_claim_until?.getTime() ?? Infinity)
  const lifetime = Math.floor((deadline - started) / 1000)
  if (lifetime < 240) throw new SourceBuildError('The builder needs a sandbox lifetime of at least four minutes.')
  const record = (sandboxId: string) => hosting.releases.recordBuilder(release, sandboxId)
  const builderActor = hostedReleaseActor in actor ? {
    ...actor,
    [hostedBuildActor]: true as const,
    [hostedSandboxStart]: {
      notAfter: deadline, record, storageMib: 10 * 1024,
      beforeBoot: async () => {
        try {
          signal.throwIfAborted()
          await hosting.releases.startBuild(release, deadline, buildPolicy)
        } catch (error) {
          if (error instanceof AppError) throw new SourceBuildError(error.message)
          throw error
        }
      },
      discarded: (sandboxId: string) => hosting.releases.forgetBuilder(release.id, sandboxId),
    },
  } : actor
  let sandboxId: string
  for (let attempt = 1; ; attempt += 1) {
    try {
      ({ sandboxId } = await sandboxes.createSandbox(builderActor, {
        template, projectId: release.project_id, exposure: 'restricted', autoPause: false,
        timeoutSeconds: lifetime, metadata: { corevelosHostedRelease: release.id },
      }, true))
      break
    } catch (error) {
      // A definite scheduler refusal never created a builder or ran user code.
      if (error instanceof SandboxPlacementRefused) {
        await hosting.releases.waivePlacementRefusal(release)
        throw error
      }
      // Cubestor NVMe attach failures are transient node-level faults. Retry a
      // bounded number of times before consuming the build attempt.
      if (attempt >= 3 || signal.aborted || !isTransientBuilderProvisioningError(error)) throw error
      if (!await hosting.releases.ownsDeployment(release)) return
      await delay(1_000 * attempt, undefined, { signal })
    }
  }
  try {
    if (!await record(sandboxId)) return
    const run = (command: string, timeoutMs = 8000) =>
      sandboxes.runCommand(actor, sandboxId, { command, timeoutMs, background: false, stdin: false }, signal)
    const write = (path: string, contents: Buffer) => sandboxes.uploadFile(actor, sandboxId, path, contents)
    const bootDeadline = Math.min(deadline, Date.now() + 30_000)
    while (true) {
      try {
        const prepare = await run(`umask 077 && mkdir -p ${root} /run/corevelos-build`)
        if (prepare.exitCode !== 0) throw conflict('The build sandbox could not prepare its working directory.')
        break
      } catch (error) {
        signal.throwIfAborted()
        if (!guestTransportInterrupted(error)) throw error
        if (Date.now() >= bootDeadline) throw new SourceBuildError('The builder guest did not become reachable.')
        if (!await hosting.releases.ownsDeployment(release)) return
        await delay(600, undefined, { signal })
      }
    }
    await write(`${root}/worker.py`, script)
    const { installationId: _ignoredInstallation, ...sourceSpec } = githubSource
    const buildSeconds = Math.floor((deadline - Date.now()) / 1000) - 170
    if (buildSeconds <= 0) throw new SourceBuildError('The builder ran out of time before it could start the build.')
    const cacheRef = settings.HOSTING_BUILD_CACHE_ENABLED !== 'false' ? `${repository}:buildcache` : undefined
    await write(`${root}/spec.json`, Buffer.from(JSON.stringify({
      source: sourceSpec, frontend, target: `${repository}:${release.id}`, buildSeconds,
      hasRuntimeCommand: release.spec.command !== undefined,
      ...(cacheRef ? { cacheRef } : {}),
      ...(previous.length ? { previous } : {}),
    })))
    if (cacheRef) {
      // Phase 0: best-effort pull of the previous OCI layer cache BEFORE any
      // user code, GitHub token, or build environment ever enters the VM.
      const prefetchCredentials = await hosting.registries.dockerConfig(release.service_id, repository)
      if (Object.keys(prefetchCredentials.auths).length > 0) {
        try {
          const memCacheAuth = await run(`test "$(stat -f -c %T /dev/shm)" = tmpfs && umask 077 && mkdir -p ${auth} && touch ${auth}/config.json`)
          if (memCacheAuth.exitCode === 0) {
            await write(`${auth}/config.json`, Buffer.from(JSON.stringify(prefetchCredentials)))
            await run(`python3 ${root}/worker.py prefetch-cache`, 68_000).catch(() => undefined)
          }
        } finally {
          const wiped = await run(`rm -rf ${auth} && test ! -e ${auth}`)
          if (wiped.exitCode !== 0) {
            throw conflict('The builder could not clear temporary cache credentials before starting the build.')
          }
        }
      }
    }
    if (gitToken) {
      const memGit = await run(`test "$(stat -f -c %T /dev/shm)" = tmpfs && umask 077 && mkdir ${gitAuth}`)
      if (memGit.exitCode !== 0) throw conflict('The builder could not prepare temporary GitHub credentials.')
      const askpass = `#!/bin/sh\ncase "$1" in\n  *Username*) printf '%s\\n' 'x-access-token' ;;\n  *) cat ${gitAuth}/token ;;\nesac\n`
      await write(`${gitAuth}/token`, Buffer.from(`${gitToken}\n`, 'utf8'))
      // Keep the executable askpass helper out of /dev/shm since tmpfs mounts are commonly noexec.
      await write(`${root}/askpass`, Buffer.from(askpass, 'utf8'))
      const chmodAskpass = await run(`chmod 0400 ${gitAuth}/token && chmod 0500 ${root}/askpass && test "$(${root}/askpass Username)" = x-access-token`)
      if (chmodAskpass.exitCode !== 0) throw conflict('The builder could not protect temporary GitHub credentials.')
    }
    if (buildEnvironment.length) {
      const memEnv = await run(`test "$(stat -f -c %T /dev/shm)" = tmpfs && umask 077 && mkdir ${buildEnv}`)
      if (memEnv.exitCode !== 0) throw conflict('The builder could not prepare the temporary build environment.')
      await write(`${buildEnv}/env.json`, Buffer.from(JSON.stringify(buildEnvironment), 'utf8'))
      const chmodEnv = await run(`chmod 0400 ${buildEnv}/env.json`)
      if (chmodEnv.exitCode !== 0) throw conflict('The builder could not protect the temporary build environment.')
    }
    const start = await run(`umask 077; nohup python3 ${root}/worker.py build </dev/null >/dev/null 2>&1 &`)
    if (start.exitCode !== 0) throw conflict('The source build worker failed to start.')

    const until = performance.now() + Math.max(0, deadline - Date.now() - 10_000)
    const unreachableLimitMs = options?.unreachableTimeoutMs ?? defaultBuilderUnreachableMs
    const pollDelayMs = options?.pollIntervalMs ?? 2000
    let lastPhase = 'checkout'
    let lastLog = ''
    let publishing = false
    let unreachableSince: number | undefined
    let lastPollError: string | undefined
    let completed = false
    try {
      while (performance.now() < until) {
        signal.throwIfAborted()
        const result = await run(`cd ${root} && (cat status.json 2>/dev/null || echo '{}') && (tail -c 65536 build.log 2>/dev/null || true)`, defaultBuilderPollTimeoutMs)
          .catch(error => {
            signal.throwIfAborted()
            if (!guestTransportInterrupted(error)) throw error
            lastPollError = error instanceof AppError ? error.code : 'transport_error'
            return undefined
          })
        if (result === undefined) {
          unreachableSince ??= performance.now()
          if (performance.now() - unreachableSince >= unreachableLimitMs) {
            const elapsedSec = Math.max(1, Math.round((Date.now() - started) / 1000))
            const detail = lastPollError ? `, last error: ${lastPollError}` : ''
            throw new SourceBuildError(`The build sandbox became unreachable during the build (phase: ${lastPhase}, elapsed: ${elapsedSec}s${detail}). Check builder capacity and retry.`)
          }
          if (!await hosting.releases.ownsDeployment(release)) return
          await delay(Math.min(1000, pollDelayMs), undefined, { signal })
          continue
        }
        unreachableSince = undefined
        lastPollError = undefined
        if (result.exitCode !== 0) throw conflict('Could not read progress from the build sandbox.')
        const separator = result.stdout.indexOf('\n')
        if (separator < 0) throw conflict('The build sandbox returned an invalid status.')
        const state = progress.safeParse(JSON.parse(result.stdout.slice(0, separator)))
        const log = result.stdout.slice(separator + 1)
        const phase = state.success ? state.data.phase : 'checkout'
        const currentPhase = phase === 'built' || phase === 'published' ? 'publish' : phase
        if (currentPhase !== lastPhase || log !== lastLog) {
          if (!await hosting.releases.recordBuild(release, currentPhase, log)) return
          lastPhase = currentPhase
          lastLog = log
        } else if (!await hosting.releases.ownsDeployment(release)) return
        if (state.success && state.data.phase === 'failed') {
          completed = true
          throw new SourceBuildError(state.data.reason ?? 'Source build failed. See the build log.')
        }
        if (state.success && state.data.phase === 'published') {
          completed = true
          const image = HostedBuiltImageSchema.parse({ image: `${repository}@${state.data.digest}`,
            commit: state.data.commit, builder: state.data.builder })
          const railpack = image.builder === 'railpack' ? HostedRailpackInfoSchema.safeParse(state.data.railpack).data : undefined
          if (!await hosting.releases.recordBuild(release, 'complete', log, image, railpack)) return
          return image
        }
        if (phase === 'built' && !publishing) {
          // Remove any build process that escaped the worker's descendant tree
          // BEFORE staging registry credentials into the guest. The status-poll
          // command that just returned has exited, so this does not race it.
          const quiesced = await run(`python3 ${root}/worker.py quiesce`, 20_000)
          if (quiesced.exitCode !== 0) {
            throw new SourceBuildError('The build sandbox could not confirm that all build processes exited. The image was not published.')
          }
          const credentials = await hosting.registries.dockerConfig(release.service_id, repository)
          if (Object.keys(credentials.auths).length === 0) {
            throw new SourceBuildError('The service’s registry credentials were removed during the build.')
          }
          const memory = await run(`test "$(stat -f -c %T /dev/shm)" = tmpfs && umask 077 && mkdir ${auth} && touch ${auth}/config.json`)
          if (memory.exitCode !== 0) throw conflict('The builder could not prepare temporary registry configuration.')
          await write(`${auth}/config.json`, Buffer.from(JSON.stringify(credentials)))
          const publish = await run(`umask 077; nohup python3 ${root}/worker.py publish </dev/null >/dev/null 2>&1 &`)
          if (publish.exitCode !== 0) throw conflict('The image publisher failed to start.')
          publishing = true
        }
        await delay(pollDelayMs, undefined, { signal })
      }
      throw new SourceBuildError('The source build timed out.')
    } catch (error) {
      if (!completed) {
        // Capture one last bounded tail before the builder VM is destroyed so
        // timeouts, publish errors, and crashes never drop final build output.
        const snapshot = await sandboxes.runCommand(
          actor,
          sandboxId,
          {
            command: `cd ${root} && (tail -c 65536 build.log 2>/dev/null || true)`,
            timeoutMs: 5_000,
            background: false,
            stdin: false,
          },
          AbortSignal.timeout(5_000),
        ).catch(() => undefined)
        const finalLog = snapshot?.exitCode === 0 ? snapshot.stdout : lastLog
        if (finalLog && finalLog !== lastLog) {
          await hosting.releases.recordBuild(release, lastPhase as 'checkout' | 'build' | 'publish', finalLog).catch(() => undefined)
        }
      }
      throw error
    }
  } finally {
    await destroy(sandboxId)
    await hosting.releases.forgetBuilder(release.id, sandboxId)
  }
}

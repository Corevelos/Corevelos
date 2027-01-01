import { stripTrailingChar } from '../text-normalize.js'
import type { FastifyBaseLogger } from 'fastify'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { AuditRecorder } from '../audit/service.js'
import { noopAudit } from '../audit/service.js'
import type { KeyService } from '../keys/service.js'
import type { ResourcePolicyHooks } from '../ports/policy.js'
import type { AuthActor } from '../ports/auth.js'
import { AppError, conflict } from '../errors.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import { HostedAppPortSchema, type HostedReleaseSpec } from '@corevelos/contract'
import { z } from 'zod'
import { dockerImageRuntime } from '../services/dockerTemplateGuest.js'
import type { HostingConfig } from './config.js'
import type { HostingService } from './service.js'
import { hostedCatalogVolume, hostedReleaseActor, hostedSandboxStart, releaseActor, type ReleaseWork } from './releases.js'
import { guestTransportInterrupted, LocalReadinessTimeoutError, preparePublisher, resolveDeployAssetPath } from './install.js'
import { buildHostedSource, SourceBuildError } from './sourceBuild.js'
import { catalogApp, catalogMount, catalogVolumePath } from './catalog.js'
import type { HostingImageReclaimer } from '../ports/hosting.js'

type RuntimeSource = Exclude<HostedReleaseSpec['source'], { kind: 'github' }>
type RuntimeRelease = ReleaseWork & { spec: HostedReleaseSpec & { source: RuntimeSource } }

const runtimePath = '/var/lib/corevelos-hosted'
const registryPath = '/dev/shm/corevelos-hosted-registry'
const environmentPath = '/dev/shm/corevelos-hosted-environment'
const guestStartupTimeoutMs = 30_000
const guestStartupFailure = 'The release sandbox guest agent did not become reachable before the startup deadline.'
const imageStartupTimeoutMs = 330_000
const guestPorts = z.object({ ports: z.array(HostedAppPortSchema).max(8), readyPort: HostedAppPortSchema.nullable() })
const imageStartupFailures: Readonly<Record<string, string>> = {
  disk: 'The runtime disk ran out of space while unpacking or starting the image. Reduce image size or contact support.',
  daemon: 'The runtime VM could not start its container engine.',
  pull: 'The runtime VM could not pull the pinned image. Check registry access and image availability.',
  unsupported_media: 'The runtime VM container engine does not support this image layer compression format (for example OCI zstd). Upgrade the Hosted Docker Runtime template to Docker Engine 24+.',
  auth: 'The runtime VM was denied access while pulling the image. Check registry credentials and repository permissions.',
  not_found: 'The pinned image digest was not found in the container registry.',
  bootstrap: 'The runtime VM could not initialize the application database on persistent storage.',
  launch: 'The runtime VM could not start the image. Check the entrypoint, command, and platform.',
  storage: 'The dedicated app volume could not be mounted or made writable. Check the JuiceFS volume.',
  timeout: 'The runtime VM timed out while pulling or starting the image.',
}

class RuntimeStartupError extends Error {}

function releaseFailureMessage(error: unknown, fallback: string, expired: boolean): string {
  if (expired) return 'The deployment exceeded its runtime deadline before completing.'
  if (error instanceof SourceBuildError || error instanceof RuntimeStartupError || error instanceof LocalReadinessTimeoutError) return error.message
  if (error instanceof AppError) {
    if (error.code === 'internal_error') return fallback
    if (error.code === 'upstream_unauthorized') return 'Compute backend authentication failed.'
    if (error.code === 'upstream_unavailable' && error.message.includes('$CUBE_SANDBOX_GATEWAY')) return guestStartupFailure
    return error.message
  }
  return fallback
}

const supervisorAsset = new URL('../../deploy/corevelos-hosted-supervisor.py', import.meta.url)

const minRedactedSecretLength = 6

/**
 * Redacts raw secret values (>= 6 chars) along with standard and URL-safe
 * base64 encodings so runtime logs never expose secrets in plain or encoded form.
 */
export function redactRuntimeSecrets(output: string, secrets: readonly string[]): string {
  const patterns = new Set<string>()
  for (const secret of secrets) {
    if (!secret || secret.length < minRedactedSecretLength) continue
    patterns.add(secret)
    const raw = Buffer.from(secret, 'utf8')
    for (const encoded of [raw.toString('base64'), raw.toString('base64url')]) {
      if (encoded.length >= minRedactedSecretLength) patterns.add(encoded)
      const unpadded = stripTrailingChar(encoded, 61)
      if (unpadded.length >= minRedactedSecretLength) patterns.add(unpadded)
    }
  }
  if (patterns.size === 0) return output
  const escaped = [...patterns]
    .sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return output.replace(new RegExp(escaped.join('|'), 'g'), '[REDACTED]')
}

export async function readHostedReleaseLogs(sandboxes: CubeSandboxService, actor: AuthActor,
  sandboxId: string, kind: 'template' | 'image', secrets: string[]) {
  // Include enough preceding context to redact a secret crossing the displayed tail boundary.
  const captureBytes = 131_072
  const command = kind === 'image'
    ? `python3 -c 'import json, pathlib, subprocess, sys
s = pathlib.Path("${runtimePath}/startup.json")
sl = pathlib.Path("${runtimePath}/startup.log")
i = subprocess.run(["docker", "--host", "unix:///run/corevelos-image/docker.sock", "inspect", "--format", "{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.FinishedAt}}|{{.State.Error}}", "corevelos-hosted"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
if i.returncode == 0:
    parts = i.stdout.strip().split("|", 4)
    if len(parts) == 5 and (parts[0] != "running" or parts[1] not in ("", "0") or parts[2] == "true" or parts[4]):
        header = f"[container state] status={parts[0]} exit_code={parts[1]} oom_killed={parts[2]} finished_at={parts[3]} error={parts[4]}\\n"
        sys.stdout.buffer.write(header.encode("utf-8", errors="replace"))
    p = subprocess.run(["docker", "--host", "unix:///run/corevelos-image/docker.sock", "logs", "--tail", "32768", "corevelos-hosted"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if p.returncode != 0: raise SystemExit(1)
    sys.stdout.buffer.write(p.stdout[-${captureBytes}:])
elif s.is_file():
    d = json.loads(s.read_text())
    m = {"daemon": "Starting container runtime...", "pull": "Pulling application image...", "storage": "Preparing application storage...", "bootstrap": "Initializing application database...", "launch": "Starting application container..."}
    phase = d.get("phase")
    failure = d.get("failure") or "unknown"
    if phase in m:
        print(m[phase])
    elif phase == "failed":
        print(f"Container startup failed ({failure}).")
    else:
        raise SystemExit(1)
    if sl.is_file():
        sys.stdout.buffer.write(sl.read_bytes()[-16384:])
elif sl.is_file():
    sys.stdout.buffer.write(sl.read_bytes()[-16384:])
else:
    print("Preparing container runtime...")'`
    : `(for log in ${runtimePath}/application.previous.log ${runtimePath}/application.log; do
        if test -f "$log"; then tail -c ${captureBytes} "$log"; fi
      done) | tail -c ${captureBytes}`
  const logActor = { ...actor, [hostedReleaseActor]: true }
  const result = await sandboxes.runCommand(logActor, sandboxId,
    { command, timeoutMs: 5000, background: false, stdin: false })
  if (result.exitCode !== 0) throw conflict('Release logs are temporarily unavailable.')
  return redactRuntimeSecrets(result.stdout, secrets).slice(-32_768)
}

export class HostedReleaseRunner {
  private timer: NodeJS.Timeout | undefined
  private sweep: Promise<void> | undefined
  private readonly activeDeploys = new Set<Promise<void>>()
  private readonly activeBuilds = new Set<Promise<void>>()
  private claimingDeploy = false
  private claimingBuild = false
  private imageSweep: Promise<void> | undefined
  private nextImageSweep = 0
  private readonly stopSignal = new AbortController()

  constructor(private readonly hosting: HostingService, private readonly sandboxes: CubeSandboxService,
    private readonly keys: KeyService, private readonly log: FastifyBaseLogger, private readonly settings: HostingConfig,
    private readonly imageReclaims?: HostingImageReclaimer, private readonly billing?: ResourcePolicyHooks,
    private readonly maxSandboxTimeoutSeconds = 86_400, private readonly audit: AuditRecorder = noopAudit) {}

  start() {
    this.timer = setInterval(() => this.tick(), 3000).unref()
    this.tick()
  }

  async close() {
    clearInterval(this.timer)
    this.stopSignal.abort()
    await Promise.all([this.sweep, ...this.activeDeploys, ...this.activeBuilds, this.imageSweep])
  }

  private tick() {
    if (this.stopSignal.signal.aborted) return
    if (!this.imageSweep && Date.now() >= this.nextImageSweep) {
      this.nextImageSweep = Date.now() + 60_000
      this.imageSweep = this.maintainRetention().finally(() => { this.imageSweep = undefined })
    }
    this.sweep ??= this.maintain().catch(error => {
      this.log.warn({ err: error }, 'hosting release reconciliation failed')
    }).finally(() => { this.sweep = undefined })

    const maxDeploys = this.settings.HOSTING_MAX_CONCURRENT_DEPLOYS ?? 4
    if (!this.claimingDeploy && this.activeDeploys.size < maxDeploys) {
      this.claimingDeploy = true
      const task = this.deployNext(this.settings.HOSTING_BUILD_TEMPLATE ? false : undefined, () => {
        this.claimingDeploy = false
      }).catch(error => {
        this.claimingDeploy = false
        this.log.warn({ err: error }, 'hosting release deployment dispatch failed')
      }).finally(() => {
        this.activeDeploys.delete(task)
      })
      this.activeDeploys.add(task)
    }

    const maxBuilds = this.settings.HOSTING_MAX_CONCURRENT_BUILDS ?? 1
    if (this.settings.HOSTING_BUILD_TEMPLATE && !this.claimingBuild && this.activeBuilds.size < maxBuilds) {
      this.claimingBuild = true
      const task = this.deployNext(true, () => {
        this.claimingBuild = false
      }).catch(error => {
        this.claimingBuild = false
        this.log.warn({ err: error }, 'hosting source deployment dispatch failed')
      }).finally(() => {
        this.activeBuilds.delete(task)
      })
      this.activeBuilds.add(task)
    }
  }

  private async maintainRetention() {
    await this.hosting.releases.expireBuildLogs().catch(() => this.log.warn('hosting build log expiration will retry'))
    await this.hosting.expirePreviews().catch(() => this.log.warn('hosting preview expiration will retry'))
    if (!this.imageReclaims) return
    try {
      const result = await this.imageReclaims.sweep()
      if (result.eligible || result.deleted || result.retrying) this.log.info(result, 'hosting image reclamation')
    } catch { this.log.warn('hosting image inventory temporarily unavailable') }
  }

  private async deployNext(source: boolean | undefined, onClaimed: () => void) {
    let release: ReleaseWork | undefined
    try {
      release = await this.hosting.releases.claim(source, {
        maxConcurrentBuilds: this.settings.HOSTING_MAX_CONCURRENT_BUILDS ?? 1,
        maxConcurrentBuildsPerWorkspace: this.settings.HOSTING_MAX_CONCURRENT_BUILDS_PER_WORKSPACE ?? 1,
      })
    } finally {
      onClaimed()
    }
    if (!release) return
    // Immediately check for another queued job if concurrency slots remain.
    if (!this.stopSignal.signal.aborted) setImmediate(() => this.tick())
    await this.deploy(release)
  }

  private async maintain() {
    await this.hosting.releases.expire()
    // Poll waiting CI gates as a fallback for missed GitHub check webhooks and
    // for gates whose checks started/finished between deliveries. A gate is
    // only claimed when its last evaluation is stale, so this stays cheap.
    await this.hosting.sweepCiGates(4)
    const builder = await this.hosting.releases.claimBuilderCleanup()
    if (builder?.builder_sandbox_id) {
      try {
        await this.kill(builder, builder.builder_sandbox_id, false)
        await this.hosting.releases.forgetBuilder(builder.id, builder.builder_sandbox_id)
      } catch (error) {
        this.log.warn({ releaseId: builder.id, err: error }, 'hosting builder cleanup will retry')
      }
    }
    const cleanup = await this.hosting.releases.claimCleanup()
    if (cleanup?.sandbox_id) {
      try {
        await this.kill(cleanup, cleanup.sandbox_id)
        await this.hosting.releases.finishCleanup(cleanup)
      } catch (error) {
        this.log.warn({ releaseId: cleanup.id, err: error }, 'hosting release cleanup will retry')
      }
    }
    const probe = await this.hosting.releases.claimProbe()
    if (!probe) return
    if (probe.archived) return this.hosting.releases.recordLoss(probe)
    try {
      await this.sandboxes.probeDriver.getInfo(probe.sandbox_id)
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) {
        const subjectId = probe.organization_id ?? probe.actor_sub
        const hasDeadline = probe.expires_at !== null
        const recovery = await this.billing?.canRecoverHostedRelease?.(subjectId, probe.sandbox_id, { hasDeadline })
        const lifecycleLogs = await this.sandboxes.getSandboxLifecycleLogsTail?.(probe.sandbox_id).catch(() => undefined)
        const recordLostAudit = (reason: string, status: string) => {
          this.audit.record(
            { sub: probe.actor_sub, claims: {}, ...(probe.organization_id ? { organizationId: probe.organization_id } : {}) },
            {
              action: 'hosting.release.lost',
              resourceType: 'hosted_service',
              resourceId: probe.service_id,
              details: {
                releaseId: probe.id,
                sandboxId: probe.sandbox_id,
                status,
                reason,
                ...(lifecycleLogs ? { lifecycleLogs } : {}),
              },
            },
          )
        }
        if (recovery && !recovery.allowed) {
          recordLostAudit(recovery.reason ?? 'recovery_disallowed', recovery.status ?? 'retired')
          return this.hosting.releases.recordLoss(probe, {
            allowRecovery: false,
            ...(recovery.status ? { status: recovery.status } : {}),
            ...(recovery.reason ? { reason: recovery.reason } : {}),
          })
        }
        if (hasDeadline) {
          const reason = 'The runtime disappeared from the compute fleet.'
          recordLostAudit(reason, 'failed')
          return this.hosting.releases.recordLoss(probe, {
            allowRecovery: false,
            status: 'failed',
            reason,
          })
        }
        const hardMax = await this.billing?.hardMaxLifetimeSecondsFor?.(subjectId)
        if (hardMax !== null && hardMax !== undefined && hardMax > 0) {
          const reason = 'The free app reached its runtime deadline.'
          recordLostAudit(reason, 'retired')
          return this.hosting.releases.recordLoss(probe, {
            allowRecovery: false,
            status: 'retired',
            reason,
          })
        }
        recordLostAudit('The runtime disappeared from the compute fleet.', 'failed')
        return this.hosting.releases.recordLoss(probe)
      }
      await this.hosting.releases.clearMissing(probe)
      throw error
    }
    await this.hosting.releases.clearMissing(probe)
  }

  private async deploy(release: ReleaseWork) {
    let failure = 'Sandbox provisioning failed unexpectedly.'
    let runtimeSandboxId: string | undefined
    let runtimeKind: 'template' | 'image' | undefined
    let runtimeSecrets: string[] = []
    let runtimeStarted = false
    const actor = releaseActor(release)
    try {
      if (release.key_id) {
        const key = await this.keys.get(actor.organizationId ?? actor.sub, release.key_id)
        if (!key || key.revokedAt !== null) {
          failure = 'The deployment API key is no longer active.'
          throw conflict(failure)
        }
        if (key.projectId) actor.keyProjectId = key.projectId
      }
      let source: RuntimeSource
      if (release.spec.source.kind === 'github') {
        failure = 'Could not build or publish the source image. Check builder availability and build logs.'
        if (!release.built_image) {
          const subjectId = this.billing?.subjectOf(actor) ?? actor.organizationId ?? actor.sub
          const buildPolicy = await this.billing?.getBuildEntitlements?.(subjectId) ?? null
          const built = await buildHostedSource(this.settings, this.hosting, this.sandboxes,
            release, actor, this.stopSignal.signal, id => this.kill(release, id, false), buildPolicy, this.maxSandboxTimeoutSeconds)
          if (built) await this.hosting.releases.queueBuiltRuntime(release)
          return
        }
        source = { kind: 'image', image: release.built_image.image }
      } else {
        source = release.spec.source
      }
      const catalog = release.catalog_app ? catalogApp(release.catalog_app) : undefined
      if (release.catalog_app && !catalog) throw new RuntimeStartupError('The catalog recipe is unavailable.')
      const runtime: RuntimeRelease = { ...release, spec: { ...release.spec, source } }
      const template = source.kind === 'image'
        ? this.settings.HOSTING_RELEASE_DOCKER_TEMPLATE
        : source.templateId
      if (!template) {
        failure = source.kind === 'image'
          ? 'OCI deployment is unavailable. Configure a published Docker runner template.'
          : 'GitHub builds require a published builder template.'
        throw conflict(failure)
      }
      failure = 'Sandbox provisioning failed unexpectedly.'
      if (!await this.hosting.releases.ownsDeployment(release)) return
      const subjectId = this.billing?.subjectOf(actor) ?? actor.organizationId ?? actor.sub
      const hardMaxLifetime = await this.billing?.hardMaxLifetimeSecondsFor?.(subjectId) ?? null
      if (hardMaxLifetime !== null && hardMaxLifetime > 0) {
        release.expires_at = await this.hosting.releases.beginRuntimeDeadline(release, hardMaxLifetime)
      }
      const deadline = release.expires_at?.getTime()
      const startupSeconds = deadline === undefined ? Math.min(900, this.maxSandboxTimeoutSeconds)
        : Math.floor((deadline - Date.now()) / 1000)
      if (startupSeconds <= 0) {
        failure = 'The deployment exceeded its runtime deadline before starting.'
        throw conflict(failure)
      }
      const record = (sandboxId: string) => this.hosting.releases.recordSandbox(release, sandboxId)
      const volumeId = release.catalog_volume_id
      const runtimeActor = deadline === undefined ? actor : { ...actor, [hostedSandboxStart]: { notAfter: deadline, record } }
      const storageActor = volumeId ? { ...runtimeActor, [hostedCatalogVolume]: release.service_id } : runtimeActor
      if (volumeId) failure = 'The app volume could not be attached. Check that it exists and is not mounted by another machine.'
      const { sandboxId } = await this.sandboxes.createSandbox(storageActor, {
        template, projectId: release.project_id, exposure: 'restricted', autoPause: false,
        timeoutSeconds: startupSeconds,
        ...(release.spec.cpu !== undefined ? { cpu: release.spec.cpu } : {}),
        ...(release.spec.memory !== undefined ? { memory: release.spec.memory } : {}),
        ...(release.spec.rootfsSize !== undefined ? { rootfsSize: release.spec.rootfsSize } : {}),
        metadata: {
          corevelosHostedRelease: release.id,
          ...(release.active_sandbox_id ? { corevelosHostedReplacement: 'true' } : {}),
        },
        ...(volumeId ? { volumeMounts: [{ name: volumeId, path: catalogVolumePath }] } : {}),
      })
      if (!await record(sandboxId)) {
        await this.kill(release, sandboxId, false)
        return
      }
      runtimeSandboxId = sandboxId
      this.stopSignal.signal.throwIfAborted()
      failure = 'The release environment could not be loaded. Check the revision and encryption key.'
      const environment = await this.hosting.environment.runtimeValues(release.service_id, release.environment_revision_id)
      runtimeSecrets = environment.filter(entry => entry.kind === 'secret').map(entry => entry.value)
      failure = guestStartupFailure
      if (!await this.prepareGuest(release, actor, sandboxId)) {
        failure = 'The release template needs Python 3.11 and writable runtime storage.'
        throw conflict(failure)
      }
      failure = 'The release runtime could not start. Check the image digest, registry access, or executable.'
      runtimeKind = source.kind === 'template' ? 'template' : 'image'
      runtimeStarted = true
      await this.startApplication(runtime, actor, sandboxId, environment,
        catalog && volumeId ? catalogMount(catalog) : undefined, catalog)
      if (release.spec.readinessTimeoutSeconds > 120) {
        await this.hosting.releases.extendLease(release, release.spec.readinessTimeoutSeconds + 60)
      }
      if (release.port === null) {
        failure = 'The worker did not pass its startup check before the deployment deadline.'
        await this.waitForWorker(runtime, actor, sandboxId)
        if (deadline === undefined) await this.sandboxes.setSandboxTimeout(actor, sandboxId, -1)
        if (!await this.hosting.activateWorker(release, sandboxId)) throw conflict('The worker is no longer pending.')
        return
      }
      const assignedPort = typeof release.spec.targetPort === 'number' ? release.spec.targetPort : release.port
      const readinessUntil = performance.now() + release.spec.readinessTimeoutSeconds * 1000
      failure = 'Could not check which port the application listens on.'
      const port = release.spec.targetPort === 'auto'
        ? await this.detectPort(release, actor, sandboxId, assignedPort, readinessUntil) : assignedPort
      const readinessFailure = `The app did not pass readiness on port ${port} or connect before the deployment deadline.`
      failure = readinessFailure
      // Automatic discovery already verified the HTTP path. Allow time for the gateway handshake.
      const waitSeconds = release.spec.targetPort === 'auto' ? 10 : release.spec.readinessTimeoutSeconds
      const publish = await preparePublisher(this.sandboxes, actor, sandboxId, port, {
        waitSeconds, signal: this.stopSignal.signal,
        ...(catalog?.publishHost ? { upstreamHost: catalog.publishHost } : {}),
      })
      const connector = await this.hosting.stageRelease(release, sandboxId, port)
      failure = 'The candidate could not be granted its long-running sandbox lifetime.'
      if (deadline === undefined) await this.sandboxes.setSandboxTimeout(actor, sandboxId, -1)
      failure = readinessFailure
      await publish(connector)
    } catch (error) {
      this.log.warn({ releaseId: release.id, stage: failure, err: error,
        ...(error instanceof AppError ? { code: error.code, statusCode: error.statusCode } : {}),
      }, 'hosting release failed')
      const expired = Boolean(release.expires_at && release.expires_at.getTime() <= Date.now())
      let capturedRuntimeLog: string | undefined
      if (runtimeStarted && runtimeSandboxId && runtimeKind) {
        const fetched = await readHostedReleaseLogs(
          this.sandboxes, actor, runtimeSandboxId, runtimeKind, runtimeSecrets,
        ).catch(() => undefined)
        if (fetched?.trim()) capturedRuntimeLog = fetched.trim()
      }
      const lifecycleLogs = runtimeSandboxId
        ? await this.sandboxes.getSandboxLifecycleLogsTail?.(runtimeSandboxId).catch(() => undefined)
        : undefined
      const message = releaseFailureMessage(error, failure, expired)
      await this.hosting.releases.fail(release, message, capturedRuntimeLog)
      this.audit.record(actor, {
        action: 'hosting.release.failed',
        resourceType: 'hosted_service',
        resourceId: release.service_id,
        details: {
          releaseId: release.id,
          trigger: release.trigger_kind,
          sourceKind: release.spec.source.kind,
          ...(release.built_image?.builder ? { builder: release.built_image.builder } : {}),
          sandboxId: runtimeSandboxId ?? release.sandbox_id,
          builderSandboxId: release.builder_sandbox_id,
          stage: failure,
          failure: message,
          expired,
          runtimeLogCaptured: Boolean(capturedRuntimeLog),
          ...(lifecycleLogs ? { lifecycleLogs } : {}),
          ...(error instanceof AppError ? { errorCode: error.code, statusCode: error.statusCode } : {}),
        },
      })
    } finally {
      if (release.build_claim_until) await this.hosting.releases.releaseUnusedBuildClaim(release.id)
      // Immediately drain the next queued GitHub build or built runtime without waiting for the 3s timer.
      if (release.spec.source.kind === 'github' && !this.stopSignal.signal.aborted) {
        setImmediate(() => this.tick())
      }
    }
  }

  private async prepareGuest(release: ReleaseWork, actor: AuthActor, sandboxId: string): Promise<boolean> {
    const stop = this.stopSignal.signal
    const budget = Math.min(guestStartupTimeoutMs, (release.expires_at?.getTime() ?? Infinity) - Date.now())
    if (budget <= 0) throw new AppError(503, 'upstream_unavailable', guestStartupFailure)
    const signal = AbortSignal.any([stop, AbortSignal.timeout(budget)])
    let retryDelay = 250
    while (!signal.aborted) {
      try {
        // CubeAPI can return a VM before envd accepts connections. Retrying this
        // preparation is safe even when envd ran it and its response was lost.
        const result = await this.sandboxes.runCommand(actor, sandboxId, {
          command: `umask 077 && mkdir -p ${runtimePath} && python3 -c 'import sys; assert sys.version_info >= (3, 11)'`,
          timeoutMs: 5_000, background: false, stdin: false,
        }, signal)
        return result.exitCode === 0
      } catch (error) {
        stop.throwIfAborted()
        if (!guestTransportInterrupted(error)) throw error
        if (retryDelay === 250 && !signal.aborted) {
          this.log.info({ releaseId: release.id, sandboxId }, 'hosting release waiting for sandbox guest agent')
        }
      }
      await delay(retryDelay, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
      if (signal.aborted) break
      if (!await this.hosting.releases.ownsDeployment(release)) throw conflict('The deployment is no longer pending.')
      retryDelay = Math.min(retryDelay * 2, 2_000)
    }
    stop.throwIfAborted()
    throw new AppError(503, 'upstream_unavailable', guestStartupFailure)
  }

  private async startApplication(release: RuntimeRelease, actor: ReturnType<typeof releaseActor>, sandboxId: string,
    environment: { name: string, value: string }[], storage?: ReturnType<typeof catalogMount>,
    catalog?: ReturnType<typeof catalogApp>) {
    const initializeN8n = catalog?.id === 'n8n'
    const catalogInitialization = catalog?.id === 'n8n' ? 'n8n' : catalog?.id === 'grafana' ? 'grafana' : undefined
    const run = (command: string, timeoutMs: number) =>
      this.sandboxes.runCommand(actor, sandboxId, { command, timeoutMs, background: false, stdin: false }, this.stopSignal.signal)
    if (environment.length) {
      const memory = await run(`test "$(stat -f -c %T /dev/shm)" = tmpfs && umask 077 && mkdir ${environmentPath} && touch ${environmentPath}/entries`, 8000)
      if (memory.exitCode !== 0) throw conflict('Runtime environment needs a guest memory filesystem.')
      await this.sandboxes.uploadFile(actor, sandboxId, `${environmentPath}/entries`,
        Buffer.from(environment.map(entry => `${entry.name}=${entry.value}\0`).join(''), 'utf8'))
      if (release.spec.source.kind === 'image') {
        const arch = await run('uname -m', 8000)
        const platform = { x86_64: 'amd64', aarch64: 'arm64' }[arch.stdout.trim()]
        if (!platform || arch.exitCode !== 0) throw conflict('The release guest architecture is unsupported for runtime environment.')
        const launcher = await readFile(resolveDeployAssetPath(`hosted-env-exec-${platform}`))
        await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/env-exec`, launcher)
        const permissions = await run(`chmod 0444 ${environmentPath}/entries && chmod 0555 ${runtimePath}/env-exec`, 8000)
        if (permissions.exitCode !== 0) throw conflict('Could not prepare the image environment launcher.')
      }
    }
    const spec = { ...release.spec, port: typeof release.spec.targetPort === 'number' ? release.spec.targetPort : release.port,
      ...(storage ? { storage } : catalog ? { dataTarget: catalog.dataPath, ...(catalog.dataMode !== undefined ? { dataMode: catalog.dataMode } : {}) } : {}),
      ...(catalogInitialization ? { catalogInitialization } : {}) }
    await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/spec.json`, Buffer.from(JSON.stringify(spec)))
    if (release.spec.source.kind === 'template') {
      const supervisor = await readFile(supervisorAsset)
      await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/supervisor.py`, supervisor)
      const started = await run(`nohup python3 ${runtimePath}/supervisor.py </dev/null >/dev/null 2>&1 &`, 15_000)
      if (started.exitCode !== 0) throw conflict('Could not start the release supervisor.')
      return
    }
    await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/docker.py`, Buffer.from(dockerImageRuntime))
    const startup = await readFile(new URL('../../deploy/corevelos-hosted-runtime.py', import.meta.url))
    await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/start.py`, startup)
    if (initializeN8n) {
      const initialization = await readFile(new URL('../../deploy/corevelos-catalog-init.py', import.meta.url))
      await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/catalog-init.py`, initialization)
    }
    const dockerConfig = await this.hosting.registries.dockerConfig(release.service_id, release.spec.source.image)
    const registry = await run(`test "$(stat -f -c %T /dev/shm)" = tmpfs && umask 077 && mkdir ${registryPath} && touch ${registryPath}/config.json`, 8000)
    if (registry.exitCode !== 0) throw conflict('The runner could not prepare temporary registry configuration.')
    await this.sandboxes.uploadFile(actor, sandboxId, `${registryPath}/config.json`, Buffer.from(JSON.stringify(dockerConfig)))
    await this.awaitImageStartup(release, actor, sandboxId, imageStartupTimeoutMs)
  }

  private async detectPort(release: ReleaseWork, actor: AuthActor, sandboxId: string, preferred: number, until: number) {
    const stop = this.stopSignal.signal
    const remaining = () => Math.floor(Math.min(until - performance.now(), (release.expires_at?.getTime() ?? Infinity) - Date.now()))
    const startupGrace = performance.now() + Math.min(5_000, Math.max(0, remaining()) / 2)
    const helper = await readFile(new URL('../../deploy/corevelos-hosted-ports.py', import.meta.url))
    await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/ports.py`, helper)
    let ports: number[] = []
    let lastSinglePort: number | undefined
    while (remaining() > 0) {
      if (!await this.hosting.releases.ownsDeployment(release)) throw conflict('The deployment is no longer pending.')
      const timeoutMs = Math.min(5_000, remaining())
      if (timeoutMs <= 0) break
      try {
        const result = await this.sandboxes.runCommand(actor, sandboxId, {
          command: `python3 ${runtimePath}/ports.py ${preferred}`, timeoutMs, background: false, stdin: false,
          envs: { COREVELOS_HEALTH_PATH: release.spec.readinessPath ?? '/' },
        }, stop)
        const detected = result.exitCode === 0 ? guestPorts.parse(JSON.parse(result.stdout)) : undefined
        ports = detected?.ports ?? []
        if (detected?.readyPort === preferred && ports.includes(preferred)) return preferred
        const single = ports.length === 1 && ports[0] === detected?.readyPort ? ports[0] : undefined
        if (single !== undefined && single === lastSinglePort && performance.now() >= startupGrace) return single
        lastSinglePort = single
      } catch (error) {
        stop.throwIfAborted()
        if (!guestTransportInterrupted(error)) throw error
        lastSinglePort = undefined
      }
      await delay(Math.min(600, Math.max(0, remaining())), undefined, { signal: stop })
    }
    if (!ports.includes(preferred) && ports.length > 1) {
      throw new RuntimeStartupError(`The app listens on multiple ports (${ports.join(', ')}). Retry the published image with an explicit app port.`)
    }
    const listener = ports.includes(preferred) ? preferred : ports[0]
    if (listener !== undefined) {
      throw new RuntimeStartupError(`The app opened port ${listener}, but its readiness path did not return a successful HTTP response. Check the app logs and readiness path.`)
    }
    throw new RuntimeStartupError('The app did not open a usable web port. Check the start command and bind the web server to 0.0.0.0 using PORT, or retry with its explicit port.')
  }

  private async awaitImageStartup(release: RuntimeRelease, actor: AuthActor, sandboxId: string, timeoutMs = imageStartupTimeoutMs) {
    const stop = this.stopSignal.signal
    const budget = Math.min(timeoutMs, (release.expires_at?.getTime() ?? Infinity) - Date.now())
    if (budget <= 0) throw new RuntimeStartupError(imageStartupFailures.timeout)
    const signal = AbortSignal.any([stop, AbortSignal.timeout(budget)])
    const launch = `umask 077; nohup python3 ${runtimePath}/start.py </dev/null >/dev/null 2>&1 &`
    const read = `if test -f ${runtimePath}/startup.json; then cat ${runtimePath}/startup.json; else echo '{}'; fi`
    // The VM owns the worker even if a long image pull exceeds a proxy's RPC
    // lifetime. Its lock also makes a launch replay safe after a lost response.
    let launched = false
    while (!signal.aborted) {
      if (!await this.hosting.releases.ownsDeployment(release)) throw conflict('The deployment is no longer pending.')
      try {
        const result = await this.sandboxes.runCommand(actor, sandboxId, {
          command: launched ? read : launch, timeoutMs: 5_000, background: false, stdin: false,
        }, signal)
        if (result.exitCode !== 0) throw new RuntimeStartupError('Could not start or check the runtime worker.')
        if (launched) {
          const state = JSON.parse(result.stdout) as { phase?: string; failure?: string }
          if (state.phase === 'ready') return
          if (state.phase === 'failed') {
            const reason = state.failure && Object.hasOwn(imageStartupFailures, state.failure) ? imageStartupFailures[state.failure] : undefined
            throw new RuntimeStartupError(reason ?? 'The runtime worker failed to start the image.')
          }
        }
        launched = true
      } catch (error) {
        stop.throwIfAborted()
        if (!guestTransportInterrupted(error)) throw error
      }
      await delay(1_000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
    }
    stop.throwIfAborted()
    throw new RuntimeStartupError(imageStartupFailures.timeout)
  }

  private async waitForWorker(release: RuntimeRelease, actor: ReturnType<typeof releaseActor>, sandboxId: string) {
    const command = release.spec.source.kind === 'image'
      ? `docker --host unix:///run/corevelos-image/docker.sock inspect --format '{{if and .State.Running (or (not .State.Health) (eq .State.Health.Status "healthy"))}}{{.State.Pid}}{{end}}' corevelos-hosted`
      : `pid=$(cat ${runtimePath}/application.pid) && kill -0 "$pid" && printf '%s' "$pid"`
    const maxDeadline = release.expires_at
      ? Math.min(performance.now() + release.spec.readinessTimeoutSeconds * 1000, performance.now() + Math.max(0, release.expires_at.getTime() - Date.now()))
      : performance.now() + release.spec.readinessTimeoutSeconds * 1000
    let last = ''
    while (performance.now() < maxDeadline) {
      if (!await this.hosting.releases.ownsDeployment(release)) {
        throw conflict('The deployment was superseded or cancelled.')
      }
      try {
        const result = await this.sandboxes.runCommand(actor, sandboxId,
          { command, timeoutMs: 3000, background: false, stdin: false }, this.stopSignal.signal)
        const pid = result.stdout.trim()
        if (result.exitCode === 0 && /^[1-9][0-9]*$/.test(pid)) {
          if (pid === last) return
          last = pid
        } else {
          last = ''
        }
      } catch (error) {
        this.stopSignal.signal.throwIfAborted()
        if (!guestTransportInterrupted(error)) throw error
      }
      await delay(1000, undefined, { signal: this.stopSignal.signal })
    }
    throw conflict('Worker startup check timed out.')
  }

  private async kill(release: ReleaseWork, sandboxId: string, graceful = true) {
    const isRuntimeSandbox = graceful && sandboxId !== release.builder_sandbox_id
    const isContainerRuntime = release.spec.source.kind === 'image' ||
      (release.spec.source.kind === 'github' && Boolean(release.built_image))
    if (isRuntimeSandbox && (release.catalog_app || isContainerRuntime)) {
      // Give applications and databases a chance to handle SIGTERM cleanly before
      // VM termination. Normal release cleanup still proves the VM is gone.
      const command = release.spec.source.kind === 'template'
        ? `spid=$(cat ${runtimePath}/supervisor.pid 2>/dev/null || true); if [ -n "$spid" ]; then kill -TERM "$spid" 2>/dev/null || true; for _ in $(seq 1 25); do kill -0 "$spid" 2>/dev/null || break; sleep 1; done; fi`
        : 'docker --host unix:///run/corevelos-image/docker.sock stop --time 10 corevelos-hosted'
      await this.sandboxes.runCommand(releaseActor(release), sandboxId, {
        command,
        timeoutMs: 28_000, background: false, stdin: false,
      }, this.stopSignal.signal).catch(() => undefined)
    }
    try {
      await this.sandboxes.terminateHostedReleaseSandbox(sandboxId, release.id, release.project_id, release.actor_sub)
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 404)) throw error
      try {
        await this.sandboxes.probeDriver.getInfo(sandboxId)
      } catch (probeError) {
        if (probeError instanceof AppError && probeError.statusCode === 404) return
        throw probeError
      }
      throw error
    }
  }
}

import type { FastifyBaseLogger } from 'fastify'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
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
const imageStartupTimeoutMs = 270_000
const guestPorts = z.object({ ports: z.array(HostedAppPortSchema).max(8), readyPort: HostedAppPortSchema.nullable() })
const imageStartupFailures: Readonly<Record<string, string>> = {
  disk: 'The runtime disk ran out of space while unpacking or starting the image. Reduce image size or contact support.',
  daemon: 'The runtime VM could not start its container engine.',
  pull: 'The runtime VM could not pull the pinned image. Check registry access and image availability.',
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

const supervisor = String.raw`import json, os, pathlib, resource, signal, subprocess, time
root = pathlib.Path('/var/lib/corevelos-hosted')
spec = json.loads((root / 'spec.json').read_text())
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
def prepare_data_mount(spec):
    storage = spec.get('storage')
    if not storage:
        target = spec.get('dataTarget')
        if target:
            os.makedirs(target, exist_ok=True)
            os.chmod(target, spec.get('dataMode', 0o755))
        return
    source, target = storage['source'], storage['target']
    mounted = False
    for line in pathlib.Path('/proc/mounts').read_text().splitlines():
        fields = line.split()
        if len(fields) >= 3 and fields[1] == source and fields[2] == 'virtiofs':
            mounted = True
            break
    if not mounted:
        raise RuntimeError('Persistent app volume is not mounted')
    base = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try: os.mkdir(storage['directory'], 0o755, dir_fd=base)
        except FileExistsError: pass
        fd = os.open(storage['directory'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=base)
        try:
            os.fchown(fd, storage['uid'], storage['gid'])
            os.fchmod(fd, storage.get('mode', 0o700))
        finally:
            os.close(fd)
    finally:
        os.close(base)
    os.makedirs(target, exist_ok=True)
    if not os.path.ismount(target):
        subprocess.run(['mount', '--bind', os.path.join(source, storage['directory']), target], check=True)
env = {}
pid1_env = pathlib.Path('/proc/1/environ')
if pid1_env.exists():
    for entry in pid1_env.read_bytes().split(b'\x00'):
        if b'=' in entry:
            name, value = entry.split(b'=', 1)
            env[os.fsdecode(name)] = os.fsdecode(value)
for key, value in os.environ.items():
    if key == 'PATH' and key in env:
        continue
    env[key] = value
projection = pathlib.Path('/dev/shm/corevelos-hosted-environment/entries')
if projection.exists():
    for entry in projection.read_bytes().split(b'\x00'):
        if entry:
            name, value = entry.split(b'=', 1)
            env[os.fsdecode(name)] = os.fsdecode(value)
if spec['port'] is not None: env['PORT'] = str(spec['port'])
env.pop('COREVELOS_RELEASE_SPEC', None)
delay = 1
process = None
log = root / 'application.log'
pid_file = root / 'application.pid'
sup_file = root / 'supervisor.pid'
sup_file.write_text(str(os.getpid()))
def log_chunk(data):
    if log.exists() and log.stat().st_size + len(data) > 1024 * 1024:
        log.replace(root / 'application.previous.log')
    with log.open('ab') as output: output.write(data)
try:
    prepare_data_mount(spec)
except Exception as error:
    log_chunk((str(error) + '\n').encode())
    sup_file.unlink(missing_ok=True)
    raise SystemExit(1)

def stop_nginx():
    nginx_pid = pathlib.Path('/run/nginx.pid')
    if nginx_pid.is_file():
        try:
            os.kill(int(nginx_pid.read_text().strip()), signal.SIGTERM)
        except (OSError, ValueError):
            pass

def stop(signum, frame):
    if process and process.poll() is None:
        try: os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError: pass
        try: process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            try: os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError: pass
    stop_nginx()
    sup_file.unlink(missing_ok=True)
    raise SystemExit(0)
signal.signal(signal.SIGTERM, stop)
attempt = 0
while True:
    if attempt > 0:
        stop_nginx()
        time.sleep(0.2)
    attempt += 1
    started = time.monotonic()
    try:
        process = subprocess.Popen(spec['command'], env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        pid_file.write_text(str(process.pid))
        with process.stdout:
            while data := process.stdout.read1(8192): log_chunk(data)
        process.wait()
    except OSError as error:
        log_chunk((str(error) + '\n').encode())
    finally:
        pid_file.unlink(missing_ok=True)
    if time.monotonic() - started >= 60: delay = 1
    time.sleep(delay)
    delay = min(delay * 2, 30)
`

export async function readHostedReleaseLogs(sandboxes: CubeSandboxService, actor: AuthActor,
  sandboxId: string, kind: 'template' | 'image', secrets: string[]) {
  // Include enough preceding context to redact a secret crossing the displayed tail boundary.
  const captureBytes = 131_072
  const command = kind === 'image'
    ? `python3 -c 'import json, pathlib, subprocess, sys
s = pathlib.Path("${runtimePath}/startup.json")
i = subprocess.run(["docker", "--host", "unix:///run/corevelos-image/docker.sock", "inspect", "corevelos-hosted"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
if i.returncode == 0:
    p = subprocess.run(["docker", "--host", "unix:///run/corevelos-image/docker.sock", "logs", "--tail", "32768", "corevelos-hosted"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if p.returncode != 0: raise SystemExit(1)
    sys.stdout.buffer.write(p.stdout[-${captureBytes}:])
elif s.is_file():
    d = json.loads(s.read_text())
    m = {"daemon": "Starting container runtime...", "pull": "Pulling application image...", "storage": "Preparing application storage...", "launch": "Starting application container..."}
    phase = d.get("phase")
    if phase in m: print(m[phase])
    else: raise SystemExit(1)
else:
    print("Preparing container runtime...")'`
    : `(for log in ${runtimePath}/application.previous.log ${runtimePath}/application.log; do
        if test -f "$log"; then tail -c ${captureBytes} "$log"; fi
      done) | tail -c ${captureBytes}`
  const logActor = { ...actor, [hostedReleaseActor]: true }
  const result = await sandboxes.runCommand(logActor, sandboxId,
    { command, timeoutMs: 5000, background: false, stdin: false })
  if (result.exitCode !== 0) throw conflict('Release logs are temporarily unavailable.')
  const literals = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const output = literals.length ? result.stdout.replace(new RegExp(literals.join('|'), 'g'), '[REDACTED]') : result.stdout
  return output.slice(-32_768)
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
    private readonly maxSandboxTimeoutSeconds = 86_400) {}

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
        if (recovery && !recovery.allowed) {
          return this.hosting.releases.recordLoss(probe, {
            allowRecovery: false,
            ...(recovery.status ? { status: recovery.status } : {}),
            ...(recovery.reason ? { reason: recovery.reason } : {}),
          })
        }
        if (hasDeadline) {
          return this.hosting.releases.recordLoss(probe, {
            allowRecovery: false,
            status: 'failed',
            reason: 'The runtime disappeared from the compute fleet.',
          })
        }
        const hardMax = await this.billing?.hardMaxLifetimeSecondsFor?.(subjectId)
        if (hardMax !== null && hardMax !== undefined && hardMax > 0) {
          return this.hosting.releases.recordLoss(probe, {
            allowRecovery: false,
            status: 'retired',
            reason: 'The free app reached its runtime deadline.',
          })
        }
        return this.hosting.releases.recordLoss(probe)
      }
      await this.hosting.releases.clearMissing(probe)
      throw error
    }
    await this.hosting.releases.clearMissing(probe)
  }

  private async deploy(release: ReleaseWork) {
    let failure = 'Sandbox provisioning failed unexpectedly.'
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
      this.stopSignal.signal.throwIfAborted()
      failure = 'The release environment could not be loaded. Check the revision and encryption key.'
      const environment = await this.hosting.environment.runtimeValues(release.service_id, release.environment_revision_id)
      failure = guestStartupFailure
      if (!await this.prepareGuest(release, actor, sandboxId)) {
        failure = 'The release template needs Python 3.11 and writable runtime storage.'
        throw conflict(failure)
      }
      failure = 'The release runtime could not start. Check the image digest, registry access, or executable.'
      await this.startApplication(runtime, actor, sandboxId, environment,
        catalog && volumeId ? catalogMount(catalog) : undefined, catalog?.id === 'n8n', catalog)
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
      await this.hosting.releases.fail(release, releaseFailureMessage(error, failure, expired))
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
    environment: { name: string, value: string }[], storage?: ReturnType<typeof catalogMount>, initializeN8n = false,
    catalog?: ReturnType<typeof catalogApp>) {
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
      ...(initializeN8n ? { catalogInitialization: 'n8n' } : {}) }
    await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/spec.json`, Buffer.from(JSON.stringify(spec)))
    if (release.spec.source.kind === 'template') {
      await this.sandboxes.uploadFile(actor, sandboxId, `${runtimePath}/supervisor.py`, Buffer.from(supervisor))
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
        ? `spid=$(cat ${runtimePath}/supervisor.pid 2>/dev/null || true); if [ -n "$spid" ]; then kill -TERM "$spid" 2>/dev/null || true; for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$spid" 2>/dev/null || break; sleep 1; done; fi`
        : 'docker --host unix:///run/corevelos-image/docker.sock stop --time 10 corevelos-hosted'
      await this.sandboxes.runCommand(releaseActor(release), sandboxId, {
        command,
        timeoutMs: 12_000, background: false, stdin: false,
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

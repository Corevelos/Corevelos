import { createHash, randomUUID } from 'node:crypto'
import { DockerTemplatePreparationSchema, type DockerTemplatePreparation, type PrepareDockerTemplateBody } from '@corevelos/contract'
import { AppError } from '../errors.js'
import type { SandboxDriver } from './sandboxDriver.js'
import { dockerImageRuntime, dockerTemplateRunner } from './dockerTemplateGuest.js'

const root = '/var/lib/corevelos-image-builds'
function python(script: string): string {
  return `python3 -c ${"'" + script.replaceAll("'", "'\\''") + "'"}`
}

export async function prepareDockerTemplate(driver: SandboxDriver, sandboxId: string, buildId: string, body: PrepareDockerTemplateBody): Promise<DockerTemplatePreparation> {
  const spec = { ...body, sandboxId, buildId }
  const fingerprint = createHash('sha256').update(JSON.stringify(spec)).digest('hex')
  // A 2000-file manifest exceeds Linux's per-argument limit. Use the guest
  // file transport; the shell only receives a fixed-size operator program.
  const incoming = `${root}/incoming/${randomUUID()}.json`
  await driver.makeDir(sandboxId, `${root}/incoming`)
  await driver.writeFile(sandboxId, incoming, JSON.stringify({ spec, fingerprint, runtime: dockerImageRuntime, runner: dockerTemplateRunner }))
  let result
  try {
    result = await driver.runCommand(sandboxId, { timeoutMs: 30_000, command: python(String.raw`import fcntl, json, os, pathlib, shutil, subprocess
incoming = pathlib.Path('${incoming}')
data = json.loads(incoming.read_text())
incoming.unlink()
if not shutil.which('docker') or not shutil.which('dockerd'): raise RuntimeError('Use the published Docker template for this build sandbox')
job = pathlib.Path('${root}') / data['spec']['buildId']
job.parent.mkdir(parents=True, exist_ok=True)
setup_lock = open(job.parent / 'setup.lock', 'w')
fcntl.flock(setup_lock, fcntl.LOCK_EX)
job.mkdir(exist_ok=True)
spec = job / 'spec.json'
try:
    with spec.open('x') as f: json.dump(dict(data['spec'], fingerprint=data['fingerprint']), f)
except FileExistsError:
    if json.loads(spec.read_text())['fingerprint'] != data['fingerprint']:
        print('INPUT_CONFLICT'); raise SystemExit(3)
runtime = pathlib.Path('/usr/local/lib/corevelos-image')
runtime.mkdir(parents=True, exist_ok=True)
pathlib.Path('/var/lib/corevelos-image').mkdir(exist_ok=True)
temporary = runtime / 'runtime.tmp'
temporary.write_text(data['runtime'])
temporary.replace(runtime / 'runtime.py')
wrapper = pathlib.Path('/usr/local/bin/corevelos-image')
wrapper.write_text('#!/bin/sh\nexec python3 /usr/local/lib/corevelos-image/runtime.py "$@"\n')
wrapper.chmod(0o755)
(job / 'worker.py').write_text(data['runner'])
try:
    with (job / 'status.json').open('x') as f: json.dump(dict(sandboxId=data['spec']['sandboxId'], buildId=data['spec']['buildId'], state='queued', phase='QUEUED', log=''), f)
except FileExistsError: pass
subprocess.Popen(['python3', str(job / 'worker.py'), str(job)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print('PREPARATION_ACCEPTED')`) })
  } finally { await driver.removeFile(sandboxId, incoming).catch(() => undefined) }
  if (result.exitCode !== 0) {
    if (result.stdout.includes('INPUT_CONFLICT')) throw new AppError(409, 'conflict', 'This build ID already has different inputs. Reuse it only for an identical retry.')
    throw new AppError(409, 'template_source_invalid', 'Could not initialize the Docker build. Use a running, disposable Docker sandbox with Python 3 and enough writable disk.')
  }
  return getDockerTemplatePreparation(driver, sandboxId, buildId)
}

export async function getDockerTemplatePreparation(driver: SandboxDriver, sandboxId: string, buildId: string): Promise<DockerTemplatePreparation> {
  const result = await driver.runCommand(sandboxId, { timeoutMs: 15_000, command: python(`import fcntl, json, pathlib, time
job = pathlib.Path('${root}') / '${buildId}'
if not (job / 'status.json').is_file():
    print('BUILD_NOT_FOUND'); raise SystemExit(4)
data = json.loads((job / 'status.json').read_text())
if data['state'] in ('queued', 'building') and time.time() - (job / 'status.json').stat().st_mtime > 30:
    with (job / 'worker.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            data.update(state='failed', phase='INTERRUPTED', message='The preparation worker stopped unexpectedly. Inspect this sandbox and use a new build ID; unknown Docker work is never replayed automatically.')
        except BlockingIOError: pass
log = job / 'log.txt'
if log.is_file():
    with log.open('rb') as f:
        f.seek(max(0, log.stat().st_size - 16384))
        data['log'] = f.read(16384).decode('utf-8', errors='replace')
print(json.dumps(data))`) })
  if (result.exitCode !== 0) throw new AppError(result.stdout.includes('BUILD_NOT_FOUND') ? 404 : 502, result.stdout.includes('BUILD_NOT_FOUND') ? 'not_found' : 'upstream_error', 'Docker preparation status is unavailable. Preserve the build sandbox and retry the status request.')
  const parsed = DockerTemplatePreparationSchema.safeParse((() => { try { return JSON.parse(result.stdout) } catch { return null } })())
  if (!parsed.success || parsed.data.sandboxId !== sandboxId || parsed.data.buildId !== buildId) throw new AppError(502, 'upstream_error', 'Docker preparation returned an invalid status. Preserve the build sandbox for inspection.')
  return parsed.data
}

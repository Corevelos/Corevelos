import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

// Exercises the builder worker's pure helpers through python3 without running a build.
const WORKER = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosted-build.py', import.meta.url))

const PRELUDE = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('worker', ${JSON.stringify(WORKER)})
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
def emit(value):
    print(json.dumps(value))
`

function python(body: string, timeoutMs = 30_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', `${PRELUDE}\n${body}`], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('python helper timed out')) }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`python exited ${code}: ${stderr}`))
      try {
        resolve(JSON.parse(stdout.trim().split('\n').at(-1)!))
      } catch (error) {
        reject(new Error(`invalid python output: ${stdout} ${stderr} ${String(error)}`))
      }
    })
  })
}

test('worker imports without side effects', async () => {
  const result = await python(`emit({'spec': worker.spec, 'log_exists': worker.log.raw == b''})`)
  assert.deepEqual(result, { spec: {}, log_exists: true })
})

test('build log redacts secrets, their base64 forms, and secrets split across chunks or the tail window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-'))
  try {
    const result = await python(`
import base64
from pathlib import Path
secret = 'sk_live_51HxAbCdEfGh'
other = 'p@ss:word/with+chars'
log = worker.BuildLog(Path(${JSON.stringify(dir)}) / 'build.log', limit=200)
log.set_secrets([secret, other, 'abcde'])
log.append(b'step 1 token=' + secret.encode() + b' b64=' + base64.b64encode(other.encode()) + b' short=abcde\\n')
# A secret streamed across two chunks must never be persisted partially.
log.append(b'next=' + secret[:7].encode())
log.flush(final=False)
partial = (Path(${JSON.stringify(dir)}) / 'build.log').read_bytes()
log.append(secret[7:].encode() + b' done\\n')
log.flush()
full = (Path(${JSON.stringify(dir)}) / 'build.log').read_bytes()
# Overflow the tail window so the window starts in the middle of a secret.
tail = worker.BuildLog(Path(${JSON.stringify(dir)}) / 'tail.log', limit=64)
tail.set_secrets([secret])
tail.append(b'x' * 40 + secret.encode() + b'y' * 50)
cut = tail.rendered()
emit({
  'partial': partial.decode(), 'full': full.decode(), 'cut': cut.decode(),
  'scrub': log.scrub('failed with ' + other),
  'b64_patterns': base64.b64encode(secret.encode()) in log.patterns,
})
`) as Record<string, string | boolean>
    const leaked = (text: string) => ['sk_live', 'AbCdEfGh', 'p@ss:word', Buffer.from('p@ss:word/with+chars').toString('base64')]
      .some(fragment => text.includes(fragment))
    assert.equal(leaked(result.partial as string), false, `partial log leaked: ${result.partial}`)
    assert.equal(leaked(result.full as string), false, `full log leaked: ${result.full}`)
    assert.match(result.full as string, /token=\[redacted\] b64=\[redacted\] short=abcde/)
    assert.match(result.full as string, /next=\[redacted\] done/)
    assert.equal(leaked(result.cut as string), false, `tail window leaked: ${result.cut}`)
    assert.ok((result.cut as string).length <= 64)
    assert.equal(result.scrub, 'failed with [redacted]')
    assert.equal(result.b64_patterns, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('build log redaction merges overlapping secrets', async () => {
  const result = await python(`
m = worker.secret_matcher(worker.redaction_patterns(['abcdef1', 'def1ghijk']))
emit(worker.redact(b'xxabcdef1ghijkyy', m).decode())
`)
  assert.equal(result, 'xx[redacted]yy')
})

test('build environment validation skips reserved names and rejects invalid input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-env-'))
  try {
    const result = await python(`
from pathlib import Path
d = Path(${JSON.stringify(dir)}) / 'env'
d.mkdir()
entries = [{'name': n, 'kind': 'variable', 'value': 'v-' + n} for n in ['NEXT_PUBLIC_API', 'PATH', 'GIT_DIR', 'LD_PRELOAD', 'BUILDKIT_HOST', 'RAILPACK_NODE_VERSION', 'HOME']]
entries.append({'name': 'DATABASE_URL', 'kind': 'secret', 'value': 'postgres://u:hunter22@db/app'})
entries.append({'name': 'LEGACY_TOKEN', 'value': 'no-kind-means-secret'})
(d / 'env.json').write_text(json.dumps(entries))
accepted, skipped, secret_values = worker.load_build_env(d)
errors = []
for bad in ([{'name': '1BAD', 'value': 'x'}], [{'name': 'A', 'kind': 'public', 'value': 'x'}], [{'name': 'A', 'value': 'x\\u0000'}], [{'name': 'A'}], 'nope',
            [{'name': f'N{i}', 'value': 'x'} for i in range(129)], [{'name': 'BIG', 'value': 'x' * (97 * 1024)}]):
    try:
        worker.validate_build_env(bad)
        errors.append(False)
    except RuntimeError:
        errors.append(True)
emit({'accepted': accepted, 'skipped': skipped, 'secrets': secret_values, 'deleted': not d.exists(), 'errors': errors})
`) as { accepted: [string, string][], skipped: string[], secrets: string[], deleted: boolean, errors: boolean[] }
    assert.deepEqual(result.accepted.map(([name]) => name), ['NEXT_PUBLIC_API', 'RAILPACK_NODE_VERSION', 'DATABASE_URL', 'LEGACY_TOKEN'])
    // Every entry is a build secret, but only secret-kind values are redacted from logs.
    assert.deepEqual(result.secrets, ['postgres://u:hunter22@db/app', 'no-kind-means-secret'])
    assert.deepEqual(result.skipped.sort(), ['BUILDKIT_HOST', 'GIT_DIR', 'HOME', 'LD_PRELOAD', 'PATH'])
    assert.equal(result.deleted, true)
    assert.deepEqual(result.errors, [true, true, true, true, true, true, true])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('railpack prepare passes --env KEY=VALUE before user code and buildctl carries secret values only in env', async () => {
  const result = await python(`
from pathlib import Path
entries = [('NEXT_PUBLIC_API', 'https://api.example.test'), ('DATABASE_URL', 'postgres://user:hunter22@db/app')]
previous = worker.validate_previous([{'name': 'node', 'version': '22.11.0'}, {'name': 'python', 'version': '3.13.1'},
  {'name': '-rf', 'version': '1'}, {'name': 'go', 'version': '1.2 3'}, 'junk', {'name': 'bun'}])
cmd = worker.railpack_prepare_command(Path('/src'), Path('/plan'), entries, previous, False)
cmd_with_start = worker.railpack_prepare_command(Path('/src'), Path('/plan'), [], [], True)
args, env = worker.buildctl_secret_args(entries)
emit({'cmd': cmd, 'cmd_with_start': cmd_with_start, 'args': args, 'env': env, 'previous': previous,
      'not_list': worker.validate_previous(None)})
`) as { cmd: string[], cmd_with_start: string[], args: string[], env: Record<string, string>, previous: string[][], not_list: unknown[] }
  assert.deepEqual(result.cmd, ['railpack', 'prepare', '--plan-out', '/plan/railpack-plan.json', '--info-out', '/plan/railpack-info.json',
    '--env', 'NEXT_PUBLIC_API=https://api.example.test', '--env', 'DATABASE_URL=postgres://user:hunter22@db/app',
    '--previous', 'node@22.11.0', '--previous', 'python@3.13.1',
    '--error-missing-start', '/src'])
  assert.ok(!result.cmd_with_start.includes('--error-missing-start'))
  assert.deepEqual(result.args, ['--secret', 'id=NEXT_PUBLIC_API,env=COREVELOS_BUILD_SECRET_0',
    '--secret', 'id=DATABASE_URL,env=COREVELOS_BUILD_SECRET_1'])
  assert.deepEqual(result.env, { COREVELOS_BUILD_SECRET_0: 'https://api.example.test', COREVELOS_BUILD_SECRET_1: 'postgres://user:hunter22@db/app' })
  assert.ok(!result.args.some(arg => arg.includes('hunter22')))
  assert.deepEqual(result.previous, [['node', '22.11.0'], ['python', '3.13.1']])
  assert.deepEqual(result.not_list, [])
})

test('checkout symlink guard rejects links that resolve outside the checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-links-'))
  try {
    const result = await python(`
import os
from pathlib import Path
base = Path(${JSON.stringify(dir)})
repo = base / 'repo'
(repo / 'src' / 'nested').mkdir(parents=True)
(repo / 'src' / 'app.js').write_text('x')
os.symlink('app.js', repo / 'src' / 'alias.js')
os.symlink('../src', repo / 'src' / 'nested' / 'up')
os.symlink('missing-inside', repo / 'dangling')
clean = worker.escaping_symlinks(repo)
os.symlink('/etc/passwd', repo / 'src' / 'passwd')
os.symlink('../../inside-root', repo / 'src' / 'nested' / 'inside')
os.symlink('../../../outside', repo / 'src' / 'nested' / 'escape')
os.symlink('/', repo / 'rootdir')
dirty = sorted(worker.escaping_symlinks(repo))
emit({'clean': clean, 'dirty': dirty})
`) as { clean: string[], dirty: string[] }
    assert.deepEqual(result.clean, [])
    assert.deepEqual(result.dirty, ['rootdir', 'src/nested/escape', 'src/passwd'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker isolates BuildKit build steps in a CNI bridge and removes non-baseline processes', async () => {
  const result = await python(`
import tempfile
from pathlib import Path
config = worker.buildkit_config_toml(2, '127.0.0.1:4567')
check_cmd, add_cmd = worker.build_network_isolation_commands()
table = {1: (0, 'S'), 2: (1, 'S'), 3: (2, 'Z'), 4: (1, 'S'), 5: (2, 'S')}
filtered = worker.non_baseline_pids(table, frozenset({1, 2, 3, 4}), 2)
snapshot_has_self = os.getpid() in worker.snapshot_processes()
try:
    worker.snapshot_processes('/nonexistent-proc-root')
    snapshot_failed_closed = False
except RuntimeError:
    snapshot_failed_closed = True
empty_baseline_failed_closed = worker.kill_non_baseline_processes(frozenset(), timeout=0.01) is False
anc_table = {1: (0, 'S'), 10: (1, 'S'), 11: (10, 'S'), 12: (11, 'S'), 13: (1, 'S'), 14: (10, 'S')}
ancestor_filtered = worker.non_baseline_pids(anc_table, frozenset({1, 10}), 12, True)
with tempfile.TemporaryDirectory() as td:
    baseline_file = Path(td) / 'baseline.json'
    worker.save_baseline_pids(frozenset({9, 3, 5}), baseline_file)
    baseline_roundtrip = worker.load_baseline_pids(baseline_file) == frozenset({3, 5, 9})
    baseline_file.write_text('[]')
    try:
        worker.load_baseline_pids(baseline_file)
        empty_file_rejected = False
    except RuntimeError:
        empty_file_rejected = True
orig_load_baseline = worker.load_baseline_pids
orig_kill_non_baseline = worker.kill_non_baseline_processes
quiesce_call = {}
worker.load_baseline_pids = lambda: frozenset({1, 2})
worker.kill_non_baseline_processes = lambda baseline, **kwargs: (quiesce_call.update({'baseline': sorted(baseline), **kwargs}) or False)
try:
    try:
        worker.quiesce_build_processes()
        quiesce_failed_closed = False
    except RuntimeError:
        quiesce_failed_closed = True
finally:
    worker.load_baseline_pids = orig_load_baseline
    worker.kill_non_baseline_processes = orig_kill_non_baseline

class Result:
    def __init__(self, returncode, stderr=''):
        self.returncode = returncode
        self.stderr = stderr

original_run = worker.subprocess.run
calls = []
def fake_run(args, **kwargs):
    calls.append(list(args))
    return Result(1 if '-C' in args else 0, '')
worker.subprocess.run = fake_run
try:
    worker.isolate_build_network()
    installed = calls
    # Existing rule check success must not add a duplicate.
    calls = []
    worker.subprocess.run = lambda args, **kwargs: (calls.append(list(args)) or Result(0, ''))
    worker.isolate_build_network()
    existing_only = calls
    worker.subprocess.run = lambda args, **kwargs: Result(1, 'permission denied')
    try:
        worker.isolate_build_network()
        failed_closed = False
    except RuntimeError as error:
        failed_closed = 'isolate' in str(error).lower() and 'permission denied' in str(error).lower()
finally:
    worker.subprocess.run = original_run
emit({
  'network_mode': 'networkMode = "bridge"' in config,
  'bridge_name': 'bridgeName = "buildkit0"' in config,
  'bridge_subnet': 'bridgeSubnet = "10.10.0.0/16"' in config,
  'check_cmd': check_cmd,
  'add_cmd': add_cmd,
  'filtered': filtered,
  'snapshot_has_self': snapshot_has_self,
  'snapshot_failed_closed': snapshot_failed_closed,
  'empty_baseline_failed_closed': empty_baseline_failed_closed,
  'ancestor_filtered': ancestor_filtered,
  'baseline_roundtrip': baseline_roundtrip,
  'empty_file_rejected': empty_file_rejected,
  'quiesce_failed_closed': quiesce_failed_closed,
  'quiesce_call': quiesce_call,
  'installed': installed,
  'existing_only': existing_only,
  'failed_closed': failed_closed,
})
`) as {
    network_mode: boolean
    bridge_name: boolean
    bridge_subnet: boolean
    check_cmd: string[]
    add_cmd: string[]
    filtered: number[]
    snapshot_has_self: boolean
    snapshot_failed_closed: boolean
    empty_baseline_failed_closed: boolean
    ancestor_filtered: number[]
    baseline_roundtrip: boolean
    empty_file_rejected: boolean
    quiesce_failed_closed: boolean
    quiesce_call: { baseline: number[]; protect_ancestors?: boolean }
    installed: string[][]
    existing_only: string[][]
    failed_closed: boolean
  }
  assert.equal(result.network_mode, true)
  assert.equal(result.bridge_name, true)
  assert.equal(result.bridge_subnet, true)
  assert.deepEqual(result.check_cmd, ['iptables', '-w', '-C', 'INPUT', '-i', 'buildkit0', '-j', 'DROP'])
  assert.deepEqual(result.add_cmd, ['iptables', '-w', '-I', 'INPUT', '1', '-i', 'buildkit0', '-j', 'DROP'])
  assert.deepEqual(result.filtered, [5])
  assert.equal(result.snapshot_has_self, true)
  assert.equal(result.snapshot_failed_closed, true)
  assert.equal(result.empty_baseline_failed_closed, true)
  assert.deepEqual(result.ancestor_filtered, [13, 14])
  assert.equal(result.baseline_roundtrip, true)
  assert.equal(result.empty_file_rejected, true)
  assert.equal(result.quiesce_failed_closed, true)
  assert.deepEqual(result.quiesce_call, { baseline: [1, 2], protect_ancestors: true })
  assert.equal(result.installed.length, 2)
  assert.deepEqual(result.installed[0], result.check_cmd)
  assert.deepEqual(result.installed[1], result.add_cmd)
  assert.equal(result.existing_only.length, 1)
  assert.deepEqual(result.existing_only[0], result.check_cmd)
  assert.equal(result.failed_closed, true)
})

test('worker kills every descendant, including daemonized processes adopted as subreaper', async () => {
  const result = await python(`
import subprocess, time
subreaper = worker.become_subreaper()
# A process group plus a double-forked, setsid daemon that escapes its parent.
subprocess.Popen(['sh', '-c', 'sleep 300 & sleep 300 & wait'], start_new_session=True)
subprocess.run(['sh', '-c', '(setsid sleep 301 &) ; exit 0'])
time.sleep(0.5)
table = worker.process_table()
before = [pid for pid in worker.descendants(os.getpid(), table) if table[pid][1] != 'Z']
clean = worker.kill_descendants(timeout=5)
table = worker.process_table()
after = [pid for pid in worker.descendants(os.getpid(), table) if table[pid][1] != 'Z']
alive = [pid for pid in before if os.path.exists(f'/proc/{pid}') and worker.process_table().get(pid, (0, 'Z'))[1] != 'Z']
emit({'subreaper': subreaper, 'before': len(before), 'clean': clean, 'after': after, 'alive': alive})
`)
  const value = result as { subreaper: boolean, before: number, clean: boolean, after: number[], alive: number[] }
  assert.equal(value.subreaper, true)
  // sh + two sleeps + the adopted setsid daemon.
  assert.ok(value.before >= 4, `expected adopted daemon among descendants, saw ${value.before}`)
  assert.equal(value.clean, true)
  assert.deepEqual(value.after, [])
  assert.deepEqual(value.alive, [])
})

test('descendant discovery parses command names containing spaces and parentheses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-proc-'))
  try {
    const result = await python(`
from pathlib import Path
base = Path(${JSON.stringify(dir)})
for pid, ppid, comm in [(10, 1, 'init'), (20, 10, 'a b) (c'), (30, 20, 'child'), (40, 1, 'other'), (50, 30, 'z')]:
    (base / str(pid)).mkdir()
    (base / str(pid) / 'stat').write_text(f'{pid} ({comm}) S {ppid} 1 1 0 -1')
(base / 'self').mkdir()
table = worker.process_table(str(base))
emit(sorted(worker.descendants(10, table)))
`)
    assert.deepEqual(result, [20, 30, 50])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plain build variables stay readable in the log while secret values are redacted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-kinds-'))
  try {
    const result = await python(`
from pathlib import Path
accepted, skipped, secrets = worker.validate_build_env([
  {'name': 'NODE_ENV', 'kind': 'variable', 'value': 'production'},
  {'name': 'FEATURE', 'kind': 'variable', 'value': 'true'},
  {'name': 'API_TOKEN', 'kind': 'secret', 'value': 'tok_9f8e7d6c5b'},
  {'name': 'PIN', 'kind': 'secret', 'value': '12345'},
])
log = worker.BuildLog(Path(${JSON.stringify(dir)}) / 'build.log')
log.set_secrets(secrets)
log.append(b'NODE_ENV=production FEATURE=true token=tok_9f8e7d6c5b pin=12345\\n')
log.flush()
emit((Path(${JSON.stringify(dir)}) / 'build.log').read_text())
`)
    assert.equal(result, 'NODE_ENV=production FEATURE=true token=[redacted] pin=12345\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildctl command uses compressed OCI archive and local cache flags when enabled, and prefetch_cache always wipes auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-cache-'))
  try {
    const result = await python(`
from pathlib import Path
base = Path(${JSON.stringify(dir)})
worker.root = base
worker.archive = base / 'image.tar'
worker.cache_in = base / 'cache-in'
worker.cache_out = base / 'cache-out'
worker.temp_auth = base / 'auth'
worker.temp_auth.mkdir()
(worker.temp_auth / 'config.json').write_text('{"auths":{"r":{"auth":"secret"}}}')
worker.spec = {'cacheRef': ''}
worker.prefetch_cache()
auth_wiped_when_empty = not worker.temp_auth.exists()

# Valid vs invalid local cache checks
valid_dir = base / 'valid-cache'
valid_dir.mkdir()
(valid_dir / 'index.json').write_text('{}')
(valid_dir / 'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
invalid_dir = base / 'invalid-cache'
invalid_dir.mkdir()

cmd_cold = worker.buildctl_build_command(Path('/src'), ['--frontend', 'dockerfile.v0'], [], use_cache_in=False, export_cache=False)
cmd_warm = worker.buildctl_build_command(Path('/src'), ['--frontend', 'dockerfile.v0'], [], use_cache_in=True, export_cache=True)
cmd_railpack = worker.buildctl_build_command(Path('/src'), ['--frontend', 'gateway.v0'], [], use_cache_in=True, export_cache=True, cache_mode='max')
h_empty = worker.railpack_secrets_hash([], 'repo/a')
h1 = worker.railpack_secrets_hash([('B', '2'), ('A', '1')], 'repo/a')
h2 = worker.railpack_secrets_hash([('A', '1'), ('B', '2')], 'repo/a')
h3 = worker.railpack_secrets_hash([('A', '1'), ('B', '3')], 'repo/a')
h4 = worker.railpack_secrets_hash([('A', '1'), ('B', '2')], 'repo/b')
ck1 = worker.railpack_cache_key('repo/a')
ck2 = worker.railpack_cache_key('repo/a')
ck3 = worker.railpack_cache_key('repo/b')
bk_toml_2 = worker.buildkit_config_toml(1)
bk_toml_8 = worker.buildkit_config_toml(8)
emit({
  'auth_wiped_when_empty': auth_wiped_when_empty,
  'valid': worker.has_valid_local_cache(valid_dir),
  'invalid': worker.has_valid_local_cache(invalid_dir),
  'dir_size': worker.dir_size(valid_dir),
  'cmd_cold': cmd_cold,
  'cmd_warm': cmd_warm,
  'cmd_railpack': cmd_railpack,
  'h_empty': h_empty,
  'h1': h1,
  'h2': h2,
  'h3': h3,
  'h4': h4,
  'ck1': ck1,
  'ck2': ck2,
  'ck3': ck3,
  'bk_toml_2': bk_toml_2,
  'bk_toml_8': bk_toml_8,
})
`) as {
      auth_wiped_when_empty: boolean
      valid: boolean
      invalid: boolean
      dir_size: number
      cmd_cold: string[]
      cmd_warm: string[]
      cmd_railpack: string[]
      h_empty: string | null
      h1: string
      h2: string
      h3: string
      h4: string
      ck1: string
      ck2: string
      ck3: string
      bk_toml_2: string
      bk_toml_8: string
    }
    assert.equal(result.auth_wiped_when_empty, true)
    assert.equal(result.valid, true)
    assert.equal(result.invalid, false)
    assert.ok(result.dir_size > 0)
    assert.equal(result.h_empty, null)
    assert.equal(result.h1, result.h2)
    assert.notEqual(result.h1, result.h3)
    assert.notEqual(result.h1, result.h4)
    assert.match(result.h1, /^[a-f0-9]{64}$/)
    assert.equal(result.ck1, result.ck2)
    assert.notEqual(result.ck1, result.ck3)
    assert.match(result.ck1, /^corevelos-[a-f0-9]{16}$/)
    assert.match(result.bk_toml_2, /snapshotter = "overlayfs"/)
    assert.match(result.bk_toml_2, /gc = false/)
    assert.match(result.bk_toml_2, /max-parallelism = 2/)
    assert.match(result.bk_toml_8, /max-parallelism = 4/)
    assert.match(result.bk_toml_2, /\[worker\.containerd\]\n  enabled = false/)
    assert.ok(result.cmd_cold.some(arg => arg.startsWith('type=oci,name=corevelos-build:local,') && arg.endsWith(',compression=gzip,compression-level=1')))
    assert.equal(result.cmd_cold.includes('--import-cache'), false)
    assert.equal(result.cmd_cold.includes('--export-cache'), false)
    assert.ok(result.cmd_warm.includes('--import-cache'))
    assert.ok(result.cmd_warm.includes('--export-cache'))
    assert.ok(result.cmd_warm.some(arg => arg.startsWith('type=local,dest=') && arg.endsWith(',mode=min,compression=gzip,compression-level=1,ignore-error=true')))
    assert.ok(result.cmd_railpack.some(arg => arg.startsWith('type=local,dest=') && arg.endsWith(',mode=max,compression=gzip,compression-level=1,ignore-error=true')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildkit noise filter, error classifiers, and loopback Railpack mirror work accurately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-worker-mirror-'))
  try {
    const result = await python(`
import hashlib, http.client
from pathlib import Path

suppressed = []
p1, pending = worker.filter_buildkit_log_chunk(
    b'time="2026-12-20T11:01:39Z" level=warning msg="failed check for fsverity support" error="x"\\n'
    b'#24 exporting layers done\\n'
    b'time="2026-12-20T11:02:24Z" level=error msg="(*service).Write failed" error="rpc error: code = Unavailable desc = ingest ref \\"layer-sha256:' + (b'a' * 64) + b'\\" is locked: unavailable"\\n'
    b'time="2026-12-21T04:13:11Z" level=error msg="(*service).Write failed" error="rpc error: code = Unavailable desc = ingest ref \\\\\\"layer-sha256:' + (b'b' * 64) + b'\\\\\\" is locked: unavailable"\\n'
    b'partial line',
    b'', suppressed,
)
p2, pending = worker.filter_buildkit_log_chunk(b' continued\\n', pending, suppressed)

rp_py = worker.classify_railpack_failure('Detected Python\\nNo start command detected.', False)
rp_mono = worker.classify_railpack_failure('Railpack could not determine how to build the app.', False)
rp_other = worker.classify_railpack_failure('unexpected failure', True)
bk_oom = worker.classify_buildkit_failure('anything', [], oom_killed=True)
bk_install = worker.classify_buildkit_failure(
    'error: failed to solve: process "sh -c uv install" did not complete successfully: exit code: 2\\nunrecognized subcommand \\'install\\'',
    ['RAILPACK_INSTALL_CMD'],
)
bk_install_args = worker.classify_buildkit_failure(
    'error: failed to solve: process "sh -c uv pip install" did not complete successfully: exit code: 2\\nrequired arguments were not provided',
    ['RAILPACK_INSTALL_CMD'],
)
bk_pnpm = worker.classify_buildkit_failure(
    'ERROR packages field missing or empty\\nerror: failed to solve: process "pnpm install --frozen-lockfile" did not complete successfully: exit code: 1',
    [],
)
bk_step = worker.classify_buildkit_failure(
    'error: failed to solve: process "npm run build" did not complete successfully: exit code: 1',
    [],
)
bk_daemon = worker.classify_buildkit_failure('fatal transport error', [])
toml_mirror = worker.buildkit_config_toml(2, '127.0.0.1:4567')

cache = Path(${JSON.stringify(dir)}) / 'cache'
repo = cache / 'railwayapp' / 'railpack-builder'
blobs = repo / 'blobs' / 'sha256'
blobs.mkdir(parents=True)
manifest_bytes = b'{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}'
manifest_hex = hashlib.sha256(manifest_bytes).hexdigest()
blob_bytes = b'layer-data-bytes'
blob_hex = hashlib.sha256(blob_bytes).hexdigest()
(blobs / manifest_hex).write_bytes(manifest_bytes)
(blobs / blob_hex).write_bytes(blob_bytes)
(repo / 'refs.json').write_text(json.dumps({
    'manifests': {
        'mise-2026.12.3': {'digest': 'sha256:' + manifest_hex, 'mediaType': 'application/vnd.oci.image.manifest.v1+json'},
        'sha256:' + manifest_hex: {'digest': 'sha256:' + manifest_hex, 'mediaType': 'application/vnd.oci.image.manifest.v1+json'},
        'sha256:' + ('f' * 64): {'digest': 'sha256:' + manifest_hex, 'mediaType': 'application/vnd.oci.image.manifest.v1+json'},
    }
}))
server, addr = worker.start_local_registry_mirror(cache)
try:
    conn = http.client.HTTPConnection(addr, timeout=5)
    conn.request('GET', '/v2/')
    r_v2 = conn.getresponse(); r_v2.read()
    conn.request('GET', '/v2/railwayapp/railpack-builder/manifests/mise-2026.12.3')
    r_man = conn.getresponse(); man_body = r_man.read()
    conn.request('GET', '/v2/railwayapp/railpack-builder/manifests/sha256:' + ('f' * 64))
    r_mismatch = conn.getresponse(); r_mismatch.read()
    conn.request('HEAD', '/v2/railwayapp/railpack-builder/blobs/sha256:' + blob_hex)
    r_head = conn.getresponse(); r_head.read()
    conn.request('GET', '/v2/railwayapp/railpack-builder/blobs/sha256:' + blob_hex)
    r_blob = conn.getresponse(); blob_body = r_blob.read()
    conn.request('GET', '/v2/railwayapp/railpack-builder/manifests/missing-tag')
    r_miss = conn.getresponse(); r_miss.read()
    conn.request('GET', '/v2/railwayapp/../secrets/manifests/latest')
    r_trav = conn.getresponse(); r_trav.read()
    conn.request('PUT', '/v2/railwayapp/railpack-builder/manifests/mise-2026.12.3')
    r_put = conn.getresponse(); r_put.read()
    conn.close()
finally:
    server.shutdown()
    server.server_close()

emit({
  'filtered': (p1 + p2).decode(),
  'pending': pending.decode(),
  'suppressed_count': len(suppressed),
  'rp_py': rp_py, 'rp_mono': rp_mono, 'rp_other': rp_other,
  'bk_oom': bk_oom, 'bk_install': bk_install, 'bk_install_args': bk_install_args,
  'bk_pnpm': bk_pnpm, 'bk_step': bk_step, 'bk_daemon': bk_daemon,
  'toml_mirror': toml_mirror,
  'v2_status': r_v2.status,
  'man_status': r_man.status,
  'man_ct': r_man.getheader('Content-Type'),
  'man_digest': r_man.getheader('Docker-Content-Digest'),
  'man_ok': man_body == manifest_bytes,
  'mismatch_status': r_mismatch.status,
  'head_status': r_head.status,
  'head_len': r_head.getheader('Content-Length'),
  'blob_status': r_blob.status,
  'blob_ok': blob_body == blob_bytes,
  'miss_status': r_miss.status,
  'trav_status': r_trav.status,
  'put_status': r_put.status,
})
`) as Record<string, string | number | boolean>

    assert.equal(result.filtered, '#24 exporting layers done\npartial line continued\n')
    assert.equal(result.pending, '')
    assert.equal(result.suppressed_count, 2)
    assert.match(result.rp_py as string, /uvicorn app\.main:app --host 0\.0\.0\.0 --port 8080/)
    assert.match(result.rp_mono as string, /Root Directory/)
    assert.match(result.rp_other as string, /Railpack could not plan/)
    assert.match(result.bk_oom as string, /out-of-memory/)
    assert.match(result.bk_install as string, /RAILPACK_INSTALL_CMD failed \(`uv install`, exit code 2\)/)
    assert.match(result.bk_install_args as string, /RAILPACK_INSTALL_CMD failed \(`uv pip install`, exit code 2\)/)
    assert.match(result.bk_pnpm as string, /pnpm-workspace\.yaml/)
    assert.match(result.bk_step as string, /Build step failed: `npm run build` \(exit code 1\)/)
    assert.match(result.bk_daemon as string, /BuildKit could not build or export/)
    assert.match(result.toml_mirror as string, /\[registry\."ghcr\.io"\]\n  mirrors = \["127\.0\.0\.1:4567"\]\n\n\[registry\."127\.0\.0\.1:4567"\]\n  http = true/)
    assert.equal(result.v2_status, 200)
    assert.equal(result.man_status, 200)
    assert.equal(result.man_ct, 'application/vnd.oci.image.manifest.v1+json')
    assert.match(result.man_digest as string, /^sha256:[a-f0-9]{64}$/)
    assert.equal(result.man_ok, true)
    assert.equal(result.mismatch_status, 404)
    assert.equal(result.head_status, 200)
    assert.equal(result.head_len, '16')
    assert.equal(result.blob_status, 200)
    assert.equal(result.blob_ok, true)
    assert.equal(result.miss_status, 404)
    assert.equal(result.trav_status, 404)
    assert.equal(result.put_status, 501)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime resolve_container_command bypasses Railpack bash -c entrypoint for multi-token custom commands', async () => {
  const runtimePath = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosted-runtime.py', import.meta.url))
  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const code = `
import importlib.util, json, sys, types
sys.modules['docker'] = types.ModuleType('docker')
spec = importlib.util.spec_from_file_location('rt', ${JSON.stringify(runtimePath)})
rt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rt)
rp = {'Entrypoint': ['/bin/bash', '-c'], 'Cmd': ['uvicorn main:app --host 0.0.0.0 --port \${PORT:-8000}']}
df = {'Entrypoint': [], 'Cmd': ['python3', 'server.py']}
print(json.dumps({
  'rp_default': rt.resolve_container_command(rp, None, True, 8000),
  'rp_custom_env': rt.resolve_container_command(rp, ['uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '$PORT'], True, 8080),
  'rp_custom_no_env': rt.resolve_container_command(rp, ['uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '8080'], False, 8080),
  'rp_single_str': rt.resolve_container_command(rp, ['uvicorn app.main:app --host 0.0.0.0 --port 8080'], True, 8080),
  'rp_explicit_sh': rt.resolve_container_command(rp, ['sh', '-c', 'uvicorn app.main:app --port $PORT'], False, 8080),
  'df_custom': rt.resolve_container_command(df, ['python3', 'alt.py'], False, 8080),
}))
`
    const child = spawn('python3', ['-c', code], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', c => { out += c })
    child.stderr.on('data', c => { err += c })
    child.on('close', exitCode => {
      if (exitCode !== 0) return reject(new Error(`python exited ${exitCode}: ${err}`))
      resolve(JSON.parse(out.trim()))
    })
  })
  assert.deepEqual(result.rp_default, [[], ['/bin/bash', '-c', 'uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}']])
  assert.deepEqual(result.rp_custom_env, [[], ['uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', '8080']])
  assert.deepEqual(result.rp_custom_no_env, [['--entrypoint', 'uvicorn'], ['app.main:app', '--host', '0.0.0.0', '--port', '8080']])
  assert.deepEqual(result.rp_single_str, [[], ['/bin/bash', '-c', 'uvicorn app.main:app --host 0.0.0.0 --port 8080']])
  assert.deepEqual(result.rp_explicit_sh, [['--entrypoint', 'sh'], ['-c', 'uvicorn app.main:app --port $PORT']])
  assert.deepEqual(result.df_custom, [[], ['python3', 'alt.py']])
})

test('startup.log and registry stderr scrubbing redact credentials, enforce 0600, and bound tail size', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-startup-log-'))
  try {
    const runtimePath = fileURLToPath(new URL('../../../packages/control-plane/deploy/corevelos-hosted-runtime.py', import.meta.url))
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const code = `
import importlib.util, json, os, stat, sys, types
from pathlib import Path
sys.modules['docker'] = types.ModuleType('docker')
spec = importlib.util.spec_from_file_location('rt', ${JSON.stringify(runtimePath)})
rt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rt)
rt.root = Path(${JSON.stringify(dir)})
rt.startup_log = rt.root / 'startup.log'
rt.write_startup_log(
    'pull', 'auth',
    'error Authorization: Bearer secret_abc https://user:pw123@reg.example/v2 token=tok999 ' + ('x' * 20000) + ' END_MARKER',
)
mode = oct(stat.S_IMODE(rt.startup_log.stat().st_mode))
content = rt.startup_log.read_text()
print(json.dumps({
  'mode': mode,
  'size': len(content.encode()),
  'content_head': content[:200],
  'has_end': content.strip().endswith('END_MARKER'),
  'scrubbed_sample': rt.scrub_runtime_message('Authorization: Bearer xyz Bearer abc123 https://u:p@host/x password=mysecret ok'),
}))
`
      const child = spawn('python3', ['-c', code], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = '', err = ''
      child.stdout.on('data', c => { out += c })
      child.stderr.on('data', c => { err += c })
      child.on('close', exitCode => {
        if (exitCode !== 0) return reject(new Error(`python exited ${exitCode}: ${err}`))
        resolve(JSON.parse(out.trim()))
      })
    })
    assert.equal(result.mode, '0o600')
    assert.ok((result.size as number) <= 16 * 1024)
    assert.equal(result.has_end, true)
    assert.equal(result.scrubbed_sample, 'Authorization:[redacted] Bearer [redacted] https://[redacted]@host/x password=[redacted] ok')
    assert.ok(!(result.content_head as string).includes('secret_abc'))
    assert.ok(!(result.content_head as string).includes('pw123'))
    assert.ok(!(result.content_head as string).includes('tok999'))

    const workerScrub = await python(`
emit(worker.scrub_registry_stderr(b'push failed: Authorization: Bearer xyz https://u:s@r.example/p token=t123 denied'))
`) as string
    assert.ok(!workerScrub.includes('xyz'))
    assert.ok(!workerScrub.includes('u:s@'))
    assert.ok(!workerScrub.includes('t123'))
    assert.ok(workerScrub.includes('denied'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolve_monorepo_context lifts JS workspace members to root and leaves standalone apps alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-monorepo-'))
  try {
    const result = await python(`
import json
from pathlib import Path
root = Path(${JSON.stringify(dir)})

# pnpm + turbo workspace
pnpm_root = root / 'pnpm-mono'
(pnpm_root / 'apps' / 'api').mkdir(parents=True)
(pnpm_root / 'apps' / 'admin').mkdir(parents=True)
(pnpm_root / 'apps' / 'evil').mkdir(parents=True)
(pnpm_root / 'apps' / 'standalone-js').mkdir(parents=True)
(pnpm_root / 'services' / 'analytics' / 'app').mkdir(parents=True)
(pnpm_root / 'services' / 'webhooks').mkdir(parents=True)
(pnpm_root / 'package.json').write_text(json.dumps({
    'name': 'mono', 'private': True, 'packageManager': 'pnpm@11.25.0',
    'devDependencies': {'turbo': '^2.5.4'},
}))
(pnpm_root / 'pnpm-workspace.yaml').write_text("packages:\\n  - 'apps/*'\\n  - 'packages/*'\\n  - '!apps/ignored'\\n")
(pnpm_root / 'pnpm-lock.yaml').write_text("lockfileVersion: '9.0'\\n")
(pnpm_root / 'turbo.json').write_text('{}')
(pnpm_root / 'apps' / 'api' / 'package.json').write_text(json.dumps({
    'name': '@northstar/api', 'scripts': {'build': 'tsc', 'start': 'node dist/index.js'},
}))
(pnpm_root / 'apps' / 'admin' / 'package.json').write_text(json.dumps({
    'name': '@northstar/admin', 'scripts': {'build': 'vite build'}, 'devDependencies': {'vite': '^6.0.0'},
}))
(pnpm_root / 'apps' / 'evil' / 'package.json').write_text(json.dumps({
    'name': 'bad;rm -rf /', 'scripts': {'build': 'tsc', 'start': 'node dist/index.js'},
}))
(pnpm_root / 'apps' / 'standalone-js' / 'package.json').write_text(json.dumps({
    'name': 'standalone', 'scripts': {'build': 'tsc', 'start': 'node dist/index.js'},
}))
(pnpm_root / 'apps' / 'standalone-js' / 'package-lock.json').write_text('{}')
(pnpm_root / 'services' / 'analytics' / 'requirements.txt').write_text('fastapi==0.115.12\\nuvicorn==0.34.2\\n')
(pnpm_root / 'services' / 'analytics' / 'app' / '__init__.py').write_text('')
(pnpm_root / 'services' / 'analytics' / 'app' / 'main.py').write_text('from fastapi import FastAPI\\napp = FastAPI()\\n')
(pnpm_root / 'services' / 'webhooks' / 'Dockerfile').write_text('FROM python:3.12-slim\\n')

# npm workspace (no turbo)
npm_root = root / 'npm-mono'
(npm_root / 'apps' / 'web').mkdir(parents=True)
(npm_root / 'package.json').write_text(json.dumps({'name': 'npm-mono', 'workspaces': ['apps/*']}))
(npm_root / 'package-lock.json').write_text('{}')
(npm_root / 'apps' / 'web' / 'package.json').write_text(json.dumps({
    'name': 'web', 'scripts': {'build': 'next build', 'start': 'next start'},
}))

# bun workspace
bun_root = root / 'bun-mono'
(bun_root / 'apps' / 'svc').mkdir(parents=True)
(bun_root / 'package.json').write_text(json.dumps({'name': 'bun-mono', 'workspaces': {'packages': ['apps/*']}}))
(bun_root / 'bun.lock').write_text('{}')
(bun_root / 'apps' / 'svc' / 'package.json').write_text(json.dumps({
    'name': '@acme/svc', 'scripts': {'build': 'bun build', 'start': 'bun run dist/index.js'},
}))

api_ctx, api_ov = worker.resolve_monorepo_context(pnpm_root, pnpm_root / 'apps' / 'api', [])
admin_ctx, admin_ov = worker.resolve_monorepo_context(pnpm_root, pnpm_root / 'apps' / 'admin', [])
override_ctx, override_ov = worker.resolve_monorepo_context(
    pnpm_root, pnpm_root / 'apps' / 'api', [('RAILPACK_BUILD_CMD', 'custom')], has_runtime_command=True,
)
evil_ctx, evil_ov = worker.resolve_monorepo_context(pnpm_root, pnpm_root / 'apps' / 'evil', [])
standalone_ctx, standalone_ov = worker.resolve_monorepo_context(pnpm_root, pnpm_root / 'apps' / 'standalone-js', [])
py_ctx, py_ov = worker.resolve_monorepo_context(pnpm_root, pnpm_root / 'services' / 'analytics', [])
wh_ctx, wh_ov = worker.resolve_monorepo_context(pnpm_root, pnpm_root / 'services' / 'webhooks', [])
npm_ctx, npm_ov = worker.resolve_monorepo_context(npm_root, npm_root / 'apps' / 'web', [])
bun_ctx, bun_ov = worker.resolve_monorepo_context(bun_root, bun_root / 'apps' / 'svc', [])
emit({
    'api': {'lifted': api_ctx == pnpm_root.resolve(), 'ov': api_ov},
    'admin': {'lifted': admin_ctx == pnpm_root.resolve(), 'ov': admin_ov},
    'override': {'lifted': override_ctx == pnpm_root.resolve(), 'ov': override_ov},
    'evil': {'lifted': evil_ctx == pnpm_root.resolve(), 'ov': evil_ov},
    'standalone': {'lifted': standalone_ctx == (pnpm_root / 'apps' / 'standalone-js').resolve(), 'ov': standalone_ov},
    'py': {'lifted': py_ctx == (pnpm_root / 'services' / 'analytics').resolve(), 'ov': py_ov},
    'wh': {'lifted': wh_ctx == (pnpm_root / 'services' / 'webhooks').resolve(), 'ov': wh_ov},
    'npm': {'lifted': npm_ctx == npm_root.resolve(), 'ov': npm_ov},
    'bun': {'lifted': bun_ctx == bun_root.resolve(), 'ov': bun_ov},
})
`) as Record<string, { lifted: boolean, ov: Record<string, string> }>

    assert.equal(result.api!.lifted, true)
    assert.equal(result.api!.ov.build_cmd, 'pnpm exec turbo run build --filter=@northstar/api...')
    assert.equal(result.api!.ov.start_cmd, 'pnpm --filter @northstar/api start')

    assert.equal(result.admin!.lifted, true)
    assert.equal(result.admin!.ov.build_cmd, 'pnpm exec turbo run build --filter=@northstar/admin...')
    assert.equal(result.admin!.ov.start_cmd, undefined)
    assert.equal(result.admin!.ov.spa_output_dir, 'apps/admin/dist')

    assert.equal(result.override!.lifted, true)
    assert.equal(result.override!.ov.build_cmd, undefined)
    assert.equal(result.override!.ov.start_cmd, undefined)

    assert.equal(result.evil!.lifted, true)
    assert.equal(result.evil!.ov.build_cmd, undefined)
    assert.equal(result.evil!.ov.start_cmd, undefined)

    assert.equal(result.standalone!.lifted, true)
    assert.deepEqual(result.standalone!.ov, {})
    assert.equal(result.py!.lifted, true)
    assert.deepEqual(result.py!.ov, {})
    assert.equal(result.wh!.lifted, true)
    assert.deepEqual(result.wh!.ov, {})

    assert.equal(result.npm!.lifted, true)
    assert.equal(result.npm!.ov.build_cmd, 'npm --workspace=apps/web run build')
    assert.equal(result.npm!.ov.start_cmd, 'npm --workspace=apps/web run start')

    assert.equal(result.bun!.lifted, true)
    assert.equal(result.bun!.ov.build_cmd, 'bun --cwd apps/svc run build')
    assert.equal(result.bun!.ov.start_cmd, 'bun --cwd apps/svc run start')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detect_python_start_command infers unambiguous nested ASGI/WSGI apps without executing code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'corevelos-py-entry-'))
  try {
    const result = await python(`
from pathlib import Path
root = Path(${JSON.stringify(dir)})

fa = root / 'fastapi-app'
(fa / 'app').mkdir(parents=True)
(fa / 'requirements.txt').write_text('fastapi==0.115.12\\nuvicorn==0.34.2\\n')
(fa / 'app' / '__init__.py').write_text('')
(fa / 'app' / 'main.py').write_text('from fastapi import FastAPI\\napp = FastAPI()\\n')

fl = root / 'flask-app'
(fl / 'src').mkdir(parents=True)
(fl / 'requirements.txt').write_text('flask==3.0\\ngunicorn==23.0\\n')
(fl / 'src' / 'app.py').write_text('from flask import Flask\\napplication = Flask(__name__)\\n')

amb = root / 'ambiguous'
(amb / 'app').mkdir(parents=True)
(amb / 'src').mkdir(parents=True)
(amb / 'requirements.txt').write_text('fastapi\\nuvicorn\\n')
(amb / 'app' / 'main.py').write_text('app = FastAPI()\\n')
(amb / 'src' / 'main.py').write_text('app = FastAPI()\\n')

comment = root / 'comment-only'
(comment / 'app').mkdir(parents=True)
(comment / 'requirements.txt').write_text('fastapi\\nuvicorn\\n')
(comment / 'app' / 'main.py').write_text('# app = FastAPI()\\nVALUE = "app = FastAPI()"\\n')

emit({
    'fastapi': worker.detect_python_start_command(fa),
    'flask': worker.detect_python_start_command(fl),
    'ambiguous': worker.detect_python_start_command(amb),
    'comment': worker.detect_python_start_command(comment),
})
`) as Record<string, [string, string] | null>

    assert.deepEqual(result.fastapi, ['app/main.py', 'uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}'])
    assert.deepEqual(result.flask, ['src/app.py', 'gunicorn src.app:application --bind 0.0.0.0:${PORT:-8000}'])
    assert.equal(result.ambiguous, null)
    assert.equal(result.comment, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

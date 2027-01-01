"""Run a source build inside a disposable Cube MicroVM.

The module has no import-time side effects so its helpers can be unit tested;
`main()` loads the build spec and runs the requested phase.
"""

import ast
import base64
import ctypes
import fnmatch
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import subprocess
import sys
import threading
import time


root = Path('/var/lib/corevelos-build')
spec = {}
deadline = float('inf')
socket = 'unix:///run/corevelos-build/buildkit.sock'
buildctl = ['buildctl', '--addr', socket]
temp_auth = Path('/dev/shm/corevelos-build-registry')
temp_git_auth = Path('/dev/shm/corevelos-build-git')
temp_build_env = Path('/dev/shm/corevelos-build-env')
archive = root / 'image.tar'
cache_in = root / 'cache-in'
cache_out = root / 'cache-out'
max_archive_bytes = 768 * 1024 * 1024
max_cache_bytes = 1536 * 1024 * 1024
cache_prefetch_state = root / 'cache-prefetch.json'
buildkit_config_path = Path('/run/corevelos-build/buildkitd.toml')
buildkit_log_path = Path('/run/corevelos-build/buildkitd.log')
baseline_pids_path = Path('/run/corevelos-build/process-baseline.json')
railpack_cache_dir = Path('/opt/corevelos-railpack-cache')
allowed_mirror_repos = frozenset({'railwayapp/railpack-frontend', 'railwayapp/railpack-builder', 'railwayapp/railpack-runtime'})
buildkit_bridge_name = 'buildkit0'
buildkit_bridge_subnet = '10.10.0.0/16'
# Processes present when the build phase starts (including envd and guest
# daemons). Persisted for the quiesce phase, which runs before the control
# plane stages publish credentials and removes anything spawned afterwards.
build_baseline_pids = None
mirror_manifest_pattern = re.compile(r'^/v2/(railwayapp/[a-z0-9-]+)/(manifests|blobs)/([A-Za-z0-9._:@-]+)$')
digest_pattern = re.compile(r'^sha256:([a-f0-9]{64})$')
fsverity_warning_marker = 'msg="failed check for fsverity support"'
cache_lock_error_pattern = re.compile(r'msg="\(\*service\)\.Write failed".*ingest ref \\?"layer-sha256:[a-f0-9]{64}\\?" is locked: unavailable')
build_step_error_pattern = re.compile(r'error: failed to solve: process "(.*?)" did not complete successfully: exit code: (\d+)')
custom_railpack_cmd_vars = ('RAILPACK_INSTALL_CMD', 'RAILPACK_BUILD_CMD', 'RAILPACK_START_CMD')
js_lockfiles = ('pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb')
safe_pkg_name_pattern = re.compile(r'^(?:@[A-Za-z0-9._-]+/)?[A-Za-z0-9._-]+$')
safe_rel_path_pattern = re.compile(r'^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$')
spa_framework_outputs = (
    ('astro', 'dist'),
    ('react-scripts', 'build'),
    ('@docusaurus/core', 'build'),
)
python_nested_entrypoints = (
    'app/main.py',
    'app/app.py',
    'src/main.py',
    'src/app.py',
    'api/main.py',
    'backend/main.py',
)
asgi_factory_names = frozenset({'FastAPI', 'Starlette', 'Litestar', 'FastHTML'})
wsgi_factory_names = frozenset({'Flask'})
log_path = root / 'build.log'
max_log_bytes = 256 * 1024
env = {
    'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME': str(root), 'DOCKER_CONFIG': str(root / 'docker-config'),
    'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_TERMINAL_PROMPT': '0',
    'GIT_LFS_SKIP_SMUDGE': '1', 'LANG': 'C.UTF-8',
}

PR_SET_CHILD_SUBREAPER = 36
max_build_env_entries = 128
max_build_env_bytes = 96 * 1024
min_redacted_length = 6
redaction_marker = b'[redacted]'
env_name_pattern = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,127}')
package_name_pattern = r'[0-9A-Za-z][0-9A-Za-z._-]{0,63}'
package_version_pattern = r'[0-9A-Za-z][0-9A-Za-z._+-]{0,63}'
# Names that would override the builder's own toolchain, dynamic loader or
# BuildKit/Docker/Git configuration inside build steps.
reserved_env_names = frozenset({
    'PATH', 'HOME', 'PWD', 'OLDPWD', 'SHELL', 'USER', 'LOGNAME', 'HOSTNAME', 'TERM', 'TMPDIR',
    'IFS', 'ENV', 'BASH_ENV', 'CDPATH', 'PORT', 'DOCKER_CONFIG', 'DOCKER_HOST',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP',
})
reserved_env_prefixes = ('GIT_', 'LD_', 'BUILDKIT_', 'BUILDCTL_', 'DOCKER_', 'COREVELOS_')


class BuildLog:
    """Bounded build log whose persisted copy never contains build secret values.

    The raw tail stays in memory; the file only ever receives redacted bytes.
    Leading bytes that may hold the remainder of a secret cut off by the tail
    window are dropped, and trailing bytes that may be the start of a secret
    still being streamed are held back until the next chunk or a final flush.
    """

    def __init__(self, path, limit=max_log_bytes):
        self.path = path
        self.limit = limit
        self.raw = b''
        self.truncated = False
        self.patterns = []
        self.margin = 0
        self.matcher = None
        self.last_flush = 0.0

    def set_secrets(self, values):
        self.patterns = redaction_patterns(values)
        self.margin = max((len(item) for item in self.patterns), default=0)
        self.matcher = secret_matcher(self.patterns)

    def append(self, data):
        self.raw += data
        keep = self.limit + self.margin
        if len(self.raw) > keep:
            self.raw = self.raw[-keep:]
            self.truncated = True

    def rendered(self, final=True):
        skip = self.margin if self.truncated else 0
        hold = 0 if final else max(0, self.margin - 1)
        text = redact(self.raw, self.matcher, skip=skip, hold=hold)
        return text[-self.limit:]

    def flush(self, final=True):
        self.last_flush = time.monotonic()
        staged = self.path.with_name(self.path.name + '.tmp')
        staged.write_bytes(self.rendered(final))
        staged.replace(self.path)

    def maybe_flush(self, interval=1.0):
        if time.monotonic() - self.last_flush >= interval:
            self.flush(final=False)

    def scrub(self, text):
        return redact(text.encode(), self.matcher).decode(errors='replace')


log = BuildLog(log_path)


def redaction_patterns(values):
    """Secret values (UTF-8) plus their base64 encodings, longest first."""
    patterns = set()
    for value in values:
        raw = value.encode() if isinstance(value, str) else bytes(value)
        if len(raw) < min_redacted_length:
            continue
        patterns.add(raw)
        for encoded in (base64.b64encode(raw), base64.urlsafe_b64encode(raw)):
            patterns.add(encoded)
            stripped = encoded.rstrip(b'=')
            if len(stripped) >= min_redacted_length:
                patterns.add(stripped)
    return sorted(patterns, key=lambda item: (-len(item), item))


def secret_matcher(patterns):
    """Zero-width matcher reporting the longest secret starting at every offset (overlaps included)."""
    if not patterns:
        return None
    return re.compile(b'(?=(' + b'|'.join(re.escape(item) for item in patterns) + b'))')


def secret_spans(data, matcher):
    spans = []
    for match in matcher.finditer(data):
        start, stop = match.start(), match.end(1)
        if spans and start <= spans[-1][1]:
            spans[-1][1] = max(spans[-1][1], stop)
        else:
            spans.append([start, stop])
    return spans


def redact(data, matcher, skip=0, hold=0):
    """Replace secret matches; drop `skip` leading bytes and `hold` trailing bytes conservatively."""
    end = len(data) - hold
    if end <= skip:
        return b''
    if matcher is None:
        return data[skip:end]
    out = []
    position = skip
    for start, stop in secret_spans(data, matcher):
        if stop <= skip:
            continue
        if start >= end:
            break
        if start > position:
            out.append(data[position:start])
        if stop > end:
            # A complete secret straddles the held-back tail: stop before it.
            position = end
            break
        out.append(redaction_marker)
        position = stop
    if position < end:
        out.append(data[position:end])
    return b''.join(out)


def status(phase, **details):
    staged = root / 'status.tmp'
    staged.write_text(json.dumps(dict(phase=phase, **details)) + '\n')
    staged.replace(root / 'status.json')


def stop(proc):
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()


def become_subreaper():
    """Adopt orphaned descendants so daemonized build processes stay visible."""
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        return libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    except (OSError, AttributeError):
        return False


def process_table(proc_root='/proc'):
    """Map pid -> (ppid, state) for every visible process."""
    table = {}
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return table
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            with open(os.path.join(proc_root, entry, 'stat'), 'rb') as handle:
                stat = handle.read().decode(errors='replace')
        except OSError:
            continue
        # The command name may contain spaces and parentheses: parse after the last ')'.
        fields = stat[stat.rfind(')') + 2:].split()
        if len(fields) >= 2 and fields[1].lstrip('-').isdigit():
            table[int(entry)] = (int(fields[1]), fields[0])
    return table


def descendants(ancestor, table):
    children = {}
    for pid, (ppid, _) in table.items():
        children.setdefault(ppid, []).append(pid)
    found = []
    pending = list(children.get(ancestor, []))
    while pending:
        pid = pending.pop()
        if pid == ancestor or pid in found:
            continue
        found.append(pid)
        pending.extend(children.get(pid, []))
    return found


def reap_children():
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            return


def kill_descendants(ancestor=None, timeout=10.0, proc_root='/proc'):
    """SIGKILL every live descendant of `ancestor` until none remain. Returns True when clean."""
    ancestor = os.getpid() if ancestor is None else ancestor
    own = ancestor == os.getpid()
    until = time.monotonic() + timeout
    while True:
        table = process_table(proc_root)
        live = [pid for pid in descendants(ancestor, table) if table[pid][1] != 'Z']
        if not live:
            if own:
                reap_children()
            return True
        for pid in live:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        if own:
            reap_children()
        if time.monotonic() >= until:
            return False
        time.sleep(0.1)


def snapshot_processes(proc_root='/proc'):
    """Return the set of PIDs present at the start of a build phase."""
    table = process_table(proc_root)
    if os.getpid() not in table:
        raise RuntimeError('Could not snapshot build processes from /proc.')
    return frozenset(table)


def ancestor_pids(table, pid):
    """PIDs from `pid` up to the top of its current parent chain."""
    protected = {pid}
    current = table.get(pid)
    while current is not None:
        ppid = current[0]
        if ppid <= 0 or ppid in protected:
            break
        protected.add(ppid)
        current = table.get(ppid)
    return protected


def non_baseline_pids(table, baseline_pids, own_pid, protect_ancestors=False):
    """Live PIDs created after the baseline snapshot, excluding the caller.

    `protect_ancestors` keeps the process that invoked quiesce (and its parent
    shell/envd) alive so the control plane receives the result.
    """
    if not baseline_pids:
        return []
    protected = ancestor_pids(table, own_pid) if protect_ancestors else {own_pid}
    return sorted(pid for pid, (_ppid, state) in table.items()
                  if pid not in baseline_pids and pid not in protected and state != 'Z')


def save_baseline_pids(baseline_pids, path=baseline_pids_path):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as handle:
        json.dump(sorted(baseline_pids), handle)
    os.replace(temporary, path)


def load_baseline_pids(path=baseline_pids_path):
    raw = json.loads(path.read_text())
    if (not isinstance(raw, list) or not raw
            or not all(isinstance(pid, int) and not isinstance(pid, bool) and pid > 0 for pid in raw)):
        raise RuntimeError('The build process baseline is invalid.')
    return frozenset(raw)


def kill_non_baseline_processes(baseline_pids, timeout=10.0, proc_root='/proc', protect_ancestors=False):
    """SIGKILL processes created during the build outside our descendant tree.

    A build step that escaped its container via a guest service (for example
    envd) is not a descendant of the worker and survives kill_descendants().
    The quiesce phase runs this before the control plane stages publish
    credentials, so no such process can read them.
    """
    if not baseline_pids:
        return False
    own = os.getpid()
    until = time.monotonic() + timeout
    while True:
        table = process_table(proc_root)
        if own not in table:
            return False
        live = non_baseline_pids(table, baseline_pids, own, protect_ancestors)
        if not live:
            return True
        for pid in live:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        reap_children()
        if time.monotonic() >= until:
            return False
        time.sleep(0.1)


def load_build_env(directory=temp_build_env):
    """Read and immediately delete build-time environment entries uploaded by the control plane."""
    path = directory / 'env.json'
    try:
        if not path.is_file():
            return [], [], []
        with path.open('rb') as handle:
            data = handle.read(max_build_env_bytes * 8 + 1)
    finally:
        shutil.rmtree(directory, ignore_errors=True)
    if len(data) > max_build_env_bytes * 8:
        raise RuntimeError('The build environment is too large.')
    try:
        entries = json.loads(data)
    except ValueError:
        raise RuntimeError('The build environment is invalid.') from None
    return validate_build_env(entries)


def validate_build_env(entries):
    """Return (accepted [(name, value)], skipped names, secret values to redact).

    Every accepted entry becomes a BuildKit secret, but only `secret`-kind values
    are redacted from logs; plain variables (NODE_ENV=production) stay readable.
    Entries without a kind are treated as secrets.
    """
    if not isinstance(entries, list) or len(entries) > max_build_env_entries:
        raise RuntimeError(f'The build environment must contain at most {max_build_env_entries} variables.')
    accepted, skipped, secrets, seen, size = [], [], [], set(), 0
    for entry in entries:
        name = entry.get('name') if isinstance(entry, dict) else None
        value = entry.get('value') if isinstance(entry, dict) else None
        kind = entry.get('kind', 'secret') if isinstance(entry, dict) else None
        if not isinstance(name, str) or not isinstance(value, str) or not env_name_pattern.fullmatch(name) or '\0' in value \
                or kind not in ('secret', 'variable'):
            raise RuntimeError('The build environment contains an invalid variable.')
        if name in seen:
            continue
        seen.add(name)
        if name in reserved_env_names or name.startswith(reserved_env_prefixes):
            skipped.append(name)
            continue
        size += len(name) + len(value.encode())
        if size > max_build_env_bytes:
            raise RuntimeError('The build environment exceeds 96 KiB.')
        accepted.append((name, value))
        if kind == 'secret':
            secrets.append(value)
    return accepted, skipped, secrets


def secret_env_name(index):
    return f'COREVELOS_BUILD_SECRET_{index}'


def buildctl_secret_args(entries):
    """`--secret` flags plus the private environment that carries their values (never argv)."""
    args, values = [], {}
    for index, (name, value) in enumerate(entries):
        variable = secret_env_name(index)
        args += ['--secret', f'id={name},env={variable}']
        values[variable] = value
    return args, values


def dir_size(directory, limit=200_000):
    total = 0
    seen = 0
    for current, dirs, files in os.walk(directory, followlinks=False):
        for name in files:
            seen += 1
            if seen > limit:
                return max_cache_bytes + 1
            try:
                total += os.lstat(os.path.join(current, name)).st_size
            except OSError:
                continue
    return total


def has_valid_local_cache(directory):
    return (directory / 'index.json').is_file() and (directory / 'oci-layout').is_file()


def railpack_secrets_hash(entries, scope=''):
    """Deterministic SHA-256 cache-busting digest for Railpack frontend `build-arg:secrets-hash`."""
    if not entries:
        return None
    digest = hashlib.sha256()
    digest.update(b'corevelos-railpack-secrets-v1\0')
    digest.update(scope.encode('utf-8'))
    digest.update(b'\0')
    for name, value in sorted(entries, key=lambda item: item[0]):
        digest.update(name.encode('utf-8'))
        digest.update(b'\0')
        digest.update(value.encode('utf-8'))
        digest.update(b'\0')
    return digest.hexdigest()


def railpack_cache_key(scope=''):
    """Deterministic per-service cache-key prefix for Railpack frontend `build-arg:cache-key`."""
    digest = hashlib.sha256()
    digest.update(b'corevelos-railpack-cache-key-v1\0')
    digest.update((scope or 'default').encode('utf-8'))
    return 'corevelos-' + digest.hexdigest()[:16]


def buildkit_config_toml(cpu_count=None, mirror_addr=None):
    """BuildKit daemon configuration tuned for single-shot disposable MicroVMs."""
    cpus = cpu_count if cpu_count is not None else (os.cpu_count() or 2)
    parallelism = min(4, max(2, int(cpus)))
    config = (
        '[worker.oci]\n'
        '  enabled = true\n'
        '  snapshotter = "overlayfs"\n'
        '  gc = false\n'
        f'  max-parallelism = {parallelism}\n'
        '  networkMode = "bridge"\n'
        f'  bridgeName = "{buildkit_bridge_name}"\n'
        f'  bridgeSubnet = "{buildkit_bridge_subnet}"\n'
        '\n'
        '[worker.containerd]\n'
        '  enabled = false\n'
    )
    if mirror_addr:
        config += (
            '\n'
            '[registry."ghcr.io"]\n'
            f'  mirrors = ["{mirror_addr}"]\n'
            '\n'
            f'[registry."{mirror_addr}"]\n'
            '  http = true\n'
        )
    return config


def load_railpack_mirror_repos(cache_dir=railpack_cache_dir):
    """Load pre-baked read-only OCI layout metadata for public Railpack images."""
    repos = {}
    if not cache_dir.is_dir():
        return repos
    for repo in sorted(allowed_mirror_repos):
        repo_dir = cache_dir / repo
        refs_path = repo_dir / 'refs.json'
        blobs_dir = repo_dir / 'blobs' / 'sha256'
        if not (refs_path.is_file() and blobs_dir.is_dir()):
            continue
        try:
            refs = json.loads(refs_path.read_text())
        except (OSError, ValueError):
            continue
        manifests = refs.get('manifests') if isinstance(refs, dict) else None
        if not isinstance(manifests, dict) or not manifests:
            continue
        repos[repo] = {'dir': repo_dir, 'blobs': blobs_dir, 'manifests': manifests}
    return repos


def start_local_registry_mirror(cache_dir=railpack_cache_dir):
    """Serve pre-baked public Railpack images over loopback HTTP for BuildKit.

    Returns `(server, '127.0.0.1:<port>')`, or `(None, None)` when no pre-baked
    cache is present (preserving full compatibility with older builder templates).
    Any uncached manifest/blob returns a standard 404 so BuildKit falls back to ghcr.io.
    """
    repos = load_railpack_mirror_repos(cache_dir)
    if not repos:
        return None, None

    class MirrorHandler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, _fmt, *_args):
            return

        def _send_json(self, code, payload, extra_headers=None):
            body = json.dumps(payload).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Docker-Distribution-Api-Version', 'registry/2.0')
            if extra_headers:
                for key, value in extra_headers.items():
                    self.send_header(key, value)
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def _send_file(self, path, content_type, digest_header=None):
            size = path.stat().st_size
            self.send_response(200)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(size))
            self.send_header('Docker-Distribution-Api-Version', 'registry/2.0')
            if digest_header:
                digest_match = digest_pattern.fullmatch(digest_header) if isinstance(digest_header, str) else None
                if not digest_match:
                    raise ValueError('refusing to emit invalid Docker-Content-Digest header')
                safe_digest = 'sha256:' + digest_match.group(1)
                self.send_header('Docker-Content-Digest', safe_digest)
            self.end_headers()
            if self.command == 'HEAD':
                return
            with path.open('rb') as handle:
                while True:
                    chunk = handle.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)

        def _handle_read(self):
            path = self.path.split('?', 1)[0]
            if path in ('/v2', '/v2/'):
                self._send_json(200, {})
                return
            match = mirror_manifest_pattern.fullmatch(path)
            if not match:
                self._send_json(404, {'errors': [{'code': 'NAME_UNKNOWN', 'message': 'repository not cached'}]})
                return
            repo, kind, ref = match.groups()
            meta = repos.get(repo)
            if meta is None:
                self._send_json(404, {'errors': [{'code': 'NAME_UNKNOWN', 'message': 'repository not cached'}]})
                return
            if kind == 'manifests':
                entry = meta['manifests'].get(ref)
                digest_match = digest_pattern.fullmatch(entry['digest']) if isinstance(entry, dict) and isinstance(entry.get('digest'), str) else None
                media_type = entry.get('mediaType') if isinstance(entry, dict) and isinstance(entry.get('mediaType'), str) else None
                if not digest_match or not media_type or (ref.startswith('sha256:') and entry['digest'] != ref):
                    self._send_json(404, {'errors': [{'code': 'MANIFEST_UNKNOWN', 'message': 'manifest unknown'}]})
                    return
                blob_path = meta['blobs'] / digest_match.group(1)
                if not blob_path.is_file():
                    self._send_json(404, {'errors': [{'code': 'MANIFEST_UNKNOWN', 'message': 'manifest unknown'}]})
                    return
                self._send_file(blob_path, media_type, entry['digest'])
                return
            digest_match = digest_pattern.fullmatch(ref)
            if not digest_match:
                self._send_json(404, {'errors': [{'code': 'BLOB_UNKNOWN', 'message': 'blob unknown'}]})
                return
            blob_path = meta['blobs'] / digest_match.group(1)
            if not blob_path.is_file():
                self._send_json(404, {'errors': [{'code': 'BLOB_UNKNOWN', 'message': 'blob unknown'}]})
                return
            self._send_file(blob_path, 'application/octet-stream', ref)

        def do_GET(self):
            self._handle_read()

        def do_HEAD(self):
            self._handle_read()

    server = ThreadingHTTPServer(('127.0.0.1', 0), MirrorHandler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    return server, f'{host}:{port}'


def filter_buildkit_log_chunk(raw_data, pending, suppressed):
    """Filter benign BuildKit noise lines while preserving them in `suppressed` for failures."""
    combined = pending + raw_data
    lines = combined.splitlines(keepends=True)
    if lines and not lines[-1].endswith((b'\n', b'\r')):
        next_pending = lines.pop()
    else:
        next_pending = b''
    kept = []
    for line in lines:
        text = line.decode('utf-8', errors='replace')
        if fsverity_warning_marker in text:
            continue
        if cache_lock_error_pattern.search(text):
            suppressed.append(line)
            continue
        kept.append(line)
    return b''.join(kept), next_pending


def classify_railpack_failure(log_text, has_runtime_command=False):
    """Map Railpack planning output into an actionable, secret-free error message."""
    lower = log_text.lower()
    if 'no start command detected' in lower:
        if 'detected python' in lower and not has_runtime_command:
            return ('Railpack could not detect a start command. For Python apps under a package path '
                    '(such as app/main.py), set Start Command to '
                    'uvicorn app.main:app --host 0.0.0.0 --port 8080 (or add a Procfile).')
        return ('Railpack could not detect a start command. Set an explicit Start Command '
                '(binding to 0.0.0.0 on $PORT), or add a Procfile / railpack.json.')
    if 'could not determine how to build' in lower:
        return ('Railpack could not detect a language or framework in this directory. '
                'For monorepos, set Root Directory (for example backend or frontend), or add a Dockerfile.')
    return 'Railpack could not plan the app. Check the detected framework, start command, and build logs.'


def classify_buildkit_failure(log_text, entry_names=(), oom_killed=False):
    """Distinguish user/app command failures from actual BuildKit daemon/export errors."""
    if oom_killed:
        return 'The builder recorded an out-of-memory kill during BuildKit execution. See the build log.'
    names = set(entry_names or ())
    lower = log_text.lower()
    if 'packages field missing or empty' in lower and 'pnpm' in lower:
        return ('pnpm failed because pnpm-workspace.yaml is missing a non-empty packages field. '
                'Fix pnpm-workspace.yaml or remove it if this is not a workspace.')
    matches = build_step_error_pattern.findall(log_text)
    if matches:
        command, code = matches[-1]
        clean_cmd = re.sub(r'^sh -c\s+', '', command).strip()
        if len(clean_cmd) > 140:
            clean_cmd = clean_cmd[:137] + '...'
        if 'RAILPACK_INSTALL_CMD' in names and (
            'unrecognized subcommand' in lower
            or 'required arguments were not provided' in lower
            or 'install' in clean_cmd.lower()
        ):
            return (f'Your custom RAILPACK_INSTALL_CMD failed (`{clean_cmd}`, exit code {code}). '
                    'Remove it to let Railpack install dependencies automatically, or fix the command.')
        if 'RAILPACK_BUILD_CMD' in names and 'build' in clean_cmd.lower():
            return (f'Your custom RAILPACK_BUILD_CMD failed (`{clean_cmd}`, exit code {code}). '
                    'Fix the command or remove the override.')
        return f'Build step failed: `{clean_cmd}` (exit code {code}). See the build log.'
    return 'BuildKit could not build or export the image. See the build log.'


def buildctl_build_command(context, frontend, secret_args, *, use_cache_in=False, export_cache=False, cache_mode='min'):
    cmd = [*buildctl, 'build', '--progress=plain', '--local', 'context=' + str(context), *frontend, *secret_args]
    if use_cache_in:
        cmd += ['--import-cache', 'type=local,src=' + str(cache_in)]
    if export_cache:
        mode = 'max' if cache_mode == 'max' else 'min'
        # Dockerfile builds keep mode=min so intermediate build stages never leak into the
        # cache tag; Railpack mounts secrets strictly via ephemeral env= mounts and benefits
        # from mode=max so mise runtimes and dependency install layers survive across rebuilds.
        cmd += ['--export-cache', f'type=local,dest={cache_out},mode={mode},compression=gzip,compression-level=1,ignore-error=true']
    cmd += ['--output', 'type=oci,name=corevelos-build:local,dest=' + str(archive) + ',compression=gzip,compression-level=1']
    return cmd


_registry_secret_pattern = re.compile(
    r'(?i)((?:authorization\s*:\s*(?:(?:bearer|basic|token)\s+)?|(?:bearer|basic)\s+)[^\s"\'`;,]+)'
    r'|((?P<scheme>https?://)[^/\s:@]+:[^/\s@]+@)'
    r'|((?:token|password|passwd|secret|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s"\'`;,&]+)'
)


def scrub_registry_stderr(raw_stderr, max_chars=1024):
    text = raw_stderr.decode('utf-8', errors='replace') if isinstance(raw_stderr, bytes) else str(raw_stderr or '')
    def _replace(match):
        if match.group('scheme'):
            return match.group('scheme') + '[redacted]@'
        full = match.group(0)
        for sep in (':', '='):
            if sep in full:
                key, _ = full.split(sep, 1)
                return f'{key}{sep}[redacted]'
        parts = full.split(None, 1)
        return f'{parts[0]} [redacted]' if len(parts) == 2 else '[redacted]'

    cleaned = _registry_secret_pattern.sub(_replace, text.replace('\x00', '')).strip()
    return cleaned[-max_chars:]


def _write_cache_prefetch_state(hit, *, bytes_count=0, reason=None, detail=None):
    try:
        payload = {'hit': hit, 'bytes': bytes_count, 'reason': reason}
        if detail:
            payload['detail'] = detail[:256]
        cache_prefetch_state.write_text(json.dumps(payload))
    except OSError:
        pass


def prefetch_cache():
    """Best-effort pull of previous BuildKit OCI layer cache before untrusted build steps run."""
    cache_ref = spec.get('cacheRef')
    shutil.rmtree(cache_in, ignore_errors=True)
    cache_prefetch_state.unlink(missing_ok=True)
    if not cache_ref:
        shutil.rmtree(temp_auth, ignore_errors=True)
        return
    cache_in.mkdir(exist_ok=True)
    try:
        result = subprocess.run(
            ['skopeo', '--command-timeout=55s', 'copy',
             '--authfile', str(temp_auth / 'config.json'),
             'docker://' + cache_ref, 'oci:' + str(cache_in) + ':latest'],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60,
        )
        if result.returncode != 0:
            shutil.rmtree(cache_in, ignore_errors=True)
            stderr = (result.stderr or b'').decode(errors='replace').lower()
            reason = 'miss' if ('manifest unknown' in stderr or 'not found' in stderr) else 'unavailable'
            detail = None if reason == 'miss' else scrub_registry_stderr(result.stderr, max_chars=256)
            _write_cache_prefetch_state(False, reason=reason, detail=detail)
            return
        if not has_valid_local_cache(cache_in):
            shutil.rmtree(cache_in, ignore_errors=True)
            _write_cache_prefetch_state(False, reason='invalid')
            return
        size = dir_size(cache_in)
        if size > max_cache_bytes:
            shutil.rmtree(cache_in, ignore_errors=True)
            _write_cache_prefetch_state(False, bytes_count=size, reason='too_large')
            return
        _write_cache_prefetch_state(True, bytes_count=size)
    except subprocess.TimeoutExpired:
        shutil.rmtree(cache_in, ignore_errors=True)
        _write_cache_prefetch_state(False, reason='timeout')
    except (OSError, subprocess.SubprocessError):
        shutil.rmtree(cache_in, ignore_errors=True)
        _write_cache_prefetch_state(False, reason='error')
    finally:
        shutil.rmtree(temp_auth, ignore_errors=True)


def validate_previous(packages):
    accepted = []
    if not isinstance(packages, list):
        return accepted
    for item in packages[:24]:
        name = item.get('name') if isinstance(item, dict) else None
        version = item.get('version') if isinstance(item, dict) else None
        if isinstance(name, str) and isinstance(version, str) and \
                re.fullmatch(package_name_pattern, name) and re.fullmatch(package_version_pattern, version):
            accepted.append((name, version))
    return accepted


def _load_json_object(path):
    try:
        if not path.is_file():
            return None
        data = json.loads(path.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _parse_pnpm_workspace_patterns(path):
    """Parse `packages:` entries from `pnpm-workspace.yaml` without external YAML deps."""
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except (OSError, UnicodeDecodeError):
        return []
    patterns = []
    in_packages = False
    packages_indent = 0
    for raw in lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith('#'):
            continue
        indent = len(raw) - len(raw.lstrip(' \t'))
        if not in_packages:
            if re.match(r'^packages\s*:\s*$', stripped):
                in_packages = True
                packages_indent = indent
            elif re.match(r'^packages\s*:\s*\[.*\]\s*$', stripped):
                inner = stripped[stripped.index('[') + 1:stripped.rindex(']')]
                for item in inner.split(','):
                    cleaned = item.strip().strip('"\'').strip()
                    if cleaned:
                        patterns.append(cleaned)
                return patterns
            continue
        if indent <= packages_indent and not stripped.startswith('-'):
            break
        if stripped.startswith('-'):
            value = stripped[1:].strip()
            if value and value[0] in ('"', "'"):
                quote = value[0]
                end = value.find(quote, 1)
                value = value[1:end] if end > 0 else value[1:]
            else:
                value = value.split('#', 1)[0].strip()
            if value:
                patterns.append(value)
    return patterns


def _workspace_glob_match(rel_path, pattern):
    norm = pattern.strip().replace('\\', '/')
    if norm.startswith('./'):
        norm = norm[2:]
    norm = norm.strip('/')
    if not norm:
        return False
    if norm.endswith('/**'):
        prefix = norm[:-3].rstrip('/')
        return rel_path == prefix or rel_path.startswith(prefix + '/')
    if '/**/' in norm:
        # Convert `a/**/b` to a regex where `**/` matches zero or more path segments.
        parts = [re.escape(part).replace(r'\*', '[^/]*').replace(r'\?', '[^/]') for part in norm.split('**/')]
        regex = '^' + '(?:.*/)?'.join(parts) + '$'
        return bool(re.fullmatch(regex, rel_path))
    if '*' in norm or '?' in norm:
        regex = '^' + re.escape(norm).replace(r'\*', '[^/]*').replace(r'\?', '[^/]') + '$'
        return bool(re.fullmatch(regex, rel_path))
    return fnmatch.fnmatchcase(rel_path, norm)


def _matches_workspace_patterns(rel_path, patterns):
    matched = False
    for raw in patterns:
        if not isinstance(raw, str):
            continue
        negated = raw.strip().startswith('!')
        pat = raw.strip()[1:] if negated else raw.strip()
        if _workspace_glob_match(rel_path, pat):
            matched = not negated
    return matched


def _detect_js_package_manager(workspace_root, root_manifest):
    declared = root_manifest.get('packageManager') if isinstance(root_manifest, dict) else None
    if isinstance(declared, str):
        match = re.match(r'^(npm|pnpm|yarn|bun)@', declared)
        if match:
            return match.group(1)
    if (workspace_root / 'pnpm-lock.yaml').is_file():
        return 'pnpm'
    if (workspace_root / 'bun.lock').is_file() or (workspace_root / 'bun.lockb').is_file():
        return 'bun'
    if (workspace_root / 'yarn.lock').is_file():
        return 'yarn'
    return 'npm'


def _detect_spa_output_dir(app_dir, member_manifest):
    scripts = member_manifest.get('scripts') if isinstance(member_manifest.get('scripts'), dict) else {}
    build_script = scripts.get('build') if isinstance(scripts.get('build'), str) else ''
    deps = {}
    for section in ('dependencies', 'devDependencies'):
        block = member_manifest.get(section)
        if isinstance(block, dict):
            deps.update(block)
    if 'next' in deps and build_script:
        for cfg_name in ('next.config.js', 'next.config.mjs', 'next.config.ts'):
            cfg = app_dir / cfg_name
            if cfg.is_file():
                try:
                    if re.search(r"output\s*:\s*['\"]export['\"]", cfg.read_text(encoding='utf-8')):
                        return 'out'
                except (OSError, UnicodeDecodeError):
                    pass
    if ('vite' in deps and re.search(r'\bvite\s+build\b', build_script)
            and '--ssr' not in build_script
            and not any(ssr in deps for ssr in ('@sveltejs/kit', '@tanstack/react-start', '@react-router/dev'))):
        return 'dist'
    for pkg, out_dir in spa_framework_outputs:
        if pkg in deps and build_script:
            return out_dir
    return None


def _workspace_has_turbo(workspace_root, root_manifest, member_manifest):
    if not (workspace_root / 'turbo.json').is_file():
        return False
    for manifest in (root_manifest, member_manifest):
        if not isinstance(manifest, dict):
            continue
        for section in ('dependencies', 'devDependencies'):
            deps = manifest.get(section)
            if isinstance(deps, dict) and 'turbo' in deps:
                return True
    return False


def resolve_monorepo_context(checkout_root, context, entries, has_runtime_command=False):
    """Lift a JS workspace member subdir up to its monorepo root for Railpack.

    Standalone sub-apps (Python services, Dockerfile apps, or folders with their
    own lockfile) keep their original build directory.
    """
    base = checkout_root.resolve()
    app_dir = context.resolve()
    if app_dir == base or not app_dir.is_relative_to(base):
        return context, {}
    member_manifest = _load_json_object(app_dir / 'package.json')
    if member_manifest is None:
        return context, {}
    if any((app_dir / name).is_file() for name in js_lockfiles):
        return context, {}
    if (app_dir / 'pnpm-workspace.yaml').is_file():
        return context, {}

    workspace_root = None
    root_manifest = None
    candidate = app_dir.parent
    while True:
        if not candidate.is_relative_to(base):
            break
        rel = app_dir.relative_to(candidate).as_posix()
        pnpm_ws = candidate / 'pnpm-workspace.yaml'
        cand_manifest = _load_json_object(candidate / 'package.json')
        patterns = []
        if pnpm_ws.is_file():
            patterns = _parse_pnpm_workspace_patterns(pnpm_ws)
        elif cand_manifest is not None:
            ws = cand_manifest.get('workspaces')
            if isinstance(ws, list):
                patterns = ws
            elif isinstance(ws, dict) and isinstance(ws.get('packages'), list):
                patterns = ws['packages']
        if patterns and _matches_workspace_patterns(rel, patterns):
            workspace_root = candidate
            root_manifest = cand_manifest or {}
            break
        if candidate == base:
            break
        candidate = candidate.parent

    if workspace_root is None:
        return context, {}
    rel_path = app_dir.relative_to(workspace_root).as_posix()
    if not safe_rel_path_pattern.fullmatch(rel_path):
        return context, {}
    pkg_name = member_manifest.get('name')
    valid_pkg_name = pkg_name if isinstance(pkg_name, str) and safe_pkg_name_pattern.fullmatch(pkg_name) else None
    pm = _detect_js_package_manager(workspace_root, root_manifest)
    scripts = member_manifest.get('scripts') if isinstance(member_manifest.get('scripts'), dict) else {}
    entry_names = {name for name, _ in (entries or ())}
    use_turbo = bool(valid_pkg_name) and _workspace_has_turbo(workspace_root, root_manifest, member_manifest)

    overrides = {'member': valid_pkg_name or rel_path, 'rel_path': rel_path, 'package_manager': pm}
    if (app_dir / 'railpack.json').is_file():
        overrides['config_file'] = f'{rel_path}/railpack.json'

    if 'RAILPACK_BUILD_CMD' not in entry_names and isinstance(scripts.get('build'), str) and scripts['build'].strip():
        if use_turbo:
            turbo_exec = {'pnpm': 'pnpm exec turbo', 'yarn': 'yarn turbo', 'bun': 'bunx turbo'}.get(pm, 'npx turbo')
            overrides['build_cmd'] = f'{turbo_exec} run build --filter={valid_pkg_name}...'
        elif pm == 'pnpm':
            if valid_pkg_name:
                overrides['build_cmd'] = f'pnpm --filter {valid_pkg_name} build'
        elif pm == 'yarn':
            if valid_pkg_name:
                overrides['build_cmd'] = f'yarn workspace {valid_pkg_name} build'
        elif pm == 'bun':
            overrides['build_cmd'] = f'bun --cwd {rel_path} run build'
        elif pm == 'npm':
            overrides['build_cmd'] = f'npm --workspace={rel_path} run build'

    if not has_runtime_command and not ({'RAILPACK_START_CMD', 'RAILPACK_SPA_OUTPUT_DIR', 'RAILPACK_STATIC_FILE_ROOT'} & entry_names):
        if isinstance(scripts.get('start'), str) and scripts['start'].strip():
            if pm == 'pnpm':
                if valid_pkg_name:
                    overrides['start_cmd'] = f'pnpm --filter {valid_pkg_name} start'
            elif pm == 'yarn':
                if valid_pkg_name:
                    overrides['start_cmd'] = f'yarn workspace {valid_pkg_name} start'
            elif pm == 'bun':
                overrides['start_cmd'] = f'bun --cwd {rel_path} run start'
            elif pm == 'npm':
                overrides['start_cmd'] = f'npm --workspace={rel_path} run start'
        else:
            spa_out = _detect_spa_output_dir(app_dir, member_manifest)
            if spa_out:
                overrides['spa_output_dir'] = f'{rel_path}/{spa_out}'

    return workspace_root, overrides


def _read_python_deps(context):
    names = set()
    for fname in ('requirements.txt', 'pyproject.toml', 'Pipfile'):
        path = context / fname
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding='utf-8')
        except (OSError, UnicodeDecodeError):
            continue
        for match in re.finditer(r'(?im)^\s*["\']?([A-Za-z][A-Za-z0-9._-]*)\s*(?:[=<>!~;\[@"\'\s]|$)', text):
            names.add(match.group(1).lower().replace('_', '-'))
    return names


def _find_python_app_symbol(py_file, factory_names):
    """Safely inspect top-level ASGI/WSGI app assignments via AST (no code execution)."""
    try:
        tree = ast.parse(py_file.read_text(encoding='utf-8'), filename=str(py_file))
    except (OSError, SyntaxError, UnicodeDecodeError):
        return None
    found = []
    for node in tree.body:
        target_name = None
        value = None
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            target_name, value = node.targets[0].id, node.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
            target_name, value = node.target.id, node.value
        if not isinstance(value, ast.Call):
            continue
        func = value.func
        func_name = func.id if isinstance(func, ast.Name) else (func.attr if isinstance(func, ast.Attribute) else None)
        if func_name in factory_names and target_name and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', target_name):
            found.append(target_name)
    if not found:
        return None
    if 'app' in found:
        return 'app'
    if 'application' in found:
        return 'application'
    return found[0] if len(found) == 1 else None


def detect_python_start_command(context):
    """Infer an unambiguous uvicorn/gunicorn start command for nested Python entrypoints."""
    deps = _read_python_deps(context)
    wants_uvicorn = 'uvicorn' in deps and bool(deps & {'fastapi', 'starlette', 'litestar', 'python-fasthtml'})
    wants_gunicorn = 'gunicorn' in deps and 'flask' in deps
    if not wants_uvicorn and not wants_gunicorn:
        return None

    candidates = [context / rel for rel in python_nested_entrypoints if (context / rel).is_file()]
    if not candidates:
        for child in sorted(context.iterdir()):
            if not child.is_dir() or child.name.startswith('.') or child.name in ('tests', 'test', 'venv', 'node_modules'):
                continue
            if not (child / '__init__.py').is_file():
                continue
            for name in ('main.py', 'app.py'):
                path = child / name
                if path.is_file():
                    candidates.append(path)

    matches = []
    seen = set()
    for path in candidates:
        if path in seen:
            continue
        seen.add(path)
        rel = path.relative_to(context).as_posix()
        if not safe_rel_path_pattern.fullmatch(rel) or not rel.endswith('.py'):
            continue
        module = rel[:-3].replace('/', '.')
        if wants_uvicorn:
            symbol = _find_python_app_symbol(path, asgi_factory_names)
            if symbol:
                matches.append((rel, f'uvicorn {module}:{symbol} --host 0.0.0.0 --port ${{PORT:-8000}}'))
        elif wants_gunicorn:
            symbol = _find_python_app_symbol(path, wsgi_factory_names)
            if symbol:
                matches.append((rel, f'gunicorn {module}:{symbol} --bind 0.0.0.0:${{PORT:-8000}}'))
    if len(matches) != 1:
        return None
    return matches[0]


def railpack_prepare_command(context, plan, entries, previous, has_runtime_command, *,
                             build_cmd=None, start_cmd=None, config_file=None, extra_env=None):
    command = ['railpack', 'prepare',
               '--plan-out', str(plan / 'railpack-plan.json'),
               '--info-out', str(plan / 'railpack-info.json')]
    # Railpack parses `--env KEY=VALUE` during planning (before any user code runs in this VM)
    # and records only secret names in railpack-plan.json; values reach BuildKit via `--secret`.
    for name, value in entries:
        command += ['--env', f'{name}={value}']
    for name, value in (extra_env or ()):
        command += ['--env', f'{name}={value}']
    for name, version in previous:
        command += ['--previous', f'{name}@{version}']
    if build_cmd:
        command += ['--build-cmd', build_cmd]
    if start_cmd:
        command += ['--start-cmd', start_cmd]
    if config_file:
        command += ['--config-file', config_file]
    if not has_runtime_command and not start_cmd:
        command.append('--error-missing-start')
    command.append(str(context))
    return command


def run(args, extra_env=None, *, check=True, exporting=False, filter_buildkit_noise=False):
    run_env = {**env, **extra_env} if extra_env else env
    pending = b''
    suppressed = []
    with subprocess.Popen(args, env=run_env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, start_new_session=True) as proc:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                while selector.get_map():
                    if time.monotonic() >= deadline:
                        raise TimeoutError('The source build timed out.')
                    if exporting and archive.exists() and archive.stat().st_size > max_archive_bytes:
                        raise RuntimeError('The image archive exceeds 768 MiB. Reduce image size before publishing.')
                    for key, _ in selector.select(0.5):
                        data = os.read(key.fd, 65536)
                        if data:
                            if filter_buildkit_noise:
                                filtered, pending = filter_buildkit_log_chunk(data, pending, suppressed)
                                if filtered:
                                    log.append(filtered)
                            else:
                                log.append(data)
                        else:
                            selector.unregister(key.fileobj)
                    log.maybe_flush()
            code = proc.wait(timeout=max(1, deadline - time.monotonic()))
            if filter_buildkit_noise:
                if pending:
                    filtered, _ = filter_buildkit_log_chunk(pending + b'\n', b'', suppressed)
                    if filtered:
                        log.append(filtered)
                if code and suppressed:
                    log.append(b''.join(suppressed))
                elif suppressed:
                    log.append(f'Cache export retried {len(suppressed)} concurrent layer write(s).\n'.encode())
            if check and code:
                raise RuntimeError(f'{args[0]} failed. See the build log.')
            return code
        finally:
            stop(proc)
            log.flush()


def escaping_symlinks(checkout_root, limit=200_000):
    """Relative paths of symlinks whose resolved target leaves `checkout_root`."""
    base = os.path.realpath(checkout_root)
    found = []
    seen = 0
    for directory, dirs, files in os.walk(base, followlinks=False):
        for name in dirs + files:
            seen += 1
            if seen > limit:
                raise RuntimeError('The repository has too many files to inspect.')
            path = os.path.join(directory, name)
            if not os.path.islink(path):
                continue
            target = os.path.realpath(path)
            if target != base and not target.startswith(base + os.sep):
                found.append(os.path.relpath(path, base))
    return found


def checkout(source):
    checkout_root = root / 'source'
    checkout_root.mkdir()
    git = ['git', '-C', str(checkout_root), '-c', 'http.followRedirects=false', '-c', 'core.hooksPath=/dev/null',
           '-c', 'protocol.file.allow=never', '-c', 'submodule.recurse=false']
    askpass = root / 'askpass'
    git_env = {'GIT_ASKPASS': str(askpass), 'GIT_TERMINAL_PROMPT': '0'} if askpass.is_file() else None
    try:
        run([*git, 'init', '--quiet'])
        ref = source['ref']
        remote_ref = ref if re.fullmatch(r'[a-f0-9]{40}', ref) else 'refs/heads/' + ref
        run([*git, 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--',
             'https://github.com/' + source['repository'] + '.git', remote_ref], extra_env=git_env)
        run([*git, 'checkout', '--quiet', '--detach', 'FETCH_HEAD'])
        sha = subprocess.check_output([*git, 'rev-parse', 'HEAD'], env=env, timeout=5, text=True).strip()
        if remote_ref == ref and sha != ref:
            raise RuntimeError('GitHub returned a different commit than the requested SHA.')
    finally:
        shutil.rmtree(temp_git_auth, ignore_errors=True)
        askpass.unlink(missing_ok=True)
    shutil.rmtree(checkout_root / '.git')
    escaping = escaping_symlinks(checkout_root)
    if escaping:
        raise RuntimeError(f'The repository contains a symlink that points outside the checkout: {escaping[0][:200]}')
    context = (checkout_root / source.get('directory', '')).resolve()
    if not context.is_relative_to(checkout_root) or not context.is_dir():
        raise RuntimeError('The requested source directory does not exist inside the checkout.')
    return context, sha


def prepare_buildkit_root(buildkit_root):
    """Mount a sparse ext4 loop volume so BuildKit can use overlayfs on an overlay rootfs."""
    buildkit_root.mkdir(exist_ok=True)
    image = root / 'buildkit.img'
    # Virtual size exceeds the VM's physical disk so sparse overlayfs layers never hit false ENOSPC;
    # discard reclaims freed intermediate blocks back to the backing writable layer.
    try:
        disk_total = shutil.disk_usage(root).total
    except OSError:
        disk_total = 10 * 1024**3
    size_bytes = max(10 * 1024**3, min(32 * 1024**3, disk_total * 2))
    with open(image, 'wb') as handle:
        handle.truncate(size_bytes)
    subprocess.run(['mkfs.ext4', '-F', '-m', '0', '-i', '8192', '-q', str(image)],
                   env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=60)
    for opts in ('loop,noatime,nodelalloc', 'loop,noatime', 'loop'):
        if subprocess.run(['mount', '-o', opts, str(image), str(buildkit_root)],
                          env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15).returncode == 0:
            return image
    raise RuntimeError('Could not mount BuildKit overlay storage.')


def note(message):
    log.append((message + '\n').encode())
    log.flush()


def prepare_railpack(context, plan, entries, previous, *, build_cmd=None, start_cmd=None,
                     config_file=None, extra_env=None):
    has_runtime_command = bool(spec.get('hasRuntimeCommand'))
    entry_names = {name for name, _ in entries}
    effective_start_cmd = start_cmd
    command = railpack_prepare_command(
        context, plan, entries, previous, has_runtime_command,
        build_cmd=build_cmd, start_cmd=effective_start_cmd,
        config_file=config_file, extra_env=extra_env,
    )
    python_fallback_tried = False
    for wait in (1, 3, None):
        code = run(command, check=False)
        if code == 0:
            return
        if code != 75:
            rendered = log.rendered(final=True).decode('utf-8', errors='replace')
            if (not python_fallback_tried and not has_runtime_command and not effective_start_cmd
                    and 'RAILPACK_START_CMD' not in entry_names
                    and 'no start command detected' in rendered.lower()
                    and 'detected python' in rendered.lower()):
                detected = detect_python_start_command(context)
                if detected:
                    rel, inferred_cmd = detected
                    python_fallback_tried = True
                    effective_start_cmd = inferred_cmd
                    note(f'Detected Python entrypoint {rel}; retrying Railpack with start command: {inferred_cmd}')
                    command = railpack_prepare_command(
                        context, plan, entries, previous, has_runtime_command,
                        build_cmd=build_cmd, start_cmd=effective_start_cmd,
                        config_file=config_file, extra_env=extra_env,
                    )
                    retry_code = run(command, check=False)
                    if retry_code == 0:
                        return
                    rendered = log.rendered(final=True).decode('utf-8', errors='replace')
            raise RuntimeError(classify_railpack_failure(rendered, has_runtime_command=has_runtime_command))
        if wait is None or time.monotonic() + wait >= deadline:
            raise RuntimeError('Railpack could not finish planning after a temporary dependency or network failure. See the build log.')
        note('Railpack reported a temporary planning failure. Retrying in the same builder.')
        time.sleep(wait)


def railpack_info(path):
    def matches(pattern, value):
        return isinstance(value, str) and re.fullmatch(pattern, value)

    name = package_name_pattern
    version = package_version_pattern
    try:
        with path.open() as source:
            data = source.read(65_537)
        if len(data) > 65_536:
            return None
        info = json.loads(data)
    except (OSError, ValueError):
        return None
    if not isinstance(info, dict) or info.get('success') is not True:
        return None
    providers = info.get('detectedProviders')
    packages = info.get('resolvedPackages')
    stable = {
        'providers': [item for item in providers if matches(name, item)][:16] if isinstance(providers, list) else [],
        'packages': [],
    }
    if isinstance(packages, dict):
        for key, package in packages.items():
            resolved = package.get('resolvedVersion') if isinstance(package, dict) else None
            if matches(name, key) and matches(version, resolved):
                stable['packages'].append({'name': key, 'version': resolved})
            if len(stable['packages']) >= 24:
                break
    if matches(version, info.get('railpackVersion')):
        stable['version'] = info['railpackVersion']
    return stable


def oom_kills():
    try:
        events = dict(row.split() for row in Path('/sys/fs/cgroup/memory.events').read_text().splitlines())
        return int(events['oom_kill'])
    except (OSError, ValueError, KeyError):
        return None


def swap_command(args, timeout):
    return subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True, timeout=timeout, text=True).stdout.strip()


def remove_build_swap(swap_image, loop_dev, active):
    try:
        if active:
            swap_command(['swapoff', loop_dev], 30)
        if loop_dev:
            swap_command(['losetup', '-d', loop_dev], 15)
        swap_image.unlink(missing_ok=True)
    except (OSError, subprocess.SubprocessError):
        note('Build swap cleanup deferred until the builder is destroyed.')


def prepare_build_swap():
    """Enable up to 2 GiB of swap when supported by the builder guest."""
    swap_image = root / 'swap.img'
    loop_dev = None
    swap_bytes = 2 * 1024 * 1024 * 1024
    try:
        with swap_image.open('wb') as handle:
            handle.truncate(swap_bytes)
        loop_dev = swap_command(['losetup', '-f', '--show', str(swap_image)], 15)
        swap_command(['mkswap', '-q', loop_dev], 30)
        swap_command(['swapon', loop_dev], 15)
    except (OSError, subprocess.SubprocessError):
        remove_build_swap(swap_image, loop_dev, False)
        return None

    # Some guest images deny cgroup writes or lack the swap controller.
    swap_max = Path('/sys/fs/cgroup/memory.swap.max')
    try:
        if swap_max.is_file():
            current = swap_max.read_text().strip()
            if current.isdecimal() and int(current) < swap_bytes:
                swap_max.write_text(f'{swap_bytes}\n')
    except OSError:
        pass
    return swap_image, loop_dev


def build_network_isolation_commands(bridge_name=buildkit_bridge_name):
    """iptables invocations that stop the build bridge from reaching host listeners."""
    return (
        ['iptables', '-w', '-C', 'INPUT', '-i', bridge_name, '-j', 'DROP'],
        ['iptables', '-w', '-I', 'INPUT', '1', '-i', bridge_name, '-j', 'DROP'],
    )


def isolate_build_network():
    """Drop all traffic from BuildKit's CNI bridge to host-local services.

    BuildKit's bridge network gives build steps outbound internet through the
    host (needed for package installs) but also routes direct connections to
    the host's own interfaces, including envd on 49983 and Jupyter on 49999.
    The bridge is dedicated to build namespaces, so drop every packet entering
    the host from it; forwarded/NATed internet replies do not traverse INPUT.
    Fail closed if the rule cannot be installed.
    """
    check_args, add_args = build_network_isolation_commands()
    check = subprocess.run(check_args, env=env, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, timeout=15)
    if check.returncode == 0:
        return
    try:
        added = subprocess.run(add_args, env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError('Could not isolate the BuildKit build network from host services.') from error
    if added.returncode != 0:
        detail = scrub_registry_stderr(added.stderr or '', max_chars=256)
        raise RuntimeError('Could not isolate the BuildKit build network from host services'
                           + (f': {detail}' if detail else '.'))


def cleanup_build_processes():
    """Kill the worker's descendant process tree (containers and BuildKit)."""
    return kill_descendants()


def stop_build_processes():
    """No descendant build-step process may survive into the publish phase.

    Escaped host-namespace processes are removed by the separate quiesce phase
    immediately before the control plane stages credentials; doing that here
    would race the control plane's own status-poll commands through envd.
    """
    if not cleanup_build_processes():
        raise RuntimeError('Build processes did not exit. The image was not published.')


def quiesce_build_processes():
    """Remove every process spawned during the build except our own call chain."""
    if not kill_non_baseline_processes(load_baseline_pids(), protect_ancestors=True):
        raise RuntimeError('Build processes did not exit. The image was not published.')


def build(entries):
    global build_baseline_pids
    # Capture every invocation: one worker process normally runs one build, but
    # a stale baseline would whitelist processes from an earlier attempt.
    build_baseline_pids = snapshot_processes()
    save_baseline_pids(build_baseline_pids)
    status('checkout')
    source = spec['source']
    context, sha = checkout(source)
    status('build')
    dockerfile = source.get('dockerfile', 'Dockerfile')
    recipe = (context / dockerfile).resolve()
    if not recipe.is_relative_to(context):
        raise RuntimeError('The Dockerfile must stay within the build directory.')
    builder = source['builder']
    if builder == 'auto':
        builder = 'dockerfile' if recipe.is_file() or 'dockerfile' in source else 'railpack'
    details = {'commit': sha, 'builder': builder}
    if builder == 'dockerfile':
        if not recipe.is_file():
            raise RuntimeError('The Dockerfile was not found in the build directory.')
        frontend = ['--frontend', 'dockerfile.v0', '--local', 'dockerfile=' + str(context), '--opt', 'filename=' + dockerfile]
    else:
        monorepo_extra_env = []
        build_cmd = None
        start_cmd = None
        config_file = None
        workspace_root, monorepo = resolve_monorepo_context(
            root / 'source', context, entries, has_runtime_command=bool(spec.get('hasRuntimeCommand')),
        )
        if monorepo:
            context = workspace_root
            build_cmd = monorepo.get('build_cmd')
            start_cmd = monorepo.get('start_cmd')
            config_file = monorepo.get('config_file')
            if monorepo.get('spa_output_dir'):
                monorepo_extra_env.append(('RAILPACK_SPA_OUTPUT_DIR', monorepo['spa_output_dir']))
            summary = f'Detected workspace member "{monorepo["member"]}" ({monorepo["package_manager"]}); building from repository root.'
            if build_cmd:
                summary += f' Build: {build_cmd}'
            if start_cmd:
                summary += f' Start: {start_cmd}'
            elif monorepo.get('spa_output_dir'):
                summary += f' SPA output: {monorepo["spa_output_dir"]}'
            elif spec.get('hasRuntimeCommand'):
                summary += ' Custom Start Command runs from the workspace root.'
            note(summary)
        overrides = [name for name, _ in entries if name in custom_railpack_cmd_vars]
        if overrides:
            note('Using custom Railpack override(s): ' + ', '.join(sorted(overrides)))
        plan = root / 'plan'
        plan.mkdir()
        prepare_railpack(
            context, plan, entries, validate_previous(spec.get('previous')),
            build_cmd=build_cmd, start_cmd=start_cmd,
            config_file=config_file, extra_env=monorepo_extra_env,
        )
        info = railpack_info(plan / 'railpack-info.json')
        if info is not None:
            details['railpack'] = info
        frontend = ['--frontend', 'gateway.v0', '--local', 'dockerfile=' + str(plan),
                    '--opt', 'source=' + spec['frontend']]
        repo_scope = str(spec.get('target', '')).rsplit(':', 1)[0]
        frontend += ['--opt', 'build-arg:cache-key=' + railpack_cache_key(repo_scope)]
        secrets_hash = railpack_secrets_hash(entries, repo_scope)
        if secrets_hash:
            frontend += ['--opt', 'build-arg:secrets-hash=' + secrets_hash]
        if monorepo_extra_env:
            entries = [*entries, *monorepo_extra_env]
    secret_args, secret_env = buildctl_secret_args(entries)

    use_cache = bool(spec.get('cacheRef')) and has_valid_local_cache(cache_in)
    export_cache = bool(spec.get('cacheRef'))
    cache_mode = 'max' if builder == 'railpack' else 'min'
    prefetch_info = None
    if cache_prefetch_state.is_file():
        try:
            prefetch_info = json.loads(cache_prefetch_state.read_text())
        except (OSError, ValueError):
            prefetch_info = None
        cache_prefetch_state.unlink(missing_ok=True)
    if use_cache:
        mib = max(1, round(((prefetch_info or {}).get('bytes') or 0) / (1024 * 1024)))
        note(f'Loaded previous build layer cache ({mib} MiB).')
    elif export_cache and prefetch_info is not None:
        reason = prefetch_info.get('reason')
        if reason == 'miss':
            note('No previous build layer cache found; running cold build.')
        elif reason in ('timeout', 'too_large', 'unavailable', 'invalid', 'error'):
            detail = (prefetch_info or {}).get('detail')
            suffix = f': {detail}' if detail else ''
            note(f'Skipped previous build layer cache ({reason}){suffix}; running cold build.')
    shutil.rmtree(cache_out, ignore_errors=True)
    buildkit_root = root / 'buildkit'
    buildkit_image = prepare_buildkit_root(buildkit_root)
    swap = None
    mirror_server = None
    mirror_addr = None
    daemon = None
    daemon_log_handle = None
    build_failed = False
    daemon_log_logged = False
    try:
        swap = prepare_build_swap()
        mirror_server, mirror_addr = start_local_registry_mirror()
        if mirror_addr:
            note('Using pre-cached local Railpack base images.')
        buildkit_config_path.parent.mkdir(parents=True, exist_ok=True)
        buildkit_config_path.write_text(buildkit_config_toml(mirror_addr=mirror_addr))
        daemon_log_handle = buildkit_log_path.open('wb')
        daemon = subprocess.Popen(['buildkitd', '--config', str(buildkit_config_path),
                                   '--addr', socket, '--root', str(buildkit_root),
                                   '--oci-worker-net=bridge'],
                                  env=env, stdout=daemon_log_handle, stderr=subprocess.STDOUT, start_new_session=True)
        for _ in range(30):
            if daemon.poll() is not None or time.monotonic() >= deadline:
                build_failed = True
                if buildkit_log_path.is_file():
                    tail = scrub_registry_stderr(buildkit_log_path.read_bytes()[-4096:], max_chars=4096)
                    if tail:
                        note('BuildKit daemon log:\n' + tail)
                        daemon_log_logged = True
                raise RuntimeError('BuildKit could not start in the builder template.')
            if Path(socket.removeprefix('unix://')).exists() and subprocess.run(
                [*buildctl, 'debug', 'workers'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            ).returncode == 0:
                break
            time.sleep(1)
        else:
            build_failed = True
            raise RuntimeError('BuildKit did not become ready.')
        isolate_build_network()
        previous_kills = oom_kills()
        code = run(buildctl_build_command(context, frontend, secret_args,
                                          use_cache_in=use_cache, export_cache=export_cache, cache_mode=cache_mode),
                   secret_env, check=False, exporting=True, filter_buildkit_noise=True)
        if code:
            build_failed = True
            current_kills = oom_kills()
            oom_killed = previous_kills is not None and current_kills is not None and current_kills > previous_kills
            rendered = log.rendered(final=True).decode('utf-8', errors='replace')
            raise RuntimeError(classify_buildkit_failure(
                rendered,
                entry_names=[name for name, _ in entries],
                oom_killed=oom_killed,
            ))
    except BaseException:
        build_failed = True
        raise
    finally:
        if daemon is not None:
            stop(daemon)
        if mirror_server is not None:
            try:
                mirror_server.shutdown()
                mirror_server.server_close()
            except OSError:
                pass
        if daemon_log_handle is not None:
            try:
                daemon_log_handle.close()
            except OSError:
                pass
        if build_failed and not daemon_log_logged and buildkit_log_path.is_file():
            try:
                tail = scrub_registry_stderr(buildkit_log_path.read_bytes()[-4096:], max_chars=4096)
                if tail:
                    note('BuildKit daemon log (failure tail):\n' + tail)
            except OSError:
                pass
        buildkit_log_path.unlink(missing_ok=True)
        buildkit_config_path.unlink(missing_ok=True)
        cleanup_build_processes()
        if swap:
            remove_build_swap(*swap, active=True)
        subprocess.run(['umount', str(buildkit_root)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        buildkit_image.unlink(missing_ok=True)
        shutil.rmtree(cache_in, ignore_errors=True)
    if export_cache and (not has_valid_local_cache(cache_out) or dir_size(cache_out) > max_cache_bytes):
        shutil.rmtree(cache_out, ignore_errors=True)
    if archive.stat().st_size > max_archive_bytes:
        raise RuntimeError('The image archive exceeds 768 MiB. Reduce image size before publishing.')
    shutil.rmtree(root / 'source', ignore_errors=True)
    shutil.rmtree(root / 'plan', ignore_errors=True)
    stop_build_processes()
    status('built', **details)


def publish():
    details = json.loads((root / 'status.json').read_text())
    if details['phase'] != 'built':
        raise RuntimeError('The image build did not complete.')
    digest = root / 'digest'
    try:
        result = subprocess.run(['skopeo', '--command-timeout=120s', 'copy', '--authfile', str(temp_auth / 'config.json'),
                                 '--digestfile', str(digest), 'oci-archive:' + str(archive), 'docker://' + spec['target']],
                                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=125)
        if result.returncode:
            detail = scrub_registry_stderr(result.stderr, max_chars=1024)
            note('Registry upload failed' + (f': {detail}' if detail else '.'))
            raise RuntimeError('Registry upload failed. Check registry credentials, repository permissions, and reachability.')
        cache_ref = spec.get('cacheRef')
        if cache_ref and has_valid_local_cache(cache_out) and dir_size(cache_out) <= max_cache_bytes:
            try:
                cache_res = subprocess.run(
                    ['skopeo', '--command-timeout=120s', 'copy', '--authfile', str(temp_auth / 'config.json'),
                     'oci:' + str(cache_out) + ':latest', 'docker://' + cache_ref],
                    env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=130,
                )
                if cache_res.returncode:
                    detail = scrub_registry_stderr(cache_res.stderr, max_chars=256)
                    note('Build cache upload skipped' + (f': {detail}' if detail else '.'))
            except (OSError, subprocess.SubprocessError) as cache_err:
                note('Build cache upload skipped: ' + scrub_registry_stderr(cache_err, max_chars=256))
    finally:
        shutil.rmtree(temp_auth, ignore_errors=True)
        archive.unlink(missing_ok=True)
        shutil.rmtree(cache_out, ignore_errors=True)
    details.pop('phase')
    status('published', **details, digest=digest.read_text().strip())


def main(argv):
    global spec, deadline
    phase = argv[1] if len(argv) > 1 else ''
    try:
        if phase == 'prefetch-cache':
            spec = json.loads((root / 'spec.json').read_text())
            prefetch_cache()
        elif phase == 'build':
            become_subreaper()
            try:
                entries, skipped, secret_values = load_build_env()
            finally:
                shutil.rmtree(temp_build_env, ignore_errors=True)
            log.set_secrets(secret_values)
            spec = json.loads((root / 'spec.json').read_text())
            deadline = time.monotonic() + spec['buildSeconds']
            if skipped:
                note('Skipped build variables reserved for the builder: ' + ', '.join(sorted(skipped)[:32]))
            if entries:
                note(f'Using {len(entries)} environment variable(s) as build secrets.')
            build(entries)
        elif phase == 'quiesce':
            quiesce_build_processes()
        elif phase == 'publish':
            spec = json.loads((root / 'spec.json').read_text())
            publish()
        else:
            raise ValueError('Usage: worker.py prefetch-cache|build|quiesce|publish')
    except (OSError, ValueError, RuntimeError, TimeoutError, subprocess.SubprocessError) as error:
        if phase == 'build':
            cleanup_build_processes()
        if phase == 'prefetch-cache':
            shutil.rmtree(temp_auth, ignore_errors=True)
            shutil.rmtree(cache_in, ignore_errors=True)
            return 1
        archive.unlink(missing_ok=True)
        shutil.rmtree(root / 'source', ignore_errors=True)
        shutil.rmtree(root / 'plan', ignore_errors=True)
        shutil.rmtree(cache_in, ignore_errors=True)
        shutil.rmtree(cache_out, ignore_errors=True)
        status('failed', reason=log.scrub(str(error))[:512])
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))

"""Start a managed OCI release inside its disposable runtime VM."""

import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import time

import docker as runtime


root = Path('/var/lib/corevelos-hosted')
registry = Path('/dev/shm/corevelos-hosted-registry')
projection = Path('/dev/shm/corevelos-hosted-environment/entries')
state = root / 'startup.json'
startup_log = root / 'startup.log'
max_startup_log_bytes = 16 * 1024
_SECRET_LINE_PATTERN = re.compile(
    r'(?i)((?:authorization\s*:\s*(?:(?:bearer|basic|token)\s+)?|(?:bearer|basic)\s+)[^\s"\'`;,]+)'
    r'|((?P<scheme>https?://)[^/\s:@]+:[^/\s@]+@)'
    r'|((?:token|password|passwd|secret|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s"\'`;,&]+)'
)


def scrub_runtime_message(message):
    """Strip common credential patterns before writing bounded startup diagnostics."""
    def _replace(match):
        if match.group('scheme'):
            return match.group('scheme') + '[redacted]@'
        text = match.group(0)
        for sep in (':', '='):
            if sep in text:
                key, _ = text.split(sep, 1)
                return f'{key}{sep}[redacted]'
        parts = text.split(None, 1)
        return f'{parts[0]} [redacted]' if len(parts) == 2 else '[redacted]'

    cleaned = _SECRET_LINE_PATTERN.sub(_replace, (message or '').replace('\x00', '')).strip()
    return cleaned[-max_startup_log_bytes:]


def write_startup_log(phase, failure, message):
    """Persist a bounded, scrubbed tail of runtime startup errors inside the VM."""
    try:
        scrubbed = scrub_runtime_message(message)
        lines = [f'phase={phase} failure={failure}']
        if scrubbed:
            lines.append(scrubbed)
        body = ('\n'.join(lines) + '\n').encode('utf-8', errors='replace')[-max_startup_log_bytes:]
        tmp = startup_log.with_suffix('.tmp')
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, body)
        finally:
            os.close(fd)
        os.chmod(str(tmp), 0o600)
        tmp.replace(startup_log)
    except OSError:
        pass


def report(phase, failure=None):
    pending = state.with_suffix('.tmp')
    pending.write_text(json.dumps({'phase': phase, 'failure': failure}))
    pending.replace(state)


def classify_failure(phase, message):
    """Map Docker/runtime stderr into fixed, secret-free error codes."""
    lower = (message or '').lower()
    if 'no space left on device' in lower or 'disk quota exceeded' in lower:
        return 'disk'
    if phase == 'pull':
        if 'invalid tar header' in lower or 'unsupported media type' in lower or 'zstd' in lower:
            return 'unsupported_media'
        if 'unauthorized' in lower or 'authentication required' in lower or 'requested access to the resource is denied' in lower:
            return 'auth'
        if 'manifest unknown' in lower or 'not found' in lower:
            return 'not_found'
    return phase


def data_mount(storage):
    mount_root = Path(storage['source'])
    # An unmounted directory would accept writes on the disposable root disk.
    # Due to the fixed guest path, mountinfo's escaped-name format needs no decoding.
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    if not any(line.split()[4] == str(mount_root) and line.split(' - ', 1)[1].split()[0] == 'virtiofs'
               for line in mounts):
        raise ValueError('Catalog data volume is not mounted')

    directory = mount_root / storage['directory']
    mode = storage.get('mode', 0o700)
    if mode not in (0o700, 0o755):
        raise ValueError('Unsupported catalog directory mode')
    directory.mkdir(mode=mode, exist_ok=True)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        expected = (storage['uid'], storage['gid'])
        owner = os.fstat(fd)
        if (owner.st_uid, owner.st_gid) != expected:
            os.fchown(fd, *expected)
        if owner.st_mode & 0o777 != mode:
            os.fchmod(fd, mode)
    finally:
        os.close(fd)
    return directory, 'type=bind,src=' + str(directory) + ',dst=' + storage['target']


def _atomic_copy_file(src, dst, uid, gid):
    dst.parent.mkdir(parents=True, exist_ok=True)
    mode = os.stat(src).st_mode & 0o777
    tmp = dst.with_name('.corevelos-tmp-' + dst.name)
    try:
        with src.open('rb') as inp, tmp.open('wb') as out:
            shutil.copyfileobj(inp, out, length=1024 * 1024)
            out.flush()
            os.fsync(out.fileno())
        os.chown(tmp, uid, gid)
        os.chmod(tmp, mode)
        tmp.replace(dst)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _checkpoint_sqlite(db_path):
    """Fold WAL frames back into the primary SQLite database file before atomic transfer."""
    if not db_path.is_file():
        return
    try:
        conn = sqlite3.connect(str(db_path), timeout=10)
        try:
            conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        finally:
            conn.close()
    except sqlite3.Error:
        pass


def _http_health_ok(port, path):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
    try:
        connection.request('GET', path, headers={'Connection': 'close'})
        return 200 <= connection.getresponse().status < 300
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def bootstrap_grafana_database(spec, image, storage, storage_dir, base_args, command, pids_limit):
    """Initialize a brand-new Grafana SQLite database on local fast disk, then move it atomically to JuiceFS.

    Grafana runs 400+ sequential DDL migrations on first boot; over WAN JuiceFS
    each migration incurs multiple metadata+object fsync roundtrips (~8-10 min),
    whereas on local NVMe they complete in ~6-10s. Existing volumes with a
    populated `grafana.db` skip bootstrap completely and mount JuiceFS directly.
    """
    db_file = storage_dir / 'grafana.db'
    if db_file.is_file() and db_file.stat().st_size > 0:
        return
    port = spec.get('port') or 3000
    health_path = spec.get('readinessPath') or '/api/health'
    bootstrap_dir = root / 'bootstrap-data'
    shutil.rmtree(bootstrap_dir, ignore_errors=True)
    bootstrap_dir.mkdir(mode=0o700)
    os.chown(bootstrap_dir, storage['uid'], storage['gid'])
    init_name = 'corevelos-hosted-init'
    try:
        subprocess.run(['docker', '--host', runtime.SOCKET, 'rm', '-f', init_name],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        init_mount = 'type=bind,src=' + str(bootstrap_dir) + ',dst=' + storage['target']
        runtime.docker(
            'run', '-d', '--init', '--pull=never', f'--name={init_name}', '--network=host',
            f'--pids-limit={pids_limit}', '--ulimit=core=0:0', '--mount', init_mount,
            '--env', 'GF_PLUGINS_PREINSTALL_DISABLED=true',
            *base_args, image, *command,
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            if _http_health_ok(port, health_path):
                break
            inspected = subprocess.run(
                ['docker', '--host', runtime.SOCKET, 'inspect', '--format', '{{.State.Running}}', init_name],
                capture_output=True, text=True, timeout=5,
            )
            if inspected.returncode != 0 or inspected.stdout.strip().lower() != 'true':
                raise RuntimeError('Grafana bootstrap container exited before passing health check')
            time.sleep(0.5)
        else:
            raise subprocess.TimeoutExpired(cmd='bootstrap_grafana', timeout=90)
        runtime.docker('stop', '--time', '15', init_name,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=25)
        subprocess.run(['docker', '--host', runtime.SOCKET, 'rm', '-f', init_name],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        local_db = bootstrap_dir / 'grafana.db'
        if not local_db.is_file() or local_db.stat().st_size == 0:
            raise RuntimeError('Grafana bootstrap did not create grafana.db')
        _checkpoint_sqlite(local_db)
        os.chown(local_db, storage['uid'], storage['gid'])
        # Commit only the migrated SQLite database atomically; Grafana creates
        # empty data subdirectories and background plugins itself on launch.
        _atomic_copy_file(local_db, db_file, storage['uid'], storage['gid'])
    finally:
        subprocess.run(['docker', '--host', runtime.SOCKET, 'rm', '-f', init_name],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        shutil.rmtree(bootstrap_dir, ignore_errors=True)


SHELL_NAMES = frozenset({'sh', 'bash', 'dash', 'ash'})
PORT_TOKEN_PATTERN = re.compile(r'\$\{PORT(?::-([0-9]+))?\}|\$PORT\b')


def _expand_port_token(value, port):
    if port is None:
        return value
    return PORT_TOKEN_PATTERN.sub(str(port), value)


def resolve_container_command(image_config, spec_command, has_env_projection, port=None):
    """Build (extra_args, command) safely when overriding a shell-entrypoint image.

    Railpack images define `ENTRYPOINT ["/bin/bash", "-c"]` expecting a single
    command string in `CMD`. Naively appending an argv array such as
    `["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]` causes
    bash to execute only `argv[0]` and bind the remaining tokens to `$0`, `$1`, ...
    """
    entrypoint = list(image_config.get('Entrypoint') or [])
    default_cmd = list(image_config.get('Cmd') or [])
    is_shell_entrypoint = (
        len(entrypoint) >= 2
        and entrypoint[-1] == '-c'
        and Path(entrypoint[0]).name in SHELL_NAMES
    )
    if spec_command is not None and len(spec_command) > 0 and is_shell_entrypoint:
        if len(spec_command) == 1:
            return [], entrypoint + list(spec_command)
        is_explicit_shell = Path(spec_command[0]).name in SHELL_NAMES
        resolved = list(spec_command) if is_explicit_shell else [_expand_port_token(arg, port) for arg in spec_command]
        if has_env_projection:
            return [], resolved
        return ['--entrypoint', resolved[0]], resolved[1:]
    if spec_command is not None:
        return [], entrypoint + list(spec_command)
    return [], entrypoint + default_cmd


def start():
    spec = json.loads((root / 'spec.json').read_text())
    image = spec['source']['image']
    phase = 'daemon'
    try:
        try:
            report(phase)
            runtime.start()
            phase = 'pull'
            report(phase)
            pull_timeout = int(spec.get('pullTimeoutSeconds', 180))
            runtime.docker('--config', str(registry), 'pull', '--quiet', image,
                           timeout=pull_timeout, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            if os.path.ismount(runtime.DATA_ROOT) and shutil.which('fstrim'):
                subprocess.run(['fstrim', str(runtime.DATA_ROOT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        finally:
            shutil.rmtree(registry, ignore_errors=True)
        storage_dir = None
        volume = None
        if 'storage' in spec:
            phase = 'storage'
            report(phase)
            storage_dir, volume = data_mount(spec['storage'])
        base_args = [] if spec['port'] is None else ['--env', 'PORT=' + str(spec['port'])]
        has_env = projection.exists()
        spec_command = spec.get('command')
        command = list(spec_command or [])
        if has_env or spec_command is not None:
            details = runtime.docker('image', 'inspect', image, capture_output=True)
            image_config = json.loads(details.stdout)[0]['Config']
            extra_args, command = resolve_container_command(image_config, spec_command, has_env, spec.get('port'))
            base_args += extra_args
            if not command and not (has_env or extra_args):
                raise ValueError('Image has no application command')
        if has_env:
            if not command:
                raise ValueError('Image has no application command')
            base_args += ['--mount', 'type=bind,src=' + str(projection) + ',dst=/.__corevelos-environment,readonly',
                          '--mount', 'type=bind,src=' + str(root / 'env-exec') + ',dst=/.__corevelos-env-exec,readonly',
                          '--entrypoint', '/.__corevelos-env-exec']
        pids_limit = min(4096, max(256, (os.cpu_count() or 1) * 256))
        if spec.get('catalogInitialization') == 'grafana' and storage_dir is not None:
            phase = 'bootstrap'
            report(phase)
            bootstrap_grafana_database(spec, image, spec['storage'], storage_dir, base_args, command, pids_limit)
        phase = 'launch'
        report(phase)
        args = list(base_args)
        if volume is not None:
            args += ['--mount', volume]
        runtime.docker('run', '-d', '--init', '--pull=never', '--name=corevelos-hosted', '--network=host',
                       '--restart=unless-stopped', f'--pids-limit={pids_limit}', '--ulimit=core=0:0', *args, image, *command,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if spec.get('catalogInitialization') == 'n8n':
            phase = 'launch'
            from importlib.util import spec_from_file_location, module_from_spec
            module_spec = spec_from_file_location('catalog_init', root / 'catalog-init.py')
            module = module_from_spec(module_spec)
            module_spec.loader.exec_module(module)
            module.initialize_n8n(projection, spec['port'])
        report('ready')
    except subprocess.TimeoutExpired as error:
        write_startup_log(phase, 'timeout', f'Timed out after {getattr(error, "timeout", "unknown")}s during {phase}.')
        report('failed', 'timeout')
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        # Docker errors include registry responses. Only fixed classifications cross startup.json;
        # a scrubbed diagnostic tail is kept in startup.log for readHostedReleaseLogs().
        details = getattr(error, 'stderr', None) or str(error)
        message = details.decode(errors='replace') if isinstance(details, bytes) else details
        code = classify_failure(phase, message)
        write_startup_log(phase, code, message)
        report('failed', code)


if __name__ == '__main__':
    with (root / 'startup.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            if not state.exists():
                start()

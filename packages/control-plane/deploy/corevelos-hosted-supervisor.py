"""Supervise a template-backed managed application inside its disposable MicroVM.

Keeps heavy static toolchains (e.g. OpenClaw's linuxbrew/venv) on fast local VM
storage and mirrors latency-sensitive SQLite state directories onto local NVMe
with continuous transaction-safe online backup sync back to persistent JuiceFS
storage (plus a final atomic flush on SIGTERM).
"""

import json
import os
import pathlib
import resource
import shutil
import signal
import sqlite3
import subprocess
import threading
import time


ROOT = pathlib.Path('/var/lib/corevelos-hosted')
LOCAL_DATA_ROOT = pathlib.Path('/var/lib/corevelos-local-data')
SQLITE_HEADER = b'SQLite format 3\x00'
SQLITE_EXTENSIONS = ('.sqlite', '.sqlite3', '.db')
TRANSIENT_SUFFIXES = ('.lock', '.seal', '-wal', '-shm', '-journal', '-wal2')


def is_transient_name(name):
    return name.startswith('.corevelos-tmp-') or name.endswith(TRANSIENT_SUFFIXES)


def is_sqlite_file(path):
    if not path.name.lower().endswith(SQLITE_EXTENSIONS):
        return False
    try:
        st = path.stat()
        if st.st_size < 100:
            return False
        with path.open('rb') as handle:
            return handle.read(len(SQLITE_HEADER)) == SQLITE_HEADER
    except OSError:
        return False


def file_fingerprint(path, is_sql):
    st = path.stat()
    if not is_sql:
        return ('file', st.st_mtime_ns, st.st_size, st.st_mode & 0o777)
    wal = path.with_name(path.name + '-wal')
    try:
        wst = wal.stat()
        wal_sig = (wst.st_mtime_ns, wst.st_size)
    except OSError:
        wal_sig = (0, 0)
    return ('sqlite', st.st_mtime_ns, st.st_size, wal_sig[0], wal_sig[1])


def atomic_copy_file(src, dst, uid, gid, mode):
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name('.corevelos-tmp-' + dst.name)
    try:
        with src.open('rb') as inp, tmp.open('wb') as out:
            shutil.copyfileobj(inp, out, length=1024 * 1024)
            out.flush()
            os.fsync(out.fileno())
        if os.geteuid() == 0:
            os.chown(tmp, uid, gid)
        os.chmod(tmp, mode)
        tmp.replace(dst)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def restore_tree(backing_dir, local_dir):
    """Restore persisted files from JuiceFS onto fast local NVMe before app launch."""
    cache = {}
    if not backing_dir.is_dir():
        return cache
    for current, dirs, files in os.walk(backing_dir, followlinks=False):
        rel_dir = pathlib.Path(current).relative_to(backing_dir)
        dst_dir = local_dir / rel_dir
        st_dir = os.stat(current)
        if rel_dir != pathlib.Path('.'):
            dst_dir.mkdir(exist_ok=True)
            if os.geteuid() == 0:
                os.chown(dst_dir, st_dir.st_uid, st_dir.st_gid)
            os.chmod(dst_dir, st_dir.st_mode & 0o777)
        for name in files:
            if name.startswith('.corevelos-tmp-') or name.endswith('.lock'):
                continue
            src_file = pathlib.Path(current) / name
            if src_file.is_symlink():
                target = os.readlink(src_file)
                dst_link = dst_dir / name
                if dst_link.is_symlink() or dst_link.exists():
                    dst_link.unlink()
                os.symlink(target, dst_link)
                continue
            if not src_file.is_file():
                continue
            # Skip empty WAL sidecars and orphaned SHM files; preserve non-empty WAL
            # from legacy volumes so SQLite replays it cleanly on first open.
            if name.endswith('-wal') and src_file.stat().st_size == 0:
                continue
            if name.endswith('-shm'):
                wal_sibling = src_file.with_name(name[:-4] + '-wal')
                if not wal_sibling.is_file() or wal_sibling.stat().st_size == 0:
                    continue
            st = src_file.stat()
            dst_file = dst_dir / name
            atomic_copy_file(src_file, dst_file, st.st_uid, st.st_gid, st.st_mode & 0o777)
            if not is_transient_name(name):
                rel_key = str(rel_dir / name) if rel_dir != pathlib.Path('.') else name
                cache[rel_key] = file_fingerprint(dst_file, is_sqlite_file(dst_file))
    return cache


def backup_sqlite_to_file(src_db, stage_file):
    """Create a transactionally consistent standalone snapshot using SQLite Online Backup API."""
    stage_file.parent.mkdir(parents=True, exist_ok=True)
    stage_file.unlink(missing_ok=True)
    src_conn = sqlite3.connect(str(src_db), timeout=5)
    try:
        dst_conn = sqlite3.connect(str(stage_file))
        try:
            src_conn.backup(dst_conn, pages=128, sleep=0.01)
        finally:
            dst_conn.close()
    finally:
        src_conn.close()


def sync_tree(local_dir, backing_dir, stage_dir, cache, *, final=False, abort_event=None):
    """Incrementally mirror local NVMe state back to persistent JuiceFS storage."""
    if not local_dir.is_dir():
        return
    backing_dir.mkdir(parents=True, exist_ok=True)
    seen = set()
    for current, dirs, files in os.walk(local_dir, followlinks=False):
        if not final and abort_event is not None and abort_event.is_set():
            return
        # Skip ephemeral temp scratch directories inside mirrored state trees.
        dirs[:] = [d for d in dirs if d != 'tmp']
        rel_dir = pathlib.Path(current).relative_to(local_dir)
        dst_dir = backing_dir / rel_dir
        try:
            st_dir = os.stat(current)
        except FileNotFoundError:
            continue
        if rel_dir != pathlib.Path('.'):
            dst_dir.mkdir(exist_ok=True)
            if os.geteuid() == 0:
                try:
                    os.chown(dst_dir, st_dir.st_uid, st_dir.st_gid)
                except OSError:
                    pass
            try:
                os.chmod(dst_dir, st_dir.st_mode & 0o777)
            except OSError:
                pass
        for name in files:
            if not final and abort_event is not None and abort_event.is_set():
                return
            if is_transient_name(name):
                continue
            src_file = pathlib.Path(current) / name
            rel_key = str(rel_dir / name) if rel_dir != pathlib.Path('.') else name
            dst_file = dst_dir / name
            if src_file.is_symlink():
                seen.add(rel_key)
                try:
                    link_target = os.readlink(src_file)
                    fp = ('symlink', link_target)
                    if cache.get(rel_key) == fp and dst_file.is_symlink() and os.readlink(dst_file) == link_target:
                        continue
                    tmp_link = dst_file.with_name('.corevelos-tmp-' + name)
                    tmp_link.unlink(missing_ok=True)
                    os.symlink(link_target, tmp_link)
                    tmp_link.replace(dst_file)
                    cache[rel_key] = fp
                except OSError:
                    continue
                continue
            try:
                st = src_file.stat()
                if not src_file.is_file():
                    continue
                is_sql = is_sqlite_file(src_file)
                fp = file_fingerprint(src_file, is_sql)
            except FileNotFoundError:
                continue
            seen.add(rel_key)
            if cache.get(rel_key) == fp and dst_file.is_file():
                continue
            mode = st.st_mode & 0o777
            if is_sql:
                stage_file = stage_dir / 'snapshot.sqlite'
                try:
                    backup_sqlite_to_file(src_file, stage_file)
                    atomic_copy_file(stage_file, dst_file, st.st_uid, st.st_gid, mode)
                    for suffix in ('-wal', '-shm', '-journal'):
                        dst_file.with_name(dst_file.name + suffix).unlink(missing_ok=True)
                    cache[rel_key] = fp
                except (OSError, sqlite3.Error):
                    if final:
                        try:
                            atomic_copy_file(src_file, dst_file, st.st_uid, st.st_gid, mode)
                            cache[rel_key] = fp
                        except OSError:
                            pass
                finally:
                    stage_file.unlink(missing_ok=True)
            else:
                try:
                    atomic_copy_file(src_file, dst_file, st.st_uid, st.st_gid, mode)
                    cache[rel_key] = fp
                except OSError:
                    continue

    # Mirror deletions of files previously synced by this supervisor.
    for rel_key in list(cache.keys()):
        if rel_key not in seen:
            try:
                (backing_dir / rel_key).unlink(missing_ok=True)
            except OSError:
                pass
            cache.pop(rel_key, None)


def prepare_data_mount(spec):
    storage = spec.get('storage')
    if not storage:
        target = spec.get('dataTarget')
        if target:
            os.makedirs(target, exist_ok=True)
            os.chmod(target, spec.get('dataMode', 0o755))
        return []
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
        try:
            os.mkdir(storage['directory'], 0o755, dir_fd=base)
        except FileExistsError:
            pass
        fd = os.open(storage['directory'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=base)
        try:
            os.fchown(fd, storage['uid'], storage['gid'])
            os.fchmod(fd, storage.get('mode', 0o700))
        finally:
            os.close(fd)
    finally:
        os.close(base)
    persistent_base = pathlib.Path(source) / storage['directory']
    os.makedirs(target, exist_ok=True)
    os.chown(target, storage['uid'], storage['gid'])
    os.chmod(target, storage.get('mode', 0o700))
    local_root = bool(storage.get('localRoot'))
    if not local_root:
        if not os.path.ismount(target):
            subprocess.run(['mount', '--bind', str(persistent_base), target], check=True)
            # Keep submounts inside `target` private so they never propagate back onto
            # `persistent_base` and shadow the JuiceFS backing directory.
            subprocess.run(['mount', '--make-private', target], check=True)
    else:
        # Keep `target` (e.g. OpenClaw's HOME=/data) on fast local VM storage so
        # ephemeral caches, dotfile probes, and PATH lookups never block on virtiofs,
        # while bind-mounting user workspace directories directly onto JuiceFS.
        for name in storage.get('persistentSubmounts') or []:
            backing_dir = persistent_base / name
            subtarget = pathlib.Path(target) / name
            backing_dir.mkdir(mode=storage.get('mode', 0o755), exist_ok=True)
            os.chown(backing_dir, storage['uid'], storage['gid'])
            os.makedirs(subtarget, exist_ok=True)
            if not os.path.ismount(subtarget):
                subprocess.run(['mount', '--bind', str(backing_dir), str(subtarget)], check=True)
                subprocess.run(['mount', '--make-private', str(subtarget)], check=True)

    # Keep heavy preinstalled toolchains (e.g. OpenClaw's linuxbrew/venv, ~9k files)
    # on fast local VM storage while persisting user state and workspaces on JuiceFS.
    for sub in storage.get('localSubmounts') or []:
        name = sub['name']
        subtarget = os.path.join(target, name)
        if os.path.ismount(subtarget):
            continue
        LOCAL_DATA_ROOT.mkdir(mode=0o755, exist_ok=True)
        os.chmod(LOCAL_DATA_ROOT, 0o755)
        local_dir = LOCAL_DATA_ROOT / name
        seed_from = sub.get('seedFrom')
        if seed_from:
            seed = pathlib.Path(seed_from)
            if not local_dir.exists():
                if seed.is_dir() and not seed.is_symlink():
                    try:
                        os.rename(seed, local_dir)
                    except OSError:
                        subprocess.run(['cp', '-a', str(seed), str(local_dir)], check=True)
                        shutil.rmtree(seed)
                else:
                    local_dir.mkdir(mode=0o755, exist_ok=True)
            os.makedirs(subtarget, exist_ok=True)
            subprocess.run(['mount', '--bind', str(local_dir), subtarget], check=True)
            subprocess.run(['mount', '--make-private', subtarget], check=True)
            if not seed.is_symlink() and not seed.exists():
                os.symlink(subtarget, seed)
                try:
                    st = os.stat(local_dir)
                    os.lchown(seed, st.st_uid, st.st_gid)
                except OSError:
                    pass
        elif sub.get('venv'):
            py = local_dir / 'bin' / 'python3'
            if not (py.is_file() and os.access(py, os.X_OK)):
                shutil.rmtree(local_dir, ignore_errors=True)
                subprocess.run(['/usr/bin/python3', '-m', 'venv', str(local_dir)], check=True)
            os.makedirs(subtarget, exist_ok=True)
            subprocess.run(['mount', '--bind', str(local_dir), subtarget], check=True)
            subprocess.run(['mount', '--make-private', subtarget], check=True)
        else:
            local_dir.mkdir(mode=0o755, exist_ok=True)
            os.makedirs(subtarget, exist_ok=True)
            subprocess.run(['mount', '--bind', str(local_dir), subtarget], check=True)
            subprocess.run(['mount', '--make-private', subtarget], check=True)

    # Mirror latency-sensitive SQLite state and toolchain trees onto local NVMe so apps
    # run with native WAL speed while continuously syncing snapshots back to JuiceFS.
    synced = []
    for sub in storage.get('syncedSubmounts') or []:
        name = sub['name']
        interval = max(5, int(sub.get('intervalSeconds', 30)))
        subtarget = pathlib.Path(target) / name
        backing_dir = persistent_base / name
        safe_key = 'sync-' + name.lstrip('.').replace('/', '_')
        LOCAL_DATA_ROOT.mkdir(mode=0o755, exist_ok=True)
        os.chmod(LOCAL_DATA_ROOT, 0o755)
        stage_dir = LOCAL_DATA_ROOT / ('.stage-' + safe_key)
        marker = LOCAL_DATA_ROOT / ('.restored-' + safe_key)
        backing_dir.mkdir(mode=0o700, exist_ok=True)
        stage_dir.mkdir(mode=0o700, exist_ok=True)
        cache = {}
        if local_root:
            local_dir = subtarget
            local_dir.mkdir(mode=0o700, exist_ok=True)
            if not marker.exists():
                cache = restore_tree(backing_dir, local_dir)
                marker.write_text('1')
        else:
            local_dir = LOCAL_DATA_ROOT / safe_key
            local_dir.mkdir(mode=0o700, exist_ok=True)
            if not os.path.ismount(subtarget):
                if not marker.exists():
                    cache = restore_tree(backing_dir, local_dir)
                    marker.write_text('1')
                os.makedirs(subtarget, exist_ok=True)
                subprocess.run(['mount', '--bind', str(local_dir), str(subtarget)], check=True)
                subprocess.run(['mount', '--make-private', str(subtarget)], check=True)
        synced.append({
            'local': local_dir,
            'backing': backing_dir,
            'stage': stage_dir,
            'interval': interval,
            'cache': cache,
        })
    return synced


def stop_nginx():
    nginx_pid = pathlib.Path('/run/nginx.pid')
    if nginx_pid.is_file():
        try:
            os.kill(int(nginx_pid.read_text().strip()), signal.SIGTERM)
        except (OSError, ValueError):
            pass


def main():
    spec = json.loads((ROOT / 'spec.json').read_text())
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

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
    if spec['port'] is not None:
        env['PORT'] = str(spec['port'])
    env.pop('COREVELOS_RELEASE_SPEC', None)

    log = ROOT / 'application.log'
    pid_file = ROOT / 'application.pid'
    sup_file = ROOT / 'supervisor.pid'
    sup_file.write_text(str(os.getpid()))

    def log_chunk(data):
        if log.exists() and log.stat().st_size + len(data) > 1024 * 1024:
            log.replace(ROOT / 'application.previous.log')
        with log.open('ab') as output:
            output.write(data)

    try:
        synced_mounts = prepare_data_mount(spec)
    except Exception as error:
        log_chunk((str(error) + '\n').encode())
        sup_file.unlink(missing_ok=True)
        raise SystemExit(1)

    sync_lock = threading.Lock()
    stop_event = threading.Event()

    def sync_all(final=False):
        with sync_lock:
            for item in synced_mounts:
                try:
                    sync_tree(
                        item['local'], item['backing'], item['stage'], item['cache'],
                        final=final, abort_event=stop_event,
                    )
                except Exception as error:
                    log_chunk((f'[corevelos-sync] warning: {error}\n').encode())

    if synced_mounts:
        interval = min(item['interval'] for item in synced_mounts)

        def sync_loop():
            while not stop_event.wait(interval):
                sync_all(final=False)

        threading.Thread(target=sync_loop, daemon=True, name='corevelos-state-sync').start()

    process = None

    def stop(signum, frame):
        stop_event.set()
        if process and process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        stop_nginx()
        if synced_mounts:
            sync_all(final=True)
        sup_file.unlink(missing_ok=True)
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    delay = 1
    attempt = 0
    while True:
        if attempt > 0:
            stop_nginx()
            time.sleep(0.2)
        attempt += 1
        started = time.monotonic()
        try:
            process = subprocess.Popen(
                spec['command'], env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True,
            )
            pid_file.write_text(str(process.pid))
            with process.stdout:
                while data := process.stdout.read1(8192):
                    log_chunk(data)
            process.wait()
        except OSError as error:
            log_chunk((str(error) + '\n').encode())
        finally:
            pid_file.unlink(missing_ok=True)
        if time.monotonic() - started >= 60:
            delay = 1
        time.sleep(delay)
        delay = min(delay * 2, 30)


if __name__ == '__main__':
    main()

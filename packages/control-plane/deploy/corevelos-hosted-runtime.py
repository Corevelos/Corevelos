"""Start a managed OCI release inside its disposable runtime VM."""

import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess

import docker as runtime


root = Path('/var/lib/corevelos-hosted')
registry = Path('/dev/shm/corevelos-hosted-registry')
projection = Path('/dev/shm/corevelos-hosted-environment/entries')
state = root / 'startup.json'


def report(phase, failure=None):
    pending = state.with_suffix('.tmp')
    pending.write_text(json.dumps({'phase': phase, 'failure': failure}))
    pending.replace(state)



def data_mount(storage):
    root = Path(storage['source'])
    # An unmounted directory would accept writes on the disposable root disk.
    # Due to the fixed guest path, mountinfo's escaped-name format needs no decoding.
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    if not any(line.split()[4] == str(root) and line.split(' - ', 1)[1].split()[0] == 'virtiofs'
               for line in mounts):
        raise ValueError('Catalog data volume is not mounted')

    directory = root / storage['directory']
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
    return 'type=bind,src=' + str(directory) + ',dst=' + storage['target']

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
        volume = None
        if 'storage' in spec:
            phase = 'storage'
            report(phase)
            volume = data_mount(spec['storage'])
        phase = 'launch'
        report(phase)
        args = [] if spec['port'] is None else ['--env', 'PORT=' + str(spec['port'])]
        if volume is not None:
            args += ['--mount', volume]
        command = spec.get('command', [])
        if projection.exists():
            details = runtime.docker('image', 'inspect', image, capture_output=True)
            image_config = json.loads(details.stdout)[0]['Config']
            command = (image_config.get('Entrypoint') or []) + spec.get('command', image_config.get('Cmd') or [])
            if not command:
                raise ValueError('Image has no application command')
            args += ['--mount', 'type=bind,src=' + str(projection) + ',dst=/.__corevelos-environment,readonly',
                     '--mount', 'type=bind,src=' + str(root / 'env-exec') + ',dst=/.__corevelos-env-exec,readonly',
                     '--entrypoint', '/.__corevelos-env-exec']
        pids_limit = min(4096, max(256, (os.cpu_count() or 1) * 256))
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
    except subprocess.TimeoutExpired:
        report('failed', 'timeout')
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        # Docker errors include registry responses. Only fixed classifications cross the VM boundary.
        details = getattr(error, 'stderr', None) or str(error)
        message = (details.decode(errors='replace') if isinstance(details, bytes) else details).lower()
        failure = 'disk' if 'no space left on device' in message or 'disk quota exceeded' in message else phase
        report('failed', failure)


with (root / 'startup.lock').open('a') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        if not state.exists():
            start()

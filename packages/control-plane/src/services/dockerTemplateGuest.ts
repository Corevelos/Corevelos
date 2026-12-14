/** Runs only INSIDE the customer's funded disposable MicroVM. No host Docker. */
export const dockerImageRuntime = String.raw`#!/usr/bin/env python3
import fcntl, json, os, pathlib, shutil, signal, subprocess, sys, time
ROOT = pathlib.Path('/var/lib/corevelos-image')
DATA_ROOT = ROOT / 'docker'
BACKING_IMAGE = ROOT / 'docker.img'
SOCKET = 'unix:///run/corevelos-image/docker.sock'
os.environ['DOCKER_HOST'] = SOCKET
os.environ.pop('DOCKER_CONTEXT', None)

def docker(*args, **kwargs):
    return subprocess.run(['docker', '--host', SOCKET, *args], check=True, timeout=kwargs.pop('timeout', 60), **kwargs)

def prepare_storage():
    if os.path.ismount(DATA_ROOT):
        return 'overlay2'
    # Preserve pre-existing unmounted vfs state from older committed templates.
    if not BACKING_IMAGE.exists() and DATA_ROOT.exists() and any(DATA_ROOT.iterdir()):
        return 'vfs'
    try:
        has_overlay = 'overlay' in pathlib.Path('/proc/filesystems').read_text().split()
    except OSError:
        has_overlay = False
    if not (has_overlay and shutil.which('mkfs.ext4') and shutil.which('mount')):
        if BACKING_IMAGE.exists():
            raise RuntimeError('Docker loop storage tools are unavailable for existing backing image')
        return 'vfs'
    ROOT.mkdir(parents=True, exist_ok=True)
    DATA_ROOT.mkdir(parents=True, exist_ok=True)
    created = False
    if not BACKING_IMAGE.exists():
        # Virtual ext4 size exceeds the VM's physical disk so overlay2 never hits false ENOSPC;
        # sparse allocation + discard ensure only deduplicated blocks consume rootfs space.
        size_bytes = max(12 * 1024**3, min(64 * 1024**3, shutil.disk_usage(ROOT).total * 2))
        pending = ROOT / 'docker.img.tmp'
        try:
            with open(pending, 'wb') as handle:
                handle.truncate(size_bytes)
            subprocess.run(['mkfs.ext4', '-F', '-m', '0', '-q', str(pending)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=60)
            pending.replace(BACKING_IMAGE)
            created = True
        except BaseException:
            pending.unlink(missing_ok=True)
            if created:
                BACKING_IMAGE.unlink(missing_ok=True)
            raise
    for opts in ('loop,discard', 'loop'):
        if subprocess.run(['mount', '-o', opts, str(BACKING_IMAGE), str(DATA_ROOT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15).returncode == 0:
            return 'overlay2'
    if created and not any(DATA_ROOT.iterdir()):
        BACKING_IMAGE.unlink(missing_ok=True)
        return 'vfs'
    raise RuntimeError('Could not mount Docker overlay storage')

def start():
    pathlib.Path('/run/corevelos-image').mkdir(parents=True, exist_ok=True)
    with open('/run/corevelos-image/start.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        def healthy():
            return subprocess.run(['docker', '--host', SOCKET, 'info'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5).returncode == 0
        if healthy(): return
        cg = pathlib.Path('/tmp/corevelos-image-cgroup')
        cg.mkdir(exist_ok=True)
        if not os.path.ismount(cg): subprocess.run(['mount', '-t', 'cgroup2', 'none', str(cg)], check=True, timeout=10)
        driver = prepare_storage()
        p = subprocess.Popen(['dockerd', '--host', SOCKET, '--data-root', str(DATA_ROOT), '--exec-root', '/run/corevelos-image/exec', '--pidfile', '/run/corevelos-image/docker.pid', '--storage-driver=' + driver, '--iptables=false', '--ip6tables=false', '--bridge=none', '--exec-opt', 'native.cgroupdriver=cgroupfs', '--log-level=error', '--log-driver=local', '--log-opt=max-size=10m', '--log-opt=max-file=2'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(60):
            if healthy(): return
            if p.poll() is not None: raise RuntimeError('Docker daemon could not start with the supported ' + driver + ' configuration')
            time.sleep(0.5)
        raise RuntimeError('Docker daemon did not become ready within 30 seconds')

def stop():
    # Ask this socket's daemon to stop through its own pidfile; never pkill.
    path = pathlib.Path('/run/corevelos-image/docker.pid')
    if path.exists():
        pid = int(path.read_text())
        cmdline = pathlib.Path('/proc/%s/cmdline' % pid)
        if cmdline.exists():
            try:
                command = cmdline.read_bytes()
            except FileNotFoundError:
                command = b''
            if command:
                if b'dockerd' not in command or str(DATA_ROOT).encode() not in command: raise RuntimeError('Docker PID identity mismatch')
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                for _ in range(100):
                    try:
                        if not cmdline.exists() or not cmdline.read_bytes(): break
                    except FileNotFoundError:
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError('Docker did not stop cleanly; do not capture yet')
    if os.path.ismount(DATA_ROOT):
        if shutil.which('fstrim'):
            subprocess.run(['fstrim', str(DATA_ROOT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        for _ in range(15):
            if not os.path.ismount(DATA_ROOT): break
            if subprocess.run(['umount', str(DATA_ROOT)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15).returncode == 0: break
            time.sleep(0.2)
        if os.path.ismount(DATA_ROOT):
            raise RuntimeError('Docker storage did not unmount cleanly; do not capture yet')

if __name__ == '__main__':
    try:
        action = sys.argv[1] if len(sys.argv) > 1 else 'help'
        if action == 'stop': stop()
        elif action == 'image': print(json.loads((ROOT / 'image.json').read_text())['imageId'])
        elif action in ('start', 'run', 'docker'):
            start()
            if action != 'start':
                image = json.loads((ROOT / 'image.json').read_text())['imageId']
                args = ['run', '--rm', '--network=host', '--pull=never', image, *sys.argv[2:]] if action == 'run' else sys.argv[2:]
                os.execvp('docker', ['docker', '--host', SOCKET, *args])
        else: print('Usage: corevelos-image start | image | run [COMMAND ARG...] | docker [DOCKER ARGS...] | stop\nThe image runs inside Docker in this MicroVM. Use host networking for app ports; commands/files outside the image use the sandbox guest.')
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
`

export const dockerTemplateRunner = String.raw`import fcntl, hashlib, importlib.util, json, os, pathlib, platform, re, shutil, subprocess, sys, time
job = pathlib.Path(sys.argv[1])
with open(job / 'worker.lock', 'w') as lock:
    try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: sys.exit(0)
    spec = json.loads((job / 'spec.json').read_text())
    state = json.loads((job / 'status.json').read_text())
    if state['state'] in ('ready', 'failed'): sys.exit(0)
    def status(value, phase, message=None, image=None):
        data = dict(sandboxId=spec['sandboxId'], buildId=spec['buildId'], state=value, phase=phase, log='')
        if message: data['message'] = message[:1024]
        if image: data['imageId'] = image
        temporary = job / 'status.tmp'
        temporary.write_text(json.dumps(data))
        temporary.replace(job / 'status.json')
    def fatal(kind, error, trace):
        status('failed', 'FAILED', str(error))
    sys.excepthook = fatal
    build_lock = open('/var/lib/corevelos-image/build.lock', 'w')
    try: fcntl.flock(build_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        status('failed', 'BUSY', 'Another image preparation is active in this sandbox. Use one disposable sandbox per image build.')
        sys.exit(0)
    if state['state'] == 'building':
        status('failed', 'INTERRUPTED', 'Preparation was interrupted. Inspect this build sandbox; start a new build instead of replaying unknown work.')
        sys.exit(0)
    runtime_spec = importlib.util.spec_from_file_location('runtime', '/usr/local/lib/corevelos-image/runtime.py')
    runtime = importlib.util.module_from_spec(runtime_spec)
    runtime_spec.loader.exec_module(runtime)
    input_root = pathlib.Path('/var/lib/corevelos-image-inputs') / spec['buildId']
    context = job / 'context'
    context.mkdir(exist_ok=True)
    deadline = time.monotonic() + 1200
    log_buf = b''
    def append_log(chunk):
        nonlocal log_buf
        if not chunk: return
        log_buf = (log_buf + chunk)[-16384:]
        tmp_log = job / 'log.tmp'
        tmp_log.write_bytes(log_buf)
        tmp_log.replace(job / 'log.txt')
    def log_line(text):
        append_log((text + '\n').encode('utf-8', errors='replace'))
    def run(args, capture=False, log_output=True):
        # Bound output on disk AND in memory. Docker build output can be hostile.
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        import selectors
        selector = selectors.DefaultSelector()
        selector.register(proc.stdout, selectors.EVENT_READ)
        captured = b''
        try:
            while selector.get_map():
                if time.monotonic() >= deadline: raise TimeoutError('Image preparation exceeded its 20-minute budget')
                for key, _ in selector.select(0.5):
                    block = os.read(key.fd, 8192)
                    if not block: selector.unregister(key.fileobj); continue
                    if capture: captured = (captured + block)[-16384:]
                    if log_output: append_log(block)
            code = proc.wait(timeout=max(1, deadline-time.monotonic()))
            if code: raise RuntimeError('Docker command failed (exit %s). Inspect the build log.' % code)
            return captured.decode('utf-8', errors='replace') if capture else ''
        except BaseException:
            try: os.killpg(proc.pid, 15)
            except ProcessLookupError: pass
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired: os.killpg(proc.pid, 9); proc.wait()
            raise
        finally: selector.close()
    try:
        status('building', 'VERIFYING_UPLOAD')
        log_line('==> Verifying uploaded inputs')
        total = sum(c['bytes'] for f in spec['files'] for c in f['chunks'])
        if shutil.disk_usage(context).free < total + 64*1024**2: raise RuntimeError('Not enough sandbox disk to assemble inputs. Use a smaller image or a build sandbox with more disk.')
        for index, entry in enumerate(spec['files']):
            destination = context / entry['path']
            destination.parent.mkdir(parents=True, exist_ok=True)
            with open(destination, 'xb') as output:
                for part_index, chunk in enumerate(entry['chunks']):
                    source = input_root / ('%s-%s' % (index, part_index))
                    if source.is_symlink() or not source.is_file(): raise RuntimeError('An uploaded chunk is missing or invalid')
                    digest = hashlib.sha256()
                    size = 0
                    with source.open('rb') as uploaded:
                        while True:
                            block = uploaded.read(1024*1024)
                            if not block: break
                            digest.update(block); size += len(block); output.write(block)
                            if size > chunk['bytes']: raise RuntimeError('Uploaded chunk size mismatch')
                    if size != chunk['bytes'] or digest.hexdigest() != chunk['sha256']: raise RuntimeError('Uploaded chunk checksum mismatch. Upload the original inputs again with a new build ID.')
            destination.chmod(0o755 if entry['executable'] else 0o644)
        status('building', 'STARTING_DOCKER')
        log_line('==> Starting isolated Docker daemon inside build VM')
        runtime.start()
        docker = ['docker', '--host', runtime.SOCKET]
        target = 'corevelos-local:' + spec['buildId']
        if spec['source'] == 'context':
            status('building', 'BUILDING_IMAGE')
            log_line('==> Building image from ' + spec['dockerfile'])
            run([*docker, 'build', '--network=host', '--tag', target, '--file', str(context / spec['dockerfile']), str(context)])
        elif spec['source'] == 'archive':
            status('building', 'LOADING_IMAGE')
            log_line('==> Loading image archive ' + spec['files'][0]['path'])
            loaded = run([*docker, 'load', '--input', str(context / spec['files'][0]['path'])], capture=True, log_output=True)
            candidates = re.findall(r'^Loaded image(?: ID)?: (.+)$', loaded, re.M)
            if spec.get('image'):
                ids = {run([*docker, 'image', 'inspect', '--format={{.Id}}', name], capture=True, log_output=False).strip() for name in candidates}
                selected = run([*docker, 'image', 'inspect', '--format={{.Id}}', spec['image']], capture=True, log_output=False).strip()
                if selected not in ids: raise RuntimeError('Selected image was not in the uploaded archive')
                target = selected
            elif len(candidates) == 1: target = candidates[0]
            else: raise RuntimeError('Archive contains multiple images. Supply the exact image tag or ID to select one.')
        else:
            status('building', 'PULLING_IMAGE')
            target = spec['image']
            log_line('==> Pulling image ' + target)
            run([*docker, 'pull', target])
        status('building', 'VERIFYING_IMAGE')
        log_line('==> Verifying image OS and architecture')
        details = json.loads(run([*docker, 'image', 'inspect', '--format={"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}}}', target], capture=True, log_output=False))
        expected = {'x86_64':'amd64', 'aarch64':'arm64'}.get(platform.machine(), platform.machine())
        if details['Os'] != 'linux' or details['Architecture'] != expected: raise RuntimeError('Image OS/architecture does not match this Linux/' + expected + ' sandbox')
        image_id = details['Id']
        if not re.fullmatch(r'sha256:[a-f0-9]{64}', image_id): raise RuntimeError('Docker returned an invalid image ID')
        log_line('==> Image verified: ' + image_id + ' (linux/' + expected + ')')
        pathlib.Path('/var/lib/corevelos-image/image.json').write_text(json.dumps(dict(imageId=image_id, buildId=spec['buildId'])))
        status('building', 'CLEANING_INPUTS')
        log_line('==> Cleaning build cache and stopping daemon cleanly')
        run([*docker, 'builder', 'prune', '--all', '--force'], log_output=False)
        runtime.stop()
        shutil.rmtree(context)
        shutil.rmtree(input_root, ignore_errors=True)
        os.sync()
        log_line('==> Preparation ready for template capture')
        status('ready', 'PREPARED', image=image_id)
    except Exception as error:
        log_line('==> Error: ' + str(error))
        try: runtime.stop()
        except Exception: pass
        status('failed', 'FAILED', str(error))
`

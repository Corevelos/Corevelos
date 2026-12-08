"""Run a source build inside a disposable Cube MicroVM."""

import json
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import subprocess
import sys
import time


root = Path('/var/lib/corevelos-build')
spec = json.loads((root / 'spec.json').read_text())
deadline = time.monotonic() + spec['buildSeconds']
socket = 'unix:///run/corevelos-build/buildkit.sock'
buildctl = ['buildctl', '--addr', socket]
temp_auth = Path('/dev/shm/corevelos-build-registry')
temp_git_auth = Path('/dev/shm/corevelos-build-git')
archive = root / 'image.tar'
max_archive_bytes = 768 * 1024 * 1024
log = root / 'build.log'
env = {
    'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME': str(root), 'DOCKER_CONFIG': str(root / 'docker-config'),
    'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_TERMINAL_PROMPT': '0',
    'LANG': 'C.UTF-8',
}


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


def run(args, extra_env=None, *, check=True, exporting=False):
    tail = log.read_bytes()[-16384:] if log.exists() else b''
    run_env = {**env, **extra_env} if extra_env else env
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
                        data = os.read(key.fd, 8192)
                        if data:
                            tail = (tail + data)[-16384:]
                            log.write_bytes(tail)
                        else:
                            selector.unregister(key.fileobj)
            code = proc.wait(timeout=max(1, deadline - time.monotonic()))
            if check and code:
                raise RuntimeError(f'{args[0]} failed. See the build log.')
            return code
        finally:
            stop(proc)


def checkout(source):
    checkout_root = root / 'source'
    checkout_root.mkdir()
    git = ['git', '-C', str(checkout_root), '-c', 'http.followRedirects=false', '-c', 'core.hooksPath=/dev/null']
    askpass = root / 'askpass'
    git_env = {'GIT_ASKPASS': str(askpass), 'GIT_TERMINAL_PROMPT': '0'} if askpass.is_file() else None
    try:
        run([*git, 'init', '--quiet'])
        ref = source['ref']
        remote_ref = ref if re.fullmatch(r'[a-f0-9]{40}', ref) else 'refs/heads/' + ref
        run([*git, 'fetch', '--quiet', '--depth=1', '--no-tags', '--',
             'https://github.com/' + source['repository'] + '.git', remote_ref], extra_env=git_env)
        run([*git, 'checkout', '--quiet', '--detach', 'FETCH_HEAD'])
        sha = subprocess.check_output([*git, 'rev-parse', 'HEAD'], env=env, timeout=5, text=True).strip()
        if remote_ref == ref and sha != ref:
            raise RuntimeError('GitHub returned a different commit than the requested SHA.')
    finally:
        shutil.rmtree(temp_git_auth, ignore_errors=True)
        askpass.unlink(missing_ok=True)
    shutil.rmtree(checkout_root / '.git')
    context = (checkout_root / source.get('directory', '')).resolve()
    if not context.is_relative_to(checkout_root) or not context.is_dir():
        raise RuntimeError('The requested source directory does not exist inside the checkout.')
    return context, sha


def prepare_buildkit_root(buildkit_root):
    """Mount a sparse ext4 loop volume so BuildKit can use overlayfs on an overlay rootfs."""
    buildkit_root.mkdir(exist_ok=True)
    image = root / 'buildkit.img'
    with open(image, 'wb') as handle:
        handle.truncate(6 * 1024 * 1024 * 1024)
    subprocess.run(['mkfs.ext4', '-F', '-m', '0', '-i', '8192', '-q', str(image)],
                   env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=60)
    subprocess.run(['mount', '-o', 'loop', str(image), str(buildkit_root)],
                   env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=15)
    return image


def note(message):
    tail = log.read_bytes() if log.exists() else b''
    log.write_bytes((tail + (message + '\n').encode())[-16384:])


def prepare_railpack(context, plan):
    command = ['railpack', 'prepare',
               '--plan-out', str(plan / 'railpack-plan.json'),
               '--info-out', str(plan / 'railpack-info.json')]
    if not spec.get('hasRuntimeCommand'):
        command.append('--error-missing-start')
    command.append(str(context))
    for wait in (1, 3, None):
        code = run(command, check=False)
        if code == 0:
            return
        if code != 75:
            raise RuntimeError('Railpack could not plan the app. Check the detected framework, start command, and build logs.')
        if wait is None or time.monotonic() + wait >= deadline:
            raise RuntimeError('Railpack could not finish planning after a temporary dependency or network failure. See the build log.')
        note('Railpack reported a temporary planning failure. Retrying in the same builder.')
        time.sleep(wait)


def railpack_info(path):
    def matches(pattern, value):
        return isinstance(value, str) and re.fullmatch(pattern, value)

    name = r'[0-9A-Za-z][0-9A-Za-z._-]{0,63}'
    version = r'[0-9A-Za-z][0-9A-Za-z._+-]{0,63}'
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
        note('Build swap is unavailable. Continuing with the builder RAM allocation.')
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
        note('The builder could not adjust the guest cgroup swap limit.')
    return swap_image, loop_dev


def build():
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
        plan = root / 'plan'
        plan.mkdir()
        prepare_railpack(context, plan)
        info = railpack_info(plan / 'railpack-info.json')
        if info is not None:
            details['railpack'] = info
        frontend = ['--frontend', 'gateway.v0', '--local', 'dockerfile=' + str(plan),
                    '--opt', 'source=' + spec['frontend']]

    buildkit_root = root / 'buildkit'
    buildkit_image = prepare_buildkit_root(buildkit_root)
    swap = None
    daemon = None
    try:
        swap = prepare_build_swap()
        daemon = subprocess.Popen(['buildkitd', '--addr', socket, '--root', str(buildkit_root),
                                   '--oci-worker-snapshotter=overlayfs', '--oci-worker-net=host', '--containerd-worker=false'],
                                  env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(30):
            if daemon.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError('BuildKit could not start in the builder template.')
            if Path(socket.removeprefix('unix://')).exists() and subprocess.run(
                [*buildctl, 'debug', 'workers'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            ).returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError('BuildKit did not become ready.')
        previous_kills = oom_kills()
        code = run([*buildctl, 'build', '--progress=plain', '--local', 'context=' + str(context), *frontend,
                    '--output', 'type=docker,name=corevelos-build:local,dest=' + str(archive)], check=False, exporting=True)
        if code:
            current_kills = oom_kills()
            if previous_kills is not None and current_kills is not None and current_kills > previous_kills:
                raise RuntimeError('The builder recorded an out-of-memory kill during BuildKit execution. See the build log.')
            raise RuntimeError('BuildKit could not build or export the image. See the build log.')
    finally:
        if daemon is not None:
            stop(daemon)
        if swap:
            remove_build_swap(*swap, active=True)
        subprocess.run(['umount', str(buildkit_root)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        buildkit_image.unlink(missing_ok=True)
    if archive.stat().st_size > max_archive_bytes:
        raise RuntimeError('The image archive exceeds 768 MiB. Reduce image size before publishing.')
    shutil.rmtree(root / 'source', ignore_errors=True)
    shutil.rmtree(root / 'plan', ignore_errors=True)
    status('built', **details)


def publish():
    details = json.loads((root / 'status.json').read_text())
    if details['phase'] != 'built':
        raise RuntimeError('The image build did not complete.')
    digest = root / 'digest'
    try:
        result = subprocess.run(['skopeo', '--command-timeout=120s', 'copy', '--authfile', str(temp_auth / 'config.json'),
                                 '--digestfile', str(digest), 'docker-archive:' + str(archive), 'docker://' + spec['target']],
                                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=125)
        if result.returncode:
            raise RuntimeError('Registry upload failed. Check registry credentials, repository permissions, and reachability.')
    finally:
        shutil.rmtree(temp_auth, ignore_errors=True)
        archive.unlink(missing_ok=True)
    details.pop('phase')
    status('published', **details, digest=digest.read_text().strip())


if __name__ == '__main__':
    try:
        if sys.argv[1] == 'build':
            build()
        else:
            publish()
    except (OSError, ValueError, RuntimeError, TimeoutError, subprocess.SubprocessError) as error:
        archive.unlink(missing_ok=True)
        shutil.rmtree(root / 'source', ignore_errors=True)
        shutil.rmtree(root / 'plan', ignore_errors=True)
        status('failed', reason=str(error)[:512])
        sys.exit(1)

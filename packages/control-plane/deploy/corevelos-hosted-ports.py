"""Report loopback-reachable TCP listeners owned by the deployed container."""

import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys

DOCKER_SOCKET = 'unix:///run/corevelos-image/docker.sock'


def _read_cgroup(proc, pid):
    try:
        return (proc / pid / 'cgroup').read_text().strip()
    except OSError:
        return ''


def container_pids(proc, init_pid):
    """Find all host-namespace PIDs inside the container rooted at `init_pid`.

    Uses Linux `/proc/<pid>/ns/pid` namespace matching (with `/proc/<pid>/cgroup`
    fallback) so port discovery never depends on `ps` / `docker top` being
    installed inside minimal runtime VMs.
    """
    init_pid = str(init_pid).strip()
    if not (init_pid.isascii() and init_pid.isdigit() and int(init_pid) > 0):
        return []
    init_dir = proc / init_pid
    if not init_dir.is_dir():
        return []

    target_ns = None
    try:
        target_ns = os.readlink(init_dir / 'ns' / 'pid')
    except OSError:
        target_ns = None

    target_cgroup = _read_cgroup(proc, init_pid) if target_ns is None else ''
    pids = [init_pid]
    try:
        with os.scandir(proc) as entries:
            for entry in entries:
                pid = entry.name
                if pid == init_pid or not (pid.isascii() and pid.isdigit()):
                    continue
                if target_ns is not None:
                    try:
                        if os.readlink(proc / pid / 'ns' / 'pid') == target_ns:
                            pids.append(pid)
                    except OSError:
                        continue
                elif target_cgroup and _read_cgroup(proc, pid) == target_cgroup:
                    pids.append(pid)
    except OSError:
        pass
    return pids


def inspect_container_pid(container='corevelos-hosted', docker_host=DOCKER_SOCKET):
    result = subprocess.run(
        ['docker', '--host', docker_host, 'inspect', '--format', '{{.State.Running}} {{.State.Pid}}', container],
        check=False, capture_output=True, text=True, timeout=3,
    )
    if result.returncode:
        return None
    parts = result.stdout.strip().split()
    if len(parts) != 2 or parts[0].lower() != 'true' or not (parts[1].isascii() and parts[1].isdigit()):
        return None
    pid = int(parts[1])
    return str(pid) if pid > 0 else None


def socket_ids(proc, pids):
    inodes = set()
    for pid in pids:
        try:
            with os.scandir(proc / pid / 'fd') as descriptors:
                for descriptor in descriptors:
                    try:
                        target = os.readlink(descriptor.path)
                    except (FileNotFoundError, PermissionError):
                        continue
                    if target.startswith('socket:[') and target.endswith(']'):
                        inodes.add(target[8:-1])
        except (FileNotFoundError, PermissionError):
            continue
    return inodes


def listening_ports(proc, inodes):
    ports = set()
    for name, local_addresses in (
        ('tcp', {'00000000', '0100007F'}),
        ('tcp6', {'0' * 32, '0000000000000000FFFF00000100007F', '00000000000000000000000001000000'}),
    ):
        try:
            with (proc / 'net' / name).open() as table:
                next(table, None)
                for row in table:
                    fields = row.split()
                    if len(fields) < 10 or fields[3] != '0A' or fields[9] not in inodes:
                        continue
                    address, port_hex = fields[1].split(':')
                    port = int(port_hex, 16)
                    if address in local_addresses and port not in {49983, 49999}:
                        ports.add(port)
        except FileNotFoundError:
            continue
    return ports


def is_ready_status(status, path):
    # Default `/` probes accept 2xx and 3xx so apps redirecting `/` (e.g. auth/i18n) start cleanly;
    # explicit health paths (e.g. `/healthz`) require strict 2xx so auth redirects still fail fast.
    return 200 <= status < (400 if path == '/' else 300)


def ready(port, path):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=0.8)
    try:
        connection.request('GET', path, headers={'Connection': 'close'})
        return is_ready_status(connection.getresponse().status, path)
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def probe(preferred, path):
    init_pid = inspect_container_pid()
    if init_pid is None:
        return {'ports': [], 'readyPort': None}
    proc = Path('/proc')
    pids = container_pids(proc, init_pid)
    ports = listening_ports(proc, socket_ids(proc, pids))
    reachable = []
    # Two reachable ports already require a user choice. Keep a small list for diagnostics
    # and always try the assigned port first.
    for port in sorted(ports, key=lambda port: (port != preferred, port)):
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=0.08):
                reachable.append(port)
        except OSError:
            continue
        if len(reachable) >= 8:
            break
    candidate = preferred if preferred in reachable else reachable[0] if len(reachable) == 1 else None
    return {'ports': reachable, 'readyPort': candidate if candidate is not None and ready(candidate, path) else None}


if __name__ == '__main__':
    print(json.dumps(probe(int(sys.argv[1]), os.environ['COREVELOS_HEALTH_PATH'])))

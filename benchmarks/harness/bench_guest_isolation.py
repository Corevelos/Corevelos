#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Deterministic Bare-Host vs. KVM MicroVM Guest Isolation & Overhead Benchmark.

Runs the exact same CPU, syscall, process-spawn, small-file filesystem,
memory-bandwidth, and NVMe block I/O microbenchmarks inside a Corevelos
hardware-isolated KVM MicroVM and directly on the Linux host to quantify
virtualization overhead and prove dedicated-kernel hardware isolation.

Zero external dependencies (Python 3 stdlib only).
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import zlib


def bench_cpu_sha256(rounds: int = 5, mb: int = 128) -> dict:
    buf = os.urandom(1024 * 1024)
    vals = []
    for _ in range(rounds):
        t0 = time.perf_counter()
        h = hashlib.sha256()
        for _ in range(mb):
            h.update(buf)
        _ = h.digest()
        dt = time.perf_counter() - t0
        vals.append(mb / dt)
    return {"unit": "MB/s", "median": round(statistics.median(vals), 1), "samples": [round(v, 1) for v in vals]}


def bench_cpu_zlib(rounds: int = 5, mb: int = 64) -> dict:
    # Semi-compressible source-code-like payload (simulating package tarballs / git objects)
    chunk = (b"def corevelos_microvm_exec(sandbox_id, cmd): return {'exit': 0, 'ok': True}\n" * 16384)[: 1024 * 1024]
    vals = []
    for _ in range(rounds):
        t0 = time.perf_counter()
        for _ in range(mb):
            _ = zlib.compress(chunk, level=1)
        dt = time.perf_counter() - t0
        vals.append(mb / dt)
    return {"unit": "MB/s", "median": round(statistics.median(vals), 1), "samples": [round(v, 1) for v in vals]}


def bench_syscalls_stat(rounds: int = 5, count: int = 100_000) -> dict:
    vals = []
    target = "/etc/hostname"
    for _ in range(rounds):
        t0 = time.perf_counter()
        for _ in range(count):
            os.stat(target)
        dt = time.perf_counter() - t0
        vals.append(count / dt)
    return {"unit": "ops/s", "median": round(statistics.median(vals), 0), "samples": [round(v, 0) for v in vals]}


def bench_process_spawn(rounds: int = 3, count: int = 400) -> dict:
    vals = []
    for _ in range(rounds):
        t0 = time.perf_counter()
        for _ in range(count):
            subprocess.run(["/bin/true"], check=True)
        dt = time.perf_counter() - t0
        vals.append(count / dt)
    return {"unit": "procs/s", "median": round(statistics.median(vals), 1), "samples": [round(v, 1) for v in vals]}


def bench_small_files_fs(rounds: int = 3, count: int = 2000) -> dict:
    # Simulates npm install / pip install / git checkout / pytest workspace I/O
    payload = b"corevelos-small-file-benchmark-payload-" * 64  # ~2.5 KiB
    vals = []
    for _ in range(rounds):
        d = tempfile.mkdtemp(prefix="cv-fs-bench-")
        try:
            t0 = time.perf_counter()
            for i in range(count):
                p = os.path.join(d, f"f_{i}.txt")
                with open(p, "wb") as f:
                    f.write(payload)
            for i in range(count):
                p = os.path.join(d, f"f_{i}.txt")
                with open(p, "rb") as f:
                    _ = f.read()
            for i in range(count):
                os.unlink(os.path.join(d, f"f_{i}.txt"))
            dt = time.perf_counter() - t0
            vals.append(count / dt)
        finally:
            shutil.rmtree(d, ignore_errors=True)
    return {"unit": "files/s", "median": round(statistics.median(vals), 1), "samples": [round(v, 1) for v in vals]}


def bench_memory_bandwidth(rounds: int = 5, mb: int = 256) -> dict:
    src = bytearray(os.urandom(mb * 1024 * 1024))
    dst = bytearray(mb * 1024 * 1024)
    # Standard STREAM warmup pass so demand-paged guest/host pages are faulted in
    dst[:] = src
    vals = []
    for _ in range(rounds):
        t0 = time.perf_counter()
        dst[:] = src
        dt = time.perf_counter() - t0
        vals.append((mb / 1024.0) / dt)
    return {"unit": "GB/s", "median": round(statistics.median(vals), 2), "samples": [round(v, 2) for v in vals]}


def bench_disk_seq(rounds: int = 3, mb: int = 128, work_dir: str = "/tmp") -> dict:
    block = os.urandom(1024 * 1024)
    write_vals = []
    read_vals = []
    for _ in range(rounds):
        fd, path = tempfile.mkstemp(prefix="cv-disk-bench-", dir=work_dir)
        os.close(fd)
        try:
            t0 = time.perf_counter()
            with open(path, "wb", buffering=0) as f:
                for _ in range(mb):
                    f.write(block)
                f.flush()
                os.fsync(f.fileno())
            dt_w = time.perf_counter() - t0
            write_vals.append(mb / dt_w)

            t1 = time.perf_counter()
            with open(path, "rb", buffering=0) as f:
                while f.read(1024 * 1024):
                    pass
            dt_r = time.perf_counter() - t1
            read_vals.append(mb / dt_r)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
    return {
        "seq_write_fsync": {
            "unit": "MB/s",
            "median": round(statistics.median(write_vals), 1),
            "samples": [round(v, 1) for v in write_vals],
        },
        "seq_read_cached": {
            "unit": "MB/s",
            "median": round(statistics.median(read_vals), 1),
            "samples": [round(v, 1) for v in read_vals],
        },
    }


def collect_isolation_proof() -> dict:
    pid1 = ""
    try:
        pid1 = open("/proc/1/comm", "r", encoding="utf-8").read().strip()
    except Exception:
        pass
    cpu_model = ""
    try:
        for line in open("/proc/cpuinfo", "r", encoding="utf-8"):
            if line.startswith("model name"):
                cpu_model = line.split(":", 1)[1].strip()
                break
    except Exception:
        pass
    return {
        "kernel_release": platform.release(),
        "kernel_version": platform.version(),
        "arch": platform.machine(),
        "cpu_count": os.cpu_count(),
        "cpu_model": cpu_model,
        "pid1_comm": pid1,
        "python_version": platform.python_version(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Corevelos Guest vs Host Isolation & Performance Benchmark")
    parser.add_argument("--role", choices=["host", "guest"], default="guest")
    parser.add_argument("--work-dir", default="/tmp")
    parser.add_argument("--out", default=None)
    args = parser.parse_args()

    result = {
        "role": args.role,
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "isolation": collect_isolation_proof(),
        "metrics": {
            "cpu_sha256": bench_cpu_sha256(),
            "cpu_zlib_l1": bench_cpu_zlib(),
            "syscall_stat": bench_syscalls_stat(),
            "process_spawn": bench_process_spawn(),
            "small_files_fs": bench_small_files_fs(),
            "memory_copy": bench_memory_bandwidth(),
            **bench_disk_seq(work_dir=args.work_dir),
        },
    }
    text = json.dumps(result, indent=2)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())

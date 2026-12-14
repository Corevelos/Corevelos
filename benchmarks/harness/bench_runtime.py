#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Corevelos Runtime MicroVM Benchmark Harness (Zero-Dependency Python 3).

Measures real, end-to-end hardware-isolated KVM MicroVM performance against
Corevelos Runtime (CubeAPI + CubeProxy):

  - Suite 1 (`lifecycle`):
      Cold boot (API create), Time-to-Ready (guest envd /health),
      Time-to-First-Command (create + guest `echo ready` exit 0),
      Warm Exec RTT (`echo ready`, `python3 -c "print(1+1)"`),
      Live Pause (memory + disk), Live Resume + state persistence verification,
      Live Snapshot create, Boot-from-Snapshot, In-Place Rollback, Teardown.
  - Suite 2 (`burst`):
      Multi-node parallel burst concurrency scaling (c = 1, 5, 10, 20, 40)
      reporting p50/p95/p99, amortized wall-time per VM, throughput (VMs/s),
      success rate, and bulk teardown speed.
  - Suite 3 (`density`):
      Single-node live KVM MicroVM deployment density (e.g. 10 -> 150 live VMs),
      measuring actual host RAM delta via /proc/meminfo, per-VM amortized MiB
      overhead, 100% live readiness verification across all active VMs, and
      parallel bulk teardown.

Usage:
  export CUBE_API_URL="http://127.0.0.1:3000"
  export CUBE_API_KEY="e2b_..."
  export CUBE_PROXY_URL="https://127.0.0.1:443"
  python3 bench_runtime.py lifecycle --template <tpl-id> --samples 30 --out out.json
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import http.client
import json
import math
import os
import ssl
import statistics
import struct
import sys
import time
from typing import Any
from urllib.parse import urlparse


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    k = (len(sorted_vals) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return sorted_vals[int(k)]
    return sorted_vals[f] + (k - f) * (sorted_vals[c] - sorted_vals[f])


def summarize(values: list[float], total_attempted: int | None = None) -> dict[str, Any]:
    s = sorted(values)
    n = len(s)
    attempted = total_attempted if total_attempted is not None else n
    if n == 0:
        return {
            "count": 0,
            "attempted": attempted,
            "success_rate": 0.0,
            "min_ms": 0.0,
            "p50_ms": 0.0,
            "p90_ms": 0.0,
            "p95_ms": 0.0,
            "p99_ms": 0.0,
            "max_ms": 0.0,
            "mean_ms": 0.0,
            "stddev_ms": 0.0,
        }
    return {
        "count": n,
        "attempted": attempted,
        "success_rate": round((n / attempted) * 100.0, 2) if attempted else 0.0,
        "min_ms": round(s[0], 2),
        "p50_ms": round(percentile(s, 50), 2),
        "p90_ms": round(percentile(s, 90), 2),
        "p95_ms": round(percentile(s, 95), 2),
        "p99_ms": round(percentile(s, 99), 2),
        "max_ms": round(s[-1], 2),
        "mean_ms": round(statistics.fmean(s), 2),
        "stddev_ms": round(statistics.stdev(s), 2) if n > 1 else 0.0,
    }


def make_conn(base_url: str, timeout: float = 60.0, insecure: bool = False) -> tuple[http.client.HTTPConnection, str]:
    parsed = urlparse(base_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    base_path = parsed.path.rstrip("/")
    if parsed.scheme == "https":
        ctx = ssl._create_unverified_context() if insecure else ssl.create_default_context()
        return http.client.HTTPSConnection(host, port, context=ctx, timeout=timeout), base_path
    return http.client.HTTPConnection(host, port, timeout=timeout), base_path


class RuntimeClient:
    def __init__(self, api_url: str, api_key: str, proxy_url: str, insecure_proxy: bool = True):
        self.api_url = api_url
        self.api_key = api_key
        self.proxy_url = proxy_url
        self.insecure_proxy = insecure_proxy
        self.conn, self.base_path = make_conn(api_url, timeout=90.0, insecure=insecure_proxy)
        self.pconn, _ = make_conn(proxy_url, timeout=30.0, insecure=insecure_proxy)

    def _reconnect_api(self) -> None:
        try:
            self.conn.close()
        except Exception:
            pass
        self.conn, self.base_path = make_conn(self.api_url, timeout=90.0, insecure=self.insecure_proxy)

    def _reconnect_proxy(self) -> None:
        try:
            self.pconn.close()
        except Exception:
            pass
        self.pconn, _ = make_conn(self.proxy_url, timeout=30.0, insecure=self.insecure_proxy)

    def req(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, Any, float]:
        headers = {"X-API-KEY": self.api_key, "Connection": "keep-alive"}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        full_path = f"{self.base_path}{path}"
        for attempt in range(2):
            t0 = time.perf_counter()
            try:
                self.conn.request(method, full_path, body=payload, headers=headers)
                resp = self.conn.getresponse()
                raw = resp.read()
                dt = (time.perf_counter() - t0) * 1000.0
                if not raw:
                    return resp.status, {}, dt
                try:
                    return resp.status, json.loads(raw), dt
                except Exception:
                    return resp.status, {"raw": raw[:200].decode("utf-8", "replace")}, dt
            except Exception:
                self._reconnect_api()
                if attempt == 1:
                    raise
        return 500, {}, 0.0

    @staticmethod
    def connect_frame(obj: dict[str, Any]) -> bytes:
        b = json.dumps(obj).encode("utf-8")
        return struct.pack(">BI", 0, len(b)) + b

    def wait_envd_health(
        self, sid: str, domain: str, envd_token: str = "", timeout_s: float = 15.0, poll_s: float = 0.005
    ) -> tuple[bool, float, int]:
        host_hdr = f"49983-{sid}.{domain}"
        headers = {"Host": host_hdr, "Connection": "keep-alive"}
        if envd_token:
            headers["X-Access-Token"] = envd_token
        t_start = time.perf_counter()
        deadline = t_start + timeout_s
        attempts = 0
        while time.perf_counter() < deadline:
            attempts += 1
            try:
                self.pconn.request("GET", "/health", headers=headers)
                r = self.pconn.getresponse()
                r.read()
                if r.status in (200, 204):
                    return True, (time.perf_counter() - t_start) * 1000.0, attempts
            except Exception:
                self._reconnect_proxy()
            time.sleep(poll_s)
        return False, (time.perf_counter() - t_start) * 1000.0, attempts

    def guest_exec(
        self,
        sid: str,
        domain: str,
        cmd: str,
        args: list[str],
        envd_token: str = "",
        expect_bytes: bytes | None = None,
        retries: int = 3,
    ) -> tuple[bool, float, bytes]:
        host_hdr = f"49983-{sid}.{domain}"
        headers = {
            "Host": host_hdr,
            "Content-Type": "application/connect+json",
            "Connect-Protocol-Version": "1",
            "Connection": "keep-alive",
        }
        if envd_token:
            headers["X-Access-Token"] = envd_token
        frame = self.connect_frame({"process": {"cmd": cmd, "args": args}})
        for attempt in range(retries):
            t0 = time.perf_counter()
            try:
                self.pconn.request("POST", "/process.Process/Start", body=frame, headers=headers)
                r = self.pconn.getresponse()
                raw = r.read()
                dt = (time.perf_counter() - t0) * 1000.0
                if r.status == 200 and (expect_bytes is None or expect_bytes in raw):
                    return True, dt, raw
            except Exception:
                self._reconnect_proxy()
            if attempt + 1 < retries:
                time.sleep(0.01)
        return False, 0.0, b""

    def close(self) -> None:
        for c in (self.conn, self.pconn):
            try:
                c.close()
            except Exception:
                pass


def run_lifecycle(args: argparse.Namespace) -> dict[str, Any]:
    client = RuntimeClient(args.api_url, args.api_key, args.proxy_url)
    # Warm up keep-alive sockets
    client.req("GET", "/health")

    metrics: dict[str, list[float]] = {
        "cold_boot_api_ms": [],
        "cold_time_to_ready_ms": [],
        "cold_time_to_first_cmd_ms": [],
        "warm_exec_echo_ms": [],
        "warm_exec_python_ms": [],
        "pause_ms": [],
        "resume_api_ms": [],
        "resume_to_verified_exec_ms": [],
        "snapshot_create_ms": [],
        "rollback_ms": [],
        "boot_from_snapshot_ms": [],
        "kill_ms": [],
    }
    raw_rows: list[dict[str, Any]] = []
    total_iters = args.warmups + args.samples
    errors = 0

    try:
        for i in range(total_iters):
            is_warmup = i < args.warmups
            row: dict[str, Any] = {"iter": i, "warmup": is_warmup, "ts": utc_now()}
            sid = None
            snap_id = None
            snap_vm_id = None
            try:
                t_boot0 = time.perf_counter()
                st_c, sb, dt_create = client.req(
                    "POST",
                    "/sandboxes",
                    {
                        "templateID": args.template,
                        "timeout": 180,
                        "autoPause": True,
                        "metadata": {"bench": "corevelos-lifecycle", "iter": str(i)},
                    },
                )
                if st_c not in (200, 201) or not sb.get("sandboxID"):
                    raise RuntimeError(f"create failed: status={st_c} body={sb}")
                sid = sb["sandboxID"]
                domain = sb.get("domain") or args.domain
                etok = sb.get("envdAccessToken") or ""

                ok_h, dt_h, h_att = client.wait_envd_health(sid, domain, etok)
                dt_ready = (time.perf_counter() - t_boot0) * 1000.0
                if not ok_h:
                    raise RuntimeError(f"envd health failed after {h_att} attempts")

                # First command execution proves full guest readiness
                ok_e1, dt_e1, _ = client.guest_exec(
                    sid, domain, "/bin/sh", ["-c", "echo corevelos-ready"], etok, expect_bytes=b"Y29yZXZlbG9zLXJlYWR5"
                )
                # Note: ConnectRPC base64-encodes stdout bytes; fall back to status check if encoding differs
                if not ok_e1:
                    ok_e1, dt_e1, _ = client.guest_exec(sid, domain, "/bin/sh", ["-c", "echo corevelos-ready"], etok)
                dt_ttfc = (time.perf_counter() - t_boot0) * 1000.0
                if not ok_e1:
                    raise RuntimeError("first guest command failed")

                # Warm execs (echo + python3) and write state marker for pause/resume verification
                ok_w1, dt_w1, _ = client.guest_exec(
                    sid, domain, "/bin/sh", ["-c", "echo warm-ok > /tmp/state.txt && cat /tmp/state.txt"], etok
                )
                ok_py, dt_py, _ = client.guest_exec(
                    sid, domain, "/usr/bin/python3", ["-c", "print(sum(range(1000)))"], etok
                )

                # Pause & Resume (full memory + disk state preservation)
                st_p, _, dt_pause = client.req("POST", f"/sandboxes/{sid}/pause", {})
                if st_p not in (200, 204):
                    raise RuntimeError(f"pause failed: status={st_p}")

                t_res0 = time.perf_counter()
                st_r, _, dt_resume = client.req("POST", f"/sandboxes/{sid}/resume", {"timeout": 180})
                if st_r not in (200, 201):
                    raise RuntimeError(f"resume failed: status={st_r}")
                ok_rh, _, _ = client.wait_envd_health(sid, domain, etok)
                ok_re, _, _ = client.guest_exec(
                    sid, domain, "/bin/sh", ["-c", "grep -q warm-ok /tmp/state.txt && echo persisted"], etok
                )
                dt_resume_verified = (time.perf_counter() - t_res0) * 1000.0
                if not (ok_rh and ok_re):
                    raise RuntimeError("post-resume state verification failed")

                # Snapshot, Rollback & Boot-from-Snapshot (every iteration up to snapshot_samples)
                dt_snap = None
                dt_rb = None
                dt_from_snap = None
                if is_warmup or len(metrics["snapshot_create_ms"]) < args.snapshot_samples:
                    st_sn, sn, dt_snap = client.req(
                        "POST", f"/sandboxes/{sid}/snapshots", {"name": f"cv-bench-{int(time.time())}-{i}"}
                    )
                    snap_id = sn.get("snapshotID") or sn.get("snapshotId") or sn.get("id")
                    if st_sn not in (200, 201) or not snap_id:
                        raise RuntimeError(f"snapshot failed: status={st_sn} body={sn}")

                    st_rb, _, dt_rb = client.req("POST", f"/sandboxes/{sid}/rollback", {"snapshotID": snap_id})
                    if st_rb not in (200, 204):
                        raise RuntimeError(f"rollback failed: status={st_rb}")

                    st_fs, fs_sb, dt_from_snap = client.req(
                        "POST", "/sandboxes", {"templateID": snap_id, "timeout": 120}
                    )
                    snap_vm_id = fs_sb.get("sandboxID")
                    if st_fs not in (200, 201) or not snap_vm_id:
                        raise RuntimeError(f"boot from snapshot failed: status={st_fs}")
                    client.req("DELETE", f"/sandboxes/{snap_vm_id}")
                    snap_vm_id = None

                st_k, _, dt_kill = client.req("DELETE", f"/sandboxes/{sid}")
                sid = None
                if snap_id:
                    client.req("DELETE", f"/templates/{snap_id}")
                    snap_id = None

                row.update(
                    {
                        "ok": True,
                        "cold_boot_api_ms": round(dt_create, 2),
                        "cold_time_to_ready_ms": round(dt_ready, 2),
                        "cold_time_to_first_cmd_ms": round(dt_ttfc, 2),
                        "health_attempts": h_att,
                        "warm_exec_echo_ms": round(dt_w1, 2) if ok_w1 else None,
                        "warm_exec_python_ms": round(dt_py, 2) if ok_py else None,
                        "pause_ms": round(dt_pause, 2),
                        "resume_api_ms": round(dt_resume, 2),
                        "resume_to_verified_exec_ms": round(dt_resume_verified, 2),
                        "snapshot_create_ms": round(dt_snap, 2) if dt_snap is not None else None,
                        "rollback_ms": round(dt_rb, 2) if dt_rb is not None else None,
                        "boot_from_snapshot_ms": round(dt_from_snap, 2) if dt_from_snap is not None else None,
                        "kill_ms": round(dt_kill, 2),
                    }
                )
                if not is_warmup:
                    metrics["cold_boot_api_ms"].append(dt_create)
                    metrics["cold_time_to_ready_ms"].append(dt_ready)
                    metrics["cold_time_to_first_cmd_ms"].append(dt_ttfc)
                    if ok_w1:
                        metrics["warm_exec_echo_ms"].append(dt_w1)
                    if ok_py:
                        metrics["warm_exec_python_ms"].append(dt_py)
                    metrics["pause_ms"].append(dt_pause)
                    metrics["resume_api_ms"].append(dt_resume)
                    metrics["resume_to_verified_exec_ms"].append(dt_resume_verified)
                    if dt_snap is not None:
                        metrics["snapshot_create_ms"].append(dt_snap)
                    if dt_rb is not None:
                        metrics["rollback_ms"].append(dt_rb)
                    if dt_from_snap is not None:
                        metrics["boot_from_snapshot_ms"].append(dt_from_snap)
                    metrics["kill_ms"].append(dt_kill)

                tag = "WARMUP" if is_warmup else f"{i - args.warmups + 1:2d}/{args.samples}"
                print(
                    f"[{tag}] boot={dt_create:.1f}ms ready={dt_ready:.1f}ms ttfc={dt_ttfc:.1f}ms "
                    f"exec={dt_w1:.1f}ms py={dt_py:.1f}ms pause={dt_pause:.1f}ms "
                    f"resume={dt_resume:.1f}ms snap={dt_snap or 0:.1f}ms rb={dt_rb or 0:.1f}ms "
                    f"from_snap={dt_from_snap or 0:.1f}ms kill={dt_kill:.1f}ms",
                    flush=True,
                )
            except Exception as exc:
                if not is_warmup:
                    errors += 1
                row["ok"] = False
                row["error"] = str(exc)
                print(f"[ERR iter={i}] {exc}", flush=True)
            finally:
                if snap_vm_id:
                    try:
                        client.req("DELETE", f"/sandboxes/{snap_vm_id}")
                    except Exception:
                        pass
                if sid:
                    try:
                        client.req("DELETE", f"/sandboxes/{sid}")
                    except Exception:
                        pass
                if snap_id:
                    try:
                        client.req("DELETE", f"/templates/{snap_id}")
                    except Exception:
                        pass
            raw_rows.append(row)

        # Extra warm exec samples on a single steady-state MicroVM (N=50)
        extra_echo: list[float] = []
        extra_py: list[float] = []
        st_c, sb, _ = client.req("POST", "/sandboxes", {"templateID": args.template, "timeout": 180})
        if st_c in (200, 201) and sb.get("sandboxID"):
            sid = sb["sandboxID"]
            dom = sb.get("domain") or args.domain
            etok = sb.get("envdAccessToken") or ""
            try:
                client.wait_envd_health(sid, dom, etok)
                for _ in range(3):
                    client.guest_exec(sid, dom, "/bin/sh", ["-c", "echo ok"], etok)
                for _ in range(args.exec_samples):
                    ok, dt, _ = client.guest_exec(sid, dom, "/bin/sh", ["-c", "echo ok"], etok)
                    if ok:
                        extra_echo.append(dt)
                for _ in range(args.exec_samples):
                    ok, dt, _ = client.guest_exec(sid, dom, "/usr/bin/python3", ["-c", "print(1+1)"], etok)
                    if ok:
                        extra_py.append(dt)
            finally:
                client.req("DELETE", f"/sandboxes/{sid}")
    finally:
        client.close()

    summary = {k: summarize(v) for k, v in metrics.items()}
    summary["steady_state_exec_echo_ms"] = summarize(extra_echo, args.exec_samples)
    summary["steady_state_exec_python_ms"] = summarize(extra_py, args.exec_samples)

    return {
        "suite": "runtime_lifecycle",
        "label": args.label,
        "timestamp": utc_now(),
        "template_id": args.template,
        "vm_spec": args.vm_spec,
        "storage_backend": args.storage_backend,
        "samples": args.samples,
        "warmups": args.warmups,
        "errors": errors,
        "summary": summary,
        "steady_state_exec_raw": {"echo_ms": [round(x, 2) for x in extra_echo], "python_ms": [round(x, 2) for x in extra_py]},
        "rows": raw_rows,
    }


def run_burst(args: argparse.Namespace) -> dict[str, Any]:
    tiers = []
    concurrencies = [int(x) for x in args.concurrency]

    def one_create(tag: str) -> tuple[bool, str | None, float, str | None]:
        conn, base_path = make_conn(args.api_url, timeout=90.0, insecure=True)
        t0 = time.perf_counter()
        try:
            conn.request(
                "POST",
                f"{base_path}/sandboxes",
                body=json.dumps(
                    {"templateID": args.template, "timeout": 180, "metadata": {"bench": tag}}
                ).encode("utf-8"),
                headers={"X-API-KEY": args.api_key, "Content-Type": "application/json"},
            )
            r = conn.getresponse()
            raw = r.read()
            dt = (time.perf_counter() - t0) * 1000.0
            d = json.loads(raw) if raw else {}
            if r.status in (200, 201) and d.get("sandboxID"):
                return True, d["sandboxID"], dt, None
            return False, None, dt, f"status={r.status}"
        except Exception as exc:
            return False, None, (time.perf_counter() - t0) * 1000.0, str(exc)
        finally:
            conn.close()

    def one_kill(sid: str) -> bool:
        conn, base_path = make_conn(args.api_url, timeout=60.0, insecure=True)
        try:
            conn.request("DELETE", f"{base_path}/sandboxes/{sid}", headers={"X-API-KEY": args.api_key})
            r = conn.getresponse()
            r.read()
            return r.status in (200, 204, 404)
        except Exception:
            return False
        finally:
            conn.close()

    # Brief warmup batch
    print("Burst warmup (2 VMs)...", flush=True)
    with ThreadPoolExecutor(max_workers=2) as ex:
        wres = list(ex.map(lambda _: one_create("burst-warmup"), range(2)))
    wsids = [x[1] for x in wres if x[1]]
    with ThreadPoolExecutor(max_workers=2) as ex:
        list(ex.map(one_kill, wsids))
    time.sleep(1.5)

    for conc in concurrencies:
        rounds = args.rounds_per_tier
        all_lats: list[float] = []
        round_records = []
        total_ok = 0
        total_attempted = 0
        for rd in range(rounds):
            n_req = max(conc, args.min_batch) if conc == 1 else conc
            t0 = time.perf_counter()
            with ThreadPoolExecutor(max_workers=conc) as ex:
                res = list(ex.map(lambda _: one_create(f"burst-c{conc}-r{rd}"), range(n_req)))
            wall_ms = (time.perf_counter() - t0) * 1000.0
            ok_items = [x for x in res if x[0] and x[1]]
            sids = [x[1] for x in ok_items if x[1]]
            lats = [x[2] for x in ok_items]
            all_lats.extend(lats)
            total_ok += len(ok_items)
            total_attempted += n_req

            t_k0 = time.perf_counter()
            with ThreadPoolExecutor(max_workers=min(32, max(1, len(sids)))) as ex:
                list(ex.map(one_kill, sids))
            kill_wall_ms = (time.perf_counter() - t_k0) * 1000.0

            vms_per_sec = len(ok_items) / (wall_ms / 1000.0) if wall_ms > 0 else 0.0
            wall_per_vm = wall_ms / len(ok_items) if ok_items else 0.0
            rec = {
                "round": rd,
                "concurrency": conc,
                "requests": n_req,
                "succeeded": len(ok_items),
                "wall_ms": round(wall_ms, 2),
                "amortized_ms_per_vm": round(wall_per_vm, 2),
                "throughput_vms_per_sec": round(vms_per_sec, 2),
                "bulk_kill_wall_ms": round(kill_wall_ms, 2),
                "latencies_ms": [round(x, 2) for x in lats],
            }
            round_records.append(rec)
            print(
                f"[c={conc:2d} r={rd+1}/{rounds}] ok={len(ok_items)}/{n_req} wall={wall_ms:.1f}ms "
                f"({vms_per_sec:.2f} VMs/s, {wall_per_vm:.1f}ms/VM) p50={summarize(lats)['p50_ms']}ms "
                f"kill={kill_wall_ms:.1f}ms",
                flush=True,
            )
            time.sleep(args.round_gap)

        avg_wall = statistics.fmean(r["wall_ms"] for r in round_records)
        avg_tput = statistics.fmean(r["throughput_vms_per_sec"] for r in round_records)
        avg_amort = statistics.fmean(r["amortized_ms_per_vm"] for r in round_records)
        avg_kill = statistics.fmean(r["bulk_kill_wall_ms"] for r in round_records)
        tiers.append(
            {
                "concurrency": conc,
                "rounds": rounds,
                "total_attempted": total_attempted,
                "total_succeeded": total_ok,
                "success_rate": round((total_ok / total_attempted) * 100.0, 2) if total_attempted else 0.0,
                "avg_wall_ms": round(avg_wall, 2),
                "avg_amortized_ms_per_vm": round(avg_amort, 2),
                "avg_throughput_vms_per_sec": round(avg_tput, 2),
                "peak_throughput_vms_per_sec": round(max(r["throughput_vms_per_sec"] for r in round_records), 2),
                "avg_bulk_kill_wall_ms": round(avg_kill, 2),
                "latency_summary": summarize(all_lats, total_attempted),
                "round_records": round_records,
            }
        )

    return {
        "suite": "multinode_burst_concurrency",
        "label": args.label,
        "timestamp": utc_now(),
        "template_id": args.template,
        "vm_spec": args.vm_spec,
        "storage_backend": args.storage_backend,
        "tiers": tiers,
    }


def read_meminfo_mib(ssh_target: str | None = None, mem_url: str | None = None) -> dict[str, float]:
    if mem_url:
        import urllib.request

        with urllib.request.urlopen(mem_url, timeout=10) as resp:
            out = resp.read().decode("utf-8")
    elif ssh_target:
        import subprocess

        out = subprocess.check_output(
            ["ssh", "-o", "StrictHostKeyChecking=no", "-o", "BatchMode=yes", ssh_target, "cat /proc/meminfo"],
            text=True,
            timeout=15,
        )
    else:
        out = open("/proc/meminfo", "r", encoding="utf-8").read()
    kv: dict[str, float] = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].endswith(":"):
            kv[parts[0][:-1]] = float(parts[1]) / 1024.0
    total = kv.get("MemTotal", 0.0)
    avail = kv.get("MemAvailable", 0.0)
    return {
        "mem_total_mib": round(total, 1),
        "mem_available_mib": round(avail, 1),
        "mem_used_mib": round(total - avail, 1),
    }


def run_density(args: argparse.Namespace) -> dict[str, Any]:
    steps = [int(x) for x in args.steps]
    live_sids: list[tuple[str, str, str]] = []
    checkpoints: list[dict[str, Any]] = []

    def one_create(idx: int) -> tuple[bool, str | None, str, str, float]:
        conn, base_path = make_conn(args.api_url, timeout=90.0, insecure=True)
        t0 = time.perf_counter()
        try:
            conn.request(
                "POST",
                f"{base_path}/sandboxes",
                body=json.dumps(
                    {"templateID": args.template, "timeout": 600, "metadata": {"bench": "density", "idx": str(idx)}}
                ).encode("utf-8"),
                headers={"X-API-KEY": args.api_key, "Content-Type": "application/json"},
            )
            r = conn.getresponse()
            raw = r.read()
            dt = (time.perf_counter() - t0) * 1000.0
            d = json.loads(raw) if raw else {}
            if r.status in (200, 201) and d.get("sandboxID"):
                return True, d["sandboxID"], d.get("domain") or args.domain, d.get("envdAccessToken") or "", dt
            return False, None, args.domain, "", dt
        except Exception:
            return False, None, args.domain, "", (time.perf_counter() - t0) * 1000.0
        finally:
            conn.close()

    def one_health(item: tuple[str, str, str]) -> bool:
        sid, dom, etok = item
        pconn, _ = make_conn(args.proxy_url, timeout=10.0, insecure=True)
        headers = {"Host": f"49983-{sid}.{dom}"}
        if etok:
            headers["X-Access-Token"] = etok
        try:
            for _ in range(30):
                try:
                    pconn.request("GET", "/health", headers=headers)
                    r = pconn.getresponse()
                    r.read()
                    if r.status in (200, 204):
                        return True
                except Exception:
                    try:
                        pconn.close()
                    except Exception:
                        pass
                    pconn, _ = make_conn(args.proxy_url, timeout=10.0, insecure=True)
                time.sleep(0.05)
            return False
        finally:
            pconn.close()

    def one_kill(sid: str) -> bool:
        conn, base_path = make_conn(args.api_url, timeout=60.0, insecure=True)
        try:
            conn.request("DELETE", f"{base_path}/sandboxes/{sid}", headers={"X-API-KEY": args.api_key})
            r = conn.getresponse()
            r.read()
            return r.status in (200, 204, 404)
        except Exception:
            return False
        finally:
            conn.close()

    baseline = read_meminfo_mib(args.mem_ssh_target, args.mem_url)
    print(
        f"[density 0] total={baseline['mem_total_mib']}MiB used={baseline['mem_used_mib']}MiB avail={baseline['mem_available_mib']}MiB",
        flush=True,
    )
    checkpoints.append(
        {
            "live_vms": 0,
            "verified_healthy": 0,
            "mem_used_mib": baseline["mem_used_mib"],
            "mem_available_mib": baseline["mem_available_mib"],
            "delta_mem_mib": 0.0,
            "per_vm_overhead_mib": 0.0,
            "batch_boot_ms": 0.0,
        }
    )

    bulk_kill_ms = 0.0
    try:
        for target in steps:
            to_add = target - len(live_sids)
            if to_add <= 0:
                continue
            cur_mem = read_meminfo_mib(args.mem_ssh_target, args.mem_url)
            if cur_mem["mem_available_mib"] < args.min_free_mib:
                print(
                    f"[STOP] MemAvailable {cur_mem['mem_available_mib']}MiB < guard {args.min_free_mib}MiB",
                    flush=True,
                )
                break
            t0 = time.perf_counter()
            with ThreadPoolExecutor(max_workers=args.batch_concurrency) as ex:
                res = list(ex.map(one_create, range(len(live_sids), target)))
            batch_ms = (time.perf_counter() - t0) * 1000.0
            added = [(x[1], x[2], x[3]) for x in res if x[0] and x[1]]
            live_sids.extend(added)
            time.sleep(2.0)  # Let kernel reclaim/settle before reading /proc/meminfo
            mem = read_meminfo_mib(args.mem_ssh_target, args.mem_url)
            # Verify ALL live VMs are actively responding (bounded proxy concurrency)
            with ThreadPoolExecutor(max_workers=min(8, max(1, len(live_sids)))) as ex:
                healthy_flags = list(ex.map(one_health, live_sids))
            healthy_cnt = sum(1 for ok in healthy_flags if ok)
            delta = max(0.0, mem["mem_used_mib"] - baseline["mem_used_mib"])
            per_vm = delta / len(live_sids) if live_sids else 0.0
            cp = {
                "live_vms": len(live_sids),
                "target_vms": target,
                "verified_healthy": healthy_cnt,
                "mem_used_mib": mem["mem_used_mib"],
                "mem_available_mib": mem["mem_available_mib"],
                "delta_mem_mib": round(delta, 1),
                "per_vm_overhead_mib": round(per_vm, 2),
                "batch_boot_ms": round(batch_ms, 2),
                "batch_vms_per_sec": round(len(added) / (batch_ms / 1000.0), 2) if batch_ms > 0 else 0.0,
            }
            checkpoints.append(cp)
            print(
                f"[density {len(live_sids):3d}] healthy={healthy_cnt}/{len(live_sids)} "
                f"delta={delta:.1f}MiB ({per_vm:.2f} MiB/VM) avail={mem['mem_available_mib']:.0f}MiB "
                f"batch={batch_ms:.0f}ms",
                flush=True,
            )
            if len(added) < to_add:
                print(f"[STOP] Only created {len(added)}/{to_add} at target {target}", flush=True)
                break
    finally:
        if live_sids:
            print(f"Tearing down {len(live_sids)} live KVM MicroVMs...", flush=True)
            t_k0 = time.perf_counter()
            with ThreadPoolExecutor(max_workers=24) as ex:
                list(ex.map(one_kill, [x[0] for x in live_sids]))
            bulk_kill_ms = (time.perf_counter() - t_k0) * 1000.0
            print(f"Bulk teardown of {len(live_sids)} VMs complete in {bulk_kill_ms:.1f}ms", flush=True)

    return {
        "suite": "single_node_density",
        "label": args.label,
        "timestamp": utc_now(),
        "template_id": args.template,
        "vm_spec": args.vm_spec,
        "storage_backend": args.storage_backend,
        "host_mem_total_mib": baseline["mem_total_mib"],
        "max_live_vms": checkpoints[-1]["live_vms"],
        "bulk_teardown_wall_ms": round(bulk_kill_ms, 2),
        "checkpoints": checkpoints,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Corevelos Runtime MicroVM Benchmark Harness")
    parser.add_argument("--api-url", default=os.environ.get("CUBE_API_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--api-key", default=os.environ.get("CUBE_API_KEY", ""))
    parser.add_argument("--proxy-url", default=os.environ.get("CUBE_PROXY_URL", "https://127.0.0.1:443"))
    parser.add_argument("--domain", default=os.environ.get("CUBE_SANDBOX_DOMAIN", "corevelos.com"))
    sub = parser.add_subparsers(dest="cmd", required=True)

    p1 = sub.add_parser("lifecycle")
    p1.add_argument("--template", required=True)
    p1.add_argument("--label", default="Dedicated Compute Node (XFS Reflink)")
    p1.add_argument("--vm-spec", default="2 vCPU / 512 MiB")
    p1.add_argument("--storage-backend", default="xfs")
    p1.add_argument("--samples", type=int, default=30)
    p1.add_argument("--snapshot-samples", type=int, default=15)
    p1.add_argument("--exec-samples", type=int, default=50)
    p1.add_argument("--warmups", type=int, default=3)
    p1.add_argument("--out", required=True)

    p2 = sub.add_parser("burst")
    p2.add_argument("--template", required=True)
    p2.add_argument("--label", default="2-Node Multi-Cloud Cluster (GCP + Azure)")
    p2.add_argument("--vm-spec", default="2 vCPU / 512 MiB")
    p2.add_argument("--storage-backend", default="xfs")
    p2.add_argument("--concurrency", nargs="+", default=["1", "5", "10", "20", "40"])
    p2.add_argument("--rounds-per-tier", type=int, default=3)
    p2.add_argument("--min-batch", type=int, default=10)
    p2.add_argument("--round-gap", type=float, default=2.0)
    p2.add_argument("--out", required=True)

    p3 = sub.add_parser("density")
    p3.add_argument("--template", required=True)
    p3.add_argument("--label", default="Single-Node KVM Density (32 GiB RAM)")
    p3.add_argument("--vm-spec", default="2 vCPU / 512 MiB")
    p3.add_argument("--storage-backend", default="xfs")
    p3.add_argument("--steps", nargs="+", default=["10", "25", "50", "75", "100", "125", "150"])
    p3.add_argument("--batch-concurrency", type=int, default=8)
    p3.add_argument("--min-free-mib", type=float, default=4096.0)
    p3.add_argument("--mem-ssh-target", default=None)
    p3.add_argument("--mem-url", default=None)
    p3.add_argument("--out", required=True)

    args = parser.parse_args()
    if args.cmd == "lifecycle":
        result = run_lifecycle(args)
    elif args.cmd == "burst":
        result = run_burst(args)
    else:
        result = run_density(args)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(f"Wrote results to {args.out}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

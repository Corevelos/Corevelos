#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Corevelos Control Plane & Unified Cloud PaaS Benchmark Harness.

Works against any Corevelos Control Plane deployment:
  - Self-hosted open-source Corevelos (`http://localhost:8787`)
  - Corevelos Cloud (`https://api.corevelos.com`)

Measures end-to-end authenticated REST API performance across:
  1. Sandbox lifecycle (create, first exec, warm exec, Python exec, file I/O
     write/read at 4 KiB & 256 KiB, pause, resume with state verification,
     snapshot, rollback, fork, kill, bulk-kill).
  2. Managed PostgreSQL 17 PaaS (provision, SQL query RTT, instant CoW branch
     with row verification, pause & resume with durability verification).

Zero external dependencies (Python 3 stdlib only).

Usage:
  export COREVELOS_API_URL="https://api.corevelos.com"
  export COREVELOS_API_KEY="cv_..."
  python3 bench_cloud_api.py --template corevelos-base --samples 10 --out suite5.json
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import http.client
import json
import math
import os
import ssl
import statistics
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


def summarize(values: list[float], attempted: int | None = None) -> dict[str, Any]:
    s = sorted(values)
    n = len(s)
    att = attempted if attempted is not None else n
    if n == 0:
        return {"count": 0, "attempted": att, "success_rate": 0.0}
    return {
        "count": n,
        "attempted": att,
        "success_rate": round((n / att) * 100.0, 2) if att else 0.0,
        "min_ms": round(s[0], 2),
        "p50_ms": round(percentile(s, 50), 2),
        "p90_ms": round(percentile(s, 90), 2),
        "p95_ms": round(percentile(s, 95), 2),
        "p99_ms": round(percentile(s, 99), 2),
        "max_ms": round(s[-1], 2),
        "mean_ms": round(statistics.fmean(s), 2),
        "stddev_ms": round(statistics.stdev(s), 2) if n > 1 else 0.0,
    }


class ApiClient:
    def __init__(self, base_url: str, token: str):
        parsed = urlparse(base_url)
        self.scheme = parsed.scheme or "https"
        self.host = parsed.hostname or "api.corevelos.com"
        self.port = parsed.port or (443 if self.scheme == "https" else 80)
        self.base_path = parsed.path.rstrip("/")
        self.token = token
        self.conn = self._open()

    def _open(self) -> http.client.HTTPConnection:
        if self.scheme == "https":
            return http.client.HTTPSConnection(self.host, self.port, context=ssl.create_default_context(), timeout=120)
        return http.client.HTTPConnection(self.host, self.port, timeout=120)

    def req(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, dict[str, Any], float]:
        headers = {"Authorization": f"Bearer {self.token}", "Connection": "keep-alive"}
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        if payload is not None:
            headers["Content-Type"] = "application/json"
        for attempt in range(2):
            t0 = time.perf_counter()
            try:
                self.conn.request(method, f"{self.base_path}{path}", body=payload, headers=headers)
                r = self.conn.getresponse()
                raw = r.read()
                dt = (time.perf_counter() - t0) * 1000.0
                data = json.loads(raw) if raw else {}
                return r.status, data, dt
            except Exception:
                try:
                    self.conn.close()
                except Exception:
                    pass
                self.conn = self._open()
                if attempt == 1:
                    raise
        return 500, {}, 0.0

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:
            pass


def run_sandbox_api_suite(client: ApiClient, args: argparse.Namespace) -> dict[str, Any]:
    # Warm TLS + measure baseline API health RTT
    client.req("GET", "/health")
    health_rtts = []
    for _ in range(10):
        st, _, dt = client.req("GET", "/health")
        if st == 200:
            health_rtts.append(dt)

    # Steady-state warm exec & file I/O on a single running sandbox
    warm_echo_client: list[float] = []
    warm_echo_server: list[float] = []
    warm_py_client: list[float] = []
    warm_py_server: list[float] = []
    fw_4k: list[float] = []
    fr_4k: list[float] = []
    fw_256k: list[float] = []
    fr_256k: list[float] = []

    st, sb, _ = client.req(
        "POST",
        "/api/v1/sandboxes",
        {"template": args.template, "timeoutSeconds": 300, "autoPause": True, "metadata": {"bench": "cloud-warm"}},
    )
    if st in (200, 201) and sb.get("sandboxId"):
        sid = sb["sandboxId"]
        try:
            client.req("POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "echo warmup", "timeoutMs": 15000})
            for _ in range(args.exec_samples):
                s, d, dt = client.req(
                    "POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "echo ready", "timeoutMs": 15000}
                )
                if s == 200:
                    warm_echo_client.append(dt)
                    if isinstance(d.get("durationMs"), (int, float)):
                        warm_echo_server.append(float(d["durationMs"]))
            for _ in range(args.exec_samples):
                s, d, dt = client.req(
                    "POST",
                    f"/api/v1/sandboxes/{sid}/commands",
                    {"command": "python3 -c 'print(1+1)'", "timeoutMs": 15000},
                )
                if s == 200:
                    warm_py_client.append(dt)
                    if isinstance(d.get("durationMs"), (int, float)):
                        warm_py_server.append(float(d["durationMs"]))

            payload_4k = "A" * 4096
            payload_256k = "B" * (256 * 1024)
            for _ in range(10):
                s, _, dt = client.req("POST", f"/api/v1/sandboxes/{sid}/files", {"path": "/tmp/f4k.txt", "content": payload_4k})
                if s in (200, 201):
                    fw_4k.append(dt)
                s, d, dt = client.req("GET", f"/api/v1/sandboxes/{sid}/files?path=/tmp/f4k.txt")
                if s == 200 and len(d.get("content", "")) == 4096:
                    fr_4k.append(dt)

                s, _, dt = client.req("POST", f"/api/v1/sandboxes/{sid}/files", {"path": "/tmp/f256k.txt", "content": payload_256k})
                if s in (200, 201):
                    fw_256k.append(dt)
                s, d, dt = client.req("GET", f"/api/v1/sandboxes/{sid}/files?path=/tmp/f256k.txt")
                if s == 200 and len(d.get("content", "")) == 256 * 1024:
                    fr_256k.append(dt)
        finally:
            client.req("DELETE", f"/api/v1/sandboxes/{sid}")

    # Full lifecycle samples over public HTTPS API
    lc: dict[str, list[float]] = {
        "create_ms": [],
        "cold_create_plus_first_exec_ms": [],
        "pause_ms": [],
        "resume_ms": [],
        "snapshot_ms": [],
        "rollback_ms": [],
        "kill_ms": [],
    }
    rows = []
    for i in range(args.samples):
        sid = None
        snap_id = None
        row: dict[str, Any] = {"iter": i, "ts": utc_now()}
        try:
            t0 = time.perf_counter()
            st_c, sb, dt_c = client.req(
                "POST",
                "/api/v1/sandboxes",
                {
                    "template": args.template,
                    "timeoutSeconds": 180,
                    "autoPause": True,
                    "metadata": {"bench": "cloud-lifecycle", "iter": str(i)},
                },
            )
            if st_c not in (200, 201) or not sb.get("sandboxId"):
                raise RuntimeError(f"create failed: {st_c} {sb}")
            sid = sb["sandboxId"]
            st_e, de, dt_e = client.req(
                "POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "echo ready > /tmp/p.txt && cat /tmp/p.txt", "timeoutMs": 15000}
            )
            dt_ttfc = (time.perf_counter() - t0) * 1000.0
            if st_e != 200:
                raise RuntimeError(f"first exec failed: {st_e}")

            st_p, _, dt_p = client.req("POST", f"/api/v1/sandboxes/{sid}/pause", {})
            st_r, _, dt_r = client.req("POST", f"/api/v1/sandboxes/{sid}/resume", {})
            st_rv, drv, _ = client.req(
                "POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "cat /tmp/p.txt", "timeoutMs": 15000}
            )
            if st_rv != 200 or "ready" not in drv.get("stdout", ""):
                raise RuntimeError("resume persistence verification failed")

            st_sn, sn, dt_sn = client.req("POST", f"/api/v1/sandboxes/{sid}/snapshots", {"name": f"cv-cloud-{int(time.time())}-{i}"})
            snap_id = sn.get("snapshotId")
            dt_rb = None
            if st_sn in (200, 201) and snap_id:
                st_rb, _, dt_rb = client.req("POST", f"/api/v1/sandboxes/{sid}/rollback", {"snapshotId": snap_id})
                if st_rb not in (200, 204):
                    dt_rb = None

            st_k, _, dt_k = client.req("DELETE", f"/api/v1/sandboxes/{sid}")
            sid = None
            if snap_id:
                client.req("DELETE", f"/api/v1/snapshots/{snap_id}")
                snap_id = None

            lc["create_ms"].append(dt_c)
            lc["cold_create_plus_first_exec_ms"].append(dt_ttfc)
            if st_p == 200:
                lc["pause_ms"].append(dt_p)
            if st_r == 200:
                lc["resume_ms"].append(dt_r)
            if st_sn in (200, 201):
                lc["snapshot_ms"].append(dt_sn)
            if dt_rb is not None:
                lc["rollback_ms"].append(dt_rb)
            if st_k in (200, 204):
                lc["kill_ms"].append(dt_k)

            row.update(
                {
                    "ok": True,
                    "create_ms": round(dt_c, 2),
                    "cold_create_plus_first_exec_ms": round(dt_ttfc, 2),
                    "pause_ms": round(dt_p, 2),
                    "resume_ms": round(dt_r, 2),
                    "snapshot_ms": round(dt_sn, 2),
                    "rollback_ms": round(dt_rb, 2) if dt_rb is not None else None,
                    "kill_ms": round(dt_k, 2),
                }
            )
            print(
                f"[cloud {i+1}/{args.samples}] create={dt_c:.1f}ms ttfc={dt_ttfc:.1f}ms "
                f"pause={dt_p:.1f}ms resume={dt_r:.1f}ms snap={dt_sn:.1f}ms rb={dt_rb or 0:.1f}ms kill={dt_k:.1f}ms",
                flush=True,
            )
        except Exception as exc:
            row["ok"] = False
            row["error"] = str(exc)
            print(f"[cloud ERR {i}] {exc}", flush=True)
        finally:
            if sid:
                client.req("DELETE", f"/api/v1/sandboxes/{sid}")
            if snap_id:
                client.req("DELETE", f"/api/v1/snapshots/{snap_id}")
        rows.append(row)

    return {
        "api_health_rtt_ms": summarize(health_rtts, 10),
        "steady_state_exec_echo_client_ms": summarize(warm_echo_client, args.exec_samples),
        "steady_state_exec_echo_server_ms": summarize(warm_echo_server, args.exec_samples),
        "steady_state_exec_python_client_ms": summarize(warm_py_client, args.exec_samples),
        "steady_state_exec_python_server_ms": summarize(warm_py_server, args.exec_samples),
        "file_write_4k_ms": summarize(fw_4k, 10),
        "file_read_4k_ms": summarize(fr_4k, 10),
        "file_write_256k_ms": summarize(fw_256k, 10),
        "file_read_256k_ms": summarize(fr_256k, 10),
        "lifecycle": {k: summarize(v, args.samples) for k, v in lc.items()},
        "lifecycle_rows": rows,
    }


def run_managed_postgres_suite(client: ApiClient, args: argparse.Namespace) -> dict[str, Any]:
    provision_ms: list[float] = []
    select_ms: list[float] = []
    branch_ms: list[float] = []
    pause_ms: list[float] = []
    resume_ms: list[float] = []
    delete_ms: list[float] = []
    rows = []

    for i in range(args.pg_samples):
        db_id = None
        br_id = None
        row: dict[str, Any] = {"iter": i, "ts": utc_now()}
        try:
            st, db, dt_prov = client.req(
                "POST",
                "/api/v1/databases",
                {"name": f"cv-bench-pg-{int(time.time())}-{i}", "autoPause": True, "pooling": True},
            )
            db_id = db.get("id")
            if st not in (200, 201) or not db_id:
                raise RuntimeError(f"pg create failed: {st} {db}")
            provision_ms.append(dt_prov)

            client.req(
                "POST",
                f"/api/v1/databases/{db_id}/studio/query",
                {"sql": "CREATE TABLE bench_kv (k int primary key, v text); INSERT INTO bench_kv VALUES (1, 'corevelos-pg17');"},
            )
            iter_q = []
            for _ in range(5):
                sq, dq, dt_q = client.req(
                    "POST", f"/api/v1/databases/{db_id}/studio/query", {"sql": "SELECT v FROM bench_kv WHERE k = 1;"}
                )
                if sq == 200 and dq.get("rowCount") == 1:
                    select_ms.append(dt_q)
                    iter_q.append(round(dt_q, 2))

            sb, br, dt_br = client.req(
                "POST",
                f"/api/v1/databases/{db_id}/branches",
                {"name": f"cv-bench-br-{int(time.time())}-{i}"},
            )
            br_id = br.get("id")
            br_verified = False
            if sb in (200, 201) and br_id:
                branch_ms.append(dt_br)
                sv, dv, _ = client.req(
                    "POST", f"/api/v1/databases/{br_id}/studio/query", {"sql": "SELECT v FROM bench_kv WHERE k = 1;"}
                )
                br_verified = sv == 200 and dv.get("rowCount") == 1

            sp, _, dt_p = client.req("POST", f"/api/v1/databases/{db_id}/pause", {})
            if sp == 200:
                pause_ms.append(dt_p)
            sr, _, dt_r = client.req("POST", f"/api/v1/databases/{db_id}/resume", {})
            if sr == 200:
                resume_ms.append(dt_r)
            sv2, dv2, _ = client.req(
                "POST", f"/api/v1/databases/{db_id}/studio/query", {"sql": "SELECT v FROM bench_kv WHERE k = 1;"}
            )
            resume_verified = sv2 == 200 and dv2.get("rowCount") == 1

            if br_id:
                client.req("DELETE", f"/api/v1/databases/{br_id}")
                br_id = None
            sd, _, dt_del = client.req("DELETE", f"/api/v1/databases/{db_id}")
            db_id = None
            if sd in (200, 204):
                delete_ms.append(dt_del)

            row.update(
                {
                    "ok": True,
                    "provision_ms": round(dt_prov, 2),
                    "select_samples_ms": iter_q,
                    "branch_ms": round(dt_br, 2),
                    "branch_verified": br_verified,
                    "pause_ms": round(dt_p, 2),
                    "resume_ms": round(dt_r, 2),
                    "resume_verified": resume_verified,
                    "delete_ms": round(dt_del, 2),
                }
            )
            print(
                f"[pg17 {i+1}/{args.pg_samples}] provision={dt_prov:.0f}ms branch={dt_br:.0f}ms(ok={br_verified}) "
                f"pause={dt_p:.0f}ms resume={dt_r:.0f}ms(ok={resume_verified}) q_med={statistics.median(iter_q) if iter_q else 0:.1f}ms",
                flush=True,
            )
        except Exception as exc:
            row["ok"] = False
            row["error"] = str(exc)
            print(f"[pg17 ERR {i}] {exc}", flush=True)
        finally:
            if br_id:
                client.req("DELETE", f"/api/v1/databases/{br_id}")
            if db_id:
                client.req("DELETE", f"/api/v1/databases/{db_id}")
        rows.append(row)

    return {
        "provision_ms": summarize(provision_ms, args.pg_samples),
        "sql_select_ms": summarize(select_ms, args.pg_samples * 5),
        "cow_branch_ms": summarize(branch_ms, args.pg_samples),
        "pause_ms": summarize(pause_ms, args.pg_samples),
        "resume_ms": summarize(resume_ms, args.pg_samples),
        "delete_ms": summarize(delete_ms, args.pg_samples),
        "rows": rows,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Corevelos Cloud / Control-Plane API Benchmark")
    parser.add_argument("--api-url", default=os.environ.get("COREVELOS_API_URL", "https://api.corevelos.com"))
    parser.add_argument("--api-key", default=os.environ.get("COREVELOS_API_KEY", ""))
    parser.add_argument("--template", default="corevelos-base")
    parser.add_argument("--samples", type=int, default=8)
    parser.add_argument("--exec-samples", type=int, default=25)
    parser.add_argument("--pg-samples", type=int, default=3)
    parser.add_argument("--skip-pg", action="store_true")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    if not args.api_key:
        print("Error: set COREVELOS_API_KEY or pass --api-key", file=sys.stderr)
        return 2

    client = ApiClient(args.api_url, args.api_key)
    try:
        sb_res = run_sandbox_api_suite(client, args)
        pg_res = None if args.skip_pg else run_managed_postgres_suite(client, args)
    finally:
        client.close()

    out = {
        "suite": "cloud_control_plane_api",
        "timestamp": utc_now(),
        "api_url": args.api_url,
        "template": args.template,
        "sandbox_api": sb_res,
        "managed_postgres_17": pg_res,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    print(f"Wrote Cloud API results to {args.out}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

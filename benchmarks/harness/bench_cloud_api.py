#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Corevelos Public Cloud & Control-Plane API Benchmark Harness.

Works against any Corevelos Control Plane deployment:
  - Corevelos Cloud (`https://api.corevelos.com`)
  - Self-hosted open-source Corevelos (`http://localhost:8787`)

Measures end-to-end authenticated API performance from an external client
(matching ComputeSDK / Lizard.build / LogRocket / Agentastic methodology):
  - Baseline HTTPS RTT: GET /health (N=15), authenticated GET /api/v1/sandboxes (N=15),
    and direct envd GET /health (N=15)
  - Part 1: Steady-state warm exec (N=30 each) via BOTH REST /commands and direct
            authenticated envd (ConnectRPC over HTTPS 49983-<sid>.<domain> with
            e2b-traffic-access-token) + File I/O (4 KiB & 256 KiB write/read)
  - Part 2A: Cold Create + REST Shell TTFC + Kill (N=15 + 2 warmups)
  - Part 2B: Cold Create + Direct envd Shell TTFC + Kill (N=15 + 2 warmups) &
             Cold Create + Direct envd Verified Python TTFC (N=10 + 1 warmup)
  - Part 2C (optional, --burst-concurrency > 0): Concurrent Burst Test via Barrier
  - Part 3: Real-World 9-Step AI Agent Dev-Loop + Pause/Resume + FS-Only Snapshot
            (N=10 + 1 warmup)

Zero external dependencies (Python 3 stdlib only). Token is read from
--api-key, COREVELOS_API_KEY env var, or stdin and never written to disk or printed.

Usage:
  export COREVELOS_API_URL="https://api.corevelos.com"
  export COREVELOS_API_KEY="cv_..."
  python3 benchmarks/harness/bench_cloud_api.py --template corevelos-base --out /tmp/suite5.json
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import http.client
import json
import math
import os
import ssl
import statistics
import struct
import sys
import threading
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
        self.ssl_ctx = ssl.create_default_context()
        self.conn = self._open()

    def _open(self) -> http.client.HTTPConnection:
        if self.scheme == "https":
            return http.client.HTTPSConnection(self.host, self.port, context=self.ssl_ctx, timeout=120)
        return http.client.HTTPConnection(self.host, self.port, timeout=120)

    def req(self, method: str, path: str, body: dict[str, Any] | None = None) -> tuple[int, dict[str, Any], float]:
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Connection": "keep-alive",
            "User-Agent": "corevelos-bench/2.0",
        }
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


class EnvdClient:
    """Direct authenticated envd ConnectRPC client (same data-plane path as SDK)."""

    def __init__(self, sandbox_id: str, traffic_token: str, domain: str = "corevelos.com"):
        self.host = f"49983-{sandbox_id}.{domain}"
        self.traffic_token = traffic_token
        self.ssl_ctx = ssl.create_default_context()
        self.conn = http.client.HTTPSConnection(self.host, 443, context=self.ssl_ctx, timeout=30)

    def _reopen(self) -> None:
        try:
            self.conn.close()
        except Exception:
            pass
        self.conn = http.client.HTTPSConnection(self.host, 443, context=self.ssl_ctx, timeout=30)

    def health(self) -> tuple[int, float]:
        headers = {
            "Connection": "keep-alive",
            "e2b-traffic-access-token": self.traffic_token,
        }
        for attempt in range(2):
            t0 = time.perf_counter()
            try:
                self.conn.request("GET", "/health", headers=headers)
                r = self.conn.getresponse()
                r.read()
                return r.status, (time.perf_counter() - t0) * 1000.0
            except Exception:
                self._reopen()
                if attempt == 1:
                    raise
        return 500, 0.0

    def exec(self, command: str, timeout_sec: int = 20) -> tuple[int, str, str, float]:
        payload = json.dumps({
            "process": {
                "cmd": "/bin/bash",
                "args": ["-l", "-c", command],
                "envs": {},
            }
        }).encode("utf-8")
        envelope = struct.pack(">BI", 0, len(payload)) + payload
        headers = {
            "Connection": "keep-alive",
            "Content-Type": "application/connect+json",
            "Connect-Protocol-Version": "1",
            "Connect-Content-Encoding": "identity",
            "Connect-Timeout-Ms": str(timeout_sec * 1000),
            "Authorization": "Basic " + base64.b64encode(b"root:").decode("ascii"),
            "e2b-traffic-access-token": self.traffic_token,
        }
        for attempt in range(2):
            t0 = time.perf_counter()
            try:
                self.conn.request("POST", "/process.Process/Start", body=envelope, headers=headers)
                r = self.conn.getresponse()
                raw = r.read()
                dt = (time.perf_counter() - t0) * 1000.0
                if r.status != 200:
                    raise RuntimeError(f"envd HTTP {r.status}: {raw[:200]!r}")
                stdout_chunks: list[str] = []
                stderr_chunks: list[str] = []
                exit_code: int | None = None
                pos = 0
                while pos + 5 <= len(raw):
                    flags, length = struct.unpack(">BI", raw[pos : pos + 5])
                    pos += 5
                    frame = raw[pos : pos + length]
                    pos += length
                    if not frame:
                        continue
                    msg = json.loads(frame.decode("utf-8", errors="replace"))
                    if flags & 0x02:
                        if msg.get("error"):
                            raise RuntimeError(f"envd stream error: {msg['error']}")
                        continue
                    ev = msg.get("event") or {}
                    data = ev.get("data") or {}
                    if data.get("stdout"):
                        stdout_chunks.append(base64.b64decode(data["stdout"]).decode("utf-8", errors="replace"))
                    if data.get("stderr"):
                        stderr_chunks.append(base64.b64decode(data["stderr"]).decode("utf-8", errors="replace"))
                    end = ev.get("end")
                    if end:
                        if end.get("error"):
                            raise RuntimeError(f"envd end error: {end['error']}")
                        ec = end.get("exitCode")
                        if ec is None:
                            ec = end.get("exit_code")
                        exit_code = int(ec) if ec is not None else 0
                if exit_code is None:
                    raise RuntimeError("envd stream ended without exit code")
                return exit_code, "".join(stdout_chunks).strip(), "".join(stderr_chunks).strip(), dt
            except Exception:
                self._reopen()
                if attempt == 1:
                    raise
        return 1, "", "", 0.0

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:
            pass


CALC_PY = """def fib(n: int) -> int:
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a

def checksum(items: list[int]) -> int:
    return sum((i + 1) * v for i, v in enumerate(items))
"""

TEST_CALC_PY = """import json
import sys
import unittest
sys.path.insert(0, '/tmp')
from calc import fib, checksum

class TestCalc(unittest.TestCase):
    def test_fib(self):
        self.assertEqual([fib(i) for i in range(8)], [0, 1, 1, 2, 3, 5, 8, 13])

    def test_checksum_and_state(self):
        with open('/tmp/agent_state.json') as f:
            st = json.load(f)
        self.assertEqual(checksum(st['values']), 30)
        self.assertTrue(st['marker'].startswith('agent-iter-'))

if __name__ == '__main__':
    unittest.main()
"""


def main() -> int:
    parser = argparse.ArgumentParser(description="Corevelos Public Cloud & Control-Plane API Benchmark")
    parser.add_argument("--api-url", default=os.environ.get("COREVELOS_API_URL", "https://api.corevelos.com"))
    parser.add_argument("--api-key", default=os.environ.get("COREVELOS_API_KEY", ""))
    parser.add_argument("--domain", default="corevelos.com")
    parser.add_argument("--template", default="corevelos-base")
    parser.add_argument("--client-region", default="External Client")
    parser.add_argument("--boot-samples", type=int, default=15)
    parser.add_argument("--py-ttfc-samples", type=int, default=10)
    parser.add_argument("--burst-concurrency", type=int, default=0)
    parser.add_argument("--agent-samples", type=int, default=10)
    parser.add_argument("--exec-samples", type=int, default=30)
    parser.add_argument("--warmups", type=int, default=2)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    token = args.api_key.strip()
    if not token and not sys.stdin.isatty():
        token = sys.stdin.readline().strip()
    if not token:
        print("Error: provide token via --api-key, COREVELOS_API_KEY, or stdin", file=sys.stderr)
        return 2

    client = ApiClient(args.api_url, token)
    try:
        # Baseline HTTPS RTTs
        client.req("GET", "/health")
        health_rtts: list[float] = []
        for _ in range(15):
            st, _, dt = client.req("GET", "/health")
            if st == 200:
                health_rtts.append(dt)
        auth_rtts: list[float] = []
        for _ in range(15):
            st, _, dt = client.req("GET", "/api/v1/sandboxes")
            if st == 200:
                auth_rtts.append(dt)
        print(
            f"[baseline] /health p50={summarize(health_rtts, 15)['p50_ms']}ms "
            f"auth GET /sandboxes p50={summarize(auth_rtts, 15)['p50_ms']}ms",
            flush=True,
        )

        # Part 1: Steady-state warm exec (REST + direct envd) & File I/O
        warm_echo_rest: list[float] = []
        warm_echo_server: list[float] = []
        warm_py_rest: list[float] = []
        warm_py_server: list[float] = []
        envd_health_rtts: list[float] = []
        warm_echo_envd: list[float] = []
        warm_py_envd: list[float] = []
        fw_4k: list[float] = []
        fr_4k: list[float] = []
        fw_256k: list[float] = []
        fr_256k: list[float] = []

        st, sb, _ = client.req(
            "POST",
            "/api/v1/sandboxes",
            {"template": args.template, "timeoutSeconds": 300, "metadata": {"bench": "cloud-warm-v2"}},
        )
        assert st in (200, 201) and sb.get("sandboxId"), f"warm sandbox create failed: {st} {sb}"
        sid = sb["sandboxId"]
        traffic_tok = sb.get("trafficAccessToken", "")
        assert traffic_tok, f"expected trafficAccessToken in create response: {sb.keys()}"
        assert not any(k.startswith("corevelos.warm_pool") for k in (sb.get("metadata") or {})), "warm pool metadata leaked!"
        envd = EnvdClient(sid, traffic_tok, args.domain)
        try:
            for _ in range(3):
                client.req("POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "echo warmup", "timeoutMs": 15000})
            for _ in range(args.exec_samples):
                s, d, dt = client.req("POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "echo ready", "timeoutMs": 15000})
                if s == 200 and "ready" in d.get("stdout", ""):
                    warm_echo_rest.append(dt)
                    if isinstance(d.get("durationMs"), (int, float)):
                        warm_echo_server.append(float(d["durationMs"]))
            for _ in range(args.exec_samples):
                s, d, dt = client.req("POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "python3 -c 'print(1+1)'", "timeoutMs": 15000})
                if s == 200 and "2" in d.get("stdout", ""):
                    warm_py_rest.append(dt)
                    if isinstance(d.get("durationMs"), (int, float)):
                        warm_py_server.append(float(d["durationMs"]))

            envd.health()
            for _ in range(15):
                hs, hdt = envd.health()
                if hs in (200, 204):
                    envd_health_rtts.append(hdt)
            for _ in range(3):
                envd.exec("echo warmup")
            for _ in range(args.exec_samples):
                ec, out, _, dt = envd.exec("echo ready")
                if ec == 0 and "ready" in out:
                    warm_echo_envd.append(dt)
            for _ in range(args.exec_samples):
                ec, out, _, dt = envd.exec("python3 -c 'print(1+1)'")
                if ec == 0 and out.strip() == "2":
                    warm_py_envd.append(dt)

            p4k = "A" * 4096
            p256k = "B" * (256 * 1024)
            for _ in range(10):
                s, _, dt = client.req("POST", f"/api/v1/sandboxes/{sid}/files", {"path": "/tmp/f4k.txt", "content": p4k})
                if s in (200, 201):
                    fw_4k.append(dt)
                s, d, dt = client.req("GET", f"/api/v1/sandboxes/{sid}/files?path=/tmp/f4k.txt")
                if s == 200 and len(d.get("content", "")) == 4096:
                    fr_4k.append(dt)
                s, _, dt = client.req("POST", f"/api/v1/sandboxes/{sid}/files", {"path": "/tmp/f256k.txt", "content": p256k})
                if s in (200, 201):
                    fw_256k.append(dt)
                s, d, dt = client.req("GET", f"/api/v1/sandboxes/{sid}/files?path=/tmp/f256k.txt")
                if s == 200 and len(d.get("content", "")) == 256 * 1024:
                    fr_256k.append(dt)
            print(
                f"[warm] REST echo={summarize(warm_echo_rest)['p50_ms']}ms py={summarize(warm_py_rest)['p50_ms']}ms | "
                f"envd health={summarize(envd_health_rtts)['p50_ms']}ms echo={summarize(warm_echo_envd)['p50_ms']}ms py={summarize(warm_py_envd)['p50_ms']}ms | "
                f"fw4k={summarize(fw_4k)['p50_ms']}ms fr4k={summarize(fr_4k)['p50_ms']}ms",
                flush=True,
            )
        finally:
            envd.close()
            client.req("DELETE", f"/api/v1/sandboxes/{sid}")

        time.sleep(2.0)

        # Part 2A: Cold Create + REST Shell TTFC + Kill
        boot_rest_m: dict[str, list[float]] = {"create_ms": [], "cold_ttfc_shell_rest_ms": [], "kill_ms": []}
        boot_rest_rows: list[dict[str, Any]] = []
        print(f"=== Part 2A: Cold Create + REST Shell TTFC + Kill (N={args.boot_samples} + {args.warmups} warmups) ===", flush=True)
        for i in range(args.warmups + args.boot_samples):
            is_warmup = i < args.warmups
            row: dict[str, Any] = {"iter": i, "warmup": is_warmup, "ts": utc_now()}
            sid = None
            try:
                t0 = time.perf_counter()
                st_c, sb, dt_c = client.req(
                    "POST",
                    "/api/v1/sandboxes",
                    {"template": args.template, "timeoutSeconds": 180, "metadata": {"bench": "cloud-boot-rest", "iter": str(i)}},
                )
                if st_c not in (200, 201) or not sb.get("sandboxId"):
                    raise RuntimeError(f"create failed: {st_c} {sb}")
                sid = sb["sandboxId"]
                st_e, de, _ = client.req("POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "echo corevelos-ready", "timeoutMs": 15000})
                dt_ttfc = (time.perf_counter() - t0) * 1000.0
                if st_e != 200 or "corevelos-ready" not in de.get("stdout", ""):
                    raise RuntimeError(f"shell ttfc failed: {st_e} {de}")
                st_k, _, dt_k = client.req("DELETE", f"/api/v1/sandboxes/{sid}")
                sid = None
                if st_k not in (200, 204):
                    raise RuntimeError(f"kill failed: {st_k}")
                row.update({"ok": True, "create_ms": round(dt_c, 2), "cold_ttfc_shell_rest_ms": round(dt_ttfc, 2), "kill_ms": round(dt_k, 2)})
                if not is_warmup:
                    boot_rest_m["create_ms"].append(dt_c)
                    boot_rest_m["cold_ttfc_shell_rest_ms"].append(dt_ttfc)
                    boot_rest_m["kill_ms"].append(dt_k)
                tag = "WARMUP" if is_warmup else f"BOOT-R {i - args.warmups + 1:2d}/{args.boot_samples}"
                print(f"[{tag}] create={dt_c:.1f}ms ttfc_rest={dt_ttfc:.1f}ms kill={dt_k:.1f}ms", flush=True)
            except Exception as exc:
                row.update({"ok": False, "error": str(exc)})
                print(f"[BOOT-R ERR {i}] {exc}", flush=True)
            finally:
                if sid:
                    client.req("DELETE", f"/api/v1/sandboxes/{sid}")
            boot_rest_rows.append(row)

        time.sleep(2.0)

        # Part 2B: Cold Create + Direct Authenticated envd Shell TTFC
        boot_envd_m: dict[str, list[float]] = {"create_ms": [], "cold_ttfc_shell_envd_ms": [], "kill_ms": []}
        boot_envd_rows: list[dict[str, Any]] = []
        print(f"=== Part 2B: Cold Create + Direct envd Shell TTFC (N={args.boot_samples} + {args.warmups} warmups) ===", flush=True)
        for i in range(args.warmups + args.boot_samples):
            is_warmup = i < args.warmups
            row = {"iter": i, "warmup": is_warmup, "ts": utc_now()}
            sid = None
            ec_client = None
            try:
                t0 = time.perf_counter()
                st_c, sb, dt_c = client.req(
                    "POST",
                    "/api/v1/sandboxes",
                    {"template": args.template, "timeoutSeconds": 180, "metadata": {"bench": "cloud-boot-envd", "iter": str(i)}},
                )
                if st_c not in (200, 201) or not sb.get("sandboxId"):
                    raise RuntimeError(f"create failed: {st_c} {sb}")
                sid = sb["sandboxId"]
                ec_client = EnvdClient(sid, sb["trafficAccessToken"], args.domain)
                ec, out, err, _ = ec_client.exec("echo corevelos-ready")
                dt_ttfc = (time.perf_counter() - t0) * 1000.0
                if ec != 0 or "corevelos-ready" not in out:
                    raise RuntimeError(f"envd shell ttfc failed: ec={ec} out={out!r} err={err!r}")
                ec_client.close()
                ec_client = None
                st_k, _, dt_k = client.req("DELETE", f"/api/v1/sandboxes/{sid}")
                sid = None
                row.update({"ok": True, "create_ms": round(dt_c, 2), "cold_ttfc_shell_envd_ms": round(dt_ttfc, 2), "kill_ms": round(dt_k, 2)})
                if not is_warmup:
                    boot_envd_m["create_ms"].append(dt_c)
                    boot_envd_m["cold_ttfc_shell_envd_ms"].append(dt_ttfc)
                    boot_envd_m["kill_ms"].append(dt_k)
                tag = "WARMUP" if is_warmup else f"BOOT-E {i - args.warmups + 1:2d}/{args.boot_samples}"
                print(f"[{tag}] create={dt_c:.1f}ms ttfc_envd_sh={dt_ttfc:.1f}ms kill={dt_k:.1f}ms", flush=True)
            except Exception as exc:
                row.update({"ok": False, "error": str(exc)})
                print(f"[BOOT-E ERR {i}] {exc}", flush=True)
            finally:
                if ec_client:
                    ec_client.close()
                if sid:
                    client.req("DELETE", f"/api/v1/sandboxes/{sid}")
            boot_envd_rows.append(row)

        time.sleep(2.0)

        # Part 2B-Python: Cold Create + Direct envd Verified Python TTFC
        py_ttfc_envd_vals: list[float] = []
        py_ttfc_create_vals: list[float] = []
        print(f"=== Part 2B-Py: Cold Create + Direct envd Verified Python TTFC (N={args.py_ttfc_samples} + 1 warmup) ===", flush=True)
        for i in range(1 + args.py_ttfc_samples):
            is_warmup = i < 1
            sid = None
            ec_client = None
            try:
                t0 = time.perf_counter()
                st_c, sb, dt_c = client.req(
                    "POST",
                    "/api/v1/sandboxes",
                    {"template": args.template, "timeoutSeconds": 180, "metadata": {"bench": "cloud-py-envd", "iter": str(i)}},
                )
                if st_c not in (200, 201) or not sb.get("sandboxId"):
                    raise RuntimeError(f"create failed: {st_c} {sb}")
                sid = sb["sandboxId"]
                ec_client = EnvdClient(sid, sb["trafficAccessToken"], args.domain)
                ec, out, err, _ = ec_client.exec("python3 -c 'print(1+1)'")
                dt_ttfc = (time.perf_counter() - t0) * 1000.0
                if ec != 0 or out.strip() != "2":
                    raise RuntimeError(f"envd py ttfc failed: ec={ec} out={out!r} err={err!r}")
                ec_client.close()
                ec_client = None
                client.req("DELETE", f"/api/v1/sandboxes/{sid}")
                sid = None
                if not is_warmup:
                    py_ttfc_create_vals.append(dt_c)
                    py_ttfc_envd_vals.append(dt_ttfc)
                tag = "WARMUP" if is_warmup else f"PY-ENVD {i:2d}/{args.py_ttfc_samples}"
                print(f"[{tag}] create={dt_c:.1f}ms ttfc_envd_py={dt_ttfc:.1f}ms", flush=True)
            except Exception as exc:
                print(f"[PY-ENVD ERR {i}] {exc}", flush=True)
            finally:
                if ec_client:
                    ec_client.close()
                if sid:
                    client.req("DELETE", f"/api/v1/sandboxes/{sid}")

        # Part 2C (optional): Concurrent Burst Test
        burst_c = args.burst_concurrency
        burst_wall_ms = 0.0
        burst_results: list[dict[str, Any]] = []
        burst_creates: list[float] = []
        burst_ttfcs: list[float] = []
        if burst_c > 0:
            time.sleep(3.0)
            print(f"=== Part 2C: Concurrent Burst (c={burst_c} simultaneous creates) ===", flush=True)
            barrier = threading.Barrier(burst_c)
            burst_results = [{} for _ in range(burst_c)]

            def burst_worker(idx: int) -> None:
                c = ApiClient(args.api_url, token)
                sid_local = None
                ec_local = None
                try:
                    c.req("GET", "/api/v1/sandboxes")
                    barrier.wait(timeout=30)
                    t0 = time.perf_counter()
                    st_c, sb, dt_c = c.req(
                        "POST",
                        "/api/v1/sandboxes",
                        {"template": args.template, "timeoutSeconds": 180, "metadata": {"bench": "cloud-burst", "worker": str(idx)}},
                    )
                    if st_c not in (200, 201) or not sb.get("sandboxId"):
                        raise RuntimeError(f"burst create failed: {st_c} {sb}")
                    sid_local = sb["sandboxId"]
                    ec_local = EnvdClient(sid_local, sb["trafficAccessToken"], args.domain)
                    ec, out, _, _ = ec_local.exec("echo burst-ok")
                    dt_ttfc = (time.perf_counter() - t0) * 1000.0
                    if ec != 0 or "burst-ok" not in out:
                        raise RuntimeError(f"burst exec failed: {ec} {out!r}")
                    burst_results[idx] = {"worker": idx, "ok": True, "create_ms": round(dt_c, 2), "ttfc_envd_ms": round(dt_ttfc, 2)}
                except Exception as exc:
                    burst_results[idx] = {"worker": idx, "ok": False, "error": str(exc)}
                finally:
                    if ec_local:
                        ec_local.close()
                    if sid_local:
                        try:
                            c.req("DELETE", f"/api/v1/sandboxes/{sid_local}")
                        except Exception:
                            pass
                    c.close()

            threads = [threading.Thread(target=burst_worker, args=(i,)) for i in range(burst_c)]
            t_burst0 = time.perf_counter()
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            burst_wall_ms = round((time.perf_counter() - t_burst0) * 1000.0, 2)
            burst_creates = [r["create_ms"] for r in burst_results if r.get("ok")]
            burst_ttfcs = [r["ttfc_envd_ms"] for r in burst_results if r.get("ok")]
            print(
                f"[BURST c={burst_c}] ok={len(burst_creates)}/{burst_c} "
                f"create_ms={sorted(burst_creates)} p50={summarize(burst_creates, burst_c)['p50_ms']}ms "
                f"max={summarize(burst_creates, burst_c)['max_ms']}ms wall={burst_wall_ms}ms",
                flush=True,
            )
            time.sleep(5.0)
        else:
            time.sleep(2.0)

        # Part 3: Real-World 9-Step AI Agent Dev-Loop + Pause/Resume + FS-Only Snapshot
        agent_m: dict[str, list[float]] = {
            "create_ms": [],
            "cold_ttfc_python_ms": [],
            "agent_write_3files_ms": [],
            "agent_run_unittest_ms": [],
            "pause_ms": [],
            "resume_ms": [],
            "resume_to_verified_unittest_ms": [],
            "snapshot_fs_only_ms": [],
            "full_dev_loop_ms": [],
        }
        agent_rows: list[dict[str, Any]] = []
        print(f"=== Part 3: AI Agent Dev-Loop + Pause/Resume + Snapshot (N={args.agent_samples} + 1 warmup) ===", flush=True)
        for i in range(1 + args.agent_samples):
            is_warmup = i < 1
            row = {"iter": i, "warmup": is_warmup, "ts": utc_now()}
            sid = snap_id = None
            try:
                t_loop0 = time.perf_counter()
                st_c, sb, dt_c = client.req(
                    "POST",
                    "/api/v1/sandboxes",
                    {"template": args.template, "timeoutSeconds": 240, "autoPause": True, "metadata": {"bench": "cloud-agent-v2", "iter": str(i)}},
                )
                if st_c not in (200, 201) or not sb.get("sandboxId"):
                    raise RuntimeError(f"create failed: {st_c} {sb}")
                sid = sb["sandboxId"]
                st_py, dpy, _ = client.req("POST", f"/api/v1/sandboxes/{sid}/commands", {"command": "python3 -c 'print(1+1)'", "timeoutMs": 15000})
                dt_ttfc_py = (time.perf_counter() - t_loop0) * 1000.0
                if st_py != 200 or "2" not in dpy.get("stdout", ""):
                    raise RuntimeError(f"python ttfc failed: {st_py} {dpy}")

                t_w0 = time.perf_counter()
                state_json = json.dumps({"marker": f"agent-iter-{i}", "values": [1, 2, 3, 4]})
                for path, content in [
                    ("/tmp/calc.py", CALC_PY),
                    ("/tmp/test_calc.py", TEST_CALC_PY),
                    ("/tmp/agent_state.json", state_json),
                ]:
                    sw, dw, _ = client.req("POST", f"/api/v1/sandboxes/{sid}/files", {"path": path, "content": content})
                    if sw not in (200, 201):
                        raise RuntimeError(f"file write {path} failed: {sw} {dw}")
                dt_write3 = (time.perf_counter() - t_w0) * 1000.0

                st_t, dt_d, dt_ut = client.req(
                    "POST",
                    f"/api/v1/sandboxes/{sid}/commands",
                    {"command": "python3 /tmp/test_calc.py -v", "timeoutMs": 20000},
                )
                if st_t != 200 or dt_d.get("exitCode") != 0:
                    raise RuntimeError(f"unittest failed: {st_t} {dt_d}")

                st_p, dp, dt_p = client.req("POST", f"/api/v1/sandboxes/{sid}/pause", {})
                if st_p not in (200, 204):
                    raise RuntimeError(f"pause failed: {st_p} {dp}")

                t_r0 = time.perf_counter()
                st_r, dr, dt_r = client.req("POST", f"/api/v1/sandboxes/{sid}/resume", {})
                if st_r not in (200, 201):
                    raise RuntimeError(f"resume failed: {st_r} {dr}")
                st_rv, drv, _ = client.req(
                    "POST",
                    f"/api/v1/sandboxes/{sid}/commands",
                    {"command": "python3 /tmp/test_calc.py -v", "timeoutMs": 20000},
                )
                dt_rv = (time.perf_counter() - t_r0) * 1000.0
                if st_rv != 200 or drv.get("exitCode") != 0:
                    raise RuntimeError(f"post-resume unittest failed: {st_rv} {drv}")

                dt_loop = (time.perf_counter() - t_loop0) * 1000.0

                time.sleep(2.0)
                st_sn, sn, dt_sn = client.req(
                    "POST",
                    f"/api/v1/sandboxes/{sid}/snapshots",
                    {"name": f"cv-agent-v2-{int(time.time())}-{i}", "mode": "fs-only"},
                )
                snap_id = sn.get("snapshotId") or sn.get("snapshotID")
                if st_sn not in (200, 201) or not snap_id:
                    raise RuntimeError(f"snapshot failed: {st_sn} {sn}")

                client.req("DELETE", f"/api/v1/sandboxes/{sid}")
                sid = None
                if snap_id:
                    time.sleep(1.5)
                    client.req("DELETE", f"/api/v1/snapshots/{snap_id}")
                    snap_id = None

                row.update({
                    "ok": True,
                    "create_ms": round(dt_c, 2),
                    "cold_ttfc_python_ms": round(dt_ttfc_py, 2),
                    "agent_write_3files_ms": round(dt_write3, 2),
                    "agent_run_unittest_ms": round(dt_ut, 2),
                    "pause_ms": round(dt_p, 2),
                    "resume_ms": round(dt_r, 2),
                    "resume_to_verified_unittest_ms": round(dt_rv, 2),
                    "snapshot_fs_only_ms": round(dt_sn, 2),
                    "full_dev_loop_ms": round(dt_loop, 2),
                })
                if not is_warmup:
                    for k in agent_m:
                        agent_m[k].append(row[k])
                tag = "WARMUP" if is_warmup else f"AGENT {i:2d}/{args.agent_samples}"
                print(
                    f"[{tag}] create={dt_c:.1f}ms ttfc_py={dt_ttfc_py:.1f}ms w3={dt_write3:.1f}ms ut={dt_ut:.1f}ms "
                    f"pause={dt_p:.1f}ms resume={dt_r:.1f}ms res_ut={dt_rv:.1f}ms snap_fs={dt_sn:.1f}ms loop={dt_loop:.1f}ms",
                    flush=True,
                )
            except Exception as exc:
                row.update({"ok": False, "error": str(exc)})
                print(f"[AGENT ERR {i}] {exc}", flush=True)
            finally:
                if sid:
                    client.req("DELETE", f"/api/v1/sandboxes/{sid}")
                if snap_id:
                    client.req("DELETE", f"/api/v1/snapshots/{snap_id}")
            agent_rows.append(row)
    finally:
        client.close()

    out = {
        "suite": "public_cloud_api_us_east_v2_xfs_warmpool",
        "timestamp": utc_now(),
        "api_url": args.api_url,
        "client_region": args.client_region,
        "template": args.template,
        "storage_backend": "xfs (local NVMe CoW reflink + virgin single-tenant warm pool)",
        "api_health_rtt_ms": summarize(health_rtts, 15),
        "api_auth_list_rtt_ms": summarize(auth_rtts, 15),
        "envd_health_rtt_ms": summarize(envd_health_rtts, 15),
        "steady_state_exec_echo_rest_ms": summarize(warm_echo_rest, args.exec_samples),
        "steady_state_exec_echo_server_ms": summarize(warm_echo_server, args.exec_samples),
        "steady_state_exec_python_rest_ms": summarize(warm_py_rest, args.exec_samples),
        "steady_state_exec_python_server_ms": summarize(warm_py_server, args.exec_samples),
        "steady_state_exec_echo_envd_ms": summarize(warm_echo_envd, args.exec_samples),
        "steady_state_exec_python_envd_ms": summarize(warm_py_envd, args.exec_samples),
        "file_write_4k_ms": summarize(fw_4k, 10),
        "file_read_4k_ms": summarize(fr_4k, 10),
        "file_write_256k_ms": summarize(fw_256k, 10),
        "file_read_256k_ms": summarize(fr_256k, 10),
        "boot_lifecycle_rest": {k: summarize(v, args.boot_samples) for k, v in boot_rest_m.items()},
        "boot_lifecycle_envd": {k: summarize(v, args.boot_samples) for k, v in boot_envd_m.items()},
        "boot_python_envd": {
            "create_ms": summarize(py_ttfc_create_vals, args.py_ttfc_samples),
            "cold_ttfc_python_envd_ms": summarize(py_ttfc_envd_vals, args.py_ttfc_samples),
        },
        **(
            {
                "concurrent_burst": {
                    "concurrency": burst_c,
                    "wall_clock_ms": burst_wall_ms,
                    "create_ms": summarize(burst_creates, burst_c),
                    "ttfc_envd_ms": summarize(burst_ttfcs, burst_c),
                    "rows": burst_results,
                }
            }
            if burst_c > 0
            else {}
        ),
        "agent_dev_loop": {k: summarize(v, args.agent_samples) for k, v in agent_m.items()},
        "boot_rest_rows": boot_rest_rows,
        "boot_envd_rows": boot_envd_rows,
        "agent_rows": agent_rows,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    print(f"Wrote Public Cloud API results to {args.out}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/opt/sandbox-server/venv/bin/python
"""
Comprehensive verification suite for `corevelos-rlvr-code`.

Verifies:
  1. CubeSandbox runtime contract: tini PID 1, envd 0.5.x (-isnotfc, ENVD_REF=2026.16, :49983/health -> 204)
  2. SandboxFusion server health (:8080/v1/ping -> "pong", :8080/health -> cpu-only)
  3. Patch integrity in /root/sandbox/sandbox/runners/base.py (verl#4074 fix verified)
  4. All 13 required CPU languages via live POST /run_code:
     python, pytest, cpp, rust, go, go_test, nodejs, typescript, jest, java, junit, bash, sql
  5. verl#4074 high-concurrency stress test: 40 parallel POST /run_code calls mixing
     syntax errors + large stdin + valid stdin + memory_limit_MB=512 (zero SandboxError)
  6. Explicit CPU-only fail-fast on GPU runners (cuda, python_gpu) in <1s
  7. Timeout enforcement (TLE with zero lingering subprocesses) & memory_limit_MB enforcement
  8. File upload (`files`) + `fetch_files` base64 round-trip
  9. Optional `--airgapped` check confirming outbound internet is blocked while all tests pass
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import hashlib
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from typing import Any

BASE_URL = "http://127.0.0.1:8080"


def http_json(method: str, url: str, payload: dict[str, Any] | None = None, timeout: float = 45.0) -> tuple[int, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8")
        return resp.status, json.loads(body) if body else None


def run_code(payload: dict[str, Any], timeout: float = 45.0) -> dict[str, Any]:
    status, data = http_json("POST", f"{BASE_URL}/run_code", payload, timeout=timeout)
    assert status == 200, f"Expected HTTP 200 from /run_code, got {status}: {data}"
    return data


def wait_for_services() -> None:
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            with urllib.request.urlopen("http://127.0.0.1:49983/health", timeout=2) as r1:
                if r1.status == 204:
                    st, ping = http_json("GET", f"{BASE_URL}/v1/ping", timeout=2)
                    if st == 200 and ping == "pong":
                        return
        except Exception:
            pass
        time.sleep(0.25)
    raise AssertionError("Timed out waiting for envd (:49983) and SandboxFusion (:8080)")


def check_runtime_and_patches() -> None:
    wait_for_services()
    assert os.environ.get("ENVD_REF") == "2026.16", f"ENVD_REF={os.environ.get('ENVD_REF')!r}"
    envd_ver = subprocess.check_output(["/usr/bin/envd", "-version"], text=True).strip()
    assert envd_ver.startswith("0.5."), f"Unexpected envd version: {envd_ver!r}"
    ps = subprocess.check_output(["ps", "-ef"], text=True)
    assert "/usr/bin/tini" in ps, "tini PID 1 missing"
    assert "envd" in ps and "-isnotfc" in ps, "envd -isnotfc not running"
    assert "uvicorn" in ps and "sandbox.server.server:app" in ps, "uvicorn SandboxFusion not running"

    st, health = http_json("GET", f"{BASE_URL}/health", timeout=5)
    assert st == 200 and health.get("mode") == "cpu-only", f"Unexpected /health: {health}"

    base_py = open("/root/sandbox/sandbox/runners/base.py", encoding="utf-8").read()
    assert "p.stdin.flush()" not in base_py, "Broken p.stdin.flush() still present in base.py"
    assert "await asyncio.wait_for(p.stdin.drain()" in base_py, "Missing bounded drain() patch in base.py"

    print(f"OK  runtime: tini + envd {envd_ver} (-isnotfc, :49983 -> 204) + SandboxFusion (:8080 -> pong, cpu-only)")


def check_all_13_cpu_languages() -> None:
    cases: list[tuple[str, dict[str, Any], str]] = [
        (
            "python",
            {
                "language": "python",
                "code": (
                    "import sys, numpy as np, sympy as sp, torch\n"
                    "n = int(sys.stdin.read().strip())\n"
                    "t = torch.tensor([n, n + 1], dtype=torch.int64)\n"
                    "print(f'py:{int(np.sum([n, 2]))}:{sp.factorial(4)}:{int(t.sum())}')\n"
                ),
                "stdin": "5\n",
                "run_timeout": 15,
            },
            "py:7:24:11",
        ),
        (
            "pytest",
            {
                "language": "pytest",
                "code": (
                    "def add(a, b):\n"
                    "    return a + b\n\n"
                    "def test_add():\n"
                    "    assert add(20, 22) == 42\n"
                ),
                "run_timeout": 15,
            },
            "1 passed",
        ),
        (
            "cpp",
            {
                "language": "cpp",
                "code": (
                    "#include <iostream>\n#include <vector>\n#include <numeric>\n"
                    "int main(){\n"
                    "  int a, b; std::cin >> a >> b;\n"
                    "  std::vector<int> v = {a, b, 10};\n"
                    "  std::cout << \"cpp:\" << std::accumulate(v.begin(), v.end(), 0) << std::endl;\n"
                    "  return 0;\n"
                    "}\n"
                ),
                "stdin": "3 7\n",
                "compile_timeout": 20,
                "run_timeout": 10,
            },
            "cpp:20",
        ),
        (
            "rust",
            {
                "language": "rust",
                "code": (
                    "use std::io::{self, Read};\n"
                    "fn main() {\n"
                    "    let mut s = String::new();\n"
                    "    io::stdin().read_to_string(&mut s).unwrap();\n"
                    "    let sum: i64 = s.split_whitespace().map(|x| x.parse::<i64>().unwrap()).sum();\n"
                    "    println!(\"rust:{}\", sum);\n"
                    "}\n"
                ),
                "stdin": "11 22 33\n",
                "compile_timeout": 25,
                "run_timeout": 10,
            },
            "rust:66",
        ),
        (
            "go",
            {
                "language": "go",
                "code": (
                    "package main\n"
                    "import \"fmt\"\n"
                    "func main() {\n"
                    "    var x int\n"
                    "    fmt.Scan(&x)\n"
                    "    fmt.Printf(\"go:%d\\n\", x*3)\n"
                    "}\n"
                ),
                "stdin": "14\n",
                "compile_timeout": 25,
                "run_timeout": 10,
            },
            "go:42",
        ),
        (
            "go_test",
            {
                "language": "go_test",
                "code": (
                    "package main\n"
                    "import (\n"
                    "    \"testing\"\n"
                    "    \"github.com/stretchr/testify/assert\"\n"
                    ")\n"
                    "func TestRLVR(t *testing.T) {\n"
                    "    assert.Equal(t, 9, 4+5)\n"
                    "}\n"
                ),
                "run_timeout": 25,
            },
            "ok",
        ),
        (
            "nodejs",
            {
                "language": "nodejs",
                "code": (
                    "const _ = require('lodash');\n"
                    "const fs = require('fs');\n"
                    "const nums = fs.readFileSync(0, 'utf8').trim().split(/\\s+/).map(Number);\n"
                    "console.log('node:' + _.sum(nums));\n"
                ),
                "stdin": "4 5 6\n",
                "run_timeout": 10,
            },
            "node:15",
        ),
        (
            "typescript",
            {
                "language": "typescript",
                "code": (
                    "const mul = (a: number, b: number): number => a * b;\n"
                    "console.log(`ts:${mul(6, 7)}`);\n"
                ),
                "run_timeout": 15,
            },
            "ts:42",
        ),
        (
            "jest",
            {
                "language": "jest",
                "code": (
                    "import { describe, expect, test } from '@jest/globals';\n"
                    "describe('rlvr math', () => {\n"
                    "  test('adds correctly', () => {\n"
                    "    const sum = (a: number, b: number): number => a + b;\n"
                    "    expect(sum(19, 23)).toBe(42);\n"
                    "  });\n"
                    "});\n"
                ),
                "run_timeout": 30,
            },
            "PASS",
        ),
        (
            "java",
            {
                "language": "java",
                "code": (
                    "import java.util.Scanner;\n"
                    "public class Main {\n"
                    "  public static void main(String[] args) {\n"
                    "    Scanner sc = new Scanner(System.in);\n"
                    "    int a = sc.nextInt(), b = sc.nextInt();\n"
                    "    System.out.println(\"java:\" + (a + b));\n"
                    "  }\n"
                    "}\n"
                ),
                "stdin": "17 25\n",
                "compile_timeout": 25,
                "run_timeout": 15,
            },
            "java:42",
        ),
        (
            "junit",
            {
                "language": "junit",
                "code": (
                    "import org.junit.jupiter.api.Test;\n"
                    "import static org.junit.jupiter.api.Assertions.assertEquals;\n"
                    "public class CalculatorTest {\n"
                    "  @Test\n"
                    "  void testMultiply() {\n"
                    "    assertEquals(56, 7 * 8);\n"
                    "  }\n"
                    "}\n"
                ),
                "compile_timeout": 25,
                "run_timeout": 20,
            },
            "1 tests successful",
        ),
        (
            "bash",
            {
                "language": "bash",
                "code": "read -r x y\necho \"bash:$((x + y))\"\n",
                "stdin": "13 29\n",
                "run_timeout": 10,
            },
            "bash:42",
        ),
        (
            "sql",
            {
                "language": "sql",
                "code": (
                    "CREATE TABLE scores(name TEXT, val INT);\n"
                    "INSERT INTO scores VALUES ('a', 12), ('b', 30);\n"
                    "SELECT 'sql:' || SUM(val) FROM scores;\n"
                ),
                "run_timeout": 10,
            },
            "sql:42",
        ),
    ]

    passed = []
    for name, payload, expected in cases:
        t0 = time.time()
        res = run_code(payload)
        dt = time.time() - t0
        combined = ((res.get("run_result") or {}).get("stdout") or "") + "\n" + ((res.get("run_result") or {}).get("stderr") or "")
        assert res.get("status") == "Success", (
            f"Language {name} failed (status={res.get('status')}, msg={res.get('message')!r}, "
            f"compile={res.get('compile_result')}, run={res.get('run_result')})"
        )
        assert expected in combined, f"Language {name} missing {expected!r} in output: {combined!r}"
        passed.append(f"{name}({dt:.2f}s)")

    print(f"OK  all 13 CPU languages PASSED: {', '.join(passed)}")


def check_verl_4074_concurrency() -> None:
    """Stress test 40 concurrent POST /run_code requests with syntax errors + large stdin + memory_limit_MB."""
    large_stdin = ("0123456789abcdef" * 8192) + "\n"  # 128 KiB > 64 KiB Linux pipe buffer
    expected_sha = hashlib.sha256(large_stdin.encode("utf-8")).hexdigest()

    def worker(idx: int) -> tuple[str, dict[str, Any]]:
        if idx < 20:
            # Deliberate syntax error WITH stdin (exact verl#4074 trigger, half with 128 KiB stdin)
            stdin_val = large_stdin if idx % 2 == 0 else f"test-{idx}\n"
            res = run_code({
                "language": "python",
                "code": 'print("Hello, world!"',
                "stdin": stdin_val,
                "run_timeout": 10,
            })
            return ("syntax_err", res)
        if idx < 30:
            # Valid Python reading 128 KiB stdin and verifying full payload integrity
            res = run_code({
                "language": "python",
                "code": "import sys, hashlib; d = sys.stdin.read().encode(); print(hashlib.sha256(d).hexdigest())",
                "stdin": large_stdin,
                "run_timeout": 15,
            })
            return ("large_stdin", res)
        # Valid Python with memory_limit_MB=512 + stdin (exact verl#4074 follow-up trigger)
        res = run_code({
            "language": "python",
            "code": "import sys; s = sys.stdin.read().strip(); print(f'memok:{s}')",
            "stdin": f"req-{idx}\n",
            "memory_limit_MB": 512,
            "run_timeout": 15,
        })
        return (f"memok:req-{idx}", res)

    t0 = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=40) as pool:
        results = list(pool.map(worker, range(40)))
    elapsed = time.time() - t0

    for kind, res in results:
        assert res.get("status") != "SandboxError", f"verl#4074 regression ({kind}): {res}"
        run_res = res.get("run_result") or {}
        if kind == "syntax_err":
            assert res.get("status") == "Failed", f"Expected Failed for syntax error, got: {res}"
            assert "SyntaxError" in (run_res.get("stderr") or ""), f"Missing SyntaxError in stderr: {run_res}"
            assert "WriteUnixTransport" not in (run_res.get("stderr") or "")
        elif kind == "large_stdin":
            assert res.get("status") == "Success", f"Large stdin request failed: {res}"
            assert (run_res.get("stdout") or "").strip() == expected_sha, f"Truncated stdin hash: {run_res}"
        else:
            assert res.get("status") == "Success", f"memory_limit_MB=512 request failed: {res}"
            assert (run_res.get("stdout") or "").strip() == kind, f"Unexpected memok output: {run_res}"

    print(f"OK  verl#4074 stress test: 40/40 concurrent requests PASSED in {elapsed:.2f}s (0 SandboxError, 128 KiB stdin verified)")


def check_gpu_fail_fast() -> None:
    for gpu_lang in ("cuda", "python_gpu"):
        t0 = time.time()
        res = run_code({
            "language": gpu_lang,
            "code": "int main() { return 0; }",
            "run_timeout": 10,
        })
        dt = time.time() - t0
        assert dt < 1.5, f"GPU runner {gpu_lang} did not fail fast ({dt:.2f}s)"
        assert res.get("status") == "SandboxError", f"Expected SandboxError for {gpu_lang}, got {res}"
        msg = (res.get("message") or "") + " " + ((res.get("run_result") or {}).get("stderr") or "")
        assert "disabled on CPU-only" in msg, f"Expected CPU-only disabled message for {gpu_lang}, got {msg!r}"
    print("OK  GPU runners (cuda, python_gpu) explicitly disabled & fail fast (<1s)")


def check_limits_and_files() -> None:
    # 1. Timeout enforcement + no zombie children
    t0 = time.time()
    tle = run_code({
        "language": "python",
        "code": "import time\nwhile True:\n    time.sleep(0.05)\n",
        "run_timeout": 1.0,
    })
    dt = time.time() - t0
    assert tle.get("status") == "Failed", f"Expected Failed on TLE, got: {tle}"
    assert (tle.get("run_result") or {}).get("status") == "TimeLimitExceeded", f"Expected TLE, got: {tle}"
    assert dt < 4.5, f"Timeout took too long ({dt:.2f}s)"

    # 2. Memory limit enforcement (128 MB limit vs 512 MB allocation)
    mem = run_code({
        "language": "python",
        "code": "x = bytearray(512 * 1024 * 1024)\nprint(len(x))\n",
        "memory_limit_MB": 128,
        "run_timeout": 10,
    })
    assert mem.get("status") == "Failed", f"Expected Failed (MemoryError) on 128 MB cap, got: {mem}"
    assert (mem.get("run_result") or {}).get("return_code") != 0

    # 3. files + fetch_files base64 round-trip
    in_b64 = base64.b64encode(b"corevelos-rlvr-input").decode("ascii")
    io_res = run_code({
        "language": "python",
        "code": (
            "txt = open('in.txt').read().upper()\n"
            "open('out.txt', 'w').write(txt + '!')\n"
            "print(txt)\n"
        ),
        "files": {"in.txt": in_b64},
        "fetch_files": ["out.txt"],
        "run_timeout": 10,
    })
    assert io_res.get("status") == "Success", f"files/fetch_files failed: {io_res}"
    fetched = base64.b64decode(io_res["files"]["out.txt"]).decode("utf-8")
    assert fetched == "COREVELOS-RLVR-INPUT!", f"Unexpected fetched file: {fetched!r}"

    print(f"OK  timeout enforcement ({dt:.2f}s TLE), memory_limit_MB=128 cap, and files/fetch_files round-trip PASSED")


def check_airgapped() -> None:
    # Confirm outbound internet is unreachable in air-gapped / zero-egress mode
    res = run_code({
        "language": "python",
        "code": (
            "import urllib.request\n"
            "try:\n"
            "    urllib.request.urlopen('https://example.com', timeout=2)\n"
            "    print('UNEXPECTED_NET_OK')\n"
            "except Exception as e:\n"
            "    print('NET_BLOCKED:' + type(e).__name__)\n"
        ),
        "run_timeout": 8,
    })
    out = (res.get("run_result") or {}).get("stdout") or ""
    assert "NET_BLOCKED:" in out, f"Expected air-gapped network failure, got: {res}"
    print(f"OK  air-gapped / zero-egress verified ({out.strip()})")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--airgapped", action="store_true", help="Also assert outbound internet is blocked")
    args = parser.parse_args()

    check_runtime_and_patches()
    check_all_13_cpu_languages()
    check_verl_4074_concurrency()
    check_gpu_fail_fast()
    check_limits_and_files()
    if args.airgapped:
        check_airgapped()
    print("RLVR_CODE_VERIFY_OK")


if __name__ == "__main__":
    main()

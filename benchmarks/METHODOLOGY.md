# Benchmarking Methodology & Ethical Standards

This document defines the exact measurement boundaries, statistical formulas, warmup policies, and ethical disclosure standards used across all Corevelos benchmarks.

---

## 1. Ethical Benchmarking Principles

Every published Corevelos benchmark adheres to six strict rules:

1. **Zero Warm Pools Disguised as Cold Starts:** Every cold-start iteration creates a brand-new KVM MicroVM with a unique sandbox ID and tears it down completely. No pre-booted idle VM pool is maintained ahead of requests.
2. **Real Guest Execution Proof (`TTFC`):** In addition to reporting VM creation latency (`POST /sandboxes`), we always report **Time-to-First-Command (`TTFC`)** — stopping the clock only after an actual command (`echo corevelos-ready`) executes inside the guest MicroVM and returns output over the network.
3. **Full Statistical Distributions:** We never report only `min` or averages. Every suite reports `min`, `p50` (median), `p90`, `p95`, `p99`, `max`, `mean`, `stddev`, sample count `N`, and `success_rate`.
4. **Unedited Raw Artifacts:** Every individual sample timestamp, latency, and error (including warmups and any failed attempts) is committed verbatim in [`results/raw/`](./results/raw/). All charts are generated programmatically from [`results/processed/summary.json`](./results/processed/summary.json).
5. **Explicit Isolation Boundaries:** Hardware-isolated KVM MicroVMs (dedicated per-sandbox Linux kernel + eBPF virtual switch) are never conflated with shared-kernel containers or user-space syscall interceptors without calling out the architectural trade-offs explicitly.
6. **Transparent Storage & Network Disclosure:** Both local NVMe copy-on-write (`xfs` / `CubeCoW`) and cross-cloud distributed tiered storage (`cubestor`) are measured and reported separately, alongside the exact `14.1 ms` cross-cloud WireGuard RTT between control plane and compute node.

---

## 2. Clock Start & Stop Definitions

All timings use monotonic high-resolution clocks (`time.perf_counter()` in Python 3; Go `time.Since` inside `Cubelet` telemetry):

| Metric | Clock Start (`t0`) | Clock Stop (`t1`) | Transport / Path |
| :--- | :--- | :--- | :--- |
| **Node-Side KVM Start (`sandbox-start`)** | `Cubelet` begins creating & booting the KVM MicroVM via `containerd-shim-cube-rs` | KVM VMM + guest kernel boot acknowledged on compute node | Compute node internal (`Cubelet-stat.log`) |
| **Cold VM Boot (`cold_boot_api_ms`)** | Immediately before client sends `POST /sandboxes` | HTTP `201 Created` body parsed with `sandboxID` | Runtime API (`CubeAPI` → `CubeMaster` → WireGuard → `Cubelet`) |
| **Time-to-Ready (`cold_time_to_ready_ms`)** | Immediately before `POST /sandboxes` | First `200`/`204` response from guest `envd` `/health` (`5 ms` poll interval) | `CubeAPI` + TLS `CubeProxy` → guest `envd` |
| **Time-to-First-Command (`TTFC`)** | Immediately before `POST /sandboxes` | Guest `/bin/sh -c "echo corevelos-ready"` completes via ConnectRPC `/process.Process/Start` | Full create + readiness + command execution |
| **Warm Exec (`echo` / `python3`)** | Immediately before `POST /process.Process/Start` (or `/api/v1/sandboxes/:id/commands`) | Full response stream received and verified | Keep-alive HTTPS connection |
| **Live Pause (`pause_ms`)** | Immediately before `POST /sandboxes/:id/pause` | HTTP `200`/`204` returned with guest memory + disk frozen | Runtime API / Cloud API |
| **Live Resume (`resume_api_ms`)** | Immediately before `POST /sandboxes/:id/resume` | HTTP `200`/`201` returned with MicroVM resumed | Runtime API / Cloud API |
| **Resume → Verified Exec** | Immediately before `POST /sandboxes/:id/resume` | Guest executes `grep -q warm-ok /tmp/state.txt` proving state persistence across pause/resume | End-to-end stateful recovery |
| **Live Snapshot / Rollback / Boot-from-Snapshot** | Immediately before respective REST API request | HTTP `200`/`201` returned (`boot_from_snapshot` spawns a new VM from the live snapshot ID) | `CubeCoW` XFS reflink / `cubestor` |
| **Burst Throughput (`VMs/s`)** | Immediately before `ThreadPoolExecutor` dispatches `c` parallel creates | Last worker in the batch receives `201 Created` (`succeeded / wall_seconds`) | Parallel HTTP connections |
| **Single-Node Density RAM Overhead** | `/proc/meminfo` `MemTotal - MemAvailable` at `0` VMs (baseline) | Same reading after each batch + `2.0 s` kernel settle, divided by `live_vms` | Direct host `/proc/meminfo` |

---

## 3. Statistical Formulas & Warmup Policy

- **Percentiles (`p50`, `p90`, `p95`, `p99`):** Linear interpolation on sorted valid samples (`k = (n - 1) * (p / 100)`, matching NumPy's default `linear` method and `R-7` quantile definition).
- **Warmup Policy:**
  - **Suite 1 (Lifecycle):** 3 warmup iterations (`2 vCPU / 512 MiB`) and 2 warmup iterations (`2 vCPU / 2048 MiB`) populate OS page cache for the read-only template image prior to recording `N=30` / `N=10` measured samples. Warmup rows are preserved in the raw JSON with `"warmup": true` and excluded from summary statistics.
  - **Suite 2 (Burst Concurrency):** A single 2-VM warmup batch precedes 3 measured rounds per concurrency tier (`c = 1, 5, 10, 20, 40`), with a `2.0 s` inter-round cooldown after bulk teardown.
  - **Suite 3 (Density):** Zero warmups — starts from idle baseline (`0` benchmark VMs) and scales monotonically `0 → 10 → 25 → 50 → 75 → 100 → 125 → 150` with an automatic `4 GiB` host free-memory safety guard.
  - **Suite 4 (Guest vs. Host):** Identical code and iteration counts (`5` rounds for CPU/syscall/memory, `3` rounds for process spawn/filesystem/disk). Memory copy performs one unmeasured allocation-touch warmup pass on both host and guest (standard STREAM practice) so demand-paged zero pages do not distort steady-state memory bandwidth.
  - **Suite 5 (Cloud API & Managed PostgreSQL 17):** Keep-alive HTTPS session warmed with one `GET /health` before recording all samples.

---

## 4. Notable Findings & Anomalies Disclosed

Every anomaly observed during benchmark execution is documented transparently rather than silently discarded:

1. **Suite 1A Warmup Iter 0:** The very first warmup iteration (`iter=0`, `"warmup": true`) encountered an HTTP `500` on `boot_from_snapshot` immediately after template distribution; all subsequent warmups and all `30/30` measured samples (`100.0%`) succeeded with zero errors.
2. **Suite 2 (`2 vCPU` vs. `0.5 vCPU` at `c=40`):** The 4-vCPU compute node enforces a built-in safety quota guard (`mcpu_limit <= 20 × physical_vCPU = 80,000 mCPU`). With 1 pre-existing idle `1 vCPU` VM on the host (`79,000 mCPU` remaining), `c=40` of `2 vCPU` VMs cleanly admitted `39/40` (`78,000 mCPU`) and rejected the 40th by quota. Testing `0.5 vCPU / 512 MiB` (matching standard micro-tier PaaS slices) achieved `40/40` (`120/120` across 3 rounds, `100.0%` success).
3. **Suite 3 Density (`100`–`150` VMs):** At `150` live VMs, memory overhead rose from `38.0 MiB/VM` (`125` VMs) to `70.3 MiB/VM` (`150` VMs) as the final batch triggered host memory page-cache/reclaim activity; `149/150` VMs answered live `envd /health` probes over the cross-cloud WireGuard proxy within the 1.5 s probe window while `19.1 GiB` of host RAM remained available.
4. **Suite 5 Managed PostgreSQL 17 Cycle 3:** Cycle 3 hit the 5-minute interactive CLI session token expiry (`401`) between `POST /api/v1/databases` and `POST .../branches`. Cycles 1 and 2 completed 100% end-to-end with verified CoW branch row equality and post-resume durability; production automation should use non-expiring or long-lived scoped `COREVELOS_API_KEY` credentials.

# Benchmarking Methodology & Ethical Standards

This document defines the exact measurement boundaries, warm-pool disclosures, statistical formulas, warmup policies, and ethical standards used across all Corevelos benchmarks.

---

## 1. Ethical Benchmarking Principles

Every published Corevelos benchmark adheres to six strict rules:

1. **Zero Hidden Warm Pools (Explicit Tier Separation):**
   - **Self-Hosted Runtime (`Suites 1–4`):** Zero warm pool. Every cold-start iteration boots a brand-new KVM MicroVM from scratch with a unique sandbox ID (`62.2 ms` node / `84.8 ms` API) and tears it down completely.
   - **Live Public Cloud API (`Suite 5`, `https://api.corevelos.com`):** Transparently discloses our **6-VM virgin single-tenant warm pool** (4 `autoPause=false` + 2 `autoPause=true`, powered by the open-source [`SandboxWarmPool`](../packages/control-plane/src/services/sandboxWarmPool.ts)). Pre-booted VMs run only the immutable `corevelos-base` image with zero tenant state, are claimed atomically **once**, and are **permanently destroyed on teardown (never recycled)**. To prove behavior beyond pool capacity, Suite 5 also publishes a simultaneous **`c=10` concurrent burst spillover** test (`10/10` ok).
2. **Real Guest Execution Proof (`TTFC`):** In addition to reporting VM creation latency (`POST /sandboxes`), we always report **Time-to-First-Command (`TTFC`)** — stopping the clock only after an actual command (`echo corevelos-ready` or `python3 -c 'print(1+1)'`) executes inside the guest MicroVM and returns verified stdout over the network.
3. **Full Statistical Distributions:** We never report only `min` or averages. Every suite reports `min`, `p50` (median), `p90`, `p95`, `p99`, `max`, `mean`, `stddev`, sample count `N`, and `success_rate`.
4. **Unedited Raw Artifacts:** Every individual sample timestamp, latency, and error (including warmups and any failed attempts) is committed verbatim in [`results/raw/`](./results/raw/). All charts are generated programmatically from [`results/processed/summary.json`](./results/processed/summary.json).
5. **Explicit Isolation Boundaries:** Hardware-isolated KVM MicroVMs (dedicated per-sandbox Linux kernel + eBPF virtual switch) are never conflated with shared-kernel containers or user-space syscall interceptors without calling out the architectural trade-offs explicitly.
6. **Transparent Storage & Network Disclosure:** Storage configuration (`xfs` / `CubeCoW` local NVMe reflink), VM sizing (`1 vCPU / 2048 MiB` Cloud API default; `2 vCPU / 512 MiB` and `2 vCPU / 2048 MiB` self-hosted runtime), client region (`Azure eastus2`, US-East), baseline HTTPS RTTs (`/health`, `envd /health`), and cross-cloud WireGuard RTT (`14.1 ms`) are disclosed alongside all results.

---

## 2. Clock Start & Stop Definitions

All timings use monotonic high-resolution clocks (`time.perf_counter()` in Python 3; Go `time.Since` inside `Cubelet` telemetry):

| Metric | Clock Start (`t0`) | Clock Stop (`t1`) | Transport / Path |
| :--- | :--- | :--- | :--- |
| **Cloud API VM Create (Suite 5)** | Immediately before `POST /api/v1/sandboxes` | HTTP `201 Created` parsed with `sandboxId` & `trafficAccessToken` | Public HTTPS (`https://api.corevelos.com`, full auth + quotas) |
| **Cloud API TTFC — `envd` SDK (Suite 5)** | Immediately before `POST /api/v1/sandboxes` | Guest command (`echo` or `python3`) returns exit 0 + verified stdout over direct ConnectRPC | Public HTTPS create + direct TLS `49983-<sid>.corevelos.com` |
| **Cloud API TTFC — REST (Suite 5)** | Immediately before `POST /api/v1/sandboxes` | `POST /api/v1/sandboxes/:id/commands` returns HTTP 200 + verified stdout | Pure public REST control plane |
| **Cloud API Burst Spillover (`c=10`, Suite 5)** | Immediately after 10 threads pass `threading.Barrier` | Each worker's `create` and `envd` exec complete (`wall_clock_ms` = last thread) | 10 parallel keep-alive HTTPS connections |
| **Cloud API 9-Step Agent Dev-Loop (Suite 5)** | Immediately before `POST /api/v1/sandboxes` (`autoPause=true`) | Post-resume `python3 /tmp/test_calc.py -v` returns exit 0 after write → test → pause → resume | End-to-end stateful coding-agent workflow |
| **Node-Side KVM Start (`sandbox-start`)** | `Cubelet` begins creating & booting the KVM MicroVM via `containerd-shim-cube-rs` | KVM VMM + guest kernel boot acknowledged on compute node | Compute node internal (`Cubelet-stat.log`) |
| **Runtime Cold VM Boot (`cold_boot_api_ms`)** | Immediately before client sends `POST /sandboxes` | HTTP `201 Created` body parsed with `sandboxID` | Runtime API (`CubeAPI` → `CubeMaster` → WireGuard → `Cubelet`) |
| **Time-to-Ready (`cold_time_to_ready_ms`)** | Immediately before `POST /sandboxes` | First `200`/`204` response from guest `envd` `/health` (`5 ms` poll interval) | `CubeAPI` + TLS `CubeProxy` → guest `envd` |
| **Runtime TTFC (`cold_time_to_first_cmd_ms`)** | Immediately before `POST /sandboxes` | Guest `/bin/sh -c "echo corevelos-ready"` completes via ConnectRPC `/process.Process/Start` | Full create + readiness + command execution |
| **Warm Exec (`echo` / `python3`)** | Immediately before `POST /process.Process/Start` (or `/api/v1/sandboxes/:id/commands`) | Full response stream received and verified | Keep-alive HTTPS connection |
| **Live Pause (`pause_ms`)** | Immediately before `POST /sandboxes/:id/pause` | HTTP `200`/`204` returned with guest memory + disk frozen | Runtime API / Cloud API |
| **Live Resume (`resume_api_ms` / `resume_ms`)** | Immediately before `POST /sandboxes/:id/resume` | HTTP `200`/`201` returned with MicroVM resumed | Runtime API / Cloud API |
| **Resume → Verified Exec** | Immediately before `POST /sandboxes/:id/resume` | Guest proves persisted file/test state survived pause/resume | End-to-end stateful recovery |
| **Live Snapshot / Rollback / Boot-from-Snapshot** | Immediately before respective REST API request | HTTP `200`/`201` returned (`boot_from_snapshot` spawns a new VM from snapshot ID) | `CubeCoW` XFS reflink |
| **Burst Throughput (`VMs/s`, Suite 2)** | Immediately before `ThreadPoolExecutor` dispatches `c` parallel creates | Last worker in the batch receives `201 Created` (`succeeded / wall_seconds`) | Parallel HTTP connections |
| **Single-Node Density RAM Overhead (Suite 3)** | `/proc/meminfo` `MemTotal - MemAvailable` at `0` VMs (baseline) | Same reading after each batch + `2.0 s` kernel settle, divided by `live_vms` | Direct host `/proc/meminfo` |

---

## 3. Statistical Formulas & Warmup Policy

- **Percentiles (`p50`, `p90`, `p95`, `p99`):** Linear interpolation on sorted valid samples (`k = (n - 1) * (p / 100)`, matching NumPy's default `linear` method and `R-7` quantile definition).
- **Warmup Policy:**
  - **Suite 5 (Public Cloud API):** 3 unmeasured warmups precede `N=30` steady-state warm exec samples; 2 warmups precede `N=15` REST and `envd` boot lifecycle series; 1 warmup precedes `N=10` Python TTFC and `N=10` AI agent dev-loop series. All warmup rows are preserved in [`suite5_cloud_api_us_east.json`](./results/raw/suite5_cloud_api_us_east.json) with `"warmup": true` and excluded from summary statistics. A 2–5 s settle interval separates sub-suites.
  - **Suite 1 (Runtime Lifecycle):** 3 warmup iterations (`2 vCPU / 512 MiB`) and 2 warmup iterations (`2 vCPU / 2048 MiB`) populate OS page cache for the read-only template image prior to recording `N=30` / `N=10` measured samples.
  - **Suite 2 (Burst Concurrency):** A single 2-VM warmup batch precedes 3 measured rounds per concurrency tier (`c = 1, 5, 10, 20, 40`), with a `2.0 s` inter-round cooldown after bulk teardown.
  - **Suite 3 (Density):** Zero warmups — starts from idle baseline (`0` benchmark VMs) and scales monotonically `0 → 10 → 25 → 50 → 75 → 100 → 125 → 150` with an automatic `4 GiB` host free-memory safety guard.
  - **Suite 4 (Guest vs. Host):** Identical code and iteration counts (`5` rounds for CPU/syscall/memory, `3` rounds for process spawn/filesystem/disk). Memory copy performs one unmeasured allocation-touch warmup pass on both host and guest (standard STREAM practice).

---

## 4. Notable Findings & Anomalies Disclosed

Every anomaly observed during benchmark execution is documented transparently rather than silently discarded:

1. **Suite 5 Concurrent Burst Spillover (`c=10`):** When 10 simultaneous `autoPause=false` creates hit `api.corevelos.com` at once, the first 4 requests draw from the 4-VM `autoPause=false` warm-pool slice (`213–315 ms` create), while the remaining 6 spill over cleanly onto cold NVMe `xfs` KVM boots (`1,318–3,530 ms` create under concurrent control-plane/node load; `10/10 = 100%` success).
2. **Suite 5 2 GiB Full-RAM Resume vs. Suite 1A 512 MiB Resume:** Live resume time scales with guest RAM allocation. On `api.corevelos.com`'s default `2048 MiB` template (4× the `512 MiB` Suite 1A guest), full-memory + disk resume over the public API takes `1,543.6 ms` p50 (`524.9 ms` p50 direct runtime in Suite 1B), compared to `237.9 ms` p50 for a `512 MiB` guest in Suite 1A.
3. **Suite 1A Warmup Iter 0:** The very first warmup iteration (`iter=0`, `"warmup": true`) encountered an HTTP `500` on `boot_from_snapshot` immediately after template distribution; all subsequent warmups and all `30/30` measured samples (`100.0%`) succeeded with zero errors.
4. **Suite 2 (`2 vCPU` vs. `0.5 vCPU` at `c=40`):** The 4-vCPU compute node enforces a built-in safety quota guard (`mcpu_limit <= 20 × physical_vCPU = 80,000 mCPU`). With 1 pre-existing idle `1 vCPU` VM on the host (`79,000 mCPU` remaining), `c=40` of `2 vCPU` VMs cleanly admitted `39/40` (`78,000 mCPU`) and rejected the 40th by quota. Testing `0.5 vCPU / 512 MiB` achieved `40/40` (`120/120` across 3 rounds, `100.0%` success).
5. **Suite 3 Density (`100`–`150` VMs):** At `150` live VMs, memory overhead rose from `38.0 MiB/VM` (`125` VMs) to `70.3 MiB/VM` (`150` VMs) as the final batch triggered host memory page-cache/reclaim activity; `149/150` VMs answered live `envd /health` probes over the cross-cloud WireGuard proxy within the 1.5 s probe window while `19.1 GiB` of host RAM remained available.

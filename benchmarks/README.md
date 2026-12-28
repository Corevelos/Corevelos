<div align="center">

<h1>Corevelos Benchmarks</h1>

<p>
  <strong>Reproducible, Evidence-First Performance Benchmarks for Hardware-Isolated KVM MicroVMs &amp; Cloud PaaS</strong>
</p>

<p>
  <img src="https://img.shields.io/badge/Cloud_API_Create-76.3ms_p50-16C99C?style=flat-square" alt="Cloud API Create 76.3ms" />
  <img src="https://img.shields.io/badge/Cloud_TTFC_(envd)-363.8ms_p50-16C99C?style=flat-square" alt="Cloud TTFC 363.8ms" />
  <img src="https://img.shields.io/badge/Warm_Exec_(envd)-35.2ms_echo_/_46.6ms_py-0969da?style=flat-square" alt="Warm Exec 35.2ms echo / 46.6ms Python" />
  <img src="https://img.shields.io/badge/Runtime_Cold_Boot-62.2ms_node_/_84.8ms_API-0969da?style=flat-square" alt="Runtime Cold Boot 62.2ms node / 84.8ms API" />
</p>

<p>
  <a href="#part-i-live-public-cloud-api-benchmarks-httpsapicoreveloscom"><strong>Public Cloud API</strong></a> ·
  <a href="#part-ii-self-hosted-runtime-benchmarks-zero-warm-pool"><strong>Self-Hosted Runtime</strong></a> ·
  <a href="#2-industry-landscape--architectural-context"><strong>Landscape</strong></a> ·
  <a href="#reproducing-these-benchmarks"><strong>Reproduce</strong></a>
</p>

</div>

---

> **Evidence-First Policy:** Every number on this page is computed deterministically from raw per-sample run logs committed in [`results/raw/`](./results/raw/) (host-identifying environment metadata removed) and aggregated in [`results/processed/summary.json`](./results/processed/summary.json). This page publishes **latency and boot-time measurements only**. We publish **both** (1) **Live Public Cloud API** benchmarks against `https://api.corevelos.com` from an external US-East client (transparently disclosing our virgin single-tenant warm pool) and (2) **Self-Hosted Runtime** benchmarks with **zero warm pool** (`62.2 ms` node / `84.8 ms` API cold boot). Every tail percentile (`p95`/`p99`/`max`) is reported openly, and every workload runs inside a **real hardware-isolated KVM Linux MicroVM with its own dedicated OS kernel** (never shared-kernel containers). See [METHODOLOGY.md](./METHODOLOGY.md) and [ENVIRONMENT.md](./ENVIRONMENT.md).

---

## Part I: Live Public Cloud API Benchmarks (`https://api.corevelos.com`)

Measured live on **2026-12-14** from an **external US-East client** hitting the production public HTTPS endpoint **`https://api.corevelos.com`** with full API-key authentication, quotas, and the default **`corevelos-base`** (`1 vCPU / 2048 MiB`, NVMe `xfs` reflink CoW) hardware-isolated KVM MicroVM template.

> **Warm Pool & Isolation Disclosure:** To deliver sub-100 ms sandbox creation over the public internet without sacrificing hardware isolation, `api.corevelos.com` maintains a **virgin single-tenant warm pool** for default `corevelos-base` sandboxes (powered by the open-source [`SandboxWarmPool`](../packages/control-plane/src/services/sandboxWarmPool.ts)). Pre-booted VMs run only the immutable `corevelos-base` image with zero tenant data, are claimed atomically **once**, and are **destroyed permanently on teardown (never recycled)**. For zero-pool raw KVM cold boot numbers, see [Part II](#part-ii-self-hosted-runtime-benchmarks-zero-warm-pool).

![Corevelos Public Cloud API Latency](./charts/cloud-api-latency.svg)

### I.1 Core Cloud API Lifecycle, Warm Exec & File I/O (`1 vCPU / 2048 MiB`)

**Baseline External Network RTTs (external US-East client → `api.corevelos.com`, `N=15`):** `GET /health` **`77.1 ms` p50** (`min 59.6 ms`) · authenticated `GET /api/v1/sandboxes` **`92.7 ms` p50** · direct `envd /health` (`49983-<id>.corevelos.com`) **`39.2 ms` p50** (`min 23.1 ms`).

| Operation (`https://api.corevelos.com`, `corevelos-base`) | Path | Samples (`N`) | Success | Min | **p50 (Median)** | p90 | **p95** | Max |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Warm Exec (`echo ready`)** | Direct `envd` SDK | 30 | 100.0% | 30.0 ms | **35.2 ms** | 41.9 ms | **53.1 ms** | 59.0 ms |
| **Warm Exec (`python3 -c 'print(1+1)'`)** | Direct `envd` SDK | 30 | 100.0% | 41.2 ms | **46.6 ms** | 50.5 ms | **51.4 ms** | 83.5 ms |
| **File Write (4 KiB)** | REST `/files` | 10 | 100.0% | 67.5 ms | **70.9 ms** | 95.2 ms | **112.4 ms** | 129.6 ms |
| **VM Create (`POST /api/v1/sandboxes`)** | REST boot suite | 15 | 100.0% | 71.1 ms | **76.3 ms** | 106.0 ms | **109.0 ms** | 109.0 ms |
| **VM Create (`POST /api/v1/sandboxes`)** | Direct `envd` suite | 15 | 100.0% | 71.3 ms | **79.7 ms** | 97.0 ms | **103.3 ms** | 105.1 ms |
| **Warm Exec (`echo ready`)** | REST `/commands` | 30 | 100.0% | 77.1 ms | **88.7 ms** | 111.7 ms | **132.5 ms** | 176.4 ms |
| **Warm Exec (`python3 -c 'print(1+1)'`)** | REST `/commands` | 30 | 100.0% | 85.6 ms | **96.7 ms** | 115.6 ms | **162.4 ms** | 240.5 ms |
| **File Write / Read (256 KiB)** | REST `/files` | 10 / 10 | 100.0% | 92.6 / 100.5 ms | **107.5 / 110.0 ms** | 131.1 / 137.8 ms | **178.4 / 138.8 ms** | 225.7 / 139.7 ms |
| **File Read (4 KiB)** | REST `/files` | 10 | 100.0% | 98.4 ms | **108.9 ms** | 132.3 ms | **133.8 ms** | 135.3 ms |
| **Live Full-VM Pause (2 GiB Guest)** | REST `/pause` | 10 | 100.0% | 232.6 ms | **258.9 ms** | 315.6 ms | **321.2 ms** | 326.8 ms |
| **FS-Only Snapshot Create (2 GiB Guest)** | REST `/snapshots` | 10 | 100.0% | 230.7 ms | **270.7 ms** | 305.2 ms | **307.9 ms** | 310.6 ms |
| **Time-to-First-Command (Shell `echo`)** | Direct `envd` SDK | 15 | 100.0% | 300.3 ms | **363.8 ms** | 442.3 ms | **457.2 ms** | 467.5 ms |
| **Time-to-First-Command (Shell `echo`)** | REST `/commands` | 15 | 100.0% | 321.6 ms | **387.3 ms** | 515.9 ms | **530.8 ms** | 537.2 ms |
| **Clean Teardown (`DELETE /sandboxes`)** | REST (`envd` / REST) | 15 / 15 | 100.0% | 331.9 / 300.7 ms | **412.3 / 427.2 ms** | 539.9 / 495.7 ms | **559.9 / 529.3 ms** | 582.2 / 570.5 ms |
| **Time-to-First-Command (Verified Python 3)** | Direct `envd` SDK | 10 | 100.0% | 358.2 ms | **477.0 ms** | 835.3 ms | **919.7 ms** | 1,004.0 ms |
| **Live Full-VM Resume (2 GiB RAM + Disk)** | REST `/resume` | 10 | 100.0% | 1,331.0 ms | **1,543.6 ms** | 1,686.8 ms | **1,702.6 ms** | 1,718.4 ms |

<sub>REST `/commands` server-reported `durationMs` (excluding public HTTPS RTT): `49.0 ms` p50 for `echo`, `59.0 ms` p50 for `python3`. Direct `envd` uses authenticated ConnectRPC (`49983-<sandboxId>.corevelos.com` with `e2b-traffic-access-token`), matching standard sandbox SDK data planes.</sub>

### I.2 End-to-End 9-Step AI Agent Dev-Loop (`N=10`, 100% Success, Pure REST)

Measures a realistic coding-agent turn on `1 vCPU / 2048 MiB` (`autoPause=true`): create VM → verify `python3` → write 3 files (`calc.py`, `test_calc.py`, `agent_state.json`) → run `unittest` → live full-VM pause → live full-VM resume → re-run `unittest` proving persisted state intact → capture fs-only snapshot:

| Agent Dev-Loop Step (`N=10`, `100%` ok) | Min | **p50 (Median)** | **p95** | Max |
| :--- | ---: | ---: | ---: | ---: |
| Create (`autoPause=true`) | 73.3 ms | **84.4 ms** | 102.4 ms | 109.7 ms |
| Cold Create → Verified Python 3 (`TTFC`, REST) | 377.9 ms | **480.9 ms** | 674.5 ms | 679.7 ms |
| Write 3-File Project (3 sequential REST `/files`) | 244.0 ms | **348.2 ms** | 444.5 ms | 451.3 ms |
| Execute `python3 /tmp/test_calc.py -v` | 464.1 ms | **602.4 ms** | 736.5 ms | 778.4 ms |
| Live Full-VM Pause (2 GiB guest) | 232.6 ms | **258.9 ms** | 321.2 ms | 326.8 ms |
| Live Full-VM Resume (2 GiB guest) | 1,331.0 ms | **1,543.6 ms** | 1,702.6 ms | 1,718.4 ms |
| Resume → Verified Post-Resume `unittest` | 1,736.8 ms | **2,142.2 ms** | 2,413.9 ms | 2,425.3 ms |
| FS-Only Snapshot Create | 230.7 ms | **270.7 ms** | 307.9 ms | 310.6 ms |
| **Total End-to-End Agent Dev-Loop (Create → Post-Resume Verified Tests)** | **3,328.3 ms** | **3,858.6 ms** | **4,318.5 ms** | **4,433.0 ms** |

Raw data: [`results/raw/suite5_cloud_api_us_east.json`](./results/raw/suite5_cloud_api_us_east.json)

---

## Part II: Self-Hosted Runtime Benchmarks (Zero Warm Pool)

Measured directly against **Corevelos Runtime `v0.9.0-corevelos.7`** (`CubeAPI`) with **zero warm pool** on a self-hosted Linux KVM compute host with local NVMe XFS (`reflink=1`) storage, with the runtime control plane connected over an encrypted private overlay network:

| Dimension | Metric | Result (`p50` / Headline) | Tail (`p95` / Peak) | Verification & Scope |
| :--- | :--- | ---: | ---: | :--- |
| **MicroVM Cold Boot** | Node-Side KVM Start (`sandbox-start`) | **62.2 ms** | `131.0 ms` (`min 46.5 ms`) | `N=58`, dedicated Linux 6.6 kernel via KVM, zero pool |
| **MicroVM Cold Boot** | Runtime API Create (`POST /sandboxes`) | **84.8 ms** | `100.7 ms` (`min 75.2 ms`) | `N=30`, `100%` success (`2 vCPU / 512 MiB`, XFS CoW) |
| **Time-to-First-Command** | Create + Guest `echo` Exit 0 (`TTFC`) | **241.5 ms** | `269.3 ms` (`min 204.2 ms`) | `N=30`, `100%` success (includes control-plane ↔ compute-host network hop) |
| **Warm Command Exec** | Guest `python3 -c 'print(1+1)'` | **32.0 ms** | `38.3 ms` (`min 30.4 ms`) | `N=50`, `100%` success over TLS `CubeProxy` + `envd` |
| **Live Full-VM Pause** | Memory + Disk Freeze (Node / API) | **35.4 ms** / **77.6 ms** | `43.8 ms` / `87.9 ms` | `N=36` / `N=30`, `100%` success (`max 58.6 ms` node) |
| **Live Full-VM Resume** | Memory + Disk Restore (API, 512 MiB) | **237.9 ms** | `271.4 ms` (`min 189.0 ms`) | `N=30`, `100%` verified persisted guest file intact |
| **Instant Snapshot Boot** | Create New KVM VM from Live Snapshot | **149.8 ms** | `170.5 ms` (`min 108.6 ms`) | `N=15`, `100%` success, `CubeCoW` XFS reflink |
| **In-Place Live Rollback** | Roll Running VM Back to Snapshot | **166.0 ms** | `186.0 ms` (`min 153.2 ms`) | `N=15`, `100%` success |

---

## 1. Runtime MicroVM Lifecycle Latency (Zero Warm Pool)

![Corevelos KVM MicroVM Lifecycle Latency](./charts/lifecycle-latency.svg)

### 1.1 Standard Sandbox Sizing (`2 vCPU / 512 MiB`, `xfs` NVMe Reflink)

Matches the standard default memory shape used across AI agent sandbox evaluations (`512 MiB`), running full hardware-isolated KVM Linux MicroVMs (`corevelos-runtime v0.9.0-corevelos.7`, `sandbox-code:latest` image, `1 GiB` writable CoW layer). All API timings **include** the control-plane to compute-host network hop:

| Operation | Samples (`N`) | Success | Min | **p50 (Median)** | p90 | **p95** | p99 | Max |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Warm Exec (`python3 -c 'print(1+1)'`)** | 50 | 100.0% | 30.4 ms | **32.0 ms** | 35.1 ms | **38.3 ms** | 43.4 ms | 45.9 ms |
| **Warm Exec (`/bin/sh -c 'echo ok'`)** | 50 | 100.0% | 31.7 ms | **33.2 ms** | 37.8 ms | **40.1 ms** | 41.3 ms | 41.7 ms |
| **Node-Side Live Pause (`Cubelet`)** | 36 | 100.0% | 33.0 ms | **35.4 ms** | — | **43.8 ms** | 53.8 ms | 58.6 ms |
| **Node-Side KVM Start (`sandbox-start`)** | 58 | 100.0% | 46.5 ms | **62.2 ms** | — | **131.0 ms** | 172.6 ms | 216.0 ms |
| **Live Full-VM Pause (API, RAM + Disk)** | 30 | 100.0% | 72.6 ms | **77.6 ms** | 83.3 ms | **87.9 ms** | 98.5 ms | 102.2 ms |
| **Cold VM Boot (`POST /sandboxes`)** | 30 | 100.0% | 75.2 ms | **84.8 ms** | 95.6 ms | **100.7 ms** | 101.3 ms | 101.4 ms |
| **Clean VM Teardown (`DELETE /sandboxes`)** | 30 | 100.0% | 114.5 ms | **139.7 ms** | 154.5 ms | **164.5 ms** | 193.6 ms | 203.8 ms |
| **Boot New VM from Live Snapshot** | 15 | 100.0% | 108.6 ms | **149.8 ms** | 168.0 ms | **170.5 ms** | 173.0 ms | 173.7 ms |
| **In-Place Live Rollback to Snapshot** | 15 | 100.0% | 153.2 ms | **166.0 ms** | 181.1 ms | **186.0 ms** | 189.4 ms | 190.2 ms |
| **Cold Start → Guest `envd /health` Ready** | 30 | 100.0% | 155.7 ms | **192.6 ms** | 202.7 ms | **213.0 ms** | 232.3 ms | 236.9 ms |
| **Live Snapshot Creation (RAM + Disk)** | 15 | 100.0% | 153.5 ms | **232.8 ms** | 239.3 ms | **242.3 ms** | 247.5 ms | 248.8 ms |
| **Live Full-VM Resume (`POST .../resume`)** | 30 | 100.0% | 189.0 ms | **237.9 ms** | 259.6 ms | **271.4 ms** | 292.1 ms | 296.5 ms |
| **Cold Start → First Command (`TTFC`)** | 30 | 100.0% | 204.2 ms | **241.5 ms** | 263.3 ms | **269.3 ms** | 277.7 ms | 279.9 ms |
| **Resume → Verified Guest Exec** | 30 | 100.0% | 349.1 ms | **430.5 ms** | 493.8 ms | **508.1 ms** | 516.1 ms | 518.4 ms |

Raw data: [`results/raw/suite1a_lifecycle_512m.json`](./results/raw/suite1a_lifecycle_512m.json) · [`results/raw/suite1a_node_side_kvm_stats.json`](./results/raw/suite1a_node_side_kvm_stats.json)

### 1.2 Heavy Workspace Sizing Comparison (`2 vCPU / 2048 MiB`, 4× RAM + Built-In HTTP Probe)

Even with **4× larger guest memory (2 GiB)** and `Cubelet`'s built-in 100ms-interval guest HTTP readiness probe enabled on port `49999`, Corevelos stays well under 350ms end-to-end:

| Operation (`2 vCPU / 2048 MiB`, `N=10`, 100% success) | Min | **p50 (Median)** | **p95** |
| :--- | ---: | ---: | ---: |
| Cold VM Boot (with `49999` HTTP readiness probe) | 226.3 ms | **236.5 ms** | 242.9 ms |
| Cold Start → Guest `envd` Ready | 263.9 ms | **281.3 ms** | 292.3 ms |
| Cold Start → First Command Executed (`TTFC`) | 327.8 ms | **348.3 ms** | 360.4 ms |
| Warm Exec (`python3 -c 'print(1+1)'`, `N=20`) | 31.8 ms | **32.9 ms** | 34.6 ms |
| Live Full-VM Pause (2 GiB Guest) | 84.1 ms | **85.6 ms** | 88.5 ms |
| In-Place Live Rollback (2 GiB Guest) | 163.9 ms | **182.2 ms** | 189.7 ms |
| Boot New VM from Snapshot (2 GiB Guest) | 244.6 ms | **257.0 ms** | 273.0 ms |
| Live Full-VM Resume (2 GiB Guest) | 505.3 ms | **524.9 ms** | 708.7 ms |

Raw data: [`results/raw/suite1b_lifecycle_2048m.json`](./results/raw/suite1b_lifecycle_2048m.json)

---

## 2. Industry Landscape & Architectural Context

Different sandbox and PaaS platforms optimize for fundamentally different isolation boundaries. Rather than making unverified apples-to-oranges claims, the table below situates Corevelos's measured KVM numbers alongside publicly documented architectural characteristics across non-shared-kernel VM/sandbox platforms:

| Platform / Runtime | Isolation Boundary | Public API Create / TTFC | Warm Exec | Hardware-Isolated Guest Kernel? | Open-Source & Self-Hostable? |
| :--- | :--- | :--- | :--- | :---: | :---: |
| **Corevelos Cloud (`api.corevelos.com`)** | **KVM MicroVM + eBPF** | **76 ms create · 364 ms TTFC (`envd`)** *(measured here)* | **35 ms echo / 47 ms py** | **Yes** | **Yes (Apache-2.0)** |
| **Corevelos Self-Hosted (`CubeAPI`)** | **KVM MicroVM + eBPF** | **62 ms node / 85 ms API · 241 ms TTFC** *(zero warm pool)* | **32 ms python3** | **Yes** | **Yes (Apache-2.0)** |
| E2B (managed cloud) | Firecracker KVM MicroVM | ~264 ms create · ~442–717 ms TTFC *(community)* | ~200 ms `envd` RTT | Yes | Partial / OSS runtime |
| Fly.io Machines / Sprites | Firecracker KVM MicroVM | ~1.0–2.0 s fresh · ~100–500 ms warm wake *(vendor)* | ~57 ms median | Yes | Managed SaaS |
| Daytona (VM / Kata tier) | Linux VM / Kata MicroVM | ~742–819 ms cold VM *(excludes shared Docker)* | ~60–90 ms | Yes *(VM tier)* | Partial |
| Modal Sandboxes | gVisor user-space kernel | ~929 ms – 2.4 s *(community benchmarks)* | ~534 ms remote | No *(user-space Sentry)* | Managed SaaS |
| Vercel Sandbox | Firecracker KVM MicroVM | ~1,852 ms cold create *(LogRocket 2026)* | ~313 ms `runCommand` | Yes | Managed SaaS |

> All third-party figures reflect publicly published vendor specifications and independent 2025–2026 evaluations (Lizard.build, LogRocket, Agentastic.dev, and vendor engineering docs); exact numbers vary by region, image size, and workload.

---

## Reproducing These Benchmarks

All harnesses are **zero-dependency Python 3** (stdlib only) and work against **Corevelos Cloud (`https://api.corevelos.com`)** or any self-hosted Corevelos cluster.

### 1. Public Cloud / Control-Plane API (`bench_cloud_api.py` — Suite 5)

```bash
export COREVELOS_API_URL="https://api.corevelos.com"   # or http://localhost:8787 for self-hosted OSS
export COREVELOS_API_KEY="cv_..."

python3 benchmarks/harness/bench_cloud_api.py \
  --template corevelos-base \
  --boot-samples 15 --py-ttfc-samples 10 \
  --agent-samples 10 --exec-samples 30 \
  --out /tmp/suite5_cloud_api.json
```

### 2. Self-Hosted Runtime Lifecycle (`bench_runtime.py` — Suite 1)

```bash
export CUBE_API_URL="http://127.0.0.1:3000"
export CUBE_API_KEY="your-runtime-api-key"
export CUBE_PROXY_URL="https://127.0.0.1:443"

# Lifecycle: Cold Boot, TTFC, Warm Exec, Pause, Resume, Snapshot, Rollback, Kill
python3 benchmarks/harness/bench_runtime.py lifecycle \
  --template <your-xfs-template-id> --samples 30 --exec-samples 50 \
  --out /tmp/lifecycle.json
```

### 3. Regenerate Charts from Processed Results

```bash
python3 benchmarks/charts/generate_charts.py
```

---

## Repository Layout

```text
benchmarks/
├── README.md                          # Executive report (Public Cloud API + Self-Hosted Runtime)
├── METHODOLOGY.md                     # Clock definitions, warm-pool disclosures, percentile math
├── ENVIRONMENT.md                     # Software stack and benchmark environment specification
├── harness/
│   ├── bench_cloud_api.py             # Suite 5: Public Cloud & Control-Plane API (REST + envd + agent loop)
│   ├── bench_runtime.py               # Suite 1: Self-hosted runtime lifecycle (plus burst/density tooling)
│   └── bench_guest_isolation.py       # Self-hosted guest vs. host workload harness
├── charts/
│   ├── generate_charts.py             # Deterministic zero-dependency SVG chart compiler
│   ├── cloud-api-latency.svg          # Suite 5 live Public Cloud API p50 / p95 latency chart
│   └── lifecycle-latency.svg          # Suite 1 self-hosted runtime p50 / p95 lifecycle chart
└── results/
    ├── raw/                           # Machine-readable per-sample JSON logs (environment metadata removed)
    └── processed/
        └── summary.json               # Aggregated statistical matrix used to render charts
```

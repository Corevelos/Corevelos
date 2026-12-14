# Benchmark Environment & Topology Specification

All benchmark results in [`results/raw/`](./results/raw/) were collected live on **2026-12-14** across a real multi-cloud KVM deployment running **Corevelos Runtime `v0.9.0-corevelos.7`** and **Corevelos Control Plane**.

---

## 1. Software Stack & Versions

| Component | Version / Ref | Notes |
| :--- | :--- | :--- |
| **Corevelos Runtime** | `v0.9.0-corevelos.7-amd64` | Commit `a0a014c6f38cc4f2bc7e3cd204ff76032b0ec1ac` (`2026-12-13T12:56:34Z`) |
| **Virtualization Engine** | Cloud Hypervisor / Kata-derived `containerd-shim-cube-rs` | Hardware KVM (`/dev/kvm`, KVM API v12) |
| **Guest OS Kernel** | `Linux 6.6.1199-0009-03_2.0.1` (`x86_64`) | Dedicated minimal kernel per MicroVM (`sha256:665d550c...`) |
| **Guest Agent (`envd`)** | `v0.5.11` / `v0.9.0-corevelos.7` | ConnectRPC over isolated TAP + `CubeProxy` |
| **Network Isolation** | `CubeVS` (eBPF virtual switch) + `CubeEgress` (L7 gateway) | Per-VM network namespace & eBPF enforcement |
| **Base Sandbox Image** | `sandbox-code:latest` (`sha256:467494c3...`) | Python 3.12, POSIX shell, `envd` (`1 GiB` CoW in Suites 1–4; `2 GiB` CoW in Suite 5) |
| **Harness Runtime** | Python `3.12.3` (stdlib only, zero external packages) | Keep-alive HTTP/HTTPS connections |

---

## 2. Public Cloud API Benchmark Environment (Suite 5)

| Parameter | Configuration |
| :--- | :--- |
| **Control-Plane Endpoint** | `https://api.corevelos.com` (public HTTPS, full API-key authentication & quotas) |
| **Direct Data-Plane Endpoint** | `https://49983-<sandboxId>.corevelos.com` (ConnectRPC with per-sandbox `e2b-traffic-access-token`) |
| **External Benchmark Client** | Azure `eastus2` (Virginia, US-East) — separate external client over public internet |
| **Default Template (`corevelos-base`)** | `1 vCPU / 2048 MiB RAM`, `2 GiB` writable NVMe `xfs` CoW layer, `sandbox-code:latest` |
| **Virgin Warm Pool (`SandboxWarmPool`)** | Pre-booted immutable `corevelos-base` KVM MicroVMs; single-tenant, claimed once, never recycled across tenants (custom templates/options fall back to cold NVMe `xfs` boots) |
| **Baseline Measured Client RTTs** | `GET /health` `77.1 ms` p50 · `GET /api/v1/sandboxes` `92.7 ms` p50 · `envd /health` `39.2 ms` p50 |

---

## 3. Compute & Self-Hosted Runtime Hardware (Suites 1–4)

| Node Role | Cloud & Region | Instance Class | CPU Model | vCPUs | Host RAM | Host OS & Kernel | Data Disk (`/data/cubelet`) |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- | :--- |
| **Node A** *(Runtime Control + Compute)* | GCP `us-east5` (Ohio) | `n4d-standard-2` | AMD EPYC 9B45 (Turin) | 2 | 8 GiB (`7.7 GiB`) | Ubuntu 24.04 · `Linux 7.0.0-1017-gcp` | `200 GiB` NVMe XFS (`reflink=1`, `crc=1`) |
| **Node B** *(Dedicated Compute)* | Azure `eastus2` (Virginia) | `Standard_E4as_v7` | AMD EPYC 9V45 (Turin) | 4 | 32 GiB (`31.3 GiB`) | Ubuntu 24.04 · `Linux 7.0.0-1020-azure` | `128 GiB` NVMe XFS (`reflink=1`, `crc=1`) |

### Inter-Node Network Topology

- **Runtime Control ↔ Dedicated Compute Mesh:** Encrypted WireGuard (`wg0`) + VXLAN (`vx0`) overlay connecting GCP `us-east5` (Ohio) and Azure `eastus2` (Virginia):
  - Measured ICMP RTT: **`14.09 ms` avg** (`min 14.02 ms`, `max 14.22 ms`, `0%` packet loss).

---

## 4. Storage Backend Evaluated

| Backend | Suites | Architecture | Best Fit |
| :--- | :--- | :--- | :--- |
| **`xfs` (`CubeCoW`)** | Suites 1A, 1B, 2, 3, 4, 5 | Local NVMe XFS `reflink=1` (`FICLONE` instant metadata copy-on-write) | Ultra-low-latency AI agent loops, parallel SWE-bench/RLVR evals, interactive code sandboxes, and self-hosted clusters |

---

## 5. Quota & Scheduling Configuration

- **Suite 5 (Public Cloud API):** Default production scheduling across the live cluster with standard account quotas and zero special overrides.
- **Suites 1A, 1B, 4 (Dedicated Compute Lifecycle & Isolation):** Node A was cordoned (`cubeopscli node isolate`) so the 2-vCPU runtime control node did not contend with KVM compute; all guest VMs ran on Node B (`mcpu=64000`, `createConcurrent=8` default).
- **Suites 2 & 3 (Burst Concurrency & 150-VM Density):** Node B quota was set to its maximum validated guard (`mcpu=80000`, `mem=96000Mi`, `mvm=3000`, `createConcurrent=16`) per `Corevelos-runtime/tests/perf/cubebench.sh` guidelines, and restored to defaults immediately after completion.
- **Suite 2 Multi-Cloud (`suite2_multinode_burst.json`):** Both Node A and Node B were active and schedulable (`SchedulingDisabled=false`) with default quotas.

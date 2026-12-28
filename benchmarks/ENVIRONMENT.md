# Benchmark Environment Specification

All benchmark results in [`results/raw/`](./results/raw/) were collected live on **2026-12-14** against **Corevelos Runtime `v0.9.0-corevelos.7`** and **Corevelos Control Plane**.

---

## 1. Software Stack & Versions

| Component | Version / Ref | Notes |
| :--- | :--- | :--- |
| **Corevelos Runtime** | `v0.9.0-corevelos.7-amd64` | Commit `a0a014c6f38cc4f2bc7e3cd204ff76032b0ec1ac` (`2026-12-13T12:56:34Z`) |
| **Virtualization Engine** | Cloud Hypervisor / Kata-derived `containerd-shim-cube-rs` | Hardware KVM (`/dev/kvm`, KVM API v12) |
| **Guest OS Kernel** | `Linux 6.6.1199-0009-03_2.0.1` (`x86_64`) | Dedicated minimal kernel per MicroVM (`sha256:665d550c...`) |
| **Guest Agent (`envd`)** | `v0.5.11` / `v0.9.0-corevelos.7` | ConnectRPC over isolated TAP + `CubeProxy` |
| **Network Isolation** | `CubeVS` (eBPF virtual switch) + `CubeEgress` (L7 gateway) | Per-VM network namespace & eBPF enforcement |
| **Base Sandbox Image** | `sandbox-code:latest` (`sha256:467494c3...`) | Python 3.12, POSIX shell, `envd` (`1 GiB` CoW in Suite 1; `2 GiB` CoW in Suite 5) |
| **Harness Runtime** | Python `3.12.3` (stdlib only, zero external packages) | Keep-alive HTTP/HTTPS connections |

---

## 2. Public Cloud API Benchmark Environment (Suite 5)

| Parameter | Configuration |
| :--- | :--- |
| **Control-Plane Endpoint** | `https://api.corevelos.com` (public HTTPS, full API-key authentication & quotas) |
| **Direct Data-Plane Endpoint** | `https://49983-<sandboxId>.corevelos.com` (ConnectRPC with per-sandbox `e2b-traffic-access-token`) |
| **External Benchmark Client** | External US-East client over the public internet |
| **Default Template (`corevelos-base`)** | `1 vCPU / 2048 MiB RAM`, `2 GiB` writable NVMe `xfs` CoW layer, `sandbox-code:latest` |
| **Virgin Warm Pool (`SandboxWarmPool`)** | Pre-booted immutable `corevelos-base` KVM MicroVMs; single-tenant, claimed once, never recycled across tenants (custom templates/options fall back to cold NVMe `xfs` boots) |
| **Baseline Measured Client RTTs** | `GET /health` `77.1 ms` p50 · `GET /api/v1/sandboxes` `92.7 ms` p50 · `envd /health` `39.2 ms` p50 |

---

## 3. Self-Hosted Runtime Benchmark Environment (Suite 1)

Self-hosted runtime lifecycle benchmarks ran on a single cloud-hosted Linux KVM compute host with local NVMe XFS (`reflink=1`, `crc=1`) storage. Host CPU model, vCPU count, memory size, disk size, cloud provider, and region are intentionally not published.

The runtime control plane and compute host were connected over an encrypted private overlay network; all API timings include that network hop.

---

## 4. Storage Backend Evaluated

| Backend | Suites | Architecture | Best Fit |
| :--- | :--- | :--- | :--- |
| **`xfs` (`CubeCoW`)** | Suites 1A, 1B, 5 | Local NVMe XFS `reflink=1` (`FICLONE` instant metadata copy-on-write) | Ultra-low-latency AI agent loops, parallel SWE-bench/RLVR evals, interactive code sandboxes, and self-hosted clusters |

---

## 5. Quota & Scheduling Configuration

- **Suite 5 (Public Cloud API):** Default production scheduling across the live cluster with standard account quotas and zero special overrides.
- **Suite 1 (Self-Hosted Runtime Lifecycle):** Default runtime scheduling settings; no special production overrides were applied.

<div align="center">

<h1>Corevelos</h1>

<p>
  <strong>Open-Source MicroVM Sandbox &amp; Cloud PaaS Control Plane</strong>
</p>

<p>
  Hardware-isolated MicroVM sandboxes, app hosting, persistent volumes, snapshots, MCP, and the Velos AI coding agent — powered by <a href="https://github.com/Corevelos/Corevelos-runtime"><strong>Corevelos Runtime</strong></a>.
</p>

<p>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-Apache_2.0-2ea44f" alt="Apache 2.0 License" />
  </a>
  <a href="./CONTRIBUTING.md">
    <img src="https://img.shields.io/badge/PRs-Welcome-brightgreen" alt="PRs Welcome" />
  </a>
  <a href="https://github.com/Corevelos/Corevelos-runtime">
    <img src="https://img.shields.io/badge/Runtime-Corevelos--runtime-0969da" alt="Corevelos Runtime" />
  </a>
</p>

<p>
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#quickstart-self-hosting"><strong>Quickstart</strong></a> ·
  <a href="#production--enterprise-deployment"><strong>Production</strong></a> ·
  <a href="#architecture"><strong>Architecture</strong></a> ·
  <a href="#ecosystem"><strong>Ecosystem</strong></a> ·
  <a href="#contributing"><strong>Contributing</strong></a>
</p>

</div>

---

## Overview

**Corevelos** (`Corevelos/Corevelos`) is the open-source, self-hostable control plane and web dashboard for running hardware-isolated Linux MicroVMs and hosted applications on top of [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime).

It is engineered for **zero-friction self-hosting** and **production-grade security**:
- No external identity providers, no forced vendor accounts, no telemetry/phone-home, and no artificial feature paywalls.
- **Beginner-ready:** Interactive `./scripts/setup.sh` auto-generates strong credentials, detects your local runtime & TLS CA, pulls the prebuilt multi-arch image (`ghcr.io/corevelos/corevelos`), runs migrations, syncs host templates, and verifies everything with `./scripts/doctor.sh --live`.
- **CTO / Platform-ready:** Split Control Plane + Compute Fleet topology, automatic HTTPS overlay (`compose.caddy.yaml`), non-root container with SLSA build provenance, Redis multi-replica rate limits, and OpenTelemetry export.

---

## Features

- **Hardware-Isolated MicroVM Sandboxes & Parallel Evals:** Launch dozens to hundreds of concurrent Linux MicroVMs without global boot locks, with bounded parallel admission (`429` + `Retry-After`), generic key-value `metadata`, 200-row pagination, grouped **Runs / Metadata** views, one-click `bulk-kill`, stateful code kernels, command execution, interactive WebSocket terminals (PTY), binary/text file transfers + SSE `/files/watch`, live CPU/RAM metrics, post-restore CPU/RAM resize, `errorReason` diagnostics, and L7 egress policies.
- **Idle Auto-Pause, Transparent Wake & Private Previews:** Configurable inactivity auto-pause (`idleTimeoutSeconds`) resetting on real exec/PTY/files/preview activity, transparent wake-on-HTTP/WS/SDK with measured wake latency, abandoned-sandbox TTL reclaim (`pausedTtlSeconds`), private-by-default signed per-port preview URLs (`/api/v1/preview/:id/:port/*` with WebSocket/HMR proxying), and expiring single-sandbox scoped browser tokens (`cvs_...`) for embedding terminals/files safely in web frontends.
- **Templates, Snapshots & Live Persistent Volumes:** Automatic discovery & sync of `READY` runtime templates, custom MicroVM template builds (including **automatic guest-agent `envd` injection** for standard Docker/OCI images like SWE-bench, hotplug `maxCpu`/`maxMemory`, and `postStart`/`preStop` lifecycle hooks), live dirty-page snapshots with optional `ttlSeconds` expiration & rollback, and persistent volumes across MicroVMs.
- **App Hosting & 1-Click App Catalog:** Deploy web services and workers from Dockerfiles, Railpack, OCI images, GitHub repositories (with PR previews), or the built-in App Catalog — with encrypted environment variables, release rollbacks, and wildcard DNS out of the box.
- **Velos AI Agent (BYOC):** Built-in autonomous coding agent running inside an isolated sandbox using **your own LLM credentials** (Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama, vLLM, or any OpenAI-compatible endpoint — encrypted at rest with AES-256-GCM).
- **Streamable HTTP MCP (`/mcp`):** Connect Claude Code, Cursor, Codex, or any MCP client directly using a Corevelos API key (`cv_...`).
- **Developer Automation:** Project organization, scoped API keys with optional expiration and instant revocation, HMAC-signed lifecycle webhooks, and cron-scheduled sandbox runs.
- **Zero-IdP Self-Host Auth:** Local admin login (`scrypt` + `HttpOnly` cookie), API-key login mode, or loopback-only no-auth dev mode — with automatic first-boot bootstrap key generation.

---

## Quickstart (Self-Hosting)

Corevelos has two clean layers:
1. **Corevelos Runtime** ([`Corevelos-runtime`](https://github.com/Corevelos/Corevelos-runtime)) — runs on a Linux host (bare-metal KVM or standard cloud VM via PVM) to boot hardware-isolated MicroVMs (`CubeAPI :3000`, `CubeOps :3010`, `CubeProxy :443`).
2. **Corevelos Control Plane** (this repository) — runs via Docker Compose alongside PostgreSQL 17, serving the REST API, WebSocket PTY/preview proxy, MCP server, and web console.

### Prerequisites
- Docker Engine & Docker Compose v2
- A running [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime) node with at least one `READY` template (see the [Self-Hosting Guide](./docs/self-hosting.md#step-1-install-corevelos-runtime--build-a-starter-template) for the exact 2 commands)

### 1. Guided Setup (Recommended)

```bash
git clone https://github.com/Corevelos/Corevelos.git
cd Corevelos
./scripts/setup.sh
```

`./scripts/setup.sh` generates a strong URL-safe PostgreSQL password, auto-detects a local runtime and its `mkcert` CA certificate (`./certs/cube-ca.pem`), writes `.env` (`0600`), pulls the prebuilt multi-arch image (falling back automatically to a local Docker build if needed), starts PostgreSQL 17 + Corevelos, syncs runtime templates, and runs `./scripts/doctor.sh`.

Open **`http://localhost:8787`** in your browser to create your local admin account.

### 2. Verify End-to-End With One Command

```bash
./scripts/doctor.sh --live
```

This checks all 7 layers — Docker/PostgreSQL, Control Plane `/health`, CubeAPI auth, CubeOps, CubeProxy TLS/CA trust, `READY` templates, and boots a real MicroVM, runs a command inside it, and cleans it up.

### 3. Connect SDK, CLI, or Coding Agents (MCP)

```bash
export COREVELOS_API_URL="http://localhost:8787"
export COREVELOS_API_KEY="$(docker compose exec corevelos cat /data/bootstrap-api-key.txt)"
```

Connect MCP clients (Claude Code, Cursor, Codex, etc.) directly to:

```text
URL:           http://localhost:8787/mcp
Authorization: Bearer cv_...
```

---

## Production & Enterprise Deployment

For production teams running a dedicated control plane in front of one or more bare-metal / Kubernetes compute nodes:

- **Automatic HTTPS & WebSockets:** Launch with the built-in Caddy TLS overlay on any dedicated control-plane host:
  ```bash
  CADDY_DOMAIN=sandboxes.example.com CADDY_EMAIL=ops@example.com \
    docker compose -f compose.yaml -f compose.caddy.yaml up -d
  ```
- **Multi-Replica Rate Limiting:** Enable the Redis profile (`REDIS_URL=redis://redis:6379 docker compose --profile redis up -d`).
- **Immutable Supply Chain:** Multi-arch (`linux/amd64`, `linux/arm64`) images are built and attested with GitHub build provenance at `ghcr.io/corevelos/corevelos`.
- **Full Topology, Hardening & Backup Guide:** See [docs/self-hosting.md](./docs/self-hosting.md).

---

## Architecture

| Package / App | Description |
| :--- | :--- |
| `packages/contract` | Runtime-agnostic Zod schemas & TypeScript types (`@corevelos/contract`) |
| `packages/control-plane` | Reusable Fastify 5 control-plane plugins, services, ports, and PostgreSQL migrations |
| `packages/console-core` | Reusable React 19 UI kit, API hooks, and dashboard screens |
| `apps/api` | Standalone single-tenant control-plane server with local auth, runtime transport, template sync & BYOC Velos |
| `apps/console` | Standalone Vite 8 + TanStack Router dashboard SPA |

### Documentation

- [Self-Hosting Guide](./docs/self-hosting.md) — Single-server quickstart, split production architecture, Caddy TLS, custom CAs, backups, upgrades & troubleshooting
- [Architecture](./docs/architecture.md) — System topology, workspace packages, and extension ports
- [Parallel Evals & Batch Workloads](./docs/parallel-evals.md) — Running 50–250+ concurrent MicroVMs, admission control, and `bulk-kill`
- [Previews & Idle Lifecycle](./docs/previews-and-lifecycle.md) — Auto-pause/wake, signed preview URLs, and scoped browser tokens (`cvs_...`)
- [App Hosting](./docs/hosting.md) — Wildcard DNS, releases, encrypted env vars, and GitHub App previews
- [Velos AI Agent (BYOC)](./docs/velos-agent.md) — Encrypted Bring-Your-Own-Credentials LLM setup
- [MCP & API Keys](./docs/mcp-and-api-keys.md) — Expiring API keys (`cv_...`) and connecting Claude Code / Cursor / Codex to `/mcp`

---

## Ecosystem

- [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime) — Hardware-isolated MicroVM runtime (Apache 2.0)
- [**corevelos-sdk-typescript**](https://github.com/Corevelos/corevelos-sdk-typescript) — TypeScript/JavaScript SDK (Apache 2.0)
- [**corevelos-sdk-python**](https://github.com/Corevelos/corevelos-sdk-python) — Python SDK (Apache 2.0)
- [**corevelos-cli**](https://github.com/Corevelos/corevelos-cli) — Developer CLI (Apache 2.0)
- [**corevelos-mcp**](https://github.com/Corevelos/corevelos-mcp) — Local stdio / Streamable HTTP MCP bridge (Apache 2.0)

Need managed multi-region MicroVM infrastructure, multi-tenant organizations, SSO/SAML, team RBAC, per-tenant spend caps & usage attribution, consumption metering, or managed AI models? Check out **Corevelos Cloud** at [corevelos.com](https://corevelos.com).

---

## Contributing

Contributions are welcome under the **Apache License 2.0**. See [CONTRIBUTING.md](./CONTRIBUTING.md) for local development setup, tests, and DCO sign-off instructions.

## Security

Please report security vulnerabilities privately via GitHub Security Advisories — see [SECURITY.md](./SECURITY.md).

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).

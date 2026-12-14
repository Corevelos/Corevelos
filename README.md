<div align="center">

<h1>Corevelos</h1>

<p>
  <strong>Open-Source MicroVM Sandbox &amp; Cloud PaaS Control Plane</strong>
</p>

<p>
  Hardware-isolated MicroVM sandboxes, app hosting, persistent volumes, snapshots, MCP, and the Velos AI coding agent — powered by <a href="https://github.com/Corevelos/Corevelos-runtime"><strong>Corevelos Runtime</strong></a>.
</p>

<p>
  <a href="https://github.com/Corevelos/Corevelos/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/Corevelos/Corevelos/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-Apache_2.0-2ea44f?style=flat-square" alt="Apache 2.0 License" />
  </a>
  <a href="https://github.com/Corevelos/Corevelos-runtime">
    <img src="https://img.shields.io/badge/Runtime-Corevelos--runtime-0969da?style=flat-square" alt="Corevelos Runtime" />
  </a>
  <a href="https://corevelos.com">
    <img src="https://img.shields.io/badge/Cloud-corevelos.com-16C99C?style=flat-square" alt="Corevelos Cloud" />
  </a>
</p>

<p>
  <a href="#why-corevelos"><strong>Why Corevelos</strong></a> ·
  <a href="#use-cases"><strong>Use Cases</strong></a> ·
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#quickstart"><strong>Quickstart</strong></a> ·
  <a href="#architecture"><strong>Architecture</strong></a> ·
  <a href="./benchmarks/README.md"><strong>Benchmarks</strong></a> ·
  <a href="#documentation"><strong>Docs</strong></a> ·
  <a href="https://corevelos.com"><strong>Cloud</strong></a>
</p>

</div>

---

## Why Corevelos?

> **Traditional cloud VMs take minutes to boot, while fast-booting containers share the host kernel — so we built Corevelos to solve both and give AI agents and production apps a better place to live.**

Corevelos delivers hardware-isolated Linux MicroVMs with sub-second resume, a full REST API, a Streamable HTTP MCP server, and a web console — self-hosted on your own infrastructure.

- **Real VM isolation, container speed** — Every sandbox boots its own Linux kernel via KVM/PVM with live CPU/RAM hotplug and instant pause/resume.
- **Zero lock-in, zero telemetry** — Apache 2.0, local authentication built in, no forced third-party identity providers, and no phone-home.
- **Self-host or go managed** — Run on your own hardware in minutes, or launch managed multi-region MicroVMs immediately on [**corevelos.com**](https://corevelos.com).

---

## Use Cases

| Use Case | What Corevelos Gives You |
| :--- | :--- |
| **AI Coding Agents & Computer Use** | Give Claude Code, Codex, Cursor, or custom agents an isolated Linux shell or desktop over SDK or `/mcp`. |
| **Parallel Evals & RLVR Grading** | Launch 50–250+ concurrent MicroVMs for SWE-bench or code grading with bounded admission, metadata grouping, and one-click `bulk-kill`. |
| **Untrusted Code Execution** | Run LLM- or user-generated Python, JS, and shell code safely with live output streaming, file I/O, and strict egress rules. |
| **App Hosting & PR Previews** | Deploy Dockerfiles, Railpack repos, or OCI images with wildcard DNS, encrypted env vars, and zero-downtime rollbacks. |
| **Embedded Dev Environments** | Embed live browser terminals and signed private port previews into your own app using short-lived scoped tokens. |

---

## Features

- **MicroVM Sandboxes & Parallel Scale** — Boot dozens to hundreds of concurrent Linux VMs with live CPU/RAM sizing (`S`–`XXL`), WebSocket PTY terminals, file transfer/watch, and L7 egress policies. ([Parallel Evals](./docs/parallel-evals.md))
- **Auto-Pause, Transparent Wake & Private Previews** — Freeze idle sandboxes automatically, wake transparently on incoming HTTP/SDK traffic, and share signed per-port preview URLs. ([Previews & Lifecycle](./docs/previews-and-lifecycle.md))
- **Custom Templates, Snapshots & Volumes** — Build MicroVM templates from standard Docker/OCI images (with automatic guest-agent injection), roll back live snapshots, and mount persistent volumes across runs.
- **Built-In App Hosting & Catalog** — Ship web services and workers from GitHub, Dockerfiles, Railpack, or the 1-click App Catalog with wildcard DNS and release rollbacks. ([App Hosting](./docs/hosting.md))
- **Velos AI Agent (BYOC) & Native `/mcp`** — Run an autonomous coding agent in a sandbox using your own encrypted LLM keys (Anthropic, OpenAI, Gemini, OpenRouter, Ollama), or connect external MCP clients with a `cv_...` key. ([Velos Agent](./docs/velos-agent.md) · [MCP](./docs/mcp-and-api-keys.md))
- **Built-In Auth & Automation** — Local admin login (`scrypt`), expiring scoped API keys, HMAC-signed lifecycle webhooks, and cron-scheduled sandbox runs out of the box.

---

## Quickstart

> [!IMPORTANT]
> **Prerequisites:** Docker Engine + Docker Compose v2. Running [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime) requires **Linux** (KVM or any x86_64 cloud VM via PVM) or **Windows WSL2**; on **macOS**, run the Control Plane locally with Docker Desktop pointed at a remote Linux runtime host — or skip server setup completely on [**corevelos.com**](https://corevelos.com).

### 1. Start Corevelos Runtime & Build One Starter Template

On your Linux / WSL2 runtime host, install [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime/blob/main/docs/guide/quickstart.md) (`CubeAPI :3000`, `CubeOps :3010`, `CubeProxy :443`) and build one `READY` template (exact 2 commands in the [Self-Hosting Guide](./docs/self-hosting.md#step-1-install-corevelos-runtime--build-a-starter-template)).

### 2. Run Guided Setup

```bash
git clone https://github.com/Corevelos/Corevelos.git
cd Corevelos
./scripts/setup.sh
```

`./scripts/setup.sh` detects your runtime, validates `E2B_API_KEY` and CubeProxy TLS automatically (enabling `compose.host.yaml` on Linux when needed), pulls the prebuilt multi-arch image, runs migrations, and syncs your templates.

Open **`http://localhost:8787`** to create your local admin account.

### 3. Verify With a Live MicroVM Test

```bash
./scripts/doctor.sh --live
```

Checks Docker, `/ready`, runtime auth, TLS, and templates — then boots a real MicroVM, runs a command inside it, and cleans it up.

### 4. Connect SDK, CLI, or MCP Clients

```bash
export COREVELOS_API_URL="http://localhost:8787"
export COREVELOS_API_KEY="$(docker compose exec corevelos cat /data/bootstrap-api-key.txt)"
```

Point Claude Code, Cursor, Codex, or any Streamable HTTP MCP client at `http://localhost:8787/mcp` with header `Authorization: Bearer $COREVELOS_API_KEY`.

<details>
<summary><strong>Contributing / Local Source Development</strong></summary>

```bash
docker compose -f compose.dev.yaml up -d   # Postgres 17 on 127.0.0.1:5432
./scripts/setup.sh --dev                   # Writes validated local .env
pnpm install
pnpm run dev:api                           # API on http://127.0.0.1:8787
pnpm run dev:console                       # Console on http://localhost:5174
```

</details>

---

## Architecture

```text
SDK · CLI · MCP Clients · Web Console (:8787)
                      │
                      ▼
      ┌───────────────────────────────┐
      │   Corevelos Control Plane     │  ← This repo (API · Auth · Console · MCP · Hosting)
      │     Fastify 5 + Postgres 17   │
      └───────────────┬───────────────┘
                      │ CubeAPI (:3000) · CubeProxy (:443)
                      ▼
      ┌───────────────────────────────┐
      │       Corevelos Runtime       │  ← Linux KVM / PVM compute node(s)
      │  Hardware-Isolated MicroVMs   │
      └───────────────────────────────┘
```

<details>
<summary><strong>Monorepo Layout</strong></summary>

| Package / App | Responsibility |
| :--- | :--- |
| `packages/contract` | Runtime-agnostic Zod schemas & TypeScript types (`@corevelos/contract`) |
| `packages/control-plane` | Reusable Fastify 5 routes, services, ports, and PostgreSQL migrations |
| `packages/console-core` | Shared React 19 UI kit, API hooks, and dashboard views |
| `apps/api` | Standalone self-hosted API server with local auth, template sync, and BYOC Velos |
| `apps/console` | Standalone Vite 8 + TanStack Router dashboard SPA |

</details>

### Production Deployment

- **Automatic HTTPS (Caddy):** Run `CADDY_DOMAIN=sandboxes.example.com CADDY_EMAIL=ops@example.com docker compose -f compose.yaml -f compose.caddy.yaml up -d` on a dedicated control-plane host.
- **Multi-Replica Scaling:** Enable shared Redis rate limits via `REDIS_URL=redis://redis:6379 docker compose --profile redis up -d`.
- **Attested Multi-Arch Images:** Pull `ghcr.io/corevelos/corevelos:latest` (`linux/amd64` + `linux/arm64`) with GitHub build provenance attestations. See [docs/self-hosting.md](./docs/self-hosting.md) for backups, custom CAs, and upgrades.

> **Prefer managed infrastructure?** [**Corevelos Cloud (corevelos.com)**](https://corevelos.com) runs this open-core stack with managed multi-region MicroVMs, team workspaces, SSO/RBAC, usage metering, and managed AI models — no KVM servers to maintain.

---

## Ecosystem & Documentation

| Project | Description |
| :--- | :--- |
| [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime) | Hardware-isolated Linux MicroVM runtime (Apache 2.0) |
| [**corevelos-sdk-typescript**](https://github.com/Corevelos/corevelos-sdk-typescript) | TypeScript / JavaScript SDK (Apache 2.0) |
| [**corevelos-sdk-python**](https://github.com/Corevelos/corevelos-sdk-python) | Python SDK (Apache 2.0) |
| [**corevelos-cli**](https://github.com/Corevelos/corevelos-cli) | Developer CLI (Apache 2.0) |
| [**corevelos-mcp**](https://github.com/Corevelos/corevelos-mcp) | Local stdio / Streamable HTTP MCP bridge (Apache 2.0) |

### Documentation

- [Benchmarks & Reproducible Suite](./benchmarks/README.md) — Live KVM MicroVM lifecycle, burst scaling, 150-VM density, bare-host parity & Cloud PaaS benchmarks
- [Self-Hosting Guide](./docs/self-hosting.md) — Single-server setup, split production topology, Caddy HTTPS, custom CAs, backups & troubleshooting
- [Architecture](./docs/architecture.md) — System topology, packages, and extension ports
- [Parallel Evals](./docs/parallel-evals.md) — Concurrent MicroVMs, admission control, and `bulk-kill`
- [Previews & Lifecycle](./docs/previews-and-lifecycle.md) — Auto-pause/wake, signed preview URLs, and scoped browser tokens
- [App Hosting](./docs/hosting.md) — Wildcard DNS, releases, encrypted env vars, and GitHub previews
- [Velos AI Agent (BYOC)](./docs/velos-agent.md) — Encrypted Bring-Your-Own-Credentials LLM configuration
- [MCP & API Keys](./docs/mcp-and-api-keys.md) — Scoped API keys (`cv_...`) and connecting coding agents to `/mcp`
- [Agent Skills](./docs/agent-skills.md) — Portable `agentskills.io` playbooks via `npx skills add`, CLI, and MCP (`SEP-2640`)

---

## Contributing, Security & License

- **Contributing:** PRs welcome under Apache 2.0 — see [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, tests, and DCO sign-off (`git commit -s`).
- **Security:** Report vulnerabilities privately via GitHub Security Advisories — see [SECURITY.md](./SECURITY.md).
- **License:** [Apache License, Version 2.0](./LICENSE).

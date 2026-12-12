---
name: corevelos-self-hosting
description: Deploy, configure, verify, and troubleshoot self-hosted open-source Corevelos (`Corevelos/Corevelos` + `Corevelos/Corevelos-runtime`) using Docker Compose, `./scripts/setup.sh`, `./scripts/doctor.sh --live`, Caddy automatic HTTPS, optional Redis scaling, auth modes (`local`, `api-key`, `none`), built-in `/mcp`, and BYOC Velos LLM credentials. Use when installing, upgrading, or debugging a self-hosted Corevelos server. Do not use for creating sandboxes or apps on an already-running instance (`corevelos-runtime`, `corevelos-hosting`).
license: Apache-2.0
compatibility: Requires Docker Engine with Compose v2, Linux KVM/PVM or WSL2 for Corevelos Runtime, and network access to pull container images.
metadata:
  author: corevelos
  version: "1.0.0"
---

# Self-Hosting Corevelos Control Plane & Runtime

Use this skill for deploying and operating open-source Corevelos (`Corevelos/Corevelos`, Apache-2.0) on your own hardware or cloud VMs. Read [references/env-and-topology.md](references/env-and-topology.md) for environment variables, Compose overlays, and common failure diagnoses.

## 1. Prerequisites & Topology Choice

- **Runtime host (Linux KVM/PVM or Windows WSL2):** Runs **Corevelos Runtime** (`CubeAPI :3000`, `CubeOps :3010`, `CubeMaster :8089`, `CubeProxy :443`) with at least one `READY` starter template (e.g., `./scripts/build-resizable-template.sh --alias corevelos-base`).
- **Single-server quickstart:** Control Plane + Postgres 17 + Corevelos Runtime on one Linux host. Do **not** enable `compose.caddy.yaml` if CubeProxy already binds ports `80`/`443` on the same interface.
- **Split production topology:** Stateless Control Plane + Caddy HTTPS (`compose.caddy.yaml`) + managed Postgres 17 + optional Redis (`--profile redis`) over private VPC/WireGuard to a compute fleet running Corevelos Runtime.

## 2. Non-Interactive Setup & Live Verification

1. **Configure and start cleanly (agent-safe non-interactive mode):**
   ```bash
   ./scripts/setup.sh --non-interactive --yes
   ```
   Supply overrides via env vars (`E2B_API_URL`, `E2B_API_KEY`, `E2B_DOMAIN`, `PUBLIC_URL`). `setup.sh` verifies runtime auth, inspects CubeProxy TLS (staging private CAs into `./certs/cube-ca.pem` when needed), enables `compose.host.yaml` automatically on Linux when runtime binds loopback, writes `0600` `.env`, runs migrations, and syncs `READY` templates.
2. **Verify end-to-end with a real MicroVM boot:**
   ```bash
   ./scripts/doctor.sh --live
   ```
   Verifies Docker, `/ready`, runtime auth, TLS, templates, and boots/execs/kills a real MicroVM.
3. **Retrieve the first-boot API key (never print secrets in shared logs):**
   On first startup with zero keys, Corevelos writes a `0600` key to `$COREVELOS_DATA_DIR/bootstrap-api-key.txt` (or seeds deterministically from `COREVELOS_BOOTSTRAP_API_KEY`).

## 3. Auth Modes, Built-In `/mcp` & BYOC Velos Agent

- **Auth modes (`COREVELOS_AUTH_MODE`):**
  - `local` *(default)*: First-boot admin setup (`scrypt` + HMAC HttpOnly cookie + CSRF) plus `cv_...` API keys.
  - `api-key`: API-key login only (no local password accounts).
  - `none`: Loopback-only development mode (refuses non-loopback binds).
- **Streamable HTTP `/mcp`:** Enabled out of the box at `http://<host>:8787/mcp` (or `https://<domain>/mcp`) authenticated via `Authorization: Bearer cv_...` — zero external OAuth setup required. Supports `?profile=agent|sandbox|full`, `?read_only=true`, `?tools=...`, and the `SEP-2640` MCP Skills extension.
- **Velos AI Agent (BYOC):** Configure encrypted LLM credentials (`Anthropic`, `OpenAI`, `Google Gemini`, `OpenRouter`, or OpenAI-compatible `Ollama`/`vLLM`/`LiteLLM`) via **Console → Settings → Velos Agent LLM Credentials** or `VELOS_*` env fallbacks. Set an explicit `VELOS_ENCRYPTION_KEY` (`openssl rand -base64 32`) and persistent `COREVELOS_DATA_DIR` so AES-256-GCM credentials survive restarts. Set `VELOS_MCP_ALLOW_HOST=true` only in dev when reaching host-local inference servers.

## 4. Production Hardening & Operations

- **Automatic HTTPS (dedicated control-plane host):**
  ```bash
  CADDY_DOMAIN=sandboxes.example.com CADDY_EMAIL=ops@example.com \
    docker compose -f compose.yaml -f compose.caddy.yaml up -d
  ```
- **Multi-replica rate limiting:** Enable Redis via `REDIS_URL=redis://redis:6379 docker compose --profile redis up -d`.
- **Wildcard App Hosting:** Set `HOSTING_ENABLED=true`, `HOSTING_DNS_MODE=wildcard`, `HOSTING_DOMAIN`, `HOSTING_CONNECT_HOST`, and a 43+ char `HOSTING_EDGE_TOKEN` (no cloud DNS lock-in; `127.0.0.1.nip.io` works locally).
- **Local source development:** `docker compose -f compose.dev.yaml up -d && ./scripts/setup.sh --dev && pnpm install && pnpm run dev:api`. Never commit `.env` or secret files.

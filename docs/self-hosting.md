# Self-Hosting Guide

Deploy Corevelos on your own Linux server or cloud fleet with zero vendor lock-in, zero telemetry, and full Apache-2.0 source visibility.

Choose the track that matches your environment:
- [**Track 1: 5-Minute Single-Server Quickstart**](#track-1-5-minute-single-server-quickstart) — Fastest way to get started on one KVM/PVM Linux host.
- [**Track 2: Production & Enterprise Topology**](#track-2-production--enterprise-topology) — Split control plane + compute fleet, automatic HTTPS (Caddy), external Postgres/Redis HA, custom PKI, observability, and backups.
- [**Track 3: Local Source Development**](#track-3-local-source-development) — Hot-reload API + Vite console for contributors.

---

## Track 1: 5-Minute Single-Server Quickstart

### Step 1: Install Corevelos Runtime & Build a Starter Template

Corevelos boots hardware-isolated MicroVMs through [**Corevelos Runtime**](https://github.com/Corevelos/Corevelos-runtime) (bare-metal KVM on `x86_64`/`ARM64`, or any standard `x86_64` cloud VM via PVM).

1. Follow the [**Corevelos Runtime Quick Start**](https://github.com/Corevelos/Corevelos-runtime/blob/main/docs/guide/quickstart.md). By default, the one-click installer exposes:
   - **CubeAPI:** `:3000`
   - **CubeOps:** `:3010`
   - **CubeMaster:** `:8089`
   - **CubeProxy:** `:443` (`*.cube.app` with an auto-generated `mkcert` root CA)

2. Build at least one starter `READY` template on your runtime host (with dynamic hotplug ceilings so one template serves **S** `1 vCPU / 2 GB` through **XXL** `16 vCPU / 32 GB` on `x86_64`):

```bash
cubemastercli tpl create-from-image \
  --image cube-sandbox-int.tencentcloudcr.com/cube-sandbox/sandbox-code:latest \
  --cpu 1000 \
  --memory 2048 \
  --max-cpu 16000 \
  --max-memory 32768 \
  --writable-layer-size 2G \
  --expose-port 49999 \
  --expose-port 49983 \
  --probe 49999 \
  --allow-internet-access

# Wait until status is READY
cubemastercli tpl watch --job-id <job_id>
```

> **Tip:** You can also run `./scripts/build-resizable-template.sh --alias corevelos-base` on your runtime host to build, wait for `READY`, verify the replica `agent_version`/`shim_version`, and bind an alias in one step. Setting `max-cpu` and `max-memory` does not pre-allocate host CPU or RAM — each VM boots at its baseline (`1 vCPU / 2 GB`) and only hotplugs up when a larger size is requested.

### Step 2: Run Guided Setup

```bash
git clone https://github.com/Corevelos/Corevelos.git
cd Corevelos
./scripts/setup.sh
```

What `./scripts/setup.sh` does automatically:
1. Checks Docker Engine & Docker Compose v2 across Linux, macOS, and Windows (WSL2).
2. Generates a strong, URL-safe `POSTGRES_PASSWORD` (preventing special-character `DATABASE_URL` parse issues).
3. Auto-detects a local Corevelos Runtime on `:3000`/`:3010`, **live-verifies `E2B_API_KEY` authentication** against CubeAPI (prompting cleanly if CubeAPI requires a key instead of letting every page fail with `502`), and inspects CubeProxy `:443` to detect the live wildcard sandbox domain (`E2B_DOMAIN`, e.g., `cube.app` or `sandbox.example.com`).
4. Verifies CubeProxy TLS using standard system CAs first (skipping `NODE_EXTRA_CA_CERTS` for Let's Encrypt / public CAs), and when a private/mkcert CA is required, tests readable cross-OS CA candidates against CubeProxy and copies the verified CA into `./certs/cube-ca.pem` (`0644`).
5. On native Linux Docker Engine, automatically enables `compose.host.yaml` (via `COMPOSE_FILE=compose.yaml,compose.host.yaml`) if local CubeAPI binds loopback (`127.0.0.1:3000`) or is unreachable from the Docker bridge, avoiding `ECONNREFUSED`.
6. Writes `.env` with `0600` permissions (keeping `PUBLIC_URL`, `PUBLIC_API_URL`, and `CORS_ORIGIN` aligned), pulls the prebuilt multi-arch image (`ghcr.io/corevelos/corevelos:latest`) or builds `./Dockerfile` locally, runs migrations, syncs all `READY` runtime templates, and runs `./scripts/doctor.sh` (including `/ready` dependency checks).

> **Automation / CI:** Run `./scripts/setup.sh --non-interactive --yes` with environment overrides (`E2B_API_URL`, `E2B_API_KEY`, `E2B_DOMAIN`, `PUBLIC_URL`). Pass `--skip-runtime-check` only when pre-generating `.env` before CubeAPI auth is configured.

### Step 3: Verify & Open the Console

Run the 7-layer doctor including a real end-to-end MicroVM boot, guest command, and cleanup:

```bash
./scripts/doctor.sh --live
```

Open **`http://localhost:8787`** in your browser to create your local admin account.

---

## Track 2: Production & Enterprise Topology

For production workloads, separate the stateless Control Plane from your MicroVM Compute Fleet:

```text
Internet / Corporate VPN
         │  HTTPS (443)
         ▼
┌──────────────────────────────────────────────────────────┐
│  Control Plane Host (no KVM required)                    │
│  ┌──────────────┐   ┌───────────────────────────────┐    │
│  │ Caddy (TLS)  │──▶│ Corevelos Control Plane :8787 │    │
│  └──────────────┘   │  API · Console · MCP · PTY    │    │
│                     └──────┬─────────────┬──────────┘    │
│                            │             │               │
│                 Managed PostgreSQL 17   Redis (optional) │
└────────────────────────────┼─────────────┼───────────────┘
                             │ Private VPC / WireGuard
                             ▼
┌──────────────────────────────────────────────────────────┐
│  Compute Fleet (Corevelos Runtime — Bare-Metal / K8s)    │
│  • CubeAPI (:3000) + CubeOps (:3010)                     │
│  • CubeProxy (:443, *.sandbox.example.com)               │
│  • N KVM Compute Nodes (Cubelet + CubeHypervisor)        │
└──────────────────────────────────────────────────────────┘
```

### Automatic HTTPS With Caddy (`compose.caddy.yaml`)

On a dedicated control-plane host where ports `80` and `443` are free:

```bash
# In .env:
#   CADDY_DOMAIN=sandboxes.example.com
#   CADDY_EMAIL=ops@example.com
#   E2B_API_URL=http://10.0.1.10:3000
#   CUBEOPS_URL=http://10.0.1.10:3010
#   E2B_DOMAIN=sandbox.example.com
#   CUBE_SANDBOX_GATEWAY=dns    # when wildcard DNS resolves *.sandbox.example.com

docker compose -f compose.yaml -f compose.caddy.yaml up -d
```

`compose.caddy.yaml` automatically enables `TRUST_PROXY=true`, `AUTH_COOKIE_SECURE=true`, HTTP/3, Let's Encrypt TLS, unbuffered SSE streams, and WebSocket upgrades for PTY terminals and live previews.

> **Single-host note:** On an all-in-one host where Corevelos Runtime runs on the same machine, CubeProxy already binds ports `80` and `443`. Do not enable `compose.caddy.yaml` on that host unless CubeProxy is bound to a separate interface/IP.

### Pinning Container Releases & Supply-Chain Verification

Prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) are published to GitHub Container Registry with build provenance attestations:

```env
# Pin an immutable release tag or digest in .env:
COREVELOS_IMAGE=ghcr.io/corevelos/corevelos:v0.1.0
```

Verify image provenance with GitHub CLI:

```bash
gh attestation verify oci://ghcr.io/corevelos/corevelos:latest --owner Corevelos
```

### Custom CA / Corporate PKI Trust

Place any PEM-encoded root CA inside `./certs/` (for example, `./certs/cube-ca.pem`, readable `chmod 644`) and set:

```env
NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem
```

`./certs` is mounted read-only at `/certs` inside the non-root `node` container, and Corevelos merges the CA with Node's default roots so both internal runtime TLS and external HTTPS (webhooks, GitHub, LLM providers) validate cleanly.

### Authentication Modes

Set `COREVELOS_AUTH_MODE` in `.env`:

| Mode | Behavior |
| :--- | :--- |
| `local` *(default)* | Single local admin email/password (`scrypt` hashed in PostgreSQL) with `HttpOnly; SameSite=Lax` session cookies and double-submit CSRF protection. First boot opens the setup screen until one admin exists. |
| `api-key` | Browser dashboard signs in directly with any valid `cv_...` API key, sealed with AES-256-GCM in an `HttpOnly` cookie. |
| `none` | Pre-authenticated local operator mode. Strictly restricted to loopback (`127.0.0.1` / `::1`) unless `COREVELOS_ALLOW_INSECURE_NO_AUTH=true` is explicitly set. |

All modes accept `Authorization: Bearer cv_...` for REST, SDK, CLI, and `/mcp` traffic.

### SSH Access (Optional)

SSH is direct OpenSSH in the guest, exposed over CubeProxy's existing
WebSocket route (`wss://8081-<sandboxId>.<E2B_DOMAIN>`). There is no API SSH
gateway, no raw TCP port, and no host-port lookup to enable. To let customers
use `ssh`, `scp`, `sftp`, and local port forwarding:

1. Keep the normal wildcard DNS/TLS for `*.<E2B_DOMAIN>` → CubeProxy (already
   required for envd and previews). Restricted sandboxes use the existing
   CubeProxy traffic token (`GET /api/v1/sandboxes/{id}/preview-urls`); the
   CLI's `ssh-proxy` obtains it with normal API auth.
2. In the control-plane `.env`:
   ```bash
   SSH_ACCESS_ENABLED=true
   # Optional overrides (defaults shown):
   # SSH_ACCESS_WS_PORT=8081
   # SSH_ACCESS_PUBLIC_PORT=443
   # SSH_ACCESS_USERNAME=root
   ```
3. Use a template that includes the SSH overlay: the repository's first-party
   `base` (`corevelos-base`, the default runtime), `docker`
   (`corevelos-docker`), `opencode` (`corevelos-opencode`), `codex-cli`
   (`corevelos-codex-cli`), `swe-bench` (`corevelos-swe-bench`),
   `rlvr-code` (`corevelos-rlvr-code`), `desktop-cua`
   (`corevelos-desktop-cua`), `postgres-17` (`corevelos-postgres-17`), and
   `hosted-builder` (`corevelos-hosted-builder`) templates already expose
   `8081` and verify `sshd`/`websocat`. The prebuilt catalog templates are
   committed snapshots with the overlay; for any other image, install the
   overlay and commit a template as documented in
   [SSH Access](./ssh.md). Do not expose port `22`; it exists
   only inside the guest.
4. See the full [SSH Access guide](./ssh.md) for client usage
   (`corevelos sandbox ssh`, `sandbox ssh-proxy`, key grants), API, SDK, MCP,
   security, and lifecycle details.

No extra container port, firewall rule, or dedicated `ssh.*` DNS record is
needed. The legacy `SSH_GATEWAY_*` shared gateway and port `2222` are
deprecated and not part of a direct-WSS deployment.

### Multi-Replica Scaling, Observability & Backups

- **Redis rate limits (multi-replica):**
  ```bash
  REDIS_URL=redis://redis:6379 docker compose --profile redis up -d
  ```
- **External PostgreSQL:** Override `DATABASE_URL` in a compose override or run the container directly against RDS / Cloud SQL / self-managed Postgres 17.
- **OpenTelemetry:** Set `OTEL_EXPORTER_OTLP_ENDPOINT` (and optional `OTEL_EXPORTER_OTLP_HEADERS`) to export control-plane traces and metrics to Grafana Tempo, Datadog, Honeycomb, or Jaeger.
- **PostgreSQL backup:**
  ```bash
  docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-corevelos}" "${POSTGRES_DB:-corevelos}" \
    | gzip > "corevelos-backup-$(date +%Y%m%d%H%M%S).sql.gz"
  ```
- **Secrets persistence:** Back up the `corevelos_state` Docker volume (`/data/secrets.json`) or provide explicit `API_KEY_PEPPER`, `SESSION_SECRET`, and `VELOS_ENCRYPTION_KEY` via your secret manager (Vault, AWS Secrets Manager, SOPS).

### Security Posture Checklist

- Non-root container runtime (`USER node`), zero shell required for `HEALTHCHECK`.
- Internal cryptographic keys persisted at `0600` or injected from secret stores.
- Control plane binds `127.0.0.1:8787` by default unless fronted by Caddy or explicitly bound via `COREVELOS_BIND`.
- Restricted sandboxes (`exposure: "restricted"`, default) require per-sandbox CubeProxy traffic tokens on every port including `envd` (`49983`) and Jupyter (`49999`).
- SSH access rides the existing CubeProxy/Cloudflare WebSocket edge; no API
  SSH listener, public port `2222`, or node host-port exposure is involved.
  Keep the Cube host-port range (`20000–29999`) private.
- Zero telemetry, zero license server checks, zero external phone-home calls.

### Upgrading

Using prebuilt images:

```bash
git pull
docker compose pull
docker compose up -d
```

Building from source:

```bash
git pull
docker compose up -d --build
```

Database migrations run automatically on startup (`COREVELOS_AUTO_MIGRATE=true`).

---

## Track 3: Local Source Development

For contributors running the API and Vite console directly on their workstation:

```bash
# 1. Start local Postgres 17 (127.0.0.1:5432)
docker compose -f compose.dev.yaml up -d

# 2. Generate a validated root .env (auto-detects local CubeAPI auth, E2B_DOMAIN, and CA)
./scripts/setup.sh --dev

# 3. Install & run
pnpm install
pnpm run dev:api      # http://127.0.0.1:8787
pnpm run dev:console  # http://localhost:5174 (proxies /api, /health, and /ready to :8787)
```

---

## Troubleshooting

Run `./scripts/doctor.sh` first — it checks Docker Compose, `/health`, authenticated `/ready`, CubeAPI, CubeOps, CubeProxy TLS/SAN, and template inventory in seconds. Common issues:

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `502 Bad Gateway` (`upstream_unauthorized`) on `/api/v1/sandboxes` or `/api/v1/templates`, or `/ready` returns `503` with `reasons.cube: "unauthorized"` | CubeAPI has `CUBE_API_KEY` or `AUTH_CALLBACK_URL` enabled and rejected `E2B_API_KEY` (`HTTP 401/403`) | Set `E2B_API_KEY` in `.env` to match your runtime's API key (for one-click installs, check `/usr/local/services/cubetoolbox/.one-click.env`) and restart, or re-run `./scripts/setup.sh --force`. |
| `CubeAPI unreachable` from Docker while `curl 127.0.0.1:3000` works on host | On Linux, CubeAPI is bound to `127.0.0.1:3000` only, or host firewall blocks Docker bridge (`172.17.0.0/16`) | On Linux single-host installs, re-run `./scripts/setup.sh --host-network --force` (enables `compose.host.yaml`), or bind CubeAPI to `0.0.0.0:3000` (`CUBE_API_BIND=0.0.0.0:3000`) and allow Docker bridge traffic on ports `3000`, `3010`, `443`. |
| `ERR_TLS_CERT_ALTNAME_INVALID` / `no alternative certificate subject name matches` | `E2B_DOMAIN` does not match the wildcard certificate served by CubeProxy `:443` | Run `./scripts/doctor.sh` to see the live certificate's wildcard SAN, update `E2B_DOMAIN` in `.env` to match, and restart. |
| VMs create (`201`), but commands/files return `502` / `unable to verify the first certificate` | Container does not trust the runtime's private/`mkcert` root CA for `*.<E2B_DOMAIN>` | Copy your runtime root CA (e.g., `/root/.local/share/mkcert/rootCA.pem`) to `./certs/cube-ca.pem` (`chmod 644`), set `NODE_EXTRA_CA_CERTS=/certs/cube-ca.pem` in `.env`, and run `docker compose up -d`. |
| `0 READY templates` banner or `404: template ... not found` | Fresh runtime install has no built templates yet | Build a starter template with `cubemastercli tpl create-from-image ...` (see Track 1, Step 1), then click **Sync from runtime** in the Console. |
| `DATABASE_URL` parse error on container boot | `POSTGRES_PASSWORD` contains URL-reserved characters (`@`, `/`, `#`, `?`, `%`) | Use URL-safe alphanumeric characters (or run `./scripts/setup.sh`). |
| Caddy fails to bind ports `80`/`443` | CubeProxy is already running on the same host | Use `compose.caddy.yaml` on a separate control-plane host, or put Corevelos behind your existing reverse proxy. |

# Self-Hosted Corevelos Environment & Troubleshooting Reference

## 1. Key Compose Overlays

| Command | Use Case |
| --- | --- |
| `docker compose -f compose.yaml up -d` | Standard all-in-one Control Plane + Console + Postgres 17 |
| `docker compose -f compose.yaml -f compose.host.yaml up -d` | Native Linux host-network bridge when CubeAPI listens on `127.0.0.1:3000` |
| `docker compose -f compose.yaml -f compose.caddy.yaml up -d` | Dedicated Control Plane host with automatic Let's Encrypt HTTPS, HTTP/3, WebSocket PTY/preview upgrades, and unbuffered SSE |
| `docker compose --profile redis up -d` | Adds Redis for shared multi-replica rate limits (`REDIS_URL`) |
| `docker compose -f compose.dev.yaml up -d` | Loopback Postgres 17 (`127.0.0.1:5432`) for local source development |

## 2. Core Environment Variables

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 17 connection string |
| `COREVELOS_AUTH_MODE` | `local` (default), `api-key`, or `none` (loopback only) |
| `COREVELOS_DATA_DIR` | Persistent data dir for bootstrap secrets/keys (default `/data` in Docker) |
| `COREVELOS_BOOTSTRAP_API_KEY` | Optional deterministic initial `cv_...` API key |
| `E2B_API_URL` / `E2B_API_KEY` | Corevelos Runtime CubeAPI endpoint (`:3000`) and auth key |
| `CUBEOPS_URL` | Corevelos Runtime CubeOps endpoint (`:3010`) |
| `E2B_DOMAIN` | Wildcard sandbox domain served by CubeProxy (e.g., `cube.app` or `sandbox.example.com`) |
| `PUBLIC_URL` / `PUBLIC_API_URL` / `CORS_ORIGIN` | External console/API URLs (keep aligned; enables `SameSite=None; Secure` preview cookies on HTTPS) |
| `TRUST_PROXY` | Set `true` behind Caddy/nginx TLS termination |
| `SANDBOX_START_ADMISSION` | Enable bounded boot admission (`SANDBOX_START_CONCURRENCY`, `SANDBOX_START_QUEUE_MAX`) for parallel eval fleets |
| `HOSTING_ENABLED` / `HOSTING_DNS_MODE` / `HOSTING_DOMAIN` / `HOSTING_EDGE_TOKEN` | Built-in App Hosting with wildcard DNS (`wildcard`) and optional GitHub source builds (`HOSTING_BUILD_TEMPLATE`, `HOSTING_BUILD_RAILPACK_FRONTEND`) |
| `VELOS_ENCRYPTION_KEY` / `VELOS_TEMPLATE_ID` | AES-256-GCM key for BYOC LLM credentials and `opencode`-enabled Velos template ID |
| `MCP_PUBLIC_URL` / `MCP_ALLOWED_ORIGINS` | Canonical `/mcp` URL and optional trusted browser origins |
| `SSH_ACCESS_ENABLED` / `SSH_ACCESS_WS_PORT` / `SSH_ACCESS_PUBLIC_PORT` | Opt-in direct WebSocket SSH (`false` default); in-guest `websocat` bridge port (`8081`) and public WSS port (`443`) behind CubeProxy |
| `SSH_ACCESS_USERNAME` / `SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD` | Guest SSH login account (`root` OSS default; managed cloud `corevelos`, provisioned on first grant) and failed-login alert threshold (`1..1000`, default `5`) |

## 3. Troubleshooting Checklist

| Symptom | First Diagnostic & Fix |
| --- | --- |
| `502` or `ECONNREFUSED` to `:3000` on Linux | Enable `compose.host.yaml` (or re-run `./scripts/setup.sh`) when CubeAPI binds `127.0.0.1:3000` |
| TLS error contacting CubeProxy `:443` | Verify private/mkcert root CA is staged at `./certs/cube-ca.pem` (`0644`) and mounted via `NODE_EXTRA_CA_CERTS` |
| `/ready` fails after boot | Inspect `docker compose logs corevelos` and run `./scripts/doctor.sh` to isolate Postgres vs CubeAPI vs template sync |
| No templates listed | Confirm at least one `READY` template exists on the runtime host and trigger `POST /api/v1/templates/sync` |
| Velos fails to start | Confirm `VELOS_TEMPLATE_ID` points to a template with `opencode` installed and at least one BYOC provider credential is saved |
| Preview cookies fail over HTTP LAN | Ensure `PUBLIC_API_URL` matches the actual `http://` vs `https://` scheme used by clients |
| SSH returns `503 ssh_access_unavailable` | Set `SSH_ACCESS_ENABLED=true` in the control-plane env and redeploy; no raw TCP `22`/`2222` listener or `ssh.*` DNS record is needed |
| SSH grant fails `502 ssh_provisioning_failed` | Confirm the template is SSH-ready (`sshd` + `websocat :8081`); non-root mode also needs `useradd` and `apt`/`apt-get` when `sudo` is missing |
| SSH revoke/audit returns `409 sandbox_paused` | Resume the sandbox first; pausing drops active SSH sessions, and revocation must complete against a running guest |

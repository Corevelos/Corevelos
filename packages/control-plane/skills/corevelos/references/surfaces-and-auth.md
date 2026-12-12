# Corevelos Surfaces, Authentication & Error Reference

## 1. Environment Variables & Endpoints

| Variable | Applies To | Purpose & Default |
| --- | --- | --- |
| `COREVELOS_API_URL` | CLI, TS SDK, Python SDK | Control plane base URL. Defaults to `https://api.corevelos.com`. Non-loopback endpoints require HTTPS; loopback `http://127.0.0.1:8787` or `http://localhost:8787` is permitted for local/self-hosted dev. |
| `COREVELOS_API_KEY` | CLI, TS SDK, Python SDK, MCP HTTP | Project-scoped API key (`cv_<keyId>_<secret>`). Takes precedence over saved CLI sessions and is never written to disk by the CLI. |
| `COREVELOS_CONFIG_DIR` | CLI, local stdio MCP | Overrides saved config/session directory (default `$XDG_CONFIG_HOME/corevelos` or `$HOME/.config/corevelos`). |

## 2. Authentication Modes by Surface

### Hosted Streamable HTTP MCP (`/mcp`)
- **Cloud (`https://api.corevelos.com/mcp`):** Supports interactive OAuth consent (discoverable via `/.well-known/oauth-protected-resource/mcp`) and project-scoped `Authorization: Bearer cv_...` API keys.
- **Self-hosted (`http://<host>:8787/mcp` or `https://<domain>/mcp`):** Authenticates directly with `Authorization: Bearer cv_...` API keys (no external OAuth server required).
- **Connection narrowing via query parameters:**
  - `?profile=agent` *(default)* — Core sandbox, files, templates, automation, and project tools (excludes account billing reads).
  - `?profile=sandbox` — Sandbox lifecycle, execution, files, snapshots, volumes, previews, and egress policy.
  - `?profile=full` — Adds read-only billing tools where enabled (rejected for workload-scoped Velos tokens).
  - `?read_only=true` — Intersects selection with `readOnlyHint: true` tools only.
  - `?tools=list_sandboxes,get_sandbox` — Explicit comma-separated allowlist.
- **MCP Skills Extension (`SEP-2640`):** Servers advertise `capabilities.extensions["io.modelcontextprotocol/skills"]`, support `skills/list`, `skills/get`, and `resources/read` on `skill://<name>/<file>`, plus fallback tools `list_skills` and `get_skill`.

### Local Stdio MCP (`corevelos mcp start`)
- Launched by desktop/CLI coding agents via `corevelos mcp start [--profile ...] [--group ...] [--tool ...] [--read-only]`.
- Print ready-to-paste credential-free host config with:
  ```bash
  corevelos mcp config --client claude|cursor|windsurf|vscode
  ```
- Reuses `COREVELOS_API_KEY` or the saved interactive CLI session (`corevelos auth use <org_id>` switches organizations outside MCP).

### Developer CLI (`corevelos`)
- **Non-interactive automation:** Export `COREVELOS_API_KEY` (and `COREVELOS_API_URL` if self-hosted).
- **Human session:**
  ```bash
  corevelos auth configure --api-url https://api.corevelos.com
  corevelos auth login --no-browser
  corevelos auth status
  corevelos workspace list
  corevelos auth use <org_id>
  ```
- **Installing bundled Agent Skills from CLI:**
  ```bash
  corevelos skills list --json
  corevelos skills install [--global] [--skill <name>...] [--agent <target>...] [--dry-run] [--json]
  ```

### TypeScript & Python SDKs
- **TypeScript (`@corevelos/sdk`):** `new CorevelosClient({ apiBaseUrl, apiKey, maxRetries: 5 })` — auto-reads `COREVELOS_API_URL` and `COREVELOS_API_KEY`.
- **Python (`corevelos`):** `CorevelosClient(...)` (sync) or `AsyncCorevelosClient(max_connections=300, max_retries=5)` (async).
- **Single-sandbox browser tokens (`cvs_...`):** Mint via `POST /api/v1/sandboxes/:id/tokens` (`scopes`: `exec`, `pty`, `files`, `ports`) when embedding sandboxes in untrusted frontends; never expose master `cv_...` keys to browsers.

## 3. Common API Error Codes & Recovery

| HTTP | Code | Meaning & Safe Recovery |
| --- | --- | --- |
| `401` | `unauthorized` | Missing, expired, or revoked key/token. Re-authenticate or mint a new key; do not retry unchanged. |
| `402` | `payment_required` / `insufficient_funds` | Workspace funding or spend-cap block. Report blocked step and account state; do not retry unchanged. |
| `403` | `forbidden` / `scope_denied` | Identity lacks permission (e.g., project-bound API key calling org admin route, or scoped token outside granted scope). Stop and report required human action. |
| `404` | `sandbox_not_found` / `not_found` | Resource does not exist or belongs to another project/workspace. Verify ID and active project/org. |
| `409` | `conflict` / `kernel_busy` | Concurrent stateful kernel call or conflicting state transition. Wait/inspect state or use a separate sandbox. |
| `429` | `quota_exceeded` | Workspace concurrency/CPU/RAM/storage cap reached. Parse structured `quota` details (`corevelos-account`); do not retry unchanged or delete user resources without approval. |
| `429` | `rate_limited` / `admission_busy` | Transient rate limit or boot-queue saturation. Honor `Retry-After` header with jittered exponential backoff. |
| `502` / `503` | `network_policy_unconfirmed` / `template_capture_unconfirmed` | Upstream state unknown after write. Inspect current state before retrying; never resubmit capture with a new `idempotencyKey`. |

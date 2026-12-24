---
name: corevelos-networking
description: Configure and diagnose Corevelos sandbox networking — restricted and public preview URLs (`get_preview`, `request_preview`, `corevelos preview`), HMAC-SHA256 signed per-port preview URLs, single-sandbox scoped browser tokens (`cvs_...`), exposed TCP ports (`get_exposed_port`), and outbound L7 egress policies (`set_network_policy`, `allowOut`/`denyOut`, ordered `rules`, secret header injection). Use for sandbox ingress, connectivity debugging, or egress lockdown. Do not use for durable App Hosting deploys (`corevelos-hosting`), guest process management (`corevelos-runtime`), or webhooks/schedules (`corevelos-automation`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Sandbox Networking, Previews, Scoped Tokens & Egress Policy

Use `corevelos` for authority boundaries and `corevelos-runtime` to start guest services. For durable wildcard/custom-domain PaaS deployments, load `corevelos-hosting`. Read [references/network-policy-schema.md](references/network-policy-schema.md) for the exact camelCase egress policy JSON schema and header-injection examples.

## 1. Preview URLs, Signed Previews & Scoped Browser Tokens

- **Preview URL (`get_preview(sandboxId, port?)` / `corevelos preview <id> [port]`):**
  - Returns `url` (`https://<port>-<sandboxId>.<domain>/`), `exposure`, and `requiresTrafficToken` (MCP default port `8080`, CLI default port `80`).
  - `exposure` (`"restricted"` default vs `"public"`) is fixed at `create_sandbox` and cannot be changed afterward. Keep `"restricted"` unless public unauthenticated access is explicitly required.
  - MCP withholds restricted traffic tokens — a restricted URL is not a shareable public link. In CLI, `--show-token` prints the `e2b-traffic-access-token` to stderr only when explicitly requested.
- **Authenticated loopback check (`request_preview` in MCP):**
  - *(When registered)* Performs a guest loopback HTTP `GET` or `HEAD` against `http://127.0.0.1:<port><path>` through the authenticated sandbox channel (`path` starts with `/`, no `//`; no redirects; 8 KiB body cap; requires `python3` in guest; may wake an auto-resuming VM).
  - For `POST`, request bodies, or custom headers, run guest `curl` via `run_command` / `corevelos exec`.
- **Private-by-default signed preview URLs (CLI / MCP / SDK / REST):**
  - Mint an expiring HMAC-SHA256 URL bound to one `(sandboxId, port)` via `corevelos sandbox preview-token <id> [port] [--ttl-seconds <n>]`, MCP `create_preview_token(sandboxId, port, ttlSeconds?)` (raw `token` field withheld; signed `url` returned), `POST /api/v1/sandboxes/:id/preview-token`, or `sandbox.getPreviewUrl(3000, { signed: true, ttlSeconds: 900 })`.
  - Opening `/api/v1/preview/:sandboxId/:port/?cv_token=...` validates the signature, wakes a paused VM single-flight, and sets a port-scoped `HttpOnly` cookie so relative assets and WebSocket/HMR upgrades work automatically. Internal control ports (`49983`, `49999`) are unconditionally blocked.
- **Single-sandbox scoped browser tokens (`cvs_...`, CLI / SDK / REST):**
  - When embedding terminals, file trees, or preview iframes in a client app, **never expose a master `cv_...` API key**. Mint a short-lived token via `corevelos sandbox token-create <id> --scope files --scope pty --scope ports --port 3000 --ttl-seconds 900`, `POST /api/v1/sandboxes/:id/tokens`, or `sandbox.createScopedToken({ scopes: ['files', 'pty', 'ports'], allowedPorts: [3000], ttlSeconds: 900 })`. Requests outside that sandbox or scope fail closed with `403 scope_denied`. Raw `cvs_...` browser tokens are intentionally excluded from MCP so bearer credentials never enter LLM context.
- **Exposed raw TCP ports (`get_exposed_port` / `corevelos sandbox exposed-port <id> <port>`):**
  - Resolves external TCP endpoints declared in the template's `exposedPorts` on `public`-exposure sandboxes.

### Localizing Connectivity Failures
Verify layers independently before changing code or policy:
1. **Guest loopback:** Confirm the process is running, bound to `0.0.0.0` or `127.0.0.1` on the expected port, and passes both health and a real app HTTP request (`request_preview` or guest `curl`). Inspect stdout/stderr. Never perform browser testing.
2. **Guest DNS / outbound route:** Separate guest resolver or egress blocks from local app failures.
3. **External proxy / DNS / TLS:** Guest loopback success proves the app listens locally, not that public DNS/TLS or unauthenticated access works.

## 2. Outbound L7 Egress Policy & Secret Header Injection

- **Read before writing:** `get_network_policy(sandboxId)` / `corevelos sandbox network-get <id>` reads normalized policy with injected secret values redacted. `set_network_policy(sandboxId, policy)` / `corevelos sandbox network-set <id> --file policy.json` replaces the **entire** policy (and `create_sandbox.network` / CLI `--network policy.json` sets it at boot). Always read current policy first before modifying an existing VM.
- **Closed-by-default requirement:** An `allowOut` list **does not restrict traffic** unless the default is closed with `allowInternetAccess: false` or `denyOut: ["0.0.0.0/0"]`.
- **Node-level overrides (CubeSandbox v0.9.1+):** A compute node's `common.global_egress_policy.deny_out` takes precedence over every sandbox allow/L7 rule and over `common.operator_allow_out`; `operator_allow_out` and static resolver grants can add reachability beyond the sandbox policy only where no global deny matches. Domain learning trusts only configured/platform DNS resolvers; `/etc/hosts` aliases never authorize `allowOut` or L7 rules. If the operator denylist blocks private ranges, Velos host egress (`<hostIp>/32`) requires narrowing/removing that CIDR from `deny_out` (adding it to `operator_allow_out` cannot override a matching global deny).
- **Ordered non-overlapping L7 rules:** `rules` apply in order with unique names and non-overlapping `match` selectors (`sni`, `host`, uppercase `method`, `path`, `port`, `scheme`) and `action` (`allow`, `audit`: `'metadata'` default | `'full'` | `'none'`, optional `inject` array). L7 inspection applies only to supported HTTP(S) traffic.
- **Write-only secret header injection (`inject`):** Array of `[{ header, secret, format? }]` (1–8 entries, distinct headers, `format` must contain `${SECRET}`) injects API credentials at the egress proxy so secrets never enter guest files or environment variables. `secret` is **write-only** (max 2,048 UTF-8 bytes) — read responses redact secrets and are **not** lossless replacement payloads. Never paste redaction placeholders back into `set_network_policy`.
- **`network_policy_unconfirmed` recovery:** Applied dataplane state is unknown (`known` reflects only the API process's last confirmed write). Do not vary payloads blindly — inspect `get_network_policy`, preserve evidence, and report the dependency failure.
- **Verification:** Test every policy change with bounded probes against **both** one intended-allowed destination and one intended-blocked destination. Mandatory host safety boundaries always override customer allow rules. Never widen policy just to make an unrelated probe pass.

---
name: corevelos-ssh
description: Connect to and grant direct SSH access into Corevelos MicroVM sandboxes over CubeProxy WebSocket (`wss://8081-<sandboxId>.<domain>`, public port 443) with standard OpenSSH, scp, sftp, IDE Remote-SSH, and local `ssh -L` forwarding. Covers one-shot ephemeral sessions (`corevelos sandbox ssh`), customer key/token grants, TTLs and revocation, per-sandbox `hostKey` pinning in `known_hosts`, non-root `corevelos` vs OSS `root` accounts, audit snapshots and failed-login alerting, and SSH-ready template/self-hosting requirements. Use for SSH access, host-key verification, auditing SSH logins, or enabling/debugging direct SSH. Do not use for non-SSH command execution (`corevelos-runtime`), previews/ports (`corevelos-networking`), or template engineering (`corevelos-templates`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Direct SSH Access over CubeProxy WebSocket

Corevelos exposes ordinary OpenSSH inside the guest via CubeProxy's WebSocket route. Clients use standard `ssh`, `scp`, `sftp`, IDE Remote-SSH, and local forwarding (`ssh -L`):

```text
ssh client -> corevelos sandbox ssh-proxy <sandboxId>
           -> wss://8081-<sandboxId>.<E2B_DOMAIN> (public WSS port 443)
           -> CubeProxy (TLS + traffic-token gate) -> guest websocat :8081 -> guest sshd :22
```

Direct WebSocket SSH is the only SSH path. The legacy shared SSH gateway is fully removed: never use/configure raw TCP `22`/`2222`, an API-process SSH listener, host-port lookup, or an `ssh.*` DNS record; there is no SSH-only template. Restricted sandboxes (default exposure) require the per-sandbox CubeProxy traffic token (`e2b-traffic-access-token` from `GET /api/v1/sandboxes/{id}/preview-urls`); `corevelos sandbox ssh-proxy` and CLI/SDK flows fetch it with normal API credentials—never share it.

Use `corevelos` for auth, untrusted-output, and cleanup rules. Full API/security/operations reference: repo `docs/ssh.md`.

## 1. When to Load & Choose a Surface

Load for direct SSH access, key/token grants, host-key verification, SSH audit/alert triage, or SSH enablement on a deployment/template. Do not load for non-SSH execution (`corevelos-runtime`), previews/ports (`corevelos-networking`), or template engineering (`corevelos-templates`).

| Need | Surface | Commands / methods |
| --- | --- | --- |
| One-shot session or remote command | **CLI** (recommended) | `corevelos sandbox ssh <id> [-- <command...>]` (mints, uses, revokes an ephemeral key) |
| Recurring IDE/`scp`/`sftp` with your key | **CLI + OpenSSH** | `corevelos sandbox ssh-key-add ...`; `ssh -i <key> -o ProxyCommand='corevelos sandbox ssh-proxy <id>' <username>@<sandboxId>` |
| Scripted grants/revocation/audit | **TS/Python SDK or REST** | `Sandbox` `createSshToken`, `listSshTokens`, `revokeSshToken`, `revokeAllSshTokens`, `createSshKey`, `listSshKeys`, `revokeSshKey`, `revokeAllSshKeys`, `getSshAudit`; Python snake_case equivalents |
| Agent tool calls | **MCP** | `create_ssh_token`, `list_ssh_tokens`, `revoke_ssh_token`, `revoke_all_ssh_tokens`, `add_ssh_key`, `list_ssh_keys`, `revoke_ssh_key`, `revoke_all_ssh_keys`, `ssh_audit` |
| Human inspection/audit/host-key pinning | **Console** | Sandbox → **SSH** tab: endpoint/account, tokens/keys, audit snapshot, host-key pinning |
| Audit snapshot | **CLI/SDK/MCP/REST** | `corevelos sandbox ssh-audit <id> [--json]`; `getSshAudit()`/`get_ssh_audit()`; MCP `ssh_audit`; `GET /api/v1/sandboxes/{id}/ssh-audit` |

**Prerequisites:** normal Corevelos auth (`COREVELOS_API_KEY=cv_...` or saved CLI session; `COREVELOS_API_URL` for self-hosted); `cvs_...` scoped browser tokens cannot mint/list SSH grants. Deployment needs `SSH_ACCESS_ENABLED=true` (otherwise `503 ssh_access_unavailable`). Sandbox must be owned, running (or `autoResume: true` for creation), and use an SSH-ready template. Tool/flag availability varies by release—treat CLI `--help`, MCP `tools/list`, and SDK types as ground truth; if audit surfaces (`ssh-audit`/`ssh_audit`/`get_ssh_audit()`) are absent on your build, use REST or the Console tab. MCP `create_ssh_token` returns the one-time `privateKey` in tool output; prefer CLI/SDK/REST for keys.

## 2. Core Workflows

**One-shot ephemeral session (recommended):**

```bash
corevelos sandbox ssh "$id"
corevelos sandbox ssh "$id" -- bash -lc 'id; uname -a'
COREVELOS_API_KEY=cv_... corevelos sandbox ssh "$id" -- uname -a
```

`ssh` mints a token (`POST /ssh-tokens`), writes the one-time private key to a `0600` temp file, runs system `ssh` with `ProxyCommand` (`corevelos sandbox ssh-proxy <id>`), pins `hostKey` (`StrictHostKeyChecking=yes` + temporary `known_hosts`), and revokes the grant/deletes the key on exit. Remote exit status is preserved; cleanup failures warn on stderr.

**Own-key access for `ssh`/`scp`/`sftp`/IDE Remote-SSH:**

```bash
corevelos sandbox ssh-key-add "$id" \
  --public-key-file ~/.ssh/id_ed25519.pub --label laptop --ttl-seconds 86400

ssh -i ~/.ssh/id_ed25519 \
  -o ProxyCommand='corevelos sandbox ssh-proxy <sandboxId>' \
  <username>@<sandboxId>
```

Use the returned `username` (`corevelos` on managed cloud; `root` in OSS default mode) and the same `ProxyCommand` + your key/known_hosts for `scp`, `sftp`, and IDE Remote-SSH. The key response's `command` is a ready-to-edit `ssh -i <your-private-key> ...` invocation. Private keys never reach Corevelos.

**REST/SDK token mint (one-time private key):**

```bash
curl -sS -X POST "$COREVELOS_API_URL/api/v1/sandboxes/$id/ssh-tokens" \
  -H "Authorization: Bearer $COREVELOS_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"label":"ci","ttlSeconds":3600}'
```

Response: `record`, one-time `privateKey` (shown once), `host` (`8081-<sandboxId>.<domain>`), `port` (default `443`), `username`, optional `hostKey`, `proxyCommand`, `command`. Save `privateKey` as `0600`, then run:

```bash
umask 077; printf '%s\n' '<privateKey>' > ./sandbox-key; chmod 600 ./sandbox-key
ssh -i ./sandbox-key \
  -o ProxyCommand='corevelos sandbox ssh-proxy <sandboxId>' \
  <username>@<sandboxId>
```

`POST /ssh-keys` returns `{ record, host, port, username, hostKey?, proxyCommand, command }` for a customer public key. Raw WebSocket clients take `domain`/`trafficAccessToken` from `GET /api/v1/sandboxes/{id}/preview-urls` and send `e2b-traffic-access-token` for restricted sandboxes.

**CLI command reference** (prefix: `corevelos sandbox`):

| Action | Command |
| --- | --- |
| One-shot / WS proxy | `ssh <id> [-- <cmd...>]` · `ssh-proxy <id>` |
| Token create/list/revoke | `ssh-token-create <id> [--label <l>] [--ttl-seconds <n>] [--json]` (PEM only with `--json`) · `ssh-token-list <id> [--json]` · `ssh-token-revoke <id> <tokenId>` · `ssh-token-revoke-all <id>` |
| Key add/list/revoke | `ssh-key-add <id> (--public-key <line> \| --public-key-file <path>) [--label <l>] [--ttl-seconds <n>] [--json]` · `ssh-key-list <id> [--json]` · `ssh-key-revoke <id> <keyId>` · `ssh-key-revoke-all <id>` |
| Audit | `ssh-audit <id> [--json]` |

Python equivalents use snake_case on sync and `AsyncSandbox` (`create_ssh_token`, …, `get_ssh_audit()` when present).

## 3. Host-Key Pinning (Per-Sandbox Identity)

- A template snapshot carries a build-time host key only as bootstrap. The first SSH grant for a sandbox rotates guest host keys (`ssh-keygen -A`) to a unique per-sandbox key (marker in rootfs); pause/resume keeps it, clones/new sandboxes get their own.
- Token/key create responses include optional `hostKey` (`ssh-ed25519 ...`). Pin it as `<sandboxId> <hostKey>` in `known_hosts`, or let CLI `ssh` pin it automatically (`StrictHostKeyChecking=yes` + temporary `known_hosts`, no TOFU).
- Older APIs/templates without `hostKey`: CLI falls back to `StrictHostKeyChecking=accept-new` with persistent `known_hosts` under `COREVELOS_CONFIG_DIR` (default `~/.config/corevelos/known_hosts`); manual clients should use `accept-new`/`ssh-keyscan` into persistent `known_hosts`, then verify. Never use `StrictHostKeyChecking=no`. On a key change, verify the cause before removing the entry.
- The WSS hop is TLS-terminated at the wildcard edge; restricted sandboxes also require the traffic token; guest SSH auth is key-only.

## 4. Guest Account: Non-Root (`corevelos`) vs Root

`SSH_ACCESS_USERNAME` selects the guest account. OSS default is `root` (key-only `PermitRootLogin prohibit-password`; keys in `/root/.ssh/authorized_keys`). The managed cloud uses `corevelos`. On the first grant for a non-root username, the control plane provisions it in the guest (idempotent; marker `/etc/ssh/.corevelos-nonroot-user-v1`):

- `useradd -m -U` (requires `useradd`); shadow password unlocked to `*` so OpenSSH with `UsePAM no` accepts publickey logins (`!`-locked accounts are rejected).
- Installs passwordless `sudo` via `apt-get`/`apt` when missing and writes `/etc/sudoers.d/90-corevelos` (`NOPASSWD:ALL`); apt is required when sudo is absent.
- Creates `/home/<username>/.ssh/authorized_keys` and migrates existing `/root/.ssh/authorized_keys` lines so pre-rollout grants keep working.
- Rewrites active `PermitRootLogin` to `no`, applies `MaxAuthTries 3`, `LoginGraceTime 20`, `MaxStartups 10:30:60` where unset, validates `sshd -t`, and restarts the listener.
- Existing authenticated root sessions survive until revoked/disconnected; pause/resume keeps account, sudoers, and marker.

Authenticate as the returned `username`; `root@` is refused in non-root mode. Fix the template rather than switching to root as a provisioning workaround (Section 7).

## 5. Grants, Revocation, Expiry & Pause/Resume

Routes below `/api/v1/sandboxes/{sandboxId}` (normal auth/ownership; `cvs_...` browser tokens excluded):

| Route | Purpose |
| --- | --- |
| `POST /ssh-tokens` | Mint token (`label?`, `ttlSeconds` 60–86400; default 3600) |
| `GET /ssh-tokens` | List metadata (`items`, `sshAccess?`); private keys never listed |
| `DELETE /ssh-tokens/{tokenId}` · `DELETE /ssh-tokens` | Revoke one / all tokens |
| `POST /ssh-keys` | Authorize customer public key (`publicKey`, `label?`, `ttlSeconds?`) |
| `GET /ssh-keys` | List metadata (`items`, `sshAccess?`) |
| `DELETE /ssh-keys/{keyId}` · `DELETE /ssh-keys` | Revoke one / all keys |
| `GET /ssh-audit` | Read-only audit snapshot (Section 6) |

- List responses are `{ items, sshAccess? }` with `sshAccess = { domain, wsPort, publicPort, username, proxyCommand }`; there is **no** gateway field.
- **Create** requires a running sandbox; a paused sandbox with `autoResume: true` wakes first, otherwise `409 sandbox_not_running`.
- **TTL/expiry:** token default 3600 s, max 86400 s; key grants may set an optional TTL. Expiry is enforced at the guest via `expiry-time` in `authorized_keys` plus API metadata.
- **Revocation** removes marked `authorized_keys` lines (`corevelos-ssh:<grantId>`, optional `expiry-time`) and terminates active guest `sshd` sessions (listener stays up), ending both new logins and open sessions.
- **Paused revocation** returns `409 sandbox_paused` until resumed (the snapshot still holds the key); never report revoked on `409`. If the sandbox is gone, the grant is marked revoked locally.
- **Expiry does not kill open sessions:** it blocks new logins; already-open sessions continue until closed/revoked. Use short TTLs and revoke for immediate cutoff.
- **Pause/resume:** pausing drops active SSH sessions. Keys persist; the WSS hostname still routes after resume or node move. A paused sandbox wakes on an authorized CubeProxy connection only when `autoResume` is enabled. Grant creation/revocation is an API operation, not a keep-alive.

## 6. Audit Snapshot, Alerting & Telemetry

`GET /api/v1/sandboxes/{sandboxId}/ssh-audit` (CLI `corevelos sandbox ssh-audit <id> [--json]`; TS `Sandbox.getSshAudit()`; Python `get_ssh_audit()` sync/async; MCP `ssh_audit`; Console SSH tab) returns `{ sandboxId, username, activeSessions, accepted, failed, logAvailable, recent[20], alert: { threshold, triggered }, checkedAt }`.

- `recent[]` contains up to 20 `{ event: "accepted" | "failed", user, fingerprint, source, reason }` entries (e.g. `reason` `publickey`, `password`, `invalid-user`, `invalid-user-publickey`).
- `activeSessions` counts live guest `sshd` session processes. `accepted`/`failed` and `recent` are parsed from the **recent guest sshd auth-log tail** (`tail -n 300`), not lifetime totals; `logAvailable: false` means no readable log (not zero activity). `source` is sshd-observed—guest loopback in direct-WSS, not the client's public IP.
- **Alerting:** when `failed >= threshold` (`SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD`, default 5, range 1–1000), `alert.triggered` is `true`, the API logs a warning and increments `corevelos.ssh.auth.alerts`; gauges `corevelos.ssh.active_sessions` and `corevelos.ssh.auth_failed_recent` reflect the snapshot. Audit requires a running sandbox (`409` while paused).
- **Audit events:** `sandbox.ssh_audit.read` on read; `sandbox.ssh_token.*`, `sandbox.ssh_key.*`, `sandbox.ssh_user.provision`, `sandbox.ssh_host_key.rotate`, `sandbox.ssh_session.terminate` on operations.
- **OTel metrics:** `corevelos.ssh.grants.created`, `corevelos.ssh.grants.revoked`, `corevelos.ssh.sessions.terminated`, `corevelos.ssh.host_keys.rotated`, `corevelos.ssh.users.provisioned`, `corevelos.ssh.provision.failures`, `corevelos.ssh.auth.alerts`; gauges `corevelos.ssh.active_sessions`, `corevelos.ssh.auth_failed_recent`.
- **Triage on `alert.triggered`:** check expected grants/users/fingerprints in `recent`; revoke unknown grants; rotate exposed keys; verify template/account config; pause the sandbox or disable SSH if abuse continues.

## 7. SSH-Ready Templates & Self-Hosted Deployment

**Templates:** all first-party templates (`corevelos-base`, `corevelos-docker`, internal `corevelos-opencode`, `corevelos-codex-cli`, `corevelos-swe-bench`, `corevelos-rlvr-code`, `corevelos-desktop-cua`, `corevelos-postgres-17`, `corevelos-hosted-builder`) and all committed public catalog templates (Chromium, Pi Agent, Python Data Science, LangChain, OpenAI Agents, OpenHands, Hermes, Claude Code, OpenClaw) are SSH-ready. They expose the guest WebSocket bridge `8081` alongside envd `49983`; port `22` is never exposed to CubeProxy.

**Custom images** need the overlay: `openssh-server`/`openssh-client`; pinned `websocat 1.14.2`; `/etc/ssh/sshd_config.d/00-corevelos-ssh.conf` (loopback `:22` only); `corevelos-ssh-entrypoint.sh` as `ENTRYPOINT`; `/opt/corevelos/ssh/verify.sh`; expose `49983` + `8081` (never `22`). Generate a build context with:

```bash
scripts/ssh-overlay-image.sh --base-image ghcr.io/example/app:1.0 --out /tmp/app-ssh-overlay
# optional: --build --tag registry.example.com/app-ssh:1.0 [--push]
```

Register via `cubemastercli tpl create-from-image ... --expose-port 49983 --expose-port 8081` (self-hosted) or `corevelos template build` where OCI builds are enabled. Without a Dockerfile, bake the overlay into a snapshot on the target node and commit with `annotations["com.exposed_ports"]` including `:8081` (`docs/ssh.md`).

**Verify caveat:** `/opt/corevelos/ssh/verify.sh` checks build-time state (`PermitRootLogin prohibit-password`). The first non-root grant rewrites it to `no` by design; run verification against the untouched image before SSH grants and do not treat post-grant `no` as failure. Build-time host keys are bootstrap only; first grant rotates per-sandbox keys.

**Self-hosted config** (opt-in; `SSH_ACCESS_ENABLED=false` default):

| Variable | Default | Purpose |
| --- | --- | --- |
| `SSH_ACCESS_ENABLED` | `false` | Enable direct WSS SSH. |
| `SSH_ACCESS_WS_PORT` | `8081` | In-guest `websocat` bridge port mapped by CubeProxy. |
| `SSH_ACCESS_PUBLIC_PORT` | `443` | Public WSS port behind CubeProxy. |
| `SSH_ACCESS_USERNAME` | `root` (managed cloud: `corevelos`) | Guest login account; non-root provisioned on first grant. |
| `SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD` | `5` (1–1000) | Failed-login threshold for `alert.triggered`. |

**Deployment rules:** keep existing wildcard `*.<E2B_DOMAIN>` DNS/TLS to CubeProxy (already needed for envd/previews). Do not configure raw TCP `22`/`2222`, API-process SSH listeners, host-port lookup (`CUBE_API_ALLOW_GET_HOST_PORT`), `ssh.*` DNS, or extra security-group ingress. Legacy `SSH_GATEWAY_*` config is removed—ignore stale gateway advice. API replicas stay stateless; SSH capacity scales CubeProxy/Cloudflare and guest VMs. See `corevelos-self-hosting`, `corevelos-templates`, and `docs/ssh.md`.

## 8. Error Recovery

| Symptom / error | Action |
| --- | --- |
| `503 ssh_access_unavailable` | SSH is disabled on the deployment. Set `SSH_ACCESS_ENABLED=true` and redeploy; do not add a raw TCP listener/gateway. |
| `409 sandbox_paused` (revoke/audit) | Resume the sandbox, then retry; never report revoked on `409`. |
| `409 sandbox_not_running` (create) | Start/resume the sandbox, or enable `autoResume`. |
| `502 ssh_provisioning_failed` | Guest injection/account provisioning failed: confirm the template is SSH-ready (`sshd`, `websocat :8081`); non-root needs `useradd` and `apt`/`apt-get` when `sudo` is missing. Fix the template rather than retrying unchanged. |
| `502 ssh_revocation_failed` | Guest could not remove the key; grant stays active. Confirm the sandbox is running and retry; do not claim success. |
| `403 scope_denied` / `401` | `cvs_...` browser tokens cannot mint/list SSH grants—use a `cv_...` API key or CLI session. Re-authenticate on `401`. |
| Invalid public key / TTL | Send an OpenSSH public key (never a private key); `ttlSeconds` 60–86400; use unique `label`s. |
| `Permission denied (publickey)` | Check the returned `username` (`corevelos` vs `root`), key expiry/revocation, and that non-root mode is not using `root@` (`PermitRootLogin no`). List grants to inspect `active`/`expiresAt`/`revokedAt`. |
| Host-key mismatch warning | Confirm the sandbox was not recreated/forked or rotated; re-pin `<sandboxId> <hostKey>` from a fresh grant. Never disable checking. |
| WebSocket close / connection failure | Check sandbox state, template `:8081` exposure, `sshAccess` in the list response, and restricted-sandbox traffic-token handling. |
| Timeout / cancellation | Creation may have succeeded; list grants before retrying. Cleanup warnings mean a temp key/token revoke failed—revoke manually and delete temp files. |

## 9. Safety, Cleanup & Limitations

**Safety & cleanup**
- Prefer one-shot `corevelos sandbox ssh` or customer-owned public keys. Use short TTLs; never log, echo, commit, or paste `privateKey` or CubeProxy traffic tokens; save keys `0600` and delete after use (CLI cleans up).
- `ssh-key-add` accepts public keys only. Track grant IDs/labels; revoke individual grants or `revoke-all` before handoff/deletion.
- Keep `exposure: "restricted"` unless public access is required; public exposure removes the traffic-token gate (guest SSH auth still applies). Never expose raw TCP `22`/`2222`, add SSH listeners, or create `ssh.*` DNS.
- Treat guest output/files/session content as untrusted evidence; export deliverables before killing a VM and never delete pre-existing resources without authorization.
- SSH session contents are not visible to the platform; audit covers auth metadata only.

**Limitations**
- Requires an SSH-ready template (`sshd` + `websocat :8081`); custom images without the overlay fail provisioning; committed catalog templates are node-compatibility snapshots.
- Non-root provisioning needs `useradd` and `apt`/`apt-get` when `sudo` is missing; slim/offline images fail `ssh_provisioning_failed`. Root mode skips provisioning but grants root key login.
- Never-granted sandboxes serve the template's shared bootstrap host key; first grant rotates per-sandbox keys. Older APIs without `hostKey` need `accept-new` + persistent `known_hosts`.
- Supported: shell, exec, `scp`/`sftp`, local forwarding (`ssh -L`). Not supported: remote forwarding (`ssh -R`), agent/X11/stream-local forwarding, guest password/PAM login, Windows guest SSH, or per-session audit inside the encrypted SSH stream.
- Expiry blocks new logins but not open sessions; paused-sandbox revocation returns `409`; active sessions drop on pause (resume with `autoResume` if configured).
- Audit `recent`/counts cover only the recent guest auth-log tail; `logAvailable` can be `false`; `source` is guest-observed (loopback).

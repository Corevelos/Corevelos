# SSH Access Through the Shared Corevelos Gateway

Corevelos exposes a shared, token-authenticated SSH gateway for MicroVM sandboxes. Customers use ordinary `ssh`, `scp`, `sftp`, IDE remote SSH integrations, and local port forwarding (`ssh -L`) against one stable deployment hostname. Sandboxes themselves never receive public IPv4 addresses.

There is no guest Linux password login. Authentication happens at the gateway with either:

- a **short-lived per-sandbox token** used as the SSH username (the token begins with `cvssh_`), or
- a **customer-owned OpenSSH public key** registered for the sandbox, with the **sandbox ID as the SSH username**.

After authenticating the caller, the gateway resolves the sandbox's current internal destination and connects to the guest's `sshd` using a derived per-sandbox Ed25519 key. It then proxies shell, exec, SFTP subsystem, and local-forwarding channels.

## Why a gateway instead of public IPs

Corevelos' isolation model is per-MicroVM rather than per-sandbox public IPv4. Giving every VM a dedicated public address is expensive and makes the SSH endpoint change whenever a sandbox pauses, resumes, or moves. A shared gateway gives customers a stable endpoint and standard SSH semantics while the platform retains control of routing, credential lifetime, revocation, auditing, rate limiting, and idle lifecycle integration.

## Requirements

1. **Runtime host-port lookup:** Cube runtime must run with `CUBE_API_ALLOW_GET_HOST_PORT=true` (see the Corevelos Runtime one-click documentation). The gateway uses `GET /sandboxes/{id}/exposed-ports/22` to resolve the internal target. Keep node host ports (`20000–29999`) private; never expose them to the internet.
2. **SSH-ready template:** the template must run an OpenSSH server reachable on port 22, allow key login, and expose port 22. The first-party template is `corevelos-ssh` (`templates/ssh/`, alias `corevelos-ssh`). See [SSH template details](../templates/ssh/README.md) and [adding SSH to your own template](#adding-ssh-to-your-own-template).
3. **Gateway enabled in the control plane:** set `SSH_GATEWAY_ENABLED=true` and `SSH_GATEWAY_PUBLIC_HOST` (the hostname customers use). The gateway listens inside the API process; expose its TCP port through your firewall/load balancer.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SSH_GATEWAY_ENABLED` | `false` | Enables customer SSH token/key routes and the embedded gateway listener. |
| `SSH_GATEWAY_HOST` | `0.0.0.0` | Local bind address for the gateway listener. |
| `SSH_GATEWAY_PORT` | `2222` | Local listener port. |
| `SSH_GATEWAY_PUBLIC_HOST` | — | Public hostname clients put in SSH commands. Required when enabled. |
| `SSH_GATEWAY_PUBLIC_PORT` | `SSH_GATEWAY_PORT` | Public port, when a NAT or L4 proxy maps a different port. |
| `SSH_GATEWAY_UPSTREAM_USER` | `root` | Guest account the gateway uses after authentication. |
| `SSH_GATEWAY_UPSTREAM_PORT` | `22` | Guest `sshd` port that templates must expose. |
| `SSH_GATEWAY_SECRET` | `API_KEY_PEPPER` | Deployment secret for the deterministic gateway host key and per-sandbox gateway keys. Minimum 16 characters. |
| `SSH_GATEWAY_AUTH_FAILURE_LIMIT` | `20` | Failed authentication attempts allowed per remote IP per window. |
| `SSH_GATEWAY_AUTH_FAILURE_WINDOW_MS` | `60000` | Rate-limit window in milliseconds. |
| `SSH_GATEWAY_ACTIVITY_INTERVAL_MS` | `30000` | How often an open SSH connection touches sandbox activity. |

`SSH_GATEWAY_ENABLED` defaults to off. If it is enabled without a public host, configuration parsing fails at startup. Token/key creation returns `503 ssh_gateway_unavailable` when the gateway is disabled; listing and revoking existing grants still work.

## Quick start

1. Register the SSH-ready template on the Cube host (the template workflow prints a `cubemastercli tpl create-from-image ...` command). The image is `ghcr.io/corevelos/templates/ssh:v1` when published. The template is `corevelos-ssh`.
2. Enable the gateway on the API:

   ```bash
   SSH_GATEWAY_ENABLED=true
   SSH_GATEWAY_PUBLIC_HOST=ssh.example.com
   # Optional:
   # SSH_GATEWAY_PUBLIC_PORT=2222
   # SSH_GATEWAY_SECRET=<dedicated long random secret>
   ```
3. Make the gateway port reachable on your public TCP load balancer/firewall (`2222` by default). The reference `compose.yaml` publishes it on `127.0.0.1` by default; set `SSH_GATEWAY_BIND=0.0.0.0` for direct host exposure (with a firewall) or front it with an L4 TCP load balancer.
4. Create a sandbox from an SSH-ready template.
5. Mint a token (shown once) or register your public key:

   ```bash
   curl -sS -X POST "$COREVELOS_API_URL/api/v1/sandboxes/<sandboxId>/ssh-tokens" \
     -H "Authorization: Bearer $COREVELOS_API_KEY" \
     -H 'Content-Type: application/json' \
     -d '{"label":"laptop","ttlSeconds":3600}'
   ```

   The response contains `token`, `host`, `port`, `username` (the token), and a ready-to-run `command`. Connect with:

   ```bash
   ssh -p 2222 'cvssh_<...>'@ssh.example.com
   # or copy the returned `command`
   ```

   With the CLI:

   ```bash
   corevelos sandbox ssh-token-create <sandboxId> --label laptop --ttl-seconds 3600
   corevelos sandbox ssh <sandboxId> -- bash -lc 'ls -la'
   ```

   `corevelos sandbox ssh` uses the system `ssh` binary, mints a temporary token, and revokes it when the SSH process exits.

6. Copy files and use port forwarding normally:

   ```bash
   scp -P 2222 -i ~/.ssh/my_key 'cvssh_<...>'@ssh.example.com:/path/file .
   sftp -P 2222 'cvssh_<...>'@ssh.example.com
   ssh -N -p 2222 -o User=<sandboxId> -i ~/.ssh/my_key \
     -L 3000:127.0.0.1:3000 ssh.example.com
   ```

   The last example uses the public-key flow, where the username is the sandbox ID.

## Using customer public keys

Register an OpenSSH public key line with the sandbox:

```bash
corevelos sandbox ssh-key-add <sandboxId> \
  --public-key-file ~/.ssh/id_ed25519.pub --label laptop --ttl-seconds 86400
```

or with the API:

```bash
curl -sS -X POST "$COREVELOS_API_URL/api/v1/sandboxes/<sandboxId>/ssh-keys" \
  -H "Authorization: Bearer $COREVELOS_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"publicKey":"ssh-ed25519 AAAA... laptop","label":"laptop","ttlSeconds":86400}'
```

The SSH username for this grant is the sandbox ID:

```bash
ssh -i ~/.ssh/id_ed25519 -p 2222 '<sandboxId>'@ssh.example.com
```

The gateway verifies the signature for the registered key. The customer's private key never reaches Corevelos. By default key grants have no expiry; pass `ttlSeconds` to make them short-lived. Duplicate active key grants for the same sandbox are rejected with `409`.

Both key and token grants are per-sandbox. `DELETE` revokes them; individual grants can be listed with metadata (never plaintext tokens). A revoked, expired, or unknown grant cannot open a new gateway session; existing sessions are not cut mid-stream and stop when their connection ends.

## Idle lifecycle, pause, and auto-wake

- Opening an SSH connection counts as sandbox activity. The gateway touches activity at authentication and every `SSH_GATEWAY_ACTIVITY_INTERVAL_MS` while the client connection is open, and the guest `sshd` connection is kept alive.
- If the sandbox is paused when a customer authenticates:
  - with `autoResume: true`, the gateway's target preparation wakes the sandbox (subject to normal quota/billing checks) before opening the upstream SSH connection;
  - with `autoResume` disabled, authentication fails until the sandbox is resumed.
- The gateway always resolves the target for each new connection, so the customer-facing host/port is stable across pause/resume, restart, and node moves.
- Pause does not kill an existing gateway TCP connection. A connection that was established before the sandbox paused may be closed by the guest/VM; customers simply reconnect to the stable endpoint.

## API surface

All routes require normal ownership/authentication and are under `/api/v1/sandboxes/{sandboxId}`.

| Method and path | Body | Response |
| --- | --- | --- |
| `POST /ssh-tokens` | optional `{ "label"?: string, "ttlSeconds"?: 60–86400 }` | `201` with `record`, one-time `token`, `host`, `port`, `username`, `command` |
| `GET /ssh-tokens` | — | `200` `{ items, gateway? }` (`gateway` is `{ host, port }` when enabled) |
| `DELETE /ssh-tokens/{tokenId}` | — | `200` `{ "revoked": true }` |
| `DELETE /ssh-tokens` | — | `200` `{ "revoked": <count> }` |
| `POST /ssh-keys` | `{ "publicKey": string, "label"?: string, "ttlSeconds"?: 60–86400 }` | `201` with `record`, `host`, `port`, `username` |
| `GET /ssh-keys` | — | `200` `{ items, gateway? }` |
| `DELETE /ssh-keys/{keyId}` | — | `200` `{ "revoked": true }` |
| `DELETE /ssh-keys` | — | `200` `{ "revoked": <count> }` |

Grant summary fields are `id`, `sandboxId`, `label`, `createdAt`, `expiresAt`, `revokedAt`, `lastUsedAt`, and `active`. Key summaries also include `fingerprint` (`SHA256:...`). Token plaintext is returned only by `POST /ssh-tokens`; it is stored only as a SHA-256 hash.

Scoped single-sandbox browser tokens (`cvs_...`) cannot mint or list SSH grants: the route allowlist fails closed, and the service rejects scoped tokens as defense in depth.

### SDK and MCP surfaces

- **TypeScript SDK:** methods on a `Sandbox` handle: `createSshToken`, `listSshTokens`, `revokeSshToken`, `revokeAllSshTokens`, `createSshKey`, `listSshKeys`, `revokeSshKey`, `revokeAllSshKeys`.
- **Python SDK:** sync and async classes expose the matching snake_case methods: `create_ssh_token`, `list_ssh_tokens`, `revoke_ssh_token`, `revoke_all_ssh_tokens`, `create_ssh_key`, `list_ssh_keys`, `revoke_ssh_key`, `revoke_all_ssh_keys`.
- **CLI:** `corevelos sandbox ssh-token-create|ssh-token-list|ssh-token-revoke|ssh-token-revoke-all`, `corevelos sandbox ssh-key-add|ssh-key-list|ssh-key-revoke|ssh-key-revoke-all`, and `corevelos sandbox ssh`.
- **MCP tools:** `create_ssh_token`, `list_ssh_tokens`, `revoke_ssh_token`, `revoke_all_ssh_tokens`, `add_ssh_key`, `list_ssh_keys`, `revoke_ssh_key`, `revoke_all_ssh_keys`.

## Security model

- **No Linux password login.** The template sets `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `UsePAM no`, `PermitEmptyPasswords no`, and `AuthenticationMethods publickey`. The gateway rejects password, keyboard-interactive, hostbased, agent, X11, and remote-forwarding requests.
- **Two independent layers.** A customer must satisfy gateway authentication and then the guest sshd accepts only the gateway's derived per-sandbox key. No customer key is written into the guest image or shared between sandboxes.
- **Deterministic deployment keys.** The gateway host key and every per-sandbox upstream key are derived with HMAC-SHA256 (labeled, domain-separated) into Ed25519/OpenSSH key material. Nothing private is stored in PostgreSQL. Replicas sharing `SSH_GATEWAY_SECRET` present the same host key and can serve the same tokens; the database is the only shared grant state.
- **Per-boot host identity.** The template's image removes host keys at build time and generates them with `ssh-keygen -A` on first boot, so sandboxes do not share an SSH host identity.
- **Short-lived bearer tokens.** Tokens default to 1 hour (maximum 24 hours) and are shown once. Treat them like a password for that sandbox: they appear in the SSH username and may be visible in process lists or shell history on the client. Prefer customer public keys for long-lived access.
- **Rate limiting.** Failed credential attempts are limited per remote IP per gateway process (default 20 per 60 seconds). The limit is in-memory per replica; use the edge firewall for broader abuse protection.
- **Channel restrictions.** Shell, exec, SFTP subsystem, and client-initiated local TCP forwarding (`ssh -L`, direct-tcpip) are supported. Gateway-side remote forwarding (`ssh -R` / `tcpip-forward`), agent forwarding, X11, and UNIX-socket forwarding are rejected. The template sshd independently refuses remote forwarding and agent/X11.
- **No secrets in logs.** Structured logs carry event names, grant IDs, sandbox IDs, methods, and peer IPs, never token plaintext, passwords, or public-key material. Audit records record create/revoke and session open/close actions.
- **Rotation.** Changing `SSH_GATEWAY_SECRET` (or the `API_KEY_PEPPER` fallback) rotates the gateway host key and all gateway-to-guest derived keys. Existing known-hosts entries must be updated after rotation. Per-sandbox keys are re-derived and re-injected on the next connection.

### Local forwarding boundary

`ssh -L` lets an authenticated customer reach services inside the sandbox and, through the guest sshd's local forwarding, destinations the guest can reach. That is the normal SSH client-forwarding capability and is distinct from the gateway listening on its own network. `ssh -R` is disabled by both the gateway and the template.

## Operations

- **Process placement:** the gateway runs inside the control-plane API process. It does not expose sandbox node ports. Put an L4 (TCP) load balancer in front of `SSH_GATEWAY_PORT` on API replicas, or publish the port directly for a single-host deployment. Multiple replicas require the same `SSH_GATEWAY_SECRET` and shared PostgreSQL; no sticky sessions are needed.
- **Health and metrics:** failed authentication is counted per process and rate-limited. The gateway emits structured Pino events:
  `ssh.auth.accepted`, `ssh.auth.rejected`, `ssh.auth.rate_limited`, `ssh.auth.error`, `ssh.session.open`, `ssh.session.close`, `ssh.target.unavailable`, `ssh.client.error`, `ssh.upstream.error`, `ssh.forward.reject`, `ssh.channel.reject`, and `ssh.session.audit`.
  Each event includes only safe fields (method, reason, `grantId`, `sandboxId`, peer IP, or duration). Embedders can call `SshGateway.getStats()` for process-local counters: `activeConnections`, `activeUpstreams`, `connectionsTotal`, `authAcceptedTotal`, `authRejectedTotal`, `rateLimitedTotal`, and `channelsProxiedTotal`.
- **Audit:** mutations record `sandbox.ssh_token.create`, `sandbox.ssh_token.revoke`, `sandbox.ssh_token.revoke_all`, `sandbox.ssh_key.create`, `sandbox.ssh_key.revoke`, `sandbox.ssh_key.revoke_all`; gateway sessions record `sandbox.ssh_session.open` and `sandbox.ssh_session.close`. Audit details include grant ID, kind/label/fingerprint where relevant, peer IP, and session duration; no token plaintext.
- **Capacity:** SSH connections are independent TCP connections; size the API replicas and file descriptors for expected concurrent sessions. Each gateway session holds one upstream SSH connection to the guest.

## Adding SSH to your own template

Any OCI image based on CubeSandbox can be made SSH-ready by preserving the base `cube-entrypoint.sh` and adding:

1. `openssh-server` with `/etc/ssh/sshd_config.d/00-corevelos-ssh.conf` (key-only root login, no password/PAM, local TCP forwarding only, agent/X11/remote forwarding disabled).
2. `corevelos-ssh-entrypoint.sh`, which creates `/run/sshd`, generates host keys on first boot, starts `sshd -D -e` in the background, and `exec`s `/usr/local/bin/cube-entrypoint.sh`.
3. `EXPOSE 22` in the `Dockerfile` and port `22` in the template manifest/registration.

The template's copyable files and exact checklist are in [`templates/ssh/README.md`](../templates/ssh/README.md). The gateway's login assumes the guest allows root public-key auth by default; set `SSH_GATEWAY_UPSTREAM_USER` and the template's `AuthorizedKeysFile`/user setup if you choose a different account.

Hosted App Hosting, Velos, and Managed PostgreSQL templates may or may not be SSH-ready; only templates that expose port 22 and run an SSH daemon can be used with this gateway. `/api/v1/sandboxes/{id}/exposed-ports/22` must exist for the 30-second window in which the gateway resolves the target.

## Limitations

- Remote port forwarding (`ssh -R`), agent forwarding, X11, and SSH over TLS are not offered by this gateway.
- The gateway does not terminate TLS; use a TCP load balancer/firewall or expose the listener directly on a trusted network.
- The official `ssh` template is currently `linux/amd64` like its base image.
- Token/key creation requires the API gateway to be enabled. Existing tokens are not plaintext-recoverable from the database.
- Gateway key derivation is deployment-wide: changing the secret rotates keys for all sandboxes.

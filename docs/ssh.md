# SSH Access Through CubeProxy WebSocket Routes

Corevelos exposes **standard OpenSSH inside the guest** through CubeProxy's
existing WebSocket route. Customers use ordinary `ssh`, `scp`, `sftp`, IDE
remote-SSH integrations, and local port forwarding (`ssh -L`) against

```text
wss://<wsPort>-<sandboxId>.<E2B_DOMAIN>
```

(default `wsPort` 8081). There is no SSH gateway inside the API process, no
platform-derived guest key, no public port 2222, no per-sandbox public IPv4,
and no dedicated `ssh.*` DNS record. The wildcard sandbox domain used for envd
and previews already resolves through Cloudflare/CubeProxy to the sandbox's
current node.

For restricted sandboxes (the default exposure), the WebSocket handshake must
carry the sandbox's CubeProxy traffic token (`e2b-traffic-access-token`, from
`GET /api/v1/sandboxes/{id}/preview-urls`). `corevelos sandbox ssh-proxy` and
the SDK helpers obtain it with your normal API credentials.

## How it works

```text
ssh client ──ProxyCommand──▶ corevelos sandbox ssh-proxy <sandboxId>
                                   │  API auth → preview-urls traffic token
                                   ▼
                    wss://8081-<sandboxId>.<E2B_DOMAIN>  (Cloudflare → CubeProxy)
                                   │  TLS + traffic-token gate
                                   ▼
                    guest :8081 websocat ──▶ guest sshd :22
                                   │  OpenSSH public-key auth
                                   └─ /root/.ssh/authorized_keys
```

1. The sandbox template runs OpenSSH on `:22` (only inside the guest) and a
   WebSocket→TCP bridge on `:8081` (for example `websocat -b --exit-on-eof
   ws-l:0.0.0.0:8081 tcp:127.0.0.1:22`). The first-party templates
   `corevelos-docker` (`templates/docker/`), `corevelos-opencode`
   (`templates/opencode/`), and `corevelos-codex-cli`
   (`templates/codex-cli/`) include this overlay and expose `49983` + `8081`.
   There is no standalone SSH-only template; custom images add the same
   overlay (see [Adding SSH to a template](#adding-ssh-to-a-template)).
2. CubeProxy routes by the `<port>-<sandboxId>.<domain>` Host header to the
   current node's mapped guest port. Restricted sandboxes enforce the
   per-sandbox traffic token before upgrading the connection.
3. The control plane writes granted customer public keys (or short-lived
   ephemeral token keys) into the guest's `/root/.ssh/authorized_keys` through
   envd, as marked lines (`corevelos-ssh:<grantId>`, with optional
   `expiry-time`). Revocation removes the marked line.
4. OpenSSH in the guest authenticates the SSH client with that key. The API
   never terminates or proxies an SSH session; traffic is encrypted end-to-end
   between the SSH client and the guest `sshd`.

There is no guest Linux password login; `PasswordAuthentication`,
`KbdInteractiveAuthentication`, `UsePAM`, PAM, agent forwarding, X11, remote
forwarding, and tunnel devices are disabled in the template sshd. Local
forwarding (`ssh -L`), shell, exec, and SFTP subsystem are supported.

## Prerequisites

1. **CubeProxy wildcard DNS/TLS** for `*.<E2B_DOMAIN>` (already required for
   envd and previews). No new record is needed.
2. **SSH-ready template:** runs `sshd` on `22` (key-only root auth), an
   OpenSSH WebSocket bridge on `8081`, exposes ports `49983` and `8081`, and
   keeps `envd` on `49983`. The first-party `docker`, `opencode`, and
   `codex-cli` templates include it. `corevelos-base` (the stock Tencent
   `sandbox-code` image) and prebuilt external catalog images do **not** yet
   include the overlay. Port `22` is **not** exposed to CubeProxy.
3. **SSH access enabled in the control plane:**

   ```bash
   SSH_ACCESS_ENABLED=true
   # Optional overrides (defaults shown):
   # SSH_ACCESS_WS_PORT=8081
   # SSH_ACCESS_PUBLIC_PORT=443
   # SSH_ACCESS_USERNAME=root
   ```

   `E2B_DOMAIN`, `CUBE_SANDBOX_GATEWAY=dns`, and the normal wildcard
   CubeProxy/TLS setup already configure the public host suffix.
   `CUBE_API_ALLOW_GET_HOST_PORT` is **not** required for SSH.

   The legacy shared gateway (`SSH_GATEWAY_ENABLED`, `SSH_GATEWAY_PUBLIC_HOST`,
   `SSH_GATEWAY_SECRET`, host-port lookup, port publish) is deprecated and
   should remain off. It required API-to-node private-network access and a
   public raw TCP port, which does not fit split control-plane/compute
   deployments.

## Quick start

1. Use a template that includes the SSH overlay: the first-party `docker`
   (`corevelos-docker`), `opencode` (`corevelos-opencode`), or `codex-cli`
   (`corevelos-codex-cli`) images already expose `49983` and `8081` and probe
   `/health` on `49983`. The template workflow prints the exact
   `cubemastercli tpl create-from-image ...` command for each.
2. Create a sandbox from one of those templates (or your own overlaid image).
3. Use the CLI for a one-shot session:

   ```bash
   corevelos sandbox ssh <sandboxId>
   corevelos sandbox ssh <sandboxId> -- bash -lc 'ls -la'
   ```

   `sandbox ssh` mints a short-lived ephemeral key grant through
   `POST /api/v1/sandboxes/{sandboxId}/ssh-tokens`, writes the returned private
   key to a mode-`0600` temporary file, runs system `ssh` with a `ProxyCommand`
   that opens the authorized WebSocket (`corevelos sandbox ssh-proxy`), and
   revokes the grant and deletes the key when the SSH process exits. The remote
   exit status is preserved; cleanup failures warn on stderr.

4. To use your own key for repeated/IDE access:

   ```bash
   corevelos sandbox ssh-key-add <sandboxId> \
     --public-key-file ~/.ssh/id_ed25519.pub --label laptop --ttl-seconds 86400

   ssh -i ~/.ssh/id_ed25519 \
     -o ProxyCommand='corevelos sandbox ssh-proxy <sandboxId>' \
     root@<sandboxId>
   ```

   `ssh-proxy` fetches the sandbox's WSS endpoint and traffic token with your
   normal CLI session/API key and pipes stdio as binary WebSocket frames. The
   SSH destination hostname (`<sandboxId>`) is only a label for the
   `ProxyCommand`; `root` is the template guest account. For `scp`, `sftp`, and
   IDE Remote-SSH, use the same `ProxyCommand` (and `-i` key). `known_hosts`
   entries are per boot because the template generates guest host keys on first
   boot; use `StrictHostKeyChecking=accept-new` or manage keys per sandbox.

5. Programmatic clients:

   ```bash
   curl -sS -X POST "$COREVELOS_API_URL/api/v1/sandboxes/<sandboxId>/ssh-tokens" \
     -H "Authorization: Bearer $COREVELOS_API_KEY" \
     -H 'Content-Type: application/json' \
     -d '{"label":"ci","ttlSeconds":3600}'
   ```

   The response contains:

   - `record` — grant metadata (id, label, timestamps, expiry, active)
   - `privateKey` — one-time OpenSSH private key PEM (shown once; store it like
     a password)
   - `host` — `<wsPort>-<sandboxId>.<E2B_DOMAIN>` (for example
     `8081-abc123.sandbox.example.com`)
   - `port` — public WSS port (default `443`)
   - `username` — guest account (`root`)
   - `proxyCommand` — `corevelos sandbox ssh-proxy <sandboxId>`
   - `command` — `corevelos sandbox ssh <sandboxId>`

   Save `privateKey` to a `0600` file and run:

   ```bash
   ssh -i ./sandbox-key \
     -o ProxyCommand='corevelos sandbox ssh-proxy <sandboxId>' \
     root@<sandboxId>
   ```

   `POST /ssh-keys` returns `{record, host, port, username, proxyCommand,
   command}` for a customer-owned public key (the private key never leaves your
   machine); `command` is the ready-to-edit `ssh -i <your-private-key> ...`
   invocation.

   For raw WebSocket clients, obtain `domain` and `trafficAccessToken` from
   `GET /api/v1/sandboxes/{sandboxId}/preview-urls`, connect to
   `wss://<wsPort>-<sandboxId>.<domain>`, and send
   `e2b-traffic-access-token` when the sandbox is restricted.

   The CLI/SDK one-shot flow also works with an API key:

   ```bash
   COREVELOS_API_KEY=cv_... corevelos sandbox ssh <sandboxId> -- uname -a
   ```

## API surface

All routes require normal ownership/auth and are under
`/api/v1/sandboxes/{sandboxId}`.

| Method and path | Body | Response |
| --- | --- | --- |
| `POST /ssh-tokens` | optional `{ "label"?: string, "ttlSeconds"?: 60–86400 }` | `201` `{ record, privateKey, host, port, username, proxyCommand, command }` |
| `GET /ssh-tokens` | — | `200` `{ items, sshAccess?: { domain, wsPort, publicPort, username, proxyCommand } }` |
| `DELETE /ssh-tokens/{tokenId}` | — | `200` `{ "revoked": true }` |
| `DELETE /ssh-tokens` | — | `200` `{ "revoked": <count> }` |
| `POST /ssh-keys` | `{ "publicKey": string, "label"?: string, "ttlSeconds"?: 60–86400 }` | `201` `{ record, host, port, username, proxyCommand, command }` |
| `GET /ssh-keys` | — | `200` `{ items, sshAccess?: {...} }` |
| `DELETE /ssh-keys/{keyId}` | — | `200` `{ "revoked": true }` |
| `DELETE /ssh-keys` | — | `200` `{ "revoked": <count> }` |

Grant summary fields are `id`, `sandboxId`, `label`, `createdAt`, `expiresAt`,
`revokedAt`, `lastUsedAt`, and `active`. Token private keys are returned only
by `POST /ssh-tokens`; the database stores only a hash and the public key
fingerprint. Key grants keep the canonical public key and fingerprint. Scoped
single-sandbox browser tokens (`cvs_...`) cannot mint or list SSH grants.

### SDK and MCP surfaces

- **TypeScript SDK:** `Sandbox.createSshToken`, `listSshTokens`,
  `revokeSshToken`, `revokeAllSshTokens`, `createSshKey`, `listSshKeys`,
  `revokeSshKey`, `revokeAllSshKeys`, and `getPreviewUrls`.
- **Python SDK:** matching snake_case methods on sync and async sandbox
  classes.
- **CLI:** `corevelos sandbox ssh`, `sandbox ssh-proxy`,
  `sandbox ssh-token-create|list|revoke|revoke-all`,
  `sandbox ssh-key-add|list|revoke|revoke-all`.
- **MCP tools:** `create_ssh_token`, `list_ssh_tokens`, `revoke_ssh_token`,
  `revoke_all_ssh_tokens`, `add_ssh_key`, `list_ssh_keys`, `revoke_ssh_key`,
  `revoke_all_ssh_keys`.

## Lifecycle, pause/resume, activity

- **Grant creation** requires the sandbox to be running, except a paused
  sandbox with `autoResume: true` is woken first. If the sandbox is paused
  without auto-resume or otherwise not running, creation returns `409
  sandbox_not_running`; resume it first.
- **Revocation** removes the key from the guest's `authorized_keys`. If the
  sandbox is paused (its guest snapshot still contains the key), revocation
  returns `409 sandbox_paused` until it is resumed, so revocation is never
  reported successful while a usable key remains on disk. If the sandbox is
  gone, the grant is marked revoked locally.
- **TTL/expiry:** token grants default to `ttlSeconds=3600` (1 hour, maximum
  24 hours); customer key grants can set an optional TTL. Expiry is enforced in
  the guest by an `expiry-time` authorized_keys option in addition to API
  metadata checks; token records store only a hash of the private key.
- **Pause/resume:** active SSH connections are TCP sessions through CubeProxy;
  pausing the sandbox drops them. Guest keys persist across pause/resume, and
  the same WSS hostname works after resume or a node move (CubeProxy resolves
  the sandbox's current route). A paused sandbox wakes on an authorized
  CubeProxy connection only when `autoResume` is enabled; otherwise resume it
  before reconnecting.
- **Activity:** SSH traffic reaches the sandbox through its mapped guest port
  on the node, so normal node/CubeProxy pause/resume and idle policy apply. The
  API does not proxy SSH traffic and does not touch activity per connection;
  creating or revoking a grant is an API operation, not a keep-alive.
- **Revocation semantics:** revoking or expiring a key blocks new SSH logins;
  already-open sessions are not terminated mid-stream. Use short TTLs for
  temporary access.

## Security model

- **End-to-end SSH:** OpenSSH client ↔ guest `sshd`; the API never sees or
  terminates an SSH session. Cloudflare/CubeProxy TLS protects the WSS hop to
  CubeProxy, which forwards WebSocket frames to the guest bridge; after the WS
  upgrade the payload is the SSH protocol.
- **No platform-derived guest keys:** the API never writes a deployment-derived
  root key into guests. It writes only a granted customer public key or an
  ephemeral token public key, marked `corevelos-ssh:<grantId>`, and removes it
  on revoke. There is no `SSH_GATEWAY_SECRET` or key derived from
  `API_KEY_PEPPER` in this path.
- **Guest sshd hardening:** key-only authentication, no Linux password/PAM,
  root `prohibit-password`, no agent/X11/remote forwarding, local forwarding
  only, `StrictModes yes`, `PermitUserEnvironment no`, bounded auth tries and
  login grace; per-boot host keys are generated (the image removes build-time
  keys).
- **Edge gates:** restricted sandboxes require the CubeProxy traffic token for
  the WSS handshake (as for every exposed port). Do not share that token or
  `cvs_...` browser tokens. Sandboxes with public exposure allow the WSS
  endpoint without the token; SSH auth is still required by the guest.
- **Credentials:** token private keys are shown once; store them like
  passwords and prefer ephemeral one-shot sessions or your own public keys.
  Customer private keys never reach Corevelos. Token/key grant creation and
  revocation are audit-logged (`sandbox.ssh_token.*`, `sandbox.ssh_key.*`);
  SSH session contents are not visible to the platform.
- **Host identity:** because guest host keys are per-boot, automate
  `known_hosts` by sandbox lifecycle or use `StrictHostKeyChecking=accept-new`;
  a recreated sandbox legitimately has a new host key. TLS to the sandbox
  domain is terminated at the Corevelos edge (wildcard certificate).
- **Rate limiting:** guest `sshd` enforces limited authentication attempts
  (`MaxAuthTries`, `LoginGraceTime`) and the Cloudflare/CubeProxy edge gates
  connection floods; there is no API-process SSH listener or per-IP gateway
  bucket to size.
- **Forwarding boundary:** `ssh -L` uses the guest sshd's local forwarding to
  reach destinations visible to the guest; `ssh -R`, agent forwarding, X11,
  and stream-local forwarding are rejected. Internal envd ports `49983` and
  `49999` follow the normal preview/exposure rules and are never part of the
  SSH bridge.

## Operations

- **No gateway deployment:** SSH uses the existing CubeProxy/wildcard edge
  topology; API replicas remain stateless HTTP servers and need no extra TCP
  listener, port publish, security-group ingress, host-port lookup, or SSH keys.
  Remove legacy `KAMAL_SSH_PUBLISH`, `SSH_GATEWAY_*`, and any DNS-only `ssh.*`
  record.
- **Response headers/statuses:** grant and list routes keep the standard API
  auth and error envelope (`403`, `409`, `502` for guest injection/removal
  failure, `503` when SSH access is disabled).
- **Diagnostics:** API logs/audits carry only grant IDs, labels, fingerprints,
  and statuses — never private keys or token plaintext. Client failures are
  visible in `corevelos sandbox ssh-proxy` stderr and guest `sshd` logs.
- **Scaling:** increasing active SSH sessions scales CubeProxy/Cloudflare and
  guest VM capacity, not the API process. WebSocket upgrades are forwarded by
  CubeProxy's existing HTTP/WS path.
- **Template changes:** see [Adding SSH to a template](#adding-ssh-to-a-template).
- **Legacy gateway:** `SSH_GATEWAY_ENABLED` and `packages/control-plane/src/ssh/gateway.ts`
  remain in the tree only for explicit legacy single-host experiments; they are
  deprecated, require API-to-node host-port reachability (which fails in split
  multi-cloud topologies), and are not used when `SSH_ACCESS_ENABLED=true`.

## Adding SSH to a template

The overlay is deliberately small and copied into each first-party
template (`templates/docker/guest/`, `templates/opencode/guest/`,
`templates/codex-cli/guest/`):

1. Keep `envd` and `/usr/local/bin/cube-entrypoint.sh` on `49983` (the stock
   CubeSandbox base contract).
2. Install `openssh-server` + `openssh-client` and a pinned static `websocat`
   (`v1.14.2`, SHA-256
   `cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84`).
3. Copy `00-corevelos-ssh.conf` to
   `/etc/ssh/sshd_config.d/00-corevelos-ssh.conf` (lexically first; sshd listens
   only on `127.0.0.1:22`), `corevelos-ssh-entrypoint.sh` to
   `/usr/local/bin/`, and `verify-ssh.sh` to `/opt/corevelos/ssh/verify.sh`.
4. Create `/run/sshd` and `/root/.ssh/authorized_keys` (`0700`/`0600`), validate
   with `ssh-keygen -A && sshd -t`, and remove those build-time host keys from
   the image.
5. Set `ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]`
   (the wrapper starts `sshd` + `websocat` and `exec`s the stock entrypoint),
   expose `49983` and `8081` (never `22`), and add `/opt/corevelos/ssh/verify.sh`
   to the template verification command.

A template created this way has its host key generated when the template
snapshot is first built; sandboxes cloned from that template share that
template's host key. Per-sandbox host-key rotation (API-driven regeneration on
first grant) is not implemented yet.

## Limitations

- Requires an SSH-ready template with a guest `sshd` and a WebSocket bridge on
  the configured `wsPort`. First-party `corevelos-docker`,
  `corevelos-opencode`, and `corevelos-codex-cli` include it; `corevelos-base`
  and the prebuilt external catalog images (Chromium, Pi Agent, Data Science,
  LangChain, OpenAI Agents, OpenHands, Hermes, Claude Code, OpenClaw) do not
  yet include the overlay and require a rebuild or custom template.
- Guest login account is the configured root account (`SSH_ACCESS_USERNAME`,
  default `root`); other guest users need matching template `authorized_keys`
  setup.
- SSH host keys are generated once per template build (CubeSandbox templates
  are memory/rootfs snapshots, so sandboxes cloned from the same template
  restore that template's host key). Use `StrictHostKeyChecking=accept-new`
  or manage `known_hosts` per template; do not treat the host key as a
  per-sandbox identity. The WSS hop is TLS-authenticated to the Corevelos
  wildcard domain and, for restricted sandboxes, gated by the per-sandbox
  traffic token.
- Token/key creation and revocation require a running sandbox (auto-resume
  excepted for creation); revoking while paused returns `409` until resumed.
  Revocation does not terminate active sessions.
- No Windows guest SSH, no remote forwarding/agent/X11, no SSH-over-TLS
  termination at the API, and no per-session platform audit inside the
  encrypted SSH stream.
- `ssh-proxy` needs the Corevelos CLI with API credentials to fetch the WSS
  endpoint/traffic token; for public-exposure sandboxes a raw WebSocket client
  can connect directly if the sandbox is public.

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
                                   ├─ /home/<username>/.ssh/authorized_keys  (non-root account)
                                   └─ /root/.ssh/authorized_keys             (default root mode)
```

1. The sandbox template runs OpenSSH on `:22` (only inside the guest) and a
   WebSocket→TCP bridge on `:8081` (for example `websocat -b --exit-on-eof
   ws-l:0.0.0.0:8081 tcp:127.0.0.1:22`). The first-party templates
   `corevelos-base` (`templates/base/`, the default Base runtime),
   `corevelos-docker` (`templates/docker/`, also Hosted Docker Runtime),
   `corevelos-opencode` (`templates/opencode/`), `corevelos-codex-cli`
   (`templates/codex-cli/`), `corevelos-swe-bench` (`templates/swe-bench/`),
   `corevelos-rlvr-code` (`templates/rlvr-code/`), `corevelos-desktop-cua`
   (`templates/desktop-cua/`), `corevelos-postgres-17`
   (`templates/postgres-17/`), and `corevelos-hosted-builder`
   (`templates/hosted-builder/`) include this overlay and expose `8081` (plus
   their normal ports). There is no standalone SSH-only
   template; custom images add the same overlay (see
   [Adding SSH to a template](#adding-ssh-to-a-template)).
2. CubeProxy routes by the `<port>-<sandboxId>.<domain>` Host header to the
   current node's mapped guest port. Restricted sandboxes enforce the
   per-sandbox traffic token before upgrading the connection.
3. The control plane writes granted customer public keys (or short-lived
   ephemeral token keys) into the configured guest account's
   `authorized_keys` through envd, as marked lines
   (`corevelos-ssh:<grantId>`, with optional `expiry-time`). The account is
   `root` (`/root/.ssh/authorized_keys`) by default; a non-root
   `SSH_ACCESS_USERNAME` (the managed cloud uses `corevelos`) is provisioned
   in the guest on the first grant under `/home/<username>/.ssh/authorized_keys`
   with passwordless sudo and `PermitRootLogin no`. Revocation removes the
   marked line.
4. OpenSSH in the guest authenticates the SSH client with that key. The API
   never proxies SSH payloads; traffic is encrypted end-to-end between the SSH
   client and the guest `sshd`. Grant revocation removes marked keys and sends
   a guest-side control command that terminates all active authenticated SSH
   sessions on the sandbox, leaving the listener running.

There is no guest Linux password login; `PasswordAuthentication`,
`KbdInteractiveAuthentication`, `UsePAM`, PAM, agent forwarding, X11, remote
forwarding, and tunnel devices are disabled in the template sshd. Local
forwarding (`ssh -L`), shell, exec, and SFTP subsystem are supported.

## Prerequisites

1. **CubeProxy wildcard DNS/TLS** for `*.<E2B_DOMAIN>` (already required for
   envd and previews). No new record is needed.
2. **SSH-ready template:** runs `sshd` on `22` (key-only auth for the configured
   OpenSSH WebSocket bridge on `8081`, exposes `8081` (alongside its normal
   ports, including `49983`), and keeps `envd` on `49983`. The first-party
   `base`, `docker`, `opencode`, `codex-cli`, `swe-bench`, `rlvr-code`,
   `desktop-cua`, `postgres-17`, and `hosted-builder` templates include it. `base` is layered over the official Tencent
   `sandbox-code` image, preserving its lightweight code interpreter, Jupyter
   and envd `0.5.11` on `:49999`/`:49983`. The prebuilt catalog images
   (Chromium, Pi Agent, Python Data Science, LangChain, OpenAI Agents,
   OpenHands, Hermes, Claude Code, OpenClaw) also carry the overlay: it was
   installed into a running sandbox and committed into a new template
   snapshot on a compatible host CPU profile (existing ports + `8081`). See the
   [SSH support matrix](#ssh-support-matrix). Port `22` is **not** exposed to
   CubeProxy.
3. **SSH access enabled in the control plane:**

   ```bash
   SSH_ACCESS_ENABLED=true
   # Optional overrides (defaults shown):
   # SSH_ACCESS_WS_PORT=8081
   # SSH_ACCESS_PUBLIC_PORT=443
   # SSH_ACCESS_USERNAME=root
   # Non-root login account (managed cloud: corevelos). Created in the guest on
   # first SSH grant with passwordless sudo; root key login is disabled.
   # SSH_ACCESS_USERNAME=corevelos
   # Failed-login alert threshold for GET /ssh-audit (default 5).
   # SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD=5
   ```

   `E2B_DOMAIN`, `CUBE_SANDBOX_GATEWAY=dns`, and the normal wildcard
   CubeProxy/TLS setup already configure the public host suffix.
   `CUBE_API_ALLOW_GET_HOST_PORT` is **not** required for SSH.

## Quick start

1. Use a template that includes the SSH overlay: the first-party `base`
   (`corevelos-base`), `docker` (`corevelos-docker`), `opencode`
   (`corevelos-opencode`), `codex-cli` (`corevelos-codex-cli`), `swe-bench`
   (`corevelos-swe-bench`), `rlvr-code` (`corevelos-rlvr-code`), `desktop-cua`
   (`corevelos-desktop-cua`), `postgres-17` (`corevelos-postgres-17`), or
   `hosted-builder` (`corevelos-hosted-builder`) images
   already expose `8081` and verify `sshd`/`websocat`. The template workflow
   prints the exact `cubemastercli tpl create-from-image ...` command for each.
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
   exit status is preserved; cleanup failures warn on stderr. The API rotates
   a **per-sandbox** SSH host key on the first grant for that sandbox and
   returns its public key as `hostKey` in the token/key response; the CLI pins
   that exact key for the connection with `StrictHostKeyChecking=yes` and a
   temporary `known_hosts` entry (no TOFU). Against older APIs/templates
   without `hostKey`, the CLI falls back to `StrictHostKeyChecking=accept-new`
   in a persistent `known_hosts` under `COREVELOS_CONFIG_DIR` (default
   `~/.config/corevelos/known_hosts`), so later key changes are still rejected.
   Because revoking any single grant terminates **all** active SSH sessions on
   the sandbox, concurrent `corevelos sandbox ssh` invocations on the same
   sandbox are not independent: the first one to exit revokes its ephemeral
   token and disconnects the others. For parallel sessions, add one customer
   key/token and connect directly with `ssh`/an SDK, or use one CLI session.

4. To use your own key for repeated/IDE access:

   ```bash
   corevelos sandbox ssh-key-add <sandboxId> \
     --public-key-file ~/.ssh/id_ed25519.pub --label laptop --ttl-seconds 86400

   ssh -i ~/.ssh/id_ed25519 \
     -o ProxyCommand='corevelos sandbox ssh-proxy <sandboxId>' \
     <ssh-user>@<sandboxId>
   ```

   `ssh-proxy` fetches the sandbox's WSS endpoint and traffic token with your
   normal CLI session/API key and pipes stdio as binary WebSocket frames. The
   SSH destination hostname (`<sandboxId>`) is only a label for the
   `ProxyCommand`; `<ssh-user>` is the `username` returned by the grant
   response (`corevelos` on the managed cloud, `root` on the default
   self-hosted root mode). For `scp`, `sftp`, and
   IDE Remote-SSH, use the same `ProxyCommand` (and `-i` key) with your own
   `known_hosts`. The create-token/create-key response includes the sandbox's
   `hostKey` (`ssh-ed25519 ...`); pin it as `<sandboxId> <hostKey>` (or use
   `ssh-keyscan`/`StrictHostKeyChecking=accept-new` on older deployments).
   Guest host keys are rotated to a unique key per sandbox on the first SSH
   grant; a template's snapshot key is never the long-term sandbox identity.
   See [Host identity](#security-model).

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
   - `username` — guest account (`SSH_ACCESS_USERNAME`; `corevelos` on the
     managed cloud, `root` by default)
   - `proxyCommand` — `corevelos sandbox ssh-proxy <sandboxId>`
   - `command` — `corevelos sandbox ssh <sandboxId>`

   Save `privateKey` to a `0600` file and run:

   ```bash
   ssh -i ./sandbox-key \
     -o ProxyCommand='corevelos sandbox ssh-proxy <sandboxId>' \
     <ssh-user>@<sandboxId>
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
| `POST /ssh-tokens` | optional `{ "label"?: string, "ttlSeconds"?: 60–86400 }` | `201` `{ record, privateKey, host, port, username, hostKey?, proxyCommand, command }` |
| `GET /ssh-tokens` | — | `200` `{ items, sshAccess?: { domain, wsPort, publicPort, username, proxyCommand } }` |
| `DELETE /ssh-tokens/{tokenId}` | — | `200` `{ "revoked": true }` |
| `DELETE /ssh-tokens` | — | `200` `{ "revoked": <count> }` |
| `POST /ssh-keys` | `{ "publicKey": string, "label"?: string, "ttlSeconds"?: 60–86400 }` | `201` `{ record, host, port, username, hostKey?, proxyCommand, command }` |
| `GET /ssh-keys` | — | `200` `{ items, sshAccess?: {...} }` |
| `DELETE /ssh-keys/{keyId}` | — | `200` `{ "revoked": true }` |
| `DELETE /ssh-keys` | — | `200` `{ "revoked": <count> }` |
| `GET /ssh-audit` | — | `200` `{ sandboxId, username, activeSessions, accepted, failed, logAvailable, recent[], alert: { threshold, triggered }, checkedAt }` |

Grant summary fields are `id`, `sandboxId`, `label`, `createdAt`, `expiresAt`,
`revokedAt`, `lastUsedAt`, and `active`. Token private keys are returned only
by `POST /ssh-tokens`; the database stores only a hash and the public key
fingerprint. Key grants keep the canonical public key and fingerprint. Scoped
single-sandbox browser tokens (`cvs_...`) cannot mint or list SSH grants.
`GET /ssh-audit` is read-only and requires a running sandbox (409
`sandbox_paused` while paused); it returns the active guest sshd session count
and parsed recent accepted/failed login events from the guest sshd auth log.

### SDK and MCP surfaces

- **TypeScript SDK:** `Sandbox.createSshToken`, `listSshTokens`,
  `revokeSshToken`, `revokeAllSshTokens`, `createSshKey`, `listSshKeys`,
  `revokeSshKey`, `revokeAllSshKeys`, `getSshAudit`, and `getPreviewUrls`.
- **Python SDK:** matching snake_case methods on sync and async sandbox
  classes (`get_ssh_audit` for the audit snapshot).
- **CLI:** `corevelos sandbox ssh`, `sandbox ssh-proxy`,
  `sandbox ssh-token-create|list|revoke|revoke-all`,
  `sandbox ssh-key-add|list|revoke|revoke-all`, and `sandbox ssh-audit <id>
  [--json]`.
- **MCP tools:** `create_ssh_token`, `list_ssh_tokens`, `revoke_ssh_token`,
  `revoke_all_ssh_tokens`, `add_ssh_key`, `list_ssh_keys`, `revoke_ssh_key`,
  `revoke_all_ssh_keys`, and `ssh_audit`.
- **Console UI:** the sandbox **SSH** tab shows the direct WebSocket endpoint
  and account, non-root/root hardening notes, token/key grant management with
  optional `hostKey` pinning guidance, and the live `ssh-audit` snapshot
  (active sessions, accepted/failed login counts, recent auth events, and
  alert threshold/triggered state).
- **Agent Skill:** `corevelos-ssh` (bundled in CLI/SDK/MCP packages and
  installable with `corevelos skills install`) covers direct-WSS operations,
  non-root accounts, host-key pinning, audit/alert response, and
  revocation/expiry semantics.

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
- **Pause/resume:** pausing freezes the guest, so open SSH connections stall;
  clients may keep the TCP socket open while the sandbox is paused. After
  resume the stalled connection is dropped rather than resumed (clients exit
  or time out), so reconnect for a fresh session. Guest keys persist across
  pause/resume, and the same WSS hostname works after resume or a node move
  (CubeProxy resolves the sandbox's current route). A paused sandbox wakes on
  an authorized CubeProxy connection only when `autoResume` is enabled;
  otherwise resume it before reconnecting.
- **Activity:** SSH traffic reaches the sandbox through its mapped guest port
  on the node, so normal node/CubeProxy pause/resume and idle policy apply. The
  API does not proxy SSH traffic and does not touch activity per connection;
  creating or revoking a grant is an API operation, not a keep-alive.
- **Revocation semantics:** revoking a key or token (or revoking all grants for
  a sandbox) removes each `authorized_keys` marker from the account recorded on
  that grant (`username`; legacy null rows fall back to the current
  `SSH_ACCESS_USERNAME`), grouping markers by account for revoke-all, and then
  terminates **all** active authenticated SSH sessions on the sandbox
  (SIGTERM, then SIGKILL after 0.2 s for sessions that ignore TERM; the listener
  `sshd` stays up), so revoked access ends for both new logins and open
  sessions — a single-grant revocation is sandbox-wide for open sessions.
  Expiry removes keys for new logins at the guest; an already-open session is
  not killed by expiry alone. Use short TTLs for temporary access.
- **Concurrent SSH mutations:** grant creation/revocation and capture scrub are
  serialized per sandbox by a short-lived Postgres lease (`sandbox_ssh_locks`)
  shared across API replicas, so concurrent first grants cannot double-rotate
  the host key or double-provision the account (in-memory stores use an
  in-process queue). A partial unique index allows at most one active key grant
  per `(sandbox_id, fingerprint)`; expired-but-unrevoked keys are revoked and
  their markers cleaned before the same key is re-added.

## Security model

- **End-to-end SSH:** OpenSSH client ↔ guest `sshd`; the API never sees SSH
  payloads or session contents. Cloudflare/CubeProxy TLS protects the WSS hop
  to CubeProxy, which forwards WebSocket frames to the guest bridge; after the
  WS upgrade the payload is the SSH protocol. Revocation sends a guest control
  command that terminates all active session processes (`sshd: <user>@...` plus
  their privilege-separated monitors and descendants), leaving the
  `[listener]` running; the reported termination count is authenticated
  sessions, not helper/monitor processes.
- **No platform-derived guest keys:** the API never writes a deployment-derived
  guest account key into guests. It writes only a granted customer public key or an
  ephemeral token public key, marked `corevelos-ssh:<grantId>`, and removes it
  on revoke. No guest key is derived from a deployment-wide secret such as
  `API_KEY_PEPPER` in this path.
- **Non-root SSH account (managed cloud):** with
  `SSH_ACCESS_USERNAME=corevelos`, the first direct SSH grant provisions the
  account in the guest: `useradd -m`, `sudo` installed through the template's
  apt if missing, the shadow password unlocked to `*` (no valid password, not
  `!`-locked — OpenSSH with `UsePAM no` otherwise rejects publickey logins as
  "account is locked"), `/etc/sudoers.d/90-corevelos` (`NOPASSWD:ALL`), an empty
  `/home/corevelos/.ssh/authorized_keys`, and migration of any existing
  `/root/.ssh/authorized_keys` lines so pre-rollout grants keep working under
  the new account; migrated platform `corevelos-ssh:` lines are removed from
  `/root/.ssh/authorized_keys`. Active `PermitRootLogin` settings are rewritten
  to `no` (new root logins are refused), the listener is restarted with the
  validated config after asserting effective `sshd -T` hardening
  (`permitrootlogin no`, `maxauthtries 3`, `logingracetime 20`,
  `maxstartups 10:30:60`; provisioning fails with `502` instead of reporting
  success if the image ignores the snippet). Images whose standalone
  `sshd_config` has no `Include` for `sshd_config.d` get an explicit
  `Include /etc/ssh/sshd_config.d/99-corevelos-nonroot.conf` prepended
  (first-value-wins) so the appended hardening is effective, and a
  `/etc/ssh/.corevelos-nonroot-user-v1` marker records
  `<username>:<sandboxId>` so later grants are no-ops and a copied marker
  forces reprovisioning. Existing authenticated root sessions survive until
  revoked or disconnected; pause/resume keeps the account, sudoers and marker
  in the rootfs. Templates need `useradd` and `apt`/`apt-get` (all first-party
  and committed catalog templates do). Grant rows store the guest account
  (`username`). When `SSH_ACCESS_USERNAME` changes, the first new grant retires
  the previously managed `/home/*` account: removes its platform
  `corevelos-ssh:` key lines, locks it (`usermod -L`), overwrites
  `/etc/sudoers.d/90-corevelos` for the new account, records
  `sandbox.ssh_user.retire` (`retiredUsername`, `username`) and terminates
  active sessions. Legacy rows without a stored username fall back to the
  current configured account.
- **Guest sshd hardening:** key-only authentication, no Linux password/PAM,
  root key login disabled in non-root mode (`prohibit-password` in default
  root mode), no agent/X11/remote forwarding, local forwarding only,
  `StrictModes yes`, `PermitUserEnvironment no`; non-root provisioning applies
  `MaxAuthTries 3`, `LoginGraceTime 20`, and `MaxStartups 10:30:60` where the
  image sets no explicit value. The template snapshot carries a build-time
  host key only until the first SSH grant, when the control plane rotates it
  to a unique per-sandbox key (the image itself bakes no keys).
- **Edge gates:** restricted sandboxes require the CubeProxy traffic token for
  the WSS handshake (as for every exposed port). Do not share that token or
  `cvs_...` browser tokens. Sandboxes with public exposure allow the WSS
  endpoint without the token; SSH auth is still required by the guest.
- **Credentials:** token private keys are shown once; store them like
  passwords and prefer ephemeral one-shot sessions or your own public keys.
  Customer private keys never reach Corevelos. Token/key grant creation,
  revocation, non-root user provisioning, host-key rotation, session
  termination and audit reads are audit-logged (`sandbox.ssh_token.*`,
  `sandbox.ssh_key.*`, `sandbox.ssh_user.provision`,
  `sandbox.ssh_user.retire`, `sandbox.ssh_host_key.rotate`,
  `sandbox.ssh_session.terminate` with the
  terminated-session count, `sandbox.ssh_audit.read`,
  `sandbox.ssh_template.scrub`); SSH session contents are not visible to the
  platform.
- **Host identity:** guest host keys start from the template snapshot but the
  control plane rotates them **per sandbox** on the first SSH grant
  (`ssh-keygen -A`, old `sshd` replaced after validation, marker
  `/etc/ssh/.corevelos-hostkey-v1` records the sandbox ID so pause/resume keeps
  the key and a marker copied from another sandbox forces rotation). The
  non-root provisioning marker similarly records `<username>:<sandboxId>`.
  The create-token/create-key response returns the sandbox's `hostKey`; the
  CLI pins it with `StrictHostKeyChecking=yes` and a temporary `known_hosts`
  entry (fixed in clients after 1.9.0; 1.9.0 and older APIs fall back to
  persistent `known_hosts` + `accept-new`). Manual clients should pin
  `<sandboxId> <hostKey>` from the grant response. TLS to the sandbox domain
  is terminated at the Corevelos edge (wildcard certificate); the WSS hop is
  gated by the per-sandbox traffic token for restricted sandboxes.
- **Template capture:** `POST /api/v1/templates/from-sandbox` terminates active
  SSH sessions and scrubs SSH trust state from the build sandbox before
  committing its rootfs: `/root/.ssh/authorized_keys`,
  `/home/*/.ssh/authorized_keys`, the host-key and non-root markers,
  `/etc/ssh/sshd_config.d/99-corevelos-nonroot.conf`,
  any explicit `Include` line added for that snippet,
  `/etc/sudoers.d/90-corevelos`, and the rotated host keys are removed (fresh
  build-time host keys are generated when OpenSSH is installed), then all SSH
  grants for the build sandbox are revoked. Capture fails closed (`409
  template_source_invalid`) if the scrub command cannot run. Clones therefore
  cannot inherit a source key, sudoers grant, marker, or rotated host identity;
  the template's build-time host key is shared only until each clone's first
  grant rotates it.
- **Audit & metrics:** `GET /sandboxes/{sandboxId}/ssh-audit` reports active
  sessions (`activeSessions` counts authenticated guest `sshd` sessions, one per
  connection; the listener and privilege-separated `[priv]` monitors are
  excluded) and the last 20 `Accepted publickey` / `Failed ...` events parsed
  from the guest sshd log tail (usernames, key fingerprints, sshd-observed
  source; in the direct-WSS topology sshd sees the guest loopback bridge).
  When `failed` reaches `SSH_ACCESS_AUTH_FAILURE_ALERT_THRESHOLD` (default 5)
  the API logs a warning and sets `alert.triggered`. Low-cardinality OTel
  metrics: `corevelos.ssh.grants.created`, `corevelos.ssh.grants.revoked`,
  `corevelos.ssh.sessions.terminated`, `corevelos.ssh.host_keys.rotated`,
  `corevelos.ssh.users.provisioned`, `corevelos.ssh.users.retired`,
  `corevelos.ssh.provision.failures`,
  `corevelos.ssh.active_sessions` (gauge), `corevelos.ssh.auth_failed_recent`
  (gauge), `corevelos.ssh.auth.alerts`.
  The guest log tail is framed with a fresh per-request random nonce so a
  guest-written line cannot spoof the end marker; untrusted log fields are
  stripped of control characters and length-bounded before being returned,
  and token/key labels must be printable text (C0/C1 control characters are
  rejected with `400 validation_failed`). Audit is best-effort: a guest root
  can edit its own sshd log.
- **Rate limiting:** guest `sshd` enforces `MaxAuthTries 3`,
  `LoginGraceTime 20`, and `MaxStartups 10:30:60` in non-root mode, failed
  logins raise the audit alert above, and the Cloudflare/CubeProxy edge gates
  connection floods; there is no API-process SSH listener or per-IP gateway
  bucket to size.
- **Forwarding boundary:** `ssh -L` uses the guest sshd's local forwarding to
  reach destinations visible to the guest; `ssh -R`, agent forwarding, X11,
  and stream-local forwarding are rejected. Internal envd ports `49983` and
  `49999` follow the normal preview/exposure rules and are never part of the
  SSH bridge. The configured SSH WebSocket bridge port (`SSH_ACCESS_WS_PORT`,
  default `8081`) is refused by the preview proxy and preview-token minting
  (including scoped-token `allowedPorts`) with `403`; browser preview tokens
  can never reach the SSH bridge. Restricted SSH WSS still requires the
  sandbox traffic token.

## Operations

- **No separate SSH listener:** SSH uses the existing CubeProxy/wildcard edge
  topology; API replicas remain stateless HTTP servers and need no extra TCP
  listener, port publish, security-group ingress, host-port lookup, or SSH keys.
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

## Adding SSH to a template

The overlay is deliberately small and copied into each first-party
template (`templates/base/guest/`, `templates/docker/guest/`,
`templates/opencode/guest/`, `templates/codex-cli/guest/`,
`templates/swe-bench/guest/`, `templates/rlvr-code/guest/`,
`templates/desktop-cua/guest/`, `templates/postgres-17/guest/`,
`templates/hosted-builder/guest/`):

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

A template created this way has a host key generated when the template
snapshot is first built. The control plane rotates it to a unique per-sandbox
key on the first SSH grant (see [Host identity](#security-model)); the
snapshot key is only a bootstrap key.

## SSH support matrix

Production catalog/repo coverage as of 2026-12-26:

| Template | Source | SSH-ready | Notes |
|---|---|---|---|
| **Base** (`corevelos-base`) | `templates/base` (FROM official Tencent `sandbox-code`) | **Yes** | Default runtime: code interpreter/Jupyter `:49999`, envd `:49983` (`0.5.11`), SSH overlay |
| **Docker** (`corevelos-docker`) | `templates/docker` | **Yes** | Also used by Hosted Docker Runtime |
| **Hosted Docker Runtime** | second replica of `templates/docker` | **Yes** | Distinct template ID required by catalog uniqueness; `HOSTING_RELEASE_DOCKER_TEMPLATE` |
| **OpenAI Codex CLI** (`corevelos-codex-cli`) | `templates/codex-cli` | **Yes** | |
| **SWE-bench / mini-swe-agent** (`corevelos-swe-bench`) | `templates/swe-bench` | **Yes** | v2 includes `:8081` + verify |
| **RLVR Verifiable Code Judge** (`corevelos-rlvr-code`) | `templates/rlvr-code` | **Yes** | v2 includes `:8081` + air-gap SSH verify |
| **Velos Agent (OpenCode)** | `templates/opencode` | **Internal** | Catalog `published:false`; internal `VELOS_TEMPLATE_ID` only, not customer-creatable |
| Linux Desktop (Computer-Use) (`corevelos-desktop-cua`) | `templates/desktop-cua` | **Yes** | v2 includes `:8081` + SSH verify |
| Hosted Builder (`corevelos-hosted-builder`) | `templates/hosted-builder` | **Yes** | v2 includes `:8081` + SSH verify in `HOSTED_BUILDER_OK` |
| PostgreSQL 17 (`corevelos-postgres-17`) | `templates/postgres-17` | **Yes** (image) | v2 includes `:8081` + SSH/air-gap verify; not in the current production catalog |
| Chromium | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| Pi Agent | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| Python Data Science / Code Interpreter | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| LangChain | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| OpenAI Agents SDK | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| OpenHands | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| Hermes Agent | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| Claude Code | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |
| OpenClaw Runtime | prebuilt external image | **Yes** (committed) | Overlay installed + `template commit`; committed snapshot on a matching host CPU profile; `[49983,49999,8081]` |

Custom images can become SSH-ready with the overlay recipe below. Do not
advertise SSH support for a template that does not run `sshd` and the `:8081`
bridge.

For an upstream image with no public Dockerfile, the overlay can be baked into
a snapshot instead of a Dockerfile:

1. Create a sandbox from the image template **on a compatible target node**
   (hosts can differ in `cpuid_hash`, and warm snapshot restore only accepts a
   node with a compatible CPU profile).
2. Inside the sandbox install `openssh-server`/`openssh-client` and the pinned
   `websocat 1.14.2`, write the `00-corevelos-ssh.conf` settings and
   `verify-ssh.sh`, start `sshd` (loopback `:22`) and `websocat` (`:8081`),
   and run `verify-ssh.sh`.
3. Commit the sandbox with `cubemastercli template commit --sandbox-id <id>
   --file create-request.json`, where the request is the rendered template
   request with `annotations["com.exposed_ports"]` extended by `:8081` (commit
   overwrites the template ID and preserves the existing ports/network
   config).
4. Wait for the committed template to reach `READY`, then point the catalog
   entry at the new ID. The production catalog carries the nine committed
   external templates.

### One-command overlay build for an OCI base image

`scripts/ssh-overlay-image.sh` generates a self-contained Docker build context
that adds the SSH overlay to any CubeSandbox-compatible OCI base image without
editing the upstream Dockerfile:

```bash
scripts/ssh-overlay-image.sh \
  --base-image ghcr.io/example/app:1.0 \
  --out /tmp/app-ssh-overlay
# optional: --build --tag registry.example.com/app-ssh:1.0 [--push]

docker build -t registry.example.com/app-ssh:1.0 /tmp/app-ssh-overlay
docker push registry.example.com/app-ssh:1.0
```

The generated Dockerfile installs `openssh-server`/`openssh-client`, the
pinned `websocat 1.14.2` (SHA-256 verified), copies `00-corevelos-ssh.conf`,
`corevelos-ssh-entrypoint.sh`, and `verify-ssh.sh`, removes build-time host
keys, validates `sshd -t`, exposes `8081`, and runs the wrapper as
`ENTRYPOINT`. The base image must follow the CubeSandbox guest contract
(`/usr/local/bin/cube-entrypoint.sh`, envd on `:49983`; override the entrypoint
path with `--cube-entrypoint`). Register the pushed image as a template with
the ports the app needs plus `8081` (for example `cubemastercli tpl
create-from-image ... --expose-port 49983 --expose-port 8081`, or
`corevelos template build` where OCI image builds are enabled). For images
with no public Dockerfile, bake the overlay into a committed snapshot as
described above on the target node.

## Limitations

- Requires an SSH-ready template with a guest `sshd` and a WebSocket bridge on
  the configured `wsPort`; see the [SSH support matrix](#ssh-support-matrix).
  The hosted catalog templates ship as committed snapshots with the overlay on
  a compatible host CPU profile; prebuilt images that have not been converted
  fail fast with `ssh_provisioning_failed`.
- Guest login account is `SSH_ACCESS_USERNAME` (default `root`; managed cloud
  `corevelos`). Non-root mode provisions the account dynamically on first
  grant (requires `useradd`, and `apt`/`apt-get` when `sudo` is not already in
  the image) and rewrites `PermitRootLogin` in the guest. Custom images that
  lack those tools fail provisioning with `ssh_provisioning_failed`.
- The template verifier `/opt/corevelos/ssh/verify.sh` checks the baked
  build-time config (`PermitRootLogin prohibit-password`). After the first
  non-root grant the control plane rewrites `PermitRootLogin` to `no` by design,
  so run `verify.sh` against the untouched image/build before SSH grants.
- Per-sandbox host keys are rotated on the first SSH grant; sandboxes that
  have never been granted SSH still serve the template snapshot's bootstrap
  key. On older APIs/templates without `hostKey`, use
  `StrictHostKeyChecking=accept-new`/persistent `known_hosts`. The WSS hop is
  TLS-authenticated to the Corevelos wildcard domain and, for restricted
  sandboxes, gated by the per-sandbox traffic token.
- Token/key creation and revocation require a running sandbox (auto-resume
  excepted for creation); revoking while paused returns `409` until resumed.
  Revocation removes the key and terminates active session `sshd` processes
  for running sandboxes; expiry blocks new logins but does not kill open
  sessions.
- No Windows guest SSH, no remote forwarding/agent/X11, no SSH-over-TLS
  termination at the API, and no per-session platform audit inside the
  encrypted SSH stream.
- `ssh-proxy` needs the Corevelos CLI with API credentials to fetch the WSS
  endpoint/traffic token; for public-exposure sandboxes a raw WebSocket client
  can connect directly if the sandbox is public.

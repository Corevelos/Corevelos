# Corevelos SSH Template (`corevelos-ssh`)

This is the first-party SSH-ready MicroVM template. It runs:

- **envd** on `:49983` from the official CubeSandbox base image (unchanged).
- **OpenSSH server** (`sshd`) inside the guest on `127.0.0.1:22` — key-only and
  loopback-only, never exposed.
- **WebSocket-to-TCP bridge** (`websocat` v1.14.2, static musl) on `:8081`,
  forwarding WebSocket connections to `127.0.0.1:22`.

Clients connect directly through CubeProxy at
`wss://8081-<sandboxId>.<domain>`. There is no shared SSH gateway, no derived
platform key, and no exposed port 22.

## How it works

1. The client opens a WebSocket to `wss://8081-<sandboxId>.<domain>`. CubeProxy
   terminates TLS, routes by the `Host` header (`<port>-<sandboxId>.<domain>`)
   to the sandbox's exposed guest port, and forwards the upgrade to `:8081`.
2. `websocat` listens on `0.0.0.0:8081` and bridges each WebSocket connection to
   a fresh TCP connection to `tcp:127.0.0.1:22` (`sshd`). It serves multiple
   clients.
3. `sshd` authenticates `root` by public key. Customer public keys are
   provisioned by the Corevelos control plane into
   `/root/.ssh/authorized_keys`; customer private keys never enter the guest.
4. Normal OpenSSH semantics apply: shell/exec, `scp`, `sftp`, and `ssh -L`
   local TCP forwarding.

The entrypoint starts `sshd -D -e`, waits until it listens on `127.0.0.1:22`,
then starts `websocat -b --exit-on-eof ws-l:0.0.0.0:8081 tcp:127.0.0.1:22`, and
finally `exec`s the stock `/usr/local/bin/cube-entrypoint.sh` so envd continues
to own `:49983`. Both background children are reaped by `tini` and the VM
lifecycle.

## Requirements

- Register the template with **both** exposed ports (`49983` and `8081`); the
  workflow's registration summary prints the exact command. Minimally:

  ```bash
  cubemastercli tpl create-from-image \
    --image ghcr.io/corevelos/templates/ssh:v2 \
    --alias corevelos-ssh \
    --cpu 1000 --memory 2048 \
    --max-cpu 16000 --max-memory 32768 \
    --writable-layer-size 2G \
    --expose-port 49983 --expose-port 8081 \
    --probe 49983 --probe-path /health
  ```

- Wildcard DNS and TLS for the sandbox domain (`*.<domain>` and
  `wss://8081-<sandboxId>.<domain>`) must be configured on CubeProxy as for any
  exposed sandbox port; a standard CubeProxy deployment already provides this.
- No SSH gateway is involved and the Cube runtime does not need
  `CUBE_API_ALLOW_GET_HOST_PORT=true`: CubeProxy resolves exposed guest ports
  directly from the sandbox's hostname.
- The control plane writes each sandbox's registered customer public keys into
  `/root/.ssh/authorized_keys`.

## Client usage

SSH clients do not natively speak WebSocket, so run a small WebSocket-to-TCP
bridge on the client machine. `websocat` v1.14.2 is the same tool the template
runs in the guest:

```bash
export SANDBOX_ID="<sandbox-id>"
export DOMAIN="sandbox.example.com"   # your CubeProxy wildcard domain

# Terminal 1: local listener on 127.0.0.1:2222 -> wss://8081-<sandboxId>.<domain>
websocat -b --exit-on-eof tcp-l:127.0.0.1:2222 "wss://8081-${SANDBOX_ID}.${DOMAIN}"

# Terminal 2: ordinary OpenSSH through the local listener
ssh -p 2222 root@127.0.0.1
scp -P 2222 ./file root@127.0.0.1:/tmp/
sftp -P 2222 root@127.0.0.1
ssh -N -p 2222 -L 3000:127.0.0.1:3000 root@127.0.0.1
```

`websocat tcp-l:...` keeps the local listener open and opens a fresh WebSocket
per local connection, so multiple SSH sessions can share one bridge process.

Alternatively, use OpenSSH's `ProxyCommand` without a local listener:

```bash
ssh -o ProxyCommand='websocat -b --exit-on-eof - "wss://8081-<sandboxId>.<domain>"' \
    -o HostKeyAlias="<sandboxId>" root@corevelos-ssh
```

Each sandbox generates its own host keys on first boot, so the first connection
asks you to trust that sandbox's host key (as with any new SSH server). With the
local-listener recipe `known_hosts` is keyed by `[127.0.0.1]:2222`; use different
local ports or `HostKeyAlias` when bridging multiple sandboxes at once.

### Restricted sandboxes

A sandbox created with restricted public access (`allowPublicTraffic=false`)
requires its per-sandbox traffic token on every CubeProxy request, including the
WebSocket upgrade. Pass it as `e2b-traffic-access-token` (or the alias
`cube-traffic-access-token`) when opening the bridge:

```bash
websocat -b --exit-on-eof \
  -H="e2b-traffic-access-token: ${TRAFFIC_TOKEN}" \
  tcp-l:127.0.0.1:2222 "wss://8081-${SANDBOX_ID}.${DOMAIN}"
```

The control plane issues the token at sandbox creation. The template itself
does not read or store it; CubeProxy enforces it before traffic reaches the
bridge.

### Connection details from the control plane

The control plane's SSH access output (API/SDK/CLI/console) provisions the
sandbox's authorized keys and reports the WSS endpoint and ready-to-run client
settings. Use those values when available; otherwise construct
`wss://8081-<sandboxId>.<domain>` from your sandbox ID and CubeProxy domain.

For the Corevelos CLI/SDK flow (`corevelos sandbox ssh`,
`corevelos sandbox ssh-proxy`, key/token grants), see
[SSH Access](../../docs/ssh.md).

## Security model

- **Key-only root login.** `PasswordAuthentication no`,
  `KbdInteractiveAuthentication no`, `PermitEmptyPasswords no`, `UsePAM no`,
  `AuthenticationMethods publickey`, `PermitRootLogin prohibit-password`, and
  `AuthorizedKeysFile .ssh/authorized_keys`.
- **Customer keys, not platform keys.** The control plane writes only the
  customer public keys registered for the sandbox into
  `/root/.ssh/authorized_keys`. There is no derived platform key and no shared
  gateway key.
- **No exposed port 22.** `sshd` binds `127.0.0.1:22` only (`ListenAddress
  127.0.0.1`), and the image/template declares only `49983` and `8081`. Only the
  in-guest WebSocket bridge can reach `sshd`; CubeProxy's Host-header routing
  selects the sandbox for a `wss://8081-...` request.
- **Per-boot host identity.** Host keys are generated with `ssh-keygen -A` on
  first boot. The build validates `sshd -t` and removes any host keys so
  sandboxes do not share a host identity.
- **Forwarding restrictions.** `AllowTcpForwarding local`,
  `AllowStreamLocalForwarding no`, `AllowAgentForwarding no`, `X11Forwarding no`,
  `GatewayPorts no`, `PermitTunnel no`, `PermitUserEnvironment no`, and
  `StrictModes yes`. `ssh -L` (local TCP forwarding) works; `ssh -R`, agent,
  X11, and UNIX-socket forwarding do not.
- **SFTP** remains enabled through the distribution default
  `Subsystem sftp /usr/lib/openssh/sftp-server`.
- **Transport.** CubeProxy terminates TLS (`wss://`); the in-guest bridge
  listens on `:8081` and receives plain WebSocket from CubeProxy. Restricted
  sandboxes additionally require the traffic token on the upgrade request.
- **No gateway processes or secrets.** Nothing in the API or guest derives SSH
  keys for a gateway, and no public SSH port is opened on the sandbox.

## Using this with your own OCI template

Add the same pieces to any image that preserves CubeSandbox's envd entrypoint
contract:

1. Install `openssh-server` (and `openssh-client` if you want `ssh`/`scp`/`sftp`
   inside the image) plus `curl` and `ca-certificates`. Install `websocat`
   v1.14.2 (static musl) to `/usr/local/bin/websocat` from
   `https://github.com/vi/websocat/releases/download/v1.14.2/websocat.x86_64-unknown-linux-musl`
   and verify its SHA-256
   `cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84` before
   `chmod 0755` and checking `websocat --version` reports `websocat 1.14.2`.
2. Copy `guest/00-corevelos-ssh.conf` to
   `/etc/ssh/sshd_config.d/00-corevelos-ssh.conf` (lexically first so its
   settings win), and ensure the image's `sshd_config` includes
   `/etc/ssh/sshd_config.d/*.conf`.
3. Copy `guest/corevelos-ssh-entrypoint.sh` to
   `/usr/local/bin/corevelos-ssh-entrypoint.sh` and make it executable. Create
   `/run/sshd`, `/root/.ssh` (`0700`), and `/root/.ssh/authorized_keys` (`0600`)
   at build time; validate with `ssh-keygen -A && sshd -t`, then remove the
   generated host keys so they stay per-boot.
4. Copy `guest/verify-ssh.sh` to `/opt/corevelos/ssh/verify.sh` and use it as
   both `verifyCmd` and `airgapVerifyCmd` in the template manifest.
5. Declare and expose **both** `49983` and `8081` (for example `EXPOSE 49983
   8081`, `"ports": [49983, 8081]`, and `--expose-port 49983 --expose-port
   8081`). Do not expose `22`.
6. Keep the image's `/usr/local/bin/cube-entrypoint.sh` and `/usr/bin/tini`, and
   set:

   ```dockerfile
   ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]
   ```

7. Keep root public-key login with `AuthorizedKeysFile .ssh/authorized_keys`.
   The control plane provisions customer keys into `/root/.ssh/authorized_keys`
   for the first-party template; a custom template's control-plane integration
   must do the same.

If your Docker build context is `templates/<slug>` (the default), vendor the
`guest/` files next to your Dockerfile. Alternatively set `"buildContext": "."`
in your manifest and copy them from `templates/ssh/guest/`.

The template targets `linux/amd64`, matching the base image and the pinned
`x86_64-unknown-linux-musl` websocat build. For `linux/arm64`, substitute the
`websocat.aarch64-unknown-linux-musl` asset and pin its own SHA-256.

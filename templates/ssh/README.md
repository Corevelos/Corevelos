# Corevelos SSH Template (`corevelos-ssh`)

This is the first-party SSH-ready MicroVM template. It runs:

- **envd** on `:49983` from the official CubeSandbox base image (unchanged).
- **OpenSSH server** on `:22` for the Corevelos shared SSH gateway.

The template intentionally has no Linux password login. Customers authenticate
to the Corevelos gateway with a short-lived per-sandbox SSH token (as the SSH
username) or with an OpenSSH public key registered for the sandbox. The gateway
then connects to this guest's `sshd` using a derived, ingress-only per-sandbox
key.

## Requirements

- The gateway needs the sandbox's node/host-port mapping, so the Cube runtime
  must run with `CUBE_API_ALLOW_GET_HOST_PORT=true` (see the runtime's
  one-click README).
- The control-plane API must enable the gateway:
  `SSH_GATEWAY_ENABLED=true` and `SSH_GATEWAY_PUBLIC_HOST=ssh.example.com`.
  The gateway listens on `SSH_GATEWAY_PORT` (default `2222`).
- Build and register this template through the normal template workflow or the
  command printed by that workflow. The alias is `corevelos-ssh`.

## Security model

- `PasswordAuthentication no`, `KbdInteractiveAuthentication no`,
  `UsePAM no`, and `AuthenticationMethods publickey`.
- `PermitRootLogin prohibit-password`; the gateway owns the single key injected
  into `/root/.ssh/authorized_keys`.
- Host keys are generated at first boot (`ssh-keygen -A`) and removed from the
  shared image during build, so sandboxes do not share a host identity.
- The gateway rejects agent/X11/remote forwarding; sshd independently sets
  `AllowTcpForwarding local`, `AllowAgentForwarding no`, `X11Forwarding no`,
  `AllowStreamLocalForwarding no`, `GatewayPorts no`, and `PermitTunnel no`.
  `ssh -L` (local forwarding) is supported.

## Using this with your own OCI template

Add the same runtime pieces to any image that preserves CubeSandbox's envd
entrypoint contract:

1. Install `openssh-server` (and `openssh-client` if you want outbound SSH).
2. Copy `guest/00-corevelos-ssh.conf` to
   `/etc/ssh/sshd_config.d/00-corevelos-ssh.conf`.
3. Copy `guest/corevelos-ssh-entrypoint.sh` to
   `/usr/local/bin/corevelos-ssh-entrypoint.sh` and make it executable.
4. Set `EXPOSE 22` next to `EXPOSE 49983`, declare `22` in the template's
   `ports`, and expose it when registering the template.
5. Make sure the image's `/usr/local/bin/cube-entrypoint.sh` is present, then:

   ```dockerfile
   ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]
   ```

6. Build the image and verify `/opt/corevelos/ssh/verify.sh` (copy
   `guest/verify-ssh.sh`) or run `sshd -T` inside it.

If your Docker build context is `templates/<slug>` you can vendor the four
`guest/` files next to your Dockerfile, or set the manifest's
`"buildContext": "."` and copy them from `templates/ssh/guest/`.

The cloud control plane requires an image to listen on port `22` and to allow
root public-key login (or configure `SSH_GATEWAY_UPSTREAM_USER` and the
corresponding `AuthorizedKeysFile`/entrypoint for a different account).

#!/bin/sh
# Corevelos SSH template entrypoint.
#
# Starts two guest-local services before handing the container to CubeSandbox's
# stock entrypoint (so envd still owns :49983):
#   - sshd on 127.0.0.1:22 (OpenSSH, key-only). Customer public keys are
#     provisioned by the Corevelos control plane into /root/.ssh/authorized_keys.
#   - websocat on 0.0.0.0:8081, a WebSocket-to-TCP bridge for direct SSH through
#     CubeProxy at wss://8081-<sandboxId>.<domain>.
# Both run as background children; tini (PID 1) reaps them and the VM lifecycle
# owns them.
set -eu

SSHD_BIN=/usr/sbin/sshd
SSH_KEYGEN_BIN=/usr/bin/ssh-keygen
WEBSOCAT_BIN=/usr/local/bin/websocat
CUBE_ENTRYPOINT="${COREVELOS_SSH_ENTRYPOINT:-/usr/local/bin/cube-entrypoint.sh}"

for bin in "$SSHD_BIN" "$SSH_KEYGEN_BIN" "$WEBSOCAT_BIN" "$CUBE_ENTRYPOINT"; do
    if [ ! -x "$bin" ]; then
        echo "corevelos-ssh-entrypoint: required executable missing: $bin" >&2
        exit 127
    fi
done

mkdir -p /run/sshd /root/.ssh
chmod 0755 /run/sshd
chmod 0700 /root/.ssh

# The control plane writes customers' public keys here after the sandbox
# boots. Start from an empty file with strict permissions if it is absent.
if [ ! -e /root/.ssh/authorized_keys ]; then
    : > /root/.ssh/authorized_keys
    chmod 0600 /root/.ssh/authorized_keys
fi

# Host keys are generated here when the template snapshot is built. The image
# carries no baked host keys; sandboxes cloned from the template snapshot share
# the generated template host key.
if ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1; then
    "$SSH_KEYGEN_BIN" -A >/dev/null
fi

# Wait until a process is listening on the given local TCP port (hex, as shown
# in /proc/net/tcp) or the given pid has exited. Prints nothing, returns 0/1.
wait_for_listen() {
    want_hex="$1"
    pid="$2"
    tries=0
    while [ "$tries" -lt 100 ]; do
        if grep -Eqi " [0-9a-f]+:${want_hex} [0-9a-f]+:[0-9a-f]+ 0a " \
            /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
            return 0
        fi
        if ! kill -0 "$pid" 2>/dev/null; then
            return 1
        fi
        tries=$((tries + 1))
        sleep 0.1
    done
    return 1
}

"$SSHD_BIN" -t
"$SSHD_BIN" -D -e &
SSHD_PID=$!
echo "corevelos-ssh-entrypoint: sshd listening on 127.0.0.1:22 (pid ${SSHD_PID})" >&2

# Start the WebSocket bridge only after sshd is accepting connections, so an
# early SSH client cannot reach a not-yet-listening sshd.
if ! wait_for_listen 0016 "$SSHD_PID"; then
    echo "corevelos-ssh-entrypoint: sshd failed to listen on 127.0.0.1:22" >&2
    kill "$SSHD_PID" 2>/dev/null || true
    exit 1
fi

# Bridge WebSocket upgrades on :8081 to the guest sshd on 127.0.0.1:22. websocat
# serves multiple connections and opens a fresh sshd TCP connection per client.
# CubeProxy terminates TLS and routes wss://8081-<sandboxId>.<domain> by Host
# header to this port. -b keeps the SSH byte stream in binary WS frames and
# --exit-on-eof closes each connection once either side finishes.
"$WEBSOCAT_BIN" -b --exit-on-eof ws-l:0.0.0.0:8081 tcp:127.0.0.1:22 &
WEBSOCAT_PID=$!
echo "corevelos-ssh-entrypoint: websocat bridge listening on 0.0.0.0:8081 (pid ${WEBSOCAT_PID})" >&2

if ! wait_for_listen 1F91 "$WEBSOCAT_PID"; then
    echo "corevelos-ssh-entrypoint: websocat failed to listen on 0.0.0.0:8081" >&2
    kill "$WEBSOCAT_PID" "$SSHD_PID" 2>/dev/null || true
    exit 1
fi

# CubeSandbox contract: envd owns :49983 and stays in the foreground through
# the stock entrypoint; sshd and websocat remain background children.
exec "$CUBE_ENTRYPOINT" "$@"

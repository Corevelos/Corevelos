#!/bin/sh
# Corevelos SSH template entrypoint.
#
# Boot sshd on :22 for the gateway, then hand the container to CubeSandbox's
# stock entrypoint so envd starts on :49983 exactly as it does in the base image.
# sshd is deliberately a background child of tini; the VM lifecycle owns both.
set -eu

SSHD_BIN=/usr/sbin/sshd
if [ ! -x "$SSHD_BIN" ]; then
    echo "corevelos-ssh-entrypoint: /usr/sbin/sshd is missing" >&2
    exit 127
fi

mkdir -p /run/sshd
chmod 0755 /run/sshd

# Host keys are generated per sandbox on first boot. They are not part of the
# shared image layer (the Dockerfile removes any build-time keys).
if ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1; then
    /usr/bin/ssh-keygen -A >/dev/null
fi

"$SSHD_BIN" -t
"$SSHD_BIN" -D -e &
echo "corevelos-ssh-entrypoint: sshd listening on :22 (pid $!)" >&2

exec /usr/local/bin/cube-entrypoint.sh "$@"

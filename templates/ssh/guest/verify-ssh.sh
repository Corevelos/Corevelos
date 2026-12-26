#!/usr/bin/env bash
# Build/air-gap verification for the Corevelos SSH template.
# Runs entirely offline: local binaries, /proc, and sshd's own config checks.
set -euo pipefail

# Binaries: sshd/ssh clients must exist; websocat is the WebSocket bridge.
test -x /usr/sbin/sshd
test -x /usr/bin/ssh-keygen
test -x /usr/bin/ssh
test -x /usr/bin/scp
test -x /usr/bin/sftp
test -x /usr/local/bin/websocat

# The pinned static bridge must report the expected version.
websocat_version="$(/usr/local/bin/websocat --version 2>/dev/null | head -n 1)"
if [ "${websocat_version}" != "websocat 1.14.2" ]; then
  echo "FAIL: unexpected websocat version: ${websocat_version:-<none>}" >&2
  exit 1
fi

# Wait until a process with the given comm name is running.
wait_for_comm() {
  local want="$1" seen=0 comm
  for _ in $(seq 1 100); do
    for comm in /proc/[0-9]*/comm; do
      if [ "$(cat "${comm}" 2>/dev/null || true)" = "${want}" ]; then
        seen=1
        break
      fi
    done
    if [ "${seen}" -eq 1 ]; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

# TCP listener check via /proc/net/tcp{,6}: local port (hex) in LISTEN (0A).
listen_hex() {
  local want_port_hex="$1"
  grep -Eqi " [0-9a-f]+:${want_port_hex} [0-9a-f]+:[0-9a-f]+ 0a " \
    /proc/net/tcp /proc/net/tcp6 2>/dev/null
}

wait_for_listen() {
  local want_port_hex="$1"
  for _ in $(seq 1 100); do
    if listen_hex "${want_port_hex}"; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

# sshd and websocat must both be alive (started by the entrypoint).
if ! wait_for_comm sshd; then
  echo "FAIL: sshd process is not running" >&2
  exit 1
fi
if ! wait_for_comm websocat; then
  echo "FAIL: websocat process is not running" >&2
  exit 1
fi

/usr/sbin/sshd -t

effective="$(mktemp /tmp/corevelos-sshd-effective.XXXXXX)"
trap 'rm -f "${effective}"' EXIT
/usr/sbin/sshd -T > "${effective}"

grep -Eq '^passwordauthentication no$' "${effective}"
grep -Eq '^kbdinteractiveauthentication no$' "${effective}"
grep -Eq '^usepam no$' "${effective}"
grep -Eq '^pubkeyauthentication yes$' "${effective}"
grep -Eq '^permitemptypasswords no$' "${effective}"
grep -Eq '^permitrootlogin (prohibit-password|without-password)$' "${effective}"
grep -Eq '^authenticationmethods publickey$' "${effective}"
grep -Eq '^authorizedkeysfile \.ssh/authorized_keys$' "${effective}"
grep -Eq '^allowtcpforwarding local$' "${effective}"
grep -Eq '^allowstreamlocalforwarding no$' "${effective}"
grep -Eq '^gatewayports no$' "${effective}"
grep -Eq '^x11forwarding no$' "${effective}"
grep -Eq '^allowagentforwarding no$' "${effective}"
grep -Eq '^permittunnel no$' "${effective}"
grep -Eq '^permituserenvironment no$' "${effective}"
grep -Eq '^strictmodes yes$' "${effective}"
grep -Eq '^listenaddress 127\.0\.0\.1:22$' "${effective}"

# SFTP subsystem must still be configured (distribution default) and point at
# an executable server (or OpenSSH's built-in internal-sftp).
grep -Eq '^subsystem sftp ' "${effective}"
sftp_line="$(grep -E '^subsystem sftp ' "${effective}" | head -n 1)"
sftp_cmd="${sftp_line#subsystem sftp }"
sftp_cmd="${sftp_cmd%% *}"
if [ "${sftp_cmd}" != "internal-sftp" ]; then
  test -x "${sftp_cmd}"
fi

# Host keys must be per-boot generated, not inherited from the image.
test -d /run/sshd
test -s /etc/ssh/ssh_host_ed25519_key
test -s /etc/ssh/ssh_host_ed25519_key.pub
/usr/bin/ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub >/dev/null
/usr/bin/ssh-keygen -y -f /etc/ssh/ssh_host_ed25519_key >/dev/null

# The control plane writes customer public keys here; the file must exist with
# strict ownership and must not be group/world writable (StrictModes).
check_not_writable_by_others() {
  local path="$1" mode
  mode="$(stat -c '%a' "${path}")"
  if (( (8#${mode} & 022) != 0 )); then
    echo "FAIL: ${path} must not be group/world writable (mode ${mode})" >&2
    exit 1
  fi
}
test -d /root/.ssh
test -f /root/.ssh/authorized_keys
[ "$(stat -c '%u' /root/.ssh)" = "0" ]
[ "$(stat -c '%u' /root/.ssh/authorized_keys)" = "0" ]
check_not_writable_by_others /root/.ssh
check_not_writable_by_others /root/.ssh/authorized_keys

# sshd must be listening on loopback:22 for the bridge, and websocat on :8081.
if ! wait_for_listen 0016; then
  echo "FAIL: sshd is not listening on 127.0.0.1:22" >&2
  exit 1
fi
if ! wait_for_listen 1F91; then
  echo "FAIL: websocat is not listening on :8081" >&2
  exit 1
fi

echo SSH_TEMPLATE_OK

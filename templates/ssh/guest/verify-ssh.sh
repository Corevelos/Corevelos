#!/usr/bin/env bash
# Build/air-gap verification for the Corevelos SSH template.
set -euo pipefail

test -x /usr/sbin/sshd
test -x /usr/bin/ssh
test -x /usr/bin/scp

# Wait for the entrypoint's background sshd to finish starting.
sshd_seen=0
for _ in $(seq 1 50); do
  for comm in /proc/[0-9]*/comm; do
    if [ "$(cat "$comm" 2>/dev/null || true)" = "sshd" ]; then
      sshd_seen=1
      break
    fi
  done
  if [ "$sshd_seen" -eq 1 ]; then
    break
  fi
  sleep 0.1
done
if [ "$sshd_seen" -ne 1 ]; then
  echo "FAIL: sshd process is not running" >&2
  exit 1
fi

/usr/sbin/sshd -t

effective="$(mktemp /tmp/corevelos-sshd-effective.XXXXXX)"
trap 'rm -f "${effective}"' EXIT
/usr/sbin/sshd -T > "${effective}"

grep -Eq '^passwordauthentication no$' "${effective}"
grep -Eq '^pubkeyauthentication yes$' "${effective}"
grep -Eq '^permitrootlogin (prohibit-password|without-password)$' "${effective}"
grep -Eq '^authenticationmethods publickey$' "${effective}"
grep -Eq '^allowtcpforwarding local$' "${effective}"
grep -Eq '^x11forwarding no$' "${effective}"
grep -Eq '^allowagentforwarding no$' "${effective}"
grep -Eq '^permittunnel no$' "${effective}"

# Host keys must be per-boot generated, not inherited from the image.
test -f /etc/ssh/ssh_host_ed25519_key
test -f /etc/ssh/ssh_host_ed25519_key.pub
test -f /root/.ssh/authorized_keys

echo SSH_TEMPLATE_OK

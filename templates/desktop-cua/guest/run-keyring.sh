#!/usr/bin/env bash
set -euo pipefail

# Ephemeral per-session Secret Service keyring (stored in /run/user/1000/keyrings).
# Allows Electron's safeStorage (used by Opensky to store user-entered BYO API keys
# during a session) to use `gnome_libsecret` instead of `basic_text`, while keeping
# ZERO credentials in the golden template image.

export HOME=/home/user
export USER=user
export XDG_RUNTIME_DIR=/run/user/1000
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
export GNOME_KEYRING_CONTROL=/run/user/1000/keyring

mkdir -p /run/user/1000/keyring /run/user/1000/keyrings
chmod 0700 /run/user/1000/keyring /run/user/1000/keyrings

for _ in $(seq 1 40); do
  [ -S /run/user/1000/bus ] && break
  sleep 0.2
done

# Pre-create an empty, unencrypted-passphrase default login collection only in
# volatile /run/user/1000/keyrings so gnome-keyring-daemon immediately unlocks it
# without showing an interactive password modal in XFCE.
if [ ! -f /run/user/1000/keyrings/default ]; then
  printf 'Default_keyring' > /run/user/1000/keyrings/default
fi
if [ ! -f /run/user/1000/keyrings/Default_keyring.keyring ]; then
  cat > /run/user/1000/keyrings/Default_keyring.keyring <<'EOF'
[keyring]
display-name=Default keyring
ctime=0
mtime=0
lock-on-idle=false
lock-after=false
EOF
  chmod 0600 /run/user/1000/keyrings/Default_keyring.keyring
fi

exec /usr/bin/gnome-keyring-daemon --foreground --components=secrets --control-directory=/run/user/1000/keyring

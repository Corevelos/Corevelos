#!/usr/bin/env bash
set -euo pipefail

# Launch Google Chrome on DISPLAY=:99 with CPU-only software rendering and
# Chrome DevTools Protocol listening on 0.0.0.0:9222.
CHROME_PORT="${CHROME_CDP_PORT:-9222}"
CHROME_PROFILE="${CHROME_USER_DATA_DIR:-/home/user/.config/google-chrome-cua}"
CHROME_BIN="/usr/bin/google-chrome-stable"

run_chrome() {
  mkdir -p "${CHROME_PROFILE}"
  exec "${CHROME_BIN}" \
    --no-sandbox \
    --disable-gpu \
    --disable-software-rasterizer \
    --disable-dev-shm-usage \
    --no-first-run \
    --no-default-browser-check \
    --password-store=basic \
    --use-mock-keychain \
    --force-renderer-accessibility \
    --remote-debugging-address=0.0.0.0 \
    --remote-debugging-port="${CHROME_PORT}" \
    --user-data-dir="${CHROME_PROFILE}" \
    --window-size=1200,700 \
    "$@"
}

if [ "$#" -eq 0 ]; then
  set -- "about:blank"
fi

export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/1000}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/1000/bus}"
export LIBGL_ALWAYS_SOFTWARE=1
export GTK_MODULES=gail:atk-bridge
export ACCESSIBILITY_ENABLED=1

if [ "$(id -u)" -eq 0 ]; then
  exec su -s /bin/bash user -c "
    export HOME=/home/user
    export USER=user
    export DISPLAY='${DISPLAY}'
    export XDG_RUNTIME_DIR=/run/user/1000
    export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
    export LIBGL_ALWAYS_SOFTWARE=1
    export GTK_MODULES=gail:atk-bridge
    export ACCESSIBILITY_ENABLED=1
    mkdir -p '${CHROME_PROFILE}'
    exec '${CHROME_BIN}' \
      --no-sandbox \
      --disable-gpu \
      --disable-software-rasterizer \
      --disable-dev-shm-usage \
      --no-first-run \
      --no-default-browser-check \
      --password-store=basic \
      --use-mock-keychain \
      --force-renderer-accessibility \
      --remote-debugging-address=0.0.0.0 \
      --remote-debugging-port='${CHROME_PORT}' \
      --user-data-dir='${CHROME_PROFILE}' \
      --window-size=1200,700 \"\$@\"
  " -- "$@"
else
  run_chrome "$@"
fi

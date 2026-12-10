#!/usr/bin/env bash
set -euo pipefail

# Launch VS Code cleanly inside a CPU-only MicroVM on DISPLAY=:99.
export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/1000}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/1000/bus}"
export LIBGL_ALWAYS_SOFTWARE=1

if [ "$(id -u)" -eq 0 ]; then
  exec su -s /bin/bash user -c "
    export HOME=/home/user
    export USER=user
    export DISPLAY='${DISPLAY}'
    export XDG_RUNTIME_DIR=/run/user/1000
    export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
    export LIBGL_ALWAYS_SOFTWARE=1
    exec /usr/bin/code --no-sandbox --disable-gpu --user-data-dir=/home/user/.config/Code \"\$@\"
  " -- "$@"
else
  exec /usr/bin/code --no-sandbox --disable-gpu --user-data-dir=/home/user/.config/Code "$@"
fi

#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
export XAUTHORITY="${XAUTHORITY:-/home/user/.Xauthority}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/1000}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/1000/bus}"

if [ -r /run/user/1000/opensky-provider.env ]; then
  # shellcheck disable=SC1091
  source /run/user/1000/opensky-provider.env
fi

exec /usr/local/bin/node /opt/opensky-cli/bin/opensky-cli.js "$@"

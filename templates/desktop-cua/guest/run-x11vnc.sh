#!/usr/bin/env bash
set -euo pipefail

export DISPLAY=:99

for _ in $(seq 1 40); do
  if xdpyinfo -display :99 >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

exec /usr/bin/x11vnc \
  -display :99 \
  -forever \
  -shared \
  -nopw \
  -listen 0.0.0.0 \
  -rfbport 5900 \
  -noxdamage \
  -xkb \
  -repeat \
  -quiet

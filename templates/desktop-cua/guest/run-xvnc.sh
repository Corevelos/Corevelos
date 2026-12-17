#!/usr/bin/env bash
set -euo pipefail

if [ -r /run/user/1000/corevelos-runtime.env ]; then
  # shellcheck disable=SC1091
  . /run/user/1000/corevelos-runtime.env
fi

# Normalize resolution (accepts "1920x1080" or "1920x1080x24").
RAW_RES="${COREVELOS_RESOLUTION:-1920x1080}"
GEOMETRY="${RAW_RES%x24}"
GEOMETRY="${GEOMETRY%x32}"
if ! printf '%s' "${GEOMETRY}" | grep -Eq '^[0-9]{3,4}x[0-9]{3,4}$'; then
  GEOMETRY="1920x1080"
fi

rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

# TigerVNC Xvnc replaces both Xvfb and x11vnc in one native C++ X11 server:
# - Zero X11 polling overhead (encodes dirty XDamage rects directly with libjpeg-turbo/Tight)
# - Dynamic RANDR resolution resizing (`xrandr`)
# - Full COMPOSITE + RENDER + GLX for Opensky transparent Electron windows
exec /usr/bin/Xvnc :99 \
  -geometry "${GEOMETRY}" \
  -depth 24 \
  -dpi 96 \
  -rfbport 5900 \
  -localhost no \
  -SecurityTypes None \
  -AlwaysShared \
  -AcceptPointerEvents=1 \
  -AcceptKeyEvents=1 \
  -AcceptCutText=1 \
  -SendCutText=1 \
  -ac \
  -nolisten tcp \
  -pn \
  +extension GLX \
  +extension COMPOSITE \
  +extension RENDER \
  +extension RANDR

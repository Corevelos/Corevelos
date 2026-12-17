#!/usr/bin/env bash
set -euo pipefail

# Launch Opensky v0.9.0 cleanly inside the Corevelos Linux desktop MicroVM.
# Runs strictly as non-root UID 1000 (`user`) with X11, PulseAudio virtual mic,
# unlocked ephemeral keyring, and local Whisper speech server on 127.0.0.1:8178.

export HOME=/home/user
export USER=user
export LOGNAME=user
export DISPLAY="${DISPLAY:-:99}"
export XAUTHORITY="${XAUTHORITY:-/home/user/.Xauthority}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/1000}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/1000/bus}"
export PULSE_RUNTIME_PATH="${PULSE_RUNTIME_PATH:-/run/user/1000/pulse}"
export GNOME_KEYRING_CONTROL="${GNOME_KEYRING_CONTROL:-/run/user/1000/keyring}"
export XDG_SESSION_TYPE="x11"
export XDG_CURRENT_DESKTOP="XFCE"
export LIBGL_ALWAYS_SOFTWARE=1
export GALLIUM_DRIVER=llvmpipe
export GTK_MODULES="gail:atk-bridge"
export ACCESSIBILITY_ENABLED=1
export OPENSKY_WHISPER_PORT="${OPENSKY_WHISPER_PORT:-8178}"

OPENSKY_BIN="/opt/opensky/opensky"
if [ ! -x "${OPENSKY_BIN}" ]; then
  echo "Opensky binary not found at ${OPENSKY_BIN}" >&2
  exit 1
fi

# Load RAM-only tmpfs provider credentials (0600, owned by user) if injected at launch
# or configured via /cua/opensky/provider. Opensky's takeProviderEnvironment() immediately
# pulls keys into memory and strips every *_API_KEY before spawning child apps.
PROVIDER_ENV_FILE="/run/user/1000/opensky-provider.env"
if [ -r "${PROVIDER_ENV_FILE}" ]; then
  # shellcheck disable=SC1090
  source "${PROVIDER_ENV_FILE}"
fi

# Bootstrap keyless Opensky custom-gateway preferences ONLY when BOTH OPENSKY_CUSTOM_BASE_URL
# and OPENSKY_CUSTOM_API_KEY are set AND the user has not yet saved any provider preferences.
# Never writes the API key to preferences.json and never overwrites a user's BYOK choice.
PREFS_FILE="/home/user/.config/Opensky/preferences.json"
if [ -n "${OPENSKY_CUSTOM_BASE_URL:-}" ] && [ -n "${OPENSKY_CUSTOM_API_KEY:-}" ] && [ ! -f "${PREFS_FILE}" ]; then
  /usr/local/bin/node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { normalizeBaseUrl } = require("/opt/opensky-cli/app/gateway-url");
    try {
      const root = normalizeBaseUrl(process.env.OPENSKY_CUSTOM_BASE_URL || "");
      const model = (process.env.OPENSKY_CUSTOM_MODEL || process.env.OPENSKY_MODEL || "").trim();
      const prefsPath = "/home/user/.config/Opensky/preferences.json";
      fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
      const payload = {
        provider: "custom",
        customBaseUrl: root,
        models: model ? { custom: model } : {},
        reviewMode: "matters",
        shareControls: true,
        onboarded: true,
      };
      fs.writeFileSync(prefsPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    } catch {}
  ' || true
  if [ "$(id -u)" -eq 0 ] && [ -d /home/user/.config/Opensky ]; then
    chown -R user:user /home/user/.config/Opensky
  fi
fi

# Chromium/Electron sandbox selection:
# - In a KVM MicroVM (and unprivileged userns hosts), keep the Chromium sandbox
#   fully enabled (using SUID chrome-sandbox 4755 or kernel user namespaces).
# - Only if the current container kernel blocks BOTH SUID sandbox AND unprivileged
#   userns (e.g. restricted CI Docker container without SYS_ADMIN), allow opt-in
#   via COREVELOS_ELECTRON_NO_SANDBOX=1 or detect unshare failure safely.
EXTRA_FLAGS=(
  "--ozone-platform=x11"
  "--enable-transparent-visuals"
  "--disable-gpu"
  "--disable-software-rasterizer"
  "--disable-dev-shm-usage"
  "--password-store=gnome-libsecret"
)

# Chromium/Electron sandbox selection:
# - In a KVM MicroVM (full Linux kernel), unprivileged user namespaces succeed so the
#   Chromium namespace sandbox stays 100% enabled.
# - Under restricted Docker default seccomp (CI / local OCI verification), both userns
#   and SUID chrome-sandbox clone(CLONE_NEWPID|CLONE_NEWNET) return EPERM; fall back to
#   --no-sandbox ONLY when namespace creation is blocked by the outer container seccomp.
if [ "${COREVELOS_ELECTRON_NO_SANDBOX:-0}" = "1" ]; then
  EXTRA_FLAGS+=("--no-sandbox")
elif ! unshare --user true >/dev/null 2>&1 && ! unshare --net true >/dev/null 2>&1; then
  EXTRA_FLAGS+=("--no-sandbox")
fi

if [ "$(id -u)" -eq 0 ]; then
  exec su -s /bin/bash user -c "
    export HOME=/home/user
    export USER=user
    export LOGNAME=user
    export DISPLAY='${DISPLAY}'
    export XAUTHORITY='${XAUTHORITY}'
    export XDG_RUNTIME_DIR='${XDG_RUNTIME_DIR}'
    export DBUS_SESSION_BUS_ADDRESS='${DBUS_SESSION_BUS_ADDRESS}'
    export PULSE_RUNTIME_PATH='${PULSE_RUNTIME_PATH}'
    export GNOME_KEYRING_CONTROL='${GNOME_KEYRING_CONTROL}'
    export XDG_SESSION_TYPE='x11'
    export XDG_CURRENT_DESKTOP='XFCE'
    export LIBGL_ALWAYS_SOFTWARE=1
    export GALLIUM_DRIVER=llvmpipe
    export GTK_MODULES='gail:atk-bridge'
    export ACCESSIBILITY_ENABLED=1
    export OPENSKY_WHISPER_PORT='${OPENSKY_WHISPER_PORT}'
    [ -r '${PROVIDER_ENV_FILE}' ] && source '${PROVIDER_ENV_FILE}'
    exec '${OPENSKY_BIN}' ${EXTRA_FLAGS[*]} \"\$@\"
  " -- "$@"
else
  exec "${OPENSKY_BIN}" "${EXTRA_FLAGS[@]}" "$@"
fi

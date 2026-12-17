#!/usr/bin/env bash
set -euo pipefail

# Corevelos Desktop CUA boot script.
# Preserves envd (:49983) started by cube-entrypoint.sh and launches the
# unified X11/Xvnc + XFCE4 + PulseAudio virtual mic + ephemeral keyring +
# Desktop Studio/CUA gateway + lazy Whisper supervisor.

mkdir -p \
  /tmp/.X11-unix \
  /run/dbus \
  /run/user/1000 \
  /run/user/1000/pulse \
  /run/user/1000/keyring \
  /run/user/1000/keyrings \
  /var/log/desktop \
  /var/log/desktop/artifacts \
  /workspace \
  /home/user/Desktop \
  /home/user/.local/share

chmod 1777 /tmp/.X11-unix
chmod 0755 /run/dbus /var/log/desktop /var/log/desktop/artifacts
chown -R user:user /run/user/1000 /home/user/Desktop /var/log/desktop /home/user/.local/share
chmod 0700 /run/user/1000 /run/user/1000/keyring /run/user/1000/keyrings
chmod 0755 /run/user/1000/pulse
chown user:user /workspace || true
chmod 0775 /workspace || true

# Bind ~/.local/share/keyrings to the ephemeral runtime directory so every fresh
# boot starts with a clean, empty, unlocked session keyring (zero baked secrets).
if [ ! -L /home/user/.local/share/keyrings ]; then
  rm -rf /home/user/.local/share/keyrings
  ln -s /run/user/1000/keyrings /home/user/.local/share/keyrings
  chown -h user:user /home/user/.local/share/keyrings
fi

# Ensure .Xauthority exists for both `user` and `root` so python-xlib / pyautogui
# never fail with XauthError when invoked from envd (Xvnc runs with -ac).
touch /home/user/.Xauthority /root/.Xauthority
chown user:user /home/user/.Xauthority
chmod 0644 /home/user/.Xauthority /root/.Xauthority

# Clear stale X99 lock only if no Xvnc/Xvfb process is running.
if ! pgrep -x Xvnc >/dev/null 2>&1 && ! pgrep -x Xvfb >/dev/null 2>&1; then
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
fi

# Start system D-Bus once if not already active.
if [ ! -S /run/dbus/system_bus_socket ]; then
  rm -f /run/dbus/pid
  dbus-daemon --system --fork
fi

# Persist non-secret runtime mode / resolution / policy config for supervised child processes.
cat > /run/user/1000/corevelos-runtime.env <<EOF
COREVELOS_DESKTOP_MODE="${COREVELOS_DESKTOP_MODE:-standard}"
COREVELOS_RESOLUTION="${COREVELOS_RESOLUTION:-1920x1080}"
COREVELOS_APPROVAL_POLICY="${COREVELOS_APPROVAL_POLICY:-off}"
COREVELOS_AUTOSTART_OPENSKY="${COREVELOS_AUTOSTART_OPENSKY:-0}"
COREVELOS_WHISPER_IDLE_SECONDS="${COREVELOS_WHISPER_IDLE_SECONDS:-900}"
OPENSKY_CUSTOM_BASE_URL="${OPENSKY_CUSTOM_BASE_URL:-}"
OPENSKY_CUSTOM_MODEL="${OPENSKY_CUSTOM_MODEL:-}"
OPENSKY_MODEL="${OPENSKY_MODEL:-}"
EOF
chown user:user /run/user/1000/corevelos-runtime.env
chmod 0644 /run/user/1000/corevelos-runtime.env

# Store any launch-injected LLM provider env vars strictly in RAM-only tmpfs (0600 user:user).
# Only `opensky-launch` and `opensky-cli` source this file; Opensky's takeProviderEnvironment()
# immediately reads keys into memory and strips every *_API_KEY from child app environments.
PROVIDER_ENV_FILE="/run/user/1000/opensky-provider.env"
rm -f "${PROVIDER_ENV_FILE}"
umask 077
has_provider_env=0
for var_name in \
  OPENSKY_CUSTOM_BASE_URL \
  OPENSKY_CUSTOM_API_KEY \
  OPENSKY_CUSTOM_MODEL \
  OPENSKY_MODEL \
  OPENAI_API_KEY \
  GEMINI_API_KEY \
  OPENROUTER_API_KEY \
  AI_GATEWAY_API_KEY \
  DEEPSEEK_API_KEY \
  TRUSTEDROUTER_API_KEY; do
  val="${!var_name:-}"
  if [ -n "${val}" ]; then
    printf 'export %s=%q\n' "${var_name}" "${val}" >> "${PROVIDER_ENV_FILE}"
    has_provider_env=1
  fi
done
umask 022
if [ "${has_provider_env}" -eq 1 ]; then
  chown user:user "${PROVIDER_ENV_FILE}"
  chmod 0600 "${PROVIDER_ENV_FILE}"
fi

# If mode is `opensky` or COREVELOS_AUTOSTART_OPENSKY=1, start Opensky once Xfce is ready.
if [ "${COREVELOS_DESKTOP_MODE:-standard}" = "opensky" ] || [ "${COREVELOS_AUTOSTART_OPENSKY:-0}" = "1" ]; then
  (
    for _ in $(seq 1 60); do
      if [ -S /run/supervisor.sock ] && DISPLAY=:99 wmctrl -m >/dev/null 2>&1; then
        sleep 1
        supervisorctl -c /etc/supervisor/supervisord.conf start opensky >/dev/null 2>&1 || true
        break
      fi
      sleep 0.5
    done
  ) &
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf

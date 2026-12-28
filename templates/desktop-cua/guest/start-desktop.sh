#!/usr/bin/env bash
set -euo pipefail

# Corevelos Desktop CUA boot script.
# Preserves envd (:49983) started by cube-entrypoint.sh and launches the
# unified X11/Xvnc + XFCE4 + PulseAudio virtual mic + ephemeral keyring +
# Desktop Studio/CUA gateway supervisor.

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
EOF
chown user:user /run/user/1000/corevelos-runtime.env
chmod 0644 /run/user/1000/corevelos-runtime.env

exec /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf

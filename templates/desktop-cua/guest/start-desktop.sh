#!/usr/bin/env bash
set -euo pipefail

# Ensure runtime directories and permissions exist cleanly on boot/resume.
mkdir -p /tmp/.X11-unix /run/dbus /run/user/1000 /var/log/desktop /workspace /home/user/Desktop
chmod 1777 /tmp/.X11-unix
chmod 0755 /run/dbus /var/log/desktop
chown -R user:user /run/user/1000 /home/user/Desktop
chmod 0755 /run/user/1000
chown user:user /workspace || true
chmod 0775 /workspace || true

# Ensure .Xauthority exists for both `user` and `root` so python-xlib / pyautogui
# never fail with XauthError when invoked from envd (Xvfb runs with -ac).
touch /home/user/.Xauthority /root/.Xauthority
chown user:user /home/user/.Xauthority
chmod 0644 /home/user/.Xauthority /root/.Xauthority

# Clear stale X99 lock only if no Xvfb process is running.
if ! pgrep -x Xvfb >/dev/null 2>&1; then
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
fi

# Start system D-Bus once if not already active.
if [ ! -S /run/dbus/system_bus_socket ]; then
  rm -f /run/dbus/pid
  dbus-daemon --system --fork
fi

exec /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf

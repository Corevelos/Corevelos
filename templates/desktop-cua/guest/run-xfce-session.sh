#!/usr/bin/env bash
set -euo pipefail

export HOME=/home/user
export USER=user
export LOGNAME=user
export DISPLAY=:99
export XDG_RUNTIME_DIR=/run/user/1000
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
export PULSE_RUNTIME_PATH=/run/user/1000/pulse
export GNOME_KEYRING_CONTROL=/run/user/1000/keyring
export XDG_SESSION_TYPE=x11
export XDG_CURRENT_DESKTOP=XFCE
export LIBGL_ALWAYS_SOFTWARE=1
export GALLIUM_DRIVER=llvmpipe
export GTK_MODULES=gail:atk-bridge
export QT_ACCESSIBILITY=1
export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1
export ACCESSIBILITY_ENABLED=1
export NO_AT_BRIDGE=0

# Wait up to 20s for Xvnc (:99) and session D-Bus socket.
for _ in $(seq 1 40); do
  if xdpyinfo -display :99 >/dev/null 2>&1 && [ -S /run/user/1000/bus ]; then
    break
  fi
  sleep 0.5
done

# Disable screen blanking, screensaver, and DPMS so agents never see a black screen.
xset -display :99 s off >/dev/null 2>&1 || true
xset -display :99 -dpms >/dev/null 2>&1 || true
xset -display :99 s noblank >/dev/null 2>&1 || true
xsetroot -display :99 -solid "#0f172a" >/dev/null 2>&1 || true

# Enable GTK/GNOME toolkit accessibility and launch AT-SPI2 bus eagerly.
if command -v gsettings >/dev/null 2>&1; then
  gsettings set org.gnome.desktop.interface toolkit-accessibility true >/dev/null 2>&1 || true
fi

if [ -x /usr/libexec/at-spi-bus-launcher ]; then
  /usr/libexec/at-spi-bus-launcher --launch-immediately >/var/log/desktop/at-spi-launcher.log 2>&1 &
fi

# Wait briefly for AT-SPI2 to publish its X11 root property before starting XFCE apps.
for _ in $(seq 1 20); do
  if xprop -display :99 -root AT_SPI_BUS 2>/dev/null | grep -q 'unix:'; then
    break
  fi
  sleep 0.25
done

# Start XFCE4 desktop session in foreground for supervisord.
exec /usr/bin/xfce4-session

# syntax=docker/dockerfile:1.7
# Corevelos Linux Desktop Computer-Use / OSWorld-Compatible MicroVM (`corevelos-desktop-cua`)
#
# Built directly on official CubeSandbox base (`2026.16`, Ubuntu 22.04, envd 0.5.13).
# Preserves ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]
# verbatim so `envd -port 49983 -isnotfc` always starts before CMD launches the
# CPU-only XFCE4 + Xvfb + x11vnc + noVNC + AT-SPI2 desktop supervisor.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG PYAUTOGUI_VERSION=0.9.54

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/run/user/1000 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
    LIBGL_ALWAYS_SOFTWARE=1 \
    GALLIUM_DRIVER=llvmpipe \
    GTK_MODULES=gail:atk-bridge \
    QT_ACCESSIBILITY=1 \
    QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 \
    ACCESSIBILITY_ENABLED=1 \
    NO_AT_BRIDGE=0

# 1. Core X11/Xvfb display stack, XFCE4 desktop, D-Bus, AT-SPI2, VNC/noVNC, and GUI automation tools
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      adwaita-icon-theme \
      at-spi2-core \
      ca-certificates \
      curl \
      dbus \
      dbus-x11 \
      desktop-file-utils \
      fonts-dejavu-core \
      fonts-liberation \
      fonts-noto-core \
      gir1.2-atspi-2.0 \
      git \
      gnupg \
      jq \
      libatk-adaptor \
      libatk-bridge2.0-0 \
      libgail-common \
      libgail18 \
      libgl1-mesa-dri \
      libgl1-mesa-glx \
      maim \
      mesa-utils \
      novnc \
      procps \
      python3 \
      python3-dev \
      python3-pil \
      python3-pip \
      python3-pyatspi \
      python3-tk \
      python3-xlib \
      scrot \
      sudo \
      supervisor \
      unzip \
      websockify \
      wmctrl \
      x11-utils \
      x11-xserver-utils \
      x11vnc \
      xclip \
      xdg-utils \
      xdotool \
      xfce4 \
      xfce4-screenshooter \
      xfce4-terminal \
      xsel \
      xvfb \
    && apt-get purge -y xfce4-screensaver light-locker xfce4-power-manager >/dev/null 2>&1 || true \
    && apt-get autoremove -y --purge >/dev/null 2>&1 || true \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

# 2. PyAutoGUI (not packaged in Ubuntu 22.04 apt)
RUN pip3 install --no-cache-dir "pyautogui==${PYAUTOGUI_VERSION}" \
    && python3 -c "import importlib.util, PIL, pyatspi; assert importlib.util.find_spec('pyautogui'); print('PY_GUI_DEPS_OK')"

# 3. Official signed apt repositories for Google Chrome Stable and VS Code, plus OSWorld apps
RUN install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL --retry 3 https://dl.google.com/linux/linux_signing_key.pub \
       | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
    && chmod 0644 /etc/apt/keyrings/google-chrome.gpg \
    && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
       > /etc/apt/sources.list.d/google-chrome.list \
    && curl -fsSL --retry 3 https://packages.microsoft.com/keys/microsoft.asc \
       | gpg --dearmor -o /etc/apt/keyrings/microsoft.gpg \
    && chmod 0644 /etc/apt/keyrings/microsoft.gpg \
    && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/code stable main" \
       > /etc/apt/sources.list.d/vscode.list \
    && apt-get update -qq \
    && apt-get install -y --no-install-recommends \
      code \
      gimp \
      google-chrome-stable \
      libreoffice-calc \
      libreoffice-gtk3 \
      libreoffice-impress \
      libreoffice-writer \
      thunderbird \
      vlc \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && command -v google-chrome-stable soffice localc lowriter loimpress code gimp vlc thunderbird

# 4. Create non-root desktop user (UID 1000) so XFCE4, Chrome, VS Code, and VLC run cleanly
RUN if ! id -u user >/dev/null 2>&1; then \
      useradd -m -u 1000 -s /bin/bash user; \
    fi \
    && echo "user ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-corevelos-user \
    && chmod 0440 /etc/sudoers.d/90-corevelos-user \
    && mkdir -p /workspace /home/user/Desktop /home/user/.config/autostart /home/user/.config/xfce4/xfconf/xfce-perchannel-xml /var/log/desktop /opt/corevelos/desktop-cua \
    && chown -R user:user /home/user /workspace \
    && chmod 0775 /workspace

# 5. Disable XFCE4 compositing and screen lock/power manager autostart for crisp CPU-only evals
RUN cat > /home/user/.config/xfce4/xfconf/xfce-perchannel-xml/xfwm4.xml <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfwm4" version="1.0">
  <property name="general" type="empty">
    <property name="use_compositing" type="bool" value="false"/>
    <property name="workspace_count" type="int" value="1"/>
  </property>
</channel>
EOF
RUN for app in xfce4-screensaver light-locker xfce4-power-manager; do \
      printf '[Desktop Entry]\nHidden=true\n' > "/home/user/.config/autostart/${app}.desktop"; \
    done \
    && chown -R user:user /home/user/.config

# 6. Auto-redirect noVNC root `/` straight into fullscreen scaled live desktop
RUN cat > /usr/share/novnc/index.html <<'EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=true&resize=scale" />
  <title>Corevelos Desktop</title>
</head>
<body>
  <a href="vnc.html?autoconnect=true&resize=scale">Open Corevelos Desktop (noVNC)</a>
</body>
</html>
EOF

# 7. Install Corevelos desktop supervisor, launchers, session D-Bus config, and verification script
COPY guest/start-desktop.sh /usr/local/bin/start-desktop.sh
COPY guest/run-xfce-session.sh /usr/local/bin/run-xfce-session.sh
COPY guest/run-x11vnc.sh /usr/local/bin/run-x11vnc.sh
COPY guest/chrome-cdp.sh /usr/local/bin/chrome-cdp
COPY guest/code-cua.sh /usr/local/bin/code-cua
COPY guest/supervisord.conf /etc/supervisor/supervisord.conf
COPY guest/corevelos-session.conf /etc/dbus-1/corevelos-session.conf
COPY guest/corevelos-desktop.sh /etc/profile.d/corevelos-desktop.sh
COPY guest/verify-desktop.py /opt/corevelos/desktop-cua/verify-desktop.py
COPY guest/README.md /opt/corevelos/desktop-cua/README.md
COPY versions.json /opt/corevelos/desktop-cua/versions.json

RUN chmod 0755 \
      /usr/local/bin/start-desktop.sh \
      /usr/local/bin/run-xfce-session.sh \
      /usr/local/bin/run-x11vnc.sh \
      /usr/local/bin/chrome-cdp \
      /usr/local/bin/code-cua \
      /opt/corevelos/desktop-cua/verify-desktop.py \
    && chmod 0644 \
      /etc/supervisor/supervisord.conf \
      /etc/dbus-1/corevelos-session.conf \
      /etc/profile.d/corevelos-desktop.sh \
      /opt/corevelos/desktop-cua/README.md \
      /opt/corevelos/desktop-cua/versions.json \
    && ln -sf /usr/local/bin/chrome-cdp /usr/local/bin/chromium \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-desktop.sh ] && . /etc/profile.d/corevelos-desktop.sh' >> /root/.bashrc \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-desktop.sh ] && . /etc/profile.d/corevelos-desktop.sh' >> /home/user/.bashrc \
    && touch /home/user/.Xauthority /root/.Xauthority \
    && chown user:user /home/user/.bashrc /home/user/.Xauthority \
    && chmod 0644 /home/user/.Xauthority /root/.Xauthority

ENV XAUTHORITY=/home/user/.Xauthority

# 8. Desktop application shortcuts (Chrome CDP, LibreOffice, VS Code, GIMP, VLC, Thunderbird, Terminal)
RUN cat > /home/user/Desktop/google-chrome.desktop <<'EOF'
[Desktop Entry]
Version=1.0
Type=Application
Name=Google Chrome
Exec=/usr/local/bin/chrome-cdp %U
Icon=google-chrome
Terminal=false
EOF
RUN cat > /home/user/Desktop/code.desktop <<'EOF'
[Desktop Entry]
Version=1.0
Type=Application
Name=VS Code
Exec=/usr/local/bin/code-cua %F
Icon=com.visualstudio.code
Terminal=false
EOF
RUN for f in libreoffice-writer.desktop libreoffice-calc.desktop libreoffice-impress.desktop gimp.desktop vlc.desktop thunderbird.desktop xfce4-terminal.desktop; do \
      if [ -f "/usr/share/applications/${f}" ]; then \
        cp "/usr/share/applications/${f}" "/home/user/Desktop/${f}"; \
      fi; \
    done \
    && chmod 0755 /home/user/Desktop/*.desktop \
    && chown -R user:user /home/user/Desktop

WORKDIR /workspace
EXPOSE 49983 5900 6080 9222

# Inherit base ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]
CMD ["/usr/local/bin/start-desktop.sh"]

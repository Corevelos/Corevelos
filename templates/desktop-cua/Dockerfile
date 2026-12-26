# syntax=docker/dockerfile:1.7
# Corevelos Unified Linux Desktop (Computer-Use & Opensky) MicroVM (`corevelos-desktop-cua`)
#
# Single flagship Linux desktop MicroVM template serving:
#   1. Opensky v0.9.0 interactive voice & text demo (with local Whisper + browser virtual mic)
#   2. Parallel computer-use evals & RL rollouts (fast Xvnc + /cua/* API + deterministic state)
#   3. External computer-use & coding agents (OpenAI/Anthropic/Google CUA, MCP, Claude Code, Codex)
#   4. Multi-tenant sandbox-per-user embedded desktop sessions (restricted preview + scoped tokens)
#   5. Back-office GUI automation (risky-action approval gate + JSONL audit trail)
#   6. Parallel GUI testing (fresh clean state + screenshot/state proof artifacts)
#
# Built directly on official CubeSandbox base (`2026.16`, Ubuntu 22.04, envd 0.5.13).
# Preserves ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]
# verbatim so `envd -port 49983 -isnotfc` always starts before CMD launches supervisord.

# ── Stage 1: Build portable pinned whisper.cpp v1.9.6 (`whisper-server`) + weights ──
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472 AS whisper-builder

ARG WHISPER_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
ARG WHISPER_MODEL=ggml-base-q5_1.bin
ARG WHISPER_MODEL_SHA256=422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      cmake \
      curl \
      git \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /build/src /out \
    && git -C /build/src init -q \
    && git -C /build/src fetch -q --depth 1 https://github.com/ggml-org/whisper.cpp.git "${WHISPER_COMMIT}" \
    && git -C /build/src checkout -q FETCH_HEAD \
    && cmake -S /build/src -B /build/out \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=OFF \
      -DGGML_NATIVE=OFF \
      -DGGML_OPENMP=OFF \
      -DGGML_CCACHE=OFF \
      -DWHISPER_BUILD_IS_DEV=OFF \
      -DWHISPER_BUILD_TESTS=OFF \
    && cmake --build /build/out --config Release --target whisper-server --parallel "$(nproc)" \
    && install -m 0755 /build/out/bin/whisper-server /out/whisper-server \
    && strip /out/whisper-server \
    && install -m 0644 /build/src/LICENSE /out/LICENSE \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 300 \
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/${WHISPER_MODEL}" \
      -o "/out/${WHISPER_MODEL}" \
    && echo "${WHISPER_MODEL_SHA256}  /out/${WHISPER_MODEL}" | sha256sum -c -

# ── Stage 2: Fetch & SHA-256 verify Opensky v0.9.0 Linux x64 + headless CLI source ──
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472 AS opensky-stage

ARG OPENSKY_VERSION=0.9.0
ARG OPENSKY_TAR_SHA256=154860f54198069bc0e0ede5f7f9a9e9149f2acce320cd1feb52b5b6aa1cc483
ARG OPENSKY_COMMIT=d0571d411e81f38fad90f5b14ab87dc937f5f214
ARG OPENSKY_SRC_SHA256=c5ea87a57e26f112334adf1833fbaa4db01bbe255fa69e59292bdd3d8eb14521

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      tar \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/opensky /opt/opensky-cli /tmp/stage \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 300 \
      "https://github.com/saadkamal/opensky/releases/download/v${OPENSKY_VERSION}/Opensky-${OPENSKY_VERSION}-linux-x64.tar.gz" \
      -o /tmp/stage/opensky.tar.gz \
    && echo "${OPENSKY_TAR_SHA256}  /tmp/stage/opensky.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/stage/opensky.tar.gz -C /opt/opensky --strip-components=1 --no-same-owner \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 300 \
      "https://github.com/saadkamal/opensky/archive/${OPENSKY_COMMIT}.tar.gz" \
      -o /tmp/stage/opensky-src.tar.gz \
    && echo "${OPENSKY_SRC_SHA256}  /tmp/stage/opensky-src.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/stage/opensky-src.tar.gz -C /tmp/stage --no-same-owner \
    && cp -a "/tmp/stage/opensky-${OPENSKY_COMMIT}/app" /opt/opensky-cli/app \
    && cp -a "/tmp/stage/opensky-${OPENSKY_COMMIT}/bin" /opt/opensky-cli/bin \
    && cp -a "/tmp/stage/opensky-${OPENSKY_COMMIT}/LICENSE" /opt/opensky-cli/LICENSE \
    && chmod 0755 /opt/opensky/opensky /opt/opensky-cli/bin/opensky-cli.js \
    && rm -rf /tmp/stage

# ── Stage 3: Final Corevelos Desktop CUA + Opensky MicroVM Image ────────────────────
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG PYAUTOGUI_VERSION=0.9.54
ARG NODE_VERSION=24.20.0
ARG NODE_SHA256=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2
ARG CODEX_RELEASE=rust-v0.175.0
ARG CODEX_SHA256=9ed2110b4f0a2792faa7ee5a6bec2c56c14204470affbdef0f03c4c184299c42
ARG WS_VERSION=8.23.2
ARG UBUNTU_MIRROR=""

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/run/user/1000 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
    PULSE_RUNTIME_PATH=/run/user/1000/pulse \
    GNOME_KEYRING_CONTROL=/run/user/1000/keyring \
    XDG_SESSION_TYPE=x11 \
    XDG_CURRENT_DESKTOP=XFCE \
    LIBGL_ALWAYS_SOFTWARE=1 \
    GALLIUM_DRIVER=llvmpipe \
    GTK_MODULES=gail:atk-bridge \
    QT_ACCESSIBILITY=1 \
    QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 \
    ACCESSIBILITY_ENABLED=1 \
    NO_AT_BRIDGE=0 \
    OPENSKY_WHISPER_PORT=8178

# 1. Core X11/TigerVNC Xvnc display stack, polished XFCE4 desktop, D-Bus, AT-SPI2,
#    PulseAudio virtual audio, ephemeral Secret Service keyring, Electron runtime libs,
#    noVNC assets, and GUI automation tools.
RUN if [ -n "${UBUNTU_MIRROR}" ]; then \
      cp /etc/apt/sources.list /etc/apt/sources.list.corevelos.orig \
      && sed -i "s|http://archive.ubuntu.com/ubuntu|${UBUNTU_MIRROR}|g" /etc/apt/sources.list; \
    fi \
    && apt-get update -qq && apt-get install -y --no-install-recommends \
      adwaita-icon-theme \
      arc-theme \
      at-spi2-core \
      ca-certificates \
      curl \
      dbus \
      dbus-x11 \
      desktop-file-utils \
      ffmpeg \
      fonts-dejavu-core \
      fonts-jetbrains-mono \
      fonts-liberation \
      fonts-noto-color-emoji \
      fonts-noto-core \
      gir1.2-atspi-2.0 \
      git \
      gnome-calculator \
      gnome-keyring \
      gnupg \
      jq \
      libasound2 \
      libatk-adaptor \
      libatk-bridge2.0-0 \
      libayatana-appindicator3-1 \
      libdrm2 \
      libgail-common \
      libgail18 \
      libgbm1 \
      libgl1-mesa-dri \
      libgl1-mesa-glx \
      libgtk-3-0 \
      libnss3 \
      librsvg2-bin \
      librsvg2-common \
      libsecret-1-0 \
      libxss1 \
      libxtst6 \
      maim \
      mesa-utils \
      mousepad \
      novnc \
      papirus-icon-theme \
      procps \
      pulseaudio \
      pulseaudio-utils \
      python3 \
      python3-dbus \
      python3-dev \
      python3-pil \
      python3-pip \
      python3-pyatspi \
      python3-tk \
      python3-xlib \
      scrot \
      sudo \
      supervisor \
      tigervnc-standalone-server \
      unzip \
      wmctrl \
      x11-utils \
      x11-xserver-utils \
      xclip \
      xdg-utils \
      xdotool \
      xfce4 \
      xfce4-screenshooter \
      xfce4-statusnotifier-plugin \
      xfce4-terminal \
      xsel \
      xz-utils \
    && apt-get purge -y xfce4-screensaver light-locker xfce4-power-manager >/dev/null 2>&1 || true \
    && apt-get autoremove -y --purge >/dev/null 2>&1 || true \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

# 2. PyAutoGUI (not packaged in Ubuntu 22.04 apt)
RUN pip3 install --no-cache-dir "pyautogui==${PYAUTOGUI_VERSION}" \
    && python3 -c "import dbus, importlib.util, PIL, pyatspi, Xlib; assert importlib.util.find_spec('pyautogui'); print('PY_GUI_DEPS_OK')"

# 3. Node.js 24 LTS (pinned tarball + SHA-256) + Codex CLI (enables ChatGPT sign-in in Opensky on Linux)
RUN curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      -o /tmp/node.tar.xz \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
    && rm -f /tmp/node.tar.xz \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://github.com/openai/codex/releases/download/${CODEX_RELEASE}/codex-x86_64-unknown-linux-musl.tar.gz" \
      -o /tmp/codex.tar.gz \
    && echo "${CODEX_SHA256}  /tmp/codex.tar.gz" | sha256sum -c - \
    && mkdir -p /tmp/codex-extract \
    && tar -xzf /tmp/codex.tar.gz -C /tmp/codex-extract \
    && install -m 0755 /tmp/codex-extract/codex-x86_64-unknown-linux-musl /usr/local/bin/codex \
    && rm -rf /tmp/codex.tar.gz /tmp/codex-extract \
    && node --version && codex --version

# 4. Official signed apt repositories for Google Chrome Stable and VS Code, plus OSWorld/back-office apps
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
    && if [ -f /etc/apt/sources.list.corevelos.orig ]; then \
      mv /etc/apt/sources.list.corevelos.orig /etc/apt/sources.list; \
    fi \
    && command -v google-chrome-stable soffice localc lowriter loimpress code gimp vlc thunderbird

# 5. Copy verified Opensky v0.9.0 Electron app, opensky-cli, and local whisper-server + ggml-base-q5_1
COPY --from=opensky-stage /opt/opensky /opt/opensky
COPY --from=opensky-stage /opt/opensky-cli /opt/opensky-cli
COPY --from=whisper-builder /out /opt/opensky-whisper

# Keep Chromium SUID sandbox intact (root:root 4755) so Electron runs sandboxed as non-root UID 1000
RUN if [ -f /opt/opensky/chrome-sandbox ]; then \
      chown root:root /opt/opensky/chrome-sandbox && chmod 4755 /opt/opensky/chrome-sandbox; \
    fi

# 6. Install minimal zero-bloat WebSocket dependency (`ws`, MIT) for desktop-gateway
RUN mkdir -p /opt/corevelos/desktop-cua/portal \
    && printf '{"name":"corevelos-desktop-gateway","private":true,"type":"module","dependencies":{"ws":"%s"}}\n' "${WS_VERSION}" \
       > /opt/corevelos/desktop-cua/package.json \
    && npm --prefix /opt/corevelos/desktop-cua install --omit=dev --no-audit --no-fund \
    && npm cache clean --force \
    && rm -rf /root/.npm

# 7. Create non-root desktop user (UID 1000) so XFCE4, Opensky, Chrome, VS Code, and VLC run cleanly
RUN if ! id -u user >/dev/null 2>&1; then \
      useradd -m -u 1000 -s /bin/bash user; \
    fi \
    && echo "user ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-corevelos-user \
    && chmod 0440 /etc/sudoers.d/90-corevelos-user \
    && mkdir -p \
      /workspace \
      /home/user/Desktop \
      /home/user/Downloads \
      /home/user/Documents \
      /home/user/.config/autostart \
      /home/user/.config/xfce4/xfconf/xfce-perchannel-xml \
      /home/user/.local/share \
      /var/log/desktop/artifacts \
      /usr/share/backgrounds \
    && chown -R user:user /home/user /workspace /var/log/desktop \
    && chmod 0775 /workspace

# 8. Polished dark-modern XFCE4 config (Arc-Dark + Papirus-Dark + XRender compositing + StatusNotifier tray)
COPY guest/xfce-config/xfwm4.xml /home/user/.config/xfce4/xfconf/xfce-perchannel-xml/xfwm4.xml
COPY guest/xfce-config/xsettings.xml /home/user/.config/xfce4/xfconf/xfce-perchannel-xml/xsettings.xml
COPY guest/xfce-config/xfce4-desktop.xml /home/user/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml
COPY guest/xfce-config/xfce4-panel.xml /home/user/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml
COPY guest/corevelos-wallpaper.svg /usr/share/backgrounds/corevelos-wallpaper.svg

RUN rsvg-convert -w 1920 -h 1080 /usr/share/backgrounds/corevelos-wallpaper.svg -o /usr/share/backgrounds/corevelos-wallpaper.png \
    && for app in xfce4-screensaver light-locker xfce4-power-manager; do \
      printf '[Desktop Entry]\nHidden=true\n' > "/home/user/.config/autostart/${app}.desktop"; \
    done \
    && chown -R user:user /home/user/.config

# 9. Install Corevelos desktop supervisor, launchers, gateway, Browser Studio UI,
#    desktop entries, and verification suite in one clean layer (faster builds & OCI unpack).
COPY guest/ /tmp/corevelos-guest/
COPY versions.json /opt/corevelos/desktop-cua/versions.json

RUN install -m 0755 /tmp/corevelos-guest/start-desktop.sh /usr/local/bin/start-desktop.sh \
    && install -m 0755 /tmp/corevelos-guest/run-xvnc.sh /usr/local/bin/run-xvnc.sh \
    && install -m 0755 /tmp/corevelos-guest/run-pulseaudio.sh /usr/local/bin/run-pulseaudio.sh \
    && install -m 0755 /tmp/corevelos-guest/run-keyring.sh /usr/local/bin/run-keyring.sh \
    && install -m 0755 /tmp/corevelos-guest/run-xfce-session.sh /usr/local/bin/run-xfce-session.sh \
    && install -m 0755 /tmp/corevelos-guest/opensky-launch.sh /usr/local/bin/opensky-launch \
    && install -m 0755 /tmp/corevelos-guest/opensky-cli.sh /usr/local/bin/opensky-cli \
    && install -m 0755 /tmp/corevelos-guest/chrome-cdp.sh /usr/local/bin/chrome-cdp \
    && install -m 0755 /tmp/corevelos-guest/code-cua.sh /usr/local/bin/code-cua \
    && install -m 0644 /tmp/corevelos-guest/supervisord.conf /etc/supervisor/supervisord.conf \
    && install -m 0644 /tmp/corevelos-guest/corevelos-session.conf /etc/dbus-1/corevelos-session.conf \
    && install -m 0644 /tmp/corevelos-guest/corevelos-desktop.sh /etc/profile.d/corevelos-desktop.sh \
    && install -m 0755 /tmp/corevelos-guest/desktop-gateway.mjs /opt/corevelos/desktop-cua/desktop-gateway.mjs \
    && install -m 0755 /tmp/corevelos-guest/whisper-lazy.mjs /opt/corevelos/desktop-cua/whisper-lazy.mjs \
    && install -m 0755 /tmp/corevelos-guest/verify-desktop.py /opt/corevelos/desktop-cua/verify-desktop.py \
    && install -m 0644 /tmp/corevelos-guest/README.md /opt/corevelos/desktop-cua/README.md \
    && install -d -m 0755 /opt/corevelos/desktop-cua/portal \
    && install -m 0644 /tmp/corevelos-guest/portal/index.html /opt/corevelos/desktop-cua/portal/index.html \
    && install -m 0644 /tmp/corevelos-guest/portal/studio.css /opt/corevelos/desktop-cua/portal/studio.css \
    && install -m 0644 /tmp/corevelos-guest/portal/studio.js /opt/corevelos/desktop-cua/portal/studio.js \
    && install -m 0644 /tmp/corevelos-guest/portal/mic-worklet.js /opt/corevelos/desktop-cua/portal/mic-worklet.js \
    && chmod 0644 /opt/corevelos/desktop-cua/versions.json \
    && rm -rf /tmp/corevelos-guest \
    && ln -sf /usr/local/bin/chrome-cdp /usr/local/bin/chromium \
    && ln -sf /usr/local/bin/opensky-launch /usr/local/bin/opensky \
    && ln -sfn /opt/corevelos/desktop-cua/node_modules /opt/opensky-cli/node_modules \
    && ln -sf /usr/bin/mousepad /usr/local/bin/gnome-text-editor \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-desktop.sh ] && . /etc/profile.d/corevelos-desktop.sh' >> /root/.bashrc \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-desktop.sh ] && . /etc/profile.d/corevelos-desktop.sh' >> /home/user/.bashrc \
    && touch /home/user/.Xauthority /root/.Xauthority \
    && chown user:user /home/user/.bashrc /home/user/.Xauthority \
    && chmod 0644 /home/user/.Xauthority /root/.Xauthority \
    && if [ -f /opt/opensky/resources/icon.png ]; then \
      install -D -m 0644 /opt/opensky/resources/icon.png /usr/share/icons/hicolor/256x256/apps/opensky.png; \
    fi \
    && printf '[Desktop Entry]\nVersion=1.0\nType=Application\nName=Opensky\nComment=Control your desktop by voice or text\nExec=/usr/local/bin/opensky-launch %%U\nIcon=opensky\nTerminal=false\nCategories=Utility;\n' \
       > /usr/share/applications/opensky.desktop \
    && cp /usr/share/applications/opensky.desktop /home/user/Desktop/opensky.desktop \
    && printf '[Desktop Entry]\nVersion=1.0\nType=Application\nName=Google Chrome\nExec=/usr/local/bin/chrome-cdp %%U\nIcon=google-chrome\nTerminal=false\n' \
       > /home/user/Desktop/google-chrome.desktop \
    && printf '[Desktop Entry]\nVersion=1.0\nType=Application\nName=VS Code\nExec=/usr/local/bin/code-cua %%F\nIcon=com.visualstudio.code\nTerminal=false\n' \
       > /home/user/Desktop/code.desktop \
    && for f in libreoffice-writer.desktop libreoffice-calc.desktop xfce4-terminal.desktop org.gnome.Calculator.desktop mousepad.desktop; do \
      if [ -f "/usr/share/applications/${f}" ]; then \
        cp "/usr/share/applications/${f}" "/home/user/Desktop/${f}"; \
      fi; \
    done \
    && chmod 0755 /home/user/Desktop/*.desktop \
    && chown -R user:user /home/user/Desktop \
    && test ! -e /root/.codex/auth.json \
    && test ! -e /home/user/.codex/auth.json \
    && test ! -e /home/user/.config/Opensky/preferences.json \
    && test ! -e /home/user/.config/opensky/preferences.json

ENV XAUTHORITY=/home/user/.Xauthority

WORKDIR /workspace

# Direct SSH overlay: sshd on 127.0.0.1:22 + websocat WS->TCP on 0.0.0.0:8081.
# Keys are provisioned into /root/.ssh/authorized_keys; the wrapper starts
# sshd/websocat then execs the stock cube-entrypoint (CMD stays start-desktop.sh).
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84
RUN set -eux; \
    apt-get update -qq; \
    apt-get install -y --no-install-recommends openssh-client openssh-server; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://github.com/vi/websocat/releases/download/v${WEBSOCAT_VERSION}/websocat.x86_64-unknown-linux-musl" \
      -o /usr/local/bin/websocat; \
    echo "${WEBSOCAT_SHA256}  /usr/local/bin/websocat" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/websocat; \
    test -x /usr/local/bin/websocat; \
    test "$(/usr/local/bin/websocat --version)" = "websocat ${WEBSOCAT_VERSION}"; \
    rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub; \
    mkdir -p /run/sshd /opt/corevelos/ssh /root/.ssh; \
    chmod 0755 /run/sshd; chmod 0700 /root/.ssh; \
    touch /root/.ssh/authorized_keys; chmod 0600 /root/.ssh/authorized_keys

COPY guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1

EXPOSE 49983 5900 6080 9222 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]
CMD ["/usr/local/bin/start-desktop.sh"]

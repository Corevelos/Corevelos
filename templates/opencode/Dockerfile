# syntax=docker/dockerfile:1.7
# Corevelos Velos Agent (OpenCode) MicroVM (`corevelos-opencode`)
#
# Built directly on top of official CubeSandbox base (`2026.16`, Ubuntu 22.04,
# envd 0.5.13 on :49983) and includes the first-party direct-SSH overlay:
# OpenSSH on loopback :22 behind a WebSocket-to-TCP bridge on :8081, reached
# through CubeProxy at wss://8081-<sandboxId>.<domain>. Drops unused Jupyter
# (:49999) to cut idle RAM by ~200 MiB and tunes OpenCode v1.19.6 for fast,
# air-gap-safe cold boots and high concurrency on 1 vCPU / 2 GiB MicroVMs
# (hotplug-scalable to 16 vCPU / 32 GiB).
#
# Build context: repository root (`.`) so all Velos skills, `/workspace/AGENTS.md`,
# and runtime defaults are baked directly from `packages/control-plane/` with zero drift.

FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv-bin
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG OPENCODE_VERSION=1.19.6
ARG OPENCODE_SHA256=47734e08968b30cc22a0bffb6d9feeed76ad4aa743213a12122040392d09a057
ARG NODE_VERSION=24.20.0
ARG NODE_SHA256=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2
ARG PNPM_VERSION=10.28.0
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    HOME=/root \
    PATH="/root/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    OPENCODE_DISABLE_AUTOUPDATE=true \
    OPENCODE_DISABLE_MODELS_FETCH=true \
    OPENCODE_DISABLE_LSP_DOWNLOAD=true \
    OPENCODE_DISABLE_EMBEDDED_WEB_UI=true \
    OPENCODE_DISABLE_DEFAULT_PLUGINS=true \
    OPENCODE_DISABLE_CLAUDE_CODE=true \
    OPENCODE_DISABLE_TERMINAL_TITLE=true \
    OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true

# 1. Core coding-agent CLI, search, build, process, and Python toolchain
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      bash \
      bubblewrap \
      build-essential \
      ca-certificates \
      curl \
      fd-find \
      git \
      gnupg \
      jq \
      less \
      openssh-client \
      openssh-server \
      patch \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      sqlite3 \
      tmux \
      unzip \
      xz-utils \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# 2. Pinned uv / uvx binaries for fast Python environment setup
COPY --from=uv-bin /uv /usr/local/bin/uv
COPY --from=uv-bin /uvx /usr/local/bin/uvx

# 3. Node.js 24 LTS + pnpm (pinned tarball + SHA-256)
RUN curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      -o /tmp/node.tar.xz \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
    && rm -f /tmp/node.tar.xz \
    && npm install -g --no-audit --no-fund "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force \
    && rm -rf /root/.npm \
    && node --version && npm --version && pnpm --version

# 4. Pinned OpenCode v1.19.6 binary (official release + SHA-256)
RUN mkdir -p /root/.opencode/bin /workspace \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 240 \
      "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" \
      -o /tmp/opencode.tar.gz \
    && echo "${OPENCODE_SHA256}  /tmp/opencode.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/opencode.tar.gz -C /root/.opencode/bin \
    && chmod 0755 /root/.opencode/bin/opencode \
    && ln -sf /root/.opencode/bin/opencode /usr/local/bin/opencode \
    && rm -f /tmp/opencode.tar.gz \
    && test "$(opencode --version)" = "${OPENCODE_VERSION}"

# 5. Pre-install locked @opencode-ai/plugin in both discovery dirs (hardlinked to avoid duplicate disk)
COPY templates/opencode/guest/package.json /opt/corevelos/velos/dependencies/package.json
COPY templates/opencode/guest/package-lock.json /opt/corevelos/velos/dependencies/package-lock.json

RUN mkdir -p /root/.config/opencode /workspace/.opencode \
    && cp /opt/corevelos/velos/dependencies/package.json /opt/corevelos/velos/dependencies/package-lock.json /root/.config/opencode/ \
    && npm --prefix /root/.config/opencode ci --omit=dev --no-audit --no-fund --ignore-scripts \
    && cp /opt/corevelos/velos/dependencies/package.json /opt/corevelos/velos/dependencies/package-lock.json /workspace/.opencode/ \
    && cp -al /root/.config/opencode/node_modules /workspace/.opencode/node_modules \
    && npm cache clean --force \
    && rm -rf /root/.npm /tmp/npm-*

# 6. Bake Velos skills, AGENTS.md, runtime defaults, manifest, and verification suite
COPY templates/opencode/guest/stage-velos-assets.mjs /tmp/stage-velos-assets.mjs
COPY templates/opencode/guest/verify.py /opt/corevelos/velos/verify.py
COPY templates/opencode/versions.json /opt/corevelos/velos/versions.json
COPY packages/control-plane/skills /tmp/velos-src/packages/control-plane/skills
COPY packages/control-plane/src/velos/knowledge.ts /tmp/velos-src/packages/control-plane/src/velos/knowledge.ts
COPY packages/control-plane/src/velos/runtime.ts /tmp/velos-src/packages/control-plane/src/velos/runtime.ts
COPY packages/control-plane/src/velos/permissions.ts /tmp/velos-src/packages/control-plane/src/velos/permissions.ts

RUN node /tmp/stage-velos-assets.mjs /tmp/velos-src "${OPENCODE_VERSION}" \
    && rm -rf /tmp/velos-src /tmp/stage-velos-assets.mjs \
    && chmod 0755 /opt/corevelos/velos/verify.py \
    && chmod 0644 /opt/corevelos/velos/versions.json \
    && chmod 0775 /workspace \
    && python3 /opt/corevelos/velos/verify.py --prepare \
    && rm -rf /tmp/* /var/tmp/* \
    && test ! -e /workspace/opencode.json \
    && test ! -e /root/.local/share/opencode/auth.json

# 7. Direct SSH access overlay: sshd on 127.0.0.1:22 + websocat WS->TCP on
#    0.0.0.0:8081. Keys are provisioned by the control plane into
#    /root/.ssh/authorized_keys; host keys are generated per boot (not baked).
RUN set -eux; \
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

COPY templates/opencode/guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY templates/opencode/guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY templates/opencode/guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1

WORKDIR /workspace
EXPOSE 3000 4096 4173 5000 5173 8000 8080 8888 49983 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

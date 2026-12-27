# syntax=docker/dockerfile:1.7
# Corevelos T3 Code MicroVM (`corevelos-t3code`)
#
# T3 Code v0.1.18 self-hosted server (bundled web client on :3773) with OpenCode
# 1.19.6, Codex CLI 0.175.0, Node.js 24 + pnpm, a coding toolchain, and the
# first-party direct-SSH overlay (OpenSSH on loopback :22 behind websocat on
# :8081). The `corevelos-t3code` helper starts the server idempotently, wires
# Corevelos Managed AI into the OpenCode provider from process environment
# variables (API keys are never written to disk), and mints T3 pairing links.
# Nothing here forks or wraps T3 Code's API, web client, or data format.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG T3CODE_VERSION=0.1.18
ARG T3CODE_SHA256=f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2
ARG OPENCODE_VERSION=1.19.6
ARG OPENCODE_SHA256=47734e08968b30cc22a0bffb6d9feeed76ad4aa743213a12122040392d09a057
ARG CODEX_RELEASE=rust-v0.175.0
ARG CODEX_SHA256=9ed2110b4f0a2792faa7ee5a6bec2c56c14204470affbdef0f03c4c184299c42
ARG NODE_VERSION=24.20.0
ARG NODE_SHA256=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2
ARG PNPM_VERSION=10.28.0
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    HOME=/root \
    T3CODE_HOME=/root/.t3 \
    PATH="/root/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    OPENCODE_DISABLE_AUTOUPDATE=true \
    OPENCODE_DISABLE_LSP_DOWNLOAD=true

# 1. Coding toolchain, shell utilities and OpenSSH
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      bash \
      bubblewrap \
      build-essential \
      ca-certificates \
      curl \
      fd-find \
      file \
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
      tini \
      tmux \
      unzip \
      util-linux \
      xz-utils \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# 2. Node.js 24 LTS + pnpm (pinned tarball + SHA-256)
RUN curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      -o /tmp/node.tar.xz \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
    && rm -f /tmp/node.tar.xz \
    && npm install -g --no-audit --no-fund "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force \
    && rm -rf /root/.npm \
    && test "$(node --version)" = "v${NODE_VERSION}" \
    && test "$(pnpm --version)" = "${PNPM_VERSION}"

# 3. T3 Code server + bundled web client in T3's own runtime layout
RUN install -d -m 0700 /root/.t3 /root/.t3/userdata \
    && install -d -m 0755 /root/.t3/runtime /root/.t3/runtime/versions \
    && mkdir -p "/root/.t3/runtime/versions/${T3CODE_VERSION}" \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 300 \
      "https://github.com/pingdotgg/t3code/releases/download/v${T3CODE_VERSION}/t3-${T3CODE_VERSION}-linux-x64.tar.gz" \
      -o /tmp/t3code.tar.gz \
    && echo "${T3CODE_SHA256}  /tmp/t3code.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/t3code.tar.gz -C "/root/.t3/runtime/versions/${T3CODE_VERSION}" --strip-components=1 --no-same-owner \
    && rm -f /tmp/t3code.tar.gz \
    && chmod 0755 "/root/.t3/runtime/versions/${T3CODE_VERSION}/t3" \
    && printf '%s\n' "${T3CODE_VERSION}" > "/root/.t3/runtime/versions/${T3CODE_VERSION}/.install-complete" \
    && printf '%s\n' '#!/bin/sh' 'exec "/root/.t3/runtime/versions/'"${T3CODE_VERSION}"'/t3" "$@"' > /usr/local/bin/t3 \
    && chmod 0755 /usr/local/bin/t3 \
    && test "$(t3 --version)" = "t3 v${T3CODE_VERSION}"

# 4. Credential-free settings seed: OpenCode provider enabled by default
RUN printf '%s\n' '{' '  "providerInstances": {' '    "opencode": {' '      "driver": "opencode",' '      "enabled": true' '    }' '  }' '}' > /root/.t3/userdata/settings.json \
    && chmod 0600 /root/.t3/userdata/settings.json

# 5. OpenCode provider runtime (official release + SHA-256)
RUN mkdir -p /root/.opencode/bin \
    && curl -fsSL --retry 3 --connect-timeout 15 --max-time 240 \
      "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" \
      -o /tmp/opencode.tar.gz \
    && echo "${OPENCODE_SHA256}  /tmp/opencode.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/opencode.tar.gz -C /root/.opencode/bin --no-same-owner \
    && chmod 0755 /root/.opencode/bin/opencode \
    && ln -sf /root/.opencode/bin/opencode /usr/local/bin/opencode \
    && rm -f /tmp/opencode.tar.gz \
    && test "$(opencode --version)" = "${OPENCODE_VERSION}"

# 6. Locked @opencode-ai/plugin in both discovery directories (hardlinked)
COPY templates/opencode/guest/package.json /opt/corevelos/t3code/dependencies/package.json
COPY templates/opencode/guest/package-lock.json /opt/corevelos/t3code/dependencies/package-lock.json
RUN mkdir -p /root/.config/opencode /workspace/.opencode \
    && cp /opt/corevelos/t3code/dependencies/package.json /opt/corevelos/t3code/dependencies/package-lock.json /root/.config/opencode/ \
    && npm --prefix /root/.config/opencode ci --omit=dev --no-audit --no-fund --ignore-scripts \
    && cp /opt/corevelos/t3code/dependencies/package.json /opt/corevelos/t3code/dependencies/package-lock.json /workspace/.opencode/ \
    && cp -al /root/.config/opencode/node_modules /workspace/.opencode/node_modules \
    && npm cache clean --force \
    && rm -rf /root/.npm /tmp/npm-*

# 7. Codex CLI provider (pinned release binary)
RUN curl -fsSL --retry 3 --connect-timeout 15 --max-time 240 \
      "https://github.com/openai/codex/releases/download/${CODEX_RELEASE}/codex-x86_64-unknown-linux-musl.tar.gz" \
      -o /tmp/codex.tar.gz \
    && echo "${CODEX_SHA256}  /tmp/codex.tar.gz" | sha256sum -c - \
    && mkdir -p /tmp/codex-extract \
    && tar -xzf /tmp/codex.tar.gz -C /tmp/codex-extract --no-same-owner \
    && install -m 0755 /tmp/codex-extract/codex-x86_64-unknown-linux-musl /usr/local/bin/codex \
    && rm -rf /tmp/codex.tar.gz /tmp/codex-extract \
    && /usr/local/bin/codex --version >/dev/null

# 8. Helper, verifier and guest documentation
COPY templates/t3code/guest/corevelos-t3code.py /opt/corevelos/t3code/corevelos-t3code.py
COPY templates/t3code/guest/README.md /opt/corevelos/t3code/README.md
COPY templates/t3code/guest/README.md /root/T3CODE.md
COPY templates/t3code/guest/verify.sh /opt/corevelos/t3code/verify.sh
RUN install -m 0755 /opt/corevelos/t3code/corevelos-t3code.py /usr/local/bin/corevelos-t3code \
    && chmod 0755 /opt/corevelos/t3code/verify.sh \
    && chmod 0644 /opt/corevelos/t3code/README.md /root/T3CODE.md

# 9. Direct SSH access overlay: sshd on 127.0.0.1:22 + websocat WS->TCP on
#    0.0.0.0:8081. Keys are provisioned by the control plane into
#    /root/.ssh/authorized_keys; host keys are generated per boot (not baked).
RUN set -eux; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://github.com/vi/websocat/releases/download/v${WEBSOCAT_VERSION}/websocat.x86_64-unknown-linux-musl" \
      -o /usr/local/bin/websocat; \
    echo "${WEBSOCAT_SHA256}  /usr/local/bin/websocat" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/websocat; \
    test "$(/usr/local/bin/websocat --version)" = "websocat ${WEBSOCAT_VERSION}"; \
    rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub; \
    mkdir -p /run/sshd /opt/corevelos/ssh /root/.ssh /workspace; \
    chmod 0755 /run/sshd; chmod 0700 /root/.ssh; chmod 0775 /workspace; \
    touch /root/.ssh/authorized_keys; chmod 0600 /root/.ssh/authorized_keys

COPY templates/t3code/guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY templates/t3code/guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY templates/t3code/guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1 \
 && test ! -e /root/.local/share/opencode/auth.json \
 && test ! -e /root/.t3/userdata/server-runtime.json \
 && test ! -e /root/.t3/corevelos-ai.json

WORKDIR /workspace
EXPOSE 3000 4096 4173 5000 5173 8000 8080 8888 3773 49983 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

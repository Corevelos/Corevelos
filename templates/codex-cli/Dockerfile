# syntax=docker/dockerfile:1.7
# Corevelos OpenAI Codex CLI Coding Agent MicroVM (`corevelos-codex-cli`)
#
# Built directly on top of official CubeSandbox base (`2026.16`, Ubuntu 22.04,
# envd 0.5.13). Preserves the base ENTRYPOINT ["/usr/bin/tini", "--",
# "/usr/local/bin/cube-entrypoint.sh"] verbatim so envd (:49983) runs natively
# with -isnotfc and zero custom entrypoint wrapper.

FROM ghcr.io/astral-sh/uv:0.8.22 AS uv-bin
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG CODEX_RELEASE=rust-v0.175.0
ARG CODEX_SHA256=9ed2110b4f0a2792faa7ee5a6bec2c56c14204470affbdef0f03c4c184299c42
ARG NODE_VERSION=24.20.0
ARG NODE_SHA256=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2
ARG PNPM_VERSION=10.28.0

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    CODEX_HOME=/root/.codex

# 1. Core coding-agent CLI, search, build, and Python toolchain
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
      patch \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      tmux \
      unzip \
      xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd

# 2. Pinned uv binary
COPY --from=uv-bin /uv /usr/local/bin/uv
COPY --from=uv-bin /uvx /usr/local/bin/uvx

# 3. Node.js 24 LTS + pnpm (pinned tarball + SHA-256; do NOT install codex via npm)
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

# 4. OpenAI Codex CLI native x86_64 musl binary (pinned release + SHA-256)
RUN curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://github.com/openai/codex/releases/download/${CODEX_RELEASE}/codex-x86_64-unknown-linux-musl.tar.gz" \
      -o /tmp/codex.tar.gz \
    && echo "${CODEX_SHA256}  /tmp/codex.tar.gz" | sha256sum -c - \
    && mkdir -p /tmp/codex-extract \
    && tar -xzf /tmp/codex.tar.gz -C /tmp/codex-extract \
    && install -m 0755 /tmp/codex-extract/codex-x86_64-unknown-linux-musl /usr/local/bin/codex \
    && rm -rf /tmp/codex.tar.gz /tmp/codex-extract \
    && /usr/local/bin/codex --version

# 5. Workspace, proxy/config bootstrap helper, and credential-free defaults
COPY guest/corevelos-codex-configure.sh /usr/local/bin/corevelos-codex-configure
COPY guest/corevelos-codex.sh /etc/profile.d/corevelos-codex.sh
COPY guest/README.md /opt/corevelos/codex-cli/README.md
COPY versions.json /opt/corevelos/codex-cli/versions.json

RUN chmod 0755 /usr/local/bin/corevelos-codex-configure \
    && chmod 0644 /etc/profile.d/corevelos-codex.sh /opt/corevelos/codex-cli/README.md /opt/corevelos/codex-cli/versions.json \
    && mkdir -p /workspace /root/.codex \
    && chmod 0775 /workspace \
    && chmod 0700 /root/.codex \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-codex.sh ] && . /etc/profile.d/corevelos-codex.sh' >> /root/.bashrc \
    && test ! -e /root/.codex/auth.json

WORKDIR /workspace
EXPOSE 49983
# Inherit base ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]

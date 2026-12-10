# syntax=docker/dockerfile:1.7
# Corevelos SWE-bench / mini-swe-agent Production MicroVM (`corevelos-swe-bench`)
#
# Preserves the official prepared Django 4.0 `/testbed` benchmark
# (`django__django-13447` at commit `0456d3e42795481a186db05719300691fe2a1029`
# and `/opt/miniconda3/envs/testbed`) while upgrading the image to production grade:
#   1. Modern CubeSandbox 2026.16 runtime (`tini` + `envd 0.5.13` with `-isnotfc`)
#   2. Non-login PATH fixed so `python` resolves `/opt/miniconda3/envs/testbed/bin/python`
#   3. Isolated Python 3.12 agent venv (`/opt/swe-agent/venv`) with `mini-swe-agent==2.4.6`,
#      `pytest`, `ruff`, plus `uv`, `rg`, `fd`, `jq`, `tmux`, `bwrap`, `sqlite3`
#   4. Writable `/workspace` & `/workspace/output` for arbitrary engineering repos
#   5. Unified system CA env (`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`)
#   6. Credential-free helpers (`corevelos-swe-configure`, `corevelos-swe-run`)

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472 AS cube-base
FROM ghcr.io/astral-sh/uv:0.8.22 AS uv-bin
FROM cube-sandbox-image.tencentcloudcr.com/demo/django_1776_django-13447@sha256:c8f2d7628b7c4a14dfeb7ab73cde63aa89e816dafe1a4aaeb4f5e777770a39a2

ARG AGENT_PYTHON_VERSION=3.12
ARG MINI_SWE_AGENT_VERSION=2.4.6
ARG PYTEST_VERSION=8.3.5
ARG RUFF_VERSION=0.9.9

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16 \
    PATH="/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    MSWEA_CONFIGURED=true \
    MSWEA_GLOBAL_CONFIG_DIR=/root/.config/mini-swe-agent \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python

# 1. Upgrade runtime plumbing to CubeSandbox 2026.16 (tini + envd 0.5.13 + cube-entrypoint.sh)
COPY --from=cube-base /usr/bin/tini /usr/bin/tini
COPY --from=cube-base /usr/bin/envd /usr/bin/envd
COPY --from=cube-base /usr/local/bin/cube-entrypoint.sh /usr/local/bin/cube-entrypoint.sh

# 2. Install modern SWE engineering search, shell, editor, and isolation tools
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      bubblewrap \
      ca-certificates \
      curl \
      diffutils \
      fd-find \
      git \
      jq \
      less \
      nano \
      openssh-client \
      patch \
      procps \
      ripgrep \
      sqlite3 \
      tmux \
      tree \
      unzip \
      vim-tiny \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd \
    && chmod 0755 /usr/bin/tini /usr/bin/envd /usr/local/bin/cube-entrypoint.sh

# 3. Install uv + isolated Python 3.12 agent venv with pinned mini-swe-agent, pytest, and ruff
#    without disturbing /opt/miniconda3/envs/testbed (Python 3.8.20 + Django 4.0)
COPY --from=uv-bin /uv /usr/local/bin/uv
COPY --from=uv-bin /uvx /usr/local/bin/uvx

RUN uv python install "${AGENT_PYTHON_VERSION}" \
    && uv venv --python "${AGENT_PYTHON_VERSION}" /opt/swe-agent/venv \
    && uv pip install --python /opt/swe-agent/venv/bin/python --no-cache \
      "mini-swe-agent==${MINI_SWE_AGENT_VERSION}" \
      "pytest==${PYTEST_VERSION}" \
      "ruff==${RUFF_VERSION}" \
    && ln -sf /opt/swe-agent/venv/bin/mini /usr/local/bin/mini \
    && ln -sf /opt/swe-agent/venv/bin/mini-extra /usr/local/bin/mini-extra \
    && ln -sf /opt/swe-agent/venv/bin/pytest /usr/local/bin/pytest \
    && ln -sf /opt/swe-agent/venv/bin/ruff /usr/local/bin/ruff \
    && ln -sf /opt/swe-agent/venv/bin/python /usr/local/bin/python3.12 \
    && rm -rf /root/.cache/uv /root/.cache/pip \
    && /usr/local/bin/mini --help >/dev/null \
    && /opt/miniconda3/envs/testbed/bin/python -c "import django; assert django.VERSION[:2] == (4, 0)"

# 4. Install credential-free configuration/runner helpers, workspace, and verification suite
COPY guest/corevelos-swe.sh /etc/profile.d/corevelos-swe.sh
COPY guest/corevelos-swe-configure.sh /usr/local/bin/corevelos-swe-configure
COPY guest/corevelos-swe-run.sh /usr/local/bin/corevelos-swe-run
COPY guest/verify-swe.py /opt/corevelos/swe-bench/verify-swe.py
COPY guest/README.md /opt/corevelos/swe-bench/README.md
COPY versions.json /opt/corevelos/swe-bench/versions.json

RUN chmod 0755 \
      /usr/local/bin/corevelos-swe-configure \
      /usr/local/bin/corevelos-swe-run \
      /opt/corevelos/swe-bench/verify-swe.py \
    && chmod 0644 \
      /etc/profile.d/corevelos-swe.sh \
      /opt/corevelos/swe-bench/README.md \
      /opt/corevelos/swe-bench/versions.json \
    && mkdir -p /workspace /workspace/output /root/.config/mini-swe-agent \
    && chmod 0775 /workspace /workspace/output \
    && chmod 0700 /root/.config/mini-swe-agent \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-swe.sh ] && . /etc/profile.d/corevelos-swe.sh' >> /root/.bashrc \
    && test ! -e /root/.config/mini-swe-agent/.env

WORKDIR /testbed
EXPOSE 49983
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]
CMD []

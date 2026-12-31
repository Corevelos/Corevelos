# syntax=docker/dockerfile:1.7
# Corevelos RLVR Verifiable Code Judge (corevelos-rlvr-code)
# Multi-stage CPU-only Linux/amd64 MicroVM template compatible with veRL,
# PipelineRL, OpenAI/E2B tool calling, and zero-egress (air-gapped) execution.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472 AS cube-base
FROM ghcr.io/astral-sh/uv:0.8.22@sha256:9874eb7afe5ca16c363fe80b294fe700e460df29a55532bbfea234a0f12eddb1 AS uv-bin
FROM golang:1.23.6-bookworm@sha256:462f68e1109cc0415f58ba591f11e650b38e193fddc4a683a3b77d29be8bfb2c AS go-bin

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG SANDBOXFUSION_COMMIT=469de0845cb7d665bc68044d541aa3aa28c5b30a
ARG NODE_VERSION=22.14.0
ARG TSX_VERSION=4.19.3
ARG RUST_VERSION=1.85.0
ARG PYTHON_VERSION=3.11

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16 \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    GOPATH=/root/go \
    GOMODCACHE=/root/go/pkg/mod \
    GOCACHE=/root/.cache/go-build \
    GOTOOLCHAIN=local \
    NLTK_DATA=/usr/local/share/nltk_data \
    NODE_PATH=/root/sandbox/runtime/node/node_modules:/usr/local/lib/node_modules \
    NO_UPDATE_NOTIFIER=1 \
    npm_config_update_notifier=false \
    QT_QPA_PLATFORM=offscreen \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    RLVR_MAX_CONCURRENCY=24 \
    RLVR_MAX_TIMEOUT=60 \
    RLVR_UVICORN_WORKERS=1 \
    PATH="/opt/sandbox-runtime/venv/bin:/usr/local/cargo/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

ENV COREVELOS_SSH_ENTRYPOINT=/usr/local/bin/rlvr-entrypoint.sh

# 1. Explicit CubeSandbox runtime binaries (envd 0.5.13 + tini)
COPY --from=cube-base /usr/bin/tini /usr/bin/tini
COPY --from=cube-base /usr/bin/envd /usr/bin/envd
COPY --from=uv-bin /uv /usr/local/bin/uv
COPY --from=uv-bin /uvx /usr/local/bin/uvx
COPY --from=go-bin /usr/local/go /usr/local/go

# 2. CPU-only compilers, JDK 21, sqlite3, C++ Boost/OpenSSL headers, and system tools
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      cmake \
      coreutils \
      curl \
      g++ \
      gcc \
      git \
      jq \
      libboost-dev \
      libgmp-dev \
      libmpc-dev \
      libmpfr-dev \
      libsqlite3-dev \
      libssl-dev \
      make \
      openjdk-21-jdk-headless \
      openssh-client \
      openssh-server \
      pkg-config \
      procps \
      sqlite3 \
      unzip \
      xz-utils \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && chmod 0755 /usr/bin/tini /usr/bin/envd

# 3. Node.js 22 LTS + global tsx (CPU-only, no browser downloads)
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm -f /tmp/node.tar.xz \
    && npm install -g "tsx@${TSX_VERSION}" --no-audit --no-fund \
    && npm cache clean --force \
    && node -v && tsx --version

# 4. Rust minimal toolchain (rustc + cargo, no docs bloat)
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain "${RUST_VERSION}" --no-modify-path \
    && rustc --version && cargo --version

# 5. Fetch pinned bytedance/SandboxFusion main into /root/sandbox
RUN mkdir -p /root/sandbox /workspace /var/log \
    && curl -fsSL "https://github.com/bytedance/SandboxFusion/archive/${SANDBOXFUSION_COMMIT}.tar.gz" -o /tmp/sf.tar.gz \
    && tar -xzf /tmp/sf.tar.gz -C /root/sandbox --strip-components=1 \
    && rm -f /tmp/sf.tar.gz \
    && rm -rf /root/sandbox/runtime/lean /root/sandbox/docs \
    && mkdir -p /root/sandbox/docs/build \
    && printf '<!doctype html><html><head><title>Corevelos RLVR Code Judge</title></head><body><h1>Corevelos RLVR Code Judge (SandboxFusion CPU-Only)</h1><p>POST /run_code | GET /v1/ping | GET /health</p></body></html>\n' > /root/sandbox/docs/build/index.html

# 6. Pre-cache Go module & stdlib build cache for zero-egress go / go_test
RUN cd /root/sandbox/runtime/go \
    && go mod download \
    && go build \
    && mkdir -p /tmp/go-warmup \
    && cp /root/sandbox/runtime/go/go.mod /root/sandbox/runtime/go/go.sum /tmp/go-warmup/ \
    && printf 'package main\nimport ("testing"; "github.com/stretchr/testify/assert")\nfunc TestWarmup(t *testing.T){ assert.Equal(t, 2, 1+1) }\n' > /tmp/go-warmup/warmup_test.go \
    && (cd /tmp/go-warmup && go test ./...) \
    && rm -rf /tmp/go-warmup

# 7. Pre-cache Node/TypeScript/Jest dependencies (skip Puppeteer Chromium download!)
RUN cd /root/sandbox/runtime/node \
    && PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true npm ci --no-audit --no-fund \
    && npm cache clean --force

# 8. Install isolated Python 3.11 server venv (/opt/sandbox-server/venv)
#    Cleanly resolves bytedance/SandboxFusion#69 Python/Poetry mismatch
RUN uv python install "${PYTHON_VERSION}" \
    && uv venv --python "${PYTHON_VERSION}" /opt/sandbox-server/venv \
    && uv pip install --python /opt/sandbox-server/venv/bin/python --no-cache \
      "pydantic==2.6.4" \
      "fastapi==0.103.2" \
      "uvicorn[standard]==0.25.0" \
      "structlog==23.3.0" \
      "psutil==5.9.8" \
      "aiofiles==23.2.1" \
      "aiohttp==3.9.5" \
      "tenacity==8.4.2" \
      "databases[aiomysql,aiosqlite]==0.9.0" \
      "aiosqlite==0.20.0" \
      "pyyaml==6.0.2" \
      "httpx==0.26.0" \
      "transformers==4.44.2" \
      "pytest==8.3.5" \
    && rm -rf /root/.cache/uv /root/.cache/pip

# 9. Install isolated CPU-only user-code runtime venv (/opt/sandbox-runtime/venv)
#    Includes rich RLVR/LiveCodeBench/HumanEval/BigCodeBench Python packages + CPU-only PyTorch (zero CUDA bloat)
RUN uv venv --python "${PYTHON_VERSION}" /opt/sandbox-runtime/venv \
    && uv pip install --python /opt/sandbox-runtime/venv/bin/python --no-cache \
      "numpy==1.26.4" \
      "scipy==1.13.1" \
      "pandas==2.2.3" \
      "sympy==1.13.3" \
      "mpmath==1.3.0" \
      "networkx==3.4.2" \
      "scikit-learn==1.5.2" \
      "statsmodels==0.14.4" \
      "sortedcontainers==2.4.0" \
      "bitarray==3.0.0" \
      "gmpy2==2.2.1" \
      "z3-solver==4.13.3.0" \
      "pulp==2.9.0" \
      "cvxpy==1.5.3" \
      "pytest==8.3.5" \
      "pytest-mock==3.14.0" \
      "pytest-timeout==2.3.1" \
      "pytest-cov==6.0.0" \
      "hypothesis==6.122.3" \
      "pydantic==2.9.2" \
      "requests==2.32.3" \
      "beautifulsoup4==4.12.3" \
      "lxml==5.3.0" \
      "pyyaml==6.0.2" \
      "toml==0.10.2" \
      "jsonlines==4.0.0" \
      "tabulate==0.9.0" \
      "colorama==0.4.6" \
      "cryptography==44.0.0" \
      "PyJWT==2.10.1" \
      "pillow==11.0.0" \
      "matplotlib==3.9.3" \
      "seaborn==0.13.2" \
      "nltk==3.9.1" \
      "jupyter_client==8.6.3" \
      "ipykernel==6.29.5" \
      "nbformat==5.10.4" \
      "psutil==6.1.0" \
      "Faker==33.1.0" \
    && uv pip install --python /opt/sandbox-runtime/venv/bin/python --no-cache \
      --index-url https://download.pytorch.org/whl/cpu \
      "torch==2.5.1+cpu" \
    && mkdir -p /usr/local/share/nltk_data \
    && /opt/sandbox-runtime/venv/bin/python -c "import nltk; nltk.download('punkt', download_dir='/usr/local/share/nltk_data'); nltk.download('punkt_tab', download_dir='/usr/local/share/nltk_data'); nltk.download('stopwords', download_dir='/usr/local/share/nltk_data')" \
    && rm -rf /root/.cache/uv /root/.cache/pip

# 10. Copy Corevelos patches, entrypoint, verification suite, and metadata
COPY guest/corevelos-rlvr.sh /etc/profile.d/corevelos-rlvr.sh
COPY guest/patch-sandboxfusion.py /opt/corevelos/rlvr-code/patch-sandboxfusion.py
COPY guest/rlvr-entrypoint.sh /usr/local/bin/rlvr-entrypoint.sh
COPY guest/verify-rlvr.py /opt/corevelos/rlvr-code/verify-rlvr.py
COPY guest/README.md /opt/corevelos/rlvr-code/README.md
COPY versions.json /opt/corevelos/rlvr-code/versions.json

# 11. Apply & verify SandboxFusion patches (verl#4074 stdin race, safe rlimits, CPU-only GPU disable, sql runner)
RUN chmod 0755 \
      /usr/local/bin/rlvr-entrypoint.sh \
      /opt/corevelos/rlvr-code/patch-sandboxfusion.py \
      /opt/corevelos/rlvr-code/verify-rlvr.py \
    && chmod 0644 \
      /etc/profile.d/corevelos-rlvr.sh \
      /opt/corevelos/rlvr-code/README.md \
      /opt/corevelos/rlvr-code/versions.json \
    && printf '%s\n' '[ -r /etc/profile.d/corevelos-rlvr.sh ] && . /etc/profile.d/corevelos-rlvr.sh' >> /root/.bashrc \
    && /opt/sandbox-server/venv/bin/python /opt/corevelos/rlvr-code/patch-sandboxfusion.py \
    && useradd -m app || true \
    && chmod og+rx /root \
    && chmod 0775 /workspace

# Lock Go and npm to strictly offline runtime operation for zero-egress MicroVMs
ENV GOPROXY=off \
    GOSUMDB=off \
    npm_config_offline=true

WORKDIR /root/sandbox

# 12. Direct SSH access overlay: sshd on 127.0.0.1:22 + websocat WS->TCP on
#     0.0.0.0:8081. Keys are provisioned into /root/.ssh/authorized_keys; the
#     wrapper starts sshd/websocat then execs the RLVR entrypoint.
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84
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

COPY guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1

EXPOSE 49983 8080 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]
CMD []

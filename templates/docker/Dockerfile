# syntax=docker/dockerfile:1.7
# Corevelos Docker Runtime MicroVM (`corevelos-docker` / `HOSTING_RELEASE_DOCKER_TEMPLATE`)
#
# Official Docker Engine CE (v24+ with native OCI `tar+zstd` layer support),
# sparse ext4 loop `overlay2` storage tools, `procps`, `zstd`, and Python 3.12
# for nested containers and hosted OCI / catalog app deployments.
#
# Built directly on top of official CubeSandbox base (`2026.16`, Ubuntu 22.04,
# envd 0.5.13) and includes the first-party direct-SSH overlay: OpenSSH on
# loopback :22 behind a WebSocket-to-TCP bridge on :8081, reached through
# CubeProxy at wss://8081-<sandboxId>.<domain>. The entrypoint wrapper starts
# sshd/websocat and then execs the stock `/usr/local/bin/cube-entrypoint.sh` so
# envd continues to own :49983.

FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv-bin
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

USER root
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16 \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

# websocat v1.14.2 (static musl build) bridges WebSocket connections on :8081 to
# the guest sshd. Pin both the release URL and the published binary's SHA-256.
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84

COPY --from=uv-bin /uv /usr/local/bin/uv

# 1. Runtime utilities + official Docker Engine CE (native OCI tar+zstd layer support)
RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      e2fsprogs \
      gnupg \
      iptables \
      mount \
      openssh-client \
      openssh-server \
      procps \
      util-linux \
      zstd \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL --retry 3 https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
 && chmod a+r /etc/apt/keyrings/docker.asc \
 && arch="$(dpkg --print-architecture)" \
 && codename="$(. /etc/os-release && echo "$VERSION_CODENAME")" \
 && echo "deb [arch=${arch} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${codename} stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      containerd.io \
      docker-buildx-plugin \
      docker-ce \
      docker-ce-cli \
 && rm -rf /var/lib/apt/lists/*

# 2. Python 3.12 (required >=3.11 by the hosted connector & runtime launcher)
# Configure sitecustomize.py so standalone Python always loads Debian/Ubuntu system CAs
# even if a caller invokes python3 with a sanitized environment (without SSL_CERT_FILE).
RUN uv python install 3.12 \
 && py_bin="$(uv python find 3.12)" \
 && ln -sf "${py_bin}" /usr/local/bin/python3 \
 && ln -sf "${py_bin}" /usr/local/bin/python \
 && site_dir="$(python3 -c 'import sysconfig; print(sysconfig.get_path("purelib"))')" \
 && printf '%s\n' \
      'import os' \
      'os.environ.setdefault("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")' \
      'os.environ.setdefault("SSL_CERT_DIR", "/etc/ssl/certs")' \
      > "${site_dir}/sitecustomize.py" \
 && rm -f /usr/local/bin/uv \
 && env -u SSL_CERT_FILE -u SSL_CERT_DIR python3 -c 'import ssl, sqlite3, sys; assert sys.version_info >= (3, 11); assert ssl.create_default_context().cert_store_stats()["x509_ca"] > 50' \
 && docker --version \
 && dockerd --version \
 && zstd --version

# 3. Direct SSH access overlay: sshd on 127.0.0.1:22 + websocat WS->TCP on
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

COPY guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1

EXPOSE 49983 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

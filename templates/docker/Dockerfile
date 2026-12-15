# syntax=docker/dockerfile:1.7
# Corevelos Docker Runtime MicroVM (`corevelos-docker` / `HOSTING_RELEASE_DOCKER_TEMPLATE`)
#
# Official Docker Engine CE (v24+ with native OCI `tar+zstd` layer support),
# sparse ext4 loop `overlay2` storage tools, `procps`, `zstd`, and Python 3.12
# for nested containers and hosted OCI / catalog app deployments.
#
# Built directly on top of official CubeSandbox base (`2026.16`, Ubuntu 22.04,
# envd 0.5.13). Preserves the base ENTRYPOINT ["/usr/bin/tini", "--",
# "/usr/local/bin/cube-entrypoint.sh"] verbatim so envd (:49983) runs natively.

FROM ghcr.io/astral-sh/uv:0.8.22 AS uv-bin
FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

USER root
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16 \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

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

EXPOSE 49983
# Inherit base ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]

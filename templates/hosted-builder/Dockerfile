# syntax=docker/dockerfile:1.7
# Corevelos Hosted Source Builder MicroVM (`corevelos-hosted-builder`)
#
# Disposable BuildKit v0.35.1 + Railpack v0.46.1 + Skopeo MicroVM used for
# hosted GitHub source builds (`HOSTING_BUILD_TEMPLATE`).
#
# Built directly on top of official CubeSandbox base (`2026.16`, Ubuntu 22.04,
# envd 0.5.13). Preserves the base ENTRYPOINT ["/usr/bin/tini", "--",
# "/usr/local/bin/cube-entrypoint.sh"] verbatim so envd (:49983) runs natively.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ARG TARGETARCH
USER root
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      e2fsprogs \
      git \
      mount \
      python3 \
      skopeo \
      util-linux \
 && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) railpack_arch=x86_64; railpack_sum=3430e5a918f53b8a55aa3a9ee7f8265c1438947ecc587bc7491397cf1d372a60; \
             buildkit_sum=b248c2b91698aafef11818fe8b681dc5e341581f7d5676709ff45ca1f29b0408 ;; \
      arm64) railpack_arch=arm64; railpack_sum=caec7d54b001862d87df480fe6b1d27991bc91910c16dfbc4cb4e65179d355ba; \
             buildkit_sum=46c7d1799250bd8b31266ed718715ab9d3464bad0455d5bfbe48e2eeb92ca965 ;; \
      *) echo "Unsupported builder architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/moby/buildkit/releases/download/v0.35.1/buildkit-v0.35.1.linux-${arch}.tar.gz" -o /tmp/buildkit.tar.gz; \
    echo "$buildkit_sum  /tmp/buildkit.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/buildkit.tar.gz -C /usr/local bin/buildctl bin/buildkitd bin/buildkit-runc; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/railwayapp/railpack/releases/download/v0.46.1/railpack-v0.46.1-${railpack_arch}-unknown-linux-musl.tar.gz" -o /tmp/railpack.tar.gz; \
    echo "$railpack_sum  /tmp/railpack.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack; \
    chmod 0755 /usr/local/bin/railpack; \
    rm -f /tmp/buildkit.tar.gz /tmp/railpack.tar.gz; \
    buildctl --version; buildkitd --version; railpack --version; skopeo --version

EXPOSE 49983
# Inherit base ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]

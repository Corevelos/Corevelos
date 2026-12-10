ARG CUBE_BASE_IMAGE
FROM ${CUBE_BASE_IMAGE}

ARG TARGETARCH
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl e2fsprogs git mount python3 skopeo util-linux \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) railpack_arch=x86_64; railpack_sum=3430e5a918f53b8a55aa3a9ee7f8265c1438947ecc587bc7491397cf1d372a60; \
             buildkit_sum=b248c2b91698aafef11818fe8b681dc5e341581f7d5676709ff45ca1f29b0408 ;; \
      arm64) railpack_arch=arm64; railpack_sum=caec7d54b001862d87df480fe6b1d27991bc91910c16dfbc4cb4e65179d355ba; \
             buildkit_sum=46c7d1799250bd8b31266ed718715ab9d3464bad0455d5bfbe48e2eeb92ca965 ;; \
      *) echo "Unsupported builder architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/moby/buildkit/releases/download/v0.35.1/buildkit-v0.35.1.linux-${TARGETARCH}.tar.gz" -o /tmp/buildkit.tar.gz; \
    echo "$buildkit_sum  /tmp/buildkit.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/buildkit.tar.gz -C /usr/local bin/buildctl bin/buildkitd bin/buildkit-runc; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/railwayapp/railpack/releases/download/v0.46.1/railpack-v0.46.1-${railpack_arch}-unknown-linux-musl.tar.gz" -o /tmp/railpack.tar.gz; \
    echo "$railpack_sum  /tmp/railpack.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack; \
    chmod 0755 /usr/local/bin/railpack; \
    rm -f /tmp/buildkit.tar.gz /tmp/railpack.tar.gz; \
    buildctl --version; railpack --version; skopeo --version

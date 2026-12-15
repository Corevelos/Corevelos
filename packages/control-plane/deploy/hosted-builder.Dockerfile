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
             buildkit_sum=4c4f173e211d644cc02b04f6af5701d570888edcc28509e2b2835fa1cff49b67 ;; \
      arm64) railpack_arch=arm64; railpack_sum=caec7d54b001862d87df480fe6b1d27991bc91910c16dfbc4cb4e65179d355ba; \
             buildkit_sum=57def7822b3159b49843bcce41adde80f5622d0f28352acd5779a082b6ab9eb1 ;; \
      *) echo "Unsupported builder architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/moby/buildkit/releases/download/v0.35.2/buildkit-v0.35.2.linux-${TARGETARCH}.tar.gz" -o /tmp/buildkit.tar.gz; \
    echo "$buildkit_sum  /tmp/buildkit.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/buildkit.tar.gz -C /usr/local bin/buildctl bin/buildkitd bin/buildkit-runc; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/railwayapp/railpack/releases/download/v0.46.1/railpack-v0.46.1-${railpack_arch}-unknown-linux-musl.tar.gz" -o /tmp/railpack.tar.gz; \
    echo "$railpack_sum  /tmp/railpack.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack; \
    chmod 0755 /usr/local/bin/railpack; \
    rm -f /tmp/buildkit.tar.gz /tmp/railpack.tar.gz; \
    buildctl --version; buildkitd --version; railpack --version; skopeo --version

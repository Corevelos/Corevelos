ARG CUBE_BASE_IMAGE
FROM ${CUBE_BASE_IMAGE}

ARG TARGETARCH
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl e2fsprogs git mount python3 skopeo util-linux \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) railpack_arch=x86_64; railpack_sum=50b55b6762321c4eb2a2b8850ea0ffcb70b3250f1a2b15519b4901b17ce09411; \
             buildkit_sum=b9f18b8e37eb450e9e5df03117045237cdd12d3c4a0034ffeeaa857852a15e13 ;; \
      arm64) railpack_arch=arm64; railpack_sum=8f0d88077cf903faeaa463db192221900609f5d7c89d9430d9c3a0800479d18f; \
             buildkit_sum=a4ad483a33b2f1544c5ccce1c5956c559e1a6e84b8bf6cedd847d695885237a3 ;; \
      *) echo "Unsupported builder architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/moby/buildkit/releases/download/v0.34.2/buildkit-v0.34.2.linux-${TARGETARCH}.tar.gz" -o /tmp/buildkit.tar.gz; \
    echo "$buildkit_sum  /tmp/buildkit.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/buildkit.tar.gz -C /usr/local bin/buildctl bin/buildkitd bin/buildkit-runc; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/railwayapp/railpack/releases/download/v0.44.0/railpack-v0.44.0-${railpack_arch}-unknown-linux-musl.tar.gz" -o /tmp/railpack.tar.gz; \
    echo "$railpack_sum  /tmp/railpack.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack; \
    chmod 0755 /usr/local/bin/railpack; \
    rm -f /tmp/buildkit.tar.gz /tmp/railpack.tar.gz; \
    buildctl --version; railpack --version; skopeo --version

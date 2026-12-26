# syntax=docker/dockerfile:1.7
# Corevelos Hosted Source Builder MicroVM (`corevelos-hosted-builder`)
#
# Disposable BuildKit v0.35.2 + Railpack v0.46.1 + Skopeo MicroVM used for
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
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16

RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      e2fsprogs \
      git \
      iptables \
      iproute2 \
      mount \
      openssh-client \
      openssh-server \
      python3 \
      skopeo \
      util-linux \
 && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) railpack_arch=x86_64; railpack_sum=3430e5a918f53b8a55aa3a9ee7f8265c1438947ecc587bc7491397cf1d372a60; \
             buildkit_sum=4c4f173e211d644cc02b04f6af5701d570888edcc28509e2b2835fa1cff49b67 ;; \
      arm64) railpack_arch=arm64; railpack_sum=caec7d54b001862d87df480fe6b1d27991bc91910c16dfbc4cb4e65179d355ba; \
             buildkit_sum=57def7822b3159b49843bcce41adde80f5622d0f28352acd5779a082b6ab9eb1 ;; \
      *) echo "Unsupported builder architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/moby/buildkit/releases/download/v0.35.2/buildkit-v0.35.2.linux-${arch}.tar.gz" -o /tmp/buildkit.tar.gz; \
    echo "$buildkit_sum  /tmp/buildkit.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/buildkit.tar.gz -C /usr/local \
        bin/buildctl bin/buildkitd bin/buildkit-runc \
        bin/buildkit-cni-bridge bin/buildkit-cni-loopback \
        bin/buildkit-cni-host-local bin/buildkit-cni-firewall; \
    chmod 0755 /usr/local/bin/buildctl /usr/local/bin/buildkitd /usr/local/bin/buildkit-runc \
        /usr/local/bin/buildkit-cni-bridge /usr/local/bin/buildkit-cni-loopback \
        /usr/local/bin/buildkit-cni-host-local /usr/local/bin/buildkit-cni-firewall; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 "https://github.com/railwayapp/railpack/releases/download/v0.46.1/railpack-v0.46.1-${railpack_arch}-unknown-linux-musl.tar.gz" -o /tmp/railpack.tar.gz; \
    echo "$railpack_sum  /tmp/railpack.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack; \
    chmod 0755 /usr/local/bin/railpack; \
    rm -f /tmp/buildkit.tar.gz /tmp/railpack.tar.gz; \
    buildctl --version; buildkitd --version; railpack --version; skopeo --version

# Pre-bake Railpack v0.46.1 base images into a read-only OCI layout mirror served
# over 127.0.0.1 by corevelos-hosted-build.py so cold builds avoid GHCR downloads.
# Keep RAILPACK_MISE_TAG and RAILPACK_FRONTEND_DIGEST aligned with Railpack releases.
ARG RAILPACK_FRONTEND_DIGEST=sha256:b496b103f716c43992c61bb525411f505942136811c336b30329421a038a59ef
ARG RAILPACK_MISE_TAG=mise-2026.12.3
RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    cache=/opt/corevelos-railpack-cache/railwayapp; \
    mkdir -p "$cache"; \
    retry_copy() { \
      dest_dir="$1"; \
      shift; \
      for attempt in 1 2 3; do \
        if skopeo "$@"; then return 0; fi; \
        rm -rf "$dest_dir"; \
        sleep $((attempt * 2)); \
      done; \
      return 1; \
    }; \
    retry_copy "${cache}/railpack-frontend" copy --all "docker://ghcr.io/railwayapp/railpack-frontend@${RAILPACK_FRONTEND_DIGEST}" "oci:${cache}/railpack-frontend:pinned"; \
    skopeo inspect --raw "docker://ghcr.io/railwayapp/railpack-frontend@${RAILPACK_FRONTEND_DIGEST}" > "${cache}/railpack-frontend/raw-index.json"; \
    retry_copy "${cache}/railpack-builder" --override-os linux --override-arch "${arch}" copy "docker://ghcr.io/railwayapp/railpack-builder:${RAILPACK_MISE_TAG}" "oci:${cache}/railpack-builder:${RAILPACK_MISE_TAG}"; \
    retry_copy "${cache}/railpack-runtime" --override-os linux --override-arch "${arch}" copy "docker://ghcr.io/railwayapp/railpack-runtime:${RAILPACK_MISE_TAG}" "oci:${cache}/railpack-runtime:${RAILPACK_MISE_TAG}"; \
    py_script="$(printf '%s\n' \
      'import hashlib, json, pathlib, sys' \
      'cache = pathlib.Path(sys.argv[1])' \
      'entries = [("railpack-frontend", sys.argv[2]), ("railpack-builder", sys.argv[3]), ("railpack-runtime", sys.argv[4])]' \
      'def index_manifest(blobs, digest, media_type, out):' \
      '    out[digest] = {"digest": digest, "mediaType": media_type}' \
      '    p = blobs / digest.split(":", 1)[1]' \
      '    if not p.is_file(): return' \
      '    try: data = json.loads(p.read_text())' \
      '    except Exception: return' \
      '    for sub in data.get("manifests", []) or []:' \
      '        sd, sm = sub.get("digest"), sub.get("mediaType")' \
      '        if isinstance(sd, str) and sd.startswith("sha256:") and isinstance(sm, str) and sd not in out:' \
      '            index_manifest(blobs, sd, sm, out)' \
      'for repo, tag in entries:' \
      '    d = cache / repo' \
      '    blobs = d / "blobs" / "sha256"' \
      '    idx = json.loads((d / "index.json").read_text())' \
      '    manifests = {}' \
      '    for desc in idx.get("manifests", []):' \
      '        dig, mt = desc["digest"], desc["mediaType"]' \
      '        index_manifest(blobs, dig, mt, manifests)' \
      '        if not tag.startswith("sha256:"):' \
      '            manifests[tag] = {"digest": dig, "mediaType": mt}' \
      '    raw_path = d / "raw-index.json"' \
      '    if raw_path.is_file():' \
      '        raw = raw_path.read_bytes()' \
      '        raw_path.unlink()' \
      '        raw_hex = hashlib.sha256(raw).hexdigest()' \
      '        raw_digest = "sha256:" + raw_hex' \
      '        if raw_digest != tag:' \
      '            raise SystemExit(f"digest mismatch for {repo}: got {raw_digest}, expected {tag}")' \
      '        raw_mt = json.loads(raw).get("mediaType", "application/vnd.docker.distribution.manifest.list.v2+json")' \
      '        (blobs / raw_hex).write_bytes(raw)' \
      '        index_manifest(blobs, raw_digest, raw_mt, manifests)' \
      '    (d / "refs.json").write_text(json.dumps({"manifests": manifests}, indent=2) + "\n")' \
      '    print(f"cached {repo}: {len(manifests)} manifest ref(s), primary={tag}")' \
    )"; \
    python3 -c "$py_script" "$cache" "$RAILPACK_FRONTEND_DIGEST" "$RAILPACK_MISE_TAG" "$RAILPACK_MISE_TAG"

# Direct SSH overlay: sshd on 127.0.0.1:22 + websocat WS->TCP on 0.0.0.0:8081.
# Keys are provisioned into /root/.ssh/authorized_keys; the wrapper starts
# sshd/websocat then execs the stock cube-entrypoint (envd owns :49983).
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

EXPOSE 49983 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

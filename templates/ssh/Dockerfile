# syntax=docker/dockerfile:1.7
# Corevelos SSH-ready MicroVM template (`corevelos-ssh`)
#
# Built on the official CubeSandbox base (`2026.16`, Ubuntu 22.04, envd 0.5.13)
# and preserves its envd entrypoint semantics. The wrapper runs OpenSSH inside
# the guest and exposes a WebSocket-to-TCP bridge on :8081 so clients reach
# sshd directly through CubeProxy at `wss://8081-<sandboxId>.<domain>`; it then
# execs the stock `/usr/local/bin/cube-entrypoint.sh` so envd continues to own
# :49983.
#
# Security posture:
#   - Public-key authentication only; no guest password or PAM login.
#   - The control plane provisions customers' public keys into
#     `/root/.ssh/authorized_keys`.
#   - sshd listens on 127.0.0.1:22 only; port 22 is never exposed. Only the
#     in-guest WebSocket bridge on :8081 can reach it.
#   - Host keys are generated on first boot (not baked into the shared image).
#   - Only local TCP forwarding is accepted by sshd; remote, agent, X11 and
#     stream-local forwarding plus tun devices are disabled.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

USER root
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16

# websocat v1.14.2 (static musl build) bridges WebSocket connections on :8081 to
# the guest sshd. Pin both the release URL and the published binary's SHA-256.
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84

RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      openssh-client \
      openssh-server \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && mkdir -p /run/sshd /opt/corevelos/ssh /root/.ssh \
 && chmod 0755 /run/sshd \
 && chmod 0700 /root/.ssh \
 && touch /root/.ssh/authorized_keys \
 && chmod 0600 /root/.ssh/authorized_keys

RUN set -eux; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://github.com/vi/websocat/releases/download/v${WEBSOCAT_VERSION}/websocat.x86_64-unknown-linux-musl" \
      -o /usr/local/bin/websocat; \
    echo "${WEBSOCAT_SHA256}  /usr/local/bin/websocat" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/websocat; \
    test -x /usr/local/bin/websocat; \
    test "$(/usr/local/bin/websocat --version)" = "websocat ${WEBSOCAT_VERSION}"

COPY guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

# Validate sshd configuration and our options at build time, then remove the
# build-time host keys so every sandbox generates its own identity on first boot.
RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && ! ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1

EXPOSE 49983 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

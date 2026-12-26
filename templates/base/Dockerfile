# syntax=docker/dockerfile:1.7
# Corevelos Base Runtime MicroVM (`corevelos-base`, `CUBE_TEMPLATE_ID`)
#
# Built on the official Tencent CubeSandbox `sandbox-code` image (Debian 12;
# envd 0.5.11 on :49983; lightweight code interpreter + Jupyter on :49999) so
# the default sandbox keeps its code-interpreter/code-execution contract.
#
# Adds the first-party direct-SSH overlay: OpenSSH on loopback :22 behind a
# WebSocket-to-TCP bridge on :8081, reached through CubeProxy at
# wss://8081-<sandboxId>.<domain>. The entrypoint wrapper starts sshd/websocat
# and then execs `/usr/local/bin/cube-entrypoint.sh`, a shim that runs the
# upstream `/usr/local/bin/start-lightweight-code-interpreter.sh` (starting
# envd, Jupyter and the code-interpreter uvicorn server unchanged).

FROM cube-sandbox-cn.tencentcloudcr.com/cube-sandbox/sandbox-code:latest@sha256:467494c38f3c335e42d590e23d5cbb00dc15c2627c9da4f7e7f3bd9f4ec18c5e

USER root
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=0.5.11

# websocat v1.14.2 (static musl build) bridges WebSocket connections on :8081 to
# the guest sshd. Pin both the release URL and the published binary's SHA-256.
ARG WEBSOCAT_VERSION=1.14.2
ARG WEBSOCAT_SHA256=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84

# 1. SSH runtime + tini + pinned websocat bridge.
RUN set -eux; \
    apt-get update -qq; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      openssh-client \
      openssh-server \
      tini; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://github.com/vi/websocat/releases/download/v${WEBSOCAT_VERSION}/websocat.x86_64-unknown-linux-musl" \
      -o /usr/local/bin/websocat; \
    echo "${WEBSOCAT_SHA256}  /usr/local/bin/websocat" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/websocat; \
    test -x /usr/local/bin/websocat; \
    test "$(/usr/local/bin/websocat --version)" = "websocat ${WEBSOCAT_VERSION}"; \
    test -x /usr/bin/envd; \
    test -x /usr/local/bin/start-lightweight-code-interpreter.sh; \
    printf '%s\n' '#!/bin/sh' 'exec /usr/local/bin/start-lightweight-code-interpreter.sh' \
      > /usr/local/bin/cube-entrypoint.sh; \
    chmod 0755 /usr/local/bin/cube-entrypoint.sh; \
    test -x /usr/bin/tini; \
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

EXPOSE 49983 49999 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

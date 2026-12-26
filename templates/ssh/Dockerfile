# syntax=docker/dockerfile:1.7
# Corevelos SSH-ready MicroVM template (`corevelos-ssh`)
#
# Built on the official CubeSandbox base (`2026.16`, Ubuntu 22.04, envd 0.5.13)
# and preserves its envd entrypoint semantics. The wrapper starts an OpenSSH
# server on :22 for the Corevelos SSH gateway, then execs the stock
# `/usr/local/bin/cube-entrypoint.sh` so envd continues to own :49983.
#
# Security posture:
#   - Public-key authentication only; no guest password login.
#   - The gateway injects one platform-derived key into `/root/.ssh/authorized_keys`.
#   - Host keys are generated on first boot (not baked into the shared image).
#   - Only local TCP forwarding is accepted by sshd; remote forwarding/agent/X11
#     are disabled. The gateway also rejects remote forwarding and agent/X11.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

USER root
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ENVD_REF=2026.16

RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends \
      openssh-client \
      openssh-server \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub \
 && mkdir -p /run/sshd /opt/corevelos/ssh /root/.ssh \
 && chmod 0755 /run/sshd \
 && chmod 0700 /root/.ssh \
 && touch /root/.ssh/authorized_keys \
 && chmod 0600 /root/.ssh/authorized_keys

COPY guest/00-corevelos-ssh.conf /etc/ssh/sshd_config.d/00-corevelos-ssh.conf
COPY guest/corevelos-ssh-entrypoint.sh /usr/local/bin/corevelos-ssh-entrypoint.sh
COPY guest/verify-ssh.sh /opt/corevelos/ssh/verify.sh

# Validate sshd configuration and our options at build time, then remove the
# build-time host keys so every sandbox generates its own identity on first boot.
RUN chmod 0755 /usr/local/bin/corevelos-ssh-entrypoint.sh /opt/corevelos/ssh/verify.sh \
 && /usr/bin/ssh-keygen -A >/dev/null \
 && /usr/sbin/sshd -t \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub /etc/ssh/ssh_host_*_cert.pub

EXPOSE 49983 22
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/corevelos-ssh-entrypoint.sh"]

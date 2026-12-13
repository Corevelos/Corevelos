# syntax=docker/dockerfile:1.7
# Corevelos Managed PostgreSQL 17 MicroVM (`corevelos-postgres-17`)
#
# Built on top of official CubeSandbox base (`2026.16`, Ubuntu 22.04, envd 0.5.13
# on :49983). Bundles:
#   - Upstream PostgreSQL 17 + curated extensions (pgvector, PostGIS, pg_cron,
#     hypopg, pg_stat_statements, pg_trgm, pgcrypto, uuid-ossp, citext, hstore,
#     ltree, unaccent, etc.)
#   - PgBouncer (ISC license) transaction connection pooler on :6432
#   - pgBackRest (MIT license) for Cloudflare R2 / S3-compatible continuous WAL
#     archiving, incremental physical backups, and Point-in-Time Recovery (PITR)
#   - corevelos-pg-ctl guest agent (stdin JSON protocol, zero secrets on argv)
#
# PGDATA lives on the MicroVM's local XFS-backed writable block disk for native
# POSIX fsync() speed and ACID crash safety, with continuous WAL + backups
# shipped off-host to Cloudflare R2 / S3.

FROM ghcr.io/tencentcloud/cubesandbox-base:2026.16@sha256:a1dd972a4eef85448f967daed3bda42c6be2b7f42bf64c1f4d38e63b3e935472

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PG_MAJOR=17 \
    PGDATA=/var/lib/corevelos-pg/data \
    PATH="/usr/lib/postgresql/17/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# 1. Add official PostgreSQL Global Development Group (PGDG) repository & install PG 17 + extensions + PgBouncer + pgBackRest
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      gnupg \
      lsb-release \
      locales \
      procps \
      python3 \
      python3-psycopg2 \
      zstd \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      | gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update -qq \
    && apt-get install -y --no-install-recommends \
      postgresql-17 \
      postgresql-contrib-17 \
      postgresql-17-pgvector \
      postgresql-17-postgis-3 \
      postgresql-17-cron \
      postgresql-17-hypopg \
      pgbouncer \
      pgbackrest \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && pg_dropcluster 17 main || true \
    && rm -rf /var/lib/postgresql/17/main /etc/postgresql/17/main

# 2. Prepare dedicated directories owned by postgres (PGDATA initialized per database at provision time)
RUN mkdir -p \
      /var/lib/corevelos-pg/data \
      /var/lib/corevelos-pg/spool \
      /var/log/corevelos-pg \
      /var/run/postgresql \
      /etc/pgbouncer \
      /etc/pgbackrest \
      /opt/corevelos/postgres \
    && chown -R postgres:postgres \
      /var/lib/corevelos-pg \
      /var/log/corevelos-pg \
      /var/run/postgresql \
      /etc/pgbouncer \
      /etc/pgbackrest \
    && chmod 0700 /var/lib/corevelos-pg/data /etc/pgbackrest /etc/pgbouncer

# 3. Install guest management agent & verification script
COPY templates/postgres-17/guest/corevelos-pg-ctl.py /usr/local/bin/corevelos-pg-ctl
COPY templates/postgres-17/guest/verify.py /opt/corevelos/postgres/verify.py

RUN chmod 0755 /usr/local/bin/corevelos-pg-ctl /opt/corevelos/postgres/verify.py \
    && python3 /opt/corevelos/postgres/verify.py --prepare \
    && rm -rf /tmp/* /var/tmp/*

WORKDIR /var/lib/corevelos-pg
EXPOSE 49983 5432 6432
# Inherit base ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/cube-entrypoint.sh"]

#!/usr/bin/env python3
"""
Corevelos Managed PostgreSQL 17 Guest Control Agent (`corevelos-pg-ctl`).

Invoked by the Corevelos control plane over `envd` with JSON payloads passed
strictly via STDIN (never via command-line arguments or shell interpolation)
and structured JSON returned on STDOUT.

Responsibilities inside the MicroVM:
  - `init`          : Initialize PGDATA, auto-tune postgresql.conf for VM RAM/CPU,
                      create non-superuser admin role, start PG 17 + PgBouncer,
                      configure pgBackRest for S3/Cloudflare R2 PITR.
  - `quiesce`       : Run CHECKPOINT + pg_switch_wal(), flush WAL archive spool,
                      optionally take an incremental backup, sync disk before VM pause.
  - `reinit-branch` : Re-initialize a CubeCoW-forked MicroVM into an isolated branch
                      with its own pgBackRest stanza so parent WAL archives are never touched.
  - `backup`        : Execute pgBackRest full/diff/incr backup & return catalog metadata.
  - `restore`       : Restore from a pgBackRest backup label or PITR timestamp.
  - `rotate-password`: Rotate admin role password and reload PgBouncer userlist.
  - `resize`        : Re-tune memory/connection settings after VM CPU/RAM hotplug.
  - `extensions`    : List / enable / disable curated extensions safely.
  - `studio-tables` : Inspect schemas, tables, views, row estimates, sizes, primary keys.
  - `studio-table-detail`: Inspect columns and indexes for a single table.
  - `studio-rows`   : Paginated table rows query with safe identifier quoting.
  - `studio-insert` / `studio-update` / `studio-delete`: Parameterized row CRUD.
  - `studio-query`  : Execute user SQL as the non-superuser customer role with timeout & row cap.
  - `metrics`       : Live connections, disk size, cache hit ratio, tx counts, uptime.
  - `logs`          : Read trailing PostgreSQL log lines.
  - `health`        : Verify Postgres + PgBouncer readiness and measure PGDATA size.
"""
from __future__ import annotations

import datetime
import decimal
import hashlib
import json
import os
import pwd
import re
import resource
import shutil
import signal
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

PG_MAJOR = os.environ.get("PG_MAJOR", "17")
PG_BIN = Path(f"/usr/lib/postgresql/{PG_MAJOR}/bin")
PGDATA = Path(os.environ.get("PGDATA", "/var/lib/corevelos-pg/data"))
SPOOL_DIR = Path(os.environ.get("COREVELOS_PG_SPOOL", "/var/lib/corevelos-pg/spool"))
LOG_DIR = Path(os.environ.get("COREVELOS_PG_LOG_DIR", "/var/log/corevelos-pg"))
PG_LOG_FILE = LOG_DIR / "postgresql.log"
PGBOUNCER_DIR = Path("/etc/pgbouncer")
PGBOUNCER_INI = PGBOUNCER_DIR / "pgbouncer.ini"
PGBOUNCER_USERLIST = PGBOUNCER_DIR / "userlist.txt"
PGBOUNCER_PID = Path("/var/run/postgresql/pgbouncer.pid")
PGBACKREST_CONF = Path("/etc/pgbackrest/pgbackrest.conf")
PG_SOCKET_DIR = Path("/var/run/postgresql")

IDENT_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
EXT_RE = re.compile(r"^[a-z][a-z0-9_-]{0,62}$")
STANZA_RE = re.compile(r"^[a-zA-Z0-9_-]{3,80}$")

CURATED_EXTENSIONS = {
    "vector", "postgis", "pg_stat_statements", "pg_trgm", "unaccent",
    "fuzzystrmatch", "pgcrypto", "uuid-ossp", "citext", "hstore",
    "ltree", "btree_gin", "btree_gist", "pg_cron", "hypopg",
    "tablefunc", "intarray", "cube", "earthdistance", "isn",
}


def fail(message: str, code: str = "pg_agent_error", extra: dict[str, Any] | None = None) -> None:
    payload: dict[str, Any] = {"ok": False, "code": code, "error": message}
    if extra:
        payload.update(extra)
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.exit(1)


def ok(data: dict[str, Any]) -> None:
    payload = {"ok": True, **data}
    sys.stdout.write(json.dumps(payload, default=json_default) + "\n")


def json_default(obj: Any) -> Any:
    if isinstance(obj, (datetime.datetime, datetime.date, datetime.time)):
        return obj.isoformat()
    if isinstance(obj, decimal.Decimal):
        return str(obj)
    if isinstance(obj, (bytes, bytearray, memoryview)):
        return "\\x" + bytes(obj).hex()
    if isinstance(obj, uuid.UUID):
        return str(obj)
    return str(obj)


def validate_ident(value: str, label: str) -> str:
    if not isinstance(value, str) or not IDENT_RE.match(value):
        fail(f"Invalid SQL identifier for {label}: {value!r}", "invalid_identifier")
    return value


def validate_ext(value: str) -> str:
    if not isinstance(value, str) or not EXT_RE.match(value) or value not in CURATED_EXTENSIONS:
        fail(f"Extension {value!r} is not in the curated allowlist", "extension_not_allowed")
    return value


def validate_stanza(value: str) -> str:
    if not isinstance(value, str) or not STANZA_RE.match(value):
        fail(f"Invalid backup stanza name: {value!r}", "invalid_stanza")
    return value


def postgres_uid_gid() -> tuple[int, int]:
    pw = pwd.getpwnam("postgres")
    return pw.pw_uid, pw.pw_gid


def run_as_postgres(
    args: list[str],
    *,
    env: dict[str, str] | None = None,
    timeout: int = 120,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    uid, gid = postgres_uid_gid()
    merged_env = os.environ.copy()
    merged_env["HOME"] = "/var/lib/postgresql"
    merged_env["USER"] = "postgres"
    merged_env["PGDATA"] = str(PGDATA)
    if env:
        merged_env.update(env)

    def demote() -> None:
        try:
            soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
            target = min(65536, hard if hard != resource.RLIM_INFINITY else 65536)
            if soft < target:
                resource.setrlimit(resource.RLIMIT_NOFILE, (target, hard))
        except (OSError, ValueError):
            pass
        os.setgid(gid)
        os.setuid(uid)

    preexec = demote if os.geteuid() == 0 else None
    proc = subprocess.run(
        args,
        capture_output=True,
        text=True,
        env=merged_env,
        timeout=timeout,
        preexec_fn=preexec,
    )
    if check and proc.returncode != 0:
        fail(
            f"Command failed ({args[0]}): {(proc.stderr or proc.stdout).strip()[:1200]}",
            "command_failed",
        )
    return proc


def detect_guest_resources() -> tuple[int, int]:
    """Read live online vCPU count and MemTotal MiB inside the MicroVM (post-hotplug)."""
    cpus = max(1, os.cpu_count() or 1)
    mem_mib = 0
    try:
        with open("/proc/meminfo", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        mem_mib = max(256, int(parts[1]) // 1024)
                    break
    except OSError:
        pass
    return cpus, mem_mib


def ensure_shm_size(memory_mib: int) -> None:
    """
    Ensure /dev/shm is large enough for PostgreSQL dynamic shared memory
    segments (parallel queries, pgvector HNSW builds) on bigger hotplugged VMs
    (4-32 GiB RAM), where container defaults are often only 64 MiB.
    Best-effort and non-fatal in unprivileged containers.
    """
    if os.geteuid() != 0 or not os.path.isdir("/dev/shm"):
        return
    target_mib = max(256, min(memory_mib // 2, 8192))
    try:
        st = os.statvfs("/dev/shm")
        current_mib = (st.f_frsize * st.f_blocks) // (1024 * 1024)
        if current_mib >= target_mib:
            return
        subprocess.run(
            ["mount", "-o", f"remount,size={target_mib}M", "/dev/shm"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def compute_pg_tuning(cpu_milli: int, memory_mib: int) -> dict[str, str]:
    live_cpus, live_mem_mib = detect_guest_resources()
    # Respect requested memory, but never tune above actual live guest MemTotal
    # (prevents OOM if invoked in a constrained container/VM).
    mem = max(256, int(memory_mib))
    if live_mem_mib > 0:
        mem = min(mem, max(256, live_mem_mib))
    cpus = max(1, min(live_cpus, int((cpu_milli + 500) // 1000)))
    shared_buffers_mb = max(64, min(mem // 4, 8192))
    effective_cache_mb = max(128, (mem * 3) // 4)
    maintenance_mb = max(32, min(mem // 16, 2048))
    max_conns = max(50, min(500, mem // 8))
    work_mem_mb = max(2, min(64, (mem - shared_buffers_mb) // max(max_conns * 3, 1)))
    wal_buffers_mb = max(4, min(16, shared_buffers_mb // 32))
    max_workers = max(4, min(32, cpus * 2))
    max_parallel = max(2, min(16, cpus))
    max_parallel_per_gather = max(1, min(8, max(1, cpus // 2) if cpus >= 2 else 1))
    return {
        "shared_buffers": f"{shared_buffers_mb}MB",
        "effective_cache_size": f"{effective_cache_mb}MB",
        "maintenance_work_mem": f"{maintenance_mb}MB",
        "work_mem": f"{work_mem_mb}MB",
        "wal_buffers": f"{wal_buffers_mb}MB",
        "max_connections": str(max_conns),
        "max_worker_processes": str(max_workers),
        "max_parallel_workers_per_gather": str(max_parallel_per_gather),
        "max_parallel_workers": str(max_parallel),
        "max_parallel_maintenance_workers": str(max(1, min(4, cpus // 2) if cpus >= 2 else 1)),
    }


def write_owned_file(path: Path, content: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    # codeql[py/clear-text-storage-sensitive-data] -- PostgreSQL config/auth files are written to a root/postgres-owned 0600 path by design.
    tmp.write_text(content, encoding="utf-8")
    os.chmod(tmp, mode)
    if os.geteuid() == 0:
        uid, gid = postgres_uid_gid()
        os.chown(tmp, uid, gid)
    os.replace(tmp, path)


def validate_ini_value(value: str, label: str) -> str:
    if "\n" in value or "\r" in value or "\x00" in value:
        fail(f"Invalid control character in {label}", "bad_request")
    return value


def write_pgbackrest_conf(stanza: str, backup_cfg: dict[str, Any] | None) -> bool:
    if not backup_cfg or not backup_cfg.get("endpoint") or not backup_cfg.get("bucket"):
        if PGBACKREST_CONF.exists():
            PGBACKREST_CONF.unlink()
        return False

    validate_stanza(stanza)
    endpoint = validate_ini_value(str(backup_cfg["endpoint"]).strip(), "backup.endpoint")
    bucket = validate_ini_value(str(backup_cfg["bucket"]).strip(), "backup.bucket")
    region = validate_ini_value(str(backup_cfg.get("region") or "auto").strip(), "backup.region")
    prefix = validate_ini_value(str(backup_cfg.get("prefix") or f"managed-pg/{stanza}").strip().strip("/"), "backup.prefix")
    access_key = validate_ini_value(str(backup_cfg["accessKeyId"]).strip(), "backup.accessKeyId")
    secret_key = validate_ini_value(str(backup_cfg["secretAccessKey"]).strip(), "backup.secretAccessKey")
    verify_tls = "y" if backup_cfg.get("verifyTls", True) else "n"

    # Strip scheme for pgBackRest repo1-s3-endpoint if needed; pgBackRest accepts host[:port] or URL
    endpoint_host = re.sub(r"^https?://", "", endpoint).rstrip("/")

    lines = [
        "[global]",
        "repo1-type=s3",
        f"repo1-path=/{prefix}",
        f"repo1-s3-bucket={bucket}",
        f"repo1-s3-endpoint={endpoint_host}",
        f"repo1-s3-region={region}",
        f"repo1-s3-key={access_key}",
        f"repo1-s3-key-secret={secret_key}",
        "repo1-s3-uri-style=path",
        f"repo1-storage-verify-tls={verify_tls}",
        "repo1-bundle=y",
        "repo1-block=y",
        "repo1-retention-full=7",
        "repo1-retention-diff=14",
        "compress-type=zst",
        "compress-level=3",
        "archive-async=y",
        "archive-push-queue-max=512MiB",
        f"spool-path={SPOOL_DIR}",
        f"process-max={max(4, min(8, os.cpu_count() or 1))}",
        "start-fast=y",
        "delta=y",
        "",
        f"[{stanza}]",
        f"pg1-path={PGDATA}",
        f"pg1-socket-path={PG_SOCKET_DIR}",
        "pg1-port=5432",
        "",
    ]
    write_owned_file(PGBACKREST_CONF, "\n".join(lines), mode=0o600)
    return True


def write_pg_configs(
    *,
    cpu_milli: int,
    memory_mib: int,
    database_name: str,
    stanza: str,
    backup_enabled: bool,
) -> None:
    ensure_shm_size(memory_mib)
    tuning = compute_pg_tuning(cpu_milli, memory_mib)
    archive_lines = (
        [
            "archive_mode = on",
            f"archive_command = 'pgbackrest --stanza={stanza} archive-push %p'",
            "archive_timeout = 60",
        ]
        if backup_enabled
        else [
            "archive_mode = off",
        ]
    )
    pg_conf = "\n".join(
        [
            "# Managed by Corevelos corevelos-pg-ctl",
            "listen_addresses = '*'",
            "port = 5432",
            f"unix_socket_directories = '{PG_SOCKET_DIR}'",
            "password_encryption = 'scram-sha-256'",
            "wal_level = replica",
            "max_wal_senders = 6",
            "max_replication_slots = 6",
            "min_wal_size = 80MB",
            "max_wal_size = 1GB",
            "checkpoint_completion_target = 0.9",
            "random_page_cost = 1.1",
            "effective_io_concurrency = 200",
            "logging_collector = off",
            "log_min_duration_statement = 1000",
            "log_line_prefix = '%m [%p] %q%u@%d '",
            "shared_preload_libraries = 'pg_stat_statements,pg_cron'",
            f"cron.database_name = '{database_name}'",
            "pg_stat_statements.track = all",
            *[f"{k} = {v}" for k, v in tuning.items()],
            *archive_lines,
            "",
        ]
    )
    write_owned_file(PGDATA / "postgresql.conf", pg_conf, mode=0o600)

    ident_conf = "\n".join(
        [
            "# Corevelos Managed PostgreSQL pg_ident.conf",
            "# Allow only local root (corevelos-pg-ctl) and postgres OS users over Unix socket",
            "corevelos_local   root       postgres",
            "corevelos_local   postgres   postgres",
            "",
        ]
    )
    write_owned_file(PGDATA / "pg_ident.conf", ident_conf, mode=0o600)

    hba_conf = "\n".join(
        [
            "# Corevelos Managed PostgreSQL pg_hba.conf",
            "local   all             postgres                                peer map=corevelos_local",
            "local   all             all                                     scram-sha-256",
            "host    all             postgres        127.0.0.1/32            reject",
            "host    all             postgres        ::1/128                 reject",
            "host    all             postgres        0.0.0.0/0               reject",
            "host    all             postgres        ::/0                    reject",
            "host    all             all             127.0.0.1/32            scram-sha-256",
            "host    all             all             ::1/128                 scram-sha-256",
            "host    all             all             0.0.0.0/0               scram-sha-256",
            "host    all             all             ::/0                    scram-sha-256",
            "",
        ]
    )
    write_owned_file(PGDATA / "pg_hba.conf", hba_conf, mode=0o600)


def write_pgbouncer_config(username: str, scram_or_pass: str, memory_mib: int) -> None:
    default_pool = max(16, min(150, memory_mib // 32))
    max_client = max(500, min(4000, memory_mib // 4))
    ini = "\n".join(
        [
            "[databases]",
            "* = host=127.0.0.1 port=5432",
            "",
            "[pgbouncer]",
            "listen_addr = 0.0.0.0",
            "listen_port = 6432",
            f"unix_socket_dir = {PG_SOCKET_DIR}",
            "auth_type = scram-sha-256",
            f"auth_file = {PGBOUNCER_USERLIST}",
            "pool_mode = transaction",
            "server_reset_query = DISCARD ALL",
            "server_tls_sslmode = disable",
            "max_prepared_statements = 200",
            f"max_client_conn = {max_client}",
            f"default_pool_size = {default_pool}",
            "min_pool_size = 2",
            "reserve_pool_size = 5",
            "server_idle_timeout = 300",
            "client_idle_timeout = 0",
            "ignore_startup_parameters = extra_float_digits,options",
            f"pidfile = {PGBOUNCER_PID}",
            f"logfile = {LOG_DIR / 'pgbouncer.log'}",
            "",
        ]
    )
    escaped_pw = scram_or_pass.replace('"', '""')
    userlist = f'"{username}" "{escaped_pw}"\n'
    write_owned_file(PGBOUNCER_USERLIST, userlist, mode=0o600)
    write_owned_file(PGBOUNCER_INI, ini, mode=0o600)


def start_pg() -> None:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    if os.geteuid() == 0:
        uid, gid = postgres_uid_gid()
        os.chown(LOG_DIR, uid, gid)
    status = run_as_postgres([str(PG_BIN / "pg_ctl"), "-D", str(PGDATA), "status"], check=False)
    if status.returncode == 0:
        return
    run_as_postgres(
        [
            str(PG_BIN / "pg_ctl"),
            "-D",
            str(PGDATA),
            "-l",
            str(PG_LOG_FILE),
            "-w",
            "-t",
            "60",
            "start",
        ]
    )


def stop_pg(mode: str = "fast") -> None:
    status = run_as_postgres([str(PG_BIN / "pg_ctl"), "-D", str(PGDATA), "status"], check=False)
    if status.returncode != 0:
        return
    run_as_postgres(
        [str(PG_BIN / "pg_ctl"), "-D", str(PGDATA), "-m", mode, "-w", "-t", "60", "stop"],
        check=False,
    )


def start_or_reload_pgbouncer() -> None:
    if PGBOUNCER_PID.exists():
        try:
            pid = int(PGBOUNCER_PID.read_text().strip())
            os.kill(pid, signal.SIGHUP)
            return
        except (ValueError, ProcessLookupError, PermissionError):
            PGBOUNCER_PID.unlink(missing_ok=True)
    run_as_postgres(["pgbouncer", "-d", str(PGBOUNCER_INI)])


PRIVILEGED_SEARCH_PATH_OPTIONS = "-c search_path=pg_catalog"


def connect_pg(dbname: str = "postgres", user: str = "postgres", password: str | None = None):
    import psycopg2  # type: ignore[import-not-found]

    kwargs: dict[str, Any] = {"dbname": dbname, "user": user}
    if user == "postgres" and password is None:
        kwargs["host"] = str(PG_SOCKET_DIR)
        kwargs["port"] = 5432
    else:
        kwargs["host"] = "127.0.0.1"
        kwargs["port"] = 5432
        kwargs["password"] = password
    if user == "postgres":
        # The database owner can ALTER DATABASE ... SET search_path and create
        # operators/functions in public. Pin every superuser session's
        # search_path to pg_catalog at backend startup so unqualified operators
        # and catalog names in privileged helpers can never resolve to
        # tenant-controlled objects.
        kwargs["options"] = PRIVILEGED_SEARCH_PATH_OPTIONS
    return psycopg2.connect(**kwargs)


def current_lsn_and_size(dbname: str) -> tuple[str | None, int]:
    conn = connect_pg("postgres")
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT pg_current_wal_lsn()::text, pg_database_size(%s)", (dbname,))
            row = cur.fetchone()
            lsn = row[0] if row else None
            db_bytes = int(row[1]) if row and row[1] is not None else 0
    finally:
        conn.close()
    disk_mib = max(1, (directory_bytes(PGDATA) + (1024 * 1024 - 1)) // (1024 * 1024))
    return lsn, max(disk_mib, (db_bytes + (1024 * 1024 - 1)) // (1024 * 1024))


def directory_bytes(root: Path) -> int:
    total = 0
    if not root.exists():
        return 0
    for dirpath, _, filenames in os.walk(root):
        for fname in filenames:
            try:
                total += os.path.getsize(os.path.join(dirpath, fname))
            except OSError:
                pass
    return total


def read_scram_verifier(username: str) -> str | None:
    conn = connect_pg("postgres")
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT rolpassword FROM pg_authid WHERE rolname = %s", (username,))
            row = cur.fetchone()
            return str(row[0]) if row and row[0] else None
    finally:
        conn.close()


def cmd_init(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    username = validate_ident(payload.get("username", "corevelos_admin"), "username")
    password = str(payload["password"])
    stanza = validate_stanza(payload["stanza"])
    cpu_milli = int(payload.get("cpuMilli", 1000))
    memory_mib = int(payload.get("memoryMib", 1024))
    extensions = [validate_ext(e) for e in payload.get("extensions", [])]
    backup_cfg = payload.get("backup")

    if not password or len(password) < 8:
        fail("Admin password must be at least 8 characters", "invalid_password")

    stop_pg("immediate")
    if PGDATA.exists():
        for child in PGDATA.iterdir():
            if child.is_dir():
                shutil.rmtree(child)
            else:
                child.unlink()
    PGDATA.mkdir(parents=True, exist_ok=True)
    SPOOL_DIR.mkdir(parents=True, exist_ok=True)
    if os.geteuid() == 0:
        uid, gid = postgres_uid_gid()
        os.chown(PGDATA, uid, gid)
        os.chown(SPOOL_DIR, uid, gid)
    os.chmod(PGDATA, 0o700)

    run_as_postgres(
        [
            str(PG_BIN / "initdb"),
            "-D",
            str(PGDATA),
            "--encoding=UTF8",
            "--locale=C.UTF-8",
            "--auth-local=peer",
            "--auth-host=scram-sha-256",
            "--data-checksums",
        ]
    )

    backup_enabled = write_pgbackrest_conf(stanza, backup_cfg)
    write_pg_configs(
        cpu_milli=cpu_milli,
        memory_mib=memory_mib,
        database_name=dbname,
        stanza=stanza,
        backup_enabled=backup_enabled,
    )
    start_pg()

    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_pg("postgres")
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                sql.SQL("CREATE ROLE {} WITH LOGIN CREATEDB CREATEROLE NOSUPERUSER PASSWORD %s").format(
                    sql.Identifier(username)
                ),
                (password,),
            )
            cur.execute(
                sql.SQL("CREATE DATABASE {} OWNER {}").format(
                    sql.Identifier(dbname), sql.Identifier(username)
                )
            )
            cur.execute(
                sql.SQL("REVOKE ALL ON DATABASE {} FROM PUBLIC").format(sql.Identifier(dbname))
            )
    finally:
        conn.close()

    if extensions:
        app_conn = connect_pg(dbname)
        try:
            app_conn.autocommit = True
            with app_conn.cursor() as cur:
                for ext in extensions:
                    cur.execute(
                        sql.SQL("CREATE EXTENSION IF NOT EXISTS {} SCHEMA public CASCADE").format(
                            sql.Identifier(ext)
                        )
                    )
        finally:
            app_conn.close()

    scram = read_scram_verifier(username) or password
    write_pgbouncer_config(username, scram, memory_mib)
    start_or_reload_pgbouncer()

    initial_backup: dict[str, Any] | None = None
    if backup_enabled:
        run_as_postgres(["pgbackrest", f"--stanza={stanza}", "stanza-create"])
        initial_backup = run_pgbackrest_backup(stanza, "full")

    lsn, disk_used_mib = current_lsn_and_size(dbname)
    ok(
        {
            "ready": True,
            "lsn": lsn,
            "diskUsedMib": disk_used_mib,
            "scramVerifier": scram,
            "pitrEnabled": backup_enabled,
            "initialBackup": initial_backup,
        }
    )


def run_pgbackrest_backup(stanza: str, backup_type: str) -> dict[str, Any]:
    if backup_type not in ("full", "diff", "incr"):
        fail(f"Unsupported backup type: {backup_type}", "invalid_backup_type")
    run_as_postgres(
        ["pgbackrest", f"--stanza={stanza}", f"--type={backup_type}", "backup"],
        timeout=600,
    )
    info_proc = run_as_postgres(["pgbackrest", f"--stanza={stanza}", "--output=json", "info"])
    parsed = json.loads(info_proc.stdout or "[]")
    stanza_info = parsed[0] if parsed else {}
    backups = stanza_info.get("backup") or []
    latest = backups[-1] if backups else {}
    archives = stanza_info.get("archive") or []
    earliest_ts = backups[0].get("timestamp", {}).get("start") if backups else None
    latest_ts = latest.get("timestamp", {}).get("stop") if latest else None
    repo_info = (latest.get("info") or {}).get("repository") or {}
    stanza_repo_bytes = sum(
        int(
            ((b.get("info") or {}).get("repository") or {}).get("delta")
            or ((b.get("info") or {}).get("repository") or {}).get("size")
            or 0
        )
        for b in backups
    )
    repo_size_bytes = stanza_repo_bytes or int(repo_info.get("size") or repo_info.get("delta") or 0)
    return {
        "stanzaLabel": latest.get("label"),
        "lsnStart": (latest.get("lsn") or {}).get("start"),
        "lsnStop": (latest.get("lsn") or {}).get("stop"),
        "sizeBytes": int((latest.get("info") or {}).get("size") or 0),
        "repoSizeBytes": repo_size_bytes,
        "pitrEarliestAt": (
            datetime.datetime.fromtimestamp(earliest_ts, tz=datetime.timezone.utc).isoformat()
            if earliest_ts
            else None
        ),
        "pitrLatestAt": (
            datetime.datetime.fromtimestamp(latest_ts, tz=datetime.timezone.utc).isoformat()
            if latest_ts
            else None
        ),
        "archiveMin": archives[0].get("min") if archives else None,
        "archiveMax": archives[0].get("max") if archives else None,
    }


def wait_for_wal_archive_drain(stanza: str, timeout_s: float = 20.0) -> None:
    """
    Because pgBackRest runs with `archive-async=y`, `pg_switch_wal()` returns as
    soon as WAL is handed off to the local spool. Wait for any pending `.ready`
    archive files in PGDATA/pg_wal/archive_status and pgBackRest's spool to flush
    to R2/S3 before pausing the MicroVM.
    """
    deadline = time.monotonic() + timeout_s
    archive_status_dir = PGDATA / "pg_wal" / "archive_status"
    spool_out_dir = SPOOL_DIR / "archive" / stanza / "out"
    while time.monotonic() < deadline:
        pending_ready = (
            any(p.name.endswith(".ready") for p in archive_status_dir.iterdir())
            if archive_status_dir.exists()
            else False
        )
        pending_spool = (
            any(
                not p.name.endswith(".ok") and not p.name.endswith(".error")
                for p in spool_out_dir.iterdir()
                if p.is_file()
            )
            if spool_out_dir.exists()
            else False
        )
        if not pending_ready and not pending_spool:
            return
        time.sleep(0.25)


def cmd_quiesce(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    stanza = payload.get("stanza")
    take_backup = bool(payload.get("takeBackup", False))

    conn = connect_pg("postgres")
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("CHECKPOINT")
            cur.execute("SELECT pg_switch_wal()::text")
            cur.execute("SELECT pg_current_wal_lsn()::text")
            lsn = cur.fetchone()[0]
    finally:
        conn.close()

    backup_info = None
    if stanza and PGBACKREST_CONF.exists():
        validate_stanza(stanza)
        if take_backup:
            backup_info = run_pgbackrest_backup(stanza, "incr")
        else:
            wait_for_wal_archive_drain(stanza, timeout_s=20.0)
            run_as_postgres(["pgbackrest", f"--stanza={stanza}", "check"], check=False, timeout=60)

    subprocess.run(["sync"], check=False, timeout=30)
    _, disk_used_mib = current_lsn_and_size(dbname)
    ok({"lsn": lsn, "diskUsedMib": disk_used_mib, "backup": backup_info})


def cmd_reinit_branch(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    username = validate_ident(payload.get("username", "corevelos_admin"), "username")
    password = str(payload["password"])
    stanza = validate_stanza(payload["stanza"])
    cpu_milli = int(payload.get("cpuMilli", 1000))
    memory_mib = int(payload.get("memoryMib", 1024))
    backup_cfg = payload.get("backup")

    stop_pg("immediate")
    # Remove any stale PID/recovery markers, parent backup credentials, and inherited
    # archive/recovery overrides in postgresql.auto.conf before starting the branch.
    for stale in ("postmaster.pid", "standby.signal", "recovery.signal"):
        (PGDATA / stale).unlink(missing_ok=True)
    PGBOUNCER_PID.unlink(missing_ok=True)
    auto_conf = PGDATA / "postgresql.auto.conf"
    if auto_conf.exists():
        cleaned = "\n".join(
            line
            for line in auto_conf.read_text(encoding="utf-8").splitlines()
            if not line.lstrip().startswith(
                ("archive_mode", "archive_command", "restore_command", "recovery_target", "primary_conninfo")
            )
        )
        write_owned_file(auto_conf, cleaned + ("\n" if cleaned else ""), mode=0o600)
    if PGBACKREST_CONF.exists():
        PGBACKREST_CONF.unlink()

    backup_enabled = write_pgbackrest_conf(stanza, backup_cfg)
    write_pg_configs(
        cpu_milli=cpu_milli,
        memory_mib=memory_mib,
        database_name=dbname,
        stanza=stanza,
        backup_enabled=backup_enabled,
    )
    start_pg()

    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_pg("postgres")
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            # Prevent plaintext password from ever appearing in slow-query logs during I/O stalls
            cur.execute("SET LOCAL log_min_duration_statement = -1")
            cur.execute(
                sql.SQL("ALTER ROLE {} WITH PASSWORD %s").format(sql.Identifier(username)),
                (password,),
            )
            cur.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = %s AND pid <> pg_backend_pid()",
                (username,),
            )
        conn.commit()
    finally:
        conn.close()

    scram = read_scram_verifier(username) or password
    write_pgbouncer_config(username, scram, memory_mib)
    start_or_reload_pgbouncer()

    initial_backup = None
    if backup_enabled:
        run_as_postgres(["pgbackrest", f"--stanza={stanza}", "stanza-create"])
        initial_backup = run_pgbackrest_backup(stanza, "full")

    lsn, disk_used_mib = current_lsn_and_size(dbname)
    ok(
        {
            "ready": True,
            "lsn": lsn,
            "diskUsedMib": disk_used_mib,
            "scramVerifier": scram,
            "pitrEnabled": backup_enabled,
            "initialBackup": initial_backup,
        }
    )


def cmd_backup(payload: dict[str, Any]) -> None:
    stanza = validate_stanza(payload["stanza"])
    backup_type = str(payload.get("type", "incr"))
    if not PGBACKREST_CONF.exists():
        fail("Object storage backups are not configured for this database", "backup_not_configured")
    info = run_pgbackrest_backup(stanza, backup_type)
    ok(info)


def cmd_restore(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    username = validate_ident(payload.get("username", "corevelos_admin"), "username")
    password = str(payload["password"])
    source_stanza = validate_stanza(payload["sourceStanza"])
    target_stanza = validate_stanza(payload["targetStanza"])
    source_backup = payload.get("sourceBackup")
    target_backup = payload.get("targetBackup")
    stanza_label = payload.get("stanzaLabel")
    point_in_time = payload.get("pointInTime")
    cpu_milli = int(payload.get("cpuMilli", 1000))
    memory_mib = int(payload.get("memoryMib", 1024))

    if not source_backup:
        fail("Source backup configuration is required for restore", "backup_not_configured")

    stop_pg("immediate")
    PGDATA.mkdir(parents=True, exist_ok=True)
    SPOOL_DIR.mkdir(parents=True, exist_ok=True)
    PG_SOCKET_DIR.mkdir(parents=True, exist_ok=True)
    for directory in (PGDATA, SPOOL_DIR):
        for child in directory.iterdir():
            if child.is_dir():
                shutil.rmtree(child)
            else:
                child.unlink()
    if os.geteuid() == 0:
        uid, gid = postgres_uid_gid()
        os.chown(PGDATA, uid, gid)
        os.chown(SPOOL_DIR, uid, gid)
        os.chown(PG_SOCKET_DIR, uid, gid)
    os.chmod(PGDATA, 0o700)

    write_pgbackrest_conf(source_stanza, source_backup)
    same_stanza = target_stanza == source_stanza
    args = [
        "pgbackrest",
        f"--stanza={source_stanza}",
        "--delta",
    ]
    if not same_stanza:
        # Prevent PostgreSQL from ever pushing new-timeline WAL back into the source stanza during recovery.
        args.append("--archive-mode=off")
    # pgBackRest rejects --target-action=promote when --type is 'default' (full latest-WAL recovery
    # automatically promotes at end of WAL). Only pass --target-action=promote for explicit PITR/label restores.
    if point_in_time:
        args.extend(["--type=time", f"--target={point_in_time}", "--target-action=promote"])
    elif stanza_label:
        args.extend([f"--set={stanza_label}", "--type=immediate", "--target-action=promote"])
    args.append("restore")
    run_as_postgres(args, timeout=900)

    # Re-tune restored config for this VM's resources before recovery startup, and keep archive_mode=off
    # during recovery when restoring into a DIFFERENT stanza so the new timeline is never pushed to source.
    write_pg_configs(
        cpu_milli=cpu_milli,
        memory_mib=memory_mib,
        database_name=dbname,
        stanza=source_stanza,
        backup_enabled=same_stanza,
    )

    # Start temporarily to complete WAL replay/promotion, then finalize target stanza
    start_pg()
    promoted = False
    last_err: str | None = None
    for _ in range(240):
        try:
            conn = connect_pg("postgres")
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT pg_is_in_recovery()")
                    in_recovery = bool(cur.fetchone()[0])
                if not in_recovery:
                    promoted = True
                    break
            finally:
                conn.close()
        except Exception as exc:
            last_err = str(exc)
        time.sleep(0.5)

    if not promoted:
        fail(
            f"PostgreSQL did not complete recovery promotion within timeout ({last_err or 'still in recovery'})",
            "restore_recovery_timeout",
        )

    stop_pg("fast")
    PGBOUNCER_PID.unlink(missing_ok=True)
    if not same_stanza:
        auto_conf = PGDATA / "postgresql.auto.conf"
        if auto_conf.exists():
            cleaned = "\n".join(
                line
                for line in auto_conf.read_text(encoding="utf-8").splitlines()
                if not line.lstrip().startswith(
                    ("archive_mode", "archive_command", "restore_command", "recovery_target", "primary_conninfo")
                )
            )
            write_owned_file(auto_conf, cleaned + ("\n" if cleaned else ""), mode=0o600)

    backup_enabled = write_pgbackrest_conf(target_stanza, target_backup)
    write_pg_configs(
        cpu_milli=cpu_milli,
        memory_mib=memory_mib,
        database_name=dbname,
        stanza=target_stanza,
        backup_enabled=backup_enabled,
    )
    start_pg()

    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_pg("postgres")
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            # Prevent plaintext password from ever appearing in slow-query logs during I/O stalls
            cur.execute("SET LOCAL log_min_duration_statement = -1")
            cur.execute(
                sql.SQL("ALTER ROLE {} WITH PASSWORD %s").format(sql.Identifier(username)),
                (password,),
            )
            cur.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = %s AND pid <> pg_backend_pid()",
                (username,),
            )
        conn.commit()
    finally:
        conn.close()

    scram = read_scram_verifier(username) or password
    write_pgbouncer_config(username, scram, memory_mib)
    start_or_reload_pgbouncer()

    initial_backup: dict[str, Any] | None = None
    if backup_enabled and target_stanza != source_stanza:
        run_as_postgres(["pgbackrest", f"--stanza={target_stanza}", "stanza-create"])
        initial_backup = run_pgbackrest_backup(target_stanza, "full")

    lsn, disk_used_mib = current_lsn_and_size(dbname)
    ok(
        {
            "ready": True,
            "lsn": lsn,
            "diskUsedMib": disk_used_mib,
            "scramVerifier": scram,
            "pitrEnabled": backup_enabled,
            "initialBackup": initial_backup,
        }
    )


def cmd_rotate_password(payload: dict[str, Any]) -> None:
    username = validate_ident(payload["username"], "username")
    password = str(payload["password"])
    memory_mib = int(payload.get("memoryMib", 1024))
    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_pg("postgres")
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            # Prevent plaintext password from ever appearing in slow-query logs during I/O stalls
            cur.execute("SET LOCAL log_min_duration_statement = -1")
            cur.execute(
                sql.SQL("ALTER ROLE {} WITH PASSWORD %s").format(sql.Identifier(username)),
                (password,),
            )
            cur.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = %s AND pid <> pg_backend_pid()",
                (username,),
            )
        conn.commit()
    finally:
        conn.close()

    scram = read_scram_verifier(username) or password
    write_pgbouncer_config(username, scram, memory_mib)
    start_or_reload_pgbouncer()
    ok({"rotated": True, "scramVerifier": scram})


def cmd_resize(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    stanza = validate_stanza(payload["stanza"])
    cpu_milli = int(payload.get("cpuMilli", 1000))
    memory_mib = int(payload.get("memoryMib", 1024))
    username = validate_ident(payload.get("username", "corevelos_admin"), "username")
    backup_enabled = PGBACKREST_CONF.exists()

    write_pg_configs(
        cpu_milli=cpu_milli,
        memory_mib=memory_mib,
        database_name=dbname,
        stanza=stanza,
        backup_enabled=backup_enabled,
    )
    stop_pg("fast")
    start_pg()
    scram = read_scram_verifier(username)
    if scram:
        write_pgbouncer_config(username, scram, memory_mib)
        start_or_reload_pgbouncer()
    ok({"resized": True})


def cmd_extensions(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    action = str(payload.get("action", "list"))
    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_pg(dbname)
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            if action == "enable":
                ext = validate_ext(payload["name"])
                schema = payload.get("schema")
                if schema:
                    schema_ident = validate_ident(schema, "schema")
                    cur.execute(
                        sql.SQL("CREATE EXTENSION IF NOT EXISTS {} SCHEMA {} CASCADE").format(
                            sql.Identifier(ext), sql.Identifier(schema_ident)
                        )
                    )
                else:
                    cur.execute(
                        sql.SQL("CREATE EXTENSION IF NOT EXISTS {} SCHEMA public CASCADE").format(
                            sql.Identifier(ext)
                        )
                    )
            elif action == "disable":
                ext = validate_ext(payload["name"])
                cur.execute(sql.SQL("DROP EXTENSION IF EXISTS {}").format(sql.Identifier(ext)))

            cur.execute(
                """
                SELECT ae.name,
                       ae.default_version,
                       ae.installed_version,
                       n.nspname AS schema_name,
                       ae.comment
                FROM pg_catalog.pg_available_extensions ae
                LEFT JOIN pg_catalog.pg_extension e
                  ON e.extname OPERATOR(pg_catalog.=) ae.name
                LEFT JOIN pg_catalog.pg_namespace n
                  ON n.oid OPERATOR(pg_catalog.=) e.extnamespace
                ORDER BY ae.name
                """
            )
            rows = cur.fetchall()
    except Exception as exc:
        diag = getattr(exc, "diag", None)
        fail(
            str(exc).strip(),
            "sql_error",
            {
                "pgCode": getattr(exc, "pgcode", None),
                "detail": getattr(diag, "message_detail", None) if diag else None,
                "hint": getattr(diag, "message_hint", None) if diag else None,
            },
        )
    finally:
        conn.close()

    items = [
        {
            "name": r[0],
            "defaultVersion": r[1],
            "installedVersion": r[2],
            "installed": r[2] is not None,
            "schema": r[3],
            "description": r[4] or "",
            "curated": r[0] in CURATED_EXTENSIONS,
        }
        for r in rows
    ]
    ok({"extensions": items})


def assert_user_schema_allowed(schema_name: str) -> None:
    lower = schema_name.lower()
    if lower == "pg_catalog" or lower == "information_schema" or lower.startswith("pg_"):
        fail(f"System schema {schema_name!r} is not accessible through Database Studio.", "bad_request")


def connect_studio_pg(dbname: str, payload: dict[str, Any]):
    username = payload.get("username")
    password = payload.get("password")
    if not username or password is None:
        fail("Database Studio queries require database credentials.", "bad_request")
    return connect_pg(dbname, user=validate_ident(str(username), "username"), password=str(password))


def cmd_studio_tables(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    schema_filter = payload.get("schema")
    if schema_filter:
        validate_ident(schema_filter, "schema")
        assert_user_schema_allowed(schema_filter)

    conn = connect_studio_pg(dbname, payload)
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT nspname
                FROM pg_namespace
                WHERE left(nspname, 3) <> 'pg_' AND nspname <> 'information_schema'
                ORDER BY CASE WHEN nspname = 'public' THEN 0 ELSE 1 END, nspname
                """
            )
            schemas = [r[0] for r in cur.fetchall()]

            cur.execute(
                """
                SELECT n.nspname AS schema_name,
                       c.relname AS table_name,
                       CASE c.relkind
                         WHEN 'r' THEN 'table'
                         WHEN 'p' THEN 'table'
                         WHEN 'v' THEN 'view'
                         WHEN 'm' THEN 'materialized_view'
                         ELSE 'table'
                       END AS kind,
                       GREATEST(COALESCE(c.reltuples::bigint, 0), 0) AS estimated_rows,
                       COALESCE(pg_total_relation_size(c.oid), 0)::bigint AS total_bytes,
                       COALESCE(
                         (SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
                          FROM pg_index i
                          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey::int2[])
                          WHERE i.indrelid = c.oid AND i.indisprimary),
                         ARRAY[]::text[]
                       )::text[] AS pk_columns
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN ('r', 'p', 'v', 'm')
                  AND left(n.nspname, 3) <> 'pg_'
                  AND n.nspname <> 'information_schema'
                  AND (%s IS NULL OR n.nspname = %s)
                ORDER BY n.nspname, c.relname
                """,
                (schema_filter, schema_filter),
            )
            tables = [
                {
                    "schema": r[0],
                    "name": r[1],
                    "kind": r[2],
                    "estimatedRows": int(r[3]),
                    "totalBytes": int(r[4]),
                    "primaryKeyColumns": list(r[5] or []),
                }
                for r in cur.fetchall()
            ]
    finally:
        conn.close()
    ok({"schemas": schemas, "tables": tables})


def fetch_table_columns(cur, schema_name: str, table_name: str) -> tuple[list[dict[str, Any]], list[str]]:
    cur.execute(
        """
        SELECT a.attname,
               pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
               NOT a.attnotnull AS nullable,
               pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_value,
               COALESCE(
                 EXISTS (
                   SELECT 1 FROM pg_index i
                   WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
                 ), false
               ) AS is_pk,
               a.attnum AS ordinal_position
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE n.nspname = %s AND c.relname = %s
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
        """,
        (schema_name, table_name),
    )
    cols = []
    pks = []
    for r in cur.fetchall():
        is_pk = bool(r[4])
        if is_pk:
            pks.append(r[0])
        cols.append(
            {
                "name": r[0],
                "dataType": r[1],
                "nullable": bool(r[2]),
                "defaultValue": r[3],
                "isPrimaryKey": is_pk,
                "ordinalPosition": int(r[5]),
            }
        )
    return cols, pks


def cmd_studio_table_detail(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    schema_name = validate_ident(payload.get("schema", "public"), "schema")
    assert_user_schema_allowed(schema_name)
    table_name = validate_ident(payload["table"], "table")

    conn = connect_studio_pg(dbname, payload)
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT CASE c.relkind
                         WHEN 'r' THEN 'table'
                         WHEN 'p' THEN 'table'
                         WHEN 'v' THEN 'view'
                         WHEN 'm' THEN 'materialized_view'
                         ELSE 'table'
                       END AS kind,
                       GREATEST(COALESCE(c.reltuples::bigint, 0), 0),
                       COALESCE(pg_total_relation_size(c.oid), 0)::bigint
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = %s AND c.relname = %s
                """,
                (schema_name, table_name),
            )
            meta = cur.fetchone()
            if not meta:
                fail(f"Table {schema_name}.{table_name} not found", "not_found")
            cols, pks = fetch_table_columns(cur, schema_name, table_name)
            cur.execute(
                """
                SELECT i_cls.relname,
                       pg_get_indexdef(i.indexrelid),
                       i.indisunique,
                       i.indisprimary
                FROM pg_index i
                JOIN pg_class c ON c.oid = i.indrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                JOIN pg_class i_cls ON i_cls.oid = i.indexrelid
                WHERE n.nspname = %s AND c.relname = %s
                ORDER BY i_cls.relname
                """,
                (schema_name, table_name),
            )
            indexes = [
                {
                    "name": r[0],
                    "definition": r[1],
                    "isUnique": bool(r[2]),
                    "isPrimary": bool(r[3]),
                }
                for r in cur.fetchall()
            ]
    finally:
        conn.close()

    ok(
        {
            "schema": schema_name,
            "name": table_name,
            "kind": meta[0],
            "estimatedRows": int(meta[1]),
            "totalBytes": int(meta[2]),
            "primaryKeyColumns": pks,
            "columns": cols,
            "indexes": indexes,
        }
    )


def cmd_studio_rows(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    schema_name = validate_ident(payload.get("schema", "public"), "schema")
    assert_user_schema_allowed(schema_name)
    table_name = validate_ident(payload["table"], "table")
    limit = max(1, min(200, int(payload.get("limit", 50))))
    offset = max(0, int(payload.get("offset", 0)))
    order_by = payload.get("orderBy")
    order_dir = "DESC" if str(payload.get("orderDir", "asc")).lower() == "desc" else "ASC"

    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_studio_pg(dbname, payload)
    try:
        with conn.cursor() as cur:
            cur.execute("SET LOCAL statement_timeout = 15000")
            cols, pks = fetch_table_columns(cur, schema_name, table_name)
            if not cols:
                fail(f"Table {schema_name}.{table_name} not found", "not_found")
            col_names = {c["name"] for c in cols}
            if order_by:
                validate_ident(order_by, "orderBy")
                if order_by not in col_names:
                    fail(f"Unknown column {order_by!r}", "bad_request")
            elif pks:
                order_by = pks[0]

            cur.execute(
                sql.SQL("SELECT count(*)::bigint FROM {}.{}").format(
                    sql.Identifier(schema_name), sql.Identifier(table_name)
                )
            )
            total_rows = int(cur.fetchone()[0])

            order_clause = (
                sql.SQL(" ORDER BY {} ").format(sql.Identifier(order_by)) + sql.SQL(order_dir)
                if order_by
                else sql.SQL("")
            )
            query = (
                sql.SQL("SELECT * FROM {}.{}").format(
                    sql.Identifier(schema_name), sql.Identifier(table_name)
                )
                + order_clause
                + sql.SQL(" LIMIT %s OFFSET %s")
            )
            cur.execute(query, (limit, offset))
            desc_names = [d.name for d in cur.description or []]
            rows = [dict(zip(desc_names, row)) for row in cur.fetchall()]
    finally:
        conn.close()

    ok(
        {
            "schema": schema_name,
            "table": table_name,
            "columns": cols,
            "primaryKeyColumns": pks,
            "rows": rows,
            "totalRows": total_rows,
            "limit": limit,
            "offset": offset,
        }
    )


READ_ONLY_FORBIDDEN_KEYWORDS = {
    "COMMIT", "END", "ROLLBACK", "ABORT", "BEGIN", "START", "SAVEPOINT", "RELEASE",
    "PREPARE", "EXECUTE", "DEALLOCATE", "SET", "RESET", "DO", "CALL", "COPY", "LOCK",
    "DISCARD", "LISTEN", "UNLISTEN", "NOTIFY", "VACUUM", "ANALYZE", "CLUSTER",
    "REINDEX", "CHECKPOINT", "CREATE", "ALTER", "DROP", "TRUNCATE", "GRANT", "REVOKE",
    "INSERT", "UPDATE", "DELETE", "MERGE", "COMMENT", "SECURITY", "IMPORT", "REFRESH",
}
_DOLLAR_TAG_RE = re.compile(r"^\$([A-Za-z_][A-Za-z0-9_]*)?\$")


def split_postgres_statements(query_sql: str) -> list[str]:
    """Split PostgreSQL SQL into top-level statements respecting quotes, dollar-quotes, and nested comments."""
    statements: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(query_sql)

    while i < n:
        ch = query_sql[i]
        nxt = query_sql[i + 1] if i + 1 < n else ""

        if ch == "-" and nxt == "-":
            i += 2
            while i < n and query_sql[i] != "\n":
                i += 1
            buf.append(" ")
            continue

        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if i + 1 < n and query_sql[i] == "/" and query_sql[i + 1] == "*":
                    depth += 1
                    i += 2
                elif i + 1 < n and query_sql[i] == "*" and query_sql[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            if depth > 0:
                fail("Unterminated block comment in SQL query.", "sql_error")
            buf.append(" ")
            continue

        if ch == "'" or (
            ch in ("e", "E")
            and nxt == "'"
            and (i == 0 or not (query_sql[i - 1].isalnum() or query_sql[i - 1] in ("_", "$")))
        ):
            is_escaped = ch in ("e", "E")
            if is_escaped:
                buf.append(ch)
                i += 1
            buf.append(query_sql[i])
            i += 1
            closed = False
            while i < n:
                c = query_sql[i]
                buf.append(c)
                i += 1
                if is_escaped and c == "\\" and i < n:
                    buf.append(query_sql[i])
                    i += 1
                    continue
                if c == "'":
                    if i < n and query_sql[i] == "'":
                        buf.append("'")
                        i += 1
                        continue
                    closed = True
                    break
            if not closed:
                fail("Unterminated string literal in SQL query.", "sql_error")
            continue

        if ch == '"':
            buf.append(ch)
            i += 1
            closed = False
            while i < n:
                c = query_sql[i]
                buf.append(c)
                i += 1
                if c == '"':
                    if i < n and query_sql[i] == '"':
                        buf.append('"')
                        i += 1
                        continue
                    closed = True
                    break
            if not closed:
                fail("Unterminated quoted identifier in SQL query.", "sql_error")
            continue

        # Unquoted SQL identifier: consume as one token so embedded `$` (e.g. `a$b$`)
        # is never misparsed as the start of a dollar-quoted string.
        if ch.isalpha() or ch == "_" or ord(ch) >= 0x80:
            start = i
            i += 1
            while i < n and (
                query_sql[i].isalnum() or query_sql[i] in ("_", "$") or ord(query_sql[i]) >= 0x80
            ):
                i += 1
            buf.append(query_sql[start:i])
            continue

        if ch == "$":
            m = _DOLLAR_TAG_RE.match(query_sql[i:])
            if m:
                delim = m.group(0)
                end_idx = query_sql.find(delim, i + len(delim))
                if end_idx == -1:
                    fail("Unterminated dollar-quoted string in SQL query.", "sql_error")
                buf.append(query_sql[i : end_idx + len(delim)])
                i = end_idx + len(delim)
                continue

        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                statements.append(stmt)
            buf = []
            i += 1
            continue

        buf.append(ch)
        i += 1

    tail = "".join(buf).strip()
    if tail:
        statements.append(tail)
    return statements


def assert_read_only_sql_safe(query_sql: str) -> str:
    """Prevent Simple Query Protocol transaction escapes when readOnly=True."""
    stmts = split_postgres_statements(query_sql)
    if not stmts:
        fail("SQL query must contain at least one statement.", "sql_error")
    if len(stmts) > 1:
        fail("Read-only SQL mode only permits a single SQL statement per request.", "sql_error")
    stmt = stmts[0]
    normalized = stmt.lstrip("(").strip()
    m = re.match(r"^[A-Za-z_]+", normalized)
    lead = m.group(0).upper() if m else ""
    if not lead or lead in READ_ONLY_FORBIDDEN_KEYWORDS:
        fail(f"Statement '{lead or 'UNKNOWN'}' is not permitted in read-only SQL mode.", "sql_error")
    return stmt


def dedup_column_names(description: Any) -> tuple[list[dict[str, Any]], list[str]]:
    seen: dict[str, int] = {}
    columns: list[dict[str, Any]] = []
    keys: list[str] = []
    for d in description or []:
        base = d.name or "column"
        count = seen.get(base, 0) + 1
        seen[base] = count
        unique_name = base if count == 1 else f"{base}_{count}"
        columns.append({"name": unique_name, "dataTypeId": int(d.type_code)})
        keys.append(unique_name)
    return columns, keys


def cmd_studio_mutate(action: str, payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    username = validate_ident(payload["username"], "username")
    password = str(payload["password"])
    schema_name = validate_ident(payload.get("schema", "public"), "schema")
    table_name = validate_ident(payload["table"], "table")

    from psycopg2 import sql  # type: ignore[import-not-found]

    conn = connect_pg(dbname, user=username, password=password)
    try:
        with conn.cursor() as cur:
            if action == "insert":
                values: dict[str, Any] = payload.get("values") or {}
                if not values:
                    fail("values must include at least one column.", "bad_request")
                cols = [validate_ident(k, "column") for k in values.keys()]
                vals = [values[k] for k in cols]
                q = sql.SQL("INSERT INTO {}.{} ({}) VALUES ({}) RETURNING *").format(
                    sql.Identifier(schema_name),
                    sql.Identifier(table_name),
                    sql.SQL(", ").join(sql.Identifier(c) for c in cols),
                    sql.SQL(", ").join(sql.Placeholder() for _ in cols),
                )
                cur.execute(q, vals)
            elif action == "update":
                assert_user_schema_allowed(schema_name)
                pk: dict[str, Any] = payload.get("primaryKey") or {}
                values = payload.get("values") or {}
                if not values:
                    fail("values must include at least one column to update.", "bad_request")
                if not pk:
                    fail("primaryKey must identify the row to update.", "bad_request")
                _, real_pks = fetch_table_columns(cur, schema_name, table_name)
                if not real_pks:
                    fail(f"Table {schema_name}.{table_name} has no primary key.", "bad_request")
                for k, v in pk.items():
                    if v is None:
                        fail(f"Primary key column {k!r} cannot be null.", "bad_request")
                set_cols = [validate_ident(k, "column") for k in values.keys()]
                pk_cols = [validate_ident(k, "primaryKey") for k in pk.keys()]
                if set(pk_cols) != set(real_pks) or len(pk_cols) != len(real_pks):
                    fail(
                        f"primaryKey must match exact primary key columns ({', '.join(real_pks)}).",
                        "bad_request",
                    )
                q = sql.SQL("UPDATE {}.{} SET {} WHERE {} RETURNING *").format(
                    sql.Identifier(schema_name),
                    sql.Identifier(table_name),
                    sql.SQL(", ").join(
                        sql.SQL("{} = %s").format(sql.Identifier(c)) for c in set_cols
                    ),
                    sql.SQL(" AND ").join(
                        sql.SQL("{} = %s").format(sql.Identifier(c)) for c in pk_cols
                    ),
                )
                cur.execute(q, [values[c] for c in set_cols] + [pk[c] for c in pk_cols])
            else:
                assert_user_schema_allowed(schema_name)
                pk = payload.get("primaryKey") or {}
                if not pk:
                    fail("primaryKey must identify the row to delete.", "bad_request")
                _, real_pks = fetch_table_columns(cur, schema_name, table_name)
                if not real_pks:
                    fail(f"Table {schema_name}.{table_name} has no primary key.", "bad_request")
                for k, v in pk.items():
                    if v is None:
                        fail(f"Primary key column {k!r} cannot be null.", "bad_request")
                pk_cols = [validate_ident(k, "primaryKey") for k in pk.keys()]
                if set(pk_cols) != set(real_pks) or len(pk_cols) != len(real_pks):
                    fail(
                        f"primaryKey must match exact primary key columns ({', '.join(real_pks)}).",
                        "bad_request",
                    )
                q = sql.SQL("DELETE FROM {}.{} WHERE {} RETURNING *").format(
                    sql.Identifier(schema_name),
                    sql.Identifier(table_name),
                    sql.SQL(" AND ").join(
                        sql.SQL("{} = %s").format(sql.Identifier(c)) for c in pk_cols
                    ),
                )
                cur.execute(q, [pk[c] for c in pk_cols])

            affected = cur.rowcount
            row_dict = None
            if cur.description:
                row = cur.fetchone()
                if row is not None:
                    _, col_keys = dedup_column_names(cur.description)
                    row_dict = dict(zip(col_keys, row))
        conn.commit()
    except Exception as exc:
        conn.rollback()
        diag = getattr(exc, "diag", None)
        fail(
            str(exc).strip(),
            "sql_error",
            {
                "pgCode": getattr(exc, "pgcode", None),
                "detail": getattr(diag, "message_detail", None) if diag else None,
                "hint": getattr(diag, "message_hint", None) if diag else None,
            },
        )
    finally:
        conn.close()
    ok({"affectedRows": max(0, affected), "row": row_dict})


def cmd_studio_query(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    username = validate_ident(payload["username"], "username")
    password = str(payload["password"])
    query_sql = str(payload["sql"])
    read_only = bool(payload.get("readOnly", False))
    max_rows = max(1, min(1000, int(payload.get("maxRows", 250))))
    timeout_ms = max(500, min(30000, int(payload.get("timeoutMs", 10000))))

    sql_to_run = assert_read_only_sql_safe(query_sql) if read_only else query_sql

    conn = connect_pg(dbname, user=username, password=password)
    t0 = time.monotonic()
    try:
        conn.set_session(readonly=read_only, autocommit=False)
        with conn.cursor() as cur:
            if read_only:
                cur.execute("SET LOCAL default_transaction_read_only = on")
            cur.execute("SET LOCAL statement_timeout = %s", (timeout_ms,))
            cur.execute(sql_to_run)
            command = (cur.statusmessage or "OK").split(" ")[0]
            columns: list[dict[str, Any]] = []
            rows: list[dict[str, Any]] = []
            truncated = False
            if cur.description:
                columns, col_names = dedup_column_names(cur.description)
                fetched = cur.fetchmany(max_rows + 1)
                if len(fetched) > max_rows:
                    truncated = True
                    fetched = fetched[:max_rows]
                rows = [dict(zip(col_names, r)) for r in fetched]
                row_count = len(rows)
            else:
                row_count = max(0, cur.rowcount)
        # Never commit a readOnly query; ROLLBACK guarantees zero side effects.
        if read_only:
            conn.rollback()
        else:
            conn.commit()
        duration_ms = round((time.monotonic() - t0) * 1000, 2)
        notice = "\n".join(conn.notices).strip() if getattr(conn, "notices", None) else None
        ok(
            {
                "command": command,
                "columns": columns,
                "rows": rows,
                "rowCount": row_count,
                "truncated": truncated,
                "durationMs": duration_ms,
                "notice": notice or None,
            }
        )
    except Exception as exc:
        conn.rollback()
        diag = getattr(exc, "diag", None)
        fail(
            str(exc).strip(),
            "sql_error",
            {
                "pgCode": getattr(exc, "pgcode", None),
                "detail": getattr(diag, "message_detail", None) if diag else None,
                "hint": getattr(diag, "message_hint", None) if diag else None,
            },
        )
    finally:
        conn.close()


def cmd_metrics(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    conn = connect_pg("postgres")
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT
                  (SELECT count(*)::int FROM pg_stat_activity WHERE datname = %s),
                  current_setting('max_connections')::int,
                  pg_database_size(%s)::bigint,
                  COALESCE(xact_commit, 0)::bigint,
                  COALESCE(xact_rollback, 0)::bigint,
                  CASE WHEN (COALESCE(blks_hit, 0) + COALESCE(blks_read, 0)) > 0
                    THEN ROUND((blks_hit::numeric * 100.0) / (blks_hit + blks_read), 2)::float
                    ELSE NULL
                  END,
                  GREATEST(EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint, 0)
                FROM pg_stat_database
                WHERE datname = %s
                """,
                (dbname, dbname, dbname),
            )
            r = cur.fetchone()
    finally:
        conn.close()

    if not r:
        fail(f"Database {dbname!r} not found in pg_stat_database", "not_found")
    ok(
        {
            "activeConnections": int(r[0]),
            "maxConnections": int(r[1]),
            "databaseSizeBytes": int(r[2]),
            "transactionsCommitted": int(r[3]),
            "transactionsRolledBack": int(r[4]),
            "cacheHitRatio": float(r[5]) if r[5] is not None else None,
            "uptimeSeconds": int(r[6]),
            "capturedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }
    )


def cmd_logs(payload: dict[str, Any]) -> None:
    tail = max(1, min(500, int(payload.get("tail", 100))))
    if not PG_LOG_FILE.exists():
        ok({"lines": []})
        return
    # Read only a bounded tail window (512 KiB) from EOF so a large log file never OOMs the VM.
    max_window_bytes = 512 * 1024
    with open(PG_LOG_FILE, "rb") as fh:
        fh.seek(0, os.SEEK_END)
        file_size = fh.tell()
        start = max(0, file_size - max_window_bytes)
        fh.seek(start)
        raw = fh.read()
    text = raw.decode("utf-8", errors="replace")
    lines = text.splitlines()
    if start > 0 and lines:
        # Drop the partial first line when seeking mid-file.
        lines = lines[1:]
    ok({"lines": lines[-tail:]})


def cmd_health(payload: dict[str, Any]) -> None:
    dbname = validate_ident(payload.get("databaseName", "app"), "databaseName")
    pg_ok = run_as_postgres([str(PG_BIN / "pg_isready"), "-h", "127.0.0.1", "-p", "5432"], check=False).returncode == 0
    pooler_ok = False
    try:
        with socket.create_connection(("127.0.0.1", 6432), timeout=2):
            pooler_ok = True
    except OSError:
        pooler_ok = False
    disk_mib = max(1, (directory_bytes(PGDATA) + (1024 * 1024 - 1)) // (1024 * 1024))
    ok({"postgresReady": pg_ok, "poolerReady": pooler_ok, "databaseName": dbname, "diskUsedMib": disk_mib})


def main() -> None:
    if len(sys.argv) < 2:
        fail("Usage: corevelos-pg-ctl <command> (JSON payload via stdin)", "bad_request")
    cmd = sys.argv[1]
    raw = sys.stdin.read().strip()
    payload = json.loads(raw) if raw else {}

    dispatch = {
        "init": cmd_init,
        "quiesce": cmd_quiesce,
        "reinit-branch": cmd_reinit_branch,
        "backup": cmd_backup,
        "restore": cmd_restore,
        "rotate-password": cmd_rotate_password,
        "resize": cmd_resize,
        "extensions": cmd_extensions,
        "studio-tables": cmd_studio_tables,
        "studio-table-detail": cmd_studio_table_detail,
        "studio-rows": cmd_studio_rows,
        "studio-insert": lambda p: cmd_studio_mutate("insert", p),
        "studio-update": lambda p: cmd_studio_mutate("update", p),
        "studio-delete": lambda p: cmd_studio_mutate("delete", p),
        "studio-query": cmd_studio_query,
        "metrics": cmd_metrics,
        "logs": cmd_logs,
        "health": cmd_health,
    }
    handler = dispatch.get(cmd)
    if handler is None:
        fail(f"Unknown command: {cmd}", "bad_request")
    handler(payload)


if __name__ == "__main__":
    main()

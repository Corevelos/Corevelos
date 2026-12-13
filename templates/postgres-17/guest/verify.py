#!/usr/bin/env python3
"""
Verification suite for the `corevelos-postgres-17` MicroVM template.

Modes:
  - `--prepare`: Build-time Dockerfile check (binaries, extensions, syntax).
  - Default / `--airgapped`: Full end-to-end runtime verification inside a
    disposable container: runs `corevelos-pg-ctl init`, verifies live
    PostgreSQL 17 (:5432) and PgBouncer (:6432) SCRAM-SHA-256 auth, enables
    `vector` + `pg_trgm`, runs `studio-query`, `metrics`, `quiesce`, and cleans
    up temporary PGDATA before exit.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


def check_bin(name: str) -> str:
    found = shutil.which(name)
    assert found, f"Missing required binary on PATH: {name}"
    return found


def run_ctl(cmd: str, payload: dict) -> dict:
    proc = subprocess.run(
        ["/usr/local/bin/corevelos-pg-ctl", cmd],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
    )
    assert proc.returncode == 0, (
        f"corevelos-pg-ctl {cmd} failed (exit {proc.returncode}): "
        f"stdout={proc.stdout.strip()} stderr={proc.stderr.strip()}"
    )
    data = json.loads(proc.stdout.strip().splitlines()[-1])
    assert data.get("ok") is True, f"corevelos-pg-ctl {cmd} returned not-ok: {data}"
    return data


def main() -> None:
    prepare_only = "--prepare" in sys.argv
    for binary in ("postgres", "initdb", "pg_ctl", "pg_isready", "psql", "pgbouncer", "pgbackrest", "corevelos-pg-ctl"):
        check_bin(binary)

    ver = subprocess.check_output(["postgres", "--version"], text=True).strip()
    assert " 17." in ver, f"Expected PostgreSQL 17, got: {ver}"

    # Verify psycopg2 and script syntax
    subprocess.check_call(["python3", "-m", "py_compile", "/usr/local/bin/corevelos-pg-ctl"])
    import psycopg2  # type: ignore[import-not-found]

    # Verify curated extension control files exist
    ext_dir = "/usr/share/postgresql/17/extension"
    for ext in ("vector", "postgis", "pg_stat_statements", "pg_trgm", "pgcrypto", "uuid-ossp", "pg_cron", "hypopg"):
        ctrl = os.path.join(ext_dir, f"{ext}.control")
        assert os.path.exists(ctrl), f"Missing extension control file: {ctrl}"

    if prepare_only:
        print(f"PREPARE_OK: {ver}")
        return

    # Verify pgBackRest & PgBouncer respond cleanly
    subprocess.check_call(["pgbackrest", "version"])
    subprocess.check_call(["pgbouncer", "--version"])

    # Full end-to-end PG 17 + PgBouncer + extensions + Studio verification
    test_pw = "VerifyPass12345678!"
    pgdata = Path(os.environ.get("PGDATA", "/var/lib/corevelos-pg/data"))
    try:
        init_res = run_ctl(
            "init",
            {
                "databaseName": "verify_app",
                "username": "verify_admin",
                "password": test_pw,
                "stanza": "verify_stanza",
                "cpuMilli": 1000,
                "memoryMib": 2048,
                "extensions": ["vector", "pg_trgm", "pg_stat_statements"],
            },
        )
        assert init_res.get("ready") is True, f"init not ready: {init_res}"

        # Direct PostgreSQL 17 connection (:5432) with SCRAM-SHA-256 + pgvector check
        conn_direct = psycopg2.connect(
            host="127.0.0.1", port=5432, dbname="verify_app", user="verify_admin", password=test_pw
        )
        try:
            with conn_direct.cursor() as cur:
                cur.execute("CREATE TABLE items (id serial PRIMARY KEY, emb vector(3))")
                cur.execute("INSERT INTO items (emb) VALUES ('[1,2,3]') RETURNING id")
                row = cur.fetchone()
                assert row and row[0] == 1
            conn_direct.commit()
        finally:
            conn_direct.close()

        # Pooled PgBouncer connection (:6432) with SCRAM-SHA-256
        conn_pooled = psycopg2.connect(
            host="127.0.0.1", port=6432, dbname="verify_app", user="verify_admin", password=test_pw
        )
        try:
            with conn_pooled.cursor() as cur:
                cur.execute("SELECT count(*) FROM items")
                row = cur.fetchone()
                assert row and row[0] == 1
        finally:
            conn_pooled.close()

        # Studio query + metrics + quiesce through corevelos-pg-ctl
        q = run_ctl(
            "studio-query",
            {
                "databaseName": "verify_app",
                "username": "verify_admin",
                "password": test_pw,
                "sql": "SELECT id, emb::text FROM items",
                "readOnly": True,
                "maxRows": 10,
                "timeoutMs": 5000,
            },
        )
        assert q.get("rowCount") == 1, f"unexpected studio-query result: {q}"

        metrics = run_ctl("metrics", {"databaseName": "verify_app"})
        assert metrics.get("databaseSizeBytes", 0) > 0, f"unexpected metrics: {metrics}"

        quiesce = run_ctl("quiesce", {"databaseName": "verify_app", "stanza": "verify_stanza", "takeBackup": False})
        assert quiesce.get("diskUsedMib", 0) >= 1, f"unexpected quiesce: {quiesce}"
    finally:
        # Leave verification container clean (stop PgBouncer + PG 17, clear PGDATA)
        pid_file = Path("/var/run/postgresql/pgbouncer.pid")
        if pid_file.exists():
            try:
                os.kill(int(pid_file.read_text().strip()), 15)
            except OSError:
                pass
            pid_file.unlink(missing_ok=True)
        subprocess.run(
            ["su", "-", "postgres", "-c", f"/usr/lib/postgresql/17/bin/pg_ctl -D {pgdata} -m immediate stop"],
            capture_output=True,
            check=False,
        )
        if pgdata.exists():
            for child in pgdata.iterdir():
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)

    mode = "AIRGAP_VERIFY_OK" if "--airgapped" in sys.argv else "VERIFY_OK"
    print(f"{mode}: {ver} (PG 17 + PgBouncer + pgvector + Studio + quiesce)")


if __name__ == "__main__":
    main()

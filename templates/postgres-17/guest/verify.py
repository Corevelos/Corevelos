#!/usr/bin/env python3
"""Verification suite for the `corevelos-postgres-17` MicroVM template."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys


def check_bin(name: str) -> str:
    found = shutil.which(name)
    assert found, f"Missing required binary on PATH: {name}"
    return found


def main() -> None:
    prepare_only = "--prepare" in sys.argv
    for binary in ("postgres", "initdb", "pg_ctl", "pg_isready", "psql", "pgbouncer", "pgbackrest", "corevelos-pg-ctl"):
        check_bin(binary)

    ver = subprocess.check_output(["postgres", "--version"], text=True).strip()
    assert " 17." in ver, f"Expected PostgreSQL 17, got: {ver}"

    # Verify psycopg2 and script syntax
    subprocess.check_call(["python3", "-m", "py_compile", "/usr/local/bin/corevelos-pg-ctl"])
    import psycopg2  # noqa: F401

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
    print(f"VERIFY_OK: {ver}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Direct unit & hardening verification suite for `corevelos-pg-ctl.py`.

Exercises SQL read-only escape guards, column deduplication, PgBouncer
prepared-statement & pool config generation, pgBackRest INI injection guards &
queue caps, WAL spool drain detection, and O(1) bounded log tailing without
requiring root privileges or a running MicroVM.
"""
from __future__ import annotations

import importlib.util
import inspect
import io
import json
import sys
import tempfile
from pathlib import Path
from types import ModuleType, SimpleNamespace


def load_pg_ctl():
    path = Path(__file__).resolve().parent / "corevelos-pg-ctl.py"
    spec = importlib.util.spec_from_file_location("corevelos_pg_ctl", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def expect_fail(fn, *args, **kwargs) -> dict:
    buf = io.StringIO()
    orig_stdout = sys.stdout
    sys.stdout = buf
    try:
        try:
            fn(*args, **kwargs)
        except SystemExit as exc:
            assert exc.code == 1, f"expected exit 1, got {exc.code}"
        else:
            raise AssertionError("expected fail() to raise SystemExit(1)")
    finally:
        sys.stdout = orig_stdout
    return json.loads(buf.getvalue().strip().splitlines()[-1])


def test_sql_lexer_and_read_only_guard(ctl) -> None:
    # Semicolons inside strings, E'...', dollar-quotes, identifiers, and nested comments stay 1 statement
    stmts = ctl.split_postgres_statements(
        "/* outer /* inner ; */ */ SELECT 'a;b', $$c;d$$, E'x\\';y', \"col;1\" -- trailing ;\n"
    )
    assert len(stmts) == 1, f"expected 1 statement, got {stmts}"

    # Multi-statement & transaction/session-escape attempts MUST fail
    attacks = [
        "COMMIT; DROP TABLE users;",
        "SELECT 1; DELETE FROM items;",
        "/* c */ SET default_transaction_read_only = off",
        "BEGIN; CREATE TABLE pwn (x int); COMMIT;",
        "DO $$ BEGIN PERFORM 1; END $$",
        "COPY users TO PROGRAM 'id'",
        "PREPARE q AS INSERT INTO items VALUES (1); EXECUTE q;",
        "(DELETE FROM items)",
        "   ",
    ]
    for sql in attacks:
        err = expect_fail(ctl.assert_read_only_sql_safe, sql)
        assert err["ok"] is False and err["code"] == "sql_error", f"unexpected error for {sql}: {err}"

    # Valid read-only queries pass
    assert ctl.assert_read_only_sql_safe("SELECT 1;").startswith("SELECT")
    assert ctl.assert_read_only_sql_safe("WITH x AS (SELECT 1) SELECT * FROM x").startswith("WITH")
    assert ctl.assert_read_only_sql_safe("EXPLAIN SELECT 1").startswith("EXPLAIN")


def test_column_deduplication(ctl) -> None:
    desc = [
        SimpleNamespace(name="id", type_code=23),
        SimpleNamespace(name="id", type_code=23),
        SimpleNamespace(name="name", type_code=25),
        SimpleNamespace(name="id", type_code=23),
    ]
    cols, keys = ctl.dedup_column_names(desc)
    assert keys == ["id", "id_2", "name", "id_3"], f"unexpected keys: {keys}"
    assert [c["name"] for c in cols] == keys


def test_configs_and_ini_injection_guard(ctl) -> None:
    with tempfile.TemporaryDirectory(prefix="pgctl-harden-") as tmp:
        root = Path(tmp)
        orig_pgdata = ctl.PGDATA
        orig_spool = ctl.SPOOL_DIR
        orig_log_dir = ctl.LOG_DIR
        orig_log_file = ctl.PG_LOG_FILE
        orig_pgb_ini = ctl.PGBOUNCER_INI
        orig_pgb_ul = ctl.PGBOUNCER_USERLIST
        orig_pgbr = ctl.PGBACKREST_CONF
        try:
            ctl.PGDATA = root / "data"
            ctl.SPOOL_DIR = root / "spool"
            ctl.LOG_DIR = root / "logs"
            ctl.PG_LOG_FILE = ctl.LOG_DIR / "postgresql.log"
            ctl.PGBOUNCER_INI = root / "pgbouncer" / "pgbouncer.ini"
            ctl.PGBOUNCER_USERLIST = root / "pgbouncer" / "userlist.txt"
            ctl.PGBACKREST_CONF = root / "pgbackrest" / "pgbackrest.conf"

            # INI newline injection MUST fail cleanly
            err = expect_fail(
                ctl.write_pgbackrest_conf,
                "db_test1234",
                {
                    "endpoint": "https://r2.example\nrepo1-cipher-pass=evil",
                    "bucket": "bkt",
                    "accessKeyId": "ak",
                    "secretAccessKey": "sk",
                },
            )
            assert err["code"] == "bad_request"

            # Valid pgBackRest config includes archive-push-queue-max=512MiB
            enabled = ctl.write_pgbackrest_conf(
                "db_test1234",
                {
                    "endpoint": "https://r2.example",
                    "bucket": "bkt",
                    "region": "auto",
                    "prefix": "managed-pg/db_test1234",
                    "accessKeyId": "ak",
                    "secretAccessKey": "sk",
                },
            )
            assert enabled is True
            pgbr_text = ctl.PGBACKREST_CONF.read_text(encoding="utf-8")
            assert "archive-push-queue-max=512MiB" in pgbr_text
            assert "repo1-path=/managed-pg/db_test1234" in pgbr_text

            # postgresql.conf includes WAL bounds
            ctl.write_pg_configs(
                cpu_milli=2000,
                memory_mib=2048,
                database_name="app",
                stanza="db_test1234",
                backup_enabled=True,
            )
            pg_conf = (ctl.PGDATA / "postgresql.conf").read_text(encoding="utf-8")
            assert "max_wal_size = 1GB" in pg_conf
            assert "min_wal_size = 80MB" in pg_conf

            # pgbouncer.ini includes max_prepared_statements = 200 and server_reset_query
            ctl.write_pgbouncer_config("corevelos_admin", "SCRAM-SHA-256$test", 2048)
            pgb_text = ctl.PGBOUNCER_INI.read_text(encoding="utf-8")
            assert "max_prepared_statements = 200" in pgb_text
            assert "server_reset_query = DISCARD ALL" in pgb_text
            assert "pool_mode = transaction" in pgb_text

            # Bounded O(1) log tail on >1 MiB log file returns exact last N lines without partial prefix corruption
            ctl.LOG_DIR.mkdir(parents=True, exist_ok=True)
            with open(ctl.PG_LOG_FILE, "w", encoding="utf-8") as fh:
                for i in range(25_000):
                    fh.write(f"2026-12-14 00:00:00 UTC [{i}] log line padding {'x' * 40}\n")
            assert ctl.PG_LOG_FILE.stat().st_size > 1_000_000

            buf = io.StringIO()
            orig_stdout = sys.stdout
            sys.stdout = buf
            try:
                ctl.cmd_logs({"tail": 5})
            finally:
                sys.stdout = orig_stdout
            log_res = json.loads(buf.getvalue().strip())
            assert log_res["ok"] is True
            assert len(log_res["lines"]) == 5
            assert "[24999]" in log_res["lines"][-1]
            assert "[24995]" in log_res["lines"][0]

            # WAL archive drain returns immediately when no .ready / pending spool files exist
            (ctl.PGDATA / "pg_wal" / "archive_status").mkdir(parents=True, exist_ok=True)
            (ctl.SPOOL_DIR / "archive" / "db_test1234" / "out").mkdir(parents=True, exist_ok=True)
            (ctl.SPOOL_DIR / "archive" / "db_test1234" / "out" / "00000001.ok").write_text("ok")
            ctl.wait_for_wal_archive_drain("db_test1234", timeout_s=1.0)
        finally:
            ctl.PGDATA = orig_pgdata
            ctl.SPOOL_DIR = orig_spool
            ctl.LOG_DIR = orig_log_dir
            ctl.PG_LOG_FILE = orig_log_file
            ctl.PGBOUNCER_INI = orig_pgb_ini
            ctl.PGBOUNCER_USERLIST = orig_pgb_ul
            ctl.PGBACKREST_CONF = orig_pgbr


def test_privileged_search_path_and_studio_credentials(ctl) -> None:
    calls = []
    fake = ModuleType("psycopg2")
    fake.connect = lambda **kwargs: calls.append(kwargs) or SimpleNamespace(kwargs=kwargs)
    original = sys.modules.get("psycopg2")
    sys.modules["psycopg2"] = fake
    try:
        # Superuser connections pin search_path at backend startup so a tenant's
        # ALTER DATABASE / public operator cannot hijack unqualified helpers.
        ctl.connect_pg("app_db")
        assert calls[-1]["user"] == "postgres"
        assert calls[-1]["options"] == "-c search_path=pg_catalog", calls[-1]
        assert calls[-1]["host"] == str(ctl.PG_SOCKET_DIR)

        ctl.connect_pg("app_db", user="postgres", password="pw")
        assert calls[-1]["options"] == "-c search_path=pg_catalog", calls[-1]

        # Tenant Studio connections must keep their normal search_path (public).
        ctl.connect_pg("app_db", user="app_owner", password="pw")
        assert "options" not in calls[-1], calls[-1]
        assert calls[-1]["host"] == "127.0.0.1"

        # Studio table browsing must never silently fall back to the superuser.
        err = expect_fail(ctl.connect_studio_pg, "app_db", {})
        assert err["code"] == "bad_request", err
        err = expect_fail(ctl.connect_studio_pg, "app_db", {"username": "app_owner"})
        assert err["code"] == "bad_request", err
        conn = ctl.connect_studio_pg("app_db", {"username": "app_owner", "password": "pw"})
        assert conn.kwargs["user"] == "app_owner"
    finally:
        if original is None:
            sys.modules.pop("psycopg2", None)
        else:
            sys.modules["psycopg2"] = original

    # Explicit operator qualification + catalog schema qualification on the
    # extensions query, and deterministic public schema for extension installs.
    ext_source = inspect.getsource(ctl.cmd_extensions)
    assert "OPERATOR(pg_catalog.=)" in ext_source
    assert "pg_catalog.pg_available_extensions" in ext_source
    assert "SCHEMA public CASCADE" in ext_source
    init_source = inspect.getsource(ctl.cmd_init)
    assert "SCHEMA public CASCADE" in init_source


def main() -> None:
    ctl = load_pg_ctl()
    test_sql_lexer_and_read_only_guard(ctl)
    test_column_deduplication(ctl)
    test_configs_and_ini_injection_guard(ctl)
    test_privileged_search_path_and_studio_credentials(ctl)
    print("PG_CTL_HARDENING_OK: all guest agent unit & security checks passed")


if __name__ == "__main__":
    main()

#!/opt/swe-agent/venv/bin/python
"""
Comprehensive guest-side verification for production `corevelos-swe-bench`.

Verifies:
  1. Modern CubeSandbox runtime: tini PID 1, envd 0.5.13 with -isnotfc, ENVD_REF=2026.16, :49983/health -> 204
  2. Non-login shell PATH resolves `python` -> /opt/miniconda3/envs/testbed/bin/python (Django 4.0)
  3. Writable /workspace and pristine /testbed at django__django-13447 base commit
  4. Full django__django-13447 regression reproduction -> official fix pass -> clean revert
  5. Full SWE-agent CLI toolchain (mini, mini-extra, uv, pytest, ruff, rg, fd, jq, tmux, bwrap, gcc, sqlite3)
  6. Real end-to-end mini-swe-agent DefaultAgent + LocalEnvironment bash loop on a scratch repo
  7. Credential-free corevelos-swe-configure check & zero baked secrets
  8. Unified TLS CA env vars (+ optional --check-network live HTTPS check in both Python envs)
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request

EXPECTED_COMMIT = "0456d3e42795481a186db05719300691fe2a1029"

TEST_PATCH = """diff --git a/tests/admin_views/test_adminsite.py b/tests/admin_views/test_adminsite.py
--- a/tests/admin_views/test_adminsite.py
+++ b/tests/admin_views/test_adminsite.py
@@ -55,7 +55,9 @@ def test_available_apps(self):
         admin_views = apps[0]
         self.assertEqual(admin_views['app_label'], 'admin_views')
         self.assertEqual(len(admin_views['models']), 1)
-        self.assertEqual(admin_views['models'][0]['object_name'], 'Article')
+        article = admin_views['models'][0]
+        self.assertEqual(article['object_name'], 'Article')
+        self.assertEqual(article['model'], Article)
 
         # auth.User
         auth = apps[1]
@@ -63,6 +65,7 @@ def test_available_apps(self):
         self.assertEqual(len(auth['models']), 1)
         user = auth['models'][0]
         self.assertEqual(user['object_name'], 'User')
+        self.assertEqual(user['model'], User)
 
         self.assertEqual(auth['app_url'], '/test_admin/admin/auth/')
         self.assertIs(auth['has_module_perms'], True)
"""

FIX_PATCH = """diff --git a/django/contrib/admin/sites.py b/django/contrib/admin/sites.py
--- a/django/contrib/admin/sites.py
+++ b/django/contrib/admin/sites.py
@@ -461,6 +461,7 @@ def _build_app_dict(self, request, label=None):
 
             info = (app_label, model._meta.model_name)
             model_dict = {
+                'model': model,
                 'name': capfirst(model._meta.verbose_name_plural),
                 'object_name': model._meta.object_name,
                 'perms': perms,
"""


def run(cmd: list[str], *, cwd: str | None = None, check: bool = True, timeout: int = 120, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, check=check, timeout=timeout, env=env)


def check_runtime() -> None:
    with urllib.request.urlopen("http://127.0.0.1:49983/health", timeout=5) as resp:
        assert resp.status == 204, f"Expected envd /health 204, got {resp.status}"
    assert os.environ.get("ENVD_REF") == "2026.16", f"Unexpected ENVD_REF={os.environ.get('ENVD_REF')!r}"
    envd_ver = run(["/usr/bin/envd", "-version"]).stdout.strip()
    assert envd_ver.startswith("0.5."), f"Unexpected envd version: {envd_ver!r}"
    ps = run(["ps", "-ef"]).stdout
    assert "envd" in ps and "-isnotfc" in ps, "envd -isnotfc not running"
    assert "/usr/bin/tini" in ps, "tini PID 1 not running"
    print(f"OK  runtime: tini + envd {envd_ver} (-isnotfc, ENVD_REF=2026.16, :49983/health -> 204)")


def check_nonlogin_path_and_dirs() -> None:
    p = run(["/bin/bash", "-c", "which python && python -c 'import django; print(django.__version__)'"])
    lines = [ln.strip() for ln in p.stdout.splitlines() if ln.strip()]
    assert lines[0] == "/opt/miniconda3/envs/testbed/bin/python", f"Non-login python={lines[0]!r}"
    assert lines[1].startswith("4.0"), f"Unexpected Django version: {lines[1]!r}"

    assert os.path.isdir("/workspace") and os.access("/workspace", os.W_OK), "/workspace not writable"
    assert os.path.isdir("/workspace/output") and os.access("/workspace/output", os.W_OK), "/workspace/output not writable"

    head = run(["git", "-C", "/testbed", "rev-parse", "HEAD"]).stdout.strip()
    assert head == EXPECTED_COMMIT, f"/testbed HEAD={head!r}, expected {EXPECTED_COMMIT!r}"
    dirty = run(["git", "-C", "/testbed", "status", "--porcelain"]).stdout.strip()
    assert dirty == "", f"/testbed is dirty: {dirty!r}"
    print(f"OK  non-login PATH -> Django {lines[1]}, /workspace writable, /testbed clean at {head[:12]}")


def check_django_benchmark() -> None:
    with tempfile.TemporaryDirectory(prefix="swe-bench-ref-") as td:
        tp = os.path.join(td, "test.patch")
        fp = os.path.join(td, "fix.patch")
        with open(tp, "w", encoding="utf-8") as fh:
            fh.write(TEST_PATCH)
        with open(fp, "w", encoding="utf-8") as fh:
            fh.write(FIX_PATCH)

        test_applied = False
        fix_applied = False
        test_cmd = ["python", "tests/runtests.py", "admin_views.test_adminsite", "--settings=test_sqlite", "--parallel", "1"]
        try:
            run(["git", "apply", tp], cwd="/testbed")
            test_applied = True
            fail_run = run(test_cmd, cwd="/testbed", check=False)
            combined = fail_run.stdout + fail_run.stderr
            assert fail_run.returncode != 0 and "KeyError: 'model'" in combined, (
                f"Expected KeyError: 'model' regression, got rc={fail_run.returncode}: {combined[-400:]}"
            )

            run(["git", "apply", fp], cwd="/testbed")
            fix_applied = True
            pass_run = run(test_cmd, cwd="/testbed", check=False)
            pass_out = pass_run.stdout + pass_run.stderr
            assert pass_run.returncode == 0 and "Ran 6 tests" in pass_out and "\nOK" in pass_out, (
                f"Official patch failed tests (rc={pass_run.returncode}): {pass_out[-400:]}"
            )
        finally:
            if fix_applied:
                run(["git", "apply", "--reverse", fp], cwd="/testbed")
            if test_applied:
                run(["git", "apply", "--reverse", tp], cwd="/testbed")
            dirty = run(["git", "-C", "/testbed", "status", "--porcelain"]).stdout.strip()
            assert dirty == "", f"/testbed left dirty after benchmark check: {dirty!r}"
    print("OK  django__django-13447 benchmark: regression reproduced (KeyError: 'model') -> official patch passed (6/6 OK) -> reverted cleanly")


def check_tools_and_mini_agent() -> None:
    required_bins = [
        "mini", "mini-extra", "python3.12", "uv", "pytest", "ruff",
        "rg", "fd", "jq", "git", "patch", "diff", "tmux", "bwrap",
        "gcc", "g++", "make", "sqlite3",
        "corevelos-swe-configure", "corevelos-swe-run",
    ]
    for b in required_bins:
        assert shutil.which(b), f"Missing required SWE tool on PATH: {b}"

    help_out = run(["mini", "--help"]).stdout
    assert "--task" in help_out and "--model" in help_out, f"Unexpected mini --help output: {help_out[:200]}"
    run(["mini-extra", "--help"])
    run(["corevelos-swe-run", "--help"])

    import minisweagent  # noqa: PLC0415
    from minisweagent.agents.default import DefaultAgent  # noqa: PLC0415
    from minisweagent.environments.local import LocalEnvironment  # noqa: PLC0415
    from minisweagent.models.test_models import DeterministicModel, make_output  # noqa: PLC0415

    with tempfile.TemporaryDirectory(prefix="swe-mini-loop-") as repo:
        with open(os.path.join(repo, "math_utils.py"), "w", encoding="utf-8") as fh:
            fh.write("def add(a: int, b: int) -> int:\n    return a - b\n")
        with open(os.path.join(repo, "test_math_utils.py"), "w", encoding="utf-8") as fh:
            fh.write("from math_utils import add\n\ndef test_add():\n    assert add(2, 3) == 5\n")
        run(["git", "init", "-q"], cwd=repo)
        run(["git", "config", "user.email", "verify@corevelos.local"], cwd=repo)
        run(["git", "config", "user.name", "Corevelos Verify"], cwd=repo)
        run(["git", "add", "."], cwd=repo)
        run(["git", "commit", "-q", "-m", "initial"], cwd=repo)

        model = DeterministicModel(outputs=[
            make_output("Search and reproduce failing test", [{"command": "rg 'def add' math_utils.py && pytest -q || true"}], cost=0),
            make_output("Fix bug and verify with pytest", [{"command": "python3.12 -c \"p='math_utils.py'; s=open(p).read().replace('a - b','a + b'); open(p,'w').write(s)\" && pytest -q"}], cost=0),
            make_output("Submit clean git diff", [{"command": "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && git diff"}], cost=0),
        ])
        env = LocalEnvironment(cwd=repo)
        agent = DefaultAgent(
            model,
            env,
            system_template="You are a SWE agent.",
            instance_template="{{task}}",
            step_limit=5,
        )
        info = agent.run("Fix add() in math_utils.py so pytest passes")
        assert info.get("exit_status") == "Submitted", f"mini-swe-agent loop did not submit: {info}"
        sub = info.get("submission") or ""
        assert "+    return a + b" in sub, f"Expected unified diff fix in submission, got: {sub!r}"

    print(f"OK  mini-swe-agent {getattr(minisweagent, '__version__', 'installed')} + full toolchain + live DefaultAgent scratch-repo loop PASSED")


def check_config_and_tls(check_network: bool) -> None:
    for var in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "PIP_CERT"):
        assert os.environ.get(var) == "/etc/ssl/certs/ca-certificates.crt", f"{var}={os.environ.get(var)!r}"

    # Verify zero baked secrets
    cfg_env = "/root/.config/mini-swe-agent/.env"
    if os.path.exists(cfg_env):
        text = open(cfg_env, encoding="utf-8").read()
        for forbidden in ("API_KEY=", "sk-", "TOKEN="):
            assert forbidden not in text, f"Unexpected secret marker {forbidden!r} in {cfg_env}"

    # Verify corevelos-swe-configure helper in temp dir
    with tempfile.TemporaryDirectory(prefix="swe-cfg-") as td:
        run([
            "corevelos-swe-configure",
            "--config-dir", td,
            "--model", "openai/gpt-4.1",
            "--base-url", "https://proxy.example.com/v1",
            "--step-limit", "40",
            "--cost-limit", "2.5",
        ])
        env_txt = open(os.path.join(td, ".env"), encoding="utf-8").read()
        yaml_txt = open(os.path.join(td, "corevelos-swe.yaml"), encoding="utf-8").read()
        assert "MSWEA_CONFIGURED=true" in env_txt
        assert "OPENAI_API_BASE='https://proxy.example.com/v1'" in env_txt
        assert "api_base: \"https://proxy.example.com/v1\"" in yaml_txt
        active_env_lines = "\n".join(
            ln for ln in env_txt.splitlines() if ln.strip() and not ln.lstrip().startswith("#")
        )
        assert "API_KEY=" not in active_env_lines and "TOKEN=" not in active_env_lines

    if check_network:
        import requests  # noqa: PLC0415

        r = requests.get("https://pypi.org/simple/", timeout=20)
        assert r.status_code == 200, f"requests HTTPS check failed: {r.status_code}"
        p = run(["/opt/miniconda3/envs/testbed/bin/python", "-c", "import urllib.request; assert urllib.request.urlopen('https://pypi.org/simple/', timeout=20).status == 200"])
        assert p.returncode == 0
        print("OK  TLS CA env + credential-free config helper + live HTTPS verified in both Python envs")
    else:
        print("OK  TLS CA env + credential-free config helper verified")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check-network", action="store_true")
    args = parser.parse_args()

    check_runtime()
    check_nonlogin_path_and_dirs()
    check_django_benchmark()
    check_tools_and_mini_agent()
    check_config_and_tls(args.check_network)
    print("SWE_BENCH_VERIFY_OK")


if __name__ == "__main__":
    main()

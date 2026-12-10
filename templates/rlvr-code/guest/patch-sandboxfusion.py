#!/opt/sandbox-server/venv/bin/python
"""
Apply and verify Corevelos CPU-only & concurrency hardening patches to /root/sandbox.

Patches applied:
  1. /root/sandbox/sandbox/runners/base.py:
     - Fixes verl#4074 (parallel stdin + syntax-error closed-transport race) AND
       replaces upstream bb9702a6ce's broken StreamWriter.flush() with proper
       bounded asyncio.wait_for(p.stdin.drain(), ...) + is_closing() + close() + wait_closed()
       inside try/finally.
     - Drains stdout/stderr concurrently into capped 1 MiB buffers so >64 KiB output
       never deadlocks and high-concurrency CPU contention never drops finished output.
     - Clamps RLIMIT_AS / RLIMIT_DATA / RLIMIT_STACK safely against hard/current limits
       so memory_limit_MB never triggers preexec_fn crashes.
     - Uses os.setsid() + process-group kill alongside kill_process_tree so zero
       orphaned grandchildren survive timeouts.
     - Enforces configurable asyncio.Semaphore concurrency (RLVR_MAX_CONCURRENCY) and
       safe timeout bounds (RLVR_MAX_TIMEOUT) for 1-2 vCPU / 1-2 GiB MicroVMs.
  2. /root/sandbox/sandbox/runners/major.py:
     - Routes get_python_rt_env('sandbox-runtime') directly to /opt/sandbox-runtime/venv/bin.
     - Adds native sqlite3 SQL runner (`run_sql`) registered in MAJOR_RUNNERS['sql'].
  3. /root/sandbox/sandbox/runners/cuda.py:
     - Explicitly disables `cuda` and `python_gpu` so they fail fast (<5 ms) with a clear
       CPU-only message instead of hanging or compiling on non-GPU nodes.
  4. /root/sandbox/sandbox/configs/local.yaml:
     - Configures isolation=none, database.backend.type=none, max_concurrency=24, logging_color=false.
  5. /root/sandbox/sandbox/server/server.py:
     - Adds lightweight GET /health alongside GET /v1/ping.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

SANDBOX_ROOT = Path("/root/sandbox")

PATCHED_BASE_PY = '''# Copyright 2024 Bytedance Ltd. and/or its affiliates
# Patched by Corevelos for CPU-only high-concurrency RLVR execution (verl#4074 + safe rlimits).

import asyncio
import base64
import os
import platform
import resource
import signal
import subprocess
import time
import traceback
from typing import Dict, List, Optional

import psutil
import structlog

from sandbox.configs.run_config import RunConfig
from sandbox.runners.isolation import tmp_cgroup, tmp_netns, tmp_overlayfs
from sandbox.runners.types import CodeRunArgs, CodeRunResult, CommandRunResult, CommandRunStatus
from sandbox.utils.common import set_permissions_recursively
from sandbox.utils.execution import cleanup_process, ensure_bash_integrity, kill_process_tree, try_decode

logger = structlog.stdlib.get_logger()
config = RunConfig.get_instance_sync()

MAX_OUTPUT_BYTES = int(os.environ.get('RLVR_MAX_OUTPUT_BYTES', str(1024 * 1024)))
MAX_TIMEOUT_SECS = float(os.environ.get('RLVR_MAX_TIMEOUT', '60'))
_CONCURRENCY_LIMIT = int(os.environ.get('RLVR_MAX_CONCURRENCY', str(max(1, config.sandbox.max_concurrency or 24))))
_EXEC_SEMAPHORE: Optional[asyncio.Semaphore] = None
_EXEC_SEMAPHORE_LOOP: Optional[asyncio.AbstractEventLoop] = None


def _get_exec_semaphore() -> asyncio.Semaphore:
    global _EXEC_SEMAPHORE, _EXEC_SEMAPHORE_LOOP
    loop = asyncio.get_running_loop()
    if _EXEC_SEMAPHORE is None or _EXEC_SEMAPHORE_LOOP is not loop:
        _EXEC_SEMAPHORE = asyncio.Semaphore(_CONCURRENCY_LIMIT)
        _EXEC_SEMAPHORE_LOOP = loop
    return _EXEC_SEMAPHORE


async def _drain_stream_capped(stream: Optional[asyncio.StreamReader], buf: bytearray, limit: int) -> None:
    if stream is None:
        return
    try:
        while True:
            chunk = await stream.read(16384)
            if not chunk:
                break
            remaining = limit - len(buf)
            if remaining > 0:
                buf.extend(chunk[:remaining])
    except asyncio.CancelledError:
        raise
    except Exception as e:
        logger.debug(f'stream read ended: {e}')


def _kill_process_group_and_tree(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        if psutil.pid_exists(pid):
            kill_process_tree(pid)
    except Exception as e:
        logger.debug(f'kill_process_tree ignored for {pid}: {e}')


def _clamp_rlimit(limit_const: int, target_bytes: int) -> None:
    cur_soft, cur_hard = resource.getrlimit(limit_const)
    new_soft = target_bytes
    if cur_hard != resource.RLIM_INFINITY and new_soft > cur_hard:
        new_soft = cur_hard
    if limit_const == resource.RLIMIT_STACK:
        # Never raise RLIMIT_STACK above its current soft limit (avoids preexec_fn failures)
        if cur_soft != resource.RLIM_INFINITY and new_soft > cur_soft:
            new_soft = cur_soft
    resource.setrlimit(limit_const, (new_soft, cur_hard))


async def run_command_bare(command: str | List[str],
                           timeout: float = 10,
                           stdin: Optional[str] = None,
                           cwd: Optional[str] = None,
                           extra_env: Optional[Dict[str, str]] = None,
                           use_exec: bool = False,
                           preexec_fn=None) -> CommandRunResult:
    effective_timeout = max(0.1, min(float(timeout if timeout is not None else 10.0), MAX_TIMEOUT_SECS))
    sem = _get_exec_semaphore()
    async with sem:
        p = None
        stdout_buf = bytearray()
        stderr_buf = bytearray()
        stdout_task: Optional[asyncio.Task] = None
        stderr_task: Optional[asyncio.Task] = None
        try:
            logger.debug(f'running command {command}')
            env = {**os.environ, **(extra_env or {})}

            def _wrapped_preexec():
                os.setsid()
                if preexec_fn is not None:
                    preexec_fn()

            if use_exec:
                p = await asyncio.create_subprocess_exec(
                    *command,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    cwd=cwd,
                    env=env,
                    preexec_fn=_wrapped_preexec,
                )
            else:
                p = await asyncio.create_subprocess_shell(
                    command,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    cwd=cwd,
                    executable='/bin/bash',
                    env=env,
                    preexec_fn=_wrapped_preexec,
                )

            stdout_task = asyncio.create_task(_drain_stream_capped(p.stdout, stdout_buf, MAX_OUTPUT_BYTES))
            stderr_task = asyncio.create_task(_drain_stream_capped(p.stderr, stderr_buf, MAX_OUTPUT_BYTES))

            start_time = time.time()
            try:
                if stdin is not None and p.stdin is not None:
                    try:
                        if not p.stdin.is_closing():
                            p.stdin.write(stdin.encode('utf-8'))
                            remaining = max(0.05, effective_timeout - (time.time() - start_time))
                            await asyncio.wait_for(p.stdin.drain(), timeout=remaining)
                    except asyncio.TimeoutError:
                        raise
                    except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError) as e:
                        # Process exited early (e.g., syntax error) before reading stdin.
                        logger.debug(f'stdin write ended early: {e}')

                if p.stdin is not None:
                    try:
                        if not p.stdin.is_closing():
                            p.stdin.close()
                        await asyncio.wait_for(p.stdin.wait_closed(), timeout=0.5)
                    except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError, asyncio.TimeoutError) as e:
                        logger.debug(f'stdin close ignored: {e}')

                remaining = max(0.05, effective_timeout - (time.time() - start_time))
                await asyncio.wait_for(asyncio.gather(p.wait(), stdout_task, stderr_task), timeout=remaining)
                execution_time = time.time() - start_time
                logger.debug(f'stop running command {command}')
            except asyncio.TimeoutError:
                _kill_process_group_and_tree(p.pid)
                for task in (stdout_task, stderr_task):
                    if task is not None and not task.done():
                        task.cancel()
                await asyncio.gather(*(t for t in (stdout_task, stderr_task) if t is not None), return_exceptions=True)
                try:
                    await asyncio.wait_for(p.wait(), timeout=1.0)
                except Exception:
                    pass
                return CommandRunResult(
                    status=CommandRunStatus.TimeLimitExceeded,
                    execution_time=time.time() - start_time,
                    stdout=try_decode(bytes(stdout_buf)),
                    stderr=try_decode(bytes(stderr_buf)),
                )
            finally:
                if p is not None:
                    _kill_process_group_and_tree(p.pid)
                for task in (stdout_task, stderr_task):
                    if task is not None and not task.done():
                        task.cancel()
                        try:
                            await task
                        except BaseException:
                            pass
                if config.sandbox.cleanup_process:
                    cleanup_process()
                if config.sandbox.restore_bash:
                    ensure_bash_integrity()

            return CommandRunResult(
                status=CommandRunStatus.Finished,
                execution_time=execution_time,
                return_code=p.returncode,
                stdout=try_decode(bytes(stdout_buf)),
                stderr=try_decode(bytes(stderr_buf)),
            )
        except Exception as e:
            message = f'exception on running command {command}: {e} | {traceback.format_exc()}'
            logger.warning(message)
            return CommandRunResult(status=CommandRunStatus.Error, stderr=message)


async def run_commands(compile_command: Optional[str], run_command: str, cwd: str, extra_env: Optional[Dict[str, str]],
                       args: CodeRunArgs, **kwargs) -> CodeRunResult:
    files = {}
    compile_res = None
    run_res = None

    if config.sandbox.isolation == 'none':
        preexec_steps = []
        if args.memory_limit_MB and args.memory_limit_MB > 0:
            limit_bytes = int(args.memory_limit_MB) * 1024 * 1024

            def memory_limit_preexec():
                _clamp_rlimit(resource.RLIMIT_AS, limit_bytes)
                _clamp_rlimit(resource.RLIMIT_DATA, limit_bytes)
                if platform.uname().system != 'Darwin':
                    _clamp_rlimit(resource.RLIMIT_STACK, limit_bytes)

            preexec_steps.append(memory_limit_preexec)

        if kwargs.get('set_uid'):
            set_permissions_recursively(cwd, 0o777)
            uid = int(kwargs.get('set_uid'))
            preexec_steps.append(lambda: os.setuid(uid))

        def combined_preexec():
            for step in preexec_steps:
                step()

        preexec_fn = combined_preexec if preexec_steps else None

        if compile_command is not None:
            compile_res = await run_command_bare(
                compile_command,
                args.compile_timeout,
                None,
                cwd,
                extra_env,
                preexec_fn=preexec_fn,
            )
        if compile_res is None or (compile_res.status == CommandRunStatus.Finished and compile_res.return_code == 0):
            run_res = await run_command_bare(
                run_command,
                args.run_timeout,
                args.stdin,
                cwd,
                extra_env,
                preexec_fn=preexec_fn,
            )
        for filename in args.fetch_files:
            fp = os.path.abspath(os.path.join(cwd, filename))
            if os.path.isfile(fp):
                with open(fp, 'rb') as f:
                    content = f.read()
                files[filename] = base64.b64encode(content).decode('utf-8')
        return CodeRunResult(compile_result=compile_res, run_result=run_res, files=files)

    elif config.sandbox.isolation == 'lite':
        async with tmp_overlayfs() as root, tmp_cgroup(mem_limit='4G', cpu_limit=1) as cgroups, tmp_netns(
                kwargs.get('netns_no_bridge', False)) as netns:
            prefix = []
            for cg in cgroups:
                prefix += ['cgexec', '-g', cg]
            if not kwargs.get('disable_pid_isolation', False):
                prefix += ['unshare', '--pid', '--fork', '--mount-proc']
            prefix += ['ip', 'netns', 'exec', netns]
            prefix += ['chroot', root]

            if compile_command is not None:
                compile_res = await run_command_bare(
                    prefix + ['bash', '-c', f'cd {cwd} && {compile_command}'],
                    args.compile_timeout,
                    None,
                    cwd,
                    extra_env,
                    True,
                )
            if compile_res is None or (compile_res.status == CommandRunStatus.Finished and
                                       compile_res.return_code == 0):
                run_res = await run_command_bare(
                    prefix + ['bash', '-c', f'cd {cwd} && {run_command}'],
                    args.run_timeout,
                    args.stdin,
                    cwd,
                    extra_env,
                    True,
                )

            for filename in args.fetch_files:
                fp = os.path.join(root, os.path.abspath(os.path.join(cwd, filename))[1:])
                if os.path.isfile(fp):
                    with open(fp, 'rb') as f:
                        content = f.read()
                    files[filename] = base64.b64encode(content).decode('utf-8')
            return CodeRunResult(compile_result=compile_res, run_result=run_res, files=files)


def restore_files(dir: str, files: Dict[str, Optional[str]]):
    for filename, content in files.items():
        if not isinstance(content, str):
            continue
        if 'IGNORE_THIS_FILE' in filename:
            continue
        filepath = os.path.join(dir, filename)
        dirpath = os.path.dirname(filepath)
        os.makedirs(dirpath, exist_ok=True)
        with open(filepath, 'wb') as file:
            file.write(base64.b64decode(content))
'''

PATCHED_CUDA_PY = '''# Copyright 2024 Bytedance Ltd. and/or its affiliates
# Patched by Corevelos: GPU runners explicitly disabled on CPU-only corevelos-rlvr-code MicroVMs.

from sandbox.runners.types import CodeRunArgs, CodeRunResult, CommandRunResult, CommandRunStatus


def _gpu_disabled_result(language: str) -> CodeRunResult:
    msg = (
        f'GPU runner "{language}" is disabled on CPU-only corevelos-rlvr-code MicroVMs '
        f'(non-GPU x86_64 host). Use a supported CPU language instead.'
    )
    return CodeRunResult(
        run_result=CommandRunResult(
            status=CommandRunStatus.Error,
            execution_time=0.0,
            return_code=1,
            stdout='',
            stderr=msg,
        )
    )


async def run_cuda(args: CodeRunArgs) -> CodeRunResult:
    return _gpu_disabled_result('cuda')


async def run_python_gpu(args: CodeRunArgs) -> CodeRunResult:
    return _gpu_disabled_result('python_gpu')


GPU_RUNNERS = {
    'cuda': run_cuda,
    'python_gpu': run_python_gpu,
}
'''


def patch_base() -> None:
    target = SANDBOX_ROOT / "sandbox" / "runners" / "base.py"
    assert target.is_file(), f"Missing {target}"
    target.write_text(PATCHED_BASE_PY, encoding="utf-8")
    txt = target.read_text(encoding="utf-8")
    assert "p.stdin.flush()" not in txt
    assert "await asyncio.wait_for(p.stdin.drain()" in txt
    assert "_clamp_rlimit" in txt
    assert "_EXEC_SEMAPHORE" in txt
    print(f"PATCHED {target}")


def patch_cuda() -> None:
    target = SANDBOX_ROOT / "sandbox" / "runners" / "cuda.py"
    assert target.is_file(), f"Missing {target}"
    target.write_text(PATCHED_CUDA_PY, encoding="utf-8")
    txt = target.read_text(encoding="utf-8")
    assert "disabled on CPU-only" in txt
    print(f"PATCHED {target}")


def patch_major() -> None:
    target = SANDBOX_ROOT / "sandbox" / "runners" / "major.py"
    assert target.is_file(), f"Missing {target}"
    src = target.read_text(encoding="utf-8")

    # 1. Ensure shlex import
    if "import shlex\n" not in src:
        src = src.replace("import os\n", "import os\nimport shlex\n", 1)

    # 2. Route get_python_rt_env directly to /opt/sandbox-runtime/venv/bin (no conda required)
    old_fn = """@cache
def get_python_rt_env(env_name: str):
    r = subprocess.run(f'bash -c "source {find_conda_root()}/bin/activate {env_name} && which python"',
                       capture_output=True,
                       text=True,
                       check=True,
                       shell=True)
    python_path = os.path.dirname(r.stdout)
    original_paths = os.environ.get('PATH', '').split(':')
    filtered_path = ':'.join([p for p in original_paths if '/envs/sandbox/' not in p])
    return {'PATH': f'{python_path}:{filtered_path}'}"""

    new_fn = """@cache
def get_python_rt_env(env_name: str):
    venv_bin = '/opt/sandbox-runtime/venv/bin'
    if os.path.isfile(os.path.join(venv_bin, 'python')):
        original_paths = os.environ.get('PATH', '').split(':')
        filtered_path = ':'.join([
            p for p in original_paths
            if p and '/opt/sandbox-server/' not in p and '/envs/sandbox/' not in p and p != venv_bin
        ])
        return {
            'PATH': f'{venv_bin}:{filtered_path}',
            'VIRTUAL_ENV': '/opt/sandbox-runtime/venv',
        }
    r = subprocess.run(f'bash -c "source {find_conda_root()}/bin/activate {env_name} && which python"',
                       capture_output=True,
                       text=True,
                       check=True,
                       shell=True)
    python_path = os.path.dirname(r.stdout)
    original_paths = os.environ.get('PATH', '').split(':')
    filtered_path = ':'.join([p for p in original_paths if '/envs/sandbox/' not in p])
    return {'PATH': f'{python_path}:{filtered_path}'}"""

    assert old_fn in src, "Could not locate get_python_rt_env() in major.py"
    src = src.replace(old_fn, new_fn, 1)

    # 3. Add native sqlite3 SQL runner and register 'sql' in MAJOR_RUNNERS
    sql_fn = """

async def run_sql(args: CodeRunArgs) -> CodeRunResult:
    with tempfile.TemporaryDirectory(dir=get_tmp_dir(), ignore_cleanup_errors=True) as tmp_dir:
        restore_files(tmp_dir, args.files)
        db_target = ':memory:'
        for fn in sorted(args.files.keys()):
            if fn.endswith(('.db', '.sqlite', '.sqlite3')):
                candidate = os.path.abspath(os.path.join(tmp_dir, fn))
                if os.path.isfile(candidate):
                    db_target = candidate
                    break
        with tempfile.NamedTemporaryFile(mode='w', dir=tmp_dir, suffix='.sql', delete=False) as f:
            f.write(args.code)
            sql_path = f.name

        return await run_commands(
            None,
            f'sqlite3 -bail {shlex.quote(db_target)} < {shlex.quote(sql_path)}',
            tmp_dir,
            {},
            args,
        )
"""
    marker = "\nMAJOR_RUNNERS = {"
    assert marker in src, "Could not locate MAJOR_RUNNERS in major.py"
    if "async def run_sql(" not in src:
        src = src.replace(marker, sql_fn + marker, 1)
    if "'sql': run_sql" not in src:
        src = src.replace("    'jest': run_jest,\n}", "    'jest': run_jest,\n    'sql': run_sql,\n}", 1)

    target.write_text(src, encoding="utf-8")
    txt = target.read_text(encoding="utf-8")
    assert "'sql': run_sql" in txt
    assert "/opt/sandbox-runtime/venv/bin" in txt
    print(f"PATCHED {target}")


def patch_local_yaml() -> None:
    target = SANDBOX_ROOT / "sandbox" / "configs" / "local.yaml"
    assert target.is_file(), f"Missing {target}"
    src = target.read_text(encoding="utf-8")
    src = src.replace("  max_concurrency: 34", "  max_concurrency: 24")
    src = src.replace("  logging_color: true", "  logging_color: false")
    target.write_text(src, encoding="utf-8")
    print(f"PATCHED {target}")


def patch_server_py() -> None:
    target = SANDBOX_ROOT / "sandbox" / "server" / "server.py"
    assert target.is_file(), f"Missing {target}"
    src = target.read_text(encoding="utf-8")
    health_snippet = """

@app.get("/health")
async def health():
    return {"status": "ok", "service": "corevelos-rlvr-code", "mode": "cpu-only"}
"""
    if '@app.get("/health")' not in src:
        src = src.rstrip() + health_snippet
    target.write_text(src, encoding="utf-8")
    print(f"PATCHED {target}")


def verify_import() -> None:
    sys.path.insert(0, str(SANDBOX_ROOT))
    os.chdir(SANDBOX_ROOT)
    from sandbox.runners import CODE_RUNNERS  # noqa: PLC0415
    from sandbox.server.server import app  # noqa: PLC0415

    required_cpu = [
        "python", "pytest", "cpp", "rust", "go", "go_test",
        "nodejs", "typescript", "jest", "java", "junit", "bash", "sql",
    ]
    for lang in required_cpu:
        assert lang in CODE_RUNNERS, f"Missing CPU runner {lang!r} in CODE_RUNNERS"
    for gpu_lang in ("cuda", "python_gpu"):
        assert gpu_lang in CODE_RUNNERS, f"Missing fail-fast GPU runner {gpu_lang!r}"
    assert app is not None
    print(f"VERIFIED import sandbox.server.server:app ({len(CODE_RUNNERS)} runners registered)")


def main() -> None:
    patch_base()
    patch_cuda()
    patch_major()
    patch_local_yaml()
    patch_server_py()
    verify_import()
    print("PATCH_SANDBOXFUSION_OK")


if __name__ == "__main__":
    main()

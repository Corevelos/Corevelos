# Parallel Agent Evals & Batch Workloads

Corevelos is built for high-concurrency MicroVM fleets such as SWE-bench evaluations, RL rollouts, and parallel CI sandboxes.

## Key Primitives

- **Bounded Boot Admission:** Enable `SANDBOX_START_ADMISSION=true` to cap concurrent MicroVM boots (`SANDBOX_START_CONCURRENCY`, `SANDBOX_START_QUEUE_MAX`) using local host capacity checks and return `429` with `Retry-After` instead of overloading the KVM node.
- **Neutral Metadata & Paging:** Tag sandboxes with arbitrary key-value `metadata` (e.g., `run_id`, `task_id`), filter with `GET /api/v1/sandboxes?metadata=run_id=...&limit=200`, and inspect grouped runs in the Console's **Runs** view.
- **One-Call Bulk Cleanup:** Terminate all sandboxes matching a metadata filter with `POST /api/v1/sandboxes/bulk-kill` (supports `dryRun: true`).
- **Docker / OCI Guest-Agent Injection:** Configure `CUBE_MASTER_URL` and `CUBE_ENVD_BINARY_PATH` to automatically inject the static `cube-envd` guest agent when booting standard Docker/OCI benchmark images.

## Python Example (`AsyncSandbox`)

```bash
pip install corevelos
export COREVELOS_API_URL="http://localhost:8787"
export COREVELOS_API_KEY="cv_..."
```

```python
import asyncio
import time
from corevelos import AsyncCorevelosClient, AsyncSandbox

RUN_ID = f"eval-{int(time.time())}"
MAX_CONCURRENCY = 32
TASKS = [f"task-{i}" for i in range(100)]

async def run_task(client: AsyncCorevelosClient, sem: asyncio.Semaphore, task_id: str) -> dict:
    async with sem:
        sb = await AsyncSandbox.create(
            client=client,
            template="base",
            metadata={"run_id": RUN_ID, "task_id": task_id},
            timeout_seconds=300,
            auto_pause=False,
        )
        try:
            res = await sb.commands.run("pytest -q", timeout_ms=120_000)
            return {"task_id": task_id, "exit_code": res["exitCode"]}
        finally:
            await sb.kill()

async def main() -> None:
    sem = asyncio.Semaphore(MAX_CONCURRENCY)
    async with AsyncCorevelosClient(max_connections=128, max_retries=5) as client:
        try:
            results = await asyncio.gather(*(run_task(client, sem, t) for t in TASKS), return_exceptions=True)
            passed = sum(1 for r in results if isinstance(r, dict) and r["exit_code"] == 0)
            print(f"{RUN_ID}: {passed}/{len(TASKS)} passed")
        finally:
            await AsyncSandbox.bulk_kill(client=client, metadata={"run_id": RUN_ID})

asyncio.run(main())
```

## CLI Cleanup

```bash
corevelos sandbox list --metadata run_id=eval-1734000000 --limit 200 --format json
corevelos sandbox kill --metadata run_id=eval-1734000000 --dry-run --format json
corevelos sandbox kill --metadata run_id=eval-1734000000 --format json
```
